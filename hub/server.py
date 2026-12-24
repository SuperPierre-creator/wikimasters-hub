#!/usr/bin/env python3
"""WikiMasters Récap — tableau de bord des sessions Chrome, sur le réseau local.

LECTURE SEULE : lit sur le disque le stockage de l'extension WikiMasters Assistant de chaque
session (<WMR_BASE>/instance-*/…). N'envoie AUCUNE requête à wiki-masters ni ailleurs,
ne modifie rien. La page interdit elle-même toute requête externe (Content-Security-Policy).
"""
import collections
import ctypes
import gc
import gzip
import hashlib
import unicodedata
import ipaddress
import json
import os
import random
import re
import signal
import subprocess
import sys
import threading
import time
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import history  # noqa: E402
import pool as pricepool  # noqa: E402
import idb_ro  # noqa: E402
import leveldb_ro  # noqa: E402

VERSION = "1.67.1"
HERE = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(HERE, "static")
# Dossier des profils Chrome (un sous-dossier instance-<id> par compte) : le même que celui du lanceur
# sessions/chrome-sessions (variable WMA_PROFILES_DIR).
BASE = os.environ.get("WMR_BASE") or os.environ.get("WMA_PROFILES_DIR") or os.path.expanduser("~/.wikimasters-profiles")
# Identifiant de l'extension : fixé par la clé publique « key » de assistant/extension/manifest.json (à changer ici
# aussi si cette clé est changée ou retirée).
EXT_ID = os.environ.get("WMR_EXT_ID", "oiipflldckkbdcbbhbjfhkfcbkohkfnm")
PORT = int(os.environ.get("WMR_PORT", "8090"))
BIND = os.environ.get("WMR_BIND", "0.0.0.0")
ALLOWED = [ipaddress.ip_network(n) for n in os.environ.get(
    "WMR_ALLOW", "127.0.0.0/8,::1/128").split(",") if n.strip()]
# Pour ouvrir le tableau de bord depuis le réseau local, ajouter son réseau : WMR_ALLOW=127.0.0.0/8,::1/128,<réseau>/24
CACHE_SEC = int(os.environ.get("WMR_CACHE_SEC", "60"))
RARITIES = ["C", "PC", "R", "SR", "UR", "L"]
DATA_DIR = os.environ.get("WMR_DATA", os.path.join(HERE, "data"))
# logic.js de l'extension CHARGÉE dans les Chrome (servie à la page, et sa version sert à la mise à jour automatique).
EXT_LIB = os.environ.get("WMR_EXT_LIB", os.path.normpath(os.path.join(HERE, "..", "assistant", "extension", "lib", "logic.js")))
# Tous les comptes partagent la même adresse IP ; limite du site par compte (mesuré en décembre 2026) : prudence.
MAX_PARALLEL = int(os.environ.get("WMR_MAX_PARALLEL", "2"))   # comptes au travail en même temps, toutes tâches
LIMITS = {"prices": int(os.environ.get("WMR_MAX_PRICES", "1")), "collection": int(os.environ.get("WMR_MAX_COLLECTION", "2")),
          "discard": int(os.environ.get("WMR_MAX_DISCARD", "2")), "tags": int(os.environ.get("WMR_MAX_TAGS", "2")),
          "tradeSend": 5, "tradeAccept": 5, "tradeReceive": 5, "fixedSale": 5}   # 1.48.0 : échange automatique ; 1.62.0 : prix fixe L+
PRICE_LOT = int(os.environ.get("WMR_PRICE_LOT", "1500"))       # prix : cartes par LOT (≈ 1 h à 24 / min) ; lots suivants enchaînés (1.27.0)
COOLDOWN_SEC = int(os.environ.get("WMR_COOLDOWN_SEC", "0"))    # 1.27.0 : plus de délai entre deux demandes (0 = aucun)
PAGE_SEC = 3.0    # 1.28.0 : extension ≥ 0.51.0, lectures de fond ≤ 20 / min (compteur unique du compte)
PRICE_SEC = 3.0   # idem : ≤ 20 prix par minute et par compte (réserve de 5 pour l'usage courant)
JOB_KINDS = {"collection": "Charger / actualiser la collection", "prices": "Compléter les prix", "discard": "Défausse",
             "tags": "Étiquettes", "rules": "Règles d'étiquetage", "tradeSend": "Échange auto (envoi)", "tradeAccept": "Échange auto (acceptation)", "tradeReceive": "Échange auto (cartes reçues)",
             "fixedSale": "Vente à prix fixe (L+)"}
MIN_EXT = {"discard": (0, 30, 0), "tags": (0, 30, 0), "rules": (0, 34, 0), "tradeSend": (0, 65, 0), "tradeAccept": (0, 65, 0), "tradeReceive": (0, 69, 0), "fixedSale": (0, 75, 0)}   # version d'extension nécessaire
NO_SITE_KINDS = ("rules",)   # aucune requête au site : jamais retenues par les limites de charge
QUICK_KINDS = ("fixedSale",)  # 1.62.0 : 2 requêtes au plus (relecture + mise en vente) : jamais en file derrière une tâche lourde
FIXED_DURATIONS = (10, 30, 60, 180, 360, 720)
FIXED_MAX_PRICE, FIXED_MAX_TOURS = 10_000_000, 100
FIXED_FIELDS = ("key", "cardId", "title", "price", "duration", "tours", "round", "state", "why", "startedAt", "at", "endAt", "soldPrice", "source")
RULE_WHERE = ("both", "title", "desc")
COOLDOWN_KINDS = ("collection", "prices")   # lectures lourdes seulement ; défausse et étiquettes : 1 demande à la fois par compte
PRICE_MAX_AGE_H = int(os.environ.get("WMR_PRICE_MAX_AGE_H", "168"))   # prix valable 7 jours (demande du 16/12, comme l'extension)
MAX_ITEMS = 3000          # cartes par LOT (envoi à l'extension) ; une demande plus grande est découpée en lots en file (17/12)
TAG_MAX = 40              # longueur d'un nom d'étiquette (comme content.js)
PIN_FILE = os.environ.get("WMR_PASSWORD_FILE", os.path.join(DATA_DIR, "motdepasse.hash"))
PIN_MAX_FAILS, PIN_LOCK_SEC = 5, 900
LOG_KEEP = 300
SOLD_KEEP = 400

# ---------------------------------------------------------------------------- sessions


def session_sort_key(sid):
    return (0, int(sid), "") if sid.isdigit() else (1, 0, sid)


def list_sessions():
    out = []
    for d in os.listdir(BASE) if os.path.isdir(BASE) else []:
        m = re.fullmatch(r"instance-(.+)", d)
        if not m:
            continue
        sid = m.group(1)
        path = os.path.join(BASE, d, "Default", "Local Extension Settings", EXT_ID)
        if os.path.isdir(path):
            out.append((sid, path))
    return sorted(out, key=lambda x: session_sort_key(x[0]))


def profile_of(sid):
    return os.path.join(BASE, f"instance-{sid}", "Default")


def read_profile(sid, path):
    """Stockage de l'extension d'un compte lu sur le disque (chrome.storage.local, dossier vivant).
    1.66.0 (extension ≥ 0.79.0) : la collection n'est plus dans chrome.storage.local mais dans la table
    IndexedDB « collection » (une ligne par carte) : reconstruite depuis la base du profil quand la clé est absente.
    Profil pas encore migré (Chrome éteint, comptes à la demande) : clé « collection » lue comme avant."""
    raw = leveldb_ro.read_live_dir(path)
    if "collection" not in raw:
        try:
            col = idb_ro.read_live_collection(idb_ro.idb_dir_for(profile_of(sid), EXT_ID))
        except Exception as ex:  # noqa: BLE001
            # 1.66.1 (relecture du 23/12) : base illisible ou lecture partielle → lecture marquée incomplète : l'appelant
            # garde la valeur précédente (avant : collection retirée, 0 carte affichée).
            print(f"collection ({sid}) : base locale illisible : {type(ex).__name__}: {ex}", flush=True)
            raw[INCOMPLETE] = True
            col = None
        if col is not None:
            raw["collection"] = col
    return raw


INCOMPLETE = "\x00lecture incomplète"   # 1.66.1 : marque posée par read_profile (jamais une clé de l'extension)


def disk_mtime(sid, path):
    """1.66.1 : heure de la dernière écriture de l'extension sur le disque (stockage + base IndexedDB), en secondes."""
    t = 0.0
    for d in (path, idb_ro.idb_dir_for(profile_of(sid), EXT_ID)):
        try:
            for n in os.listdir(d):
                if n.endswith((".ldb", ".log")):
                    t = max(t, os.stat(os.path.join(d, n)).st_mtime)
        except OSError:
            continue
    return t


def label(sid):
    return sid   # nom affiché d'un compte = nom de son dossier instance-<id>


def iso_ms(v):
    """Horodatage (ms ou ISO) → ISO UTC, ou None."""
    if v is None:
        return None
    if isinstance(v, (int, float)):
        return datetime.fromtimestamp(v / 1000, timezone.utc).isoformat().replace("+00:00", "Z")
    return str(v)


def parse_at(s):
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    except Exception:
        return None


def summarize(sid, raw, now=None):
    """Données brutes d'une session → résumé envoyé à la page (jamais de clés techniques/secrets)."""
    now = now or datetime.now(timezone.utc)
    day_ago = now - timedelta(hours=24)
    st = raw.get("state") or {}
    settings = raw.get("settings") or {}
    daily = raw.get("dailyStats") or {}
    days = sorted(daily)
    last = daily[days[-1]] if days else {}
    agg = raw.get("pullAgg") or {}
    col = (raw.get("collection") or {})
    items = col.get("items") or []
    by_rar = {r: 0 for r in RARITIES}
    copies = shiny = 0
    for c in items:
        n = c.get("count") or 1
        copies += n
        by_rar[c.get("rarity")] = by_rar.get(c.get("rarity"), 0) + n
        shiny += 1 if c.get("shiny") else 0
    log = raw.get("log") or []
    last_act = max((e.get("at", "") for e in log[-50:]), default=None)
    warn24 = sum(1 for e in log if e.get("level") in ("warn", "error") and (parse_at(e.get("at")) or now) >= day_ago)
    sold = raw.get("soldLog") or []
    sales_log = raw.get("salesLog") or []
    disc = raw.get("discardLog") or []
    disc_ok = [d for d in disc if d.get("ok")]
    disc_by = {}
    for d in disc_ok:
        disc_by[d.get("rarity")] = disc_by.get(d.get("rarity"), 0) + 1
    auctions = raw.get("auctions") or {}
    loop = raw.get("sellLoop") or {}
    snipes = raw.get("snipes") or []
    lr = st.get("lastRun") or {}
    return {
        "id": sid,
        "label": label(sid),
        "version": (st.get("lastUpdate") or {}).get("to"),
        "userId": (raw.get("myUserId") or "")[:8] or None,
        "lastActivity": last_act,
        "now": {k: last.get(k) for k in ("balance", "value", "cards", "pulls", "sold", "achievements")},
        "nowAt": iso_ms(last.get("at")),
        "daily": {d: {k: daily[d].get(k) for k in ("balance", "value", "cards", "pulls", "sold", "achievements")} for d in days},
        "pullsTotal": agg.get("total") or {},
        "pullsCount": agg.get("count"),
        "pullsByDay": agg.get("byDay") or {},
        "collection": {"distinct": len(items), "copies": copies, "byRarity": by_rar, "shiny": shiny,
                       "loadedAt": iso_ms(col.get("loadedAt"))},
        "auto": {
            "autoOpen": bool(settings.get("autoOpen")),
            "nightPause": bool(settings.get("nightPause")),
            "autoClaim": bool(settings.get("autoClaim")),
            "sellLoop": bool(loop.get("active")),
            "paused": bool(st.get("paused")),
            "pauseReason": st.get("pauseReason"),
            "nextOpenAt": iso_ms(st.get("nextOpenAt")),
            "nightStart": iso_ms((st.get("nightPlan") or {}).get("start")),
            "nightEnd": iso_ms((st.get("nightPlan") or {}).get("end")),
            "packsRemaining": st.get("packsRemaining"),
            "lastRun": {"at": lr.get("at"), "status": lr.get("status"), "opened": lr.get("opened"),
                        "rarities": lr.get("rarities") or {}, "message": lr.get("message") or ""} if lr else None,
        },
        "auctions": {"count": auctions.get("count"), "max": auctions.get("max"), "won": auctions.get("won"),
                     "at": iso_ms(auctions.get("at"))},
        "snipesActive": sum(1 for s in snipes if s.get("status") == "active"),
        # 1.41.0 : issue des enchères auto (achat auto des L / L+ : gagnée → achetée ; perdue → vente suivante)
        "snipesRecent": [{"auctionId": x.get("auctionId"), "status": x.get("status"), "wins": x.get("wins") or 0, "result": str(x.get("result") or "")[:80],
                          "lastBid": (x.get("lastBid") or {}).get("amount") if isinstance(x.get("lastBid"), dict) else None}
                         for x in snipes[-60:] if isinstance(x, dict) and x.get("auctionId")],
        "snipeSpent": sum(int(x.get("amount") or 0) for x in raw.get("snipeSpend") or []),
        "sold": [{"at": s.get("at"), "title": s.get("title"), "rarity": s.get("rarity"), "price": s.get("price"), "auctionId": s.get("auctionId")}
                 for s in sold[-SOLD_KEEP:]],
        "soldCount": len(sold),
        "listings24h": sum(1 for s in sales_log if s.get("ok") and (parse_at(s.get("at")) or now) >= day_ago),
        "listingErrors24h": sum(1 for s in sales_log if not s.get("ok") and (parse_at(s.get("at")) or now) >= day_ago),
        "discard": {"total": len(disc_ok), "byRarity": disc_by,
                    "last24h": sum(1 for d in disc_ok if (parse_at(d.get("at")) or now) >= day_ago)},
        "achievements": sum(int(x.get("amount") or 0) for x in raw.get("achievementsLog") or []),
        "warn24h": warn24,
        "job": job_info(st.get("job")),
        "tags": tag_stats(raw, now),
        "bridge": {k: (raw.get("recapBridge") or {}).get(k) for k in ("ok", "error")} if raw.get("recapBridge") else None,
        "collectionComplete": col.get("complete"),
        # 1.36.0 : ce qui demande la session allumée (sessions à la demande)
        "wake": {"nextOpenAt": st.get("nextOpenAt") if isinstance(st.get("nextOpenAt"), (int, float)) else None,
                 "autoOpen": bool(settings.get("autoOpen")),
                 "auctionEnds": sorted(parse_at(a.get("endAt")).timestamp() * 1000 for a in auctions.get("items") or []
                                       if isinstance(a, dict) and parse_at(a.get("endAt")))[:5],
                 "snipeEnds": sorted(parse_at(x.get("endAt")).timestamp() * 1000 if parse_at(x.get("endAt")) else 0
                                     for x in snipes if isinstance(x, dict) and x.get("status") == "active"),
                 "dailyCollectionDue": st.get("dailyCollectionDue") if isinstance(st.get("dailyCollectionDue"), (int, float))
                 and settings.get("nightCollection", True) is not False else None,   # 1.44.0 : seulement si l'option est cochée
                 "lastDailyCollection": st.get("nightCollectionAt"),
                 # 1.62.0 : L+ à remettre en vente à prix fixe, essai dû et place libre (sinon pas de réveil en boucle)
                 "fixedDue": (auctions.get("count") or 0) < (auctions.get("max") or 5) and any(
                     isinstance(e, dict) and e.get("state") == "waiting" and not (e.get("retryAt") or 0) > now.timestamp() * 1000
                     for e in raw.get("fixedSales") or [])},
        "log": [{"at": e.get("at"), "level": e.get("level"), "message": e.get("message")} for e in log[-LOG_KEEP:]],
    }


def job_info(j):
    if not j:
        return None
    return {"kind": j.get("kind"), "running": bool(j.get("running")), "done": j.get("done"), "total": j.get("total"),
            "interrupted": bool(j.get("interrupted")), "error": j.get("error"), "cancel": bool(j.get("cancel")),
            "startedAt": iso_ms(j.get("startedAt")), "finishedAt": iso_ms(j.get("finishedAt")), "updatedAt": iso_ms(j.get("updatedAt"))}


CARD_FIELDS = ("id", "cardId", "title", "rarity", "count", "tags", "starred", "shiny", "stale", "obtainedAt")
# Prix suspect (demande du 18/12) — ex. une C vendue une fois 173 832 W. Seuil = 99e centile des prix de la rareté :
# moyenne > 3 × seuil avec ≤ 3 ventes au total, ou > 10 × seuil avec ≤ 2 ventes récentes (~110 cartes le 18/12 ;
# « > seuil et ≤ 2 ventes récentes » marquait ~900 enchères normales sur 7 jours).
SUSPECT_PCT = 0.99
SUSPECT_MULT, SUSPECT_MAX_TOTAL = 3, 3
SUSPECT_MULT_RECENT, SUSPECT_MAX_RECENT = 10, 2
PRICE_FIELDS = ("avg", "count", "total", "spanWeeks", "min", "max", "period", "fetchedAt")


def cards_of(sid, raw):
    """Données du classement « Plus chères » d'une session (sans images : aucune requête externe)."""
    col = raw.get("collection") or {}
    st = raw.get("settings") or {}
    auctions = raw.get("auctions") or {}
    return {
        "id": sid, "label": label(sid),
        "items": [{k: c.get(k) for k in CARD_FIELDS} for c in col.get("items") or []],
        "distinct": len(col.get("items") or []),
        "loadedAt": iso_ms(col.get("loadedAt")), "complete": col.get("complete"),
        "collectionLoadedAt": col.get("loadedAt") if isinstance(col.get("loadedAt"), (int, float)) else None,
        "settings": {k: st.get(k) for k in ("sellMode", "sellPercent", "sellFixed")},
        "excludedTags": st.get("excludedTags") or [],
        "tagOptions": raw.get("tagOptions") or [],
        "auctions": {"items": [{k: a.get(k) for k in ("userCardId", "cardId", "rarity", "base", "endAt", "currentBid", "auctionId")}   # 1.54.0 : lien vers l'annonce
                               for a in auctions.get("items") or []]},
        # 1.62.0 : ventes à prix fixe des L+ (extension ≥ 0.75.0)
        "fixedSales": [{k: e.get(k) for k in FIXED_FIELDS} for e in raw.get("fixedSales") or [] if isinstance(e, dict)][-50:],
    }


SALE_FIELDS = ("end", "cardId", "rarity", "base", "sold", "price", "dur", "score")


def sales_of(raw):
    """Enchères terminées d'une session (statistiques par tranche de score, demande du 18/12).
    Source : salesHistory (historique relu sur le site, avec l'identifiant de CARTE — salesLog n'a que celui de
    l'exemplaire). salesLog ajoute la durée et, depuis 0.37.0, le score de vente calculé au moment de la mise en vente.
    Annulées ignorées. Une ligne = valeurs dans l'ordre de SALE_FIELDS."""
    log = {s.get("auctionId"): s for s in raw.get("salesLog") or [] if isinstance(s, dict) and s.get("auctionId")}
    out = []
    for h in raw.get("salesHistory") or []:
        if not isinstance(h, dict) or h.get("status") not in ("settled_sold", "settled_unsold") or not h.get("cardId"):
            continue
        end = parse_at(h.get("endedAt"))
        s = log.get(h.get("auctionId")) or {}
        sold = h.get("status") == "settled_sold"
        sc = s.get("score")
        out.append([int(end.timestamp() * 1000) if end else None, h.get("cardId"), h.get("rarity"), h.get("base") if h.get("base") is not None else s.get("base_amount"),
                    sold, h.get("finalPrice") if sold else None, s.get("duration_minutes"), sc if isinstance(sc, (int, float)) else None])
    return out


def sales_from_history(rows):
    """Lignes de la mémoire longue → mêmes lignes que sales_of (ordre SALE_FIELDS)."""
    out = []
    for end, cid, rar, base, status, price, dur, score in rows:
        e = parse_at(end)
        sold = status == "settled_sold"
        out.append([int(e.timestamp() * 1000) if e else None, cid, rar, base, sold, price if sold else None, dur,
                    score if isinstance(score, (int, float)) else None])
    return out


NOT_RULE_KW = {"récap du PC", "enchère gagnée"}
UNSOLD_TAG = "Non vendu"


TAG_SOURCES = ("rule", "rarity", "unsold", "won", "hub", "removed")


def tag_source(e):
    """Origine d'une ligne du journal des étiquettes de l'extension."""
    kw, tag = str(e.get("keyword") or ""), str(e.get("tag") or "")
    if tag.startswith("− "):
        return "removed"
    if kw == "récap du PC":
        return "hub"
    if kw == "enchère gagnée":
        return "won"
    if tag == UNSOLD_TAG:
        return "unsold"
    if kw.startswith("rareté "):
        return "rarity"
    return "rule"


TAGLOG_KEEP = 1000


def tag_stats(raw, now=None):
    """Chiffres des étiquettes d'un compte pour le résumé (le détail est servi à part : /api/tags)."""
    now = now or datetime.now(timezone.utc)
    day_ago = now - timedelta(hours=24)
    log = [e for e in raw.get("tagLog") or [] if isinstance(e, dict)]
    st = raw.get("settings") or {}
    items = (raw.get("collection") or {}).get("items") or []
    by_tag = {}
    for c in items:
        for t in c.get("tags") or []:
            by_tag[str(t)] = by_tag.get(str(t), 0) + 1
    d24 = {k: 0 for k in TAG_SOURCES}
    for e in log:
        if (parse_at(e.get("at")) or now) >= day_ago:
            d24[tag_source(e)] += 1
    # Fonction de chaque étiquette de CE compte (les noms diffèrent d'un compte à l'autre, demande du 16/12) :
    # règles d'étiquetage automatique, Légendaires, cartes gagnées aux enchères, invendus de la vente en boucle.
    roles = {}
    for r in st.get("tagRules") or []:
        if isinstance(r, dict) and str(r.get("tag") or "").strip():
            roles.setdefault(str(r["tag"]).strip().lower(), "rule")
    if st.get("autoTagL", True) is not False:
        roles.setdefault(str(st.get("autoTagLName") or "Légendaire").strip().lower(), "legend")
    if st.get("autoTagWon", True) is not False:
        roles.setdefault(str(st.get("autoTagWonName") or "Achetée").strip().lower(), "won")
    roles.setdefault(UNSOLD_TAG.lower(), "unsold")
    rule_list = [{"i": i, "tag": str(r.get("tag") or ""), "keywords": str(r.get("keywords") or ""), "where": r.get("where") or "both",
                  "rarity": r.get("rarity") or None, "enabled": r.get("enabled", True) is not False}
                 for i, r in enumerate(st.get("tagRules") or []) if isinstance(r, dict)]
    return {"total": len(log), "last24h": d24, "tagged": sum(1 for c in items if c.get("tags")), "byTag": by_tag, "roles": roles,
            "ruleList": rule_list,
            "rules": sum(1 for r in st.get("tagRules") or [] if isinstance(r, dict) and r.get("enabled", True)),
            "autoTagL": st.get("autoTagL", True) is not False, "autoTagWon": st.get("autoTagWon", True) is not False,
            "excluded": [str(t) for t in st.get("excludedTags") or []], "lastAt": max((str(e.get("at") or "") for e in log), default=None)}


def rule_keywords(raw):
    """Mots-clés de l'étiquetage auto des cartes d'un compte : {"cardId|rareté": "mot-clé · …"}. Même règle que
    autoTagKeywords de l'extension (content.js) : étiquette encore portée, posée par une règle, mot-clé le plus récent."""
    last, last_any = {}, {}   # last_any : dernier mot-clé de règle de la carte, quelle que soit l'étiquette
    for e in raw.get("tagLog") or []:
        if not isinstance(e, dict) or not e.get("title") or not e.get("tag") or not e.get("keyword"):
            continue
        if e["keyword"] in NOT_RULE_KW or e["tag"] == UNSOLD_TAG or str(e["tag"]).startswith("− "):
            continue
        last[(str(e["title"]).strip(), str(e["tag"]).lower())] = str(e["keyword"])
        last_any[str(e["title"]).strip()] = str(e["keyword"])
    out = {}
    items = (raw.get("collection") or {}).get("items") or []
    rar_of = {}   # titre → raretés présentes : le journal n'a pas la rareté, repli seulement si elle est unique
    for c in items:
        rar_of.setdefault(str(c.get("title") or "").strip(), set()).add(c.get("rarity"))
    for c in items:
        if not c.get("title") or not c.get("cardId") or not c.get("tags"):
            continue
        kws = []
        for t in c["tags"]:
            k = last.get((str(c["title"]).strip(), str(t).lower()))
            if k and k not in kws:
                kws.append(k)
        # Étiquette de règle remplacée à la main (ex. « random » → « trade » avant un échange, 17/12) : le mot-clé reste.
        # Oublié seulement si la carte n'a plus que « Non vendu » ou plus d'étiquette (faux positif trié).
        if (not kws and any(str(t) != UNSOLD_TAG for t in c["tags"]) and last_any.get(str(c["title"]).strip())
                and len(rar_of.get(str(c["title"]).strip(), ())) == 1):
            kws.append(last_any[str(c["title"]).strip()])
        if kws:
            out[f"{c['cardId']}|{c.get('rarity')}"] = " · ".join(kws)
    return out


class Keywords:
    """Mémoire commune des mots-clés (demande du 16/12 : échanges entre les comptes). Un mot-clé reste attaché à la carte
    (carte + rareté) quand elle quitte le compte qui l'avait étiquetée : le compte qui la reçoit l'affiche aussi.
    Une entrée est oubliée si le compte d'origine garde la carte mais n'a plus l'étiquette. data/keywords.json."""

    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()
        self.map = {}   # "cardId|R" -> {"kw", "sid", "t" (titre, 17/12 : fenêtre d'échange sans identifiant)}
        self.rev = ""
        try:
            with open(path, encoding="utf-8") as f:
                self.map = json.load(f).get("map", {})
        except (FileNotFoundError, ValueError):
            pass
        self._rev()

    def _rev(self):
        import hashlib
        self.rev = hashlib.sha1(json.dumps(sorted((k, v["kw"], v.get("t") or "") for k, v in self.map.items())).encode()).hexdigest()[:12]

    def update(self, per_sid, owned, titles=None):
        """per_sid : {compte: {clé: mot-clé}} (état actuel) ; owned : {compte: ensemble des clés possédées} ;
        titles : {clé: titre de la carte} (collections lues)."""
        titles = titles or {}
        with self.lock:
            new = {}
            for sid, m in per_sid.items():
                for k, kw in m.items():
                    new[k] = {"kw": kw, "sid": sid}
                    if titles.get(k) or (self.map.get(k) or {}).get("t"):
                        new[k]["t"] = titles.get(k) or self.map[k]["t"]
            for k, v in self.map.items():
                if k in new:
                    continue
                if v["sid"] in owned and k in owned[v["sid"]]:
                    continue   # toujours chez son compte d'origine, sans l'étiquette : oublié
                if v["sid"] not in owned:
                    new[k] = v   # compte illisible pour l'instant : gardé
                    continue
                new[k] = dict(v, t=titles[k]) if titles.get(k) and not v.get("t") else v   # la carte a quitté son compte : le mot-clé la suit
            if new != self.map:
                self.map = new
                self._rev()
                write_json(self.path, {"map": self.map})

    def payload(self):
        with self.lock:
            return self.rev, {k: v["kw"] for k, v in self.map.items()}

    def by_title(self):
        """{"titre|R": mot-clé} : la fenêtre d'échange du site n'a pas toujours l'identifiant des cartes de l'autre partie."""
        with self.lock:
            out = {}
            for k, v in self.map.items():
                if v.get("t"):
                    out[f"{v['t'].strip()}|{k.rsplit('|', 1)[1]}"] = v["kw"]
            return out


def tmp_name(path):
    """Fichier temporaire propre au processus et au fil : deux écritures simultanées ne se marchent pas dessus."""
    return f"{path}.{os.getpid()}.{threading.get_ident()}.tmp"


def write_json(path, obj):
    """Écriture atomique d'un fichier JSON (fichier temporaire unique puis remplacement)."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = tmp_name(path)
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


# ---------------------------------------------------------------------------- cache


SYNC_KEYS = ("achievementsLog", "auctions", "collection", "dailyStats", "discardLog", "log", "myUserId", "pullAgg", "recapBridge",
             "salesHistory", "salesLog", "sellLoop", "settings", "snipes", "snipeSpend", "soldLog", "state", "tagLog", "tagOptions", "fixedSales")


def canon(v):
    """Forme canonique pour comparer : Chrome relit sur le disque les grands entiers (horodatages en ms) comme des nombres
    à virgule (1797781731210.0), l'extension les envoie entiers (1797781731210) : même valeur."""
    if isinstance(v, float) and v.is_integer() and abs(v) < 2**53:
        return int(v)
    if isinstance(v, dict):
        return {k: canon(x) for k, x in v.items()}
    if isinstance(v, list):
        return [canon(x) for x in v]
    return v


