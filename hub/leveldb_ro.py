"""Lecture SEULE du stockage chrome.storage.local d'une extension (LevelDB : fichiers .ldb + journal .log).

On ne lit jamais le dossier en place : il est d'abord copié (Chrome peut écrire pendant la lecture).
Aucune dépendance : décompression snappy et format LevelDB écrits ici.
"""
import glob
import json
import os
import shutil
import struct
import tempfile
import threading


def varint(b, i):
    r = s = 0
    while True:
        c = b[i]
        i += 1
        r |= (c & 0x7F) << s
        s += 7
        if c < 0x80:
            return r, i


def snappy(b):
    _, i = varint(b, 0)
    out = bytearray()
    while i < len(b):
        t = b[i]
        i += 1
        k = t & 3
        if k == 0:
            ln = t >> 2
            if ln >= 60:
                nb = ln - 59
                ln = int.from_bytes(b[i:i + nb], "little")
                i += nb
            ln += 1
            out += b[i:i + ln]
            i += ln
            continue
        if k == 1:
            ln = ((t >> 2) & 7) + 4
            o = ((t >> 5) << 8) | b[i]
            i += 1
        elif k == 2:
            ln = (t >> 2) + 1
            o = int.from_bytes(b[i:i + 2], "little")
            i += 2
        else:
            ln = (t >> 2) + 1
            o = int.from_bytes(b[i:i + 4], "little")
            i += 4
        if o <= 0 or o > len(out):
            raise ValueError("snappy : décalage invalide")
        start = len(out) - o
        while ln > 0:  # copie par tranches (même résultat qu'octet par octet, recouvrement compris)
            n = min(o, ln)
            out += out[start:start + n]
            start += n
            ln -= n
    return bytes(out)


def _read(p):
    with open(p, "rb") as f:
        return f.read()


def _log_records(data):
    """Enregistrements du journal .log (blocs de 32 Kio, fragments FIRST/MIDDLE/LAST)."""
    i = 0
    buf = b""
    while i + 7 <= len(data):
        left = 32768 - (i % 32768)
        if left < 7:
            i += left
            continue
        ln = struct.unpack("<H", data[i + 4:i + 6])[0]
        typ = data[i + 6]
        frag = data[i + 7:i + 7 + ln]
        if len(frag) < ln:  # fin tronquée (écriture en cours) : ignorée
            return
        i += 7 + ln
        if typ == 1:
            yield frag
        elif typ == 2:
            buf = frag
        elif typ == 3:
            buf += frag
        elif typ == 4:
            yield buf + frag
            buf = b""
        elif typ == 0:  # bloc de remplissage
            i += left - 7 - ln if left - 7 - ln > 0 else 0


TABLE_MAGIC = (0xdb4775248b80fb57).to_bytes(8, "little")


class Vanished(Exception):
    """Fichier supprimé (compactage) entre la liste du dossier et sa lecture."""


def _sst_entries(data):
    """Entrées (clé interne, valeur) d'une table .ldb."""
    # 1.64.0 (revue 23/12) : table en cours d'écriture (compactage) = pied de page sans le nombre magique de LevelDB :
    # refusée tout de suite (avant : décodage de données quelconques, qui pouvait aboutir et être gardé en cache).
    if len(data) < 48 or data[-8:] != TABLE_MAGIC:
        raise ValueError("table LevelDB incomplète (pas de nombre magique)")
    foot = data[-48:]
    _, i = varint(foot, 0)
    _, i = varint(foot, i)
    io, i = varint(foot, i)
    isz, i = varint(foot, i)

    def block(off, sz):
        raw = data[off:off + sz]
        return snappy(raw) if data[off + sz] == 1 else raw

    def entries(b):
        nres = struct.unpack("<I", b[-4:])[0]
        end = len(b) - 4 - 4 * nres
        i = 0
        key = b""
        while i < end:
            sh, i = varint(b, i)
            ns, i = varint(b, i)
            vl, i = varint(b, i)
            key = key[:sh] + b[i:i + ns]
            i += ns
            v = b[i:i + vl]
            i += vl
            yield key, v

    for _, handle in entries(block(io, isz)):
        o, j = varint(handle, 0)
        s, _ = varint(handle, j)
        for k, v in entries(block(o, s)):
            yield k, v


def _ldb_best(path):
    """{clé interne: (séquence, type, valeur)} d'une table .ldb (fichier jamais modifié une fois écrit)."""
    best = {}
    data = _read(path)
    for ik, v in _sst_entries(data):
        tag = int.from_bytes(ik[-8:], "little")
        k, seq, typ = ik[:-8], tag >> 8, tag & 0xFF
        if k not in best or best[k][0] < seq:
            best[k] = (seq, typ, v)
    return best


def _merge_log(best, data):
    for rec in _log_records(data):
        if len(rec) < 12:
            continue
        seq = struct.unpack("<Q", rec[:8])[0]
        cnt = struct.unpack("<I", rec[8:12])[0]
        i = 12
        try:
            for n in range(cnt):
                t = rec[i]
                i += 1
                kl, i = varint(rec, i)
                k = rec[i:i + kl]
                i += kl
                v = b""
                if t == 1:
                    vl, i = varint(rec, i)
                    v = rec[i:i + vl]
                    i += vl
                if k not in best or best[k][0] <= seq + n:
                    best[k] = (seq + n, t, v)
        except IndexError:
            continue


