"""Pool de prix commun, en UN seul exemplaire ( — 20/12/2026).

Avant : le hub relisait les bases de prix (IndexedDB) de toutes les extensions et gardait une copie par compte en mémoire, plus leur fusion
(1,8 Go mesurés, 38 s de calcul). Maintenant : chaque extension (≥ 0.53.0) ENVOIE au hub les prix qu'elle vient de
relever ; le hub les garde une seule fois, en mémoire (pour les calculs) et dans SQLite (data/hub.db : rien n'est perdu
au redémarrage). La lecture des bases des extensions ne sert plus qu'au premier remplissage et aux extensions anciennes.

Chaque prix nouveau ou plus récent reçoit un numéro croissant (seq) : une extension demande « les prix depuis le
numéro N » et ne reçoit que ce qui a changé. La numérotation (epoch) est gardée d'un démarrage à l'autre.
"""
import bisect
import contextlib
import os
import re
import sqlite3
import threading
import time

PRICE_FIELDS = ("avg", "count", "total", "spanWeeks", "min", "max", "period", "fetchedAt")
KEY_RE = re.compile(r"^[0-9a-f-]{8,80}\|(L|UR|SR|R|PC|C)$")
SCHEMA = """
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS prices (
  key TEXT PRIMARY KEY, avg REAL, count INTEGER, total INTEGER, span_weeks REAL, min REAL, max REAL, period TEXT,
  fetched_at INTEGER, seq INTEGER, src TEXT);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
"""


def clean(v):
    """Prix reçu → entrée propre (mêmes champs que l'extension), ou None si invalide."""
    if not isinstance(v, dict):
        return None
    fa = v.get("fetchedAt")
    if not isinstance(fa, (int, float)) or isinstance(fa, bool) or fa <= 0:
        return None
    out = {}
    for f in PRICE_FIELDS:
        x = v.get(f)
        if f == "period":
            out[f] = str(x)[:20] if x is not None else None
        elif x is None or (isinstance(x, (int, float)) and not isinstance(x, bool)):
            out[f] = x
        else:
            return None
    out["fetchedAt"] = int(fa)
    return out


class PricePool:
    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()
        self.map = {}      # clé -> prix (dict des PRICE_FIELDS) : UN seul exemplaire par carte et rareté
        self.src = {}      # clé -> compte qui l'a relevé (pas renvoyé à ce compte)
        self.seq = {}      # clé -> numéro actuel
        self.order = []    # (numéro, clé) croissants
        self.n = 0
        self.rev = 0       # change à chaque modification (caches dérivés : prix suspects…)
        self._mem = sqlite3.connect(":memory:", check_same_thread=False) if path == ":memory:" else None   # tests, scripts
        if not self._mem:
            os.makedirs(os.path.dirname(path), exist_ok=True)
        with self._db() as c:
            c.executescript(SCHEMA)
            row = c.execute("SELECT v FROM meta WHERE k='pool_epoch'").fetchone()
            self.epoch = row[0] if row else os.urandom(6).hex()
            if not row:
                c.execute("INSERT INTO meta VALUES ('pool_epoch', ?)", (self.epoch,))
            for key, avg, cnt, tot, sw, mn, mx, per, fa, seq, src in c.execute(
                    "SELECT key, avg, count, total, span_weeks, min, max, period, fetched_at, seq, src FROM prices ORDER BY seq"):
                self.map[key] = {"avg": avg, "count": cnt, "total": tot, "spanWeeks": sw, "min": mn, "max": mx, "period": per, "fetchedAt": fa}
                self.src[key] = src
                self.seq[key] = seq
                self.order.append((seq, key))
                self.n = max(self.n, seq or 0)

    def _conn(self):
        if self._mem:
            return self._mem
        c = sqlite3.connect(self.path, timeout=30)
        c.execute("PRAGMA synchronous=NORMAL")
        return c

    @contextlib.contextmanager
    def _db(self):
        """1.64.0 (revue 23/12) : transaction puis fermeture de la connexion au fichier (laissée au ramasse-miettes avant,
        à chaque envoi de prix d'une extension). La base en mémoire (tests, scripts) reste ouverte."""
        c = self._conn()
        try:
            with c:
                yield c
        finally:
            if c is not self._mem:
                c.close()

    def __len__(self):
        return len(self.map)

    def get(self, key):
        return self.map.get(key)

    def upsert(self, sid, entries):
        """Prix relevés par un compte (ou lus dans sa base) : seuls les plus récents remplacent. Renvoie le nombre retenu."""
        rows = []
        with self.lock:
            for k, v in (entries.items() if isinstance(entries, dict) else entries):
                if not isinstance(k, str) or not KEY_RE.match(k):
                    continue
                e = clean(v)
                if not e:
                    continue
                cur = self.map.get(k)
                if cur is not None and (cur.get("fetchedAt") or 0) >= e["fetchedAt"]:
                    continue
                self.n += 1
                self.map[k], self.src[k], self.seq[k] = e, sid, self.n
                self.order.append((self.n, k))
                rows.append((k, e["avg"], e["count"], e["total"], e["spanWeeks"], e["min"], e["max"], e["period"], e["fetchedAt"], self.n, sid))
            if rows:
                self.rev += 1
                if len(self.order) > 3 * max(len(self.map), 1000):   # entrées remplacées : liste compactée
                    self.order = [(n, k) for n, k in self.order if self.seq.get(k) == n]
        if rows:
            with self._db() as c:
                c.executemany("INSERT INTO prices VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET avg=excluded.avg, "
                              "count=excluded.count, total=excluded.total, span_weeks=excluded.span_weeks, min=excluded.min, "
                              "max=excluded.max, period=excluded.period, fetched_at=excluded.fetched_at, seq=excluded.seq, src=excluded.src "
                              "WHERE excluded.fetched_at >= prices.fetched_at", rows)   # 1.44.0 : jamais un prix plus ancien (écritures concurrentes)
        return len(rows)

    def delta(self, sid, epoch, since, fresh, wanted=None, batch=2000, scan=40000):
        """Prix à envoyer à un compte depuis le numéro « since » : encore valables (fresh(prix)), pas relevés par lui,
        et, si « wanted » est donné, seulement ces clés (ses cartes et ses souhaits). Renvoie {"e", "s", "map", "more"}."""
        if epoch != self.epoch or not isinstance(since, int) or since < 0:
            since = 0
        out, last, scanned = {}, since, 0
        with self.lock:
            i = bisect.bisect_right(self.order, (since, "\uffff"))
            while i < len(self.order) and len(out) < batch and scanned < scan:
                n, k = self.order[i]
                i += 1
                scanned += 1
                last = n
                if self.seq.get(k) != n or self.src.get(k) == sid or (wanted is not None and k not in wanted):
                    continue
                v = self.map.get(k)
                if v and fresh(v):
                    out[k] = dict(v)
            more = i < len(self.order)
        return {"e": self.epoch, "s": last, "map": out, "more": more}

    def stats(self):
        with self.lock:
            by = {}
            for s in self.src.values():
                by[s] = by.get(s, 0) + 1
            return {"prices": len(self.map), "seq": self.n, "epoch": self.epoch, "bySource": by}
