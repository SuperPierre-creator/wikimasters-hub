"""Mémoire longue du hub ( — 20/12/2026).

Base SQLite (data/hub.db, mode WAL) qui garde TOUT l'historique des comptes, alimentée à partir de ce que le hub lit déjà
sur le disque (stockage des extensions) : ventes, mises en vente, tirages, défausses, étiquettes, totaux du jour, succès,
dépenses des enchères auto. Les extensions pourront ensuite raccourcir leurs propres historiques (7 / 30 jours) sans
rien perdre : le hub garde tout. Insertion idempotente (clés naturelles) : relire deux fois la même chose ne double rien.

Écritures faites par UN fil de fond (file d'attente) : la relecture du disque et les pages ne l'attendent jamais.
"""
import contextlib
import os
import queue
import sqlite3
import threading
import time

SCHEMA = """
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS sales (
  sid TEXT NOT NULL, auction_id TEXT NOT NULL, card_id TEXT, user_card_id TEXT, title TEXT, rarity TEXT,
  base INTEGER, status TEXT, final_price INTEGER, ended_at TEXT,
  listed_at TEXT, duration_min INTEGER, score REAL, loop INTEGER, mkt_avg REAL,
  PRIMARY KEY (sid, auction_id));
CREATE TABLE IF NOT EXISTS listings (
  sid TEXT NOT NULL, at TEXT NOT NULL, card_id TEXT NOT NULL, auction_id TEXT, base INTEGER, duration_min INTEGER,
  ok INTEGER, error TEXT, loop INTEGER, score REAL, mkt_avg REAL, mkt_count INTEGER,
  PRIMARY KEY (sid, at, card_id));
CREATE TABLE IF NOT EXISTS pulls (
  sid TEXT NOT NULL, seq INTEGER NOT NULL, at TEXT, card_id TEXT, user_card_id TEXT, title TEXT, rarity TEXT, pack TEXT,
  PRIMARY KEY (sid, seq));
CREATE TABLE IF NOT EXISTS discards (
  sid TEXT NOT NULL, user_card_id TEXT NOT NULL, at TEXT NOT NULL, title TEXT, rarity TEXT, ok INTEGER,
  PRIMARY KEY (sid, user_card_id, at));
CREATE TABLE IF NOT EXISTS tags (
  sid TEXT NOT NULL, at TEXT NOT NULL, title TEXT NOT NULL, tag TEXT NOT NULL, keyword TEXT,
  PRIMARY KEY (sid, at, title, tag));
CREATE TABLE IF NOT EXISTS daily (
  sid TEXT NOT NULL, day TEXT NOT NULL, balance INTEGER, value INTEGER, cards INTEGER, pulls INTEGER, sold INTEGER,
  achievements INTEGER, at INTEGER, PRIMARY KEY (sid, day));
CREATE TABLE IF NOT EXISTS achievements (
  sid TEXT NOT NULL, at TEXT NOT NULL, title TEXT NOT NULL, amount INTEGER, PRIMARY KEY (sid, at, title));
CREATE TABLE IF NOT EXISTS snipe_spend (
  sid TEXT NOT NULL, at TEXT NOT NULL, title TEXT, amount INTEGER, snipe_id TEXT, PRIMARY KEY (sid, at, snipe_id));
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
CREATE INDEX IF NOT EXISTS sales_end ON sales (ended_at);
CREATE INDEX IF NOT EXISTS pulls_at ON pulls (at);
"""

TABLES = ("sales", "listings", "pulls", "discards", "tags", "daily", "achievements", "snipe_spend")


def _i(v):
    try:
        return int(v) if v is not None and v != "" else None
    except (TypeError, ValueError):
        return None


def _f(v):
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def _s(v, n=400):
    return str(v)[:n] if v is not None else None


