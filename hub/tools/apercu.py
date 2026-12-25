#!/usr/bin/env python3
"""Aperçu de HubMasters avec des données SIMULÉES (aucun profil Chrome, aucune requête au site).

Lance le vrai serveur (server.py : mêmes calculs, mêmes réponses /api/*) sur des comptes inventés :
la lecture des profils Chrome est remplacée par un jeu de données généré ici, et tout ce que le hub
écrit (historique, réglages, file des demandes) va dans un dossier temporaire supprimé à l'arrêt.
Lecture seule : les actions (POST) sont refusées. Sert à essayer l'interface, à la modifier sans
sessions réelles et à refaire les captures d'écran de docs/captures/.

Usage :  python3 hub/tools/apercu.py [--port N]
         puis ouvrir http://127.0.0.1:N/  (port libre choisi d'office ; écoute sur 127.0.0.1 seulement)
Arrêt :  Ctrl+C.  Bibliothèque standard uniquement (Python 3.9 ou plus récent).
"""
import argparse
import atexit
import copy
import json
import os
import random
import shutil
import signal
import socket
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone

HUB_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True   # pas de __pycache__ dans le dépôt

# ------------------------------------------------------------------ données inventées
ACCOUNTS = ["Lune", "Ombrelle", "Corail", "Azur", "Sorbier", "Galet"]
RUNNING = {"Lune", "Ombrelle", "Corail", "Azur"}     # sessions affichées « allumées »
ON_DEMAND = ["Sorbier", "Galet"]                      # sessions « à la demande »
SELLERS = ["Passereau", "Bruyère", "Mistral", "Cèdre", "Opale"]   # vendeurs (autres joueurs) des alertes

# [titre, rareté, prix moyen indicatif en W]
CARDS = [
    ("Tour Eiffel", "L", 3150), ("Machine à vapeur", "L", 2480), ("Grande Muraille de Chine", "L", 2900),
    ("Télescope spatial James-Webb", "L", 2210), ("Pyramide de Khéops", "L", 3420), ("Mont Fuji", "L", 2650),
    ("Krakatoa", "UR", 520), ("Imprimerie", "UR", 465), ("Canal de Panama", "UR", 610), ("Aurore polaire", "UR", 395),
    ("Boussole", "UR", 430), ("Phare des Baleines", "UR", 560), ("Port d'Anvers", "SR", 145), ("Piton de la Fournaise", "SR", 132),
    ("Télégraphe électrique", "SR", 118), ("Nébuleuse du Crabe", "SR", 160), ("Fjord de Geiranger", "SR", 96),
    ("Lunette astronomique", "SR", 104), ("Volcan Arenal", "SR", 110), ("Etna", "R", 41), ("Port de Rotterdam", "R", 37),
    ("Montgolfière", "R", 33), ("Tableau périodique des éléments", "R", 46), ("Viaduc de Millau", "R", 29),
    ("Éclipse solaire", "R", 35), ("Stromboli", "R", 31), ("Port de Valparaíso", "R", 27), ("Port de Brest", "PC", 12),
    ("Baromètre", "PC", 9), ("Comète de Halley", "PC", 14), ("Lac Baïkal", "PC", 8), ("Phonographe", "PC", 11),
    ("Archipel des Açores", "PC", 7), ("Pont de Normandie", "C", 5), ("Thermomètre", "C", 4), ("Ceinture d'astéroïdes", "C", 3),
    ("Gare de Lyon-Part-Dieu", "C", 3), ("Mont Saint-Michel", "C", 6), ("Port du Havre", "C", 4), ("Puy de Dôme", "C", 4),
    ("Machine à coudre", "C", 3), ("Saturne (planète)", "C", 5), ("Canal du Midi", "C", 2), ("Phare de Cordouan", "C", 4),
    ("Delta du Mékong", "C", 2),
]
TAG_OF = {"Volcans": ("volcan", "Krakatoa", "Etna", "Stromboli", "Piton", "Puy de Dôme"),
          "Ports": ("Port", "Canal"), "Inventions": ("Machine", "Imprimerie", "Boussole", "Télégraphe", "Montgolfière", "Baromètre", "Phonographe", "Thermomètre"),
          "Astronomie": ("Télescope", "Nébuleuse", "Lunette", "Comète", "Éclipse", "Saturne", "astéroïdes", "Aurore")}
