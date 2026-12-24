"""Lecture SEULE de la base IndexedDB « wma » de l'extension (tables « prices », « pulls » et, depuis 1.66.0,
« collection »), copiée depuis le disque.

Format Chrome : LevelDB ; clé = préfixe (base, table, index) + clé IndexedDB encodée ;
valeur = version (varint) + enveloppe Blink (0xFF 0x15 [0xFE + 12 octets]) + sérialisation V8 (0xFF 0x10 …).
Seul le sous-ensemble V8 utilisé par l'extension est décodé (objets, tableaux, chaînes, nombres, booléens, null,
undefined, renvois vers un objet déjà lu).
"""
import math
import os
import struct

import leveldb_ro

PRICES_STORE = 2  # ordre de création dans lib/db.js : pulls=1, prices=2, summaries=3, collection=4 (extension ≥ 0.79.0)
COLLECTION_STORE = 4  # 1.66.0 : numéro par défaut ; retrouvé par son nom dans les métadonnées de la base (store_ids)
COLLECTION_NAME = "collection"
_UNDEF = object()  # valeur JavaScript « undefined » (distincte de null)


class V8Error(ValueError):
    pass


class _V8:
    def __init__(self, b, i, json_like=False):
        self.b, self.i = b, i
        self.json_like = json_like
        self.objs = []  # objets et tableaux dans l'ordre de lecture (renvois « ^ » de V8)

    def byte(self):
        c = self.b[self.i]
        self.i += 1
        return c

    def varint(self):
        r, self.i = leveldb_ro.varint(self.b, self.i)
        return r

    def raw(self, n):
        s = self.b[self.i:self.i + n]
        if len(s) < n:
            raise V8Error("fin inattendue")
        self.i += n
        return s

    def value(self):
        while True:
            t = self.byte()
            if t == 0x00:  # remplissage
                continue
            if t == 0xFF:  # version (peut réapparaître)
                self.varint()
                continue
            break
        c = chr(t)
        if c == "_":
            return _UNDEF if self.json_like else None
        if c == "0":
            return None
        if c == "^":  # 1.66.0 : renvoi vers un objet déjà lu dans la même valeur
            n = self.varint()
            if n >= len(self.objs):
                raise V8Error("renvoi V8 invalide")
            return self.objs[n]
        if c == "T":
            return True
        if c == "F":
            return False
        if c == "I":
            z = self.varint()
            return (z >> 1) ^ -(z & 1)
        if c == "U":
            return self.varint()
        if c == "N" or c == "D":
            v = struct.unpack("<d", self.raw(8))[0]
            if c == "D":  # date : objet numéroté par V8 comme les autres (renvois « ^ »)
                self.objs.append(v)
                return v
            if self.json_like and not math.isfinite(v):
                return None  # comme JSON.stringify (NaN, Infinity → null)
            return int(v) if v.is_integer() and abs(v) < 2 ** 53 else v
        if c == '"':
            return self.raw(self.varint()).decode("latin-1")
        if c == "c":
            return self.raw(self.varint()).decode("utf-16-le")
        if c == "S":
            return self.raw(self.varint()).decode("utf-8")
        if c == "o":
            out = {}
            self.objs.append(out)
            while True:
                if self.b[self.i] == ord("{"):
                    self.i += 1
                    self.varint()
                    return out
                k = self.value()
                v = self.value()
                if v is _UNDEF:  # comme JSON.stringify : champ « undefined » absent
                    continue
                out[str(k)] = v
        if c == "A":  # tableau dense
            n = self.varint()
            arr = []
            self.objs.append(arr)
            for _ in range(n):
                v = self.value()
                arr.append(None if v is _UNDEF else v)
            while self.b[self.i] != ord("$"):  # propriétés supplémentaires éventuelles
                self.value()
                self.value()
            self.i += 1
            self.varint()
            self.varint()
            return arr
        if c == "a":  # tableau creux
            n = self.varint()
            arr = [None] * n
            self.objs.append(arr)
            while self.b[self.i] != ord("@"):
                k = self.value()
                v = self.value()
                if isinstance(k, int) and 0 <= k < n:
                    arr[k] = None if v is _UNDEF else v
            self.i += 1
            self.varint()
            self.varint()
            return arr
        raise V8Error(f"balise V8 non gérée : {t:#x}")


def decode_value(v, json_like=False):
    """Valeur IndexedDB brute → objet Python. json_like (1.66.0) : comme la même valeur passée par JSON.stringify
    (champs « undefined » retirés, NaN / Infinity → null) — pour comparer avec les envois de l'extension."""
    _, i = leveldb_ro.varint(v, 0)  # version des données de la table
    if v[i] == 0xFF and v[i + 1] >= 0x11:  # enveloppe Blink
        i += 2
        if v[i] == 0xFE:  # remorque Blink : décalage 8 octets + taille 4 octets
            i += 13
    r = _V8(v, i, json_like).value()
    return None if r is _UNDEF else r


def decode_key(b, i):
    """Clé IndexedDB encodée (type chaîne 0x01 ou nombre 0x03)."""
    t = b[i]
    i += 1
    if t == 0x01:
        n, i = leveldb_ro.varint(b, i)
        return b[i:i + 2 * n].decode("utf-16-be"), i + 2 * n
    if t == 0x03:
        return struct.unpack("<d", b[i:i + 8])[0], i + 8
    raise V8Error(f"type de clé non géré : {t}")