def rows_from_raw(sid, raw):
    """Données brutes du stockage d'une extension → lignes par table (sans les tirages, lus dans IndexedDB)."""
    out = {t: [] for t in TABLES}
    log = {}
    for s in raw.get("salesLog") or []:
        if not isinstance(s, dict):
            continue
        mkt = s.get("mkt") if isinstance(s.get("mkt"), dict) else {}
        cid = s.get("card_id") or s.get("cardId")
        if s.get("at") and cid:
            out["listings"].append((sid, _s(s["at"], 40), _s(cid, 80), _s(s.get("auctionId"), 80), _i(s.get("base_amount")),
                                    _i(s.get("duration_minutes")), 0 if s.get("error") else 1, _s(s.get("error")), 1 if s.get("loop") else 0,
                                    _f(s.get("score")), _f(mkt.get("avg")), _i(mkt.get("count"))))
        if s.get("auctionId"):
            log[s["auctionId"]] = s
    seen = set()
    for h in raw.get("salesHistory") or []:
        if not isinstance(h, dict) or not h.get("auctionId"):
            continue
        s = log.get(h["auctionId"]) or {}
        mkt = s.get("mkt") if isinstance(s.get("mkt"), dict) else {}
        seen.add(h["auctionId"])
        out["sales"].append((sid, _s(h["auctionId"], 80), _s(h.get("cardId"), 80), _s(h.get("userCardId"), 80), _s(h.get("title")),
                             _s(h.get("rarity"), 4), _i(h.get("base") if h.get("base") is not None else s.get("base_amount")),
                             _s(h.get("status"), 40), _i(h.get("finalPrice")), _s(h.get("endedAt"), 40), _s(s.get("at"), 40),
                             _i(s.get("duration_minutes")), _f(s.get("score")), 1 if s.get("loop") else 0, _f(mkt.get("avg"))))
    for x in raw.get("soldLog") or []:   # ventes vues par l'extension avant d'être dans l'historique relu
        if isinstance(x, dict) and x.get("auctionId") and x["auctionId"] not in seen:
            out["sales"].append((sid, _s(x["auctionId"], 80), None, None, _s(x.get("title")), _s(x.get("rarity"), 4), None,
                                 "settled_sold", _i(x.get("price")), _s(x.get("at"), 40), None, None, None, None, None))
    for d in raw.get("discardLog") or []:
        if isinstance(d, dict) and d.get("id") and d.get("at"):
            out["discards"].append((sid, _s(d["id"], 80), _s(d["at"], 40), _s(d.get("title")), _s(d.get("rarity"), 4), 1 if d.get("ok") else 0))
    for e in raw.get("tagLog") or []:
        if isinstance(e, dict) and e.get("at") and e.get("title") and e.get("tag"):
            out["tags"].append((sid, _s(e["at"], 40), _s(e["title"]), _s(e["tag"], 80), _s(e.get("keyword"), 200)))
    for day, v in (raw.get("dailyStats") or {}).items():
        if isinstance(v, dict):
            out["daily"].append((sid, _s(day, 12), _i(v.get("balance")), _i(v.get("value")), _i(v.get("cards")), _i(v.get("pulls")),
                                 _i(v.get("sold")), _i(v.get("achievements")), _i(v.get("at"))))
    for a in raw.get("achievementsLog") or []:
        if isinstance(a, dict) and a.get("at") and a.get("title"):
            out["achievements"].append((sid, _s(a["at"], 40), _s(a["title"]), _i(a.get("amount"))))
    for a in raw.get("snipeSpend") or []:
        if isinstance(a, dict) and a.get("at"):
            out["snipe_spend"].append((sid, _s(a["at"], 40), _s(a.get("title")), _i(a.get("amount")), _s(a.get("sid") or "", 80)))
    return out