def _combine(tables, logs):
    best = {}
    for t in tables:
        for k, e in t.items():
            if k not in best or best[k][0] < e[0]:
                best[k] = e
    for data in logs:
        _merge_log(best, data)
    return {k: (t, v) for k, (_, t, v) in best.items()}


def read_raw(path):
    """Dernière version de chaque clé : {clé: (type, valeur)} (type 1 = valeur, 0 = supprimée)."""
    for attempt in range(3):
        tables, logs, vanished = [], [], False
        for p in glob.glob(os.path.join(path, "*.ldb")):
            try:
                tables.append(_ldb_best(p))
            except FileNotFoundError:
                vanished = True
            except Exception:
                continue  # table illisible (copiée pendant un compactage) : on garde le reste
        for p in sorted(glob.glob(os.path.join(path, "*.log"))):
            try:
                logs.append(_read(p))
            except FileNotFoundError:   # 1.64.0 (revue 23/12) : journal supprimé entre la liste et la lecture (dossier vivant
                vanished = True         # d'IndexedDB) : avant, toute la lecture échouait ; maintenant on relit le dossier
        if not vanished or attempt == 2:
            return _combine(tables, logs)


_LDB_CACHE = {}  # (dossier source, nom, taille, date) -> entrées décodées
_LDB_LOCK = threading.Lock()


def read_raw_live(src, keep_key=None, tag=None):
    """Comme read_raw, sur le dossier vivant de Chrome : les tables .ldb (immuables) sont décodées une seule fois et
    gardées en mémoire ; seul le journal .log, qui change, est recopié et relu à chaque fois.
    keep_key (1.26.1, PC à court de mémoire le 19/12) : ne garder en mémoire que les entrées utiles (ex. la table des
    prix d'IndexedDB, sans l'historique des tirages ni les descriptions : ~150 Mo économisés par compte)."""
    for attempt in range(3):
        try:
            return _read_raw_live_once(src, keep_key, tag, last=attempt == 2)
        except Vanished:
            continue   # 1.64.0 (revue 23/12) : compactage pendant la lecture → dossier relu (sinon données en partie anciennes)
    return {}


def _read_raw_live_once(src, keep_key, tag, last):
    tables, logs, keep = [], [], set()
    try:
        names = os.listdir(src)
    except FileNotFoundError:
        return {}
    for name in names:
        p = os.path.join(src, name)
        if not name.endswith((".ldb", ".log")):
            continue
        try:
            st = os.stat(p)
        except FileNotFoundError:
            if last:
                continue  # supprimé par un compactage
            raise Vanished(name)
        if name.endswith(".ldb"):
            key = (src, name, st.st_size, st.st_mtime_ns, tag)
            keep.add(key)
            with _LDB_LOCK:
                hit = _LDB_CACHE.get(key)
            if hit is None:
                try:
                    hit = _ldb_best(p)  # lecture d'un bloc : le fichier ne change plus une fois écrit
                except FileNotFoundError:
                    if last:
                        continue
                    raise Vanished(name)
                except Exception:
                    continue
                if keep_key is not None:
                    hit = {k: v for k, v in hit.items() if keep_key(k)}
                with _LDB_LOCK:
                    _LDB_CACHE[key] = hit
            tables.append(hit)
        elif name.endswith(".log"):
            try:
                logs.append((name, _read(p)))
            except FileNotFoundError:
                if not last:
                    raise Vanished(name)
    with _LDB_LOCK:  # tables disparues (compactage) : oubliées
        for k in [k for k in _LDB_CACHE if k[0] == src and k not in keep]:
            del _LDB_CACHE[k]
    return _combine(tables, [d for _, d in sorted(logs)])


def to_json(raw):
    out = {}
    for k, (t, v) in raw.items():
        if t != 1:
            continue
        try:
            out[k.decode("utf-8")] = json.loads(v.decode("utf-8"))
        except Exception:
            pass
    return out


def read_dir(path):
    """Toutes les clés JSON d'un dossier LevelDB (déjà copié) → dict."""
    return to_json(read_raw(path))


def copy_dir(path):
    """Copie les fichiers utiles d'un dossier LevelDB (sans le verrou LOCK) ; renvoie le dossier temporaire."""
    tmp = tempfile.mkdtemp(prefix="wmr-")
    for name in os.listdir(path):
        if name.endswith((".ldb", ".log")) or name.startswith(("CURRENT", "MANIFEST")):
            try:
                shutil.copyfile(os.path.join(path, name), os.path.join(tmp, name))
            except FileNotFoundError:
                pass  # supprimé par un compactage pendant la copie
    return tmp


def read_live_dir(path):
    """Toutes les clés JSON du dossier vivant de Chrome (tables en cache, journal relu)."""
    return to_json(read_raw_live(path))