def split_prefix(k):
    b = k[0]
    dl, ol, il = (b >> 5) + 1, ((b >> 2) & 7) + 1, (b & 3) + 1
    n = 1 + dl + ol + il
    if len(k) < n:
        return None
    db = int.from_bytes(k[1:1 + dl], "little")
    st = int.from_bytes(k[1 + dl:1 + dl + ol], "little")
    ix = int.from_bytes(k[1 + dl + ol:n], "little")
    return db, st, ix, n


def read_store(path, store_id):
    """{clé: valeur} d'une table (données, index_id 1) d'un dossier IndexedDB déjà copié."""
    return store_from_raw(leveldb_ro.read_raw(path), store_id)


def store_from_raw(raw, store_id, json_like=False):
    out = {}
    for k, (t, v) in raw.items():
        if t != 1 or not k:
            continue
        p = split_prefix(k)
        if not p or not p[0] or p[1] != store_id or p[2] != 1:
            continue
        try:
            key, _ = decode_key(k, p[3])
            out[key] = decode_value(v, json_like)
        except (V8Error, IndexError, UnicodeDecodeError, struct.error):
            continue
    return out


def store_ids(raw):
    """1.66.0 : {nom de table: numéro} d'après les métadonnées de la base (clé « noms des tables » : préfixe (base, 0, 0),
    octet 200, nom en UTF-16 précédé de sa longueur ; valeur = numéro). Une seule base par extension (« wma »)."""
    out = {}
    for k, (t, v) in raw.items():
        if t != 1 or not k:
            continue
        p = split_prefix(k)
        if not p or not p[0] or p[1] != 0 or p[2] != 0:
            continue
        i = p[3]
        if i >= len(k) or k[i] != 200:
            continue
        try:
            n, j = leveldb_ro.varint(k, i + 1)
            name = k[j:j + 2 * n].decode("utf-16-be")
            out[name] = leveldb_ro.varint(v, 0)[0]
        except (IndexError, UnicodeDecodeError):
            continue
    return out


def collection_from_raw(raw):
    """1.66.0 (extension ≥ 0.79.0) : collection reconstruite depuis la table IndexedDB « collection » (une ligne
    par exemplaire : clé « identifiant#n », valeur {o: rang, c: entrée} ; ligne 0 : {n: nombre de lignes, top: autres
    champs}). Même forme que la clé « collection » de chrome.storage.local : {**top, "items": [...]} dans l'ordre des rangs
    (doublons d'identifiant compris). None si la base n'a pas cette table ou si elle est vide (collection jamais chargée)."""
    ids = store_ids(raw)
    # Table retrouvée par son nom (vérifié le 23/12 sur un vrai profil : pulls=1, prices=2, summaries=3, collection=4) ;
    # numéro par défaut seulement si les métadonnées manquent à la lecture (ne doit pas arriver).
    sid = ids.get(COLLECTION_NAME, None if ids else COLLECTION_STORE)
    if sid is None:
        return None   # profil pas encore migré (extension < 0.79.0) : la collection est dans chrome.storage.local
    rows = store_from_raw(raw, sid, json_like=True)
    if not rows:
        return None
    meta = None
    items = []
    for k, v in rows.items():
        if isinstance(k, float) and k == 0:
            meta = v if isinstance(v, dict) else None
        elif isinstance(k, str) and isinstance(v, dict) and isinstance(v.get("o"), (int, float)) and not isinstance(v.get("o"), bool):
            items.append((v["o"], k, v.get("c")))
    items.sort(key=lambda x: (x[0], x[1]))
    # 1.66.1 (relecture du 23/12) : nombre de lignes noté dans la ligne 0 vérifié. Lecture partielle (fichier disparu
    # pendant un compactage) ou ligne 0 absente → erreur : l'appelant garde la valeur précédente au lieu d'une collection
    # amputée.
    n = meta.get("n") if meta else None
    if meta is None or (n != -1 and n != len(items)) or (n == -1 and items):
        raise ValueError(f"table « collection » incohérente ({len(items)} ligne(s), {n!r} attendue(s))")
    top = meta.get("top") if meta and isinstance(meta.get("top"), dict) else {}
    out = dict(top)
    if not (meta and meta.get("n") == -1 and not items):
        out["items"] = [c for _, _, c in items]
    return out


def read_live_prices(idb_dir):
    """Table des prix du dossier vivant de Chrome (tables .ldb décodées une fois, journal relu)."""
    return store_from_raw(leveldb_ro.read_raw_live(idb_dir, keep_key=_is_prices_key, tag="prices"), PRICES_STORE)


def _is_prices_key(k):
    """Entrée de la table des prix (données, index 1) : seules gardées en mémoire entre deux lectures."""
    if not k:
        return False
    p = split_prefix(k)
    return bool(p) and p[1] == PRICES_STORE and p[2] == 1


def _is_collection_key(k):
    """Entrée utile pour la collection : métadonnées de la base (noms des tables) ou données d'une table autre que
    tirages / prix / descriptions (1, 2, 3) — gardées en mémoire entre deux lectures (tables .ldb immuables)."""
    if not k:
        return False
    p = split_prefix(k)
    return bool(p) and ((p[1] == 0 and p[2] == 0) or (p[1] > 3 and p[2] == 1))


def read_live_collection(idb_dir):
    """1.66.0 : collection du dossier IndexedDB vivant de Chrome (tables .ldb décodées une fois, journal relu), ou None."""
    if not os.path.isdir(idb_dir):
        return None
    return collection_from_raw(leveldb_ro.read_raw_live(idb_dir, keep_key=_is_collection_key, tag="collection"))


def idb_dir_for(profile_default, ext_id):
    return os.path.join(profile_default, "IndexedDB", f"chrome-extension_{ext_id}_0.indexeddb.leveldb")