def pull_rows(sid, pulls):
    """Tirages (table IndexedDB « pulls » de l'extension, clé = numéro) → lignes."""
    rows = []
    for seq, p in pulls.items() if isinstance(pulls, dict) else enumerate(pulls or []):
        if not isinstance(p, dict):
            continue
        n = _i(p.get("seq") if p.get("seq") is not None else seq)
        if n is None:
            continue
        rows.append((sid, n, _s(p.get("at"), 40), _s(p.get("cardId"), 80), _s(p.get("userCardId"), 80), _s(p.get("title")),
                     _s(p.get("rarity"), 4), _s(p.get("pack"), 20)))
    return rows


# Mise à jour : les ventes s'enrichissent (vente relue plus tard avec son prix final, score connu après coup).
UPSERT = {
    "sales": ("INSERT INTO sales VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(sid, auction_id) DO UPDATE SET "
              "card_id=COALESCE(excluded.card_id, card_id), user_card_id=COALESCE(excluded.user_card_id, user_card_id), "
              "title=COALESCE(excluded.title, title), rarity=COALESCE(excluded.rarity, rarity), base=COALESCE(excluded.base, base), "
              "status=CASE WHEN excluded.card_id IS NULL AND status IS NOT NULL THEN status ELSE COALESCE(excluded.status, status) END, "
              "final_price=COALESCE(excluded.final_price, final_price), ended_at=COALESCE(excluded.ended_at, ended_at), "
              "listed_at=COALESCE(excluded.listed_at, listed_at), duration_min=COALESCE(excluded.duration_min, duration_min), "
              "score=COALESCE(excluded.score, score), loop=COALESCE(excluded.loop, loop), mkt_avg=COALESCE(excluded.mkt_avg, mkt_avg) "
              # 1.44.0 (relecture neuve I1) : rien n'est réécrit quand rien ne change (≈ 11 Gio / jour d'écritures SSD sinon)
              "WHERE COALESCE(excluded.card_id, card_id) IS NOT card_id OR COALESCE(excluded.base, base) IS NOT base "
              "OR (excluded.card_id IS NOT NULL AND excluded.status IS NOT status) OR COALESCE(excluded.final_price, final_price) IS NOT final_price "
              "OR COALESCE(excluded.ended_at, ended_at) IS NOT ended_at OR COALESCE(excluded.listed_at, listed_at) IS NOT listed_at "
              "OR COALESCE(excluded.duration_min, duration_min) IS NOT duration_min OR COALESCE(excluded.score, score) IS NOT score "
              "OR COALESCE(excluded.mkt_avg, mkt_avg) IS NOT mkt_avg OR COALESCE(excluded.title, title) IS NOT title "
              "OR COALESCE(excluded.user_card_id, user_card_id) IS NOT user_card_id"),
    "daily": ("INSERT INTO daily VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(sid, day) DO UPDATE SET balance=excluded.balance, "
              "value=excluded.value, cards=excluded.cards, pulls=excluded.pulls, sold=excluded.sold, "
              "achievements=excluded.achievements, at=excluded.at WHERE excluded.at IS NOT daily.at OR excluded.balance IS NOT daily.balance"),
}
INSERT = {"listings": 12, "pulls": 8, "discards": 6, "tags": 5, "achievements": 4, "snipe_spend": 5}