def val_hash(v):
    return hashlib.sha1(json.dumps(canon(v), sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()[:16]


RESYNC = object()   # 1.67.0 : différences de collection refusées (base inconnue) → l'extension renvoie tout
UNCHANGED = object()   # 1.67.0 (vérification) : différence vide sur la bonne base → rien à recalculer


def collection_from_rows(rows, meta):
    """1.67.0 : collection reconstruite depuis ses lignes (mêmes règles que la table IndexedDB de l'extension et que
    idb_ro.collection_from_raw) : cartes dans l'ordre des rangs « o » (puis des clés), champs du haut de la ligne 0."""
    items = sorted(((r["o"], k, r.get("c")) for k, r in rows.items()), key=lambda x: (x[0], x[1]))
    top = meta.get("top") if isinstance(meta.get("top"), dict) else {}
    out = dict(top)
    if not (meta.get("n") == -1 and not items):
        out["items"] = [c for _, _, c in items]
    return out


class SyncCheck:
    """Refonte (1.31.0) : les extensions ≥ 0.54.0 envoient les clés modifiées de leur stockage ; le hub les
    comparait (empreinte par clé) avec sa lecture du disque. Un écart passager est normal (l'envoi suit l'écriture d'une
    minute au plus) ; un écart qui dure plus de 5 min est noté.

    1.65.0 (23/12) : le hub SE FIE AUX ENVOIS. Il garde les valeurs reçues (plus seulement leurs
    empreintes) et s'en sert à la place du profil Chrome tant que (trusted) : Chrome tourne, l'extension (≥ 0.78.0) a pris
    contact depuis moins de 5 min, l'état complet a été reçu depuis le dernier lancement de ce Chrome, et aucun écart
    n'a duré plus de 10 min. Sinon le disque est relu comme avant (Chrome éteint : profil immobile, relu seulement s'il
    change ; compte muet ; hub qui vient de démarrer). Contrôle : le disque est relu toutes les 30 min par compte et comparé
    aux envois ; en cas d'écart, relu chaque minute jusqu'à ce qu'il disparaisse ; au-delà de 10 min, retour au disque
    pour ce compte et état complet redemandé."""

    LASTING_SEC = 300       # écart noté (statistiques)
    DISTRUST_SEC = 600      # écart qui fait revenir au disque pour ce compte
    VERIFY_SEC = 1800       # contrôle par le disque d'un compte servi par les envois
    MUTE_SEC = 300          # extension silencieuse depuis plus longtemps : disque
    MIN_EXT = (0, 78, 0)    # envois gardés à travers un rechargement + repère « upto »

    def __init__(self):
        self.lock = threading.Lock()
        self.push = {}      # sid -> {clé: (empreinte, reçue à)}
        self.vals = {}      # sid -> {clé: valeur reçue}  (1.65.0)
        self.ver = {}       # sid -> numéro de version des valeurs reçues (change à chaque envoi)
        self.upto = {}      # sid -> heure (s) jusqu'à laquelle tout ce que l'extension a écrit est reçu
        self.pid = {}       # sid -> processus Chrome vu au dernier contrôle (relancé → état complet redemandé)
        self.verified = {}  # sid -> heure du dernier contrôle par le disque
        self.full = set()   # comptes dont le hub a reçu un état complet
        self.asked = {}     # sid -> heure de la dernière demande d'envoi complet
        self.diff = {}      # (sid, clé) -> début de l'écart en cours
        self.recv_at = {}   # sid -> heure du dernier envoi reçu (1.66.1)
        self.colrows = {}   # sid -> {"rev", "rows": {clé: {"o", "c"}}, "meta"} : collection reçue par différences (1.67.0)
        self.stats = {"equal": 0, "differ": 0, "lasting": [], "received": 0, "bytes": 0, "diskReads": 0, "pushBuilds": 0, "postponed": 0}

    def receive(self, sid, keys, full, size, upto=None):
        now = time.time()
        # 1.64.0 : empreintes calculées HORS verrou (0,2 s pour une grosse collection) : le contact
        # des autres extensions (want_full) n'attend plus.
        kept = {k: v for k, v in keys.items() if k in SYNC_KEYS}
        hashed = {k: val_hash(v) for k, v in kept.items()}
        with self.lock:
            d = self.push.setdefault(sid, {})
            vals = self.vals.setdefault(sid, {})
            for k, h in hashed.items():
                d[k] = (h, now)
                vals[k] = kept[k]
            if kept:
                self.ver[sid] = self.ver.get(sid, 0) + 1
            self.recv_at[sid] = now
            if full or all(k in d for k in SYNC_KEYS):   # état complet : toutes les clés reçues (en un ou plusieurs envois)
                self.full.add(sid)
            self.note_upto(sid, upto)
            self.stats["received"] += 1
            self.stats["bytes"] += size

    def apply_coldiff(self, sid, diff):
        """1.67.0 (extension ≥ 0.80.0) : collection envoyée par différences (lignes « identifiant#n » → {o: rang, c: carte},
        comme la table IndexedDB de l'extension). base null = remplacement complet ; base = version déjà reçue, sinon
        RESYNC (hub redémarré, compte oublié : rien n'est appliqué, l'extension renverra tout). Rend la collection
        reconstruite (ou None : pas de collection), à passer ensuite à receive() comme la clé « collection »."""
        if not isinstance(diff, dict) or not isinstance(diff.get("rev"), str):
            return RESYNC
        with self.lock:
            st = self.colrows.get(sid)
            base = diff.get("base")
            if base is not None and not (st and st["rev"] == base):
                # 1.67.0 (vérification du 23/12) : refus SANS effacer la version gardée (un envoi périmé arrivé en retard
                # vidait la bonne base : l'envoi suivant, correct, était refusé à son tour et le compte repartait entier).
                self.stats["colResync"] = self.stats.get("colResync", 0) + 1
                return RESYNC
            if base is not None and not diff.get("puts") and not diff.get("dels") and diff.get("meta") is None and not diff.get("none"):
                st["rev"] = diff["rev"]
                self.stats["colDiffs"] = self.stats.get("colDiffs", 0) + 1
                return UNCHANGED
            if diff.get("none"):
                self.colrows[sid] = {"rev": diff["rev"], "rows": {}, "meta": None}
                return None
            rows = dict(st["rows"]) if base is not None else {}
            meta = st["meta"] if base is not None else None
            try:
                for k in diff.get("dels") or []:
                    rows.pop(k, None)
                for k, r in diff.get("puts") or []:
                    if not isinstance(k, str) or not isinstance(r, dict) or not isinstance(r.get("o"), (int, float)) or isinstance(r.get("o"), bool):
                        raise ValueError("ligne invalide")
                    rows[k] = r
                if diff.get("meta") is not None:
                    meta = diff["meta"]
                n = meta.get("n") if isinstance(meta, dict) else None
                if not isinstance(meta, dict) or (n != -1 and n != len(rows)) or (n == -1 and rows):
                    raise ValueError("nombre de lignes incohérent")
                col = collection_from_rows(rows, meta)
            except (ValueError, TypeError, AttributeError):   # rien d'appliqué (copie), version gardée intacte
                self.stats["colResync"] = self.stats.get("colResync", 0) + 1
                return RESYNC
            self.colrows[sid] = {"rev": diff["rev"], "rows": rows, "meta": meta}
            what = "colFull" if base is None else "colDiffs"   # remplacements complets comptés à part (gain mesurable)
            self.stats[what] = self.stats.get(what, 0) + 1
            return col

    def note_upto(self, sid, upto_ms):
        """Repère de l'extension (ms) : tout ce qu'elle a écrit avant est reçu (envoi complet, ou contact sans envoi en attente)."""
        if isinstance(upto_ms, (int, float)) and not isinstance(upto_ms, bool) and upto_ms > 0:
            t = min(upto_ms / 1000, time.time() + 5)   # jamais dans le futur (horloge commune, marge)
            if t > self.upto.get(sid, 0):
                self.upto[sid] = t

    def poll_upto(self, sid, upto_ms):
        """Contact d'une extension sans envoi en attente (« syncUpto ») : tout ce qu'elle a écrit est déjà reçu."""
        with self.lock:
            if sid in self.full:
                self.note_upto(sid, upto_ms)

    def fresh(self, sid, pid):
        """1.66.1 (extension ≥ 0.79.1) : l'extension redémarre sans ses clés à envoyer (import, rechargement à la main,
        lancement de Chrome) : des écritures ont pu ne jamais partir → valeurs reçues oubliées, état complet demandé dans
        la réponse à ce contact. Processus noté tout de suite (pas de 2e oubli quand trusted() le découvre)."""
        with self.lock:
            self._forget(sid)
            if pid is not None:
                self.pid[sid] = pid

    def want_full(self, sid):
        """Le hub n'a pas l'état complet de ce compte (démarrage, Chrome relancé, écart durable) : il le demande, au plus
        toutes les 10 min."""
        now = time.time()
        with self.lock:
            if sid in self.full or now - self.asked.get(sid, 0) < 600:
                return False
            self.asked[sid] = now
            return True

    def _forget(self, sid):
        """Valeurs reçues oubliées : l'état complet devra revenir avant que le hub s'y fie de nouveau (sous verrou)."""
        self.full.discard(sid)
        self.push.pop(sid, None)
        self.vals.pop(sid, None)
        self.asked.pop(sid, None)
        self.upto.pop(sid, None)
        self.colrows.pop(sid, None)   # 1.67.0 : prochaine collection reçue en entier
        for k in [k for k in self.diff if k[0] == sid]:   # écarts de l'ancien état : sans objet
            del self.diff[k]
        for x in self.stats["lasting"]:
            if x["sid"] == sid and x["end"] is None:
                x["end"] = int(time.time())

    def trusted(self, sid, pid, polled_at, version):
        """(version, valeurs) à utiliser à la place du disque, ou None (disque)."""
        now = time.time()
        with self.lock:
            if pid is None:   # Chrome éteint : profil immobile, relu seulement s'il change
                self.pid.pop(sid, None)
                # 1.67.1 : valeurs reçues oubliées dès l'arrêt — sinon Chrome qui écrit en s'arrêtant puis en se
                # rallumant (mode à la demande, éteint > 15 min) faisait croire à une extension qui n'envoie plus
                # (fausse alerte « (envois) »). Au rallumage, l'état complet est de toute façon redemandé.
                if sid in self.full or sid in self.push or sid in self.vals:
                    self._forget(sid)
                return None
            if self.pid.get(sid) != pid:   # Chrome (re)lancé : des écritures ont pu ne pas partir → état complet redemandé
                self.pid[sid] = pid
                self._forget(sid)
                return None
            if sid not in self.full or not polled_at or now - polled_at > self.MUTE_SEC or ver_tuple(version or "") < self.MIN_EXT:
                return None
            if any(x["sid"] == sid and x["end"] is None and x.get("distrust") for x in self.stats["lasting"]):
                return None
            return self.ver.get(sid, 0), dict(self.vals.get(sid) or {}), self.upto.get(sid, 0.0)

    def need_verify(self, sid):
        """Contrôle par le disque à faire maintenant (toutes les 30 min, ou chaque minute tant qu'un écart est ouvert)."""
        with self.lock:
            return time.time() - self.verified.get(sid, 0) > self.VERIFY_SEC or any(k[0] == sid for k in self.diff)

    def known_at(self, sid, ver, built_upto):
        """Repère valable pour les valeurs de la version « ver » (celles du tableau en mémoire) : le repère courant si
        rien n'a été reçu depuis, sinon celui relevé quand ce tableau a été calculé."""
        with self.lock:
            return self.upto.get(sid, 0.0) if self.ver.get(sid, 0) == ver else built_upto

    STALE_SEC = 900         # 1.66.1 : disque écrit, mais plus aucun envoi reçu depuis 15 min (extension qui n'envoie plus)

    def postpone(self, sid):
        """Contrôle remis à la minute suivante (disque plus récent que les envois, ou lecture incomplète)."""
        with self.lock:
            self.verified[sid] = time.time() - self.VERIFY_SEC + 60
            self.stats["postponed"] = self.stats.get("postponed", 0) + 1

    def _distrust(self, sid, key, now):
        """Retour au disque pour ce compte et état complet redemandé (sous verrou). 1.66.1 (relecture) : valeurs reçues
        oubliées — sinon un envoi partiel remettait aussitôt « état complet » (toutes les clés déjà connues)."""
        print(f"envois : écart durable « {key} » sur {label(sid)} → profil relu sur le disque, état complet redemandé", flush=True)
        self.full.discard(sid)
        self.push.pop(sid, None)
        self.vals.pop(sid, None)
        self.asked.pop(sid, None)
        self.colrows.pop(sid, None)

    def compare(self, sid, raw, disk_mt=None):
        """Lecture du disque d'un compte : comparée clé par clé avec le dernier envoi de l'extension.
        1.66.1 (relecture du 23/12) : disk_mt = dernière écriture de l'extension sur le disque. Disque plus récent que le
        repère « upto » (tout ce qui a été écrit avant est reçu) → la comparaison n'a pas de sens (tâche longue : état et
        journal réécrits sans arrêt, envoi une fois par minute) : contrôle remis à la minute suivante, écarts en cours ni
        comptés ni clos. Sauf si plus aucun envoi n'arrive depuis 15 min alors que le disque change : extension qui
        n'envoie plus → retour au disque."""
        now = time.time()
        with self.lock:
            self.verified[sid] = now
            d = self.push.get(sid)
            if not d or sid not in self.full:
                return
            if disk_mt is not None and disk_mt > self.upto.get(sid, 0.0) + 1:
                last = self.recv_at.get(sid, 0.0)
                if disk_mt - last > self.STALE_SEC and now - last > self.STALE_SEC:
                    if not any(x["sid"] == sid and x["end"] is None and x["key"] == "(envois)" for x in self.stats["lasting"]):
                        self.stats["lasting"] = (self.stats["lasting"] + [{"sid": sid, "key": "(envois)", "since": int(last), "end": None, "distrust": True}])[-200:]
                    self.diff[(sid, "(envois)")] = last
                    self._distrust(sid, "(envois)", now)
                    return
                self.verified[sid] = now - self.VERIFY_SEC + 60
                self.stats["postponed"] = self.stats.get("postponed", 0) + 1
                return
            self.diff.pop((sid, "(envois)"), None)   # envois de nouveau à jour : écart « (envois) » clos plus bas
            keys = [k for k in SYNC_KEYS if d.get(k)]
        disk = {k: val_hash(raw.get(k)) for k in keys}   # 1.64.0 : hors verrou (voir receive)
        with self.lock:
            d = self.push.get(sid) or {}
            for k in keys:
                got = d.get(k)
                if not got:
                    continue
                same = got[0] == disk[k]
                if same:
                    self.stats["equal"] += 1
                    self.diff.pop((sid, k), None)
                    continue
                self.stats["differ"] += 1
                start = self.diff.setdefault((sid, k), now)
                if now - start > self.LASTING_SEC and not any(x["sid"] == sid and x["key"] == k and x["end"] is None for x in self.stats["lasting"]):
                    self.stats["lasting"] = (self.stats["lasting"] + [{"sid": sid, "key": k, "since": int(start), "end": None}])[-200:]
                if now - start > self.DISTRUST_SEC:   # 1.65.0 : écart de plus de 10 min → disque pour ce compte, état complet redemandé
                    for x in self.stats["lasting"]:
                        if x["sid"] == sid and x["key"] == k and x["end"] is None and not x.get("distrust"):
                            x["distrust"] = True
                            self._distrust(sid, k, now)
                    if sid not in self.full:
                        break
            for x in self.stats["lasting"]:   # écarts durables résorbés
                if x["sid"] == sid and x["end"] is None and (sid, x["key"]) not in self.diff:
                    x["end"] = int(now)

    def count(self, what):
        with self.lock:
            self.stats[what] = self.stats.get(what, 0) + 1

    def view(self):
        with self.lock:
            return {"accounts": sorted(self.full, key=session_sort_key), "pending": sorted(set(self.push) - self.full, key=session_sort_key),
                    "equal": self.stats["equal"], "differ": self.stats["differ"], "received": self.stats["received"],
                    "receivedMB": round(self.stats["bytes"] / 2**20, 1), "diskReads": self.stats.get("diskReads", 0),
                    "pushBuilds": self.stats.get("pushBuilds", 0), "postponed": self.stats.get("postponed", 0),
                    "colDiffs": self.stats.get("colDiffs", 0), "colFull": self.stats.get("colFull", 0), "colResync": self.stats.get("colResync", 0),
                    "lastingOpen": [x for x in self.stats["lasting"] if x["end"] is None], "lastingAll": self.stats["lasting"][-50:]}


SYNC = SyncCheck()


class BridgeLatency:
    """Refonte « protection légère » (1.32.0, choix de l'utilisateur du 20/12 au lieu de séparer le hub en deux) :
    temps de réponse du hub au contact de chaque extension, mesuré en continu. Une réponse de plus de 5 s est notée
    (journal du service et page) : c'est le signe qu'il faudrait reconsidérer la séparation."""

    SLOW_SEC = 5.0

    def __init__(self):
        self.lock = threading.Lock()
        self.recent = collections.deque(maxlen=3000)   # (heure, compte, secondes)
        self.slow = collections.deque(maxlen=100)

    def add(self, sid, sec):
        now = time.time()
        with self.lock:
            self.recent.append((now, sid, sec))
            if sec > self.SLOW_SEC:
                self.slow.append((now, sid, sec))
        if sec > self.SLOW_SEC:
            print(f"pont : réponse lente au compte {label(sid or '?')} : {sec:.1f} s", flush=True)

    def view(self):
        now = time.time()
        with self.lock:
            last = sorted(x[2] for x in self.recent if now - x[0] < 3600)
            slow = [{"at": int(t), "sid": s, "sec": round(v, 1)} for t, s, v in self.slow if now - t < 86400]
        pct = lambda q: round(last[min(len(last) - 1, int(len(last) * q))] * 1000) if last else None
        return {"n1h": len(last), "p50ms": pct(0.5), "p95ms": pct(0.95), "maxms": round(last[-1] * 1000) if last else None,
                "slow24h": len(slow), "slowList": slow[-10:]}


BRIDGE_LAT = BridgeLatency()


def alert_rule_label(r):
    """Même libellé que alertRuleLabel de l'extension (les ventes trouvées portent ce libellé)."""
    m = {"plus": "L+", "leg": "L", "both": "L / L+"}[r.get("mode") or "both"]
    if r.get("q"):
        return f"{'= ' if r.get('exact') else ''}{r['q']} ({m})"
    return "toutes " + {"plus": "les L+", "leg": "les L", "both": "les L / L+"}[r.get("mode") or "both"]


UNSELLABLE_TOURS = 5   # 1.47.0 (demande du 21/12, « tu choisis ») : 5 tours sans vente → carte « suspecte » (moins d'1 chance sur 9 ensuite)


class Unsellable:
    """Cartes non vendues UNSELLABLE_TOURS fois depuis leur dernière vente : « suspectes » dans le hub, et plus remises en
    vente par la vente en boucle de l'extension (≥ 0.64.0). Recalculé au plus toutes les 10 min depuis la mémoire longue."""

    def __init__(self):
        self.lock = threading.Lock()
        self.at, self.data, self.revs = 0.0, {}, {}
        self.busy = False

    def _compute(self):
        n = int(HUB.admin().get("unsellableTours", UNSELLABLE_TOURS))
        try:
            data = HISTORY.unsold_streaks(n)
            return data, {sid: hashlib.sha1(json.dumps(sorted(m)).encode()).hexdigest()[:12] for sid, m in data.items()}
        except Exception as e:  # noqa: BLE001
            print(f"cartes suspectes : {e}", flush=True)
            return None

    def get(self):
        # 1.64.0 : recalcul HORS verrou, les autres appels (contact des extensions, page) reçoivent la valeur
        # précédente au lieu d'attendre (6,6 s toutes les 10 min avant la nouvelle requête). Première fois : calcul attendu.
        with self.lock:
            if not HISTORY or time.time() - self.at <= 600:
                return self.data
            if not self.at:   # jamais calculé : sous le verrou (≈ 0,05 s), personne ne reçoit une liste vide par erreur
                r = self._compute()
                if r:
                    self.data, self.revs = r
                self.at = time.time()
                return self.data
            if self.busy:
                return self.data
            self.busy = True
        try:
            r = self._compute()
            with self.lock:
                if r:
                    self.data, self.revs = r
        finally:
            with self.lock:
                self.at, self.busy = time.time(), False
        return self.data

    def payload(self, sid):
        self.get()
        with self.lock:   # 1.64.0 : données et révisions du même calcul
            d, revs = self.data, self.revs
        return {"rev": revs.get(sid, "vide"), "keys": sorted(d.get(sid, {}))}


UNSELLABLE = Unsellable()


# ---------------------------------------------------------------------------- échange automatique (1.48.0, demande du 21/12)
# Par défaut : désactivé, aucun donneur, aucun receveur (à régler dans l'Administration).
TRADE_DEFAULT = {"enabled": False, "donors": [], "receiver": "", "includeL": False,
                 "maxCards": 10, "triggerW": 8000, "triggerCards": 10, "triggerMin": 10, "triggerMax": 20}
# 1.56.1 (précision du 22/12) : limite du site = 100 cartes au total par échange (données + reçues, toute répartition) et
# 10 000 W de chaque côté. Avec le double en contrepartie : 33 cartes données au plus (33 + 66 = 99).
TRADE_MAX_ITEMS = 100
TRADE_MAX_W = 10000
TRADE_MAX_GIVE = 33
TRADE_W_MIN_CARDS = 20   # 1.61.0 (demande du 22/12) : échange lancé par le solde de W → au moins 20 cartes données
TRADE_BAL_EVERY_MIN = 30 # 1.61.0 (choix du 22/12) : solde relu toutes les 30 min par les donneurs (seuil des W)
RAR_ORDER = ["C", "PC", "R", "SR", "UR", "L"]
TRADE_RETRY_SEC = 3600
TRADE_BAL_FRESH_SEC = 1800   # 1.60.3 : seuil des W seulement avec un solde lu il y a moins de 30 min (les comptes
                             # ordinaires ne relisent presque plus leur solde : un échange avait été préparé sur un solde de près de 5 h)


class Trades:
    """Échange automatique : les DONNEURS (comptes numérotés) envoient au RECEVEUR (compte de gestion) leurs cartes
    étiquetées par une règle d'étiquetage auto (L en option) et des W (tradeAmount, côté extension) ; en échange, ils
    demandent le double de cartes de même rareté SANS étiquette dans le stock du receveur (sinon 1 + 2, ou 3, de la rareté
    d'en dessous). Le receveur accepte (après vérification) puis pose sur les cartes reçues l'étiquette qu'elles avaient.
    Envoi quand le donneur a 8 000 W ou 10 cartes étiquetées, ou à la main (Administration). Blocage du site : nouvel
    essai 1 h plus tard ; second blocage : alerte, plus rien d'automatique pour ce donneur. data/trades.json."""

    def __init__(self, path):
        self.path = path
        self.next_path = os.path.join(os.path.dirname(path), "trade-next.json")
        self.lock = threading.Lock()
        self.items, self.force, self.next = [], set(), {}
        try:
            with open(path, encoding="utf-8") as f:
                self.items = [x for x in json.load(f) if isinstance(x, dict)][-300:]
        except (FileNotFoundError, ValueError):
            pass
        try:
            with open(self.next_path, encoding="utf-8") as f:
                self.next = {str(k): v for k, v in json.load(f).items() if isinstance(v, dict)}
        except (FileNotFoundError, ValueError, AttributeError):
            pass

    def save(self):
        write_json(self.path, self.items[-300:])
        write_json(self.next_path, self.next)

    def threshold(self, donor, cfg, redraw=False):
        """1.56.0 (demande du 22/12) : nombre de cartes étiquetées qui déclenche l'envoi, tiré au hasard entre triggerMin et
        triggerMax (réglés dans l'Administration ; 15 et 15 = toujours 15), retiré après chaque envoi ou si la plage change."""
        lo, hi = int(cfg["triggerMin"]), int(cfg["triggerMax"])
        cur = self.next.get(donor) or {}
        if redraw or cur.get("range") != [lo, hi] or not isinstance(cur.get("n"), int):
            cur = {"n": random.randint(lo, hi), "range": [lo, hi]}
            self.next[donor] = cur
            write_json(self.next_path, self.next)   # 1.60.1 : gardé tout de suite (retiré à chaque redémarrage du hub sinon)
        return cur["n"]

    @staticmethod
    def cfg():
        """Réglages. 1.49.0 (demande du 21/12) : groupes distincts — chaque donneur est affecté à SON receveur
        (« assign » : {donneur: receveur}) ; sans affectation : tous les « donors » → « receiver » (vides par défaut)."""
        c = {**TRADE_DEFAULT, **(HUB.admin().get("trade") or {})}
        assign = c.get("assign") if isinstance(c.get("assign"), dict) else {d: c["receiver"] for d in c["donors"]}
        c["assign"] = {str(d): str(r) for d, r in assign.items() if d and r and d != r}
        c["donors"] = sorted(c["assign"], key=session_sort_key)
        groups = {}
        for d, r in c["assign"].items():
            groups.setdefault(r, []).append(d)
        c["groups"] = [{"receiver": r, "donors": sorted(ds, key=session_sort_key)} for r, ds in sorted(groups.items(), key=lambda kv: session_sort_key(kv[0]))]
        return c

    @staticmethod
    def in_night(sid):
        a = ((STORE.summary(sid) or {}).get("auto") or {})
        ns, ne = parse_at(a.get("nightStart")), parse_at(a.get("nightEnd"))
        return bool(ns and ne and ns.timestamp() <= time.time() < ne.timestamp())

    def gone(self):
        """1.55.2 : exemplaires déjà échangés (envoyés par un donneur ou par le receveur) : jamais reproposés, même si la
        collection locale du compte n'a pas encore été relue (ils changent d'identifiant chez le nouveau propriétaire)."""
        out = set()
        for t in self.items:
            if t.get("status") in ("sent", "accepted", "tagging", "receiving", "done"):
                out |= {g.get("userCardId") for g in t.get("give") or []} | {g.get("userCardId") for g in t.get("take") or []}
        return out

    @staticmethod
    def eligible(sid, cfg, gone=frozenset()):
        """Cartes du donneur à envoyer : étiquette posée par une règle (ou « légendaire » si L incluses), ni favorite, ni en
        vente, ni à recharger, ni « Non vendu » / « Achetée » ; triées de la plus chère à la moins chère."""
        e = STORE.cache.get(sid)
        if not e:
            return []
        roles = (((STORE.summary(sid) or {}).get("tags") or {}).get("roles") or {})
        sale = {a.get("userCardId") for a in e[2]["auctions"]["items"]}
        ok_roles = {"rule"} | ({"legend"} if cfg["includeL"] else set())
        out = []
        for c in e[2]["items"]:
            tags = [str(t).lower() for t in c.get("tags") or []]
            if not tags or c.get("starred") or c.get("stale") or c.get("id") in sale or c.get("id") in gone or (c.get("rarity") == "L" and not cfg["includeL"]):
                continue
            rs = {roles.get(t) for t in tags}
            if rs & {"unsold", "won"} or not rs & ok_roles:
                continue
            out.append(c)
        P = pool()
        return sorted(out, key=lambda c: -((P.map.get(f"{c.get('cardId')}|{c.get('rarity')}") or {}).get("avg") or 0))

    def stock(self, receiver, reserved):
        """Contreparties du receveur : cartes sans étiquette, ou seulement « Non vendu » (1.52.0, demande du 22/12 ; chez le
        donneur, la carte reçue est un nouvel exemplaire, sans étiquette)."""
        e = STORE.cache.get(receiver)
        if not e:
            return {}
        roles = (((STORE.summary(receiver) or {}).get("tags") or {}).get("roles") or {})
        sale = {a.get("userCardId") for a in e[2]["auctions"]["items"]}
        by = {}
        for c in e[2]["items"]:
            tags_ok = all(roles.get(str(t).lower()) == "unsold" for t in c.get("tags") or [])
            if tags_ok and not c.get("starred") and not c.get("stale") and c.get("id") not in sale and c.get("id") not in reserved:
                by.setdefault(c.get("rarity"), []).append(c)
        return by

    @staticmethod
    def keywords(t):
        """1.53.0 (demande du 22/12) : mot-clé d'origine de chaque carte donnée (« Viking* », « *Gaspard* »…), repris par le
        receveur dans son journal d'étiquettes : journal du donneur (historique), sinon mémoire commune des mots-clés."""
        try:
            hist = HISTORY.tag_keywords(t["donor"], [g.get("title") or "" for g in t["give"] if not g.get("keyword")])
        except Exception:  # noqa: BLE001 — sans historique : mémoire commune seule
            hist = {}
        for g in t["give"]:
            if not g.get("keyword"):
                g["keyword"] = hist.get(g.get("title") or "") or (KEYWORDS.map.get(f"{g['cardId']}|{g['rarity']}") or {}).get("kw") or None

    @staticmethod
    def w_trigger(donor, cfg, now):
        """1.60.3 : solde du donneur ≥ seuil des W, lu il y a moins de 30 min."""
        b = ALERTS.balances.get(donor) or {}
        return (b.get("w") or 0) >= int(cfg["triggerW"]) and now * 1000 - (b.get("at") or 0) < TRADE_BAL_FRESH_SEC * 1000

    @staticmethod
    def recv_tag(recv):
        """1.52.0 (choix du 22/12) : étiquette posée par le receveur sur les cartes reçues = celle de SA règle d'étiquetage
        automatique (1re règle active sans rareté) ; sans règle : l'étiquette qu'avait la carte chez le donneur."""
        rules = (((STORE.summary(recv) or {}).get("tags") or {}).get("ruleList") or [])
        return next((str(r["tag"]) for r in rules if r.get("enabled") is not False and not r.get("rarity") and r.get("tag")), None)

    @staticmethod
    def counterpart(r, stock):
        """2 cartes de même rareté ; sinon 1 de même rareté + 2 de la rareté d'en dessous ; sinon 3 d'en dessous."""
        same = stock.get(r, [])
        below = stock.get(RAR_ORDER[RAR_ORDER.index(r) - 1], []) if r in RAR_ORDER and RAR_ORDER.index(r) > 0 else []
        if len(same) >= 2:
            return [same.pop(), same.pop()]
        if len(same) == 1 and len(below) >= 2:
            return [same.pop(), below.pop(), below.pop()]
        if len(below) >= 3:
            return [below.pop(), below.pop(), below.pop()]
        return []

    def job_of(self, jid):
        return next((j for j in JOBS.jobs if j["id"] == jid), None)

    def start_job(self, t, kind, sid, trade):
        """Renvoie True si quelque chose a changé (demande créée, ou nouvelle raison d'attente). 1.64.0 :
        avant, « True » même pour la même attente → data/trades.json réécrit toutes les 30 s tant qu'un compte était occupé."""
        r = JOBS.create(kind, [sid], [], STORE.summary, payload={sid: {"trade": trade}})[0]
        if r.get("ok"):
            t["jobId"], t["jobKind"] = r["id"], kind
            return True
        msg = f"en attente : {r.get('reason')}"
        changed = t.get("message") != msg
        t["message"] = msg
        return changed

    def step(self, t, cfg, now):
        """Fait avancer un échange en cours d'une étape (au plus). Renvoie True si quelque chose a changé."""
        if t["status"] == "planned" and not t["give"] and t.get("jobId") and not self.w_trigger(t["donor"], cfg, now):
            j = self.job_of(t["jobId"])   # 1.60.3 : envoi sans carte pas encore parti, déclenché par un solde périmé → annulé
            if j and j["status"] == "queued":
                JOBS.cancel(j["id"])
                t.pop("jobId", None); t.pop("jobKind", None)
                t["status"], t["message"] = "skipped", "sans carte et solde sous le seuil (ou pas relu depuis 30 min) : annulé avant l'envoi"
                return True
        if t.get("jobId"):
            j = self.job_of(t["jobId"])
            if not j:
                # 1.64.0 : demande disparue de la file (redémarrage, fichier limité aux 200 dernières) : l'échange
                # restait bloqué pour toujours (et son donneur avec). Envoi : issue inconnue → alerte, jamais renvoyé seul.
                kind = t.pop("jobKind", None)
                t.pop("jobId", None)
                if kind == "tradeSend":
                    t["status"], t["message"] = "alert", "⚠ demande d'envoi perdue par le hub, issue inconnue : vérifiez sur le site ; échanges automatiques suspendus pour ce donneur"
                    SESSIONS.event(t["donor"], "échange automatique : envoi d'issue inconnue, alerte")
                else:
                    t["message"] = "demande perdue par le hub : étape refaite"
                return True
            if j["status"] in ACTIVE:
                return False
            msg = str(j.get("message") or "")
            if j["status"] != "done" and "pas confirmé le départ" in msg and t.get("unsentTries", 0) < 3:
                # 1.55.1 : demande jamais reçue par l'extension (Chrome redémarré, contact perdu) : rien n'a été fait sur le
                # site, nouvel essai à l'étape suivante (3 fois au plus).
                t["unsentTries"] = t.get("unsentTries", 0) + 1
                t["message"] = f"demande non reçue par l'extension : nouvel essai ({t['unsentTries']}/3)"
                t.pop("jobId", None); t.pop("jobKind", None)
                return True
            if j["status"] != "done":
                if "blocage" in msg:
                    t["blocks"] = t.get("blocks", 0) + 1
                    if t["blocks"] >= 2:
                        t["status"], t["message"] = "alert", f"⚠ second blocage du site ({msg[:120]}) : échanges automatiques suspendus pour ce donneur"
                        SESSIONS.event(t["donor"], "échange automatique : second blocage du site, alerte")
                    else:
                        t["status"], t["retryAt"], t["message"] = "blocked", now + TRADE_RETRY_SEC, f"blocage du site : nouvel essai à {datetime.fromtimestamp(now + TRADE_RETRY_SEC).strftime('%H:%M')}"
                    t["retryStep"] = t.get("jobKind")
                else:
                    t["status"], t["message"] = "error", msg[:200] or j["status"]
                    if "plus disponible" in msg:   # 1.55.4 : collection périmée → relue (donneur et receveur) avant un nouveau plan
                        t["staleAt"] = now
                        for x in (t["donor"], t["receiver"]):
                            JOBS.create("collection", [x], [], STORE.summary)
                t.pop("jobId", None)
                return True
            kind = t.pop("jobKind", None)
            t.pop("jobId", None)
            if kind == "tradeSend":
                m = re.search(r"trade:([0-9a-f-]{36});w:(\d+)", msg)
                if not m and UNKNOWN_RESULT in msg:
                    # 1.64.0 : fin vue sur le disque sans accusé : l'échange a peut-être été créé sur le site.
                    # Jamais « rien à envoyer » (ses cartes seraient reproposées) : alerte, vérification par l'utilisateur.
                    t["status"], t["message"] = "alert", "⚠ envoi terminé sans accusé de l'extension (échange peut-être créé) : vérifiez sur le site ; échanges automatiques suspendus pour ce donneur"
                    SESSIONS.event(t["donor"], "échange automatique : envoi sans accusé, alerte")
                    return True
                if not m:
                    t["status"], t["message"] = "skipped", msg[:200] or "rien à envoyer"
                    return True
                b = re.search(r";bal:(\d+)", msg)   # 1.60.3 : solde du donneur après l'envoi (extension ≥ 0.73.1), sinon périmé
                ALERTS.balances[t["donor"]] = {"w": max(0, int(b.group(1)) - int(m.group(2))), "at": int(now * 1000)} if b \
                    else {**(ALERTS.balances.get(t["donor"]) or {"w": 0}), "at": 0}
                t["tradeId"], t["w"], t["status"], t["message"] = m.group(1), int(m.group(2)), "sent", "envoyé, acceptation par le receveur"
                return True
            if kind == "tradeAccept":
                t["acceptedAt"] = now
                m = re.search(r";found:(\d+)/(\d+)", msg)
                g = re.search(r";tagged:(\d+);tag:(.+)$", msg)
                # 1.52.0 (extension ≥ 0.68.0) : le receveur a relu SEULEMENT les cartes reçues et les a étiquetées.
                nf = sum(1 for x in t["give"] if x.get("filler"))   # 1.61.0 : cartes ajoutées au hasard, non étiquetées
                if m and g and int(m.group(1)) == len(t["give"]) and int(g.group(1)) == int(m.group(1)) - nf:
                    t["status"], t["message"] = "receiving", f"reçu par le receveur : {len(t['give'])} carte(s) + {t.get('w', 0)} W, étiquetées « {g.group(2)} » ; le donneur relit ses cartes reçues"
                    return True
                t["status"], t["message"] = "accepted", ("accepté ; " + (f"{m.group(1)}/{m.group(2)} carte(s) reçue(s) retrouvée(s) : " if m else "")
                                                         + "collection du receveur relue pour l'étiquetage")
                return True
            if kind == "collection":
                t["status"], t["message"] = "tagging", "étiquetage des cartes reçues"
                return True
            if kind == "tags":
                t["tagQueue"] = t.get("tagQueue", [])[1:]
                if not t["tagQueue"]:
                    t["status"], t["message"] = "receiving", f"reçu par le receveur : {len(t['give'])} carte(s) + {t.get('w', 0)} W, étiquetées ; le donneur relit ses cartes reçues"
                return True
            if kind == "tradeReceive":   # 1.55.0 : le donneur a relu les cartes reçues
                m = re.search(r"received:(\d+)/(\d+)", msg)
                t["status"], t["message"] = "done", (f"terminé : {len(t['give'])} carte(s) + {t.get('w', 0)} W données, {m.group(1)}/{m.group(2)} carte(s) reçue(s) relue(s) par le donneur"
                                                    if m else f"terminé : {len(t['give'])} carte(s) + {t.get('w', 0)} W données")
                return True
        if t["status"] == "blocked" and now < t.get("retryAt", 0):
            return False   # nouvel essai 1 h après un blocage du site
        recv, donor = t["receiver"], t["donor"]
        if t["status"] == "planned" and not t["give"] and not self.w_trigger(donor, cfg, now):
            t["status"], t["message"] = "skipped", "sans carte et solde sous le seuil (ou pas relu depuis 30 min) : rien envoyé"
            return True   # 1.60.3
        if t["status"] == "planned":   # 1.55.2 : plan fait avec des cartes échangées depuis → refait au tour suivant
            g = self.gone()
            if any(x.get("userCardId") in g for x in t["give"] + t["take"]):
                t["status"], t["message"] = "skipped", "plan périmé (cartes déjà échangées) : refait au tour suivant"
                return True
        if t["status"] in ("planned",) or (t["status"] == "blocked" and t.get("retryStep") == "tradeSend"):
            ru = (STORE.cache.get(recv) or (None,) * 4)[3]
            return self.start_job(t, "tradeSend", donor, {"recipientId": ru, "give": t["give"], "take": t["take"]})
        if t["status"] == "sent" or (t["status"] == "blocked" and t.get("retryStep") == "tradeAccept"):
            du = (STORE.cache.get(donor) or (None,) * 4)[3]
            t["recvTag"] = self.recv_tag(recv)
            self.keywords(t)
            return self.start_job(t, "tradeAccept", recv, {"tradeId": t["tradeId"], "initiatorId": du, "tag": t["recvTag"] or (t["give"][0].get("tag") if t["give"] else None),
                                                           "receive": [{"cardId": g["cardId"], "rarity": g["rarity"], "title": g.get("title") or "", "keyword": g.get("keyword"),
                                                                        **({"filler": True} if g.get("filler") else {})} for g in t["give"]]})
        if t["status"] == "receiving" or (t["status"] == "blocked" and t.get("retryStep") == "tradeReceive"):
            # 1.55.0 (demande du 22/12) : le DONNEUR relit les cartes reçues (une requête par carte), sans les étiqueter.
            v = (JOBS.polls.get(donor) or {}).get("version") or "0"
            t.setdefault("recvSince", now)
            if ver_tuple(v) < MIN_EXT["tradeReceive"] and now - t["recvSince"] < 2 * 3600:
                return False   # mise à jour automatique de l'extension du donneur en cours : on l'attend (2 h au plus)
            if ver_tuple(v) < MIN_EXT["tradeReceive"]:
                t["status"], t["message"] = "done", t.get("message", "").replace("; le donneur relit ses cartes reçues", "") + " (extension du donneur trop ancienne pour relire les cartes reçues)"
                return True
            return self.start_job(t, "tradeReceive", donor, {"receive": [{"cardId": x["cardId"], "rarity": x["rarity"], "title": x.get("title") or ""} for x in t["take"]],
                                                             "gave": [g["userCardId"] for g in t["give"]]})   # 1.55.3 : cartes données, retirées chez le donneur
        if t["status"] == "accepted":
            e = STORE.cache.get(recv)   # 1.51.1 : collection du receveur déjà relue après l'acceptation (autre échange) : réutilisée
            if e and (e[2].get("collectionLoadedAt") or 0) / 1000 > t.get("acceptedAt", 0) + 5:
                t["status"], t["message"] = "tagging", "collection du receveur déjà relue : étiquetage"
                return True
            return self.start_job(t, "collection", recv, {})
        if t["status"] == "tagging":
            e = STORE.cache.get(recv)
            if not e or (e[2].get("collectionLoadedAt") or 0) / 1000 < t.get("acceptedAt", 0):
                return False   # collection du receveur pas encore relue par le hub
            if "tagQueue" not in t:
                want, left = {}, {}
                self.keywords(t)
                kws = {}
                for g in t["give"]:
                    if (t.get("recvTag") or g.get("tag")) and not g.get("filler"):
                        k = (g["cardId"], g["rarity"])
                        want[k] = t.get("recvTag") or g["tag"]
                        left[k] = left.get(k, 0) + 1
                        kws[k] = g.get("keyword")
                t["kwById"] = {}
                by_tag = {}
                # 1.52.0 : autant d'exemplaires que de cartes reçues, les plus récents d'abord (un exemplaire que le receveur
                # avait déjà n'est pas étiqueté)
                for c in sorted(e[2]["items"], key=lambda c: c.get("obtainedAt") or "", reverse=True):
                    k = (c.get("cardId"), c.get("rarity"))
                    tag = want.get(k)
                    if tag and left.get(k, 0) > 0:
                        left[k] -= 1
                        if not any(str(x).lower() == tag.lower() for x in c.get("tags") or []):
                            by_tag.setdefault(tag, []).append(c["id"])
                            t["kwById"][c["id"]] = kws.get(k)
                t["tagQueue"] = [[tag, ids] for tag, ids in by_tag.items()]
                if not t["tagQueue"]:
                    t["status"], t["message"] = "receiving", f"reçu par le receveur : {len(t['give'])} carte(s) + {t.get('w', 0)} W ; le donneur relit ses cartes reçues"
                    return True
            tag, ids = t["tagQueue"][0]
            items, _ = STORE.check_tags(recv, "add", tag, ids)
            if not items:
                t["tagQueue"] = t["tagQueue"][1:]
                return True
            return self.tag_job(t, recv, tag, items)
        return False

    def tag_job(self, t, recv, tag, items):
        items = [{**x, "keyword": (t.get("kwById") or {}).get(x["id"])} for x in items]   # 1.53.0 : mot-clé d'origine par carte
        r = JOBS.create("tags", [recv], [], STORE.summary, payload={recv: {"items": items, "action": "add", "tag": tag, "keyword": "échange auto"}})[0]
        if r.get("ok"):
            t["jobId"], t["jobKind"] = r["id"], "tags"
            return True
        return False   # 1.64.0 : refus (compte occupé) → rien de changé, pas de réécriture du fichier

    @staticmethod
    def fillers(sid, gone, exclude, n):
        """1.61.0 : n cartes au hasard du donneur, sans étiquette ou seulement « Non vendu » ; jamais une L, une favorite,
        une carte en vente, à recharger ou déjà échangée."""
        e = STORE.cache.get(sid)
        if not e or n <= 0:
            return []
        roles = (((STORE.summary(sid) or {}).get("tags") or {}).get("roles") or {})
        sale = {a.get("userCardId") for a in e[2]["auctions"]["items"]}
        pool_ = [c for c in e[2]["items"] if c.get("rarity") != "L" and not c.get("starred") and not c.get("stale") and c.get("id") not in sale
                 and c.get("id") not in gone and c.get("id") not in exclude and all(roles.get(str(t).lower()) == "unsold" for t in c.get("tags") or [])]
        return random.sample(pool_, min(n, len(pool_)))

    def plan(self, donor, cfg, reserved, recv=None, min_cards=0):
        gone = self.gone()
        give = self.eligible(donor, cfg, gone)[:TRADE_MAX_GIVE]   # 1.56.0 : TOUTES les cartes étiquetées (garde-fou 40)
        filler_ids = set()
        if len(give) < min_cards:   # 1.61.0 : échange lancé par le solde de W → complété au hasard jusqu'à min_cards
            extra = self.fillers(donor, gone, {c["id"] for c in give}, min_cards - len(give))
            filler_ids = {c["id"] for c in extra}
            give = give + extra
        stock = self.stock(recv or cfg["assign"].get(donor) or cfg["receiver"], reserved | gone)
        out_give, take = [], []
        for c in give:
            r = c.get("rarity")
            # 1.56.1 : 100 cartes au total par échange — on s'arrête avant la carte dont la contrepartie dépasserait
            if len(out_give) + len(take) + 1 + (3 if len(stock.get(r, [])) < 2 else 2) > TRADE_MAX_ITEMS:
                break
            cp = self.counterpart(r, stock)
            filler = c["id"] in filler_ids
            tag = None if filler else next((t for t in c.get("tags") or []), None)
            out_give.append({"userCardId": c["id"], "cardId": c.get("cardId"), "rarity": c.get("rarity"), "title": c.get("title"), "tag": tag,
                             **({"filler": True} if filler else {})})   # 1.61.0 : carte ajoutée au hasard, jamais étiquetée à l'arrivée
            take += [{"userCardId": x["id"], "cardId": x.get("cardId"), "rarity": x.get("rarity"), "title": x.get("title")} for x in cp]
        return out_give, take

    def tick(self, now=None):
        now = now or time.time()
        cfg = self.cfg()
        changed = False
        with self.lock:
            for t in self.items:
                if t["status"] in ("planned", "sent", "accepted", "tagging", "receiving", "blocked") or t.get("jobId"):
                    if not (self.in_night(t["donor"]) or self.in_night(t["receiver"])):
                        changed = self.step(t, cfg, now) or changed
            active = {t["donor"] for t in self.items if t["status"] in ("planned", "sent", "accepted", "tagging", "receiving", "blocked")}
            alerted = {t["donor"] for t in self.items if t["status"] == "alert"}
            reserved = {x["userCardId"] for t in self.items if t["status"] in ("planned", "sent") for x in t.get("take", [])}
            receivers = set(cfg["assign"].values())
            for donor, recv in sorted(cfg["assign"].items(), key=lambda kv: session_sort_key(kv[0])):
                forced = donor in self.force
                if donor in active or donor == recv or donor in receivers or (donor in alerted and not forced) or (not cfg["enabled"] and not forced):
                    continue
                if donor not in STORE.cache or recv not in STORE.cache or self.in_night(donor) or self.in_night(recv):
                    continue
                st = max((t.get("staleAt") or 0 for t in self.items if t["donor"] == donor), default=0)
                if st and any(((STORE.cache.get(x) or (None, None, {}))[2].get("collectionLoadedAt") or 0) / 1000 < st for x in (donor, recv)):
                    continue   # 1.55.4 : refus « carte plus disponible » : on attend la relecture des deux collections
                wt = self.w_trigger(donor, cfg, now)   # 1.60.3 : solde frais seulement
                elig = self.eligible(donor, cfg, self.gone())   # 1.55.2 : sans les cartes déjà échangées
                need = self.threshold(donor, cfg)
                if not forced and len(elig) < need and not wt:
                    continue
                by_w = wt and len(elig) < need and not forced   # 1.61.0 : lancé par le solde de W → 20 cartes au moins
                give, take = self.plan(donor, cfg, reserved, recv, TRADE_W_MIN_CARDS if by_w else 0)
                self.force.discard(donor)
                if not give and not wt and not forced:
                    continue
                reserved |= {x["userCardId"] for x in take}
                self.items.append({"id": os.urandom(5).hex(), "donor": donor, "receiver": recv, "at": int(now), "status": "planned", "give": give, "take": take,
                                   "why": "à la main" if forced else (f"{len(elig)} cartes étiquetées (seuil tiré : {need})" if len(elig) >= need
                                          else f"{int(cfg['triggerW'])} W atteints : {sum(1 for x in give if not x.get('filler'))} étiquetée(s) + {sum(1 for x in give if x.get('filler'))} au hasard"),
                                   "message": "prévu"})
                self.threshold(donor, cfg, redraw=True)   # 1.56.0 : nouveau seuil pour le prochain envoi
                changed = True
            if changed:
                self.save()

    def request(self, donors):
        with self.lock:
            self.force |= set(donors)

    def view(self):
        with self.lock:
            cfg = self.cfg()
            nxt = {d: self.threshold(d, cfg) for d in cfg["donors"]}
            gone = self.gone()
            elig = {d: len(self.eligible(d, cfg, gone)) for d in cfg["donors"]}
            # 1.64.0 : copie profonde sous le verrou — la page sérialisait les échanges pendant que le fil de fond
            # les modifiait (« dictionary changed size during iteration » → Administration vide).
            items = json.loads(json.dumps(list(reversed(self.items[-100:])), ensure_ascii=False))
            return {"config": cfg, "next": nxt, "eligible": elig, "items": items}


TRADES = None
AUTOBUY_MIN_EXT = (0, 60, 0)
AUTOBUY_LEAD_SEC = 150    # vente qui finit dans moins de 2 min 30 : trop tard pour programmer l'enchère auto


class AutoBuy:
    """Achat automatique des L / L+ trouvées par les alertes (1.41.0).
    Par carte suivie en « achat auto » : max en W fixé dans le hub (mot de passe). Acheteurs : comptes « acheteur » (Administration), choisis
    selon leur solde moins ce qui est déjà engagé, en alternance. Jamais une carte (titre + L / L+) qu'un acheteur possède
    déjà ou déjà achetée ; une seule enchère auto à la fois par carte ; la vente qui finit la première sous le max ; si elle
    est perdue, la suivante. Fichier data/alerts-autobuy.json."""

    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()
        self.items = []
        self.turn = 0
        try:
            with open(path, encoding="utf-8") as f:
                self.items = [x for x in json.load(f) if isinstance(x, dict)][-500:]
        except (FileNotFoundError, ValueError):
            pass

    def save(self):
        write_json(self.path, self.items[-500:])

    @staticmethod
    def key(title, shiny):
        return f"{norm_title(title)}|{'L+' if shiny else 'L'}"

    def owned(self, buyers, key):
        for sid in buyers:
            e = STORE.cache.get(sid)
            for c in (e[2]["items"] if e else []):
                if c.get("rarity") == "L" and self.key(c.get("title"), c.get("shiny")) == key:
                    return sid
        return None

    def tick(self, now_ms=None):
        now_ms = now_ms or time.time() * 1000
        rules = {alert_rule_label(r): r for r in ALERTS.cfg.get("rules", []) if r.get("buy")}
        buyers = [b for b in HUB.admin().get("buyers", []) if b in dict(list_sessions())]
        changed = False
        with self.lock:
            # 1) issue des enchères programmées (lue dans les enchères auto de l'acheteur)
            for x in self.items:
                if x["status"] != "programmed":
                    continue
                sn = next((s for s in (STORE.summary(x["buyer"]) or {}).get("snipesRecent", []) if s["auctionId"] == x["auctionId"]), None)
                hs = next((h for h in ALERTS.snipes if h["id"] == x.get("snipeId")), None)
                if hs and hs["status"] == "error":
                    x["status"], x["message"], changed = "error", hs.get("message") or "refusée par l'extension", True
                elif sn and sn["wins"] > 0:
                    x["status"], x["price"], x["message"], changed = "won", sn.get("lastBid"), "gagnée", True
                elif sn and sn["status"] == "done" and re.match(r"(perdue|max dépassé|budget)", sn.get("result") or ""):
                    x["status"], x["message"], changed = "lost", sn.get("result") or "perdue", True   # issue certaine : perdue
                elif sn and sn["status"] in ("stopped", "error", "done") and sn.get("lastBid") is None:
                    x["status"], x["message"], changed = "lost", f"aucune mise ({sn.get('result') or sn['status']})", True
                elif sn and sn["status"] in ("stopped", "error", "done"):
                    # 1.43.0–1.44.0 (relectures) : mise envoyée puis arrêt / remplacement / erreur = issue INCONNUE (peut-être
                    # gagnée) → carte bloquée, jamais rachetée automatiquement tant que l'utilisateur n'a pas vérifié.
                    x["status"], x["message"], changed = "uncertain", f"issue incertaine après une mise ({sn.get('result') or sn['status']}) : carte bloquée, à vérifier", True
                elif not sn and (parse_at(x.get("endAt")) or datetime.now(timezone.utc)).timestamp() * 1000 + 15 * 60000 < now_ms:
                    x["status"], x["message"], changed = "uncertain", "enchère introuvable chez l'acheteur : carte bloquée, à vérifier", True
            # 2) nouvelles enchères à programmer
            hits = sorted((h for h in ALERTS.hits if h.get("rule") in rules), key=lambda h: h.get("endAt") or "9")
            busy = {x["key"] for x in self.items if x["status"] in ("programmed", "won", "uncertain")}
            tried = {x["auctionId"] for x in self.items}
            for h in hits:
                end = parse_at(h.get("endAt"))
                if not end or end.timestamp() * 1000 - now_ms < AUTOBUY_LEAD_SEC * 1000 or h["auctionId"] in tried:
                    continue
                r = rules[h["rule"]]
                k = self.key(h["title"], h.get("shiny"))
                if k in busy:
                    continue
                price = h.get("currentBid") if h.get("currentBid") is not None else h.get("base")
                rec = {"key": k, "title": h["title"], "shiny": bool(h.get("shiny")), "auctionId": h["auctionId"], "endAt": h.get("endAt"),
                       "max": r["max"], "at": int(now_ms), "buyer": None, "price": None}
                own = self.owned(buyers, k)
                if own:
                    self.items.append({**rec, "status": "skipped", "message": f"déjà possédée par {label(own)}"})
                    busy.add(k); tried.add(h["auctionId"]); changed = True
                    continue
                if price is not None and price >= r["max"]:
                    self.items.append({**rec, "status": "skipped", "message": f"déjà à {price} W (max {r['max']} W)"})
                    tried.add(h["auctionId"]); changed = True
                    continue
                engaged = {b: sum(x["max"] for x in self.items if x["status"] == "programmed" and x["buyer"] == b) for b in buyers}
                ok = [b for b in buyers if ver_tuple((JOBS.polls.get(b) or {}).get("version") or "") >= AUTOBUY_MIN_EXT
                      and ((ALERTS.balances.get(b) or {}).get("w") or 0) - engaged[b] >= r["max"]]
                if not ok:
                    self.items.append({**rec, "status": "skipped", "message": "aucun acheteur n'a les fonds (solde − engagé < max)"})
                    tried.add(h["auctionId"]); changed = True
                    continue
                buyer = ok[self.turn % len(ok)]
                self.turn += 1
                sn, why = ALERTS.add_snipe(buyer, h["auctionId"], r["max"], source="hub-auto")
                if not sn:
                    self.items.append({**rec, "status": "error", "message": why})
                    tried.add(h["auctionId"]); changed = True
                    continue
                self.items.append({**rec, "buyer": buyer, "snipeId": sn["id"], "status": "programmed", "message": "enchère auto programmée"})
                busy.add(k); tried.add(h["auctionId"]); changed = True
                print(f"achat auto : {h['title']} ({'L+' if h.get('shiny') else 'L'}) → {label(buyer)}, max {r['max']} W", flush=True)
            if changed:
                self.save()

    def view(self):
        with self.lock:
            return list(reversed(self.items[-100:]))


class Store:
    def __init__(self):
        self.lock = threading.Lock()
        self.cache = {}  # sid -> (signature, résumé, cartes, identifiant complet)
        self.last_scan = 0.0
        self.result = None
        self._wanted = {}      # sid -> (signature, clés voulues : ses cartes + souhaits)
        self.push_upto = {}    # sid -> repère des envois quand le tableau de ce compte a été calculé (1.65.0)

    @staticmethod
    def signature(path):
        try:
            return tuple(sorted((n, os.stat(os.path.join(path, n)).st_mtime_ns) for n in os.listdir(path)
                                if n.endswith((".ldb", ".log"))))
        except FileNotFoundError:
            return None

    def get(self, force=False):
        """Résultat en mémoire. La relecture du disque est faite par le fil de fond (refresher) toutes les CACHE_SEC s :
        une requête (page, extension) n'attend jamais un décodage, sauf au tout premier appel ou sur « Actualiser »."""
        if self.result and not force:
            return self.result
        with self.lock:
            if self.result and not force:
                return self.result
            sessions = []
            scan_t0 = time.time()
            for sid, path in list_sessions():
                old = self.cache.get(sid)
                # 1.65.0 : valeurs envoyées par l'extension quand le hub peut s'y fier (voir SyncCheck), sinon
                # le profil Chrome sur le disque, relu seulement s'il a changé.
                try:
                    poll = JOBS.polls.get(sid) or {}
                    ses = globals().get("SESSIONS")
                    pushed = SYNC.trusted(sid, ses.main_pid(sid) if ses else None, poll.get("at"), poll.get("version"))
                except Exception as ex:  # noqa: BLE001 — jamais bloquant : disque
                    print(f"envois ({sid}) : {type(ex).__name__}: {ex}", flush=True)
                    pushed = None
                if pushed is not None:
                    sig = ("push", pushed[0])
                    if SYNC.need_verify(sid):   # contrôle par le disque (30 min, ou chaque minute pendant un écart)
                        try:
                            mt = disk_mtime(sid, path)   # 1.66.1 : relevée AVANT la lecture (prudent)
                            draw = read_profile(sid, path)   # 1.66.0 : collection depuis IndexedDB si migrée
                            SYNC.count("diskReads")
                            if draw.get(INCOMPLETE):
                                SYNC.postpone(sid)
                            else:
                                SYNC.compare(sid, draw, mt)
                        except Exception as ex:  # noqa: BLE001
                            print(f"contrôle des envois ({sid}) : {type(ex).__name__}: {ex}", flush=True)
                else:
                    sig = self.signature(path)
                if old and old[0] == sig:
                    sessions.append(old[1])
                    continue
                try:
                    if pushed is not None:
                        raw = pushed[1]
                        self.push_upto[sid] = pushed[2]   # repère des valeurs utilisées (known_at)
                        SYNC.count("pushBuilds")
                    else:
                        mt = disk_mtime(sid, path)
                        raw = read_profile(sid, path)   # 1.66.0 : collection depuis IndexedDB si migrée
                        SYNC.count("diskReads")
                        if ("dailyStats" not in raw or raw.get(INCOMPLETE)) and old:  # compactage / base partielle : on garde l'ancienne
                            sessions.append(old[1])
                            continue
                        raw.pop(INCOMPLETE, None)
                    s = summarize(sid, raw)
                    s["readAt"] = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
                    long_sales = None
                    if HISTORY:   # 1.33.0 : totaux tirés de la mémoire longue (écrite d'abord, ici même)
                        try:
                            HISTORY.write("raw", sid, history.rows_from_raw(sid, raw))
                            now = datetime.now(timezone.utc)
                            acc = HISTORY.account(sid, now.isoformat(), (now - timedelta(hours=24)).isoformat(), SOLD_KEEP)
                            long_sales = acc.pop("sales")
                            s.update(acc)
                        except Exception as ex:  # noqa: BLE001 — repli : chiffres de l'extension
                            print(f"historique ({sid}) : {type(ex).__name__}: {ex}", flush=True)
                    tl = [{"at": e.get("at"), "title": e.get("title"), "tag": e.get("tag"), "keyword": e.get("keyword"), "src": tag_source(e)}
                          for e in (raw.get("tagLog") or [])[-TAGLOG_KEEP:] if isinstance(e, dict)]
                    sales = sales_from_history(long_sales) if long_sales is not None else sales_of(raw)
                    self.cache[sid] = (sig, s, cards_of(sid, raw), raw.get("myUserId"), rule_keywords(raw), tl, sales)
                    if pushed is None:
                        SYNC.compare(sid, raw, mt)   # 1.31.0 : envois de l'extension comparés au disque
                    s["source"] = "envois" if pushed is not None else "disque"   # 1.65.0
                    sessions.append(s)
                except Exception as e:  # une session illisible n'empêche pas les autres
                    if old:
                        sessions.append(old[1])
                    else:
                        sessions.append({"id": sid, "label": label(sid), "error": f"{type(e).__name__}: {e}"})
            self.last_scan = scan_t0   # heure de DÉBUT de la relecture : tout ce qui était écrit avant est connu
            try:   # mémoire commune des mots-clés (comptes lus correctement seulement)
                KEYWORDS.update({sid: e[4] for sid, e in self.cache.items() if len(e) > 4},
                                {sid: {f"{c.get('cardId')}|{c.get('rarity')}" for c in e[2]["items"]} for sid, e in self.cache.items()},
                                {f"{c.get('cardId')}|{c.get('rarity')}": c.get("title") for e in self.cache.values() for c in e[2]["items"] if c.get("title")})
            except Exception as ex:  # noqa: BLE001 — jamais bloquant pour le tableau de bord
                print(f"mots-clés : {type(ex).__name__}: {ex}", flush=True)
            self.result = {"version": VERSION, "generatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
                           "sessions": sessions}
            return self.result

    def session_of_uid(self, uid):
        if not uid or not isinstance(uid, str):
            return None
        self.get()
        for sid, entry in list(self.cache.items()):
            if entry[3] and entry[3] == uid:
                return sid
        return None

    def summary(self, sid):
        e = self.cache.get(sid)
        return e[1] if e else None

    def known_at(self, sid):
        """Heure jusqu'à laquelle tout ce que l'extension de ce compte a écrit est connu du hub : repère des envois quand
        le compte est servi par ses envois (1.65.0), sinon début de la dernière relecture du disque."""
        e = self.cache.get(sid)
        if e and isinstance(e[0], tuple) and e[0][:1] == ("push",):
            return SYNC.known_at(sid, e[0][1], self.push_upto.get(sid, 0.0))
        return self.last_scan

    def merged_prices(self):
        """Prix les plus récents de chaque carte, tous comptes confondus (le prix du marché est le même pour tous).
        1.30.0 : le pool commun, en UN exemplaire (avant : 13 copies lues sur le disque, 1,8 Go)."""
        return pool().map

    def wanted_keys(self, sid):
        """Prix que l'extension de ce compte doit garder (décision du 20/12) : ses cartes + la liste de souhaits."""
        e = self.cache.get(sid)
        if not e:
            return None
        old = self._wanted.get(sid)
        wrev = (CONTACTS.wish or {}).get("at")
        if old and old[0] == (e[0], wrev):
            return old[1]
        keys = {f"{c.get('cardId')}|{c.get('rarity')}" for c in e[2]["items"] if c.get("cardId")}
        keys |= {f"{x.get('cardId')}|{x.get('rarity')}" for x in (CONTACTS.wish or {}).get("items", []) if isinstance(x, dict)}
        self._wanted[sid] = ((e[0], wrev), keys)
        return keys

    def price_delta(self, sid, epoch, since):
        """Prix du pool à envoyer à ce compte depuis le numéro « since » : encore valables, relevés par un autre compte,
        pour ses cartes et ses souhaits seulement (1.30.0). Renvoie {"e", "s", "map", "more"}.
        1.44.0 (relecture neuve I4) : une carte qui ENTRE dans le compte (tirage, échange) reçoit tout de suite le prix déjà
        connu du pool — le curseur l'avait passée quand elle n'était pas voulue."""
        now_ms = time.time() * 1000
        fresh = lambda v: price_fresh(v, now_ms)
        wanted = self.wanted_keys(sid)
        out = pool().delta(sid, epoch, since, fresh, wanted=wanted, batch=self.POOL_BATCH, scan=self.POOL_SCAN)
        if wanted is not None:
            prev = getattr(self, "_wanted_sent", {}).get(sid)
            if prev is not None and out["e"] == epoch and since > 0:
                P = pool()
                for k in list(wanted - prev)[:2000]:
                    v = P.map.get(k)
                    if v and P.src.get(k) != sid and fresh(v):
                        out["map"][k] = dict(v)
            self._wanted_sent = {**getattr(self, "_wanted_sent", {}), sid: set(wanted)}
        return out

    POOL_BATCH = 2000      # prix envoyés au plus par contact (chaque minute). 1.27.0 : 5 000 → 2 000, réponses au contact plus légères
    POOL_SCAN = 40000      # entrées examinées au plus par contact

    def plan_prices(self, sids, rarities, now_ms=None, exclude=()):
        """Répartit les cartes à demander au site entre les comptes choisis : UNE requête par carte au plus, tous comptes
        confondus (une requête rapporte le prix de toutes les raretés de la carte). Renvoie {compte: [cardId…]}."""
        now_ms = now_ms or time.time() * 1000
        merged = self.merged_prices()
        plan = plan_price_requests({sid: (self.cache[sid][2]["items"] if sid in self.cache else []) for sid in sids},
                                   merged, set(rarities), now_ms)
        ex = set(exclude)  # cartes déjà confiées à une demande en cours : pas demandées deux fois
        return {sid: [c for c in cids if c not in ex] for sid, cids in plan.items()}

    def rarity_of(self, sid, ids):
        """Rareté de chaque carte demandée dans la collection du compte d'origine (entrée « sans vente » créée pour elle)."""
        e = self.cache.get(sid)
        want = set(ids)
        out = {}
        for c in (e[2]["items"] if e else []):
            if c.get("cardId") in want and c["cardId"] not in out:
                out[c["cardId"]] = c.get("rarity")
        return out

    def share_for(self, sid, rarities):
        """Prix connus relevés par d'autres comptes pour les cartes de ce compte des raretés choisies (l'extension
        n'écrit que ceux plus récents que les siens)."""
        if sid not in self.cache:
            return {}
        P = pool()
        out = {}
        for c in self.cache[sid][2]["items"]:
            if c.get("rarity") not in rarities:
                continue
            k = f"{c.get('cardId')}|{c.get('rarity')}"
            m = P.map.get(k)
            if m and P.src.get(k) != sid:
                out[k] = {f: m.get(f) for f in PRICE_FIELDS}
        return out

    def tag_log(self, sids):
        """Journal des étiquettes des comptes choisis (1 000 dernières lignes par compte)."""
        self.get()
        return {sid: self.cache[sid][5] for sid in sids if sid in self.cache and len(self.cache[sid]) > 5}

    def sales_stats(self, sids):
        """Enchères terminées des comptes choisis + prix connus de leurs cartes (le score est calculé dans la page
        avec saleScore de l'extension, même formule que la colonne « Score vente »)."""
        self.get()
        rows = {sid: self.cache[sid][6] for sid in sids if sid in self.cache and len(self.cache[sid]) > 6}
        merged = self.merged_prices()
        prices = {}
        for lst in rows.values():
            for r in lst:
                k = f"{r[1]}|{r[2]}"
                if k not in prices:
                    p = merged.get(k)
                    prices[k] = [p.get(f) for f in PRICE_FIELDS] if p else None
        return {"saleFields": SALE_FIELDS, "priceFields": PRICE_FIELDS, "sessions": rows,
                "prices": {k: v for k, v in prices.items() if v}, "suspect": self.suspect_rule()}

    def suspect_rev(self):
        return self.suspect_rule()["rev"]

    def suspect_rule(self):
        """Seuils « prix suspect » : 99e centile du prix moyen de chaque rareté, sur tous les prix connus (pool commun)."""
        merged = self.merged_prices()
        cached = getattr(self, "_suspect", None)
        rev = pool().rev
        # 1.64.0 : le pool change à presque chaque contact pendant une demande de prix (0,04 s de calcul sur
        # 195 000 prix à chaque contact) : recalcul au plus une fois par minute (centiles stables d'une minute à l'autre).
        if cached and (cached[0] == rev or time.time() - cached[2] < 60):
            return cached[1]
        by = {}
        for k, v in list(merged.items()):   # 1.64.0 : copie (un envoi de prix peut ajouter une carte pendant le parcours)
            a = v.get("avg") if isinstance(v, dict) else None
            if isinstance(a, (int, float)):
                by.setdefault(k.rsplit("|", 1)[-1], []).append(a)
        over = {}
        for r, lst in by.items():
            lst.sort()
            over[r] = lst[min(len(lst) - 1, int(len(lst) * SUSPECT_PCT))]
        rule = {"rev": "-".join(f"{r}{over[r]}" for r in sorted(over)), "over": over, "mult": SUSPECT_MULT, "maxTotal": SUSPECT_MAX_TOTAL, "multRecent": SUSPECT_MULT_RECENT, "maxRecent": SUSPECT_MAX_RECENT}
        self._suspect = (rev, rule, time.time())
        return rule

    def cards(self, sids):
        """Collections des sessions choisies + prix les plus récents connus (tous comptes confondus : prix du marché)."""
        self.get()
        out = {}
        for sid in sids:
            e = self.cache.get(sid)
            if e:
                out[sid] = e[2]
        merged = self.merged_prices()
        # Format compact : chaque carte = tableau dans l'ordre de CARD_FIELDS, suivi de son prix (ordre de PRICE_FIELDS)
        # ou null. Les identifiants ne sont pas répétés dans une table de prix à part (~3 fois plus léger).
        def row(c):
            p = merged.get(f"{c.get('cardId')}|{c.get('rarity')}")
            return [c.get(f) for f in CARD_FIELDS] + [[p.get(f) for f in PRICE_FIELDS] if p else None]
        compact = {sid: {**{k: v for k, v in d.items() if k != "items"}, "items": [row(c) for c in d["items"]]}
                   for sid, d in out.items()}
        uns = UNSELLABLE.get()
        return {"cardFields": CARD_FIELDS, "priceFields": PRICE_FIELDS, "sessions": compact, "suspect": self.suspect_rule(),
                "unsellable": {sid: uns.get(sid, {}) for sid in out}, "unsellableTours": int(HUB.admin().get("unsellableTours", UNSELLABLE_TOURS))}

    def check_discard(self, sid, wanted):
        """Défausse : chaque ligne revérifiée sur la collection lue sur le disque (mêmes garde-fous que planDiscard de
        l'extension). wanted = [{id, wanted, keep}]. Renvoie (lignes retenues complètes, {raison: nombre})."""
        e = self.cache.get(sid)
        if not e:
            return [], {"compte illisible": len(wanted)}
        items = {c.get("id"): c for c in e[2]["items"]}
        excluded = {str(t).lower() for t in e[2].get("excludedTags") or []}
        on_sale = {a.get("userCardId") for a in e[2]["auctions"]["items"] if a.get("userCardId")}
        out, rej, seen = [], {}, set()
        bad = lambda why: rej.__setitem__(why, rej.get(why, 0) + 1)
        for w in wanted:
            c = items.get(w.get("id")) if isinstance(w, dict) else None
            try:
                keep, want = int(w.get("keep")), int(w.get("wanted"))
            except (TypeError, ValueError, AttributeError):
                bad("ligne invalide"); continue
            if not c:
                bad("carte absente de la collection lue (rechargez-la)"); continue
            if c["id"] in seen:
                bad("ligne en double"); continue
            seen.add(c["id"])
            count = int(c.get("count") or 1)
            if c.get("rarity") in ("L", "L+"):   # 1.62.0 (demande du 22/12) : jamais une Légendaire, même cochée
                bad("Légendaire (L / L+) : jamais défaussée"); continue
            if c.get("starred"):
                bad("favori"); continue
            if any(str(t).lower() in excluded for t in c.get("tags") or []):
                bad("étiquette exclue"); continue
            if c.get("stale"):
                bad("exemplaire déjà défaussé ou vendu : collection à recharger"); continue
            if c["id"] in on_sale:
                bad("en vente"); continue
            if keep < 0 or want < 1:
                bad("rien à défausser"); continue
            want = min(want, count - keep)
            if want < 1:
                bad("rien à défausser (exemplaires à garder)"); continue
            out.append({"id": c["id"], "cardId": c.get("cardId"), "title": c.get("title"), "rarity": c.get("rarity"),
                        "count": count, "wanted": want, "keep": keep})
        return out, rej

    def check_fixed(self, sid, action, rows):
        """1.62.0 : vente à prix fixe d'une L+ (une carte par compte et par demande). start : [{id, price, duration, tours,
        loop}] ; stop : [clé de la vente]. Renvoie (élément vérifié ou None, raison du refus)."""
        e = self.cache.get(sid)
        if not e:
            return None, "compte illisible"
        if not isinstance(rows, list) or len(rows) != 1:
            return None, "une seule carte par compte"
        live = [x for x in e[2].get("fixedSales") or [] if isinstance(x, dict) and x.get("state") in ("on", "waiting")]
        if action == "stop":
            key = rows[0]
            hit = next((x for x in live if isinstance(key, str) and x.get("key") == key), None)
            return ({"key": key, "title": hit.get("title")}, None) if hit else (None, "vente à prix fixe introuvable ou déjà terminée")
        w = rows[0] if isinstance(rows[0], dict) else {}
        c = next((x for x in e[2]["items"] if x.get("id") == w.get("id")), None)
        if not c:
            return None, "carte absente de la collection lue (rechargez-la)"
        if c.get("rarity") != "L" or not c.get("shiny"):
            return None, "prix fixe réservé aux L+"
        if c.get("starred"):
            return None, "favori : jamais mis en vente"
        if c.get("stale"):
            return None, "exemplaire à relire (collection à recharger)"
        excluded = {str(t).lower() for t in e[2].get("excludedTags") or []}
        bad = next((t for t in c.get("tags") or [] if str(t).lower() in excluded), None)
        if bad:
            return None, f"étiquette exclue « {bad} »"
        if any(a.get("userCardId") == c["id"] for a in e[2]["auctions"]["items"]):
            return None, "déjà en vente"
        if any(x.get("cardId") == c.get("cardId") for x in live):
            return None, "déjà en vente à prix fixe"
        try:
            price, duration = int(w.get("price")), int(w.get("duration"))
            loop = w.get("loop") is True
            tours = None if loop else int(w.get("tours"))
        except (TypeError, ValueError):
            return None, "réglages invalides"
        if not 1 <= price <= FIXED_MAX_PRICE:
            return None, "prix invalide"
        if duration not in FIXED_DURATIONS:
            return None, "durée invalide"
        if tours is not None and not 0 <= tours <= FIXED_MAX_TOURS:
            return None, f"nombre de remises en vente invalide (0 à {FIXED_MAX_TOURS})"
        return {"id": c["id"], "title": c.get("title"), "price": price, "duration": duration, "tours": tours, "loop": loop}, None

    def check_tags(self, sid, action, tag, ids):
        """Étiquettes : lignes de la collection lue sur le disque. Ajout : cartes qui ne l'ont pas encore ; retrait :
        cartes qui l'ont. Renvoie (lignes retenues, {raison: nombre})."""
        e = self.cache.get(sid)
        if not e:
            return [], {"compte illisible": len(ids)}
        items = {c.get("id"): c for c in e[2]["items"]}
        low = tag.lower()
        out, rej, seen = [], {}, set()
        bad = lambda why: rej.__setitem__(why, rej.get(why, 0) + 1)
        for i in ids:
            c = items.get(i)
            if not c:
                bad("carte absente de la collection lue (rechargez-la)"); continue
            if i in seen:
                continue
            seen.add(i)
            has = any(str(t).lower() == low for t in c.get("tags") or [])
            if action == "add" and has:
                bad("a déjà l'étiquette"); continue
            if action == "remove" and not has:
                bad("n'a pas cette étiquette"); continue
            out.append({"id": c["id"], "cardId": c.get("cardId"), "title": c.get("title"), "rarity": c.get("rarity")})
        return out, rej

    def excluded_tags(self, sid):
        e = self.cache.get(sid)
        return [str(t) for t in (e[2].get("excludedTags") or [])] if e else []

    def estimate(self, kind, sids, rarities):
        """Charge prévue d'une demande, AVANT confirmation : requêtes au site et durée par compte."""
        self.get()
        per = {}
        if kind == "collection":
            for sid in sids:
                n = self.cache[sid][2]["distinct"] if sid in self.cache else 0
                pages = n // 50 + 2  # 50 cartes par page, + statistiques et dernière page vide
                per[sid] = {"requests": pages, "minutes": round(pages * PAGE_SEC / 60, 1)}
            saved = 0
        else:
            plan = self.plan_prices(sids, rarities, exclude=JOBS.active_card_ids())
            now_ms = time.time() * 1000
            alone = 0
            P = pool()
            for sid in sids:   # sans partage : cartes sans prix valable relevé par CE compte
                alone += len({c["cardId"] for c in (self.cache[sid][2]["items"] if sid in self.cache else [])
                              if c.get("rarity") in rarities and not (price_fresh(P.map.get(f"{c['cardId']}|{c['rarity']}"), now_ms)
                                                                      and P.src.get(f"{c['cardId']}|{c['rarity']}") == sid)})
                n = len(plan.get(sid, []))   # 1.27.0 : plus de plafond, la demande est découpée en lots enchaînés
                per[sid] = {"requests": n, "minutes": round(n * PRICE_SEC / 60, 1), "lots": -(-n // PRICE_LOT) if n else 0}
            saved = max(0, alone - sum(v["requests"] for v in per.values()))  # évitées grâce au partage
        total = sum(v["requests"] for v in per.values())
        longest = max((v["minutes"] for v in per.values()), default=0)
        par = max(1, min(LIMITS[kind], MAX_PARALLEL))
        # Au plus « par » comptes à la fois : durée totale ≈ max(compte le plus long, somme / par).
        overall = round(max(longest, sum(v["minutes"] for v in per.values()) / par), 1)
        return {"kind": kind, "perSession": per, "total": total, "saved": saved, "longestMinutes": longest,
                "overallMinutes": overall, "parallel": par, "left": 0, "priceLot": PRICE_LOT}


FRESH_MS = PRICE_MAX_AGE_H * 3600 * 1000


def price_fresh(e, now_ms, max_age_h=None):
    """Même règle que isFresh de l'extension (0.30.0) : prix valable 7 jours, avec ou sans vente."""
    if not e or "spanWeeks" not in e or not e.get("fetchedAt"):
        return False
    hours = max(PRICE_MAX_AGE_H if max_age_h is None else max_age_h, 7 * 24 if e.get("avg") is None else 0)
    return now_ms - e["fetchedAt"] < hours * 3600 * 1000


def plan_price_requests(items_by_sid, merged, rarities, now_ms):
    # Une carte relue il y a moins de 7 jours par N'IMPORTE QUEL compte est à jour pour toutes ses raretés
    # (la réponse du site contient toutes les raretés vendues ; une rareté absente n'a pas de vente).
    card_last = {}
    for k, v in list(merged.items()):   # 1.64.0 : copie, le pool peut grandir pendant le parcours (autre fil)
        cid = k.split("|", 1)[0]
        card_last[cid] = max(card_last.get(cid, 0), v.get("fetchedAt") or 0)
    owners = {}
    for sid, items in items_by_sid.items():
        for c in items:
            if c.get("rarity") not in rarities or not c.get("cardId"):
                continue
            cid = c["cardId"]
            if price_fresh(merged.get(f"{cid}|{c['rarity']}"), now_ms) or now_ms - card_last.get(cid, 0) < FRESH_MS:
                continue
            owners.setdefault(cid, set()).add(sid)
    plan = {sid: [] for sid in items_by_sid}
    # Cartes possédées par peu de comptes d'abord, puis au compte le moins chargé (temps total le plus court).
    for cid in sorted(owners, key=lambda x: (len(owners[x]), x)):
        best = min(sorted(owners[cid], key=session_sort_key), key=lambda sid: len(plan[sid]))
        plan[best].append(cid)
    return plan


# ---------------------------------------------------------------------------- mot de passe (défausse, retrait d'étiquette)


class Secret:
    """Mot de passe exigé pour confirmer une défausse ou un retrait d'étiquette (n'importe quel appareil du réseau local
    peut ouvrir la page). Seule son empreinte est gardée (PBKDF2-SHA256, data/motdepasse.hash, lisible par
    l'utilisateur seulement). Au premier démarrage, un mot de passe provisoire est créé dans data/mot-de-passe-initial.txt ;
    « python3 server.py --mot-de-passe » le remplace (et efface ce fichier). 5 erreurs → plus aucun essai pendant 15 min."""

    ITER = 300_000

    def __init__(self, path):
        self.path = path
        self.initial = os.path.join(os.path.dirname(path), "mot-de-passe-initial.txt")
        self.fails = []
        self.lock = threading.Lock()

    @staticmethod
    def _write(path, text):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = tmp_name(path)
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(text + "\n")
        os.replace(tmp, path)

    def set(self, password):
        import hashlib
        import secrets
        salt = secrets.token_hex(16)
        h = hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(salt), self.ITER).hex()
        self._write(self.path, f"pbkdf2_sha256${self.ITER}${salt}${h}")

    def ensure(self):
        """Crée un mot de passe provisoire s'il n'y en a aucun. Renvoie True si un mot de passe existe."""
        if os.path.isfile(self.path):
            return True
        import secrets
        pw = secrets.token_urlsafe(12)
        self.set(pw)
        self._write(self.initial, pw)
        return True

    def verify(self, given):
        import hashlib
        import hmac
        try:
            with open(self.path, encoding="utf-8") as f:
                algo, it, salt, h = f.read().strip().split("$")
            if algo != "pbkdf2_sha256":
                return False
            got = hashlib.pbkdf2_hmac("sha256", given.encode(), bytes.fromhex(salt), int(it)).hex()
            return hmac.compare_digest(got, h)
        except (OSError, ValueError):
            return False

    def check(self, given, now=None):
        """Renvoie None si bon, sinon le message d'erreur."""
        now = now or time.time()
        with self.lock:
            self.fails = [t for t in self.fails if now - t < PIN_LOCK_SEC]
            if len(self.fails) >= PIN_MAX_FAILS:
                return f"trop d'erreurs de mot de passe : réessayez dans {int((PIN_LOCK_SEC - (now - self.fails[0])) // 60) + 1} min"
            if not isinstance(given, str) or not given:
                return "mot de passe demandé"   # champ vide : pas compté comme une erreur
            if self.verify(given):
                self.fails = []
                return None
            self.fails.append(now)
            return f"mot de passe incorrect ({PIN_MAX_FAILS - len(self.fails)} essai(s) restant(s))"


# ---------------------------------------------------------------------------- demandes envoyées aux extensions
ACTIVE = ("queued", "sent", "started")
FINAL_KEEP_COOLDOWN = ("done", "error", "busy")  # une demande annulée ou expirée peut être refaite tout de suite
QUEUED_MAX_SEC = 900       # une demande non prise en 15 min expire si l'extension ne se manifeste plus
QUEUED_WAIT_MAX_SEC = 3 * 3600   # plafond même en attendant son tour (lots, limites) : rien ne part des heures après
SENT_RETRY_SEC = 90        # 1.27.0 : envoyée sans accusé de départ → renvoyée (la réponse au contact a pu se perdre)
SENT_TRIES = 3             # … au plus 3 envois, puis échec
BUSY_RETRY_SEC = 60        # 1.27.0 : refusée « occupé » → remise en file, renvoyée au plus tôt 1 min après
HOLD_SEC = 900             # limite du site signalée par un compte : plus de prix envoyés à CE compte pendant 15 min (1.27.0)
# Pool partagé des lectures publiques (, 1.35.0) : une demande de prix de plus de POOL_X cartes est
# découpée en lots de POOL_LOT, répartis entre le compte d'origine et POOL_HELPERS comptes qui aident au plus (montée
# progressive : 4 au départ). Jamais le compte qui surveille le marché. Lot sans nouvelle depuis POOL_LOT_SEC : remis en jeu.
POOL_X = int(os.environ.get("WMR_POOL_X", "100"))
POOL_LOT = 50
POOL_HELPERS = int(os.environ.get("WMR_POOL_HELPERS", "4"))
POOL_LOT_SEC = 360
POOL_Y = int(os.environ.get("WMR_POOL_Y", "250"))   # 1.59.0 (seuil Y) : 1 compte « à la demande » allumé par tranche de Y cartes en attente
POOL_MIN_EXT = (0, 56, 0)
POOL_MAX_ERRORS = 60   # 1.50.1 : 30 → 60 (un incident d'extension ne doit pas faire abandonner une grande demande)
# 1.64.0 : demandes dont le RÉSULTAT n'arrive que par l'accusé de l'extension (identifiant de l'échange créé,
# cartes retrouvées…). Fin vue sur le disque avant l'accusé : on attend l'accusé ACK_GRACE_SEC, puis fin « résultat
# inconnu » (avant : « terminée (lue sur le disque) » → un envoi d'échange bien fait passait pour « rien à envoyer »,
# et ses cartes pouvaient être reproposées dans un nouvel échange).
RESULT_KINDS = ("tradeSend", "tradeAccept", "tradeReceive", "fixedSale")
ACK_GRACE_SEC = 300
UNKNOWN_RESULT = "résultat inconnu (accusé de l'extension perdu)"


def ver_tuple(v):
    try:
        return tuple(int(x) for x in str(v).split(".")[:3])
    except ValueError:
        return (0, 0, 0)


class Jobs:
    """File des demandes (collection, prix, défausse, étiquettes, règles). L'extension de chaque session vient les chercher
    (pont local). 1.27.0 : une demande n'est « partie » qu'à l'accusé de départ de l'extension (ou quand
    elle annonce la tâche dans son contact) ; sinon elle est renvoyée (3 fois). « Occupé » = remise en file. La file
    survit au redémarrage du hub. Une limite du site ne retient que le compte qui l'a signalée."""

    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()
        self.jobs = []
        self.polls = {}  # sid -> {"at": t, "version": v} (en mémoire)
        self.hold = {}   # sid -> fin de la pause « limite du site » de CE compte (1.27.0 : plus de pause globale)
        self.watcher = lambda: None          # compte qui surveille le marché (jamais d'aide au pool) — branché par le serveur
        self.rarity_of = lambda sid, ids: {}  # rareté voulue par carte pour le compte d'origine — branché par le serveur
        self.helpers_max = lambda: POOL_HELPERS   # comptes qui aident au plus (réglable dans l'Administration, 1.38.0)
        self.pool_excluded = lambda: set()        # 1.49.1 : comptes qui n'aident jamais (comptes récents, limite du site plus basse)
        self.paused_for = lambda sid: False       # 1.64.0 : session en cours d'extinction → plus rien de neuf (branché par le serveur)
        self.boot = 0.0  # heure du démarrage du serveur (expire_on_start) : délai de grâce pour la file gardée
        try:
            with open(path, encoding="utf-8") as f:
                d = json.load(f)
            self.jobs = d.get("jobs", [])
            for j in self.jobs:   # 1.64.0 : cartes des échanges finis (fichiers d'avant 1.64.0) oubliées
                if j.get("status") not in ACTIVE:
                    j.pop("trade", None)
            self.hold = {k: float(v) for k, v in (d.get("hold") or {}).items() if isinstance(v, (int, float))}
        except (FileNotFoundError, ValueError, AttributeError):
            pass

    def expire_on_start(self):
        """Démarrage du serveur (main). 1.27.0 : la file SURVIT au redémarrage (échec du 20/12 12:00) : les demandes en
        file restent en file ; une demande envoyée sans accusé est remise en file (renvoyée au prochain contact). Pas à
        l'import du module (un script de diagnostic qui importe server.py ne doit jamais toucher la file réelle)."""
        self.boot = time.time()
        changed = False
        for j in self.jobs:
            if j["status"] == "sent":
                j["status"], j["message"] = "queued", "hub redémarré avant l'accusé de départ : renvoyée"
                changed = True
        if changed:
            self.save()

    def save(self):
        now = time.time()
        # 1.64.0 : demandes EN COURS toujours gardées, même plus anciennes que les 200 dernières (avant :
        # perdues au redémarrage du hub — un échange automatique en attente passait alors en alerte « demande perdue »).
        old = [j for j in self.jobs[:-200] if j["status"] in ACTIVE]
        write_json(self.path, {"jobs": old + self.jobs[-200:], "hold": {k: v for k, v in self.hold.items() if v > now}})

    def _set(self, j, status, message=None, now=None):
        j["status"] = status
        j["updatedAt"] = now or time.time()
        if message is not None:
            j["message"] = message
        if status not in ACTIVE:
            j.pop("cardIds", None)  # listes devenues inutiles (fichier léger)
            j.pop("items", None)
            j.pop("trade", None)    # 1.64.0 : cartes d'un échange (≈ 10 Ko, copie de data/trades.json) : 2/3 du fichier
            j.pop("cancelRequested", None)
            left = j.pop("pending", None)
            if left:   # lot en erreur / annulé (ou fin sans suite) : les lots suivants ne partent pas, et on le dit
                j["message"] = (j.get("message") or "") + f" — {sum(len(x) for x in left)} carte(s) des lots suivants non envoyée(s)"

    @staticmethod
    def _disk_job(summary_of, sid):
        s = summary_of(sid) if summary_of else None
        return (s or {}).get("job") or {}

    def busy_sessions(self, summary_of, kind=None):
        """Comptes au travail : demandes envoyées/en cours ET tâches longues vues sur le disque (lancées depuis la popup
        ou le tableau de bord de l'extension, chargement de nuit…)."""
        out = {j["session"] for j in self.jobs if j["status"] in ("sent", "started") and (kind is None or j["kind"] == kind) and not j.get("pool")}
        for j in self.jobs:   # 1.35.0 : comptes qui travaillent un lot du pool
            if j.get("pool") and j["status"] in ACTIVE and kind in (None, "prices"):
                out.update(x["sid"] for x in list(j["pool"]["out"].values()))
        for sid, _ in list_sessions():
            dj = self._disk_job(summary_of, sid)
            if dj.get("running") and (kind is None or dj.get("kind") == kind):
                out.add(sid)
        return out

    def tick(self, now=None, summary_of=None):
        now = now or time.time()
        changed = False
        spawned = []   # lots suivants (ajoutés après le parcours)
        for j in self.jobs:
            st = j["status"]
            if st not in ACTIVE:
                continue
            if j.get("pool"):   # 1.35.0 : lots sans nouvelle remis en jeu ; pas de suivi par le disque
                changed = self._pool_tick(j, now) or changed
                continue
            dj = self._disk_job(summary_of, j["session"])
            started = parse_at(dj.get("startedAt"))
            fin = parse_at(dj.get("finishedAt"))
            mine = dj.get("kind") == j["kind"] and started and started.timestamp() >= j.get("sentAt", j["createdAt"]) - 5
            # Délai de grâce au démarrage du hub : les extensions reviennent dans la minute (file gardée, 1.27.0).
            seen = max((self.polls.get(j["session"]) or {}).get("at") or 0, self.boot)
            age = now - j["createdAt"]
            if st == "queued" and age > QUEUED_MAX_SEC and (now - seen > QUEUED_MAX_SEC or age > QUEUED_WAIT_MAX_SEC):
                # Une demande qui attend seulement son tour (limites de charge, lots) n'expire pas tant que l'extension
                # se manifeste (relecture du 18/12 : les derniers comptes d'une grande défausse expiraient).
                self._set(j, "expired", "l'extension n'a pas pris la demande en 15 min (Chrome fermé, extension < 0.29 ?)", now)
                changed = True
            elif st == "sent":
                if mine:  # accusé « départ » perdu, mais la tâche tourne bien
                    j["startedAt"] = started.timestamp()
                    self._set(j, "started", "", now)
                    changed = True
                elif now - j.get("sentAt", j["updatedAt"]) > SENT_RETRY_SEC:
                    if j.get("sendTries", 1) < SENT_TRIES:   # réponse au contact perdue (hub lent, 20/12) : renvoyée
                        j["status"], j["updatedAt"] = "queued", now
                        j["message"] = f"pas d'accusé de départ : renvoi {j.get('sendTries', 1) + 1}/{SENT_TRIES}"
                    else:
                        self._set(j, "error", f"l'extension n'a pas confirmé le départ ({SENT_TRIES} envois)", now)
                    changed = True
            elif st == "started":
                if (mine and not dj.get("running") and fin and j["kind"] in RESULT_KINDS and now - fin.timestamp() < ACK_GRACE_SEC
                        and not (dj.get("interrupted") or dj.get("error") or dj.get("cancel"))):
                    # 1.64.0 : fin réussie vue sur le disque, résultat attendu par l'accusé de l'extension.
                    # 1.64.0 : heure de cette fin gardée : si l'extension lance ensuite une autre tâche
                    # (le disque ne montre plus celle-ci), l'attente se termine quand même au bout d'ACK_GRACE_SEC en
                    # « résultat inconnu » (avant : « aucune tâche visible » au bout de 30 min → erreur, et l'échange
                    # automatique pouvait reproposer les mêmes cartes).
                    if not j.get("diskFinAt"):
                        j["diskFinAt"] = fin.timestamp()
                        changed = True
                    continue
                if mine and not dj.get("running") and fin:
                    if dj.get("interrupted"):
                        self._set(j, "error", "interrompue (Chrome fermé ou extension redémarrée pendant la tâche)", now)
                    elif dj.get("error"):
                        self._set(j, "error", str(dj["error"])[:300], now)
                    elif dj.get("cancel"):
                        self._set(j, "cancelled", "arrêtée à la demande (lue sur le disque)", now)
                    else:
                        nxt = self._next_lot(j, "done", now)
                        self._set(j, "done", "terminée (lue sur le disque)" + (f" — {UNKNOWN_RESULT}" if j["kind"] in RESULT_KINDS else ""), now)
                        if nxt:
                            spawned.append(nxt)
                    changed = True
                elif not mine and j.get("diskFinAt"):   # 1.64.0 : voir plus haut
                    if now - j["diskFinAt"] >= ACK_GRACE_SEC:
                        self._set(j, "done", f"terminée (lue sur le disque) — {UNKNOWN_RESULT}", now)
                        changed = True
                elif not dj.get("running") and now - j.get("startedAt", now) > 1800 and not mine:
                    self._set(j, "error", "aucune tâche visible dans l'extension depuis 30 min", now)
                    changed = True
        self.jobs.extend(spawned)
        return changed

    def active_card_ids(self):
        with self.lock:
            out = set()
            for j in self.jobs:
                if j["status"] in ACTIVE:
                    out.update(j.get("cardIds", []))
                    if j.get("pool"):
                        for lot in j["pool"]["todo"]:
                            out.update(lot)
                        for x in j["pool"]["out"].values():
                            out.update(x["lot"])
                    if j["kind"] == "prices":
                        for lot in j.get("pending") or []:
                            out.update(lot)
            return out

    def create(self, kind, sessions, rarities, summary_of, now=None, plan=None, payload=None, then=None, chained=False):
        """plan (prix) : {compte: [cardId…]} calculé AVANT, hors verrou. payload (défausse, étiquettes) :
        {compte: {"items": [...], "action", "tag"}} déjà vérifié. Les comptes refusés ici ne partent pas."""
        now = now or time.time()
        res = []
        with self.lock:
            changed = self.tick(now, summary_of)
            for sid in sessions:
                s = summary_of(sid)
                if not s or s.get("error"):
                    res.append({"session": sid, "ok": False, "reason": "compte inconnu ou illisible"})
                    continue
                act = [j for j in self.jobs if j["session"] == sid and j["status"] in ACTIVE]
                if act:
                    res.append({"session": sid, "ok": False, "reason": f"une demande est déjà en cours ({JOB_KINDS[act[0]['kind']].lower()})"})
                    continue
                if (s.get("job") or {}).get("running") and kind not in NO_SITE_KINDS + QUICK_KINDS:
                    res.append({"session": sid, "ok": False, "reason": "une tâche tourne déjà dans l'extension"})
                    continue
                last = [j for j in self.jobs if j["session"] == sid and j["kind"] == kind and j["status"] in FINAL_KEEP_COOLDOWN
                        and now - j["updatedAt"] < COOLDOWN_SEC] if kind in COOLDOWN_KINDS and COOLDOWN_SEC > 0 else []
                if last and not chained:   # prix enchaînés après la collection : demandés par le même clic
                    wait = int((COOLDOWN_SEC - (now - last[-1]["updatedAt"])) // 60) + 1
                    res.append({"session": sid, "ok": False, "reason": f"la précédente s'est finie il y a moins de {COOLDOWN_SEC // 60} min (réessayez dans {wait} min)"})
                    continue
                self.seq = getattr(self, "seq", 0) + 1  # identifiant unique même pour 2 demandes dans la même milliseconde
                j = {"id": f"{int(now * 1000):x}{self.seq:x}{sid}", "session": sid, "kind": kind, "rarities": rarities if kind == "prices" else [],
                     "createdAt": now, "updatedAt": now, "status": "queued", "message": ""}
                if kind == "prices":
                    # 1.27.0 : plus de plafond. Au-delà de PRICE_LOT cartes, lots enchaînés automatiquement.
                    cards = list((plan or {}).get(sid, []))
                    if len(cards) > POOL_X:   # 1.35.0 : pool partagé (lots de 50 répartis entre plusieurs comptes)
                        j["cardIds"] = []
                        j["requests"] = len(cards)
                        j["pool"] = {"todo": [cards[i:i + POOL_LOT] for i in range(0, len(cards), POOL_LOT)], "out": {}, "done": 0,
                                     "total": len(cards), "n": 0, "errors": 0, "by": {}}
                        j["message"] = f"pool partagé : {len(cards)} cartes en lots de {POOL_LOT}"
                    else:
                        lots = [cards[i:i + PRICE_LOT] for i in range(0, len(cards), PRICE_LOT)] or [[]]
                        j["cardIds"] = lots[0]
                        j["requests"] = len(cards)
                        if len(lots) > 1:
                            j["pending"] = lots[1:]
                            j["lot"] = [1, len(lots)]
                elif kind in ("tradeSend", "tradeAccept", "tradeReceive"):   # 1.48.0 : échange automatique (paramètres préparés par Trades)
                    v = (self.polls.get(sid) or {}).get("version") or ""
                    if ver_tuple(v) < MIN_EXT[kind]:
                        res.append({"session": sid, "ok": False, "reason": f"extension {v or '?'} : 0.65.0 ou plus nécessaire"})
                        continue
                    j["trade"] = ((payload or {}).get(sid) or {}).get("trade") or {}
                    j["requests"] = None
                elif kind == "fixedSale":   # 1.62.0 : vente à prix fixe d'une L+ (élément vérifié par check_fixed)
                    v = (self.polls.get(sid) or {}).get("version") or ""
                    if ver_tuple(v) < MIN_EXT[kind]:
                        res.append({"session": sid, "ok": False, "reason": f"extension {v or '?'} : 0.75.0 ou plus nécessaire"})
                        continue
                    pl = (payload or {}).get(sid) or {}
                    j["item"], j["action"] = pl.get("item") or {}, pl.get("action")
                    j["requests"] = None
                elif kind in ("discard", "tags", "rules"):
                    v = (self.polls.get(sid) or {}).get("version") or ""
                    need = MIN_EXT[kind]
                    if v and ver_tuple(v) < need:
                        res.append({"session": sid, "ok": False, "reason": f"extension {v} : {'.'.join(map(str, need))} ou plus nécessaire (à mettre à jour)"})
                        continue
                    pl = (payload or {}).get(sid) or {}
                    if not pl.get("items"):
                        res.append({"session": sid, "ok": False, "reason": "aucune carte retenue pour ce compte"})
                        continue
                    # Pas de limite (17/12) : au-delà de MAX_ITEMS cartes, découpage en lots ; le lot suivant part
                    # dans la file quand le précédent est fini (« pending »), jamais deux lots d'un compte à la fois.
                    lots = [pl["items"][i:i + MAX_ITEMS] for i in range(0, len(pl["items"]), MAX_ITEMS)]
                    j["items"] = lots[0]
                    if len(lots) > 1:
                        j["pending"] = lots[1:]
                        j["lot"] = [1, len(lots)]
                    if kind == "tags":
                        j["action"], j["tag"] = pl["action"], pl["tag"]
                        if pl.get("keyword"):
                            j["keyword"] = str(pl["keyword"])[:40]
                    j["cards"] = len(j["items"])
                    j["copies"] = sum(x.get("wanted", 1) for x in j["items"])
                    j["requests"] = None
                else:
                    j["requests"] = None
                if kind == "collection" and then:   # « Collection puis prix » (18/12) : prix lancés à la fin
                    j["then"] = then
                self.jobs.append(j)
                changed = True
                res.append({"session": sid, "ok": True, "id": j["id"], "requests": j["requests"], "message": j["message"]})
            if changed:   # 1.64.0 : un refus (échange en attente, toutes les 30 s) ne réécrit plus le fichier
                self.save()
        return res

    def cancel(self, jid):
        with self.lock:
            for j in self.jobs:
                if j["id"] != jid:
                    continue
                if j.get("pool") and j["status"] in ACTIVE:   # 1.35.0 : lots en attente abandonnés, ceux en cours finissent
                    j["pool"]["todo"] = []
                    j["cancelRequested"] = True
                    if not j["pool"]["out"]:
                        self._set(j, "cancelled", f"arrêtée à la demande ({j['pool']['done']}/{j['pool']['total']} cartes)")
                elif j["status"] == "queued":
                    self._set(j, "cancelled", "annulée avant le départ")
                elif j["status"] in ("sent", "started"):
                    j["cancelRequested"] = True
                    j["message"] = "arrêt demandé : l'extension s'arrête à sa prochaine visite (≤ 1 min)"
                else:
                    return False
                self.save()
                return True
        return False

    def poll(self, sid, version, summary_of, now=None, running=None, rpm=None):
        """Appel de l'extension (chaque minute). Renvoie (demande à lancer ou None, [demandes à arrêter]).
        running : demande du hub que l'extension annonce en cours (1.27.0 : vaut accusé de départ s'il s'est perdu)."""
        now = now or time.time()
        with self.lock:
            self.polls[sid] = {"at": now, "version": str(version)[:20], "rpm": rpm if isinstance(rpm, int) and 0 <= rpm < 1000 else None}
            changed = False
            if running and "~" in running:   # 1.35.0 : lot du pool en cours chez ce compte (toujours vivant)
                for j in self.jobs:
                    x = (j.get("pool") or {}).get("out", {}).get(running)
                    if x and x["sid"] == sid:
                        x["at"] = now
            if running:
                for j in self.jobs:
                    if j["id"] == running and j["session"] == sid and j["status"] in ("queued", "sent"):
                        j["startedAt"] = j.get("startedAt") or now
                        self._set(j, "started", "", now)
                        changed = True
            changed = self.tick(now, summary_of) or changed
            cancel = [j["id"] for j in self.jobs if j["session"] == sid and j.get("cancelRequested") and j["status"] in ("sent", "started")]
            stopping = self.paused_for(sid)   # 1.64.0 : extinction décidée → rien de neuf (demande ni lot du pool)
            mine = None if stopping else next((j for j in self.jobs if j["session"] == sid and j["status"] == "queued" and not j.get("pool")
                                                and (j.get("notBefore") or 0) <= now), None)
            out = None
            if mine:
                share_only = (mine["kind"] == "prices" and not mine.get("cardIds")) or mine["kind"] in NO_SITE_KINDS + QUICK_KINDS
                busy_all = self.busy_sessions(summary_of)
                busy_kind = self.busy_sessions(summary_of, mine["kind"])
                why = None
                if not share_only:  # un partage seul ne sollicite pas le site : jamais retenu
                    if sid in busy_all:
                        why = "l'extension de ce compte travaille déjà"
                    elif mine["kind"] == "prices" and now < self.hold.get(sid, 0):
                        why = f"limite du site signalée par ce compte : pause jusqu'à {datetime.fromtimestamp(self.hold[sid]).strftime('%H:%M')}"
                    elif len(busy_kind) >= LIMITS[mine["kind"]] or len(busy_all) >= MAX_PARALLEL:
                        why = f"en file : {len(busy_all)} compte(s) au travail (max. {LIMITS[mine['kind']]} pour cette tâche, {MAX_PARALLEL} en tout)"
                if why:
                    changed = changed or mine.get("message") != why
                    mine["message"] = why
                else:
                    mine["sentAt"] = now
                    mine["sendTries"] = mine.get("sendTries", 0) + 1 if mine.get("sentAt0") else 1
                    mine.setdefault("sentAt0", now)
                    self._set(mine, "sent", "", now)
                    out = {"id": mine["id"], "kind": mine["kind"], "rarities": mine["rarities"], "cardIds": list(mine.get("cardIds", []))}
                    if mine["kind"] in ("tradeSend", "tradeAccept", "tradeReceive"):
                        out["trade"] = dict(mine.get("trade") or {})
                    if mine["kind"] == "fixedSale":
                        out["item"], out["action"] = dict(mine.get("item") or {}), mine.get("action")
                    if mine["kind"] in ("discard", "tags", "rules"):
                        out["items"] = list(mine.get("items", []))
                        if mine["kind"] == "tags":
                            out["action"], out["tag"] = mine["action"], mine["tag"]
                            if mine.get("keyword"):
                                out["keyword"] = mine["keyword"]   # 1.25.0 : « souhait » (liste de souhaits de référence)
                    changed = True
            if out is None and not stopping:
                lot = self._pool_lot(sid, version, now, summary_of)
                if lot:
                    out, changed = lot, True
            if changed:  # pas d'écriture disque à chaque passage de toutes les extensions
                self.save()
            return out, cancel

    def pool_need(self):
        """1.59.0 : cartes en attente dans le pool partagé et comptes qui aident (hors comptes d'origine)."""
        pending, helpers, origins = 0, set(), set()
        with self.lock:   # 1.64.0 : appelé par le fil des sessions pendant que le pont modifie les lots en cours
            for j in self.jobs:
                p = j.get("pool")
                if p and j["status"] in ACTIVE and not j.get("cancelRequested"):
                    pending += sum(len(x) for x in p["todo"])
                    origins.add(j["session"])
                    helpers |= {x["sid"] for x in p["out"].values()}
        return pending, helpers - origins

    def _pool_lot(self, sid, version, now, summary_of):
        """Lot de prix du pool partagé pour ce compte, s'il peut aider (1.35.0). Renvoie la commande « help » ou None."""
        if ver_tuple(version) < POOL_MIN_EXT or now < self.hold.get(sid, 0) or sid in self.busy_sessions(summary_of):
            return None
        if (self._disk_job(summary_of, sid) or {}).get("running"):
            return None
        auto = ((summary_of(sid) or {}).get("auto") or {}) if summary_of else {}
        ns, ne = parse_at(auto.get("nightStart")), parse_at(auto.get("nightEnd"))
        if ns and ne and ns.timestamp() <= now < ne.timestamp():
            return None   # 1.43.0 (relecture) : pas de lot du pool pendant la pause de nuit de ce compte
        for j in self.jobs:
            p = j.get("pool")
            if not p or j["status"] not in ACTIVE or not p["todo"] or j.get("cancelRequested"):
                continue
            origin = j["session"]
            if sid == self.watcher() or (sid != origin and sid in self.pool_excluded()):
                continue   # le compte qui surveille le marché ne porte jamais de grosse lecture (même les siennes) ; comptes récents exclus
            helpers = {x["sid"] for x in p["out"].values()} - {origin}
            if sid != origin and sid not in helpers and len(helpers) >= self.helpers_max():
                continue
            lot = p["todo"].pop(0)
            p["n"] += 1
            lid = f"{j['id']}~{p['n']}"
            p["out"][lid] = {"sid": sid, "at": now, "lot": lot}
            if j["status"] != "started":
                j["startedAt"] = j.get("startedAt") or now
                j["status"] = "started"
            j["updatedAt"] = now
            j["message"] = self._pool_msg(j)
            rar = self.rarity_of(origin, lot) or {}
            return {"id": lid, "kind": "help", "origin": label(origin), "items": [[c, rar.get(c)] for c in lot], "rarities": [], "cardIds": []}
        return None

    @staticmethod
    def _pool_msg(j):
        p = j["pool"]
        workers = sorted({x["sid"] for x in p["out"].values()}, key=session_sort_key)
        return (f"pool partagé : {p['done']}/{p['total']} cartes relevées" + (f", au travail : {', '.join(label(w) for w in workers)}" if workers else "")
                + (f", {p['errors']} échec(s) de lot" if p["errors"] else ""))

    def _pool_tick(self, j, now):
        p, changed = j["pool"], False
        for lid, x in list(p["out"].items()):
            if now - x["at"] > POOL_LOT_SEC:   # compte éteint ou réponse perdue : lot remis en jeu (sauf après « Arrêter »)
                if not j.get("cancelRequested"):
                    p["todo"].insert(0, x["lot"])
                del p["out"][lid]
                changed = True
        # 1.44.0 (relecture neuve I5) : demande arrêtée sans lot en cours → close ; demande que personne n'a pu prendre
        # depuis 3 h → échec (le compte d'origine peut refaire une demande).
        if j["status"] in ACTIVE and not p["out"]:
            if j.get("cancelRequested"):
                self._set(j, "cancelled", f"arrêtée à la demande ({p['done']}/{p['total']} cartes)", now)
                return True
            if now - j["updatedAt"] > QUEUED_WAIT_MAX_SEC:
                self._set(j, "error", f"aucun compte n'a pu aider depuis 3 h ({p['done']}/{p['total']} cartes)", now)
                return True
        if changed:
            j["message"] = self._pool_msg(j)
        return changed

    def _pool_ack(self, sid, lid, status, message, now):
        jid = lid.split("~", 1)[0]
        j = next((x for x in self.jobs if x["id"] == jid and x.get("pool")), None)
        if not j:
            return False
        p = j["pool"]
        x = p["out"].get(lid)
        if not x or x["sid"] != sid:
            return False
        if status == "started":
            x["at"] = now
            return True
        del p["out"][lid]
        if status == "done":
            p["done"] += len(x["lot"])
            p["by"][sid] = p["by"].get(sid, 0) + len(x["lot"])
        else:   # occupé, erreur, arrêt : le lot repart — 1.44.0 (relecture neuve I6) : au plus 2 échecs par lot, puis abandonné
            if status == "error":
                p["errors"] += 1
                if "limite" in str(message).lower():
                    self.hold[sid] = now + HOLD_SEC
            tries = p.setdefault("lotErrors", {})
            lk = x["lot"][0] if x["lot"] else ""
            if status == "error" and "limite" not in str(message).lower():
                tries[lk] = tries.get(lk, 0) + 1
            if j.get("cancelRequested"):
                pass
            elif tries.get(lk, 0) >= 2:
                p["failed"] = p.get("failed", 0) + len(x["lot"])
            else:
                p["todo"].insert(0, x["lot"])
        j["updatedAt"] = now
        j["message"] = self._pool_msg(j)
        if p["errors"] >= POOL_MAX_ERRORS and j["status"] in ACTIVE:
            p["todo"] = []
            if not p["out"]:
                self._set(j, "error", f"trop d'échecs de lot ({p['errors']}) : {p['done']}/{p['total']} cartes relevées", now)
        elif j["status"] in ACTIVE and not p["out"] and (not p["todo"] or j.get("cancelRequested")):
            by = ", ".join(f"{label(k)} {v}" for k, v in sorted(p["by"].items(), key=lambda kv: session_sort_key(kv[0])))
            fail = f", {p['failed']} en échec" if p.get("failed") else ""
            self._set(j, "cancelled" if j.get("cancelRequested") else "done", f"{p['done']}/{p['total']} cartes relevées ({by}){fail}", now)
        return True

    def rarities_of(self, sid, jid):
        with self.lock:
            j = next((x for x in self.jobs if x["id"] == jid and x["session"] == sid and x["kind"] == "prices"), None)
            return list(j.get("rarities") or []) if j else None

    def ack(self, sid, jid, status, message="", now=None):
        now = now or time.time()
        with self.lock:
            if "~" in str(jid):   # 1.35.0 : lot du pool partagé
                ok = self._pool_ack(sid, str(jid), status, message, now)
                if ok:
                    self.save()
                return ok
            for j in self.jobs:
                if j["id"] == jid and j["session"] == sid and j["status"] in ACTIVE:
                    if status == "started":
                        j["startedAt"] = now
                        self._set(j, "started", "", now)
                    elif status == "busy" and not j.get("cancelRequested") and now - j["createdAt"] < QUEUED_WAIT_MAX_SEC:
                        # 1.27.0 (échec du 8, 20/12) : « occupé » = remise en file, renvoyée quand le compte se libère.
                        j["status"], j["updatedAt"], j["notBefore"] = "queued", now, now + BUSY_RETRY_SEC
                        j["busyTries"] = j.get("busyTries", 0) + 1
                        j.pop("sentAt0", None)
                        j.pop("sendTries", None)
                        j["message"] = f"compte occupé ({str(message)[:120]}) : renvoyée dès qu'il est libre"
                    elif status in ("done", "busy", "error", "cancelled"):
                        nxt = self._next_lot(j, status, now)
                        self._set(j, status, str(message)[:300], now)
                        if nxt:
                            self.jobs.append(nxt)
                        if status == "error" and "limite" in str(message).lower():
                            self.hold[sid] = now + HOLD_SEC  # 1.27.0 : seulement CE compte (limite par compte, pas par IP)
                    else:
                        return False
                    self.save()
                    return True
        return False

    THEN_MAX_SEC = 1800   # « Collection puis prix » : prix réessayés 30 min au plus après la fin de la collection

    def due_then(self, sid, scanned_at, now=None):
        """« Collection puis prix » : demandes de collection terminées AVANT la dernière relecture du disque par le hub
        (scanned_at : la nouvelle collection est connue) dont les prix ne sont pas encore lancés. Rien n'est marqué ici :
        mark_then après un lancement réussi (sinon réessai au contact suivant, 30 min au plus). Renvoie [(id, then)]."""
        now = now or time.time()
        out, changed = [], False
        with self.lock:
            for j in self.jobs:
                if j["session"] != sid or not j.get("then") or j.get("thenAt") or j["status"] not in FINAL_KEEP_COOLDOWN:
                    continue
                if j["status"] != "done":
                    j["thenAt"] = now
                    j["message"] = (j.get("message") or "") + " — prix non lancés (collection pas terminée)"
                    changed = True
                elif now - j["updatedAt"] > self.THEN_MAX_SEC:
                    j["thenAt"] = now
                    j["message"] = (j.get("message") or "") + " — prix non lancés (refusés pendant 30 min : " + str(j.get("thenWhy") or "?") + ")"
                    changed = True
                elif scanned_at > j["updatedAt"] + 1:
                    out.append((j["id"], j["then"]))
            if changed:
                self.save()
        return out

    def mark_then(self, jid, ok, why="", now=None):
        with self.lock:
            for j in self.jobs:
                if j["id"] == jid:
                    if ok:
                        j["thenAt"] = now or time.time()
                    else:
                        j["thenWhy"] = str(why)[:120]
                    self.save()
                    return

    def _next_lot(self, j, status, now):
        """Enchaînement des lots d'une grande demande : lot suivant après « terminé » ; même lot remis en file si
        l'extension était occupée (1.27.0 : remis en file dans ack, pour toutes les demandes). Renvoie la nouvelle demande ou None."""
        if not j.get("lot") or j.get("cancelRequested"):   # « Annuler » pendant un lot : aucun lot suivant
            return None
        n, total = j["lot"]
        if status == "done" and j.get("pending"):   # 1.27.0 : « occupé » est remis en file dans ack (même demande)
            items, rest, lot, tries = j["pending"][0], j["pending"][1:], [n + 1, total], 0
        else:
            return None
        self.seq = getattr(self, "seq", 0) + 1
        nj = {k: j[k] for k in ("session", "kind", "action", "tag", "keyword") if k in j}
        nj.update({"id": f"{int(now * 1000):x}{self.seq:x}{j['session']}", "rarities": j.get("rarities") or [], "createdAt": now, "updatedAt": now,
                   "status": "queued", "message": "", "lot": lot, "tries": tries, "chainOf": j.get("chainOf") or j["id"]})
        if j["kind"] == "prices":   # lots de prix (1.27.0) : cartes à demander au site
            nj.update({"cardIds": items, "requests": len(items)})
        else:
            nj.update({"items": items, "cards": len(items), "copies": sum(x.get("wanted", 1) for x in items), "requests": None})
        if rest:
            nj["pending"] = rest
        if status == "done":
            j.pop("pending", None)
        return nj

    def view(self, summary_of):
        with self.lock:
            if self.tick(None, summary_of):
                self.save()
            iso = lambda t: datetime.fromtimestamp(t, timezone.utc).isoformat().replace("+00:00", "Z") if t else None
            jobs = [{**{k: v for k, v in j.items() if k not in ("cardIds", "items", "pending", "pool", "trade")}, "createdAt": iso(j["createdAt"]),   # 1.64.0 : « trade » (2/3 de la réponse) jamais lu par la page
                     "pendingCards": sum(len(x) for x in j.get("pending") or []) + (sum(len(x) for x in j["pool"]["todo"]) if j.get("pool") else 0),
                     "updatedAt": iso(j["updatedAt"]),
                     "startedAt": iso(j.get("startedAt")), "sentAt": iso(j.get("sentAt")),
                     "label": label(j["session"]), "kindLabel": JOB_KINDS.get(j["kind"], j["kind"]) + (f" (lot {j['lot'][0]}/{j['lot'][1]})" if j.get("lot") else ""),
                     # 1.51.0 : cartes visées par une demande d'étiquette récente (« retrait en cours » dans À surveiller)
                     **({"tagIds": [x.get("id") for x in j.get("items") or []][:500]} if j["kind"] == "tags" and (j["status"] in ("queued", "sent", "started")
                        or time.time() - j["updatedAt"] < 600) else {})}
                    for j in self.jobs[-120:]]
            polls = {sid: {"at": iso(p["at"]), "version": p.get("version"), "rpm": p.get("rpm")} for sid, p in self.polls.items()}
            now = time.time()
            holds = {k: iso(v) for k, v in self.hold.items() if v > now}
            return {"jobs": jobs[::-1], "bridge": polls, "maxParallel": MAX_PARALLEL, "limits": LIMITS, "priceLot": PRICE_LOT, "maxItems": MAX_ITEMS,
                    "cooldownMin": COOLDOWN_SEC // 60, "holds": holds, "holdUntil": max(holds.values()) if holds else None}


AUTO_UPDATE = os.environ.get("WMR_AUTO_UPDATE", "1") != "0"

# 1.60.0 (piste des écritures disque, 22/12) : 70 % des écritures des sessions = stockage de l'extension, dont ~15 % pour
# « titres gardés » (210 Ko) et ~3 % pour la mémoire des mots-clés (55 Ko), réécrits EN ENTIER par chaque extension à
# chaque petite modification côté hub. Envoyés désormais au plus toutes les 30 min par compte (tout de suite la 1re fois).
BULK_EVERY_SEC = 1800
_bulk_last = {}
def bulk_due(sid, what, first=False, now=None):
    now = now or time.time()
    if first or now - _bulk_last.get((sid, what), 0) >= BULK_EVERY_SEC:
        _bulk_last[(sid, what)] = now
        return True
    return False


class Reload:
    """« Recharger l'extension » (demande du 16/12) : chaque extension ≥ 0.32.0 voit la demande à son prochain contact
    (≤ 1 min) et se recharge d'elle-même, sans redémarrer Chrome, dès qu'elle n'a plus rien en cours. La demande d'un
    compte s'arrête quand il annonce la version du dossier, ou au bout de 60 min."""

    MAX_SEC = 3600   # une enchère auto bloque jusqu à ±20 min autour de sa fin (soit 40 min) : marge
    # 1.22.0 (19/12, saturation du site) : au plus 3 rechargements toutes les 20 s. Une extension qui redémarre relit le
    # site (enchères, vente en boucle) : toutes en même temps = rafale de requêtes depuis la même adresse IP.
    BURST, BURST_SEC = 3, 20

    def __init__(self):
        self.lock = threading.Lock()
        self.pending = {}   # sid -> heure de la demande
        self.given = []     # heures des derniers « recharge-toi » envoyés

    @staticmethod
    def disk_version():
        try:
            with open(os.path.join(os.path.dirname(os.path.dirname(EXT_LIB)), "manifest.json"), encoding="utf-8") as f:
                return json.load(f).get("version")
        except (OSError, ValueError):
            return None

    def request(self, sids, now=None):
        now = now or time.time()
        with self.lock:
            for sid in sids:
                self.pending[sid] = now
        return {"version": self.disk_version(), "sessions": sorted(sids, key=session_sort_key)}

    def wanted(self, sid, version, now=None):
        """Appelé à chaque contact de l'extension : True si elle doit se recharger maintenant. 1.27.0 :
        mise à jour AUTOMATIQUE : une extension dont la version diffère du dossier est rechargée sans demande, dès
        qu'elle est libre (l'extension vérifie elle-même : aucune enchère auto à ±20 min, aucune tâche en cours)."""
        now = now or time.time()
        with self.lock:
            at = self.pending.get(sid)
            disk = self.disk_version()
            if at is None:
                if not (AUTO_UPDATE and disk and version and str(version) != disk):
                    return False
                at = self.pending[sid] = now
            if now - at > self.MAX_SEC or not disk or str(version) == disk:
                self.pending.pop(sid, None)
                return False
            self.given = [t for t in self.given if now - t < self.BURST_SEC]
            if len(self.given) >= self.BURST:
                return False   # redemandé au contact suivant (≤ 1 min)
            self.given.append(now)
            return True

    def view(self):
        with self.lock:
            return {"version": self.disk_version(), "pending": sorted(self.pending, key=session_sort_key)}


class HubSettings:
    """Réglages propres au hub (data/hub-settings.json). kwGroups : regroupements de mots-clés choisis par
    l'utilisateur (ex. « Pirates » = *pirate*, *Corsaire*, *Flibustier*), pour l'affichage seulement."""

    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()
        self.data = {"kwGroups": [], "kwHidden": [], "reminders": [], "admin": {}}
        try:
            with open(path, encoding="utf-8") as f:
                d = json.load(f)
            self.data["kwGroups"] = self.clean_groups(d.get("kwGroups"))
            self.data["kwHidden"] = self.clean_hidden(d.get("kwHidden"))
            self.data["reminders"] = self.clean_reminders(d.get("reminders"))
            self.data["admin"] = d.get("admin") if isinstance(d.get("admin"), dict) else {}   # 1.38.0 : Administration
        except (FileNotFoundError, ValueError):
            pass

    @staticmethod
    def clean_groups(groups):
        out, seen_kw = [], set()
        for g in (groups if isinstance(groups, list) else [])[:100]:
            if not isinstance(g, dict):
                continue
            name = str(g.get("name") or "").strip()[:40]
            kws = []
            for k in (g.get("keywords") if isinstance(g.get("keywords"), list) else [])[:200]:
                k = str(k)[:100]
                if k and k not in seen_kw and not any(ord(ch) < 32 for ch in k):   # un mot-clé dans un seul groupe
                    seen_kw.add(k)
                    kws.append(k)
            if name and not any(ord(ch) < 32 for ch in name) and kws:
                out.append({"name": name, "keywords": kws})
        return out

    @staticmethod
    def clean_hidden(h):
        """Entrées masquées de la liste déroulante : "g:<groupe>" ou "k:<mot-clé>"."""
        out = []
        for x in (h if isinstance(h, list) else [])[:500]:
            x = str(x)[:110]
            if x[:2] in ("g:", "k:") and len(x) > 2 and x not in out and not any(ord(ch) < 32 for ch in x):
                out.append(x)
        return out

    @staticmethod
    def clean_reminders(lst):
        """Rappels affichés en bandeau à partir de « at » (ISO), jusqu'à « Fait » (demande du 18/12)."""
        out = []
        for r in (lst if isinstance(lst, list) else [])[:50]:
            if isinstance(r, dict) and parse_at(r.get("at")) and str(r.get("text") or "").strip():
                out.append({"id": str(r.get("id") or os.urandom(4).hex())[:20], "at": str(r["at"])[:40],
                            "text": str(r["text"]).strip()[:500], "done": bool(r.get("done"))})
        return out

    def reminder(self, add=None, done=None):
        with self.lock:
            if add:   # rappels faits depuis plus de 7 jours oubliés ; les 50 plus récents gardés (relecture du 19/12)
                week = datetime.now(timezone.utc) - timedelta(days=7)
                keep = [r for r in self.data["reminders"] if not (r["done"] and (parse_at(r["at"]) or week) < week)]
                self.data["reminders"] = self.clean_reminders((keep + [add])[-50:])
            if done:
                for r in self.data["reminders"]:
                    if r["id"] == done:
                        r["done"] = True
            write_json(self.path, self.data)

    def get(self):
        with self.lock:
            return json.loads(json.dumps(self.data))

    def admin(self):
        with self.lock:
            return dict(self.data.get("admin") or {})

    def set_admin(self, **kw):
        """Réglages de la partie Administration (1.38.0) : onDemand (comptes à la demande), poolHelpers."""
        with self.lock:
            a = dict(self.data.get("admin") or {})
            a.update(kw)
            self.data["admin"] = a
            write_json(self.path, self.data)
            return dict(a)

    def set_groups(self, groups, hidden=None):
        with self.lock:
            self.data["kwGroups"] = self.clean_groups(groups)
            if hidden is not None:
                self.data["kwHidden"] = self.clean_hidden(hidden)
            write_json(self.path, self.data)
            return self.data["kwGroups"]


ALERT_MODES = ("plus", "leg", "both")   # L+ seulement, L non brillante seulement, les deux
ALERT_HITS_KEEP = 2000   # ~7 jours d'historique (1.16.0)


class Alerts:
    """Alertes « carte légendaire mise en vente » (demande du 18/12). Un seul compte lit le marché (≈ 1 requête / 45 s :
    les 50 dernières L) et compare aux cartes suivies ; les ventes trouvées sont gardées ici (data/alerts-hits.json)."""

    def __init__(self, cfg_path, hits_path):
        self.cfg_path, self.hits_path = cfg_path, hits_path
        self.lock = threading.Lock()
        self.cfg = {"account": "", "enabled": False, "rules": [], "excludes": [], "rev": "0"}
        self.hits = []
        self.status = {}
        self.balances = {}   # compte → {w, at} : dernier solde envoyé par l'extension (choix du compte qui achète)
        self.snipes_path = os.path.join(os.path.dirname(hits_path), "alerts-snipes.json")
        self.snipes = []
        try:
            with open(self.snipes_path, encoding="utf-8") as f:
                self.snipes = [x for x in json.load(f) if isinstance(x, dict)][-200:]
        except (FileNotFoundError, ValueError):
            pass
        try:
            with open(cfg_path, encoding="utf-8") as f:
                d = json.load(f)
            self.cfg = {"account": str(d.get("account") or "")[:20], "enabled": bool(d.get("enabled")),
                        "rules": self.clean_rules(d.get("rules")), "excludes": self.clean_excludes(d.get("excludes")),
                        "rev": str(d.get("rev") or "0")[:40]}
        except (FileNotFoundError, ValueError):
            pass
        try:
            with open(hits_path, encoding="utf-8") as f:
                self.hits = [h for h in json.load(f) if isinstance(h, dict)][-ALERT_HITS_KEEP:]
        except (FileNotFoundError, ValueError):
            pass

    @staticmethod
    def clean_rules(rules):
        out, seen = [], set()
        for r in (rules if isinstance(rules, list) else [])[:300]:
            if not isinstance(r, dict):
                continue
            q = " ".join(str(r.get("q") or "").split())[:100]
            mode = r.get("mode") if r.get("mode") in ALERT_MODES else "both"
            exact = bool(r.get("exact")) and bool(q)   # 1.16.0 : titre exact (sinon : le titre contient q)
            if any(ord(ch) < 32 for ch in q) or (q.lower(), mode, exact) in seen:
                continue
            seen.add((q.lower(), mode, exact))
            rule = {"q": q, "mode": mode, "exact": exact}   # q vide = toutes les légendaires (de ce type)
            if r.get("buy") is True and q and exact:   # 1.41.0 : achat auto, max en W par carte. 1.43.0 (relecture) :
                # seulement sur un TITRE EXACT (« contient » achèterait toutes les cartes dont le titre contient le texte)
                try:
                    mx = int(r.get("max") or 0)
                except (TypeError, ValueError):
                    mx = 0
                if mx > 0:
                    rule.update({"buy": True, "max": min(mx, 10_000_000)})
            out.append(rule)
        return out

    @staticmethod
    def clean_excludes(lst):
        """Cartes exclues des alertes (1.17.0, demande du 19/12) : titres exacts, même si une règle les vise."""
        out, seen = [], set()
        for t in (lst if isinstance(lst, list) else [])[:500]:
            t = " ".join(str(t or "").split())[:200]
            if t and not any(ord(ch) < 32 for ch in t) and t.lower() not in seen:
                seen.add(t.lower())
                out.append(t)
        return out

    def set_config(self, d, known):
        with self.lock:
            acc = str(d.get("account") or self.cfg["account"])
            if acc not in known:
                return None
            self.cfg = {"account": acc, "enabled": bool(d.get("enabled")), "rules": self.clean_rules(d.get("rules")),
                        "excludes": self.clean_excludes(d["excludes"]) if "excludes" in d else self.cfg.get("excludes", []),
                        "rev": os.urandom(6).hex()}
            write_json(self.cfg_path, self.cfg)
            return dict(self.cfg)

    def payload(self, sid, have_rev):
        """Réglage à envoyer à l'extension de « sid » (None si elle l'a déjà). Les autres comptes reçoivent « off »."""
        with self.lock:
            c = self.cfg
            target = {"rev": c["rev"], "enabled": c["enabled"] and bool(c["rules"]), "rules": c["rules"], "excludes": c.get("excludes", [])} \
                if sid == c["account"] else {"rev": "off", "enabled": False, "rules": [], "excludes": []}
        return None if have_rev == target["rev"] else target

    def report(self, sid, hits, status):
        """Ventes trouvées par le compte qui surveille (les autres sont ignorés)."""
        with self.lock:
            if sid != self.cfg["account"]:
                return 0
            if isinstance(status, dict):
                self.status = {"sid": sid, "at": int(time.time() * 1000), "checks": status.get("checks"), "fresh": status.get("fresh"), "error": str(status.get("error") or "")[:200] or None,
                               "lastCheck": status.get("lastCheck") if isinstance(status.get("lastCheck"), (int, float)) else None}
            by = {h["auctionId"]: h for h in self.hits}
            n, changed = 0, False
            for h in (hits if isinstance(hits, list) else [])[:200]:
                if not isinstance(h, dict) or not re.fullmatch(r"[0-9a-f-]{36}", str(h.get("auctionId") or "")):
                    continue
                def num(k):
                    v = h.get(k)
                    return v if isinstance(v, (int, float)) and not isinstance(v, bool) else None
                e = {"auctionId": h["auctionId"], "title": str(h.get("title") or "")[:200], "shiny": bool(h.get("shiny")),
                     "rarity": str(h.get("rarity") or "")[:3], "base": num("base"), "currentBid": num("currentBid"),
                     "endAt": str(h.get("endAt") or "")[:40], "createdAt": str(h.get("createdAt") or "")[:40],
                     "seller": str(h.get("seller") or "")[:60], "rule": str(h.get("rule") or "")[:100],
                     "foundAt": by[h["auctionId"]]["foundAt"] if h["auctionId"] in by else int(time.time() * 1000),
                     "seenAt": int(time.time() * 1000)}
                old = by.get(h["auctionId"])
                if old is None:
                    n += 1
                elif all(old.get(k) == e.get(k) for k in e if k not in ("foundAt", "seenAt")):
                    continue   # rien de changé : pas de réécriture du fichier
                changed = True
                by[h["auctionId"]] = e
            if changed:
                self.hits = sorted(by.values(), key=lambda x: x["foundAt"])[-ALERT_HITS_KEEP:]
                write_json(self.hits_path, self.hits)
            return n

    # ---- enchères auto demandées depuis le hub (1.19.0, demande du 19/12) : canal à part de la file des demandes
    # (une enchère d'1 h n'attend pas la fin d'une tâche de prix). Envoyées au compte choisi à chaque contact jusqu'à
    # sa réponse ; oubliées 30 min après si elles n'ont jamais été prises.
    def add_snipe(self, sid, auction_id, max_w, source="hub"):
        with self.lock:
            hit = next((h for h in self.hits if h["auctionId"] == auction_id), None)
            if not hit:
                return None, "vente inconnue des alertes"
            if any(x for x in self.snipes if x["sid"] == sid and x["auctionId"] == auction_id and x["status"] in ("queued", "sent", "done")):
                return None, "déjà demandée pour ce compte"
            x = {"id": os.urandom(5).hex(), "sid": sid, "auctionId": auction_id, "max": max_w, "title": hit["title"], "shiny": hit["shiny"], "source": source,
                 "endAt": hit.get("endAt"), "status": "queued", "message": "", "at": int(time.time() * 1000)}
            self.snipes = (self.snipes + [x])[-200:]
            write_json(self.snipes_path, self.snipes)
            return x, None

    def snipes_for(self, sid):
        """Demandes à envoyer à l'extension de « sid » (en file, ou envoyées sans réponse depuis plus de 2 min)."""
        now = int(time.time() * 1000)
        with self.lock:
            out, changed = [], False
            for x in self.snipes:
                if x["status"] in ("queued", "sent") and now - x["at"] > 30 * 60000:
                    x["status"], x["message"], changed = "error", "jamais prise par l'extension (Chrome fermé ?)", True
                    continue
                if x["sid"] == sid and (x["status"] == "queued" or (x["status"] == "sent" and now - x.get("sentAt", 0) > 50000)):   # 1.27.0 : renvoi au contact suivant
                    x["status"], x["sentAt"], changed = "sent", now, True
                    out.append({"id": x["id"], "auctionId": x["auctionId"], "max": x["max"], "source": x.get("source") or "hub"})
            if changed:
                write_json(self.snipes_path, self.snipes)
            return out

    def snipe_ack(self, sid, sn_id, ok, message):
        with self.lock:
            for x in self.snipes:
                if x["id"] == sn_id and x["sid"] == sid and x["status"] in ("queued", "sent"):
                    x["status"], x["message"] = ("done" if ok else "error"), str(message or "")[:200]
                    write_json(self.snipes_path, self.snipes)
                    return True
            return False

    def clear_hits(self):
        with self.lock:
            self.hits = []
            write_json(self.hits_path, self.hits)

    def view(self, since=None):
        """since (horodatage du hub) : seulement les ventes trouvées ou mises à jour depuis (relecture toutes les 15 s)."""
        # 1.64.0 : achat auto lu HORS du verrou des alertes. AutoBuy.tick prend son verrou puis celui des
        # alertes (add_snipe) ; lire l'achat auto sous le verrou des alertes = ordre inverse → blocage mutuel possible (page
        # des alertes ouverte pendant la programmation d'un achat) : fil des sessions et contact de toutes les extensions figés.
        autobuy = AUTOBUY.view() if "AUTOBUY" in globals() else []
        with self.lock:
            hits = list(reversed(self.hits)) if since is None else [h for h in reversed(self.hits) if (h.get("seenAt") or h["foundAt"]) > since]
            return {"config": dict(self.cfg), "hits": hits, "partial": since is not None, "total": len(self.hits),
                    "snipes": [dict(x) for x in self.snipes[-100:]], "balances": dict(self.balances),
                    "autobuy": autobuy,
                    "status": dict(self.status), "now": int(time.time() * 1000)}


_LIBC = None


def release_memory():
    """Rend au système la mémoire libérée par Python (sinon le processus garde son maximum)."""
    global _LIBC
    gc.collect()
    try:
        if _LIBC is None:
            _LIBC = ctypes.CDLL("libc.so.6")
        _LIBC.malloc_trim(0)
    except Exception:  # noqa: BLE001 — autre système : sans importance
        _LIBC = False


def norm_title(t):
    """Comme normText de l'extension : minuscules, sans accents ni ponctuation (« Saint-Empire » → « saint empire »)."""
    t = "".join(ch for ch in unicodedata.normalize("NFD", str(t or "")) if unicodedata.category(ch) != "Mn").lower()
    return re.sub(r"[^a-z0-9]+", " ", t).strip()


KEPT_IGNORE = ["Non vendu", "Achetée", "Légendaire", "Legendary"]


class Contacts:
    """Cartes gardées (1.23.0, demande du 19/12). Un titre déjà gardé — carte portant une étiquette de RÈGLE auto sur un de
    mes comptes, ou carte étiquetée d'un contact (hors étiquettes ignorées) — n'est plus étiqueté automatiquement quand
    il arrive sur un compte (sauf L / L+) : il reste vendable. Les contacts sont lus par l'extension d'un de mes comptes
    qui les a en contact. 1.24.0 : TOUT est gardé ici (cartes, repères, avancement) ; l'extension ne fait qu'exécuter.
    Une seule lecture complète (la 1re, ou « Relire en entier »), puis toutes les 12 h (1.51.0, demande du 21/12 ; 1 h avant) seulement les cartes arrivées
    depuis : arrêt, rareté par rareté, dès qu'une carte déjà connue apparaît (le site trie par rareté puis plus récente)."""

    RARITIES = ["L", "UR", "SR", "R", "PC", "C"]
    INC_SEC = 12 * 3600   # 1.51.0 : « 1 fois par heure c'est trop, toutes les 12 ou 24 h c'est largement suffisant »

    def __init__(self, cfg_path, data_path):
        self.cfg_path, self.data_path = cfg_path, data_path
        self.friends_path = os.path.join(os.path.dirname(data_path), "contacts-friends.json")
        self.lock = threading.Lock()
        self.cfg = {"enabled": True, "contacts": [], "ignore": list(KEPT_IGNORE), "refAccounts": [], "wish": {"enabled": False, "src": ""}, "rev": "0"}
        self.wish_path = os.path.join(os.path.dirname(data_path), "wish.json")
        self.wish = {}      # liste de souhaits de référence : {src, at, items:[{cardId, title, rarity}]}
        self.wish_asked = 0
        try:
            with open(self.wish_path, encoding="utf-8") as f:
                self.wish = json.load(f) or {}
        except (FileNotFoundError, ValueError):
            pass
        self.data = {}      # pseudo → {fullAt, incAt, via, items:[{id,t,r,s,o,tags}]}
        self.friends = {}   # compte → {at, names}
        for path, attr in ((cfg_path, "cfg"), (data_path, "data"), (self.friends_path, "friends")):
            try:
                with open(path, encoding="utf-8") as f:
                    v = json.load(f)
                if isinstance(v, dict):
                    setattr(self, attr, {**getattr(self, attr), **v} if attr == "cfg" else v)
            except (FileNotFoundError, ValueError):
                pass
        self._kept = (None, None)

    @staticmethod
    def clean_cfg(d, known, old):
        contacts, seen = [], set()
        for c in (d.get("contacts") if isinstance(d.get("contacts"), list) else old["contacts"])[:20]:
            u = str((c or {}).get("username") or "").strip()[:40]
            via = str((c or {}).get("via") or "")
            if re.fullmatch(r"[\w.\-]{1,40}", u) and u.lower() not in seen and via in known:
                seen.add(u.lower())
                contacts.append({"username": u, "via": via})
        ign = d.get("ignore") if isinstance(d.get("ignore"), list) else old["ignore"]
        ign = [str(x).strip()[:40] for x in ign[:50] if str(x).strip() and not any(ord(ch) < 32 for ch in str(x))]
        refs = d.get("refAccounts") if isinstance(d.get("refAccounts"), list) else old.get("refAccounts", [])
        w = d.get("wish") if isinstance(d.get("wish"), dict) else old.get("wish", {"enabled": False, "src": ""})
        wsrc = str(w.get("src") or "")
        return {"enabled": bool(d.get("enabled", old["enabled"])), "contacts": contacts, "ignore": ign,
                "refAccounts": [x for x in refs if x in known][:13],
                "wish": {"enabled": bool(w.get("enabled", False)), "src": wsrc if wsrc in known else ""}, "rev": os.urandom(6).hex()}

    def set_config(self, d, known):
        with self.lock:
            self.cfg = self.clean_cfg(d, known, self.cfg)
            names = {c["username"].lower() for c in self.cfg["contacts"]}
            self.data = {u: v for u, v in self.data.items() if u.lower() in names}   # contact retiré : ses cartes oubliées
            write_json(self.cfg_path, self.cfg)
            write_json(self.data_path, self.data)
            self._kept = (None, None)
            return dict(self.cfg)

    def request_full(self, username):
        with self.lock:
            v = self.data.get(username)
            if v is None:
                return False
            v["fullReq"] = int(time.time() * 1000)
            v.pop("scan", None)
            write_json(self.data_path, self.data)
            return True

    def jobs_for(self, sid, now=None):
        """Lectures à faire par l'extension de « sid » : [{u, full, rIdx, page, marks}] (avancement gardé ici)."""
        now_ms = int((now or time.time()) * 1000)
        jobs, changed = [], False
        for c in self.cfg["contacts"]:
            if c["via"] != sid:
                continue
            v = self.data.setdefault(c["username"], {"items": [], "marks": {}})
            sc = v.get("scan")
            if not sc:
                full = not v.get("fullAt") or bool(v.get("fullReq"))
                if not full and now_ms - (v.get("incAt") or 0) < self.INC_SEC * 1000:
                    continue
                sc = v["scan"] = {"full": full, "rIdx": 0, "page": 0, "buf": [], "newest": {}, "startedAt": now_ms}
                changed = True
            jobs.append({"u": c["username"], "full": sc["full"], "rIdx": sc["rIdx"], "page": sc["page"], "marks": {} if sc["full"] else v.get("marks", {})})
        if changed:
            write_json(self.data_path, self.data)
        return jobs

    def payload(self, sid, have_rev):
        """Lectures à faire par l'extension de « sid » (liste vide pour les autres comptes)."""
        with self.lock:
            jobs = self.jobs_for(sid)
            rev = hashlib.sha1(json.dumps(jobs, sort_keys=True).encode()).hexdigest()[:12]
        return None if have_rev == rev else {"rev": rev, "jobs": jobs}

    def set_friends(self, sid, names):
        if not isinstance(names, list):
            return
        with self.lock:
            self.friends[sid] = {"at": int(time.time() * 1000), "names": [str(n)[:40] for n in names[:1000] if isinstance(n, str)]}
            write_json(self.friends_path, self.friends)

    def report(self, sid, username, full, items, cursor=None, newest=None, done=True):
        """Pages lues par l'extension de « sid » : cartes étiquetées, avancement (cursor = {rIdx, page} suivant),
        plus récente vue par rareté (1re page), done = lecture terminée."""
        with self.lock:
            c = next((c for c in self.cfg["contacts"] if c["username"].lower() == str(username).lower()), None)
            if not c or c["via"] != sid:
                return False
            v = self.data.get(c["username"])
            sc = v and v.get("scan")
            if isinstance(cursor, dict) and not sc:
                return False   # avancement d'une lecture que le hub ne connaît plus (redémarrage, « Relire en entier ») : ignoré
            if sc is not None and isinstance(cursor, dict):
                for x in (items if isinstance(items, list) else [])[:5000]:
                    if isinstance(x, dict) and x.get("t") and isinstance(x.get("tags"), list):
                        sc["buf"].append({"id": str(x.get("id") or "")[:40], "t": str(x["t"])[:300], "r": str(x.get("r") or "")[:3], "s": bool(x.get("s")),
                                          "o": str(x.get("o") or "")[:40], "tags": [str(t)[:40] for t in x["tags"][:10]]})
                for r, o in (newest or {}).items():
                    if r in self.RARITIES and isinstance(o, str):
                        sc["newest"][r] = max(sc["newest"].get(r, ""), o[:40])
                sc["rIdx"], sc["page"] = int(cursor.get("rIdx", sc["rIdx"])), int(cursor.get("page", 0))
                if not done:
                    write_json(self.data_path, self.data)
                    return True
                items, full = sc.pop("buf"), sc["full"]
                v["marks"] = {**v.get("marks", {}), **sc["newest"]}
                v.pop("scan", None)
            clean = []
            for x in (items if isinstance(items, list) else [])[:200000]:
                if isinstance(x, dict) and x.get("t") and isinstance(x.get("tags"), list):
                    clean.append({"id": str(x.get("id") or "")[:40], "t": str(x["t"])[:300], "r": str(x.get("r") or "")[:3], "s": bool(x.get("s")),
                                  "o": str(x.get("o") or "")[:40], "tags": [str(t)[:40] for t in x["tags"][:10]]})
            now = int(time.time() * 1000)
            cur = self.data.get(c["username"]) or {"items": [], "marks": {}}
            if full:
                cur = {**cur, "items": clean, "fullAt": now, "incAt": now, "via": sid}
                cur.pop("fullReq", None)
            else:
                ids = {x["id"] for x in cur["items"]}
                cur = {**cur, "items": cur["items"] + [x for x in clean if x["id"] not in ids], "incAt": now, "via": sid}
            self.data[c["username"]] = cur
            write_json(self.data_path, self.data)
            self._kept = (None, None)
            return True

    # ---- liste de souhaits de référence (1.25.0, demande du 19/12) : une carte de la liste de souhaits du compte source possédée ou
    # obtenue par un de mes comptes reçoit l'étiquette de collection automatique de CE compte, mot-clé « souhait ».
    WISH_KW = "souhait"
    WISH_EVERY = 6 * 3600

    def wish_wanted(self, sid):
        """Le compte source doit relire sa liste de souhaits (toutes les 6 h ; une demande au plus toutes les 10 min)."""
        w = self.cfg.get("wish") or {}
        now = time.time()
        if not w.get("enabled") or sid != w.get("src") or now - self.wish_asked < 600:
            return False
        if self.wish.get("src") == sid and now * 1000 - (self.wish.get("at") or 0) < self.WISH_EVERY * 1000:
            return False
        self.wish_asked = now
        return True

    def report_wish(self, sid, items):
        with self.lock:
            if sid != (self.cfg.get("wish") or {}).get("src") or not isinstance(items, list):
                return False
            clean = [{"cardId": str(x.get("cardId"))[:40], "title": str(x.get("title") or "")[:300], "rarity": str(x.get("rarity") or "")[:3]}
                     for x in items[:20000] if isinstance(x, dict) and x.get("cardId")]
            self.wish = {"src": sid, "at": int(time.time() * 1000), "items": clean}
            write_json(self.wish_path, self.wish)
            return True

    def wish_held(self):
        """Cartes de la liste de souhaits déjà GARDÉES (étiquetées) sur un de mes comptes : « id|rareté » → compte.
        Une seule copie suffit pour le compte source (1.25.1 : sinon chaque compte qui la tire la gardait aussi)."""
        keys = {f"{x['cardId']}|{x['rarity']}" for x in self.wish.get("items", [])}
        held = {}
        for sid, e in list(STORE.cache.items()):
            for c in e[2]["items"]:
                k = f"{c.get('cardId')}|{c.get('rarity')}"
                if k in keys and c.get("tags") and k not in held:
                    held[k] = sid
        return held

    def wish_payload(self, have_rev):
        w = self.cfg.get("wish") or {}
        # 1.64.0 : calcul gardé jusqu'à la relecture suivante du disque (ou un changement de la liste) : avant,
        # toutes les cartes d'une vingtaine de comptes (≈ 100 000) parcourues à CHAQUE contact d'extension (≈ 23 par minute).
        sig = (STORE.result and STORE.result.get("generatedAt"), id(STORE.cache), self.wish.get("at"), self.wish.get("src"), w.get("src"), bool(w.get("enabled")))
        cached = getattr(self, "_wish_cache", None)
        if cached and cached[0] == sig:
            rev, res = cached[1]
        else:
            held = self.wish_held()
            keys = sorted({f"{x['cardId']}|{x['rarity']}" for x in self.wish.get("items", [])} - set(held)) if self.wish.get("src") == w.get("src") else []
            on = bool(w.get("enabled")) and bool(keys)
            rev = hashlib.sha1(("|".join(keys) + str(on)).encode()).hexdigest()[:16]
            res = {"rev": rev, "enabled": on, "keys": keys, "kw": self.WISH_KW}
            self._wish_cache = (sig, (rev, res))
        return None if have_rev == rev else dict(res)

    @staticmethod
    def rule_tag(sid):
        """Étiquette de collection automatique d'un compte : celle de ses règles de mots-clés (la plus fréquente)."""
        rl = [r for r in (((STORE.summary(sid) or {}).get("tags") or {}).get("ruleList") or []) if r.get("enabled") and not r.get("rarity") and r.get("tag")]
        if not rl:
            return None
        cnt = {}
        for r in rl:
            cnt[r["tag"]] = cnt.get(r["tag"], 0) + 1
        return max(cnt, key=cnt.get)

    def wish_plan(self, sids):
        """Cartes déjà possédées qui sont dans la liste de souhaits de référence et n'ont pas encore l'étiquette de
        collection de leur compte : {compte: {"tag", "ids", "titles"}}."""
        STORE.get()
        keys = {f"{x['cardId']}|{x['rarity']}" for x in self.wish.get("items", [])} - set(self.wish_held())   # déjà gardée : rien à faire
        out, taken = {}, set()
        src = (self.cfg.get("wish") or {}).get("src")
        # Le compte source d'abord (sa propre copie), puis les autres ; un seul exemplaire par carte.
        for sid in sorted(sids, key=lambda x: (x != src, session_sort_key(x))):
            tag = self.rule_tag(sid)
            e = STORE.cache.get(sid)
            if not tag or not e:
                continue
            rows = []
            for c in e[2]["items"]:
                k = f"{c.get('cardId')}|{c.get('rarity')}"
                if k in keys and k not in taken and tag.lower() not in {str(t).lower() for t in c.get("tags") or []}:
                    rows.append(c); taken.add(k)
            if rows:
                out[sid] = {"tag": tag, "ids": [c["id"] for c in rows], "titles": [f"{c.get('title')} ({c.get('rarity')})" for c in rows]}
        return out

    def own_kept(self):
        """Cartes de mes comptes qui portent encore une étiquette de règle auto : [(compte, titre, rareté, étiquettes)]."""
        out = []
        ign = {x.lower() for x in self.cfg["ignore"]}
        refs = set(self.cfg.get("refAccounts") or [])
        for sid, e in list(STORE.cache.items()):
            if len(e) < 5:
                continue
            if sid in refs:
                # Compte de référence (1.25.0) : comme un contact, toutes ses étiquettes comptent (Achetée
                # comprise), sauf ses étiquettes Légendaire et Non vendu (leur nom propre à ce compte).
                roles = ((STORE.summary(sid) or {}).get("tags") or {}).get("roles") or {}
                ign_ref = {"non vendu", "légendaire", "legendary"} | {n for n, r in roles.items() if r in ("legend", "unsold")}
                for c in e[2]["items"]:
                    tags = c.get("tags") or []
                    if c.get("title") and any(str(t).lower() not in ign_ref for t in tags):
                        out.append((sid, c["title"], c.get("rarity"), tags, bool(c.get("shiny"))))
                continue
            kw = e[4] or {}
            for c in e[2]["items"]:
                k = kw.get(f"{c.get('cardId')}|{c.get('rarity')}")
                if not k or not c.get("title"):
                    continue
                # Seulement les règles de mots-clés : pas la règle de rareté (Légendaire), ni une carte qui ne porte plus
                # que des étiquettes ignorées (Non vendu, Achetée, Légendaire…).
                if all(part.strip().startswith("rareté") for part in str(k).split("·")):
                    continue
                tags = c.get("tags") or []
                if not any(str(t).lower() not in ign for t in tags):
                    continue
                out.append((sid, c["title"], c.get("rarity"), tags, bool(c.get("shiny"))))
        return out

    def kept(self):
        """Titres gardés (normalisés) et leur révision ; recalculés seulement si les données ont changé."""
        STORE.get()
        sig = (STORE.result and STORE.result.get("generatedAt"), self.cfg["rev"], tuple((u, v.get("incAt")) for u, v in sorted(self.data.items())))
        if self._kept[0] == sig:
            return self._kept[1]
        ign = {x.lower() for x in self.cfg["ignore"]}
        titles = {norm_title(t) for _, t, _, _, _ in self.own_kept()}
        for v in list(self.data.values()):   # 1.64.0 : copie (un contact ajouté par le pont pendant le parcours)
            for x in v.get("items", []):
                if any(t.lower() not in ign for t in x["tags"]):
                    titles.add(norm_title(x["t"]))
        titles.discard("")
        lst = sorted(titles)
        res = {"rev": hashlib.sha1(("|".join(lst) + str(self.cfg["enabled"])).encode()).hexdigest()[:16], "enabled": self.cfg["enabled"], "titles": lst}
        self._kept = (sig, res)
        return res

    def view(self, sids):
        k = self.kept()
        ign = {x.lower() for x in self.cfg["ignore"]}
        rows = [{"src": sid, "own": True, "t": t, "r": r, "tags": tags, "s": sh} for sid, t, r, tags, sh in self.own_kept() if sid in sids]
        for u, v in list(self.data.items()):   # 1.64.0 : copie, comme kept()
            rows += [{"src": u, "own": False, "t": x["t"], "r": x["r"], "tags": x["tags"], "s": x["s"], "o": x["o"]}
                     for x in v.get("items", []) if any(t.lower() not in ign for t in x["tags"])]
        with self.lock:
            st = {u: {"fullAt": v.get("fullAt"), "incAt": v.get("incAt"), "via": v.get("via"), "count": len(v.get("items", [])),
                      "scan": {"full": v["scan"]["full"], "rarity": None if v["scan"]["full"] else self.RARITIES[min(v["scan"]["rIdx"], 5)], "page": v["scan"]["page"], "found": len(v["scan"].get("buf", []))} if v.get("scan") else None}
                  for u, v in self.data.items()}
            w = self.cfg.get("wish") or {}
            accs = [sid for sid, _ in list_sessions()]
            wish = {"src": self.wish.get("src"), "at": self.wish.get("at"), "count": len(self.wish.get("items", [])),
                    "tags": {sid: self.rule_tag(sid) for sid in accs}}
        plan = self.wish_plan(accs) if w.get("enabled") and self.wish.get("items") else {}
        wish["toTag"] = {sid: {"tag": v["tag"], "n": len(v["ids"]), "sample": v["titles"][:8]} for sid, v in plan.items()}
        return {"config": dict(self.cfg), "status": st, "friends": dict(self.friends), "rows": rows, "keptTitles": len(k["titles"]), "wish": wish}


STORE = Store()
HUB = HubSettings(os.path.join(DATA_DIR, "hub-settings.json"))
RELOAD = Reload()
KEYWORDS = Keywords(os.path.join(DATA_DIR, "keywords.json"))
JOBS = Jobs(os.path.join(DATA_DIR, "jobs.json"))
ALERTS = Alerts(os.path.join(DATA_DIR, "alerts.json"), os.path.join(DATA_DIR, "alerts-hits.json"))
CONTACTS = Contacts(os.path.join(DATA_DIR, "contacts.json"), os.path.join(DATA_DIR, "contacts-cards.json"))
PIN = Secret(PIN_FILE)

# ---------------------------------------------------------------------------- HTTP

CSP = ("default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; "
       "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
         ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml"}


def card_action(d):
    """Défausse / étiquettes depuis la page. d = {kind, items: {compte: [...]}, dryRun, password, action, tag}.
    dryRun : vérification seule (rien n'est mis en file), affichée avant « Confirmer ». Renvoie (réponse, code HTTP)."""
    kind = d["kind"]
    known = {sid for sid, _ in list_sessions()}
    raw = d.get("items") if isinstance(d.get("items"), dict) else {}
    sids = sorted((x for x in raw if x in known and isinstance(raw[x], list) and raw[x]), key=session_sort_key)
    if not sids:
        return {"error": "aucune carte choisie"}, 400
    action = tag = None
    if kind == "tags":
        action, tag = d.get("action"), str(d.get("tag") or "").strip()
        if action not in ("add", "remove") or not tag or len(tag) > TAG_MAX or any(ord(ch) < 32 for ch in tag):
            return {"error": f"étiquette invalide (1 à {TAG_MAX} caractères)"}, 400
    STORE.get()
    per, payload = {}, {}
    for sid in sids:
        if kind == "discard":
            items, rej = STORE.check_discard(sid, raw[sid])
            per[sid] = {"cards": len(items), "copies": sum(x["wanted"] for x in items), "rejected": rej,
                        "sample": [f"{x['title']} ({x['rarity']}) ×{x['wanted']}" for x in items[:12]]}
        else:
            ids = [x for x in raw[sid] if isinstance(x, str) and len(x) < 80]
            items, rej = STORE.check_tags(sid, action, tag, ids)
            per[sid] = {"cards": len(items), "rejected": rej, "sample": [f"{x['title']} ({x['rarity']})" for x in items[:12]],
                        "excluded": tag.lower() in {t.lower() for t in STORE.excluded_tags(sid)}}
        payload[sid] = {"items": items, "action": action, "tag": tag}
        # Âge de la collection connue (18/12) : cartes reçues (échanges, enchères) et étiquettes retirées sur le site depuis
        # le dernier chargement ne sont pas vues : 254 + 44 cartes à < 11 W restées ainsi le 17/12.
        lm = ((STORE.cache.get(sid) or (None, None, {}))[2] or {}).get("collectionLoadedAt")
        per[sid]["collectionAgeMin"] = int((time.time() * 1000 - lm) / 60000) if lm else None
    if d.get("dryRun"):
        return {"perSession": per, "total": sum(v["cards"] for v in per.values()),
                "copies": sum(v.get("copies", 0) for v in per.values())}, 200
    if kind == "discard" or action == "remove":  # retirer une étiquette peut lever une protection (vente, défausse)
        err = PIN.check(d.get("password"))
        if err:
            return {"error": err, "password": True}, 403
    return {"results": JOBS.create(kind, sids, [], STORE.summary, payload=payload), "perSession": per}, 200


def fixed_action(d):
    """1.62.0 : vente à prix fixe d'une L+ (demande du 22/12). d = {kind: "fixedSale", action: "start"|"stop", items:
    {compte: [élément]}, password}. Démarrer demande le mot de passe du hub ; l'extension revérifie tout."""
    action = d.get("action")
    if action not in ("start", "stop"):
        return {"error": "action invalide"}, 400
    known = {sid for sid, _ in list_sessions()}
    raw = d.get("items") if isinstance(d.get("items"), dict) else {}
    sids = sorted((x for x in raw if x in known), key=session_sort_key)
    if not sids:
        return {"error": "aucune carte choisie"}, 400
    STORE.get()
    payload, per = {}, {}
    for sid in sids:
        item, why = STORE.check_fixed(sid, action, raw[sid])
        per[sid] = {"ok": bool(item), "reason": why, "title": (item or {}).get("title")}
        if item:
            payload[sid] = {"item": item, "action": action}
    if not payload:
        return {"error": "; ".join(f"{label(s)} : {v['reason']}" for s, v in per.items()), "perSession": per}, 400
    if action == "start":
        err = PIN.check(d.get("password"))
        if err:
            return {"error": err, "password": True}, 403
    return {"results": JOBS.create("fixedSale", sorted(payload, key=session_sort_key), [], STORE.summary, payload=payload), "perSession": per}, 200


def rules_action(d):
    """Règles d'étiquetage auto modifiées pour plusieurs comptes d'un coup. d = {kind: "rules", items: {compte:
    [{i, expectTag, expectKeywords, keywords, where, enabled}]}}. Le nom de l'étiquette (tag) n'est JAMAIS modifié ;
    l'extension n'applique une ligne que si la règle n° i a toujours l'étiquette et les mots-clés attendus."""
    known = {sid for sid, _ in list_sessions()}
    raw = d.get("items") if isinstance(d.get("items"), dict) else {}
    STORE.get()
    payload, per = {}, {}
    for sid, lst in raw.items():
        if sid not in known or not isinstance(lst, list) or not lst:
            continue
        cur = {r["i"]: r for r in ((STORE.summary(sid) or {}).get("tags") or {}).get("ruleList", [])}
        ok, bad = [], 0
        for x in lst[:50]:
            try:
                i = int(x.get("i"))
                kw, where, en = str(x.get("keywords") or "").strip(), x.get("where"), x.get("enabled")
                c = cur.get(i)
                if (not c or c["tag"] != x.get("expectTag") or c["keywords"] != x.get("expectKeywords") or not kw or len(kw) > 2000
                        or where not in RULE_WHERE or not isinstance(en, bool) or any(ord(ch) < 32 for ch in kw)):
                    bad += 1
                    continue
                ok.append({"i": i, "expectTag": c["tag"], "expectKeywords": c["keywords"], "keywords": kw, "where": where, "enabled": en})
            except (TypeError, ValueError, AttributeError):
                bad += 1
        per[sid] = {"rules": len(ok), "rejected": bad}
        if ok:
            payload[sid] = {"items": ok}
    if not payload:
        return {"error": "aucune règle valable (modifiée entre-temps ? rechargez la page)", "perSession": per}, 400
    sids = sorted(payload, key=session_sort_key)
    return {"results": JOBS.create("rules", sids, [], STORE.summary, payload=payload), "perSession": per}, 200


# Adresse IPv4 littérale (les clients sont déjà filtrés par WMR_ALLOW), localhost, ou nom de machine sans domaine.
HOST_RE = re.compile(r"(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}|localhost|\[::1\]|[A-Za-z0-9-]+\.local|[A-Za-z0-9-]+)(:\d+)?")


def host_ok(host):
    """Nom d'hôte demandé : une adresse IP locale ou un nom de machine sans domaine (contre le « DNS rebinding »)."""
    return bool(host) and bool(HOST_RE.fullmatch(host))


def allowed(ip):
    try:
        a = ipaddress.ip_address(ip)
        if a.version == 6 and a.ipv4_mapped:
            a = a.ipv4_mapped
        return any(a in n for n in ALLOWED)
    except ValueError:
        return False


RESP_CACHE = {}
RESP_LOCK = threading.Lock()
# 1.64.0 : les réponses lourdes sont calculées HORS de RESP_LOCK (≈ 0,7 s pour /api/cards d'une vingtaine de comptes) :
# une réponse déjà prête, ou le vidage du cache demandé par le pont (pages d'un contact, liste de souhaits), n'attend plus
# ce calcul. BUILD_LOCK : un calcul à la fois (comme avant) ; RESP_GEN : un calcul commencé avant un vidage n'est pas gardé.
BUILD_LOCK = threading.Lock()
RESP_GEN = [0]


def resp_clear():
    with RESP_LOCK:
        RESP_CACHE.clear()
        RESP_GEN[0] += 1


class Handler(BaseHTTPRequestHandler):
    server_version = "WikiMastersRecap"
    sys_version = ""
    # 1.64.0 : une connexion muette (appareil du réseau qui ouvre sans rien envoyer) gardait un fil pour
    # toujours. 300 s : large pour envoyer /api/cards (5 Mo compressés) à un téléphone lent.
    timeout = 300

    def log_message(self, fmt, *args):  # journal discret (systemd)
        if os.environ.get("WMR_VERBOSE"):
            super().log_message(fmt, *args)

    def send(self, code, body, ctype):
        if len(body) > 2048 and "gzip" in (self.headers.get("Accept-Encoding") or ""):
            body = gzip.compress(body, 5)
            gz = True
        else:
            gz = False
        self.send_response(code)
        if gz:
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Vary", "Accept-Encoding")
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass   # page fermée ou rechargée pendant l'envoi : sans importance

    def do_HEAD(self):
        if self.path.startswith("/api/"):
            return self.send(405, b"", "text/plain")
        self.do_GET()

    def send_cached(self, key, build):
        """Réponse lourde (collections + prix) gardée 30 s déjà compressée : pas de recalcul à chaque clic."""
        with RESP_LOCK:
            hit = RESP_CACHE.get(key)
        if not hit or time.time() - hit[0] > 30:
            with BUILD_LOCK:
                with RESP_LOCK:   # calculée pendant l'attente par une demande identique ?
                    hit, gen = RESP_CACHE.get(key), RESP_GEN[0]
                if not hit or time.time() - hit[0] > 30:
                    raw = json.dumps(build(), ensure_ascii=False, separators=(",", ":")).encode("utf-8")
                    hit = (time.time(), raw, gzip.compress(raw, 5))
                    with RESP_LOCK:
                        if RESP_GEN[0] == gen:   # cache vidé pendant le calcul : réponse servie, pas gardée
                            RESP_CACHE.pop(key, None)
                            RESP_CACHE[key] = hit
                            while len(RESP_CACHE) > 3:  # 3 sélections gardées au plus (mémoire)
                                RESP_CACHE.pop(next(iter(RESP_CACHE)))
        gz = "gzip" in (self.headers.get("Accept-Encoding") or "")
        body = hit[2] if gz else hit[1]
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        if gz:
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Vary", "Accept-Encoding")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass   # page fermée ou rechargée pendant l'envoi : sans importance

    def json_out(self, obj, code=200):
        return self.send(code, json.dumps(obj, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

    def query(self):
        from urllib.parse import parse_qs, urlsplit
        return {k: v[0] for k, v in parse_qs(urlsplit(self.path).query).items()}

    def loopback(self):
        try:
            a = ipaddress.ip_address(self.client_address[0])
            return a.is_loopback or (a.version == 6 and a.ipv4_mapped is not None and a.ipv4_mapped.is_loopback)
        except ValueError:
            return False

    def do_GET(self):
        if not host_ok(self.headers.get("Host")):
            return self.send(403, b"Hote refuse", "text/plain; charset=utf-8")
        if not allowed(self.client_address[0]):
            return self.send(403, b"Acces reserve au reseau local", "text/plain; charset=utf-8")
        path = self.path.split("?", 1)[0]
        q = self.query()
        if path == "/api/data":
            if q.get("refresh") == "1":  # « Actualiser » ou fin d'une demande : collections relues, pas de réponse gardée
                resp_clear()
            return self.json_out(STORE.get(force=q.get("refresh") == "1"))
        if path == "/api/history":   # 1.29.0 : contrôle de la mémoire longue (lignes par table et par compte)
            return self.json_out({**(HISTORY.counts() if HISTORY else {"error": "historique non ouvert"}), "pool": pool().stats(), "sync": SYNC.view()})
        if path == "/api/admin":   # 1.38.0 : partie Administration
            return self.json_out(admin_view())
        if path == "/api/sales-analysis":   # 1.39.0 : ce qui se vend, depuis la mémoire longue
            try:
                days = max(1, min(90, int(q.get("days") or 30)))
            except ValueError:
                days = 30
            P = pool()
            return self.send_cached(("analysis", days), lambda: HISTORY.sales_analysis(days, lambda cid, r: (P.map.get(f"{cid}|{r}") or {}).get("avg"))
                                    if HISTORY else {"error": "historique non ouvert"})
        if path == "/api/sessions":   # 1.36.0 : sessions à la demande (état, prochain réveil, journal)
            return self.json_out(SESSIONS.view())
        if path == "/api/health":
            return self.send(200, b'{"ok":true}', "application/json")
        if path == "/api/cards":
            known = {sid for sid, _ in list_sessions()}
            sids = sorted({x for x in (q.get("s") or "").split(",") if x in known}, key=session_sort_key)
            return self.send_cached(("cards", tuple(sids)), lambda: STORE.cards(sids))
        if path == "/api/sales-stats":
            known = {sid for sid, _ in list_sessions()}
            sids = sorted({x for x in (q.get("s") or "").split(",") if x in known}, key=session_sort_key)
            return self.send_cached(("sales", tuple(sids)), lambda: STORE.sales_stats(sids))
        if path == "/api/tags":
            known = {sid for sid, _ in list_sessions()}
            sids = sorted({x for x in (q.get("s") or "").split(",") if x in known}, key=session_sort_key)
            return self.send_cached(("tags", tuple(sids)), lambda: {"sessions": STORE.tag_log(sids), "sharedKeywords": len(KEYWORDS.payload()[1])})
        if path == "/api/hub-settings":
            return self.json_out(HUB.get())
        if path == "/api/kept":
            known = {sid for sid, _ in list_sessions()}
            sids = {x for x in (q.get("s") or "").split(",") if x in known}
            return self.send_cached(("kept", tuple(sorted(sids))), lambda: CONTACTS.view(sids))
        if path == "/api/alerts":
            try:
                since = int(q["since"]) if q.get("since") else None
            except ValueError:
                since = None
            return self.json_out(ALERTS.view(since))
        if path == "/api/estimate":
            known = {sid for sid, _ in list_sessions()}
            sids = sorted({x for x in (q.get("s") or "").split(",") if x in known}, key=session_sort_key)
            rar = {r for r in (q.get("r") or "").split(",") if r in RARITIES}
            if q.get("kind") not in COOLDOWN_KINDS or not sids or (q.get("kind") == "prices" and not rar):
                return self.json_out({"error": "demande invalide"}, 400)
            return self.json_out(STORE.estimate(q["kind"], sids, rar))
        if path == "/api/jobs":
            STORE.get()
            return self.json_out({**JOBS.view(STORE.summary), "reload": RELOAD.view(), "bridgeLatency": BRIDGE_LAT.view()})
        if path == "/ext/logic.js":  # calculs de l'extension (classement, score de vente), lus tels quels
            try:
                with open(EXT_LIB, "rb") as fh:
                    return self.send(200, fh.read(), TYPES[".js"])
            except OSError:
                return self.send(404, b"Introuvable", "text/plain; charset=utf-8")
        name = "index.html" if path in ("/", "/index.html") else path.lstrip("/")
        if not re.fullmatch(r"[a-z0-9_-]+\.(html|js|css|svg)", name):
            return self.send(404, b"Introuvable", "text/plain; charset=utf-8")
        f = os.path.join(STATIC, name)
        if not os.path.isfile(f):
            return self.send(404, b"Introuvable", "text/plain; charset=utf-8")
        with open(f, "rb") as fh:
            return self.send(200, fh.read(), TYPES[os.path.splitext(name)[1]])

    def body_json(self):
        """Corps JSON d'une demande. Refus des envois d'un autre site (en-tête maison + JSON + Origine = cet hôte)."""
        if self.headers.get("X-WMR") != "1" or not (self.headers.get("Content-Type") or "").startswith("application/json"):
            return None
        origin = self.headers.get("Origin")
        bridge = self.path.startswith("/api/bridge/")
        if origin and origin != f"http://{self.headers.get('Host')}" and not (bridge and origin == f"chrome-extension://{EXT_ID}"):
            return None
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:   # 1.64.0 : en-tête invalide → 400 (avant : exception, connexion coupée)
            return None
        # Listes de cartes : demandes (32 Mo) ; pages d'un contact et ventes trouvées envoyées par l'extension (1.24.2 :
        # 10 pages de cartes étiquetées ≈ 75 Ko étaient refusées au-delà de 10 Ko, la lecture d'un contact n'avançait pas).
        # 1.30.1 : le contact porte les prix relevés (pPush, ≤ 3 000 ≈ 0,5 Mo) : 10 Ko faisaient échouer tout le contact.
        lim = {"/api/jobs": 32_000_000, "/api/bridge/contacts": 5_000_000, "/api/bridge/alerts": 2_000_000, "/api/bridge/wish": 5_000_000,
               "/api/bridge/poll": 2_000_000, "/api/bridge/sync": 40_000_000}.get(self.path.split("?", 1)[0], 10000)
        if n <= 0 or n > lim:
            return None
        try:
            d = json.loads(self.rfile.read(n).decode("utf-8"))
            return d if isinstance(d, dict) else None
        except (ValueError, UnicodeDecodeError):
            return None

    def do_POST(self):
        t0 = time.time()
        if not host_ok(self.headers.get("Host")):
            return self.send(403, b"Hote refuse", "text/plain; charset=utf-8")
        if not allowed(self.client_address[0]):
            return self.send(403, b"Acces reserve au reseau local", "text/plain; charset=utf-8")
        path = self.path.split("?", 1)[0]
        if path not in ("/api/jobs", "/api/jobs/cancel", "/api/bridge/ack", "/api/bridge/poll", "/api/bridge/alerts", "/api/reload", "/api/hub-settings", "/api/alerts", "/api/alerts/clear", "/api/alerts/snipe", "/api/bridge/snipe", "/api/bridge/share", "/api/bridge/sync", "/api/bridge/stopready", "/api/kept", "/api/bridge/contacts", "/api/bridge/wish", "/api/admin"):
            return self.send(405, b"Lecture seule", "text/plain; charset=utf-8")
        d = self.body_json()
        if d is None:
            return self.send(400, b"Demande refusee", "text/plain; charset=utf-8")
        if path == "/api/jobs" and d.get("kind") in ("discard", "tags"):
            return self.json_out(*card_action(d))
        if path == "/api/jobs" and d.get("kind") == "rules":
            return self.json_out(*rules_action(d))
        if path == "/api/jobs" and d.get("kind") == "fixedSale":
            return self.json_out(*fixed_action(d))
        if path == "/api/jobs":
            kind = d.get("kind")
            known = {sid for sid, _ in list_sessions()}
            sids = [x for x in d.get("sessions") or [] if isinstance(x, str) and x in known]
            rar = [r for r in d.get("rarities") or [] if r in RARITIES]
            if kind not in COOLDOWN_KINDS or not sids:
                return self.json_out({"error": "demande invalide"}, 400)
            if kind == "prices" and not rar:
                return self.json_out({"error": "cochez au moins une rareté"}, 400)
            STORE.get()
            # Plan des prix calculé AVANT le verrou de la file (les extensions continuent d'interroger pendant ce temps).
            plan = STORE.plan_prices(sids, rar, exclude=JOBS.active_card_ids()) if kind == "prices" else None
            then = None
            if kind == "collection" and d.get("thenPrices"):
                if not rar:
                    return self.json_out({"error": "cochez au moins une rareté"}, 400)
                then = {"kind": "prices", "rarities": rar}
            return self.json_out({"results": JOBS.create(kind, sids, rar, STORE.summary, plan=plan, then=then)})
        if path == "/api/hub-settings":
            if "kwGroups" in d:
                HUB.set_groups(d.get("kwGroups"), d.get("kwHidden"))
            if d.get("reminderDone"):
                HUB.reminder(done=str(d["reminderDone"]))
            if isinstance(d.get("reminderAdd"), dict) and self.loopback():   # ajouté depuis ce PC seulement
                HUB.reminder(add=d["reminderAdd"])
            return self.json_out(HUB.get())
        if path == "/api/kept" and d.get("wishTagNow"):   # étiqueter les cartes déjà possédées de la liste de souhaits
            plan = CONTACTS.wish_plan([sid for sid, _ in list_sessions()])
            payload = {}
            for sid, v in plan.items():
                items, _rej = STORE.check_tags(sid, "add", v["tag"], v["ids"])
                if items:
                    payload[sid] = {"items": items, "action": "add", "tag": v["tag"], "keyword": Contacts.WISH_KW}
            if not payload:
                return self.json_out({"results": [], "message": "rien à étiqueter"})
            res = JOBS.create("tags", sorted(payload, key=session_sort_key), [], STORE.summary, payload=payload)
            resp_clear()
            return self.json_out({"results": res})
        if path == "/api/kept" and d.get("fullRead"):   # « Relire en entier » un contact
            return self.json_out({"ok": CONTACTS.request_full(str(d["fullRead"]))})
        if path == "/api/kept":   # réglages « Cartes gardées » (lecture seule du site : pas de mot de passe)
            CONTACTS.set_config(d, {sid for sid, _ in list_sessions()})
            resp_clear()
            return self.json_out({"ok": True, "config": CONTACTS.cfg})
        if path == "/api/alerts/snipe":   # enchère auto sur une vente trouvée : dépense de W → mot de passe du hub
            known = {sid for sid, _ in list_sessions()}
            sid, aid = str(d.get("session") or ""), str(d.get("auctionId") or "")
            try:
                max_w = int(d.get("max"))
            except (TypeError, ValueError):
                max_w = 0
            if sid not in known or not re.fullmatch(r"[0-9a-f-]{36}", aid) or not 1 <= max_w <= 10_000_000:
                return self.json_out({"error": "compte, vente ou prix maximum invalide"}, 400)
            err = PIN.check(d.get("password"))
            if err:
                return self.json_out({"error": err, "password": True}, 403)
            x, why = ALERTS.add_snipe(sid, aid, max_w)
            return self.json_out(ALERTS.view() if x else {"error": why}, 200 if x else 400)
        if path == "/api/alerts/clear":   # « Vider la liste » des ventes trouvées
            ALERTS.clear_hits()
            return self.json_out(ALERTS.view())
        if path == "/api/alerts":   # cartes suivies (lecture seule du marché : pas de mot de passe)
            # 1.41.0 : activer / changer l'achat auto ou son maximum = dépense de W → mot de passe du hub.
            buy = lambda rules: {alert_rule_label(r): (r.get("buy", False), r.get("max")) for r in rules if r.get("buy")}
            if buy(Alerts.clean_rules(d.get("rules"))) != buy(ALERTS.cfg.get("rules", [])):
                err = PIN.check(d.get("password"))
                if err:
                    return self.json_out({"error": f"achat auto : {err}", "password": True}, 403)
            c = ALERTS.set_config(d, {sid for sid, _ in list_sessions()})
            return self.json_out(ALERTS.view() if c else {"error": "compte inconnu"}, 200 if c else 400)
        if path == "/api/admin":   # 1.38.0 : Administration (mot de passe du hub)
            body, code = admin_action(d)
            return self.json_out(body, code)
        if path == "/api/reload":
            known = {sid for sid, _ in list_sessions()}
            sids = [x for x in d.get("sessions") or [] if isinstance(x, str) and x in known]
            if not sids:
                return self.json_out({"error": "aucun compte choisi"}, 400)
            return self.json_out(RELOAD.request(sids))
        if path == "/api/jobs/cancel":
            return self.json_out({"ok": JOBS.cancel(str(d.get("id")))})
        if not self.loopback():  # pont de l'extension : ce PC seulement
            return self.send(403, b"Interdit", "text/plain; charset=utf-8")
        sid = STORE.session_of_uid(d.get("uid"))
        if path == "/api/bridge/share":   # 1.27.0 : part des prix d'une demande, à part du contact (extension ≥ 0.50.0)
            if not sid:
                return self.json_out({"error": "compte inconnu"}, 404)
            rar = JOBS.rarities_of(sid, str(d.get("id") or ""))
            if rar is None:
                return self.json_out({"error": "demande inconnue"}, 404)
            return self.json_out({"share": STORE.share_for(sid, set(rar))})
        if path == "/api/bridge/stopready":   # 1.36.0 : réponse de l'extension à « prête à t'éteindre ? »
            if not sid:
                return self.json_out({"ok": False}, 400)
            SESSIONS.stop_ready(sid, d.get("ok") is True, d.get("why") or "")
            return self.json_out({"ok": True})
        if path == "/api/bridge/sync":   # 1.31.0 : clés modifiées du stockage de l'extension
            if not sid or not isinstance(d.get("keys"), dict):
                return self.json_out({"ok": False}, 400)
            keys, res = d["keys"], {"ok": True}
            if "colDiff" in d:   # 1.67.0 : collection par différences (extension ≥ 0.80.0)
                col = SYNC.apply_coldiff(sid, d["colDiff"])
                if col is RESYNC:
                    res["colResync"] = True
                else:
                    res["colOk"] = True   # l'extension ne retient sa nouvelle base que sur cette réponse
                    if col is not UNCHANGED:   # différence vide : collection déjà connue, rien à recalculer
                        keys = dict(keys, collection=col)
            SYNC.receive(sid, keys, d.get("full") is True and "colResync" not in res, int(self.headers.get("Content-Length") or 0),
                         d.get("upto") if "colResync" not in res else None)
            return self.json_out(res)
        if path == "/api/bridge/poll":
            if not sid:
                return self.json_out({"cmd": None, "cancel": [], "known": False})
            try:   # 1.64.0 : une erreur ici n'empêche plus le contact (demande à remettre, réglages)
                SYNC.poll_upto(sid, d.get("syncUpto"))   # 1.65.0 : extension à jour de ses envois
                for jid, t in JOBS.due_then(sid, STORE.known_at(sid)):   # « Collection puis prix » : collection déjà connue
                    rar = [r for r in t.get("rarities") or [] if r in RARITIES]
                    r = JOBS.create("prices", [sid], rar, STORE.summary, plan=STORE.plan_prices([sid], rar, exclude=JOBS.active_card_ids()),
                                    chained=True) if rar else [{"ok": True}]
                    JOBS.mark_then(jid, r[0]["ok"], r[0].get("reason", ""))
            except Exception as e:  # noqa: BLE001
                print(f"pont, prix après la collection ({label(sid)}) : {type(e).__name__}: {e}", flush=True)
            run = d.get("running") if isinstance(d.get("running"), str) else None
            cmd, cancel = JOBS.poll(sid, d.get("v", ""), STORE.summary, running=run, rpm=d.get("rpm"))
            out = {"cmd": cmd, "cancel": cancel, "known": True}
            # 1.64.0 : plafond des comptes récents posé AVANT le reste et à part. L'extension lit l'absence
            # de « rate » comme « plafond normal » (25 / min) : une erreur plus bas (réponse partielle, voir ci-dessous) ne
            # doit jamais l'enlever. En cas de doute : plafond bas (jamais plus que permis).
            try:
                if sid in JOBS.pool_excluded():   # 1.50.0 : compte récent (< 14 j) → 12 requêtes / min, lectures de fond ≤ 8
                    out["rate"] = {"limit": 12, "reserve": 4}
            except Exception as e:  # noqa: BLE001
                out["rate"] = {"limit": 12, "reserve": 4}
                print(f"pont, plafond ({label(sid)}) : {type(e).__name__}: {e}", flush=True)
            # 1.64.0 : la demande remise par JOBS.poll part TOUJOURS ; une erreur dans un réglage annexe
            # (fichier, base, calcul) est notée au journal au lieu de couper la réponse (demande alors perdue jusqu'au renvoi).
            try:
                sw = d.get("sw")   # 1.58.0 : lectures sans onglet — statistiques de l'extension (≥ 0.72.0)
                if isinstance(sw, dict) and sid in JOBS.polls:
                    JOBS.polls[sid]["sw"] = {k: sw.get(k) for k in ("ok", "fallback", "last", "on", "pausedUntil") if isinstance(sw.get(k), (int, float, str, bool, type(None)))}
                if cmd and cmd["kind"] == "prices":
                    if ver_tuple(d.get("v", "")) >= (0, 50, 0):   # 1.27.0 : part des prix demandée à part (réponse au contact légère)
                        cmd["shareSep"] = True
                    else:
                        cmd["share"] = STORE.share_for(sid, set(cmd["rarities"]))  # hors verrou : peut prendre ~1 s
                out["reload"] = RELOAD.wanted(sid, d.get("v", ""))
                if HISTORY and ver_tuple(d.get("v", "")) >= (0, 55, 0) and HISTORY.ready(sid):
                    out["trimOk"] = True   # 1.34.0 : historique gardé par le hub → l'extension peut s'alléger
                out["role"] = "buyer" if sid in HUB.admin().get("buyers", []) else "numbered"   # 1.43.0
                if ver_tuple(d.get("v", "")) >= (0, 74, 0):   # 1.61.0 : donneurs d'un échange automatique → solde relu toutes les 30 min
                    tc = Trades.cfg()
                    out["balEvery"] = TRADE_BAL_EVERY_MIN if tc["enabled"] and sid in tc["assign"] else 0
                if ver_tuple(d.get("v", "")) >= (0, 72, 0):   # 1.58.0 : essai des lectures sans onglet, compte par compte
                    out["swReads"] = sid in (HUB.admin().get("swReads") or [])
                adm = HUB.admin()   # 1.47.0 (demandes du 21/12) : son du site, politique de vente, cartes suspectes
                if adm.get("siteSound") in ("on", "off"):
                    out["siteSound"] = adm["siteSound"]
                if adm.get("siteHoliday") in ("on", "off") and ver_tuple(d.get("v", "")) >= (0, 76, 0):   # 1.63.0 : thème des fêtes
                    out["siteHoliday"] = adm["siteHoliday"]
                pol = adm.get("sellPolicy")
                if isinstance(pol, dict) and sid in (pol.get("targets") or []):
                    out["sellPolicy"] = {"rev": pol.get("rev"), "params": pol.get("params"), "start": bool(pol.get("start"))}
                if ver_tuple(d.get("v", "")) >= (0, 64, 0):
                    out["unsellable"] = UNSELLABLE.payload(sid)
                if SESSIONS.wants_offer(sid) and ver_tuple(d.get("v", "")) >= (0, 57, 0):
                    out["offerStop"] = True   # 1.36.0 : « prête à t'éteindre ? »
                if d.get("syncFresh") is True:   # 1.66.1 : extension repartie sans ses clés à envoyer
                    ses = globals().get("SESSIONS")
                    try:
                        pid = ses.main_pid(sid) if ses else None
                    except Exception:  # noqa: BLE001 — pid inconnu (pas de /proc) : le reste du contact continue
                        pid = None
                    SYNC.fresh(sid, pid)
                if d.get("syncOk") is True and SYNC.want_full(sid):   # 1.31.0 : état complet demandé (extension ≥ 0.54.0)
                    out["syncFull"] = True
                out["colDiff"] = True   # 1.67.0 : collection acceptée par différences (extension ≥ 0.80.0)
                pp = d.get("pPush")
                if isinstance(pp, dict) and len(pp) <= 5000:   # 1.30.0 : prix relevés par ce compte (extension ≥ 0.53.0)
                    try:
                        pool().upsert(sid, pp)
                        out["pPushOk"] = len(pp)
                    except Exception as e:  # noqa: BLE001 — renvoyés au contact suivant
                        print(f"pool de prix, envoi ({sid}) : {e}", flush=True)
                ps = d.get("pSync")
                if isinstance(ps, dict):   # pool de prix commun (extension ≥ 0.36.0)
                    try:
                        delta = STORE.price_delta(sid, str(ps.get("e") or ""), ps.get("s"))
                        if delta["map"] or delta["s"] != ps.get("s") or delta["e"] != ps.get("e"):
                            out["prices"] = delta
                    except Exception as e:  # le pool ne doit jamais bloquer le reste du contact
                        print(f"pool de prix ({sid}) : {e}", flush=True)
                if "kRev" in d:   # cartes gardées (extension ≥ 0.47.0)
                    try:
                        k = CONTACTS.kept()
                        if d.get("kRev") != k["rev"] and bulk_due(sid, "kept", not d.get("kRev")):
                            out["kept"] = k   # 1.60.0 : au plus toutes les 30 min (210 Ko réécrits par l'extension à chaque envoi)
                        cp = CONTACTS.payload(sid, d.get("cRev"))
                        if cp is not None:
                            out["contacts"] = cp
                        if isinstance(d.get("friends"), list):
                            CONTACTS.set_friends(sid, d["friends"])
                        if "wRev" in d:   # liste de souhaits de référence (extension ≥ 0.49.0)
                            wp = CONTACTS.wish_payload(d.get("wRev"))
                            if wp is not None:
                                out["wish"] = wp
                            if CONTACTS.wish_wanted(sid):
                                out["wishReq"] = True
                    except Exception as e:  # jamais bloquant pour le reste du contact
                        print(f"cartes gardées ({sid}) : {e}", flush=True)
                b = d.get("bal")   # solde de W relu par l'extension (≥ 0.45.0, au plus toutes les 10 min)
                if isinstance(b, dict) and isinstance(b.get("w"), (int, float)) and isinstance(b.get("at"), (int, float)):
                    if int(b["at"]) >= (ALERTS.balances.get(sid) or {}).get("at", 0):   # 1.61.0 : jamais un solde plus ancien que celui connu
                        ALERTS.balances[sid] = {"w": int(b["w"]), "at": int(b["at"])}
                if "snipeOk" in d:   # enchères auto demandées depuis le hub (extension ≥ 0.44.0)
                    sn = ALERTS.snipes_for(sid)
                    if sn:
                        out["snipes"] = sn
                if "aRev" in d:   # alertes légendaires (extension ≥ 0.38.0)
                    a = ALERTS.payload(sid, d.get("aRev"))
                    if a is not None:
                        out["alerts"] = a
                if "susRev" in d and d.get("susRev") != STORE.suspect_rev():   # prix suspects (vente en boucle ≥ 0.38.0)
                    out["suspect"] = STORE.suspect_rule()
                # 1.64.0 : la table complète n'est plus construite à chaque contact, seulement pour l'envoyer.
                if d.get("kwRev") != KEYWORDS.rev and bulk_due(sid, "kw", not d.get("kwRev")):   # mots-clés : quand ils ont changé, 30 min au plus souvent (1.60.0)
                    rev, kw = KEYWORDS.payload()
                    out["keywords"] = {"rev": rev, "map": kw, "titles": KEYWORDS.by_title()}
            except Exception as e:  # noqa: BLE001
                print(f"pont ({label(sid)}) : {type(e).__name__}: {e}", flush=True)
            r = self.json_out(out)
            BRIDGE_LAT.add(sid, time.time() - t0)   # 1.32.0 : temps de réponse du pont mesuré en continu
            return r
        if path == "/api/bridge/wish":
            ok = bool(sid) and CONTACTS.report_wish(sid, d.get("items"))
            if ok:
                resp_clear()
            return self.json_out({"ok": ok})
        if path == "/api/bridge/contacts":
            ok = bool(sid) and CONTACTS.report(sid, d.get("username"), bool(d.get("full")), d.get("items"), d.get("cursor"), d.get("newest"), d.get("done") is not False)
            if ok:
                resp_clear()
            return self.json_out({"ok": ok})
        if path == "/api/bridge/snipe":
            return self.json_out({"ok": bool(sid) and ALERTS.snipe_ack(sid, str(d.get("id")), bool(d.get("ok")), d.get("message"))})
        if path == "/api/bridge/alerts":
            return self.json_out({"ok": bool(sid), "new": ALERTS.report(sid, d.get("hits"), d.get("status")) if sid else 0})
        return self.json_out({"ok": bool(sid) and JOBS.ack(sid, str(d.get("id")), d.get("status"), d.get("message") or "")})

    do_PUT = do_DELETE = do_PATCH = do_POST


JOBS.watcher = lambda: ALERTS.cfg.get("account") if ALERTS.cfg.get("enabled") else None   # 1.35.0 : pool partagé


# ---------------------------------------------------------------------------- sessions à la demande (1.36.0)
CHROME_LAUNCHER = os.environ.get("WMR_LAUNCHER", os.path.normpath(os.path.join(HERE, "..", "sessions", "chrome-sessions")))
WAKE_EARLY_SEC = 150     # allumée 2 min 30 avant les paquets (Chrome + extension prêts)
STOP_IF_FREE_SEC = 600   # éteinte seulement si rien n'est prévu dans les 10 min
MIN_ON_SEC = 300         # allumée au moins 5 min
START_GAP_SEC = 60       # jamais deux démarrages de Chrome à moins d'1 min
MIN_FREE_GB = 4.0        # pas de démarrage sous 4 Gio de mémoire libre


_PIDS = {"at": -1e9, "map": {}}
_PIDS_LOCK = threading.Lock()


def chrome_main_pids(max_age=2.0):
    """{dossier de profil (--user-data-dir): pid du processus principal de Chrome}. 1.64.0 : UN parcours de
    /proc (≈ 650 processus, 5 ms) pour tous les comptes, gardé max_age secondes ; avant, un parcours par compte et par
    question (≈ 30 par tour du fil des sessions, ≈ 50 par affichage de l'Administration)."""
    now = time.monotonic()
    with _PIDS_LOCK:
        if now - _PIDS["at"] <= max_age:
            return _PIDS["map"]
    out = {}
    # Sans /proc (macOS, Windows) : le hub ne peut pas savoir quel Chrome tourne → {} sans exception ; il se fie alors
    # au profil sur le disque (relecture plus lourde) au lieu des valeurs envoyées par l'extension.
    try:
        procs = os.listdir("/proc") if os.path.isdir("/proc") else []
    except OSError:
        procs = []
    for d in procs:
        if not d.isdigit():
            continue
        try:
            with open(f"/proc/{d}/cmdline", "rb") as f:
                cmd = f.read().replace(b"\0", b" ").decode("utf-8", "replace")   # Chrome réécrit sa ligne avec des espaces
        except OSError:
            continue
        if re.match(r"^\S*/chrome ", cmd) and "--type=" not in cmd:
            m = re.search(r"--user-data-dir=(\S+)", cmd)
            if m:
                out.setdefault(m.group(1), int(d))
    with _PIDS_LOCK:
        _PIDS["at"], _PIDS["map"] = time.monotonic(), out
    return out


def mem_avail_gb():
    try:
        for line in open("/proc/meminfo"):
            if line.startswith("MemAvailable:"):
                return int(line.split()[1]) / 2**20
    except OSError:
        pass
    return 0.0


class Sessions:
    """Sessions à la demande : un compte numéroté « à la demande » n'est allumé que pour ses tâches
    (paquets, fins de ses ventes, enchère auto, rechargement du jour, demande du hub), puis éteint. Extinction
    seulement après le « oui » de l'extension (offerStop → /api/bridge/stopready) : jamais pendant une enchère auto à
    moins de 20 min, une tâche, une ouverture, une vérification du site. Démarrage par le script habituel (systemd-run),
    jamais comme sous-processus durable du hub. Garde-fou sans hub : sessions-garde.timer rallume tout."""

    def __init__(self, on_demand=()):
        self.lock = threading.Lock()
        self.on_demand = set(on_demand)
        self.started, self.ready, self.offer = {}, {}, set()
        self.forced = set()   # extinction demandée à la main (Administration) : faite dès que l'extension dit « oui »
        # 1.64.0 : extinction décidée, arrêt en cours : le pont ne lui donne plus rien (demande, lot du pool)
        # et le fil des sessions ne la rallume pas avant la fin de l'arrêt.
        self.stopping = set()
        self.last_start = 0.0
        self.events = collections.deque(maxlen=300)

    @staticmethod
    def main_pid(sid, max_age=2.0):
        """Processus principal de la session (max_age=0 : relu tout de suite, avant un signal)."""
        return chrome_main_pids(max_age).get(os.path.join(BASE, "instance-" + sid))

    def wake_at(self, sid, now_ms):
        """Heure (ms) à laquelle la session doit être allumée, et la raison."""
        s = STORE.summary(sid) or {}
        w = s.get("wake") or {}
        cands = []
        if w.get("autoOpen") and w.get("nextOpenAt"):
            cands.append((w["nextOpenAt"] - WAKE_EARLY_SEC * 1000, "ouverture de paquets"))
        ns, ne = parse_at((s.get("auto") or {}).get("nightStart")), parse_at((s.get("auto") or {}).get("nightEnd"))
        in_night = lambda t: bool(ns and ne and ns.timestamp() * 1000 <= t < ne.timestamp() * 1000)
        for e in w.get("auctionEnds") or []:
            if not in_night(e + 60000):   # 1.43.0 (relecture) : pendant la pause de nuit, l'extension ne remet rien en vente
                cands.append((e + 60000, "fin d'une vente (remise en vente)"))
        for e in w.get("snipeEnds") or []:
            cands.append((e - 15 * 60000 if e else now_ms, "enchère auto"))
        if w.get("fixedDue") and not in_night(now_ms):
            cands.append((now_ms, "remise en vente à prix fixe (L+)"))
        due = w.get("dailyCollectionDue")
        if due and (w.get("lastDailyCollection") or 0) < due:
            cands.append((due - 60000, "rechargement du jour"))
        # 1.59.0 (seuil Y = 250) : grosse demande du pool partagé → comptes « à la demande » allumés pour aider,
        # un par tranche de Y cartes en attente, sans dépasser le nombre d'aides permis ; jamais la nuit, jamais un compte
        # récent ni celui qui surveille le marché.
        if sid in self.on_demand and sid != JOBS.watcher() and sid not in JOBS.pool_excluded() and not in_night(now_ms):
            pending, helpers = JOBS.pool_need()
            want = min(pending // POOL_Y, max(0, JOBS.helpers_max() - len(helpers - {sid})))
            elig = sorted((x for x in self.on_demand if x != JOBS.watcher() and x not in JOBS.pool_excluded()), key=session_sort_key)
            awake = [x for x in elig if self.main_pid(x) is not None and x not in helpers]
            order = awake + [x for x in elig if x not in awake and x not in helpers]   # déjà allumés d'abord
            if sid in helpers or (sid in order and order.index(sid) < want):
                cands.append((now_ms, f"aide au pool partagé ({pending} cartes en attente)"))
        if any(j["session"] == sid and j["status"] in ("queued", "sent") for j in JOBS.jobs):
            cands.append((now_ms, "demande du hub"))
        # 1.43.0 (relecture) : enchère auto demandée par le hub (à la main ou achat auto) pas encore prise par l'extension
        if any(x["sid"] == sid and x["status"] in ("queued", "sent") for x in ALERTS.snipes):
            cands.append((now_ms, "enchère auto demandée par le hub"))
        return min(cands) if cands else (None, "rien de prévu")

    def event(self, sid, what):
        self.events.append({"at": int(time.time()), "sid": sid, "what": what})
        print(f"sessions : {label(sid)} — {what}", flush=True)

    def tick(self, now=None):
        now = now or time.time()
        for sid in sorted(self.forced, key=session_sort_key):   # extinction demandée à la main
            if self.main_pid(sid) is None:
                self.forced.discard(sid)
                continue
            r = self.ready.get(sid)
            if r and now - r[0] < 90 and r[1]:
                self.forced.discard(sid)
                self.ready.pop(sid, None)
                with JOBS.lock:   # 1.64.0 : plus rien de neuf pour elle à partir d'ici (même verrou que le pont)
                    self.stopping.add(sid)
                threading.Thread(target=self.stop, args=(sid, "à la main (Administration)"), daemon=True).start()
            else:
                self.offer.add(sid)
        for sid in sorted(self.on_demand - self.forced, key=session_sort_key):
            if sid in self.stopping:
                continue   # 1.64.0 : arrêt en cours (jusqu'à 60 s) : ni rallumée, ni réévaluée
            running = self.main_pid(sid) is not None
            at, why = self.wake_at(sid, now * 1000)
            if not running:
                self.offer.discard(sid)
                if at is not None and at <= now * 1000 and now - self.last_start > START_GAP_SEC:
                    if mem_avail_gb() < MIN_FREE_GB:
                        continue
                    self.start(sid, why)
                continue
            on_for = now - self.started.get(sid, 0)
            free = at is None or at > (now + STOP_IF_FREE_SEC) * 1000
            r = self.ready.get(sid)
            # 1.64.0 : « occupée ? » et décision d'arrêt sous le verrou de la file, comme la remise des demandes
            # au contact : avant, une demande (échange, défausse) ou un lot du pool pouvait partir vers la session entre le
            # « oui » de l'extension et le SIGTERM, et être coupé en plein milieu.
            with JOBS.lock:
                busy = sid in JOBS.busy_sessions(STORE.summary) or any(
                    j["session"] == sid and j["status"] in ("queued", "sent") for j in JOBS.jobs)
                stop_now = on_for > MIN_ON_SEC and not busy and free and bool(r and now - r[0] < 90 and r[1])
                if stop_now:
                    self.stopping.add(sid)
            if on_for > MIN_ON_SEC and not busy and free:
                if stop_now:
                    self.ready.pop(sid, None)
                    # 1.43.0 (relecture) : l'arrêt (jusqu'à 60 s) se fait à part : l'achat auto et les autres comptes n'attendent pas
                    threading.Thread(target=self.stop, args=(sid, f"rien de prévu avant {datetime.fromtimestamp(at / 1000).strftime('%H:%M') if at else 'plus tard'}"), daemon=True).start()
                else:
                    self.offer.add(sid)
            else:
                self.offer.discard(sid)

    def wants_offer(self, sid):
        return sid in self.offer

    def manual(self, sid, action):
        """Administration : allumer tout de suite, ou demander l'extinction (faite après le « oui » de l'extension)."""
        running = self.main_pid(sid) is not None
        if action == "start":
            if running:
                return "déjà allumée"
            if mem_avail_gb() < MIN_FREE_GB:
                return f"moins de {MIN_FREE_GB:.0f} Gio de mémoire libre"
            self.forced.discard(sid)
            self.start(sid, "à la main (Administration)")
            return None
        if action == "stop":
            if not running:
                return "déjà éteinte"
            self.forced.add(sid)
            self.ready.pop(sid, None)
            self.offer.add(sid)
            self.event(sid, "extinction demandée à la main (en attente de l'accord de l'extension)")
            return None
        return "action inconnue"

    def stop_ready(self, sid, ok, why):
        with self.lock:
            self.ready[sid] = (time.time(), bool(ok), str(why)[:120])
            self.offer.discard(sid)

    def start(self, sid, why):
        subprocess.run(["systemctl", "--user", "stop", f"chrome-instance-{sid}.service"], capture_output=True, timeout=30)
        subprocess.Popen([CHROME_LAUNCHER, sid], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        self.started[sid] = self.last_start = time.time()
        self.ready.pop(sid, None)
        self.event(sid, f"allumée ({why})")

    def stop(self, sid, why):
        try:
            pid = self.main_pid(sid, 0)   # 1.64.0 : jamais un pid gardé en mémoire avant un SIGTERM
            if pid:
                try:
                    os.kill(pid, signal.SIGTERM)
                except OSError:
                    pass
                for _ in range(60):
                    if self.main_pid(sid, 0) is None:
                        break
                    time.sleep(1)
            subprocess.run(["systemctl", "--user", "stop", f"chrome-instance-{sid}.service"], capture_output=True, timeout=30)
            self.ready.pop(sid, None)
            self.event(sid, f"éteinte ({why})")
        finally:
            self.stopping.discard(sid)   # 1.64.0 : de nouveau joignable par le pont (et rallumable)

    def view(self):
        now = time.time()
        out = {}
        for sid in sorted(self.on_demand, key=session_sort_key):
            at, why = self.wake_at(sid, now * 1000)
            r = self.ready.get(sid)
            out[sid] = {"running": self.main_pid(sid) is not None, "wakeAt": iso_ms(at) if at else None, "wakeWhy": why,
                        "lastReady": {"at": int(r[0]), "ok": r[1], "why": r[2]} if r else None}
        return {"onDemand": out, "events": list(self.events)[-50:]}


SESSIONS = Sessions([x for x in os.environ.get("WMR_ON_DEMAND", "").split(",") if x])
JOBS.paused_for = lambda sid: sid in SESSIONS.stopping   # 1.64.0 : session en cours d'extinction


DISK_DEV = os.environ.get("WMR_DISK", "")   # disque suivi (ex. nvme0n1, sda) ; vide = disque entier le plus écrit


def disk_written_sectors():
    """Secteurs écrits sur le disque (Linux, /proc/diskstats) ; None ailleurs."""
    try:
        best = None
        for line in open("/proc/diskstats"):
            p = line.split()
            if DISK_DEV:
                if p[2] == DISK_DEV:
                    return int(p[9])
            elif re.fullmatch(r"nvme\d+n\d+|[sv]d[a-z]+|mmcblk\d+", p[2]):
                best = max(best or 0, int(p[9]))
        return best
    except (OSError, IndexError, ValueError):
        pass
    return None


DISK_T0 = (time.time(), disk_written_sectors())


def health():
    """Santé du PC pour l'Administration (1.38.0) : mémoire, charge, hub, écritures sur le SSD depuis le démarrage du hub."""
    mi = {}
    try:
        for line in open("/proc/meminfo"):
            k, v = line.split(":", 1)
            mi[k] = int(v.split()[0])
    except OSError:
        pass
    rss = 0
    try:
        rss = int(open("/proc/self/status").read().split("VmRSS:")[1].split()[0])
    except (OSError, IndexError, ValueError):
        pass
    now, sec = time.time(), disk_written_sectors()
    ssd = None
    if sec is not None and DISK_T0[1] is not None and now - DISK_T0[0] > 600:
        ssd = round((sec - DISK_T0[1]) * 512 / (now - DISK_T0[0]) * 86400 / 2**30, 1)
    try:
        load = [float(x) for x in open("/proc/loadavg").read().split()[:3]]
    except OSError:
        load = []
    return {"memAvailGB": round(mi.get("MemAvailable", 0) / 2**20, 1), "memTotalGB": round(mi.get("MemTotal", 0) / 2**20, 1),
            "swapMB": round((mi.get("SwapTotal", 0) - mi.get("SwapFree", 0)) / 1024), "load": load, "hubMB": round(rss / 1024),
            "ssdGBperDay": ssd, "ssdSinceMin": round((now - DISK_T0[0]) / 60), "bridge": BRIDGE_LAT.view()}


APPS_DIR = os.environ.get("WMR_APPS_DIR", os.path.expanduser("~/.local/share/applications"))
ICONS_DIR = os.environ.get("WMR_ICONS_DIR", os.path.expanduser("~/.local/share/icons/hicolor/256x256/apps"))
ACCOUNT_RE = re.compile(r"^(?:[0-9]{1,3}|[A-Z]|[a-z][a-z0-9]{1,11})$")   # 1.45.0 : numéro, une majuscule seule, ou nom


CHROME_LOGO = "/opt/google/chrome/product_logo_256.png"


def account_icon(name, buyer, path):
    """Icône de la session (1.46.0) : logo Chrome ; numéro blanc dans le disque bleu
    central (DejaVu Sans Bold 72 pour 1 chiffre, 56 pour 2) ; lettre ou nom : grande pastille (anneau blanc 28-228,
    disque 40-216 violet pour un acheteur, bleu sinon) et lettre blanche (130)."""
    try:
        from PIL import Image, ImageDraw, ImageFont
    except ImportError:
        return False
    try:
        img = Image.open(CHROME_LOGO).convert("RGBA").resize((256, 256))
    except OSError:
        img = Image.new("RGBA", (256, 256), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    font_path = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
    if name.isdigit():
        txt, size = name, (72 if len(name) == 1 else 56 if len(name) == 2 else 42)
    else:
        txt, size = (name if len(name) == 1 else name[:1].upper()), 130
        d.ellipse((28, 28, 228, 228), fill=(255, 255, 255, 255))
        d.ellipse((40, 40, 216, 216), fill=(156, 39, 176, 255) if buyer else (26, 115, 232, 255))
    try:
        font = ImageFont.truetype(font_path, size)
    except OSError:
        font = ImageFont.load_default()
    box = d.textbbox((0, 0), txt, font=font)
    d.text((128 - (box[2] - box[0]) / 2 - box[0], 128 - (box[3] - box[1]) / 2 - box[1]), txt, font=font, fill=(255, 255, 255, 255))
    img.save(path)
    return True


def add_account(name, role):
    """Outil d'ajout de compte (1.42.0) : profil, raccourci, icône, rôle, puis session ouverte.
    Restent à faire par l'utilisateur : se connecter au site dans la nouvelle fenêtre, puis charger l'extension (Chrome
    ne permet plus de la charger en ligne de commande). Aucune liste de comptes codée en dur : le dossier suffit."""
    raw = str(name or "").strip()
    name = str(int(raw)) if raw.isdigit() else raw.upper() if len(raw) == 1 else raw.lower()
    if not ACCOUNT_RE.match(name):
        return None, "nom invalide (numéro, une majuscule, ou nom en minuscules de 2 à 12 caractères)"
    prof = os.path.join(BASE, f"instance-{name}")
    if os.path.exists(prof):
        return None, "ce compte existe déjà"
    buyer = role == "buyer"
    os.makedirs(os.path.join(prof, "Default"), mode=0o700)
    # 1.45.0 : Safe Browsing coupé dès la création (décision du 20/12 pour toutes les sessions : 52 % des écritures SSD)
    with open(os.path.join(prof, "Default", "Preferences"), "w", encoding="utf-8") as f:
        json.dump({"safebrowsing": {"enabled": False, "enhanced": False}}, f)
    os.makedirs(APPS_DIR, exist_ok=True)
    os.makedirs(ICONS_DIR, exist_ok=True)
    icon = f"chrome-instance-{name}-v2"   # nom neuf : GNOME garde les icônes en cache par nom
    account_icon(name, buyer, os.path.join(ICONS_DIR, icon + ".png"))
    with open(os.path.join(APPS_DIR, f"chrome-instance-{name}.desktop"), "w", encoding="utf-8") as f:
        f.write("[Desktop Entry]\nType=Application\n"
                f"Name=Chrome {name}\nComment=Session Chrome « {name} » (wiki-masters)\n"
                f"Exec={CHROME_LAUNCHER} {name}\nIcon={icon}\nStartupWMClass=chrome-instance-{name}\n"
                "Terminal=false\nCategories=Network;WebBrowser;\n")
    if buyer:
        HUB.set_admin(buyers=sorted(set(HUB.admin().get("buyers", [])) | {name}, key=session_sort_key))
    pend = dict(HUB.admin().get("pending") or {})
    pend[name] = {"role": "buyer" if buyer else "numbered", "at": int(time.time())}
    HUB.set_admin(pending=pend)
    SESSIONS.start(name, "nouveau compte")
    return {"name": name}, None


def pending_accounts():
    """Comptes ajoutés dont l'extension n'est pas encore installée (profil sans stockage de l'extension)."""
    known = {sid for sid, _ in list_sessions()}
    pend = dict(HUB.admin().get("pending") or {})
    out = []
    for name, v in sorted(pend.items(), key=lambda kv: session_sort_key(kv[0])):
        if name in known:
            continue
        out.append({"name": name, "role": v.get("role"), "at": v.get("at"), "running": SESSIONS.main_pid(name) is not None})
    return out


def admin_view():
    """Partie Administration (1.38.0) : sessions, santé, pool partagé, mises à jour."""
    sv = SESSIONS.view()
    polls = JOBS.view(STORE.summary)["bridge"]
    rows = []
    for sid, _ in list_sessions():
        od = sv["onDemand"].get(sid) or {}
        r = SESSIONS.ready.get(sid)
        rows.append({"id": sid, "label": label(sid), "running": SESSIONS.main_pid(sid) is not None, "onDemand": sid in SESSIONS.on_demand,
                     "stopRequested": sid in SESSIONS.forced, "wakeAt": od.get("wakeAt"), "wakeWhy": od.get("wakeWhy"),
                     "lastReady": {"at": int(r[0]), "ok": r[1], "why": r[2]} if r else None, "bridge": polls.get(sid),
                     "watcher": sid == JOBS.watcher(), "recent": sid in JOBS.pool_excluded()})
    return {"sessions": rows, "events": sv["events"], "health": health(),
            "pool": {"helpersMax": JOBS.helpers_max(), "x": POOL_X, "lot": POOL_LOT, "stats": pool().stats()},
            "update": {"disk": RELOAD.disk_version(), "auto": AUTO_UPDATE}, "sync": SYNC.view(),
            "pending": pending_accounts(), "buyers": HUB.admin().get("buyers", []),
            "siteSound": HUB.admin().get("siteSound"), "siteHoliday": HUB.admin().get("siteHoliday"), "sellPolicy": HUB.admin().get("sellPolicy"),
            "trades": TRADES.view() if TRADES else None,
            "unsellableTours": int(HUB.admin().get("unsellableTours", UNSELLABLE_TOURS)),
            "swReads": {"sids": HUB.admin().get("swReads") or [], "stats": {k: v.get("sw") for k, v in JOBS.polls.items() if v.get("sw")}},
            "extPath": os.path.dirname(os.path.dirname(EXT_LIB))}


def admin_action(d):
    """POST /api/admin (mot de passe du hub) : start / stop / ondemand (value) / poolHelpers (value)."""
    err = PIN.check(d.get("password"))
    if err:
        return {"error": err, "password": True}, 403
    act, sid = d.get("action"), str(d.get("sid") or "")
    known = {x for x, _ in list_sessions()}
    if act in ("start", "stop", "ondemand") and sid not in known:
        return {"error": "compte inconnu"}, 400
    if act in ("start", "stop"):
        why = SESSIONS.manual(sid, act)
        return ({"error": why}, 409) if why else ({"ok": True}, 200)
    if act == "ondemand":
        on = d.get("value") is True
        if on and sid == JOBS.watcher():
            return {"error": "le compte qui surveille le marché reste toujours allumé"}, 409
        if on and sid in HUB.admin().get("buyers", []):   # 1.43.0 (relecture) : un acheteur reste allumé
            return {"error": "un compte acheteur (achat auto) reste toujours allumé"}, 409
        (SESSIONS.on_demand.add if on else SESSIONS.on_demand.discard)(sid)
        HUB.set_admin(onDemand=sorted(SESSIONS.on_demand, key=session_sort_key))
        SESSIONS.event(sid, "mode « à la demande » " + ("activé" if on else "désactivé") + " (Administration)")
        return {"ok": True}, 200
    if act == "trade":   # 1.48.0 : échange automatique — activer / L incluses ; 1.49.0 : affectation donneur → receveur
        cur = dict(HUB.admin().get("trade") or {})
        for k in ("enabled", "includeL"):
            if k in d:
                cur[k] = d.get(k) is True
        if "triggerMin" in d or "triggerMax" in d:   # 1.56.0 : seuil de cartes tiré au hasard entre min et max
            try:
                lo, hi = int(d.get("triggerMin", cur.get("triggerMin", 10))), int(d.get("triggerMax", cur.get("triggerMax", 20)))
            except (TypeError, ValueError):
                return {"error": "nombres de cartes invalides"}, 400
            if not (1 <= lo <= hi <= TRADE_MAX_GIVE):
                return {"error": f"nombre de cartes : entre 1 et {TRADE_MAX_GIVE}, minimum ≤ maximum"}, 400
            cur["triggerMin"], cur["triggerMax"] = lo, hi
        if isinstance(d.get("assign"), dict):
            known = {x for x, _ in list_sessions()}
            assign = {str(k): str(v) for k, v in d["assign"].items() if v and str(k) in known and str(v) in known and str(k) != str(v)}
            if set(assign) & set(assign.values()):
                return {"error": "un receveur ne peut pas être aussi donneur : " + ", ".join(label(x) for x in sorted(set(assign) & set(assign.values())))}, 409
            cur["assign"] = assign
        HUB.set_admin(trade=cur)
        return {"ok": True}, 200
    if act == "swReads":   # 1.58.0 : comptes en essai des lectures du site sans onglet
        known = {x for x, _ in list_sessions()}
        HUB.set_admin(swReads=sorted({str(x) for x in (d.get("sids") or []) if str(x) in known}, key=session_sort_key))
        return {"ok": True}, 200
    if act == "tradeNow":   # 1.48.0 : envoi demandé à la main (un donneur ou tous)
        c = Trades.cfg()
        donors = c["donors"] if d.get("sid") == "all" else [str(d.get("sid"))] if str(d.get("sid")) in c["donors"] else []
        if not donors or not TRADES:
            return {"error": "donneur inconnu"}, 400
        TRADES.request(donors)
        return {"ok": True}, 200
    if act == "siteSound":   # 1.47.0 : son du site sur tous les comptes (valeur de la page, aucune requête au site)
        if d.get("value") not in ("on", "off"):
            return {"error": "valeur invalide"}, 400
        HUB.set_admin(siteSound=d["value"])
        return {"ok": True}, 200
    if act == "siteHoliday":   # 1.63.0 (demande du 22/12) : thème des fêtes du site sur tous les comptes (valeur de la page)
        if d.get("value") not in ("on", "off"):
            return {"error": "valeur invalide"}, 400
        HUB.set_admin(siteHoliday=d["value"])
        return {"ok": True}, 200
    if act == "sellPolicy":   # 1.47.0 : politique de vente envoyée aux comptes choisis
        p = d.get("params") if isinstance(d.get("params"), dict) else {}
        known = {x for x, _ in list_sessions()}
        targets = [x for x in (d.get("targets") or []) if x in known]
        if not targets:
            return {"error": "aucun compte choisi"}, 400
        num = lambda k, lo, hi, dflt: max(lo, min(hi, float(p.get(k, dflt)))) if str(p.get(k, dflt)).replace(".", "", 1).isdigit() else dflt
        tbr = p.get("toursByRarity") if isinstance(p.get("toursByRarity"), dict) else {}
        try:   # 1.64.0 : tours par rareté non numériques → 400 (avant : exception, réponse coupée)
            [float(tbr.get(r, 0)) for r in RARITIES]
        except (TypeError, ValueError):
            return {"error": "nombre de tours invalide"}, 400
        params = {"hours": num("hours", 0, 8760, 0), "startPct": int(num("startPct", 1, 1000, 100)), "stepPct": int(num("stepPct", 0, 90, 0)),
                  "floorPct": int(num("floorPct", 1, 1000, 50)), "duration": int(p.get("duration")) if str(p.get("duration")) in ("60", "180", "360", "720") else 60,
                  "floorTours": int(num("floorTours", 0, 100, 1)), "minSales": int(num("minSales", 0, 100, 3)), "prudentMult": num("prudentMult", 1, 20, 2),
                  "toursByRarity": {r: int(max(0, min(100, float(tbr.get(r, dv))))) for r, dv in (("C", 2), ("PC", 2), ("R", 3), ("SR", 3), ("UR", 5), ("L", 5))}}
        HUB.set_admin(sellPolicy={"rev": os.urandom(6).hex(), "params": params, "start": d.get("start") is True, "targets": targets, "at": int(time.time())})
        return {"ok": True, "params": params}, 200
    if act == "addAccount":   # 1.42.0 : outil d'ajout de compte
        x, why = add_account(d.get("name"), d.get("role"))
        return ({"error": why}, 409) if why else ({"ok": True, **x}, 200)
    if act == "poolHelpers":
        try:
            n = max(0, min(20, int(d.get("value"))))
        except (TypeError, ValueError):
            return {"error": "nombre invalide"}, 400
        HUB.set_admin(poolHelpers=n)
        return {"ok": True}, 200
    return {"error": "action inconnue"}, 400
JOBS.rarity_of = STORE.rarity_of
JOBS.helpers_max = lambda: int(HUB.admin().get("poolHelpers", POOL_HELPERS))
# 1.49.1 (test du 21/12) : les comptes créés il y a moins de 14 jours sont bloqués par le site après ~15 requêtes / min
# (tous les comptes récents essayés, dès le 1er lot) : ils n'aident pas au pool (réglage admin.poolExclude possible en plus).
NEW_ACCOUNT_DAYS = 14
JOBS.pool_excluded = lambda: {k for k, v in (HUB.admin().get("pending") or {}).items() if time.time() - (v.get("at") or 0) < NEW_ACCOUNT_DAYS * 86400} \
    | set(HUB.admin().get("poolExclude") or [])
AUTOBUY = AutoBuy(os.path.join(DATA_DIR, "alerts-autobuy.json"))
HISTORY = None        # mémoire longue (history.History), ouverte au démarrage du serveur seulement
POOL = None           # pool de prix (pool.PricePool) : data/hub.db au démarrage ; en mémoire pour un script ou les tests
PUSH_MIN = (0, 53, 0) # extensions qui envoient elles-mêmes leurs prix (sinon : base relue sur le disque, secours)
LEGACY_EVERY = 1800


def pool():
    global POOL
    if POOL is None:
        POOL = pricepool.PricePool(":memory:")
    return POOL


def pool_from_disk(sids, last=None):
    """Prix lus dans la base IndexedDB des extensions (1er remplissage, ou extension < 0.53.0), un compte à la fois,
    sans cache gardé (mémoire rendue après chaque compte)."""
    for sid in sids:
        d = idb_ro.idb_dir_for(profile_of(sid), EXT_ID)
        sig = Store.signature(d)
        if not sig or (last is not None and last.get(sid) == sig):
            continue
        try:
            n = pool().upsert(sid, idb_ro.read_store(d, idb_ro.PRICES_STORE))
            if last is not None:
                last[sid] = sig
            print(f"pool de prix : {n} prix repris de la base de {label(sid)}", flush=True)
        except Exception as e:  # noqa: BLE001
            print(f"pool de prix, lecture ({sid}) : {type(e).__name__}: {e}", flush=True)
        release_memory()
PULLS_EVERY = 1800    # tirages (IndexedDB des extensions) versés dans l'historique : au plus toutes les 30 min par compte


def pulls_scan(last):
    """Tirages de chaque compte dont la base IndexedDB a changé depuis le dernier versement (fil de fond)."""
    for sid, _ in list_sessions():
        d = idb_ro.idb_dir_for(profile_of(sid), EXT_ID)
        sig = Store.signature(d)
        if not sig or last.get(sid) == sig:
            continue
        try:
            HISTORY.ingest_pulls(sid, idb_ro.read_store(d, 1))
            last[sid] = sig
        except Exception as e:  # noqa: BLE001 — réessayé au passage suivant
            print(f"historique, tirages ({sid}) : {type(e).__name__}: {e}", flush=True)
        release_memory()


def main():
    global HISTORY, POOL, TRADES
    srv = ThreadingHTTPServer((BIND, PORT), Handler)
    TRADES = Trades(os.path.join(DATA_DIR, "trades.json"))   # 1.48.0 : échange automatique
    HISTORY = history.History(os.path.join(DATA_DIR, "hub.db"))
    HISTORY.start()
    POOL = pricepool.PricePool(os.path.join(DATA_DIR, "hub.db"))   # pool de prix gardé d'un démarrage à l'autre
    if isinstance(HUB.admin().get("onDemand"), list):   # 1.38.0 : réglé dans l'Administration (sinon WMR_ON_DEMAND)
        SESSIONS.on_demand = {str(x) for x in HUB.admin()["onDemand"]}
    srv.daemon_threads = True
    JOBS.expire_on_start()
    PIN.ensure()  # mot de passe provisoire au premier démarrage (data/mot-de-passe-initial.txt)
    # 1.57.0 : effacement de l'ancien code PIN (1.3.0) retiré — fichier absent (vérifié le 22/12).
    print(f"WikiMasters Récap {VERSION} : http://{BIND}:{PORT} (sessions : {BASE})", flush=True)
    def refresher():  # relecture du disque en fond : les requêtes ne décodent jamais elles-mêmes
        while True:
            try:
                STORE.get(force=True)
                release_memory()
            except Exception as e:  # noqa: BLE001 — le fil ne doit jamais mourir
                print(f"relecture : {type(e).__name__}: {e}", flush=True)
            time.sleep(CACHE_SEC)
    threading.Thread(target=refresher, daemon=True).start()

    def legacy_loop():   # 1er remplissage du pool, puis secours pour les extensions qui n'envoient pas leurs prix
        last = {}
        if not len(pool()):
            pool_from_disk([sid for sid, _ in list_sessions()], last)
        while True:
            time.sleep(LEGACY_EVERY)
            try:
                old = [sid for sid, _ in list_sessions() if ver_tuple((JOBS.polls.get(sid) or {}).get("version") or "") < PUSH_MIN]
                pool_from_disk(old, last)
            except Exception as e:  # noqa: BLE001
                print(f"pool de prix : {type(e).__name__}: {e}", flush=True)
    threading.Thread(target=legacy_loop, daemon=True).start()

    def sessions_loop():   # 1.36.0 : sessions à la demande (aucune si WMR_ON_DEMAND est vide)
        time.sleep(90)     # extensions revenues et disque relu avant toute décision
        while True:
            try:
                if TRADES:
                    TRADES.tick()   # 1.48.0 : échange automatique (rien si désactivé et aucun envoi demandé)
            except Exception as e:  # noqa: BLE001
                print(f"échange auto : {type(e).__name__}: {e}", flush=True)
            try:
                AUTOBUY.tick()   # 1.41.0 : achat auto des L / L+ (rien si aucune carte suivie n'est en « achat auto »)
            except Exception as e:  # noqa: BLE001
                print(f"achat auto : {type(e).__name__}: {e}", flush=True)
            try:
                if SESSIONS.on_demand or SESSIONS.forced:
                    SESSIONS.tick()
            except Exception as e:  # noqa: BLE001
                print(f"sessions : {type(e).__name__}: {e}", flush=True)
            time.sleep(30)
    threading.Thread(target=sessions_loop, daemon=True).start()

    def pulls_loop():
        last = {}
        time.sleep(120)
        while True:
            try:
                pulls_scan(last)
            except Exception as e:  # noqa: BLE001
                print(f"historique, tirages : {type(e).__name__}: {e}", flush=True)
            time.sleep(PULLS_EVERY)
    threading.Thread(target=pulls_loop, daemon=True).start()
    srv.serve_forever()


def set_password_cli():
    """python3 server.py --mot-de-passe : choisir le mot de passe (8 caractères au moins), saisi sans écho."""
    import getpass
    if not sys.stdin.isatty():
        sys.exit("Lancer cette commande dans un terminal (saisie masquée du mot de passe) : rien n'est changé.")
    ask = getpass.getpass
    a = ask("Nouveau mot de passe du récap (8 caractères au moins) : ")
    if len(a) < 8:
        sys.exit("Trop court : rien n'est changé.")
    if ask("Encore une fois : ") != a:
        sys.exit("Les deux saisies diffèrent : rien n'est changé.")
    PIN.set(a)
    if os.path.isfile(PIN.initial):
        os.remove(PIN.initial)
    print("Mot de passe enregistré (pris en compte tout de suite, sans redémarrage).")


if __name__ == "__main__":
    if "--mot-de-passe" in sys.argv[1:]:
        set_password_cli()
    else:
        main()