RULES = [{"tag": "Volcans", "keywords": "volcan*, éruption, cratère", "where": "both", "enabled": True},
         {"tag": "Ports", "keywords": "port*, havre, canal", "where": "title", "enabled": True},
         {"tag": "Inventions", "keywords": "invention*, machine*, brevet", "where": "desc", "enabled": True},
         {"tag": "Astronomie", "keywords": "comète, nébuleuse, télescope*, planète", "where": "both", "enabled": True}]
RULE_KW = {"Volcans": "volcan*", "Ports": "port*", "Inventions": "machine*", "Astronomie": "télescope*"}


def card_id(i):
    return f"{i:08x}-0000-4000-8000-{i * 7919:012x}"


def iso(t):
    return datetime.fromtimestamp(t, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def tags_for(title, rarity):
    out = ["Légendaire"] if rarity == "L" else []
    out += [t for t, keys in TAG_OF.items() if any(k in title for k in keys)][:1]
    return out


def build_account(n, sid, now):
    """Stockage de l'extension d'un compte (mêmes clés que chrome.storage.local), valeurs inventées."""
    rnd = random.Random(1000 + n)
    H, D = 3600, 86400
    items = []
    for i, (title, rar, _avg) in enumerate(CARDS):
        if rar == "L" and rnd.random() < 0.55:
            continue
        if rnd.random() < {"UR": 0.5, "SR": 0.35}.get(rar, 0.2):
            continue
        cnt = 1 if rar in ("L", "UR") else 1 + int(rnd.random() * {"SR": 3, "R": 4, "PC": 6, "C": 10}[rar])
        items.append({"id": f"{n:04x}{i:04x}-1111-4000-8000-{n * 1000 + i:012x}", "cardId": card_id(i), "title": title, "rarity": rar,
                      "image": None, "url": None, "category": "", "count": cnt, "starred": rnd.random() < 0.05,
                      "shiny": rar == "L" and rnd.random() < 0.3, "tags": tags_for(title, rar),
                      "obtainedAt": iso(now - int(rnd.random() * 40 * D))})
    by_title = {c["title"]: c for c in items}
    scale = 0.7 + n * 0.12
    daily, byday = {}, {}
    bal, val, cards, pulls, sold_w = int(900 + 380 * n * scale), int(9000 + 2300 * n * scale), 120 + n * 15, 1500 + n * 200, 2400 + n * 470
    for k in range(29, -1, -1):
        i = 29 - k
        d = datetime.fromtimestamp(now - k * D).strftime("%Y-%m-%d")
        bal += int((rnd.random() - 0.3) * 160 * scale)
        val += int((rnd.random() - 0.15) * 420 * scale)
        cards += 3 + int(rnd.random() * 5)
        pulls += 104 + int(rnd.random() * 15) if not (sid == "Galet" and k == 0) else 0
        sold_w += int(rnd.random() * 260 * scale)
        daily[d] = {"at": int((now - k * D) * 1000), "balance": bal, "value": val, "cards": cards, "pulls": pulls, "sold": sold_w,
                    "achievements": 500 + (120 if i > 12 else 0)}
        if k < 14:
            byday[d] = {"C": 64 + int(rnd.random() * 10), "PC": 25 + int(rnd.random() * 6), "R": 11 + int(rnd.random() * 5),
                        "SR": 3 + int(rnd.random() * 3), "UR": int(rnd.random() * 2.4), **({"L": 1} if rnd.random() < 0.1 else {})}
    sales_titles = [c for c in items if c["rarity"] in ("UR", "SR", "R", "PC")]
    rnd.shuffle(sales_titles)
    hist, slog = [], []
    for j, c in enumerate(sales_titles[:14]):
        avg = next(a for t, r, a in CARDS if t == c["title"])
        base = max(2, int(avg * rnd.choice([0.9, 1.0, 1.0, 1.1, 1.2])))
        sold = rnd.random() < 0.74
        end = now - (j * 5 + 2 + rnd.random() * 3) * H
        aid = f"{n:08x}-2222-4000-8000-{j:012x}"
        final = int(base * (1 + rnd.random() * 0.25)) if sold else None
        hist.append({"auctionId": aid, "cardId": c["cardId"], "userCardId": c["id"], "title": c["title"], "rarity": c["rarity"],
                     "status": "settled_sold" if sold else "settled_unsold", "base": base, "finalPrice": final, "endedAt": iso(end)})
        slog.append({"at": iso(end - 3600), "title": c["title"], "rarity": c["rarity"], "card_id": c["cardId"], "user_card_id": c["id"],
                     "base_amount": base, "duration_minutes": rnd.choice([60, 60, 180]), "ok": True, "status": 201, "auctionId": aid,
                     "loop": j % 3 != 0, "score": int(25 + rnd.random() * 72), "mkt": {"avg": avg, "count": 6 + j}})
    sold_log = [{"at": h["endedAt"], "auctionId": h["auctionId"], "title": h["title"], "rarity": h["rarity"], "price": h["finalPrice"]}
                for h in hist if h["finalPrice"]]
    on_sale = [c for c in items if c["rarity"] in ("UR", "SR", "R")][:3 if n % 2 else 4]
    auctions = {"at": int((now - 80) * 1000), "count": len(on_sale), "max": 5, "finished": [],
                "items": [{"auctionId": f"{n:08x}-3333-4000-8000-{j:012x}", "userCardId": c["id"], "cardId": c["cardId"], "rarity": c["rarity"],
                           "title": c["title"], "base": next(a for t, r, a in CARDS if t == c["title"]), "currentBid": None if j % 2 else
                           int(next(a for t, r, a in CARDS if t == c["title"]) * 1.06), "endAt": iso(now + (30 + 40 * j) * 60)}
                          for j, c in enumerate(on_sale)]}
    tag_log = [{"at": iso(now - (j * 3 + 1) * H), "title": c["title"], "tag": c["tags"][-1],
                "keyword": "rareté L" if c["tags"][-1] == "Légendaire" else RULE_KW.get(c["tags"][-1], "")}
               for j, c in enumerate([c for c in items if c["tags"]][:8])]
    msgs = [("info", "Ouverture automatique : 3 paquet(s), statut ok"), ("info", "Prix chargés : 12 carte(s)"),
            ("info", "Vente en boucle : 2 mise(s) en vente"), ("info", "Enchères relues : 3 en cours / 5"),
            ("info", "Étiquettes auto : 1 carte(s) étiquetée(s)"), ("info", "Ouverture automatique : 4 paquet(s), statut ok")]
    if n == 2:
        msgs.insert(3, ("warn", "Réponse lente du site (8 s) : nouvel essai dans 1 min"))
    log = [{"at": iso(now - (len(msgs) - j) * 23 * 60 - n * 60), "level": lv, "message": m} for j, (lv, m) in enumerate(msgs)]
    if sid == "Galet":   # session à la demande, éteinte depuis un moment
        log = [dict(e, at=iso(now - 5 * H - (len(log) - j) * 600)) for j, e in enumerate(log)]
    disc = [{"at": iso(now - (j * 7 + 3) * H), "title": c["title"], "rarity": c["rarity"], "id": c["id"], "ok": True}
            for j, c in enumerate([c for c in items if c["rarity"] == "C" and c["count"] > 4][:4])]
    st = {"nextOpenAt": int((now + (12 + 9 * n) * 60) * 1000), "packsRemaining": 3 + n % 4,
          "lastRun": {"at": iso(now - (20 + 7 * n) * 60), "status": "ok", "opened": 3 + n % 3, "rarities": {"C": 12, "PC": 5, "R": 2}},
          "lastUpdate": {"to": "0.80.0"}}
    if sid == "Galet":
        st["nightPlan"] = {}
    fixed = []
    leg = [c for c in items if c["rarity"] == "L" and c["shiny"]]
    if leg:
        fixed.append({"key": f"f{n}", "cardId": leg[0]["cardId"], "rarity": "L", "shiny": True, "title": leg[0]["title"],
                      "price": int(next(a for t, r, a in CARDS if t == leg[0]["title"]) * 2.8 / 100) * 100, "duration": 720,
                      "tours": None, "round": 2, "state": "on", "why": "", "at": int((now - 5 * H) * 1000)})
    return {
        "settings": {"autoOpen": sid != "Galet", "nightPause": True, "autoClaim": True, "nightCollection": True, "tagRules": RULES,
                     "excludedTags": [], "sellMode": "percent", "sellPercent": 100, "sellFixed": 10},
        "state": st, "dailyStats": daily, "pullAgg": {"total": {"C": 900 + 90 * n, "PC": 360 + 30 * n, "R": 170 + 15 * n, "SR": 60 + 5 * n,
                                                               "UR": 20 + 2 * n, "L": 3 + n % 3}, "byDay": byday, "count": 1513 + 142 * n},
        "collection": {"items": items, "loadedAt": int((now - (2 + n) * H) * 1000), "complete": True},
        "tagOptions": sorted({t for c in items for t in c["tags"]}),
        "log": log, "salesLog": slog, "salesHistory": hist, "soldLog": sold_log, "discardLog": disc, "tagLog": tag_log,
        "auctions": auctions, "snipes": [], "snipeSpend": [],
        "achievementsLog": [{"at": iso(now - 3 * D), "title": "Collectionneur", "amount": 120}, {"at": iso(now - 9 * D), "title": "Premiers pas", "amount": 50}],
        "fixedSales": fixed, "sellLoop": {"active": n % 3 != 2},
        "myUserId": f"{n:08x}-9999-4000-8000-000000000000",
    }


def build_prices(now):
    out = {}
    rnd = random.Random(5)
    for i, (title, rar, avg) in enumerate(CARDS):
        cnt = 3 + int(rnd.random() * 18)
        out[f"{card_id(i)}|{rar}"] = {"avg": avg, "count": cnt, "total": cnt * 4 + int(rnd.random() * 30), "spanWeeks": 8,
                                      "min": round(avg * 0.7), "max": round(avg * 1.45), "period": "semaine" if rnd.random() < 0.6 else "mois",
                                      "fetchedAt": int((now - rnd.random() * 48 * 3600) * 1000)}
    return out


def write_settings(data_dir, now):
    """Réglages du hub, alertes et vendeurs inventés, déposés dans le dossier temporaire avant le démarrage."""
    def dump(name, obj):
        with open(os.path.join(data_dir, name), "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False)
    dump("hub-settings.json", {
        "kwGroups": [{"name": "Géographie", "keywords": ["port*", "volcan*"]}], "kwHidden": [],
        "reminders": [{"id": "r1", "at": iso(now - 3600), "text": "Vérifier les prix des Ultra Rares avant la vente du week-end", "done": False}],
        "admin": {"onDemand": ON_DEMAND, "buyers": ["Azur"]}})
    dump("alerts.json", {"account": "Lune", "enabled": True, "rev": "a1", "excludes": [],
                         "rules": [{"q": "", "mode": "plus", "exact": False}, {"q": "Tour Eiffel", "mode": "both", "exact": True, "buy": True, "max": 2800},
                                   {"q": "Phare", "mode": "leg", "exact": False}]})
    rnd = random.Random(9)
    hits = []
    for j, (title, shiny, base, bid) in enumerate([("Tour Eiffel", False, 2600, 2750), ("Mont Fuji", True, 7400, None), ("Machine à vapeur", True, 6900, 7100),
                                                   ("Pyramide de Khéops", True, 8800, None), ("Grande Muraille de Chine", True, 8100, 8300),
                                                   ("Télescope spatial James-Webb", True, 6200, None)]):
        found = int((now - (j * 95 + 10) * 60) * 1000)
        hits.append({"auctionId": f"{j:08x}-4444-4000-8000-{j:012x}", "title": title, "shiny": shiny, "rarity": "L", "base": base, "currentBid": bid,
                     "endAt": iso(now + (25 + 50 * j) * 60), "createdAt": iso(found / 1000 - 120), "seller": SELLERS[j % len(SELLERS)],
                     "rule": "Tour Eiffel" if title == "Tour Eiffel" else "toutes les L+", "foundAt": found, "seenAt": found + int(rnd.random() * 60000)})
    dump("alerts-hits.json", list(reversed(hits)))


def main():
    ap = argparse.ArgumentParser(description="Aperçu de HubMasters avec des données simulées")
    ap.add_argument("--port", type=int, default=0, help="port d'écoute (défaut : un port libre)")
    a = ap.parse_args()
    port = a.port
    if not port:
        s = socket.socket()
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
        s.close()
    tmp = tempfile.mkdtemp(prefix="hubmasters-apercu-")
    atexit.register(shutil.rmtree, tmp, True)
    data_dir = os.path.join(tmp, "data")
    os.makedirs(data_dir)
    now = time.time()
    write_settings(data_dir, now)
    os.environ.update({"WMR_DATA": data_dir, "WMR_BASE": os.path.join(tmp, "profils"), "WMR_BIND": "127.0.0.1", "WMR_PORT": str(port),
                       "WMR_ON_DEMAND": "", "WMR_PASSWORD_FILE": os.path.join(data_dir, "motdepasse.hash"), "WMR_AUTO_UPDATE": "0",
                       "WMR_APPS_DIR": os.path.join(tmp, "apps"), "WMR_ICONS_DIR": os.path.join(tmp, "icons")})
    sys.path.insert(0, HUB_DIR)
    import history  # noqa: E402
    import pool as pricepool  # noqa: E402
    import server  # noqa: E402

    raw = {sid: build_account(i, sid, now) for i, sid in enumerate(ACCOUNTS)}
    # Lecture des profils Chrome remplacée par le jeu inventé
    server.list_sessions = lambda: [(sid, os.path.join(tmp, "profils", sid)) for sid in ACCOUNTS]
    server.read_profile = lambda sid, path: copy.deepcopy(raw[sid])
    server.disk_mtime = lambda sid, path: now
    server.Store.signature = staticmethod(lambda path: ("apercu",))
    server.SYNC.trusted = lambda *a, **k: None
    server.Sessions.main_pid = staticmethod(lambda sid, max_age=2.0: 40000 + ACCOUNTS.index(sid) if sid in RUNNING else None)
    server.SESSIONS.on_demand = set(ON_DEMAND)
    server.SESSIONS.events.extend([{"at": int(now - 5 * 3600), "sid": "Galet", "what": "arrêtée (rien à faire avant 2 h)"},
                                   {"at": int(now - 2400), "sid": "Sorbier", "what": "allumée : ouverture de paquets"},
                                   {"at": int(now - 600), "sid": "Sorbier", "what": "arrêtée (rien à faire avant 40 min)"}])
    server.HISTORY = history.History(os.path.join(data_dir, "hub.db"))
    server.POOL = pricepool.PricePool(os.path.join(data_dir, "hub.db"))
    server.POOL.upsert("apercu", build_prices(now))
    server.TRADES = server.Trades(os.path.join(data_dir, "trades.json"))
    for i, sid in enumerate(ACCOUNTS):   # dernier contact de chaque extension (pont local)
        if sid in RUNNING:
            server.JOBS.polls[sid] = {"at": now - 20 - 7 * i, "version": "0.80.0", "rpm": 4 + i}
    server.ALERTS.status = {"sid": "Lune", "at": int(now * 1000), "checks": 412, "fresh": 3, "error": None, "lastCheck": int((now - 25) * 1000)}
    real_admin = server.admin_view

    def admin_view():
        v = real_admin()
        v["health"] = {"memAvailGB": 9.4, "memTotalGB": 15.5, "swapMB": 120, "load": [1.8, 1.6, 1.5], "hubMB": 210,
                       "ssdGBperDay": 6.2, "ssdSinceMin": 840, "bridge": v["health"].get("bridge")}
        v["extPath"] = "…/wikimasters-hub/assistant/extension"
        return v
    server.admin_view = admin_view

    def refuse(self):   # aperçu en lecture seule
        self.send(403, json.dumps({"error": "aperçu : lecture seule (données simulées)"}).encode(), "application/json")
    server.Handler.do_POST = refuse
    server.Handler.log_message = lambda self, *a: None

    def stop(*_):   # arrêt propre sur SIGTERM aussi (dossier temporaire supprimé)
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, stop)
    srv = server.ThreadingHTTPServer(("127.0.0.1", port), server.Handler)
    srv.daemon_threads = True
    print(f"Aperçu HubMasters (données simulées) : http://127.0.0.1:{port}/  — Ctrl+C pour arrêter", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