class History:
    """Base de l'historique long. ingest_pulls() dépose les tirages, écrits par un fil unique ; les lignes du stockage des
    extensions sont écrites directement par la relecture du disque (write). 1.64.0 (revue 23/12) : ingest() retiré (plus
    appelé depuis 1.33.0)."""

    def __init__(self, path):
        self.path = path
        os.makedirs(os.path.dirname(path), exist_ok=True)
        self.q = queue.Queue(maxsize=200)
        self.lock = threading.Lock()
        self.stats = {"ingested": 0, "errors": 0, "lastAt": None, "lastError": None}
        with self._db() as c:
            c.executescript(SCHEMA)
        self.thread = None

    def _conn(self):
        c = sqlite3.connect(self.path, timeout=30)
        c.execute("PRAGMA synchronous=NORMAL")   # WAL : sûr après une coupure, sans fsync à chaque transaction
        return c

    @contextlib.contextmanager
    def _db(self):
        """1.64.0 (revue 23/12) : transaction PUIS fermeture de la connexion. « with sqlite3.connect() » valide la
        transaction mais ne ferme pas : chaque appel (dont ready() à chaque contact de toutes les extensions) laissait la
        fermeture au ramasse-miettes."""
        c = self._conn()
        try:
            with c:
                yield c
        finally:
            c.close()

    def start(self):
        if not self.thread:
            self.thread = threading.Thread(target=self._run, name="historique", daemon=True)
            self.thread.start()

    def ingest_pulls(self, sid, pulls):
        try:
            self.q.put_nowait(("pulls", sid, pull_rows(sid, pulls)))
        except queue.Full:
            pass

    def write(self, kind, sid, rows):
        """Écriture directe (fil de fond, ou tests)."""
        with self._db() as c:
            if kind == "pulls":
                c.executemany(f"INSERT OR IGNORE INTO pulls VALUES ({','.join('?' * 8)})", rows)
            else:
                for t, lst in rows.items():
                    if not lst:
                        continue
                    if t in UPSERT:
                        c.executemany(UPSERT[t], lst)
                    else:
                        c.executemany(f"INSERT OR IGNORE INTO {t} VALUES ({','.join('?' * INSERT[t])})", lst)
            # 1.44.0 : repère de versement réécrit au plus toutes les 10 min (sert à l'accord d'allègement, fenêtre de 3 h)
            c.execute("INSERT INTO meta VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v WHERE CAST(excluded.v AS INTEGER) - CAST(meta.v AS INTEGER) > 600",
                      (f"{kind}:{sid}", str(int(time.time()))))

    def _run(self):
        while True:
            kind, sid, rows = self.q.get()
            try:
                self.write(kind, sid, rows)
                with self.lock:
                    self.stats["ingested"] += 1
                    self.stats["lastAt"] = int(time.time())
            except Exception as e:  # noqa: BLE001 — jamais bloquant pour le hub
                with self.lock:
                    self.stats["errors"] += 1
                    self.stats["lastError"] = f"{type(e).__name__}: {e}"[:200]
            finally:
                rows = None

    def account(self, sid, now_iso, day_ago_iso, sold_keep=400):
        """Totaux d'un compte tirés de la mémoire longue : le hub ne dépend plus des historiques gardés par
        l'extension, qui pourront être raccourcis (7 / 30 jours) sans changer ses chiffres."""
        with self._db() as c:
            q = lambda sql, *a: c.execute(sql, (sid, *a)).fetchall()
            sold = q("SELECT ended_at, title, rarity, final_price, auction_id FROM sales WHERE sid=? AND status='settled_sold' "
                     "ORDER BY ended_at DESC LIMIT ?", sold_keep)
            sold_n = q("SELECT COUNT(*) FROM sales WHERE sid=? AND status='settled_sold'")[0][0]
            disc = dict(q("SELECT rarity, COUNT(*) FROM discards WHERE sid=? AND ok=1 GROUP BY rarity"))
            disc24 = q("SELECT COUNT(*) FROM discards WHERE sid=? AND ok=1 AND at>=?", day_ago_iso)[0][0]
            lst = q("SELECT SUM(ok), SUM(1-ok) FROM listings WHERE sid=? AND at>=?", day_ago_iso)[0]
            ach = q("SELECT COALESCE(SUM(amount),0) FROM achievements WHERE sid=?")[0][0]
            spend = q("SELECT COALESCE(SUM(amount),0) FROM snipe_spend WHERE sid=?")[0][0]
            sales = q("SELECT ended_at, card_id, rarity, base, status, final_price, duration_min, score FROM sales "
                      "WHERE sid=? AND card_id IS NOT NULL AND status IN ('settled_sold','settled_unsold') ORDER BY ended_at")
        return {"sold": [{"at": a, "title": t, "rarity": r, "price": p, "auctionId": i} for a, t, r, p, i in reversed(sold)],
                "soldCount": sold_n, "discard": {"total": sum(disc.values()), "byRarity": disc, "last24h": disc24},
                "listings24h": lst[0] or 0, "listingErrors24h": lst[1] or 0, "achievements": ach, "snipeSpent": spend, "sales": sales}

    def sales_analysis(self, days, price_of, now=None):
        """Ce qui se vend (1.39.0) : enchères terminées des `days` derniers jours, tous comptes.
        price_of(card_id, rarity) → prix moyen actuel du pool (repli quand le prix du marché à la mise en vente manque)."""
        from datetime import datetime, timedelta, timezone
        now = now or datetime.now(timezone.utc)
        since = (now - timedelta(days=days)).isoformat()
        with self._db() as c:
            rows = c.execute("SELECT sid, card_id, title, rarity, base, status, final_price, ended_at, duration_min, mkt_avg FROM sales "
                             "WHERE status IN ('settled_sold','settled_unsold') AND ended_at >= ? ORDER BY ended_at", (since,)).fetchall()
            first = c.execute("SELECT MIN(ended_at) FROM sales WHERE status IN ('settled_sold','settled_unsold')").fetchone()[0]

        def bucket():
            return {"n": 0, "sold": 0, "w": 0}

        def add(d, k, sold, price):
            b = d.setdefault(k, bucket())
            b["n"] += 1
            if sold:
                b["sold"] += 1
                b["w"] += price or 0

        by = {k: {} for k in ("rarity", "ratio", "hour", "duration", "tour", "account")}
        titles, tours = {}, {}
        for sid, cid, title, rar, base, status, price, end, dur, mkt in rows:
            sold = status == "settled_sold"
            add(by["rarity"], rar or "?", sold, price)
            avg = mkt or (price_of(cid, rar) if cid else None)
            if base and avg:
                r = base / avg
                band = "≤ 50 %" if r <= .5 else "50–80 %" if r <= .8 else "80–100 %" if r <= 1.0 else "100–120 %" if r <= 1.2 else "> 120 %"
                add(by["ratio"], band, sold, price)
            try:
                h = datetime.fromisoformat(str(end).replace("Z", "+00:00")).astimezone().hour
                add(by["hour"], f"{h:02d} h", sold, price)
            except ValueError:
                pass
            add(by["duration"], f"{dur} min" if dur else "?", sold, price)
            add(by["account"], sid, sold, price)
            key = (sid, cid or title)
            n = tours.get(key, 0) + 1   # tour de mise en vente de cet exemplaire (les invendus reviennent)
            tours[key] = 0 if sold else n
            add(by["tour"], str(min(n, 5)) + ("+" if n >= 5 else ""), sold, price)
            t = titles.setdefault((title or "?", rar or "?"), {"n": 0, "sold": 0, "w": 0})
            t["n"] += 1
            if sold:
                t["sold"] += 1
                t["w"] += price or 0
        span_h = max(1.0, min(days * 24.0, (now - datetime.fromisoformat(str(first).replace("Z", "+00:00"))).total_seconds() / 3600)) if first else days * 24.0
        out = {k: [{"key": kk, **v, "rate": round(100 * v["sold"] / v["n"], 1) if v["n"] else 0,
                    "wPerListing": round(v["w"] / v["n"], 1) if v["n"] else 0} for kk, v in sorted(d.items())] for k, d in by.items()}
        for a in out["account"]:
            a["wPerHour"] = round(a["w"] / span_h, 1)
        top = sorted(titles.items(), key=lambda kv: -kv[1]["w"])[:25]
        never = sorted(((k, v) for k, v in titles.items() if v["sold"] == 0 and v["n"] >= 3), key=lambda kv: -kv[1]["n"])[:25]
        return {"days": days, "hours": round(span_h), "listings": len(rows), "sold": sum(1 for r in rows if r[5] == "settled_sold"),
                "w": sum(r[6] or 0 for r in rows if r[5] == "settled_sold"), **out,
                "top": [{"title": k[0], "rarity": k[1], **v} for k, v in top], "never": [{"title": k[0], "rarity": k[1], **v} for k, v in never]}

    def tag_keywords(self, sid, titles):
        """Dernier mot-clé de RÈGLE posé par ce compte sur chaque titre (1.53.0, échange automatique : le receveur garde le
        mot-clé d'origine, ex. « Viking* », au lieu de « échange auto »). Renvoie {titre: mot-clé}."""
        out = {}
        with self._db() as c:
            for t in titles:
                r = c.execute("SELECT keyword FROM tags WHERE sid=? AND title=? AND keyword IS NOT NULL AND keyword <> '' "
                              "AND keyword NOT IN ('échange auto', 'récap du PC') AND tag NOT LIKE '− %' ORDER BY at DESC LIMIT 1", (sid, t)).fetchone()
                if r:
                    out[t] = r[0]
        return out

    def unsold_streaks(self, min_n):
        """Cartes non vendues au moins `min_n` fois depuis leur dernière vente (ou jamais vendues), par compte (1.47.0).
        Renvoie {compte: {"carte|rareté": n}}."""
        out = {}
        # 1.64.0 (revue 23/12) : dernière vente de chaque carte calculée UNE fois (table intermédiaire) au lieu d'une
        # sous-requête par invendu (parcours de toutes les ventes du compte à chaque ligne) : 6,6 s → 0,04 s sur plus de
        # 20 000 ventes. Les 6,6 s bloquaient le contact des extensions toutes les 10 min (réponses lentes du pont). Même résultat.
        with self._db() as c:
            rows = c.execute(
                "WITH ls AS (SELECT sid, card_id, rarity, MAX(ended_at) AS m FROM sales WHERE status='settled_sold' AND card_id IS NOT NULL "
                "GROUP BY sid, card_id, rarity) "
                "SELECT s.sid, s.card_id, s.rarity, COUNT(*) FROM sales s LEFT JOIN ls ON ls.sid=s.sid AND ls.card_id=s.card_id AND ls.rarity=s.rarity "
                "WHERE s.status='settled_unsold' AND s.card_id IS NOT NULL AND s.ended_at > COALESCE(ls.m, '') "
                "GROUP BY s.sid, s.card_id, s.rarity HAVING COUNT(*) >= ?", (min_n,)).fetchall()
        for sid, cid, rar, n in rows:
            out.setdefault(sid, {})[f"{cid}|{rar}"] = n
        return out

    def ready(self, sid, max_age=3 * 3600):
        """Le hub a-t-il versé récemment l'historique ET les tirages de ce compte ? (condition de l'allègement)"""
        now = time.time()
        with self._db() as c:
            m = dict(c.execute("SELECT k, v FROM meta WHERE k IN (?, ?)", (f"raw:{sid}", f"pulls:{sid}")).fetchall())
        return all(now - int(m.get(k) or 0) < max_age for k in (f"raw:{sid}", f"pulls:{sid}"))

    def counts(self):
        """Nombre de lignes par table et par compte (contrôle de l'import)."""
        out = {}
        with self._db() as c:
            for t in TABLES:
                out[t] = dict(c.execute(f"SELECT sid, COUNT(*) FROM {t} GROUP BY sid").fetchall())
            first = dict(c.execute("SELECT 'sales', MIN(ended_at) FROM sales UNION ALL SELECT 'pulls', MIN(at) FROM pulls "
                                   "UNION ALL SELECT 'discards', MIN(at) FROM discards").fetchall())
        with self.lock:
            st = dict(self.stats)
        return {"tables": out, "oldest": first, "worker": st, "queue": self.q.qsize(),
                "sizeMB": round(sum(os.path.getsize(self.path + s) for s in ("", "-wal") if os.path.exists(self.path + s)) / 2**20, 1)}
