"""Tests : python3 -m unittest discover -s tests (depuis le dossier du projet)."""
import json
from datetime import datetime, timezone
import os
import re
import shutil
import struct
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
# Tests isolés de la machine : aucun profil Chrome réel lu (dossier des profils vide et temporaire).
os.environ["WMR_BASE"] = tempfile.mkdtemp(prefix="wmr-profils-vides-")
import leveldb_ro  # noqa: E402
import server  # noqa: E402


def vint(n):
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def log_file(path, entries, seq=1):
    """Écrit un journal LevelDB minimal (un lot, un enregistrement FULL)."""
    rec = struct.pack("<QI", seq, len(entries))
    for k, v in entries:
        if v is None:
            rec += b"\x00" + vint(len(k)) + k
        else:
            rec += b"\x01" + vint(len(k)) + k + vint(len(v)) + v
    with open(path, "wb") as f:
        f.write(b"\0\0\0\0" + struct.pack("<H", len(rec)) + b"\x01" + rec)


class Reader(unittest.TestCase):
    def test_log_last_write_wins_and_delete(self):
        with tempfile.TemporaryDirectory() as d:
            log_file(os.path.join(d, "000003.log"), [
                (b"a", b'{"x":1}'), (b"a", b'{"x":2}'), (b"b", b"[1,2]"), (b"b", None), (b"c", b"pas du json")])
            out = leveldb_ro.read_dir(d)
            self.assertEqual(out, {"a": {"x": 2}})

    def test_truncated_log_is_ignored(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "000003.log")
            log_file(p, [(b"a", b"1")])
            with open(p, "ab") as f:
                f.write(b"\0\0\0\0\xff\x00\x01abc")  # enregistrement coupé (écriture en cours)
            self.assertEqual(leveldb_ro.read_dir(d), {"a": 1})

    def test_snappy_literal_and_copy(self):
        # « abcabcabc » : littéral « abc » puis copie (longueur 6, décalage 3)
        data = vint(9) + bytes([(3 - 1) << 2]) + b"abc" + bytes([((6 - 4) << 2) | 1, 3])
        self.assertEqual(leveldb_ro.snappy(data), b"abcabcabc")

    def test_live_copy_does_not_touch_source(self):
        with tempfile.TemporaryDirectory() as d:
            log_file(os.path.join(d, "000003.log"), [(b"k", b"true")])
            open(os.path.join(d, "LOCK"), "w").close()
            before = sorted(os.listdir(d))
            self.assertEqual(leveldb_ro.read_live_dir(d), {"k": True})
            self.assertEqual(sorted(os.listdir(d)), before)


RAW = {
    "dailyStats": {"2026-12-15": {"at": 1, "balance": 10, "value": 100, "cards": 5, "pulls": 50, "sold": 7, "achievements": 0},
                   "2026-12-16": {"at": 2, "balance": 12, "value": 120, "cards": 6, "pulls": 60, "sold": 9, "achievements": 0}},
    "collection": {"items": [{"rarity": "C", "count": 2}, {"rarity": "L", "shiny": True}], "loadedAt": 1797380985113},
    "log": [{"at": "2026-12-16T10:00:00Z", "level": "warn", "message": "m1"}, {"at": "2026-12-10T10:00:00Z", "level": "warn", "message": "vieux"}],
    "discardLog": [{"at": "2026-12-16T09:00:00Z", "rarity": "C", "ok": True}, {"at": "2026-12-16T09:00:00Z", "rarity": "R", "ok": False}],
    "supaCfg": {"key": "SECRET-NE-PAS-DIFFUSER"},
    "myUserId": "00000000-1111-4222-8333-444444444444",
    "state": {"paused": False, "nextOpenAt": 1797406972206, "lastRun": {"at": "x", "status": "ok", "opened": 2}},
    "settings": {"autoOpen": True},
}


class Summary(unittest.TestCase):
    def setUp(self):
        from datetime import datetime, timezone
        self.s = server.summarize("achat", RAW, now=datetime(2026, 12, 16, 12, tzinfo=timezone.utc))

    def test_values(self):
        s = self.s
        self.assertEqual(s["label"], "achat", "nom affiché = nom du dossier")
        self.assertEqual(s["now"]["balance"], 12)
        self.assertEqual(s["collection"]["copies"], 3)
        self.assertEqual(s["collection"]["byRarity"]["L"], 1)
        self.assertEqual(s["collection"]["shiny"], 1)
        self.assertEqual(s["warn24h"], 1)
        self.assertEqual(s["discard"]["total"], 1)
        self.assertEqual(s["discard"]["last24h"], 1)
        self.assertTrue(s["auto"]["nextOpenAt"].startswith("2026-"))

    def test_no_secrets_or_full_ids(self):
        txt = json.dumps(self.s)
        self.assertNotIn("SECRET", txt)
        self.assertNotIn("supaCfg", txt)
        self.assertNotIn("9718fb9e0195", txt)

    def test_empty_session(self):
        s = server.summarize("3", {})
        self.assertEqual(s["collection"]["copies"], 0)
        self.assertIsNone(s["now"]["balance"])


class Network(unittest.TestCase):
    def test_allowed(self):
        # Par défaut (WMR_ALLOW absent) : la machine elle-même seulement.
        for ip in ("127.0.0.1", "::1", "::ffff:127.0.0.1"):
            self.assertTrue(server.allowed(ip), ip)
        for ip in ("172.16.0.25", "10.0.0.1", "8.8.8.8", "pas-une-ip"):
            self.assertFalse(server.allowed(ip), ip)
        # Réseau local ajouté par WMR_ALLOW (ici simulé) : accepté, les autres toujours refusés.
        import ipaddress
        keep = server.ALLOWED
        try:
            server.ALLOWED = keep + [ipaddress.ip_network("10.20.30.0/24")]
            for ip in ("10.20.30.7", "::ffff:10.20.30.8", "127.0.0.1"):
                self.assertTrue(server.allowed(ip), ip)
            for ip in ("10.20.31.1", "8.8.8.8"):
                self.assertFalse(server.allowed(ip), ip)
        finally:
            server.ALLOWED = keep

    def test_static_files_never_reach_outside(self):
        for name in os.listdir(os.path.join(ROOT, "static")):
            with open(os.path.join(ROOT, "static", name), encoding="utf-8") as fh:
                txt = fh.read()
            # Seuls autorisés : l'espace de noms SVG et les liens (clic de l'utilisateur, aucune requête du hub) vers l'article
            # Wikipédia d'une carte et vers une enchère trouvée par les alertes (1.15.0).
            AUCTION = "https://www.wiki-masters.com/marketplace/${h.auctionId}"
            urls = [u for u in re.findall(r"https?://[^\s\"'`)]+", txt)
                    if not u.startswith(("http://www.w3.org/", "https://fr.wikipedia.org/wiki/$")) and u != AUCTION]
            self.assertEqual(urls, [], name)
            self.assertNotIn("wiki-masters", txt.replace(AUCTION, "").lower(), name)

    def test_http(self):
        srv = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{srv.server_address[1]}"
        try:
            r = urllib.request.urlopen(base + "/")
            self.assertIn("connect-src 'self'", r.headers["Content-Security-Policy"])
            self.assertIn(b"HubMasters", r.read())
            for bad in ("/../server.py", "/%2e%2e/server.py", "/server.py", "/static/../server.py"):
                with self.assertRaises(urllib.error.HTTPError) as e:
                    urllib.request.urlopen(base + bad)
                self.assertEqual(e.exception.code, 404, bad)
                e.exception.close()
            req = urllib.request.Request(base + "/api/data", method="POST", data=b"x")
            with self.assertRaises(urllib.error.HTTPError) as e:
                urllib.request.urlopen(req)
            self.assertEqual(e.exception.code, 405)
            e.exception.close()
            # Demandes : refusées sans l'en-tête maison, ou venant d'un autre site.
            for hdr in ({"Content-Type": "application/json"},
                        {"Content-Type": "application/json", "X-WMR": "1", "Origin": "http://evil.example"},
                        {"Content-Type": "text/plain", "X-WMR": "1"}):
                req = urllib.request.Request(base + "/api/jobs", method="POST", data=b'{"kind":"collection","sessions":["1"]}', headers=hdr)
                with self.assertRaises(urllib.error.HTTPError) as e:
                    urllib.request.urlopen(req)
                self.assertEqual(e.exception.code, 400, hdr)
                e.exception.close()
            req = urllib.request.Request(base + "/", headers={"Host": "evil.example:8090"})
            with self.assertRaises(urllib.error.HTTPError) as e:
                urllib.request.urlopen(req)
            self.assertEqual(e.exception.code, 403)
            e.exception.close()
        finally:
            srv.shutdown()
            srv.server_close()


class JobQueue(unittest.TestCase):
    """Revue de charge du 16/12 : rien ne part sans clic, limites respectées, aucun renvoi."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.dir.name, "jobs.json")
        self.disk = {}  # sid -> résumé (job vu sur le disque)
        self.summary = lambda sid: self.disk.setdefault(sid, {"id": sid, "job": None})
        self._ls = server.list_sessions
        server.list_sessions = lambda: [(x, "") for x in ("1", "2", "3", "A")]

    def tearDown(self):
        server.list_sessions = self._ls
        self.dir.cleanup()

    def q(self):
        return server.Jobs(self.path)

    def test_nothing_without_click_and_one_at_a_time_for_prices(self):
        J = self.q()
        self.assertEqual(J.poll("1", "0.29.0", self.summary, now=100), (None, []))
        r = J.create("prices", ["1", "2"], ["L"], self.summary, now=100, plan={"1": ["a"], "2": ["b"]})
        self.assertTrue(all(x["ok"] for x in r))
        c1, _ = J.poll("1", "v", self.summary, now=110)
        self.assertEqual(c1["cardIds"], ["a"])
        c2, _ = J.poll("2", "v", self.summary, now=111)
        self.assertIsNone(c2, "2 comptes de prix à la fois")
        self.assertIsNone(J.poll("1", "v", self.summary, now=112)[0], "demande renvoyée")
        J.ack("1", c1["id"], "started", now=113)
        J.ack("1", c1["id"], "done", "ok", now=200)
        self.assertEqual(J.poll("2", "v", self.summary, now=201)[0]["cardIds"], ["b"])

    def test_no_limit_lots_chained(self):
        """17/12 : plus de limite de 3 000 cartes ; lots de MAX_ITEMS enchaînés, un seul à la fois par compte."""
        J = self.q()
        items = [{"id": f"u{i}", "wanted": 1, "keep": 0} for i in range(2 * server.MAX_ITEMS + 5)]
        r = J.create("discard", ["1"], [], self.summary, now=100, payload={"1": {"items": items}})
        self.assertTrue(r[0]["ok"])
        got, t = [], 101
        for lot in (1, 2, 3):
            c, _ = J.poll("1", "0.36.2", self.summary, now=t)
            self.assertIsNotNone(c, f"lot {lot} non envoyé")
            self.assertLessEqual(len(c["items"]), server.MAX_ITEMS)
            self.assertIsNone(J.poll("1", "0.36.2", self.summary, now=t + 1)[0], "deux lots à la fois")
            if lot == 2:   # extension occupée : le même lot revient (1.27.0 : même demande, 1 min plus tard)
                J.ack("1", c["id"], "busy", "occupée", now=t + 2)
                self.assertIsNone(J.poll("1", "0.36.2", self.summary, now=t + 3)[0], "renvoyée sans attendre")
                c2, _ = J.poll("1", "0.36.2", self.summary, now=t + 3 + server.BUSY_RETRY_SEC)
                self.assertEqual([x["id"] for x in c2["items"]], [x["id"] for x in c["items"]])
                c = c2
            got += [x["id"] for x in c["items"]]
            J.ack("1", c["id"], "started", now=t + 70)
            J.ack("1", c["id"], "done", "ok", now=t + 71)
            t += 100
        self.assertEqual(got, [x["id"] for x in items], "toutes les cartes, chacune une fois, dans l'ordre")
        self.assertIsNone(J.poll("1", "0.36.2", self.summary, now=t)[0])
        self.assertIn("lot 3/3", J.view(self.summary)["jobs"][0]["kindLabel"])

    def test_collection_then_prices(self):
        """18/12 : « Collection puis prix » : prix lancés seulement après relecture du disque, réessayés si refusés,
        jamais après une collection en erreur, sans délai d'attente."""
        J = self.q()
        r = J.create("collection", ["1", "2"], ["SR"], self.summary, now=100, then={"kind": "prices", "rarities": ["SR"]})
        self.assertTrue(all(x["ok"] for x in r))
        c1, _ = J.poll("1", "v", self.summary, now=101)
        c2, _ = J.poll("2", "v", self.summary, now=101)
        self.assertEqual(J.due_then("1", scanned_at=150, now=102), [], "prix lancés avant la fin de la collection")
        J.ack("1", c1["id"], "done", "ok", now=200)
        J.ack("2", c2["id"], "error", "site", now=200)
        self.assertEqual(J.due_then("1", scanned_at=190, now=205), [], "disque pas encore relu")
        due = J.due_then("1", scanned_at=260, now=261)
        self.assertEqual([t for _, t in due], [{"kind": "prices", "rarities": ["SR"]}])
        J.mark_then(due[0][0], False, "une demande est déjà en cours")   # refusé : réessayé
        self.assertEqual(len(J.due_then("1", scanned_at=320, now=321)), 1, "prix perdus après un refus")
        J.mark_then(due[0][0], True)
        self.assertEqual(J.due_then("1", scanned_at=400, now=401), [], "prix lancés deux fois")
        self.assertEqual(J.due_then("2", scanned_at=400, now=401), [], "prix lancés après une collection en erreur")
        J2 = self.q()
        J2.create("collection", ["3"], [], self.summary, now=100, then={"kind": "prices", "rarities": ["SR"]})
        c3, _ = J2.poll("3", "v", self.summary, now=101)
        J2.ack("3", c3["id"], "done", "ok", now=200)
        self.assertEqual(J2.due_then("3", scanned_at=150, now=200 + J2.THEN_MAX_SEC + 5), [])
        self.assertIn("prix non lancés", [j for j in J2.jobs if j["session"] == "3"][0]["message"], "abandon silencieux")
        r = J.create("prices", ["1"], ["SR"], self.summary, now=402, plan={"1": ["a"]}, chained=True)
        self.assertTrue(r[0]["ok"], "prix enchaînés refusés par le délai d'attente")

    def test_lot_chain_when_end_read_on_disk_and_cancel(self):
        """Relecture 18/12 : fin lue sur le disque (accusé perdu) → lot suivant quand même ; « Annuler » → aucun lot suivant."""
        J = self.q()
        items = [{"id": f"u{i}", "wanted": 1, "keep": 0} for i in range(2 * server.MAX_ITEMS + 1)]
        J.create("discard", ["1"], [], self.summary, now=100, payload={"1": {"items": items}})
        c, _ = J.poll("1", "0.36.2", self.summary, now=101)
        J.ack("1", c["id"], "started", now=102)
        iso = lambda t: datetime.fromtimestamp(t, timezone.utc).isoformat()
        self.disk["1"] = {"id": "1", "job": {"kind": "discard", "running": False, "startedAt": iso(103), "finishedAt": iso(150)}}
        J.tick(160, self.summary)
        self.disk["1"] = {"id": "1", "job": None}
        c2, _ = J.poll("1", "0.36.2", self.summary, now=170)
        self.assertIsNotNone(c2, "lot 2 perdu quand la fin est lue sur le disque")
        J.ack("1", c2["id"], "started", now=171)
        J.cancel(c2["id"])
        J.ack("1", c2["id"], "done", "fini avant d'avoir vu l'annulation", now=200)
        self.assertIsNone(J.poll("1", "0.36.2", self.summary, now=201)[0], "lot 3 envoyé après « Annuler »")
        self.assertIn("non envoyée", J.jobs[1]["message"])

    def test_waiting_turn_does_not_expire(self):
        J = self.q()
        J.create("collection", ["1"], [], self.summary, now=100)
        J.polls["1"] = {"at": 100 + server.QUEUED_MAX_SEC, "version": "v"}
        J.tick(100 + server.QUEUED_MAX_SEC + 10, self.summary)
        self.assertEqual(J.jobs[0]["status"], "queued", "expirée alors que l'extension attend seulement son tour")
        J.tick(100 + 3 * server.QUEUED_MAX_SEC, self.summary)
        self.assertEqual(J.jobs[0]["status"], "expired", "extension muette : doit expirer")
        J3 = self.q()
        J3.create("collection", ["2"], [], self.summary, now=100)
        J3.polls["2"] = {"at": 100 + server.QUEUED_WAIT_MAX_SEC, "version": "v"}
        J3.tick(100 + server.QUEUED_WAIT_MAX_SEC + 5, self.summary)
        self.assertEqual(J3.jobs[-1]["status"], "expired", "plafond de 3 h non appliqué")

    def test_lot_error_stops_chain(self):
        J = self.q()
        items = [{"id": f"u{i}", "wanted": 1, "keep": 0} for i in range(server.MAX_ITEMS + 1)]
        J.create("discard", ["1"], [], self.summary, now=100, payload={"1": {"items": items}})
        c, _ = J.poll("1", "0.36.2", self.summary, now=101)
        J.ack("1", c["id"], "error", "site", now=102)
        self.assertIsNone(J.poll("1", "0.36.2", self.summary, now=103)[0], "lot suivant envoyé après une erreur")
        self.assertIn("non envoyée", J.view(self.summary)["jobs"][0]["message"])

    def test_disk_job_counts_as_busy(self):
        J = self.q()
        self.disk["3"] = {"id": "3", "job": {"kind": "prices", "running": True}}  # lancé depuis la popup
        J.create("prices", ["1"], ["L"], self.summary, now=100, plan={"1": ["a"]})
        self.assertIsNone(J.poll("1", "v", self.summary, now=101)[0])

    def test_share_only_not_limited(self):
        J = self.q()
        J.create("prices", ["1", "2"], ["L"], self.summary, now=100, plan={"1": ["a"], "2": []})
        J.poll("1", "v", self.summary, now=101)
        self.assertIsNotNone(J.poll("2", "v", self.summary, now=102)[0], "partage seul retenu")

    def test_no_cooldown_after_end(self):
        """1.27.0 : plus de délai de 10 min entre deux demandes (seul filtre = rareté)."""
        J = self.q()
        jid = J.create("collection", ["1"], [], self.summary, now=100)[0]["id"]
        J.poll("1", "v", self.summary, now=101)
        J.ack("1", jid, "started", now=102)
        J.ack("1", jid, "error", "x", now=5000)
        self.assertTrue(J.create("collection", ["1"], [], self.summary, now=5001)[0]["ok"])

    def test_sent_without_ack_is_resent_then_error(self):
        """1.27.0 (échecs du 20/12) : réponse au contact perdue → renvoyée (3 envois), puis échec."""
        J = self.q()
        jid = J.create("collection", ["1"], [], self.summary, now=100)[0]["id"]
        t = 101
        for n in range(server.SENT_TRIES):
            c, _ = J.poll("1", "v", self.summary, now=t)
            self.assertEqual(c and c["id"], jid, f"envoi {n + 1} manquant")
            t += server.SENT_RETRY_SEC + 1
            J.tick(t, self.summary)
        self.assertEqual(J.jobs[0]["status"], "error")
        self.assertIn(f"{server.SENT_TRIES} envois", J.jobs[0]["message"])

    def test_running_in_poll_counts_as_ack(self):
        J = self.q()
        jid = J.create("collection", ["1"], [], self.summary, now=100)[0]["id"]
        J.poll("1", "v", self.summary, now=101)
        J.poll("1", "v", self.summary, now=150, running=jid)   # accusé perdu, mais l'extension annonce la tâche
        self.assertEqual(J.jobs[0]["status"], "started")
        J.tick(100 + 10 * server.SENT_RETRY_SEC, self.summary)
        self.assertEqual(J.jobs[0]["status"], "started", "tâche en cours renvoyée ou mise en erreur")

    def test_busy_is_requeued_for_any_kind(self):
        """Échec du 8 (20/12) : défausse refusée « occupé » (paquet en cours) → renvoyée quand le compte se libère."""
        J = self.q()
        jid = J.create("discard", ["1"], [], self.summary, now=100, payload={"1": {"items": [{"id": "u1", "wanted": 1, "keep": 0}]}})[0]["id"]
        J.poll("1", "0.36.2", self.summary, now=101)
        J.ack("1", jid, "busy", "ouverture de paquet en cours", now=102)
        self.assertEqual(J.jobs[0]["status"], "queued")
        self.assertIn("renvoyée", J.jobs[0]["message"])
        c, _ = J.poll("1", "0.36.2", self.summary, now=102 + server.BUSY_RETRY_SEC + 1)
        self.assertEqual(c["id"], jid)

    def test_queue_survives_restart(self):
        """1.27.0 (échec du 20/12 12:00) : la file survit au redémarrage du hub ; une demande envoyée sans accusé repart."""
        J = self.q()
        J.create("collection", ["1"], [], self.summary, now=100)
        J.tick(100 + server.QUEUED_MAX_SEC + 1, self.summary)
        self.assertEqual(J.jobs[0]["status"], "expired", "extension muette : doit expirer")
        now = time.time()
        J.create("collection", ["2"], [], self.summary, now=now)
        J.create("collection", ["3"], [], self.summary, now=now)
        J.poll("3", "v", self.summary, now=now + 1)   # envoyée, accusé jamais reçu
        J2 = self.q()  # simple import du module (script de diagnostic) : la file réelle n'est pas touchée
        self.assertEqual([j["status"] for j in J2.jobs[-2:]], ["queued", "sent"])
        J2.expire_on_start()   # redémarrage du serveur (main)
        self.assertEqual([j["status"] for j in J2.jobs[-2:]], ["queued", "queued"])
        self.assertEqual([j["status"] for j in self.q().jobs[-2:]], ["queued", "queued"], "file non écrite")
        self.assertFalse([f for f in os.listdir(self.dir.name) if f.endswith(".tmp")], "fichier temporaire laissé")
        self.assertIsNotNone(J2.poll("2", "v", self.summary, now=time.time())[0], "demande gardée non envoyée")
        J2.tick(time.time() + 300, self.summary)   # délai de grâce : rien n'expire juste après le redémarrage
        self.assertEqual(J2.jobs[-1]["status"], "queued")

    def test_limit_error_holds_only_that_account(self):
        """1.27.0 : la limite du site est PAR COMPTE (test du 20/12) : seul le compte qui la signale attend 15 min."""
        J = self.q()
        r = J.create("prices", ["1", "2"], ["L"], self.summary, now=100, plan={"1": ["a"], "2": ["b"]})
        J.poll("1", "v", self.summary, now=101)
        J.ack("1", r[0]["id"], "started", now=102)
        J.ack("1", r[0]["id"], "error", "Prix arrêtés : limite de requêtes du site atteinte", now=103)
        self.assertIsNotNone(J.poll("2", "v", self.summary, now=104)[0], "autre compte retenu par la limite d'un seul")
        J.create("prices", ["1"], ["L"], self.summary, now=105, plan={"1": ["c"]})
        self.assertIsNone(J.poll("1", "v", self.summary, now=106)[0])
        self.assertIn("pause", J.jobs[-1]["message"])
        self.assertIsNotNone(J.poll("1", "v", self.summary, now=103 + server.HOLD_SEC + 1)[0])

    def test_price_lots_chained_and_cancel(self):
        """1.27.0 : plus de plafond de 1 500 cartes : lots enchaînés, toutes les cartes demandées."""
        keep, server.POOL_X = server.POOL_X, 10 ** 9   # sans pool partagé (testé à part)
        self.addCleanup(setattr, server, "POOL_X", keep)
        J = self.q()
        cards = [str(i) for i in range(server.PRICE_LOT + 7)]
        r = J.create("prices", ["1"], ["C"], self.summary, now=100, plan={"1": cards})[0]
        self.assertEqual(r["requests"], len(cards))
        c, _ = J.poll("1", "v", self.summary, now=101)
        self.assertEqual(len(c["cardIds"]), server.PRICE_LOT)
        self.assertEqual(J.active_card_ids(), set(cards), "lot suivant non réservé")
        J.ack("1", r["id"], "started", now=102)
        J.ack("1", r["id"], "done", "ok", now=103)
        c2, _ = J.poll("1", "v", self.summary, now=104)
        self.assertEqual(c2["cardIds"], cards[server.PRICE_LOT:])
        self.assertEqual(c2["rarities"], ["C"])
        J.ack("1", c2["id"], "started", now=105)
        self.assertTrue(J.cancel(c2["id"]))
        self.assertEqual(J.poll("1", "v", self.summary, now=106)[1], [c2["id"]])

    def test_cancel_read_on_disk_is_cancelled(self):
        J = self.q()
        jid = J.create("collection", ["1"], [], self.summary, now=100)[0]["id"]
        J.poll("1", "v", self.summary, now=101)
        J.ack("1", jid, "started", now=102)
        self.disk["1"] = {"id": "1", "job": {"kind": "collection", "running": False, "cancel": True,
                                             "startedAt": "1970-01-01T00:01:42Z", "finishedAt": "1970-01-01T00:03:00Z"}}
        J.tick(300, self.summary)
        self.assertEqual(J.jobs[0]["status"], "cancelled")

    def test_interrupted_on_disk_is_an_error(self):
        J = self.q()
        jid = J.create("collection", ["1"], [], self.summary, now=100)[0]["id"]
        J.poll("1", "v", self.summary, now=101)
        J.ack("1", jid, "started", now=102)
        self.disk["1"] = {"id": "1", "job": {"kind": "collection", "running": False, "interrupted": True,
                                             "startedAt": "1970-01-01T00:01:42Z", "finishedAt": "1970-01-01T00:03:00Z"}}
        J.tick(300, self.summary)
        self.assertEqual(J.jobs[0]["status"], "error")


class Planner(unittest.TestCase):
    def test_one_request_per_card_across_accounts(self):
        now = 30 * 86400000
        items = {"1": [{"cardId": "a", "rarity": "L"}, {"cardId": "b", "rarity": "L"}],
                 "2": [{"cardId": "a", "rarity": "SR"}, {"cardId": "c", "rarity": "L"}, {"cardId": "d", "rarity": "C"}]}
        merged = {"c|L": {"avg": 5, "spanWeeks": 1, "fetchedAt": now - 1000}}
        plan = server.plan_price_requests(items, merged, {"L", "SR"}, now)
        allc = plan["1"] + plan["2"]
        self.assertEqual(sorted(allc), ["a", "b"])  # a une seule fois, c à jour, d hors raretés


class SevenDays(unittest.TestCase):
    """Demande du 16/12 : un prix relevé il y a moins de 7 jours n'est pas redemandé (comme l'extension 0.30.0)."""

    def test_price_fresh_7_days(self):
        d, now = 86400000, 100 * 86400000
        self.assertTrue(server.price_fresh({"avg": 5, "spanWeeks": 1, "fetchedAt": now - 6 * d}, now))
        self.assertFalse(server.price_fresh({"avg": 5, "spanWeeks": 1, "fetchedAt": now - 8 * d}, now))
        self.assertTrue(server.price_fresh({"avg": None, "spanWeeks": None, "fetchedAt": now - 6 * d}, now))

    def test_card_read_by_another_account_3_days_ago_is_skipped(self):
        d, now = 86400000, 100 * 86400000
        items = {"1": [{"cardId": "a", "rarity": "SR"}]}
        merged = {"a|L": {"avg": 5, "spanWeeks": 1, "fetchedAt": now - 3 * d}}
        self.assertEqual(server.plan_price_requests(items, merged, {"SR"}, now), {"1": []})
        merged["a|L"]["fetchedAt"] = now - 8 * d
        self.assertEqual(server.plan_price_requests(items, merged, {"SR"}, now), {"1": ["a"]})


U = lambda n: f"00000000-0000-4000-8000-{n:012d}"  # noqa: E731


def fake_store():
    st = server.Store()
    items = [
        {"id": U(1), "cardId": "a", "title": "Azur", "rarity": "C", "count": 4, "tags": [], "starred": False},
        {"id": U(2), "cardId": "b", "title": "Bêta", "rarity": "C", "count": 3, "tags": [], "starred": True},
        {"id": U(3), "cardId": "c", "title": "Gamma", "rarity": "R", "count": 2, "tags": ["garder"], "starred": False},
        {"id": U(4), "cardId": "d", "title": "Delta", "rarity": "C", "count": 2, "tags": [], "stale": True},
        {"id": U(5), "cardId": "e", "title": "Epsilon", "rarity": "SR", "count": 2, "tags": ["Rouge"]},
        {"id": U(6), "cardId": "f", "title": "Zêta", "rarity": "C", "count": 1, "tags": []},
    ]
    cards = {"id": "1", "items": items, "distinct": len(items), "excludedTags": ["Garder"], "tagOptions": ["Rouge"],
             "auctions": {"items": [{"userCardId": U(5)}]}, "settings": {}}
    st.cache["1"] = (None, {"id": "1", "job": None}, cards, "uid-1")
    st.result = {"sessions": [{"id": "1"}]}
    return st


class Discard(unittest.TestCase):
    """Défausse depuis le récap : le serveur ne laisse passer que les lignes sûres (relu pour éviter les ratés)."""

    def test_only_safe_lines(self):
        st = fake_store()
        out, rej = st.check_discard("1", [
            {"id": U(1), "wanted": 9, "keep": 1}, {"id": U(1), "wanted": 1, "keep": 0}, {"id": U(2), "wanted": 1, "keep": 0},
            {"id": U(3), "wanted": 1, "keep": 0}, {"id": U(4), "wanted": 1, "keep": 0}, {"id": U(5), "wanted": 1, "keep": 0},
            {"id": U(6), "wanted": 1, "keep": 1}, {"id": U(7), "wanted": 1, "keep": 0}, {"id": U(1)}, "x",
            {"id": U(6), "wanted": -3, "keep": 0}])
        self.assertEqual([(x["title"], x["wanted"], x["keep"]) for x in out], [("Azur", 3, 1)])
        self.assertEqual(sum(rej.values()), 10, rej)
        for k in ("favori", "étiquette exclue", "en vente", "ligne en double"):
            self.assertIn(k, rej)

    def test_tags_add_remove_filtering(self):
        st = fake_store()
        out, rej = st.check_tags("1", "add", "rouge", [U(1), U(5), U(9)])
        self.assertEqual([x["id"] for x in out], [U(1)])
        out, rej = st.check_tags("1", "remove", "ROUGE", [U(1), U(5)])
        self.assertEqual([x["id"] for x in out], [U(5)])

    def test_card_action_dry_run_pin_and_queue(self):
        d = tempfile.TemporaryDirectory()
        saved = (server.STORE, server.JOBS, server.PIN, server.list_sessions)
        try:
            server.STORE = fake_store()
            server.list_sessions = lambda: [("1", ""), ("2", "")]
            server.JOBS = server.Jobs(os.path.join(d.name, "jobs.json"))
            server.PIN = server.Secret(os.path.join(d.name, "motdepasse.hash"))
            server.PIN.ensure()
            with open(os.path.join(d.name, "mot-de-passe-initial.txt")) as fh:
                code = fh.read().strip()
            self.assertGreaterEqual(len(code), 12)
            for f in ("motdepasse.hash", "mot-de-passe-initial.txt"):
                self.assertEqual(os.stat(os.path.join(d.name, f)).st_mode & 0o777, 0o600, f)
            with open(os.path.join(d.name, "motdepasse.hash")) as fh:
                self.assertNotIn(code, fh.read(), "mot de passe gardé en clair")
            body = {"kind": "discard", "items": {"1": [{"id": U(1), "wanted": 2, "keep": 1}], "9": [{"id": U(1)}]}}
            res, http = server.card_action({**body, "dryRun": True})
            self.assertEqual((http, res["copies"], res["total"]), (200, 2, 1))
            self.assertIsNone(res["perSession"]["1"]["collectionAgeMin"], "âge inventé sans date de chargement")
            server.STORE.cache["1"][2]["collectionLoadedAt"] = time.time() * 1000 - 3 * 3600 * 1000
            res, _ = server.card_action({**body, "dryRun": True})
            self.assertIn(res["perSession"]["1"]["collectionAgeMin"], (179, 180), "âge de la collection absent (alerte > 2 h)")
            self.assertEqual(server.JOBS.jobs, [], "vérification seule mise en file")
            res, http = server.card_action({**body, "password": code + "x"})
            self.assertEqual(http, 403)
            self.assertEqual(server.JOBS.jobs, [])
            res, http = server.card_action({**body, "password": code})
            self.assertTrue(res["results"][0]["ok"], res)
            cmd, _ = server.JOBS.poll("1", "0.30.0", server.STORE.summary, now=time.time() + 1)
            self.assertEqual(cmd["kind"], "discard")
            self.assertEqual(cmd["items"][0]["wanted"], 2)
            self.assertNotIn("items", json.dumps(server.JOBS.view(server.STORE.summary)["jobs"]))
            server.JOBS.ack("1", cmd["id"], "started")
            server.JOBS.ack("1", cmd["id"], "done", "2/2")
            self.assertNotIn("items", server.JOBS.jobs[0], "liste gardée après la fin")
            # Étiquettes : pas de délai de 10 min entre deux demandes (ajout puis retrait).
            r1, _ = server.card_action({"kind": "tags", "action": "add", "tag": "Bleu", "items": {"1": [U(1)]}})
            self.assertTrue(r1["results"][0]["ok"], r1)
            c, _ = server.JOBS.poll("1", "0.30.0", server.STORE.summary)
            self.assertEqual((c["action"], c["tag"]), ("add", "Bleu"))
            server.JOBS.ack("1", c["id"], "done", "ok")
            self.assertEqual(server.card_action({"kind": "tags", "action": "remove", "tag": "Rouge", "items": {"1": [U(5)]}})[1], 403,
                             "retrait sans code PIN")
            r2, _ = server.card_action({"kind": "tags", "action": "remove", "tag": "Rouge", "items": {"1": [U(5)]}, "password": code})
            self.assertTrue(r2["results"][0]["ok"], r2)
            self.assertEqual(server.card_action({"kind": "tags", "action": "add", "tag": "x" * 41, "items": {"1": [U(1)]}})[1], 400)
            server.JOBS.cancel(r2["results"][0]["id"])
            server.JOBS.polls["1"]["version"] = "0.29.1"  # ancienne extension : ne connaît pas ces tâches
            r3, _ = server.card_action({"kind": "tags", "action": "add", "tag": "Vert", "items": {"1": [U(1)]}})
            self.assertIn("0.30.0", r3["results"][0]["reason"])
        finally:
            server.STORE, server.JOBS, server.PIN, server.list_sessions = saved
            d.cleanup()

    def test_password_lockout_and_change(self):
        with tempfile.TemporaryDirectory() as d:
            p = server.Secret(os.path.join(d, "motdepasse.hash"))
            p.set("Cheval-bleu-42")
            self.assertEqual(p.check("", now=99), "mot de passe demandé")  # vide : pas compté
            for i in range(server.PIN_MAX_FAILS):
                self.assertIn("incorrect", p.check("cheval-bleu-42", now=100 + i))
            self.assertIn("trop d'erreurs", p.check("Cheval-bleu-42", now=110), "bon mot de passe accepté pendant le blocage")
            self.assertIsNone(p.check("Cheval-bleu-42", now=100 + server.PIN_LOCK_SEC + 10))
            p.set("autre-mot-de-passe")
            self.assertIsNotNone(p.check("Cheval-bleu-42", now=2000))
            self.assertIsNone(p.check("autre-mot-de-passe", now=2001))


class ReloadRequest(unittest.TestCase):
    def test_auto_update_without_request(self):
        """1.27.0 : mise à jour automatique dès que la version diffère du dossier."""
        R = server.Reload()
        R.disk_version = staticmethod(lambda: "0.50.0")
        self.assertTrue(R.wanted("1", "0.49.3", now=100))
        self.assertFalse(R.wanted("1", "0.50.0", now=160), "déjà à jour")
        self.assertFalse(R.wanted("2", "", now=160), "version inconnue")

    def test_reload_until_version_reached_or_expired(self):
        server.AUTO_UPDATE, keep = False, server.AUTO_UPDATE
        self.addCleanup(setattr, server, "AUTO_UPDATE", keep)
        R = server.Reload()
        R.disk_version = staticmethod(lambda: "0.32.0")
        self.assertFalse(R.wanted("1", "0.31.0", now=100), "rechargement sans demande")
        R.request(["1", "2"], now=100)
        self.assertTrue(R.wanted("1", "0.31.0", now=110))
        self.assertFalse(R.wanted("1", "0.32.0", now=170), "déjà à jour")
        self.assertFalse(R.wanted("1", "0.31.0", now=171), "demande non close après la mise à jour")
        self.assertFalse(R.wanted("2", "0.31.0", now=100 + R.MAX_SEC + 1), "demande sans fin")
        self.assertEqual(R.view()["pending"], [])


class SharedKeywords(unittest.TestCase):
    """Échanges entre comptes : le mot-clé suit la carte."""

    def test_rule_keywords(self):
        raw = {"tagLog": [{"title": "Dakar", "tag": "brume", "keyword": "*Viking*"},
                          {"title": "Paris", "tag": "Non vendu", "keyword": "4 tours"},
                          {"title": "Nice", "tag": "Argile", "keyword": "récap du PC"}],
               "collection": {"items": [{"title": "Dakar", "cardId": "a", "rarity": "UR", "tags": ["Brume"]},
                                        {"title": "Paris", "cardId": "b", "rarity": "C", "tags": ["Non vendu"]},
                                        {"title": "Nice", "cardId": "c", "rarity": "C", "tags": ["Argile"]},
                                        {"title": "Dakar", "cardId": "a", "rarity": "C", "tags": []}]}}
        self.assertEqual(server.rule_keywords(raw), {"a|UR": "*Viking*"})

    def test_keyword_kept_when_rule_tag_replaced_by_hand(self):
        raw = {"tagLog": [{"title": "Arcachon", "tag": "random", "keyword": "*Viking*"},
                          {"title": "Venusberg", "tag": "random", "keyword": "*Viking*"}],
               "collection": {"items": [{"title": "Arcachon", "cardId": "a", "rarity": "C", "tags": ["trade"]},
                                        {"title": "Venusberg", "cardId": "v", "rarity": "C", "tags": []}]}}
        self.assertEqual(server.rule_keywords(raw), {"a|C": "*Viking*"}, "remplacée à la main : gardé ; plus d'étiquette : oublié")
        raw["collection"]["items"].append({"title": "Arcachon", "cardId": "a", "rarity": "SR", "tags": ["trade"]})
        self.assertEqual(server.rule_keywords(raw), {}, "rareté inconnue du journal : pas de repli si plusieurs raretés")

    def test_keyword_follows_traded_card(self):
        with tempfile.TemporaryDirectory() as d:
            K = server.Keywords(os.path.join(d, "kw.json"))
            K.update({"2": {"a|UR": "*Viking*", "x|C": "*Volcan*"}, "3": {}}, {"2": {"a|UR", "x|C"}, "3": set()})
            rev1, m = K.payload()
            self.assertEqual(m, {"a|UR": "*Viking*", "x|C": "*Volcan*"})
            # Échange : Dakar UR passe du compte 2 au compte 3 (sans étiquette chez 3) ; 2 retire l'étiquette de x.
            K.update({"2": {}, "3": {}}, {"2": {"x|C"}, "3": {"a|UR"}})
            rev2, m = K.payload()
            self.assertEqual(m, {"a|UR": "*Viking*"}, "le mot-clé doit suivre la carte, et s'effacer si l'étiquette est retirée")
            self.assertNotEqual(rev1, rev2)
            self.assertEqual(server.Keywords(os.path.join(d, "kw.json")).payload(), (rev2, m), "non gardé après redémarrage")


class KeywordTitles(unittest.TestCase):
    """17/12 : fenêtre d'échange sans identifiant de carte → mots-clés aussi par titre + rareté."""

    def test_by_title(self):
        with tempfile.TemporaryDirectory() as d:
            K = server.Keywords(os.path.join(d, "kw.json"))
            K.update({"achat": {"a|C": "*Viking*"}}, {"achat": {"a|C"}}, {"a|C": "Arcachon"})
            self.assertEqual(K.by_title(), {"Arcachon|C": "*Viking*"})
            r1 = K.rev
            K.update({"achat": {}}, {"achat": set(), "2": {"a|C"}}, {})   # échangée : titre gardé
            self.assertEqual(K.by_title(), {"Arcachon|C": "*Viking*"})
            self.assertEqual(K.rev, r1)


class KeywordGroups(unittest.TestCase):
    def test_clean_and_persist(self):
        with tempfile.TemporaryDirectory() as d:
            H = server.HubSettings(os.path.join(d, "hub.json"))
            out = H.set_groups([{"name": " Pirates ", "keywords": ["*pirate*", "*Corsaire*", "*Flibustier*", "*pirate*"]},
                                {"name": "Vide", "keywords": []}, {"name": "Doublon", "keywords": ["*Corsaire*", "*Viking*"]},
                                {"name": "x\x01y", "keywords": ["a"]}, "n'importe quoi"])
            self.assertEqual(out, [{"name": "Pirates", "keywords": ["*pirate*", "*Corsaire*", "*Flibustier*"]},
                                   {"name": "Doublon", "keywords": ["*Viking*"]}])
            self.assertEqual(server.HubSettings(os.path.join(d, "hub.json")).get()["kwGroups"], out)
            H.set_groups(out, ["g:Pirates", "k:*Volcan*", "k:*Volcan*", "x:autre", "k:"])
            self.assertEqual(server.HubSettings(os.path.join(d, "hub.json")).get()["kwHidden"], ["g:Pirates", "k:*Volcan*"])


class RulesForAll(unittest.TestCase):
    """Règles d'étiquetage modifiées pour plusieurs comptes : nom d'étiquette jamais modifié, règle vérifiée."""

    def test_rules_action(self):
        d = tempfile.TemporaryDirectory()
        saved = (server.STORE, server.JOBS, server.list_sessions)
        try:
            st = server.Store()
            for sid, tag in (("1", "cap"), ("2", "brume")):
                summ = {"id": sid, "job": {"kind": "prices", "running": True}, "tags": {"ruleList": [
                    {"i": 0, "tag": tag, "keywords": "*Viking*", "where": "both", "rarity": None, "enabled": True}]}}
                st.cache[sid] = (None, summ, {"items": []}, "uid-" + sid)
            st.result = {"sessions": []}
            server.STORE, server.JOBS = st, server.Jobs(os.path.join(d.name, "jobs.json"))
            server.list_sessions = lambda: [("1", ""), ("2", "")]
            item = lambda tag: {"i": 0, "expectTag": tag, "expectKeywords": "*Viking*", "keywords": "*Viking*,*Skalde*", "where": "title", "enabled": True, "tag": "CORSAIRE"}
            res, http = server.rules_action({"kind": "rules", "items": {"1": [item("cap")], "2": [item("autre")], "9": [item("x")]}})
            self.assertEqual(http, 200)
            self.assertEqual(res["perSession"]["2"], {"rules": 0, "rejected": 1}, "règle changée entre-temps acceptée")
            self.assertTrue(res["results"][0]["ok"], "refusée alors qu'une tâche de lecture tourne (aucune requête au site)")
            cmd, _ = server.JOBS.poll("1", "0.34.0", st.summary)
            self.assertEqual(cmd["kind"], "rules")
            self.assertEqual(cmd["items"][0]["keywords"], "*Viking*,*Skalde*")
            self.assertNotIn("tag", cmd["items"][0], "le nom de l'étiquette ne doit jamais être envoyé")
            bad = server.rules_action({"kind": "rules", "items": {"2": [dict(item("brume"), where="partout")]}})
            self.assertEqual(bad[1], 400)
        finally:
            server.STORE, server.JOBS, server.list_sessions = saved
            d.cleanup()


class PricePool(unittest.TestCase):
    """17/12 : pool de prix commun, le plus récent remplace le plus ancien, envoyé par lots. 1.30.0 :
    UN exemplaire, alimenté par les prix envoyés par les extensions, gardé dans SQLite d'un démarrage à l'autre."""

    def setUp(self):
        import pool as pricepool
        self.pp = pricepool
        self.now = time.time() * 1000
        self._pool = server.POOL
        server.POOL = pricepool.PricePool(":memory:")
        self.st = server.Store()

    def tearDown(self):
        server.POOL = self._pool

    def P(self, age_d, avg=10):
        return {"avg": avg, "count": 1, "total": 1, "spanWeeks": 1, "min": avg, "max": avg, "period": "4w",
                "fetchedAt": self.now - age_d * 86400000}

    def test_newer_price_shared_and_batched(self):
        k = lambda i: f"0000000{i}|C"
        server.pool().upsert("1", {**{k(i): self.P(1) for i in range(7)}, "000000aa|C": self.P(9)})   # aa : périmé
        server.pool().upsert("2", {k(0): self.P(0.5, avg=99)})                                    # plus récent chez 2 : gagne
        self.assertEqual(server.pool().upsert("1", {k(0): self.P(3)}), 0, "un prix plus ancien a remplacé le récent")
        self.assertEqual(server.pool().upsert("1", {"pas une clé": self.P(1), k(8): {"avg": "x", "fetchedAt": 1}}), 0, "entrée invalide acceptée")
        self.st.POOL_BATCH = 3
        got, e, s, more = {}, "", 0, True
        while more:
            d = self.st.price_delta("2", e, s)
            got.update(d["map"]); e, s, more = d["e"], d["s"], d["more"]
            self.assertLessEqual(len(d["map"]), 3)
        self.assertEqual(set(got), {k(i) for i in range(1, 7)}, "2 doit recevoir ce qu'il n'a pas, sans le périmé ni son propre prix")
        d1 = self.st.price_delta("1", "", 0)
        self.assertEqual(d1["map"][k(0)]["avg"], 99, "le prix le plus récent doit remplacer le plus ancien")
        self.assertEqual(self.st.price_delta("2", e, s)["map"], {})   # rien de neuf : rien renvoyé
        server.pool().upsert("1", {k(3): self.P(0.1, avg=42)})
        self.assertEqual(list(self.st.price_delta("2", e, s)["map"]), [k(3)])
        self.assertTrue(self.st.price_delta("2", "autre", s)["map"], "autre numérotation : on repart de zéro")

    def test_only_own_cards_and_wishes(self):
        """Décision du 20/12 : l'extension garde les prix de SES cartes et de la liste de souhaits."""
        server.pool().upsert("1", {"0000000a|C": self.P(1), "0000000b|R": self.P(1), "0000000c|L": self.P(1)})
        self.st.cache = {"2": ("sig", {}, {"items": [{"cardId": "0000000a", "rarity": "C"}]})}
        keep = server.CONTACTS.wish
        server.CONTACTS.wish = {"at": 1, "items": [{"cardId": "0000000c", "rarity": "L"}]}
        try:
            self.assertEqual(set(self.st.price_delta("2", "", 0)["map"]), {"0000000a|C", "0000000c|L"})
        finally:
            server.CONTACTS.wish = keep

    def test_kept_across_restart(self):
        with tempfile.TemporaryDirectory() as d:
            P1 = self.pp.PricePool(os.path.join(d, "hub.db"))
            P1.upsert("1", {"0000000a|C": self.P(1)})
            P2 = self.pp.PricePool(os.path.join(d, "hub.db"))
            self.assertEqual((P2.epoch, len(P2), P2.n), (P1.epoch, 1, 1), "pool ou numérotation perdus au redémarrage")
            self.assertEqual(P2.delta("2", P1.epoch, 1, lambda v: True)["map"], {}, "tout renvoyé après un redémarrage")

    def test_push_in_poll_source(self):
        src = open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "server.py"), encoding="utf-8").read()
        self.assertIn('pp = d.get("pPush")', src)
        self.assertIn('out["pPushOk"] = len(pp)', src)
        self.assertNotIn("read_live_prices", src.split("def pool_from_disk")[0], "relecture des 13 bases de prix")


class SalesByScore(unittest.TestCase):
    """Demande du 18/12 : statistiques de ventes par tranche de score vente."""

    def test_sales_of_and_stats(self):
        raw = {"salesHistory": [
            {"auctionId": "a1", "cardId": "k1", "rarity": "C", "base": 50, "status": "settled_sold", "finalPrice": 80, "endedAt": "2026-12-18T07:00:00+00:00"},
            {"auctionId": "a2", "cardId": "k2", "rarity": "R", "base": 30, "status": "settled_unsold", "finalPrice": None, "endedAt": "2026-12-18T07:05:00Z"},
            {"auctionId": "a3", "cardId": "k1", "rarity": "C", "base": 40, "status": "cancelled", "endedAt": "2026-12-18T07:06:00Z"},
            {"auctionId": "a4", "cardId": None, "rarity": "C", "base": 40, "status": "settled_sold", "finalPrice": 9, "endedAt": "2026-12-18T07:06:00Z"}],
            "salesLog": [{"auctionId": "a1", "duration_minutes": 60, "score": 72, "ok": True},
                         {"auctionId": "a2", "duration_minutes": 10, "ok": True}]}
        rows = server.sales_of(raw)
        self.assertEqual(len(rows), 2, "annulée et sans carte ignorées")
        d = [dict(zip(server.SALE_FIELDS, r)) for r in rows]
        self.assertEqual((d[0]["sold"], d[0]["price"], d[0]["dur"], d[0]["score"], d[0]["base"]), (True, 80, 60, 72, 50))
        self.assertEqual((d[1]["sold"], d[1]["price"], d[1]["dur"], d[1]["score"]), (False, None, 10, None))
        self.assertEqual(d[0]["end"], int(datetime(2026, 12, 18, 7, tzinfo=timezone.utc).timestamp() * 1000))
        st = server.Store()
        st.get = lambda force=False: None
        st.cache = {"1": ("sig", {}, {"items": []}, None, {}, [], rows)}
        st.merged_prices = lambda: {"k1|C": {"avg": 60, "count": 3, "total": 9, "spanWeeks": 4, "min": 20, "max": 90, "period": "semaine", "fetchedAt": 1}}
        out = st.sales_stats(["1", "9"])
        self.assertEqual(list(out["sessions"]), ["1"])
        self.assertEqual(list(out["prices"]), ["k1|C"], "seulement les prix connus des cartes vendues")
        self.assertEqual(out["prices"]["k1|C"][0], 60)


class SuspectAndWatch(unittest.TestCase):
    """Demande du 18/12 : prix suspects (valeur gonflée) et onglet « À surveiller » (date d'obtention)."""

    def test_suspect_thresholds_and_obtained_at(self):
        st = server.Store()
        merged = {f"c{i}|C": {"avg": i + 1} for i in range(100)}   # C : 1 à 100 W → 99e centile = 100
        merged["big|C"] = {"avg": 173832, "count": 1, "total": 2}
        st.merged_prices = lambda: merged
        rule = st.suspect_rule()
        self.assertEqual(rule["over"]["C"], 100)
        self.assertEqual((rule["mult"], rule["maxTotal"], rule["multRecent"], rule["maxRecent"]), (3, 3, 10, 2))
        self.assertIs(st.suspect_rule(), rule, "seuils recalculés sans changement de prix")
        self.assertIn("obtainedAt", server.CARD_FIELDS)
        c = server.cards_of("1", {"collection": {"items": [{"id": "u", "cardId": "k", "rarity": "L", "shiny": True, "obtainedAt": "2026-12-17T21:05:42Z"}]}})
        self.assertEqual(c["items"][0]["obtainedAt"], "2026-12-17T21:05:42Z")


class KeptCards(unittest.TestCase):
    """Demande du 19/12 : cartes gardées (mes étiquettes de règles + cartes étiquetées des contacts)."""

    def test_hub_driven_scan(self):
        d = tempfile.mkdtemp()
        c = server.Contacts(os.path.join(d, "c.json"), os.path.join(d, "cc.json"))
        c.set_config({"enabled": True, "contacts": [{"username": "Lune42", "via": "A"}]}, {"A", "3"})
        p = c.payload("A", "")
        self.assertEqual(p["jobs"], [{"u": "Lune42", "full": True, "rIdx": 0, "page": 0, "marks": {}}], "1re fois : lecture complète")
        self.assertEqual(c.payload("3", "")["jobs"], [])
        it = lambda i, t, o: {"id": i, "t": t, "r": "L", "o": o, "tags": ["x"]}
        self.assertTrue(c.report("A", "Lune42", True, [it("a", "Pétra", "2026-12-19")], {"rIdx": 0, "page": 1}, {"L": "2026-12-19"}, False))
        self.assertEqual(c.payload("A", p["rev"])["jobs"][0]["page"], 1, "avancement gardé par le hub")
        self.assertTrue(c.report("A", "Lune42", True, [it("b", "Tikal", "2026-12-01")], {"rIdx": 6, "page": 0}, {}, True))
        v = c.data["Lune42"]
        self.assertEqual(([x["t"] for x in v["items"]], v["marks"]), (["Pétra", "Tikal"], {"L": "2026-12-19"}))
        self.assertEqual(c.payload("A", "")["jobs"], [], "ensuite : rien avant 12 h (1.51.0)")
        self.assertFalse(c.report("A", "Lune42", False, [], {"rIdx": 1, "page": 0}, {}, False), "avancement sans lecture en cours : ignoré")
        v["incAt"] -= server.Contacts.INC_SEC * 1000 + 100_000
        j = c.payload("A", "")["jobs"][0]
        self.assertEqual((j["full"], j["marks"]), (False, {"L": "2026-12-19"}), "puis seulement les nouvelles, avec les repères du hub")
        self.assertTrue(c.report("A", "Lune42", False, [it("c", "Alhambra", "2026-12-20"), it("a", "Pétra", "2026-12-19")], {"rIdx": 6, "page": 0}, {"L": "2026-12-20"}, True))
        self.assertEqual(len(c.data["Lune42"]["items"]), 3, "nouvelle carte ajoutée, sans doublon")
        self.assertTrue(c.request_full("Lune42"))
        self.assertTrue(c.payload("A", "")["jobs"][0]["full"], "« Relire en entier »")

    def test_bridge_contacts_accepts_large_body(self):
        srv = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            items = [{"id": f"u{i}", "t": "Titre assez long " * 4, "r": "L", "o": "2026-12-19", "tags": ["x"]} for i in range(500)]
            body = json.dumps({"uid": "inconnu", "username": "a", "items": items, "cursor": {"rIdx": 0, "page": 10}, "done": False}).encode()
            self.assertGreater(len(body), 10000)
            req = urllib.request.Request(f"http://127.0.0.1:{srv.server_address[1]}/api/bridge/contacts", method="POST", data=body, headers={"Content-Type": "application/json", "X-WMR": "1"})
            with urllib.request.urlopen(req) as r:
                self.assertEqual(r.status, 200, "10 pages de cartes refusées par la limite de taille")
        finally:
            srv.shutdown(); srv.server_close()

    def test_reference_account_and_wishlist(self):
        d = tempfile.mkdtemp()
        c = server.Contacts(os.path.join(d, "c.json"), os.path.join(d, "cc.json"))
        c.set_config({"enabled": True, "contacts": [], "refAccounts": ["A"], "wish": {"enabled": True, "src": "A"}}, {"A", "5"})
        old_cache, old_get, old_sum = server.STORE.cache, server.STORE.get, server.STORE.summary
        summ = {"A": {"tags": {"roles": {"comète": "legend", "non vendu": "unsold", "achetée": "won"}, "ruleList": [{"tag": "Réserve", "enabled": True, "rarity": None}]}},
                "5": {"tags": {"roles": {}, "ruleList": [{"tag": "Envie", "enabled": True, "rarity": None}, {"tag": "Envie", "enabled": True, "rarity": None}, {"tag": "Haute", "enabled": True, "rarity": "L"}]}}}
        server.STORE.cache = {
            "A": ("s", {}, {"items": [{"id": "t1", "cardId": "a", "rarity": "C", "title": "Achetée chez A", "tags": ["Achetée"]},
                                      {"id": "t2", "cardId": "b", "rarity": "L", "title": "Légende A", "tags": ["Comète"]},
                                      {"id": "t3", "cardId": "c", "rarity": "R", "title": "Manuelle A", "tags": ["Perso"]}]}, None, {}, []),
            "5": ("s", {}, {"items": [{"id": "f1", "cardId": "w1", "rarity": "C", "title": "Souhait de A", "tags": []},
                                      {"id": "f2", "cardId": "w2", "rarity": "R", "title": "Déjà étiquetée", "tags": ["Envie"]}]}, None, {}, [])}
        server.STORE.get = lambda force=False: None
        server.STORE.summary = lambda sid: summ.get(sid)
        try:
            self.assertEqual(sorted(t for _, t, *_ in c.own_kept()), ["Achetée chez A", "Manuelle A"], "A : toutes ses étiquettes, Achetée comprise, sauf sa Légendaire (« Comète »)")
            self.assertTrue(c.wish_wanted("A")); self.assertFalse(c.wish_wanted("A"), "pas redemandée avant 10 min"); self.assertFalse(c.wish_wanted("5"))
            self.assertFalse(c.report_wish("5", [{"cardId": "w1"}]), "seul le compte source envoie sa liste")
            self.assertTrue(c.report_wish("A", [{"cardId": "w1", "title": "Souhait de A", "rarity": "C"}, {"cardId": "w2", "title": "Déjà étiquetée", "rarity": "R"}]))
            p = c.wish_payload("")
            self.assertEqual((p["enabled"], p["keys"], p["kw"]), (True, ["w1|C"], "souhait"), "w2 déjà gardée sur le compte 5 : pas envoyée")
            self.assertIsNone(c.wish_payload(p["rev"]))
            self.assertEqual(c.rule_tag("5"), "Envie")
            plan = c.wish_plan(["5", "A"])
            self.assertEqual(plan, {"5": {"tag": "Envie", "ids": ["f1"], "titles": ["Souhait de A (C)"]}}, "déjà étiquetée : pas reprise")
            # w2 déjà gardée (étiquetée) sur le compte 5 : plus envoyée aux extensions (une copie suffit).
            self.assertEqual(c.wish_payload("")["keys"], ["w1|C"])
            # Deux comptes possèdent w1 sans étiquette : un seul exemplaire à étiqueter.
            server.STORE.cache["A"][2]["items"].append({"id": "t9", "cardId": "w1", "rarity": "C", "title": "Souhait de A", "tags": []})
            plan = c.wish_plan(["5", "A"])
            self.assertEqual(sum(len(v["ids"]) for v in plan.values()), 1, "un seul exemplaire gardé")
            self.assertEqual(list(plan), ["A"], "la copie du compte source d'abord")
        finally:
            server.STORE.cache, server.STORE.get, server.STORE.summary = old_cache, old_get, old_sum

    def test_norm_title_like_extension(self):
        self.assertEqual(server.norm_title("Saint-Empire inca"), "saint empire inca")
        self.assertEqual(server.norm_title("Mercure (planète)"), "mercure planete")
        self.assertEqual(server.norm_title("Côte d'Émeraude (Bretagne)"), "cote d emeraude bretagne")

    def test_contacts_report_kept_payload(self):
        d = tempfile.mkdtemp()
        c = server.Contacts(os.path.join(d, "c.json"), os.path.join(d, "cc.json"))
        cfg = c.set_config({"enabled": True, "contacts": [{"username": "Ombrelle", "via": "3"}, {"username": "bad name!", "via": "3"}, {"username": "x", "via": "zz"}]}, {"3", "A"})
        self.assertEqual(cfg["contacts"], [{"username": "Ombrelle", "via": "3"}], "pseudo invalide ou compte inconnu refusés")
        self.assertEqual([j["u"] for j in c.payload("3", "")["jobs"]], ["Ombrelle"])
        self.assertEqual(c.payload("A", "")["jobs"], [], "seul le compte choisi lit le contact")
        self.assertFalse(c.report("A", "Ombrelle", True, []), "lecture d'un autre compte refusée")
        items = [{"id": "u1", "t": "Pétra", "r": "L", "s": True, "o": "2026-12-19", "tags": ["amis"]},
                 {"id": "u2", "t": "Tikal", "r": "C", "s": False, "o": "2026-12-18", "tags": ["Non vendu"]}]
        self.assertTrue(c.report("3", "OMBRELLE", True, items))
        self.assertTrue(c.report("3", "Ombrelle", False, [{"id": "u3", "t": "Alhambra", "r": "R", "tags": ["monde"]}, items[0]]))
        self.assertEqual(len(c.data["Ombrelle"]["items"]), 3, "nouvelles cartes ajoutées sans doublon")
        old_cache, old_get = server.STORE.cache, server.STORE.get
        server.STORE.cache = {"5": ("sig", {}, {"items": [{"cardId": "k1", "rarity": "C", "title": "Empire inca", "tags": ["inca"]},
                                                          {"cardId": "k2", "rarity": "C", "title": "Pas gardée", "tags": ["manuel"]},
                                                          {"cardId": "k3", "rarity": "L", "title": "007 Spectre", "tags": ["Légendaire"]}]}, None,
                                      {"k1|C": "*empire inca*", "k3|L": "rareté L"}, [])}
        server.STORE.get = lambda force=False: None
        try:
            k = c.kept()
            self.assertEqual(k["titles"], ["alhambra", "empire inca", "petra"], "Non vendu ignoré, étiquette manuelle de mes comptes ignorée")
            v = c.view({"5"})
            self.assertEqual(sorted((r["src"], r["t"]) for r in v["rows"]), [("5", "Empire inca"), ("Ombrelle", "Alhambra"), ("Ombrelle", "Pétra")])
            c.set_config({"enabled": False, "contacts": []}, {"3"})
            self.assertFalse(c.kept()["enabled"]); self.assertEqual(c.data, {}, "contact retiré : cartes oubliées")
        finally:
            server.STORE.cache, server.STORE.get = old_cache, old_get


class ReloadStagger(unittest.TestCase):
    def test_at_most_3_per_20s(self):
        r = server.Reload()
        r.disk_version = staticmethod(lambda: "9.9.9")
        r.request([str(i) for i in range(13)], now=1000)
        got = [sid for sid in map(str, range(13)) if r.wanted(sid, "1.0.0", now=1001)]
        self.assertEqual(len(got), 3, "13 rechargements d'un coup")
        self.assertEqual(sum(r.wanted(str(i), "1.0.0", now=1010) for i in range(3, 13)), 0)
        self.assertEqual(sum(r.wanted(str(i), "1.0.0", now=1022) for i in range(3, 13)), 3, "les suivants 20 s plus tard")


class LegendaryAlerts(unittest.TestCase):
    """Demande du 18/12 : alertes « légendaire mise en vente » (un compte lit le marché) et rappels du hub."""

    def test_config_payload_and_report(self):
        d = tempfile.mkdtemp()
        a = server.Alerts(os.path.join(d, "a.json"), os.path.join(d, "h.json"))
        self.assertIsNone(a.set_config({"account": "zz"}, {"6"}), "compte inconnu refusé")
        c = a.set_config({"account": "6", "enabled": True, "rules": [{"q": "  Kylian  Mbappé ", "mode": "plus"}, {"q": "kylian mbappé", "mode": "plus"},
                                                                     {"q": "", "mode": "nimporte"}, {"q": "x\ny", "mode": "leg"}]}, {"6", "A"})
        self.assertEqual(c["rules"], [{"q": "Kylian Mbappé", "mode": "plus", "exact": False}, {"q": "", "mode": "both", "exact": False}, {"q": "x y", "mode": "leg", "exact": False}], "espaces, doublon, mode inconnu, saut de ligne")
        c2 = a.set_config({"account": "6", "enabled": True, "rules": [{"q": "Venise", "mode": "plus", "exact": True}, {"q": "Venise", "mode": "plus"}, {"q": "", "mode": "plus", "exact": True}]}, {"6"})
        self.assertEqual([(r["q"], r["exact"]) for r in c2["rules"]], [("Venise", True), ("Venise", False), ("", False)], "exact gardé, jamais sur une ligne vide")
        c = a.set_config({"account": "6", "enabled": True, "rules": [{"q": "Kylian Mbappé", "mode": "plus"}]}, {"6"})
        p6 = a.payload("6", "")
        self.assertTrue(p6["enabled"]); self.assertEqual(p6["rev"], c["rev"])
        self.assertIsNone(a.payload("6", c["rev"]), "réglage déjà reçu : rien renvoyé")
        self.assertEqual(a.payload("A", ""), {"rev": "off", "enabled": False, "rules": [], "excludes": []}, "un autre compte reçoit « off »")
        # Exclusions (1.17.0) : nettoyées, envoyées au compte qui surveille, gardées si la demande ne les contient pas.
        c3 = a.set_config({"account": "6", "enabled": True, "rules": c["rules"], "excludes": [" Gaspard  Monge ", "gaspard monge", ""]}, {"6"})
        self.assertEqual(c3["excludes"], ["Gaspard Monge"])
        self.assertEqual(a.payload("6", "")["excludes"], ["Gaspard Monge"])
        self.assertEqual(a.set_config({"account": "6", "enabled": True, "rules": c["rules"]}, {"6"})["excludes"], ["Gaspard Monge"])
        c = a.set_config({"account": "6", "enabled": True, "rules": c["rules"], "excludes": []}, {"6"})
        hit = {"auctionId": "0c0c0c0c-2d2d-4e4e-8f8f-1a1a1a1a1a1a", "title": "Kylian Mbappé", "shiny": True, "base": 4000, "currentBid": None,
               "endAt": "2026-12-18T12:00:00Z", "seller": "x", "rule": "Kylian Mbappé (L+)"}
        self.assertEqual(a.report("A", [hit], {}), 0, "un autre compte ne peut pas signaler")
        self.assertEqual(a.report("6", [hit, {"auctionId": "pas-un-id"}], {"checks": 1}), 1)
        self.assertEqual(a.report("6", [{**hit, "currentBid": 4500}], {"checks": 1}), 0, "même vente : mise à jour, pas de doublon")
        v = a.view()
        self.assertEqual(len(v["hits"]), 1); self.assertEqual(v["hits"][0]["currentBid"], 4500)
        b = server.Alerts(os.path.join(d, "a.json"), os.path.join(d, "h.json"))
        self.assertEqual((b.cfg["rev"], len(b.hits)), (c["rev"], 1), "réglage et ventes gardés après redémarrage")
        b.clear_hits()
        self.assertEqual(server.Alerts(os.path.join(d, "a.json"), os.path.join(d, "h.json")).hits, [], "liste vidée")

    def test_report_writes_and_since(self):
        d = tempfile.mkdtemp()
        a = server.Alerts(os.path.join(d, "a.json"), os.path.join(d, "h.json"))
        a.set_config({"account": "6", "enabled": True, "rules": [{"q": "x", "mode": "plus"}]}, {"6"})
        h = {"auctionId": "0c0c0c0c-2d2d-4e4e-8f8f-1a1a1a1a1a1a", "title": "x", "shiny": True, "base": 10, "endAt": "2026-12-19T12:00:00Z", "rule": "x (L+)"}
        self.assertEqual(a.report("6", [h], {}), 1)
        m1 = os.path.getmtime(os.path.join(d, "h.json"))
        time.sleep(0.05)
        self.assertEqual(a.report("6", [h], {}), 0)
        self.assertEqual(os.path.getmtime(os.path.join(d, "h.json")), m1, "même vente renvoyée : fichier non réécrit")
        v = a.view()
        self.assertIn("now", v)
        self.assertEqual(a.view(v["now"] + 1)["hits"], [], "rien de nouveau depuis")
        self.assertEqual(len(a.view(0)["hits"]), 1)

    def test_snipe_requests(self):
        d = tempfile.mkdtemp()
        a = server.Alerts(os.path.join(d, "a.json"), os.path.join(d, "h.json"))
        a.set_config({"account": "6", "enabled": True, "rules": [{"q": "x", "mode": "plus"}]}, {"6"})
        aid = "0c0c0c0c-2d2d-4e4e-8f8f-1a1a1a1a1a1a"
        self.assertEqual(a.add_snipe("3", aid, 500)[1], "vente inconnue des alertes")
        a.report("6", [{"auctionId": aid, "title": "x", "shiny": True, "base": 10, "endAt": "2026-12-19T12:00:00Z", "rule": "x (L+)"}], {})
        x, err = a.add_snipe("3", aid, 500)
        self.assertIsNone(err)
        self.assertEqual(a.add_snipe("3", aid, 600)[1], "déjà demandée pour ce compte")
        self.assertEqual(a.snipes_for("6"), [], "seul le compte choisi la reçoit")
        self.assertEqual(a.snipes_for("3"), [{"id": x["id"], "auctionId": aid, "max": 500, "source": "hub"}])
        self.assertEqual(a.snipes_for("3"), [], "envoyée : pas renvoyée avant 2 min")
        self.assertFalse(a.snipe_ack("6", x["id"], True, ""), "réponse d'un autre compte ignorée")
        self.assertTrue(a.snipe_ack("3", x["id"], True, "programmée"))
        b = server.Alerts(os.path.join(d, "a.json"), os.path.join(d, "h.json"))
        self.assertEqual(b.snipes[0]["status"], "done", "gardée après redémarrage")
        a.balances["3"] = {"w": 12345, "at": 1}
        self.assertEqual(a.view()["balances"], {"3": {"w": 12345, "at": 1}}, "soldes transmis à la page")

    def test_snipe_endpoint_needs_password(self):
        srv = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            req = urllib.request.Request(f"http://127.0.0.1:{srv.server_address[1]}/api/alerts/snipe", method="POST",
                                         data=json.dumps({"session": server.list_sessions()[0][0] if server.list_sessions() else "1", "auctionId": "0c0c0c0c-2d2d-4e4e-8f8f-1a1a1a1a1a1a", "max": 10, "password": "mauvais-mot"}).encode(),
                                         headers={"Content-Type": "application/json", "X-WMR": "1"})
            with self.assertRaises(urllib.error.HTTPError) as e:
                urllib.request.urlopen(req)
            self.assertIn(e.exception.code, (400, 403), "sans le bon mot de passe : refusé")
            e.exception.close()
        finally:
            srv.shutdown(); srv.server_close()

    def test_reminders(self):
        d = tempfile.mkdtemp()
        h = server.HubSettings(os.path.join(d, "s.json"))
        h.reminder(add={"id": "dim", "at": "2026-12-20T00:00:00+01:00", "text": "Relancer la défausse"})
        h.reminder(add={"id": "bad", "at": "pas une date", "text": "x"})
        self.assertEqual([r["id"] for r in h.get()["reminders"]], ["dim"])
        h.reminder(done="dim")
        self.assertTrue(server.HubSettings(os.path.join(d, "s.json")).get()["reminders"][0]["done"])
        for i in range(60):   # 51e rappel et suivants : les plus récents gardés (avant : jetés en silence)
            h.reminder(add={"id": f"r{i}", "at": "2026-12-25T00:00:00Z", "text": f"n{i}"})
        ids = [r["id"] for r in h.get()["reminders"]]
        self.assertEqual(len(ids), 50); self.assertEqual(ids[-1], "r59")


class LdbCache(unittest.TestCase):
    def test_snappy_overlapping_copy(self):
        data = vint(10) + bytes([(1 - 1) << 2]) + b"x" + bytes([((9 - 4) << 2) | 1, 1])
        self.assertEqual(leveldb_ro.snappy(data), b"x" * 10)



class AlertLinks(unittest.TestCase):
    def test_open_button_next_to_copy(self):
        js = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "static", "app.js"), encoding="utf-8").read()
        i = js.index('label: "Lien"'); row = js[i:js.index("\n    {", i + 1)]
        self.assertIn("linkCell", row)
        cell = js[js.index("function linkCell"):js.index("\n}", js.index("function linkCell"))]
        self.assertIn("📋 Copier", cell); self.assertIn("↗ Ouvrir", cell); self.assertIn('target: "_blank"', cell); self.assertIn("noopener", cell)
        self.assertIn('label: "Lien", render: (r) => linkCell(r[5])', js)   # Ventes (1.26.3)
        srv = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "server.py"), encoding="utf-8").read()
        self.assertIn('"auctionId": s.get("auctionId")}', srv)


if __name__ == "__main__":
    unittest.main()


class BridgeShareSeparate(unittest.TestCase):
    def test_share_sent_apart_for_recent_extensions(self):
        """1.27.0 : réponse au contact légère — part des prix à part pour l'extension ≥ 0.50.0, en ligne avant."""
        src = open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "server.py"), encoding="utf-8").read()
        self.assertIn('if ver_tuple(d.get("v", "")) >= (0, 50, 0):', src)
        self.assertIn('cmd["shareSep"] = True', src)
        self.assertIn('if path == "/api/bridge/share":', src)
        self.assertLess(src.index('sid = STORE.session_of_uid(d.get("uid"))'), src.index('if path == "/api/bridge/share":'))
        self.assertIn("running=run", src)


class RequestsPerMinute(unittest.TestCase):
    def test_rpm_kept_from_poll(self):
        """1.28.0 : requêtes/min du compte (extension ≥ 0.51.0) gardées et affichées."""
        with tempfile.TemporaryDirectory() as d:
            J = server.Jobs(os.path.join(d, "jobs.json"))
            J.poll("1", "0.51.0", lambda sid: {"id": sid, "job": None}, now=100, rpm=17)
            J.poll("2", "0.51.0", lambda sid: {"id": sid, "job": None}, now=100, rpm="x")
            self.assertEqual(J.polls["1"]["rpm"], 17)
            self.assertIsNone(J.polls["2"]["rpm"])
        src = open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "static", "app.js"), encoding="utf-8").read()
        self.assertIn('label: "Req./min"', src)


class LongHistory(unittest.TestCase):
    """1.29.0 : mémoire longue SQLite — tout gardé, rien en double, ventes complétées."""

    def test_ingest_idempotent_and_sales_enriched(self):
        import history
        with tempfile.TemporaryDirectory() as d:
            H = history.History(os.path.join(d, "hub.db"))
            raw = {"soldLog": [{"at": "2026-12-20T10:00:00Z", "auctionId": "a1", "price": 75, "rarity": "R", "title": "Lune"}],
                   "discardLog": [{"at": "2026-12-20T09:00:00Z", "id": "u1", "ok": True, "rarity": "C", "title": "Ver"}],
                   "tagLog": [{"at": "2026-12-20T08:00:00Z", "title": "Ver", "tag": "brume", "keyword": "*Viking*"}],
                   "dailyStats": {"2026-12-20": {"balance": 10, "value": 5, "at": 1}},
                   "achievementsLog": [{"at": "2026-12-15T23:06:51Z", "title": "ATK", "amount": 75}]}
            H.write("raw", "3", history.rows_from_raw("3", raw))
            H.write("raw", "3", history.rows_from_raw("3", raw))   # relu deux fois : rien en double
            raw2 = {"salesHistory": [{"auctionId": "a1", "base": 60, "cardId": "c1", "endedAt": "2026-12-20T10:00:00Z", "finalPrice": 75,
                                      "rarity": "R", "status": "settled_sold", "title": "Lune"}],
                    "salesLog": [{"at": "2026-12-20T09:00:00Z", "auctionId": "a1", "base_amount": 60, "card_id": "c1", "duration_minutes": 60,
                                  "loop": True, "score": 41.5, "mkt": {"avg": 70, "count": 8}}],
                    "dailyStats": {"2026-12-20": {"balance": 99, "value": 5, "at": 2}}}
            H.write("raw", "3", history.rows_from_raw("3", raw2))
            H.write("pulls", "3", history.pull_rows("3", {1.0: {"at": "2026-12-20T07:00:00Z", "cardId": "c9", "rarity": "SR", "title": "X"}}))
            H.write("pulls", "3", history.pull_rows("3", {1.0: {"at": "2026-12-20T07:00:00Z", "cardId": "c9", "rarity": "SR", "title": "X"}}))
            n = H.counts()["tables"]
            self.assertEqual({t: n[t].get("3", 0) for t in history.TABLES},
                             {"sales": 1, "listings": 1, "pulls": 1, "discards": 1, "tags": 1, "daily": 1, "achievements": 1, "snipe_spend": 0})
            with H._conn() as c:
                row = c.execute("SELECT card_id, base, status, final_price, duration_min, score, loop, mkt_avg FROM sales").fetchone()
                self.assertEqual(row, ("c1", 60, "settled_sold", 75, 60, 41.5, 1, 70.0))
                self.assertEqual(c.execute("SELECT balance FROM daily").fetchone()[0], 99, "total du jour non mis à jour")
            H.write("raw", "3", history.rows_from_raw("3", raw))   # le vieux soldLog revient : la vente complète reste
            with H._conn() as c:
                self.assertEqual(c.execute("SELECT card_id, base FROM sales").fetchone(), ("c1", 60))

    def test_server_opens_history_only_at_start(self):
        """Importer server.py (script de diagnostic) ne crée ni n'ouvre la base."""
        self.assertIsNone(server.HISTORY)


class BodyLimits(unittest.TestCase):
    def test_poll_accepts_price_push(self):
        """1.30.1 : un contact avec 3 000 prix (≈ 0,5 Mo) ne doit pas être refusé (limite de 10 Ko avant)."""
        src = open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "server.py"), encoding="utf-8").read()
        self.assertIn('"/api/bridge/poll": 2_000_000', src)


class SyncCompare(unittest.TestCase):
    """1.31.0 : envois de l'extension comparés à la lecture du disque."""

    def test_compare(self):
        S = server.SyncCheck()
        raw = {k: None for k in server.SYNC_KEYS}
        raw.update({"state": {"a": 1}, "collection": {"items": [{"id": "x"}]}})
        S.receive("3", {"state": {"a": 1}}, False, 10)
        S.compare("3", raw)
        self.assertEqual(S.view()["equal"], 0, "comparé avant l'état complet")
        self.assertTrue(S.want_full("3"))
        self.assertFalse(S.want_full("3"), "état complet redemandé sans arrêt")
        S.receive("3", {k: raw[k] for k in server.SYNC_KEYS if k != "state"}, False, 10)   # 2e envoi : toutes les clés reçues
        self.assertIn("3", S.view()["accounts"])
        S.compare("3", raw)
        self.assertEqual((S.view()["equal"], S.view()["differ"]), (len(server.SYNC_KEYS), 0))
        raw2 = dict(raw, state={"a": 2})
        t0 = time.time()
        S.compare("3", raw2)
        self.assertEqual(S.view()["differ"], 1)
        S.diff[("3", "state")] = t0 - S.LASTING_SEC - 1   # écart qui dure
        S.compare("3", raw2)
        self.assertEqual([x["key"] for x in S.view()["lastingOpen"]], ["state"])
        S.receive("3", {"state": {"a": 2}}, False, 10)
        S.compare("3", raw2)
        self.assertEqual(S.view()["lastingOpen"], [], "écart résorbé non clos")


class SyncTrust(unittest.TestCase):
    """1.65.0 : le hub se fie aux envois quand il le peut, sinon relit le disque."""

    def full_state(self, S, sid="3", upto=None):
        raw = {k: None for k in server.SYNC_KEYS}
        raw.update({"state": {"a": 1}, "collection": {"items": [{"id": "x"}]}, "myUserId": "u3"})
        S.receive(sid, raw, True, 10, upto)
        return raw

    def test_trusted_rules(self):
        S = server.SyncCheck()
        now = time.time()
        self.assertIsNone(S.trusted("3", 111, now, "0.78.0"), "1er contrôle : processus noté, jamais de confiance d'emblée")
        raw = self.full_state(S, upto=now * 1000)
        got = S.trusted("3", 111, now, "0.78.0")
        self.assertIsNotNone(got)
        self.assertEqual(got[1]["state"], {"a": 1})
        self.assertAlmostEqual(got[2], now, delta=1)
        self.assertIsNone(S.trusted("3", None, now, "0.78.0"), "Chrome éteint : disque")
        self.assertIsNone(S.trusted("3", 111, now - S.MUTE_SEC - 5, "0.78.0"), "extension muette : disque")
        self.assertIsNone(S.trusted("3", 111, now, "0.77.0"), "extension sans repère ni envois gardés : disque")
        # Chrome relancé : valeurs oubliées, état complet redemandé
        self.full_state(S)
        self.assertIsNotNone(S.trusted("3", 111, now, "0.78.0"))
        self.assertIsNone(S.trusted("3", 222, now, "0.78.0"), "Chrome relancé : anciennes valeurs encore utilisées")
        self.assertTrue(S.want_full("3"), "Chrome relancé : état complet non redemandé")
        S.receive("3", {"state": {"a": 5}}, False, 10)   # envoi partiel : pas un état complet
        self.assertIsNone(S.trusted("3", 222, now, "0.78.0"), "envoi partiel pris pour un état complet")
        self.full_state(S)
        self.assertIsNotNone(S.trusted("3", 222, now, "0.78.0"))
        self.assertNotIn("3", [k[0] for k in S.diff])

    def test_distrust_after_lasting_gap(self):
        S = server.SyncCheck()
        now = time.time()
        S.trusted("3", 111, now, "0.78.0")
        raw = self.full_state(S)
        self.assertIsNotNone(S.trusted("3", 111, now, "0.78.0"))
        self.assertTrue(S.need_verify("3"), "1er contrôle par le disque non dû juste après l'état complet")
        raw2 = dict(raw, log=[{"m": "disque"}])
        S.compare("3", raw2)
        self.assertTrue(S.need_verify("3"), "écart ouvert : contrôle chaque minute")
        S.diff[("3", "log")] = now - S.LASTING_SEC - 1
        S.compare("3", raw2)
        self.assertIsNotNone(S.trusted("3", 111, now, "0.78.0"), "écart de 5 min : encore les envois (seulement noté)")
        S.diff[("3", "log")] = now - S.DISTRUST_SEC - 1
        S.compare("3", raw2)
        self.assertIsNone(S.trusted("3", 111, now, "0.78.0"), "écart de plus de 10 min : envois encore utilisés")
        self.assertTrue(S.want_full("3"), "écart durable : état complet non redemandé")
        S.receive("3", dict(raw2), True, 10)   # nouvel état complet, identique au disque
        S.compare("3", raw2)
        self.assertEqual(S.view()["lastingOpen"], [])
        self.assertIsNotNone(S.trusted("3", 111, now, "0.78.0"), "écart résorbé : envois non repris")
        self.assertFalse(S.need_verify("3"), "contrôle refait aussitôt alors que tout est égal")

    def test_known_at(self):
        S = server.SyncCheck()
        now = time.time()
        S.trusted("3", 111, now, "0.78.0")
        self.full_state(S, upto=(now - 100) * 1000)
        ver, _vals, up = S.trusted("3", 111, now, "0.78.0")
        self.assertAlmostEqual(up, now - 100, delta=1)
        S.poll_upto("3", (now - 10) * 1000)   # contact sans envoi en attente : rien de nouveau
        self.assertAlmostEqual(S.known_at("3", ver, up), now - 10, delta=1, msg="repère du contact ignoré")
        S.receive("3", {"state": {"a": 9}}, False, 10, now * 1000)   # nouvelles valeurs pas encore dans le tableau
        self.assertAlmostEqual(S.known_at("3", ver, up), now - 100, delta=1, msg="repère d'un envoi pas encore calculé utilisé")
        S.poll_upto("3", (now + 3600) * 1000)
        self.assertLessEqual(S.known_at("3", ver + 1, 0), time.time() + 6, "repère dans le futur accepté")
        S.note_upto("3", True)
        S.note_upto("3", "x")

    def test_store_uses_pushes(self):
        """Le tableau d'un compte servi par ses envois ne relit pas le profil (sauf contrôle) et le dit (« source »)."""
        src = open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "server.py"), encoding="utf-8").read()
        body = src[src.index("    def get(self, force=False):"):src.index("    def session_of_uid")]
        self.assertIn('pushed = SYNC.trusted(sid, ses.main_pid(sid) if ses else None, poll.get("at"), poll.get("version"))', body)
        self.assertIn('sig = ("push", pushed[0])', body)
        self.assertIn("if SYNC.need_verify(sid):", body)
        self.assertIn('s["source"] = "envois" if pushed is not None else "disque"', body)
        self.assertIn("if pushed is None:\n                        SYNC.compare(sid, raw, mt)", body)
        self.assertIn("JOBS.due_then(sid, STORE.known_at(sid))", src)
        self.assertIn('SYNC.poll_upto(sid, d.get("syncUpto"))', src)
        self.assertIn('d.get("upto") if "colResync" not in res else None', src)   # 1.67.0


class SyncFixes1661(unittest.TestCase):
    """1.66.1 (relecture du 23/12) : tâches longues, envois arrêtés, retour au disque, base IndexedDB partielle."""

    def setup(self, upto):
        S = server.SyncCheck()
        now = time.time()
        S.trusted("3", 111, now, "0.78.0")
        raw = {k: None for k in server.SYNC_KEYS}
        raw.update({"state": {"a": 1}, "log": [{"m": "a"}], "settings": {"s": 1}})
        S.receive("3", dict(raw), True, 10, upto * 1000)
        return S, raw, now

    def test_long_task_postpones(self):
        """Disque plus récent que le repère « upto » (tâche en cours) : jamais compté comme un écart."""
        S, raw, now = self.setup(time.time() - 30)
        newer = dict(raw, state={"a": 2})
        for _ in range(3):
            S.compare("3", newer, now)   # écrit après le repère
        self.assertEqual(S.view()["differ"], 0, "écart compté alors que le disque est plus récent que les envois")
        self.assertEqual(S.diff, {})
        self.assertGreaterEqual(S.view()["postponed"], 3)
        self.assertTrue(S.need_verify("3") or time.time() - S.verified["3"] < S.VERIFY_SEC, "contrôle remis sans nouvel essai prévu")
        S.verified["3"] = 0
        S.compare("3", newer, now - 60)   # disque pas plus récent que le repère : comparé
        self.assertEqual(S.view()["differ"], 1)

    def test_stale_pusher_distrusted(self):
        """Disque écrit, mais plus aucun envoi depuis 15 min : retour au disque, puis reprise au nouvel état complet."""
        S, raw, now = self.setup(time.time() - 3000)
        S.recv_at["3"] = now - S.STALE_SEC - 60
        S.compare("3", raw, now)
        self.assertIsNone(S.trusted("3", 111, now, "0.78.0"), "extension qui n'envoie plus : envois encore utilisés")
        self.assertTrue(S.want_full("3"))
        self.assertNotIn("3", S.vals, "valeurs reçues gardées après le retour au disque")
        S.receive("3", {"state": {"a": 1}}, False, 10)   # envoi partiel : pas un état complet
        self.assertNotIn("3", S.view()["accounts"], "envoi partiel pris pour un état complet après le retour au disque")
        S.receive("3", dict(raw), True, 10, now * 1000)
        S.compare("3", raw, now - 5)
        self.assertEqual(S.view()["lastingOpen"], [], "écart « (envois) » jamais clos")
        self.assertIsNotNone(S.trusted("3", 111, now, "0.78.0"))

    def test_distrust_forgets_values(self):
        S, raw, now = self.setup(time.time())
        bad = dict(raw, settings={"s": 2})
        S.compare("3", bad, now - 5)
        S.diff[("3", "settings")] = now - S.DISTRUST_SEC - 1
        S.compare("3", bad, now - 5)
        self.assertNotIn("3", S.push)
        S.receive("3", {"log": [{"m": "b"}]}, False, 10)
        self.assertFalse("3" in S.view()["accounts"], "état complet remis par un envoi partiel (défaut 3 de la relecture)")
        self.assertTrue(S.want_full("3"))

    def test_fresh_extension(self):
        """Extension repartie sans ses clés à envoyer : valeurs oubliées, état complet demandé tout de suite, pas de 2e oubli."""
        S, raw, now = self.setup(time.time())
        self.assertIsNotNone(S.trusted("3", 111, now, "0.79.1"))
        S.asked["3"] = time.time()   # demande récente : sans « fresh », pas de nouvelle demande avant 10 min
        S.fresh("3", 222)
        self.assertIsNone(S.trusted("3", 222, now, "0.79.1"), "anciennes valeurs servies après un redémarrage sans clés gardées")
        self.assertTrue(S.want_full("3"), "état complet non demandé tout de suite")
        S.receive("3", dict(raw), True, 10, now * 1000)
        self.assertIsNotNone(S.trusted("3", 222, now, "0.79.1"), "processus noté par fresh : 2e oubli à tort")
        src = open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "server.py"), encoding="utf-8").read()
        self.assertLess(src.index('if d.get("syncFresh") is True:'), src.index('if d.get("syncOk") is True and SYNC.want_full(sid):'))

    def test_idb_count_checked(self):
        """Ligne 0 : nombre de lignes vérifié ; incohérence → erreur (l'appelant garde l'ancienne valeur)."""
        import idb_ro
        orig = idb_ro.store_from_raw
        try:
            idb_ro.store_ids = (lambda f: (lambda raw: {"collection": 4}))(idb_ro.store_ids)
            idb_ro.store_from_raw = lambda raw, sid, json_like=False: {0.0: {"n": 3, "top": {"complete": True}}, "a#0": {"o": 0, "c": {"id": "a"}}, "b#0": {"o": 1, "c": {"id": "b"}}}
            with self.assertRaises(ValueError):
                idb_ro.collection_from_raw({})
            idb_ro.store_from_raw = lambda raw, sid, json_like=False: {0.0: {"n": 2, "top": {"complete": True}}, "a#0": {"o": 0, "c": {"id": "a"}}, "b#0": {"o": 1, "c": {"id": "b"}}}
            self.assertEqual(idb_ro.collection_from_raw({}), {"complete": True, "items": [{"id": "a"}, {"id": "b"}]})
        finally:
            idb_ro.store_from_raw = orig
            import importlib
            importlib.reload(idb_ro)

    def test_store_keeps_old_on_incomplete(self):
        src = open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "server.py"), encoding="utf-8").read()
        self.assertIn('raw[INCOMPLETE] = True', src)
        self.assertIn('if ("dailyStats" not in raw or raw.get(INCOMPLETE)) and old:', src)
        self.assertIn('SYNC.compare(sid, draw, mt)', src)
        self.assertIn('if draw.get(INCOMPLETE):\n                                SYNC.postpone(sid)', src)


class SyncStopped1671(unittest.TestCase):
    """1.67.1 : Chrome éteint → valeurs reçues oubliées ; plus de fausse alerte « (envois) » au rallumage."""

    def test_no_false_alarm_after_stop(self):
        S = server.SyncCheck()
        now = time.time()
        S.trusted("15", 111, now, "0.80.0")
        raw = {k: None for k in server.SYNC_KEYS}
        raw.update({"state": {"a": 1}, "log": [{"m": "a"}]})
        S.receive("15", dict(raw), True, 10, (now - 1200) * 1000)
        self.assertIsNotNone(S.trusted("15", 111, now, "0.80.0"))
        S.recv_at["15"] = now - 1200   # dernier envoi il y a 20 min, puis Chrome éteint
        self.assertIsNone(S.trusted("15", None, now, "0.80.0"), "Chrome éteint : disque")
        self.assertNotIn("15", S.push, "envois gardés après l'arrêt de Chrome")
        self.assertNotIn("15", S.view()["accounts"])
        # relecture du disque (écrit à l'arrêt puis au rallumage, plus récent que le repère) : ni écart, ni retour forcé
        S.compare("15", dict(raw, log=[{"m": "rallumage"}]), now)
        self.assertEqual(S.view()["lastingAll"], [], "fausse alerte « (envois) » après un arrêt")
        self.assertEqual(S.view()["differ"], 0)
        # rallumage : nouveau processus, état complet demandé puis confiance retrouvée
        self.assertIsNone(S.trusted("15", 222, now, "0.80.0"))
        self.assertTrue(S.want_full("15"))
        S.receive("15", dict(raw), True, 10, now * 1000)
        self.assertIsNotNone(S.trusted("15", 222, now, "0.80.0"))

    def test_stop_closes_open_gap(self):
        S = server.SyncCheck()
        now = time.time()
        S.trusted("4", 111, now, "0.80.0")
        S.receive("4", {k: None for k in server.SYNC_KEYS}, True, 10, now * 1000)
        S.stats["lasting"].append({"sid": "4", "key": "settings", "since": int(now) - 900, "end": None})
        S.trusted("4", None, now, "0.80.0")
        self.assertEqual(S.view()["lastingOpen"], [], "écart d'avant l'arrêt resté ouvert")
        S.trusted("4", None, now, "0.80.0")   # 2e appel, rien à oublier : sans effet
        self.assertEqual(len(S.view()["lastingAll"]), 1)


class SyncColDiff(unittest.TestCase):
    """1.67.0 : collection reçue par différences (extension ≥ 0.80.0)."""

    def test_apply_sequence(self):
        S = server.SyncCheck()
        top = {"complete": True, "loadedAt": 1797781731210}
        full = {"base": None, "rev": "r1", "puts": [["a#0", {"o": 0, "c": {"id": "a", "t": 1}}], ["a#1", {"o": 1, "c": {"id": "a", "t": 9}}], ["b#0", {"o": 2, "c": {"id": "b", "t": 1}}]], "dels": [], "meta": {"n": 3, "top": top}}
        col = S.apply_coldiff("A", full)
        self.assertEqual(col, {"complete": True, "loadedAt": 1797781731210, "items": [{"id": "a", "t": 1}, {"id": "a", "t": 9}, {"id": "b", "t": 1}]})
        # même empreinte que la collection envoyée entière (ordre des champs sans effet)
        self.assertEqual(server.val_hash(col), server.val_hash({"complete": True, "items": col["items"], "loadedAt": 1797781731210.0}))
        d2 = {"base": "r1", "rev": "r2", "puts": [["b#0", {"o": 2, "c": {"id": "b", "t": 2}}], ["c#0", {"o": 1.5, "c": {"id": "c"}}]], "dels": ["a#1"], "meta": {"n": 3, "top": top}}
        col2 = S.apply_coldiff("A", d2)
        self.assertEqual([x["id"] for x in col2["items"]], ["a", "c", "b"], "ordre des rangs non respecté")
        self.assertEqual(col2["items"][2]["t"], 2)
        self.assertIs(S.apply_coldiff("A", dict(d2, base="r1", rev="r3")), server.RESYNC, "base périmée acceptée")
        self.assertEqual(S.colrows["A"]["rev"], "r2", "un envoi périmé a effacé la bonne base")
        self.assertIs(S.apply_coldiff("A", {"base": "r2", "rev": "r4", "puts": [], "dels": [], "meta": None}), server.UNCHANGED, "différence vide : recalcul inutile")
        self.assertEqual(S.colrows["A"]["rev"], "r4")
        self.assertIs(S.apply_coldiff("A", {"base": "r4", "rev": "r4b", "puts": [["z#0", {"o": "x", "c": {}}]], "dels": [], "meta": None}), server.RESYNC, "ligne invalide acceptée")
        self.assertEqual(S.colrows["A"]["rev"], "r4", "ligne invalide : version gardée abîmée")
        self.assertEqual(S.view()["colFull"], 1)
        col3 = S.apply_coldiff("A", dict(full, rev="r5"))
        self.assertEqual(len(col3["items"]), 3)
        bad = {"base": "r5", "rev": "r6", "puts": [], "dels": ["a#0"], "meta": None}   # nombre de lignes incohérent
        self.assertIs(S.apply_coldiff("A", bad), server.RESYNC, "collection amputée acceptée")
        self.assertIsNone(S.apply_coldiff("A", {"base": None, "rev": "r7", "none": True}))
        self.assertIs(S.apply_coldiff("A", {"rev": 5}), server.RESYNC)

    def test_forget_drops_rows(self):
        S = server.SyncCheck()
        S.apply_coldiff("A", {"base": None, "rev": "r1", "puts": [["a#0", {"o": 0, "c": {"id": "a"}}]], "dels": [], "meta": {"n": 1, "top": {}}})
        S.fresh("A", 5)
        self.assertNotIn("A", S.colrows)
        self.assertIs(S.apply_coldiff("A", {"base": "r1", "rev": "r2", "puts": [], "dels": [], "meta": None}), server.RESYNC, "base acceptée après l'oubli du compte")

    def test_handler_wiring(self):
        src = open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "server.py"), encoding="utf-8").read()
        self.assertIn('col = SYNC.apply_coldiff(sid, d["colDiff"])', src)
        self.assertIn('res["colResync"] = True', src)
        self.assertIn('res["colOk"] = True', src)
        self.assertIn("if col is not UNCHANGED:", src)
        self.assertIn('d.get("full") is True and "colResync" not in res', src)
        self.assertIn('d.get("upto") if "colResync" not in res else None', src)
        self.assertIn('out["colDiff"] = True', src)


class SyncCanon(unittest.TestCase):
    def test_ms_float_equals_int(self):
        """1.31.1 : 1797781731210.0 (disque) = 1797781731210 (envoi) ; 1.5 reste 1.5."""
        self.assertEqual(server.val_hash({"at": 1797781731210.0, "x": [1.0, 1.5]}), server.val_hash({"at": 1797781731210, "x": [1, 1.5]}))
        self.assertNotEqual(server.val_hash({"x": 1.5}), server.val_hash({"x": 1}))


class BridgeLatencyTest(unittest.TestCase):
    def test_latency_stats(self):
        """1.32.0 (protection légère) : temps de réponse du pont mesuré, réponses > 5 s notées."""
        B = server.BridgeLatency()
        for i in range(99):
            B.add("3", 0.01)
        B.add("A", 6.0)
        v = B.view()
        self.assertEqual((v["n1h"], v["p50ms"], v["slow24h"]), (100, 10, 1))
        self.assertEqual(v["maxms"], 6000)
        src = open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "server.py"), encoding="utf-8").read()
        self.assertIn("BRIDGE_LAT.add(sid, time.time() - t0)", src)


class TrimGate(unittest.TestCase):
    def test_ready_only_when_history_and_pulls_recent(self):
        """1.34.0 : l'extension ne s'allège que si le hub a versé récemment son historique ET ses tirages."""
        import history
        with tempfile.TemporaryDirectory() as d:
            H = history.History(os.path.join(d, "hub.db"))
            self.assertFalse(H.ready("3"))
            H.write("raw", "3", history.rows_from_raw("3", {}))
            self.assertFalse(H.ready("3"), "tirages pas encore versés")
            H.write("pulls", "3", [])
            self.assertTrue(H.ready("3"))
            with H._conn() as c:
                c.execute("UPDATE meta SET v='1' WHERE k='pulls:3'")
            self.assertFalse(H.ready("3"), "versement trop ancien accepté")


class SharedPoolJobs(unittest.TestCase):
    """1.35.0 : pool partagé — lots de 50 répartis, compte qui surveille exclu, lot perdu remis en jeu."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.summary = lambda sid: {"id": sid, "job": None}
        self._ls = server.list_sessions
        server.list_sessions = lambda: [(x, "") for x in ("1", "2", "3", "4", "5", "6", "achat")]
        self.J = server.Jobs(os.path.join(self.dir.name, "jobs.json"))
        self.J.watcher = lambda: "achat"
        self.J.rarity_of = lambda sid, ids: {c: "C" for c in ids}

    def tearDown(self):
        server.list_sessions = self._ls
        self.dir.cleanup()

    def test_split_help_and_finish(self):
        J, V = self.J, "0.56.0"
        cards = [f"{i:08x}" for i in range(260)]
        r = J.create("prices", ["1"], ["C"], self.summary, now=100, plan={"1": cards})[0]
        self.assertEqual(r["requests"], 260)
        self.assertIsNone(J.poll("achat", V, self.summary, now=101)[0], "le compte qui surveille aide au pool")
        self.assertIsNone(J.poll("2", "0.55.0", self.summary, now=101)[0], "extension trop ancienne")
        lots = {}
        for sid in ("1", "2", "3", "4", "5", "6"):
            c, _ = J.poll(sid, V, self.summary, now=102)
            if c:
                lots[sid] = c
        self.assertEqual(set(lots), {"1", "2", "3", "4", "5"}, "origine + 4 comptes qui aident au plus")
        self.assertEqual(lots["1"]["kind"], "help")
        self.assertEqual(len(lots["1"]["items"]), 50)
        self.assertEqual(lots["1"]["items"][0][1], "C")
        self.assertIsNone(J.poll("2", V, self.summary, now=103)[0], "deux lots à la fois pour un compte")
        self.assertEqual(J.active_card_ids(), set(cards))
        J.ack("2", lots["2"]["id"], "error", "Prix : limite de requêtes du site atteinte", now=104)
        self.assertIsNotNone(J.poll("6", V, self.summary, now=105)[0], "place libérée non reprise")
        self.assertIsNone(J.poll("2", V, self.summary, now=106)[0], "compte en pause « limite » qui aide encore")
        J.tick(105 + server.POOL_LOT_SEC + 1, self.summary)   # lot du 3 sans nouvelle : remis en jeu
        for sid in ("1", "4", "5", "6"):
            J.ack(sid, J.jobs[0]["pool"]["out"] and next(k for k, x in J.jobs[0]["pool"]["out"].items() if x["sid"] == sid), "done", "ok", now=500) if any(x["sid"] == sid for x in J.jobs[0]["pool"]["out"].values()) else None
        t = 600
        while J.jobs[0]["status"] in server.ACTIVE and t < 5000:
            for sid in ("1", "3", "4"):
                c, _ = J.poll(sid, V, self.summary, now=t)
                if c:
                    J.ack(sid, c["id"], "done", "ok", now=t + 1)
            t += 10
        self.assertEqual(J.jobs[0]["status"], "done")
        self.assertEqual(J.jobs[0]["pool"]["done"], 260, "carte perdue ou comptée deux fois")
        self.assertEqual(J.active_card_ids(), set())

    def test_small_request_stays_on_account(self):
        r = self.J.create("prices", ["1"], ["C"], self.summary, now=100, plan={"1": ["a", "b"]})[0]
        c, _ = self.J.poll("1", "0.56.0", self.summary, now=101)
        self.assertEqual((c["kind"], c["cardIds"]), ("prices", ["a", "b"]))

    def test_cancel_pool(self):
        J = self.J
        J.create("prices", ["1"], ["C"], self.summary, now=100, plan={"1": [f"{i:08x}" for i in range(200)]})
        c, _ = J.poll("1", "0.56.0", self.summary, now=101)
        J.cancel(J.jobs[0]["id"])
        self.assertIsNone(J.poll("2", "0.56.0", self.summary, now=102)[0], "lot envoyé après « Arrêter »")
        J.ack("1", c["id"], "done", "ok", now=103)
        self.assertEqual(J.jobs[0]["status"], "cancelled")


class OnDemandSessions(unittest.TestCase):
    """1.36.0 : allumée pour ses tâches, éteinte seulement après le « oui » de l'extension."""

    def setUp(self):
        self.S = server.Sessions(["10"])
        self.running = {"10": False}
        self.S.main_pid = lambda sid: 123 if self.running.get(sid) else None
        self.calls = []
        self.S.start = lambda sid, why: (self.calls.append(("start", why)), self.running.__setitem__(sid, True), self.S.started.__setitem__(sid, self.now))
        self.S.stop = lambda sid, why: (self.calls.append(("stop", why)), self.running.__setitem__(sid, False))
        self.wake = {"autoOpen": True, "nextOpenAt": None, "auctionEnds": [], "snipeEnds": [], "dailyCollectionDue": None}
        self._summary = server.STORE.summary
        server.STORE.summary = lambda sid: {"wake": self.wake, "job": None}
        self._mem = server.mem_avail_gb
        server.mem_avail_gb = lambda: 16.0
        self._jobs = server.JOBS.jobs
        server.JOBS.jobs = []

    def tearDown(self):
        server.STORE.summary = self._summary
        server.mem_avail_gb = self._mem
        server.JOBS.jobs = self._jobs

    def test_cycle(self):
        self.now = 10_000
        self.wake["nextOpenAt"] = (self.now + 3600) * 1000
        self.S.tick(self.now)
        self.assertEqual(self.calls, [], "allumée sans raison")
        self.now += 3600 - server.WAKE_EARLY_SEC
        self.S.tick(self.now)
        self.assertEqual(self.calls[-1][0], "start")
        self.wake["nextOpenAt"] = (self.now + 1800) * 1000   # paquets ouverts, prochaine ouverture dans 30 min
        self.now += server.MIN_ON_SEC + 1
        self.S.tick(self.now)
        self.assertTrue(self.S.wants_offer("10"), "extinction pas proposée")
        self.assertEqual(self.calls[-1][0], "start", "éteinte sans le « oui » de l'extension")
        self.S.stop_ready("10", False, "enchère auto active")
        self.S.tick(self.now)
        self.assertEqual(self.calls[-1][0], "start", "éteinte malgré un « non »")
        self.S.ready["10"] = (time.time(), True, "")
        self.S.tick(self.now)
        self.assertEqual(self.calls[-1][0], "stop")

    def test_no_stop_when_task_soon_and_wake_for_auction_and_job(self):
        self.now = 50_000
        self.running["10"] = True
        self.S.started["10"] = 0
        self.wake["nextOpenAt"] = (self.now + 300) * 1000   # dans 5 min : on la garde
        self.S.tick(self.now)
        self.assertFalse(self.S.wants_offer("10"))
        self.running["10"] = False
        self.wake["nextOpenAt"] = (self.now + 5000) * 1000
        self.wake["snipeEnds"] = [(self.now + 600) * 1000]   # enchère auto dans 10 min : allumée tout de suite
        self.S.tick(self.now)
        self.assertEqual(self.calls[-1], ("start", "enchère auto"))
        self.running["10"] = False
        self.wake["snipeEnds"] = []
        server.JOBS.jobs = [{"session": "10", "status": "queued"}]
        self.S.last_start = 0
        self.S.tick(self.now + 100)
        self.assertEqual(self.calls[-1], ("start", "demande du hub"))

    def test_memory_floor(self):
        self.now = 10_000
        server.mem_avail_gb = lambda: 2.0
        self.wake["nextOpenAt"] = 1
        self.S.tick(self.now)
        self.assertEqual(self.calls, [], "démarrage sous 4 Gio libres")


class AdvisedRemoved(unittest.TestCase):
    def test_no_advised_bid_and_merged_sales(self):
        """1.37.0 (décisions du 20/12) : « Mise conseillée » retirée, « Ventes réc. / tot. » fusionnées dans Cartes."""
        base = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        app = open(os.path.join(base, "static", "app.js"), encoding="utf-8").read()
        html = open(os.path.join(base, "static", "index.html"), encoding="utf-8").read()
        self.assertNotIn("Mise conseillée\"", app)
        self.assertNotIn("r.advice", app)
        self.assertNotIn('value="expected"', html)
        self.assertIn('"Ventes réc. / tot.", "Score vente", "Prix du"', app)


class AdminPart(unittest.TestCase):
    """1.38.0 : partie Administration."""

    def test_admin_actions_need_password_and_watcher_stays_on(self):
        keep_pin, keep_ls, keep_hub = server.PIN.check, server.list_sessions, server.HUB
        with tempfile.TemporaryDirectory() as d:
            server.HUB = server.HubSettings(os.path.join(d, "hub-settings.json"))
            server.list_sessions = lambda: [("10", ""), ("achat", "")]
            S, keep_s = server.SESSIONS, server.SESSIONS.on_demand
            try:
                server.PIN.check = lambda given: None if given == "bon" else "mot de passe incorrect"
                self.assertEqual(server.admin_action({"action": "ondemand", "sid": "10", "value": True, "password": "x"})[1], 403)
                self.assertEqual(server.admin_action({"action": "ondemand", "sid": "10", "value": True, "password": "bon"})[1], 200)
                self.assertIn("10", S.on_demand)
                self.assertEqual(server.HUB.admin()["onDemand"], ["10"], "réglage non gardé")
                keep_w = server.JOBS.watcher
                server.JOBS.watcher = lambda: "achat"
                self.assertEqual(server.admin_action({"action": "ondemand", "sid": "achat", "value": True, "password": "bon"})[1], 409)
                server.JOBS.watcher = keep_w
                self.assertEqual(server.admin_action({"action": "poolHelpers", "value": 8, "password": "bon"})[1], 200)
                self.assertEqual(server.HUB.admin()["poolHelpers"], 8)
            finally:
                server.PIN.check, server.list_sessions, server.HUB = keep_pin, keep_ls, keep_hub
                S.on_demand = keep_s

    def test_manual_stop_waits_for_extension(self):
        S = server.Sessions([])
        running = {"7": True}
        S.main_pid = lambda sid: 1 if running.get(sid) else None
        stops = []
        S.stop = lambda sid, why: (stops.append(sid), running.__setitem__(sid, False))
        S.event = lambda sid, what: None
        self.assertIsNone(S.manual("7", "stop"))
        S.tick(1000)
        self.assertEqual(stops, [], "éteinte sans l'accord de l'extension")
        self.assertTrue(S.wants_offer("7"))
        S.stop_ready("7", True, "")
        S.tick(time.time())
        self.assertEqual(stops, ["7"])
        self.assertEqual(S.manual("7", "stop"), "déjà éteinte")


class SalesAnalysis(unittest.TestCase):
    def test_analysis(self):
        """1.39.0 : taux de vente par rareté, tour (un invendu revient), compte ; jamais vendu."""
        import history
        from datetime import datetime, timezone
        with tempfile.TemporaryDirectory() as d:
            H = history.History(os.path.join(d, "hub.db"))
            sh = []
            for i in range(3):   # même carte : 2 invendus puis vendue au 3e tour
                sh.append({"auctionId": f"a{i}", "cardId": "c1", "title": "Lune", "rarity": "R", "base": 10, "endedAt": f"2026-12-20T0{i}:00:00Z",
                           "status": "settled_sold" if i == 2 else "settled_unsold", "finalPrice": 12 if i == 2 else None})
            for i in range(3):
                sh.append({"auctionId": f"b{i}", "cardId": "c2", "title": "Ver", "rarity": "C", "base": 5, "endedAt": f"2026-12-20T1{i}:00:00Z", "status": "settled_unsold"})
            H.write("raw", "3", history.rows_from_raw("3", {"salesHistory": sh}))
            a = H.sales_analysis(30, lambda c, r: 10, now=datetime(2026, 12, 21, tzinfo=timezone.utc))
            self.assertEqual((a["listings"], a["sold"], a["w"]), (6, 1, 12))
            self.assertEqual({r["key"]: r["n"] for r in a["tour"]}, {"1": 2, "2": 2, "3": 2})
            self.assertEqual([r["rate"] for r in a["tour"] if r["key"] == "3"], [50.0])
            self.assertEqual([x["title"] for x in a["never"]], ["Ver"])
            self.assertEqual(a["account"][0]["key"], "3")


class OnlyTagFilter(unittest.TestCase):
    def test_only_tag_ui(self):
        """1.40.0 : voir seulement les cartes d'une étiquette ou d'une règle (Collections)."""
        base = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        app = open(os.path.join(base, "static", "app.js"), encoding="utf-8").read()
        self.assertIn("if (ONLY_TAGS && !(r.tags || []).some((x) => ONLY_TAGS.has(String(x).toLowerCase()))) continue;", app)
        self.assertIn("excludedTags: ONLY_TAGS ? [] : [...excludedTags()]", app)
        self.assertIn("👁 Voir ses cartes", app)
        self.assertIn('id="onlyTag"', open(os.path.join(base, "static", "index.html"), encoding="utf-8").read())


class AutoBuyEngine(unittest.TestCase):
    """1.41.0 : achat automatique des L / L+ trouvées par les alertes."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.keep = (server.ALERTS, server.STORE.cache, server.STORE.summary, server.JOBS.polls, server.HUB, server.list_sessions)
        server.ALERTS = server.Alerts(os.path.join(self.dir.name, "alerts.json"), os.path.join(self.dir.name, "hits.json"))
        server.HUB = server.HubSettings(os.path.join(self.dir.name, "hub-settings.json"))
        server.HUB.set_admin(buyers=["A", "achat"])   # aucun acheteur par défaut
        server.list_sessions = lambda: [("A", ""), ("achat", ""), ("3", "")]
        server.JOBS.polls = {"A": {"version": "0.60.0"}, "achat": {"version": "0.60.0"}}
        server.ALERTS.balances = {"A": {"w": 50000}, "achat": {"w": 30000}}
        server.STORE.cache = {"A": ("s", {}, {"items": [{"title": "Alhambra", "rarity": "L", "shiny": False}]}), "achat": ("s", {}, {"items": []})}
        self.snipes = {"A": [], "achat": []}
        server.STORE.summary = lambda sid: {"snipesRecent": self.snipes.get(sid, [])}
        server.ALERTS.cfg["rules"] = server.Alerts.clean_rules([{"q": "Tikal", "mode": "both", "exact": True, "buy": True, "max": 20000},
                                                               {"q": "Alhambra", "mode": "both", "exact": True, "buy": True, "max": 20000},
                                                               {"q": "Angkor", "mode": "plus"}])
        self.A = server.AutoBuy(os.path.join(self.dir.name, "ab.json"))

    def tearDown(self):
        server.ALERTS, server.STORE.cache, server.STORE.summary, server.JOBS.polls, server.HUB, server.list_sessions = self.keep
        self.dir.cleanup()

    def hit(self, aid, title, mins, bid=None, shiny=False):
        end = datetime.fromtimestamp(time.time() + mins * 60, timezone.utc).isoformat()
        h = {"auctionId": aid, "title": title, "shiny": shiny, "rarity": "L", "base": 100, "currentBid": bid, "endAt": end,
             "rule": server.alert_rule_label({"q": title, "mode": "both" if title != "Angkor" else "plus", "exact": title != "Angkor"}), "foundAt": 1}
        server.ALERTS.hits.append(h)
        return h

    def test_flow(self):
        a1 = "11111111-1111-1111-1111-111111111111"
        a2 = "22222222-2222-2222-2222-222222222222"
        a3 = "33333333-3333-3333-3333-333333333333"
        self.hit(a1, "Tikal", 30)
        self.hit(a2, "Tikal", 60)
        self.hit(a3, "Alhambra", 30)
        self.hit("44444444-4444-4444-4444-444444444444", "Angkor", 30, shiny=True)   # alerte seule
        self.A.tick()
        st = {x["auctionId"]: x for x in self.A.items}
        self.assertEqual(st[a1]["status"], "programmed", "1re vente de Tikal non programmée")
        self.assertNotIn(a2, st, "deux enchères à la fois pour la même carte")
        self.assertEqual(st[a3]["status"], "skipped", "carte déjà possédée achetée")
        self.assertEqual(len(self.A.items), 2, "carte en « alerte seule » achetée")
        sn = next(x for x in server.ALERTS.snipes if x["auctionId"] == a1)
        self.assertEqual((sn["max"], sn["source"]), (20000, "hub-auto"))
        buyer = st[a1]["buyer"]
        self.snipes[buyer] = [{"auctionId": a1, "status": "stopped", "wins": 0, "result": "surenchérie"}]
        st[a1]["endAt"] = datetime.fromtimestamp(time.time() - 60, timezone.utc).isoformat()
        self.A.tick()
        st = {x["auctionId"]: x for x in self.A.items}
        self.assertEqual(st[a1]["status"], "lost")
        self.assertEqual(st[a2]["status"], "programmed", "vente suivante non programmée après une perte")
        self.snipes[st[a2]["buyer"]] = [{"auctionId": a2, "status": "done", "wins": 1, "lastBid": 15000}]
        self.A.tick()
        self.assertEqual({x["auctionId"]: x for x in self.A.items}[a2]["status"], "won")

    def test_funds_and_price(self):
        server.ALERTS.balances = {"A": {"w": 10000}, "achat": {"w": 5000}}
        self.hit("55555555-5555-5555-5555-555555555555", "Tikal", 30)
        self.A.tick()
        self.assertIn("fonds", self.A.items[-1]["message"])
        server.ALERTS.balances = {"A": {"w": 90000}}
        self.hit("66666666-6666-6666-6666-666666666666", "Tikal", 40, bid=25000)
        self.A.tick()
        self.assertIn("max", self.A.items[-1]["message"])

    def test_password_needed_to_change_autobuy(self):
        src = open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "server.py"), encoding="utf-8").read()
        self.assertIn('return self.json_out({"error": f"achat auto : {err}", "password": True}, 403)', src)
        self.assertEqual(server.Alerts.clean_rules([{"q": "", "mode": "both", "buy": True, "max": 5}])[0].get("buy"), None, "achat auto de « toutes les L »")
        self.assertEqual(server.Alerts.clean_rules([{"q": "Tikal", "mode": "both", "buy": True, "max": 5}])[0].get("buy"), None, "achat auto sans titre exact")

    def test_uncertain_blocks_card(self):
        """1.43.0 : erreur après une mise = issue inconnue → carte bloquée, la vente suivante n'est pas achetée."""
        a1, a2 = "77777777-7777-7777-7777-777777777777", "88888888-8888-8888-8888-888888888888"
        self.hit(a1, "Tikal", 30)
        self.hit(a2, "Tikal", 60)
        self.A.tick()
        x = next(i for i in self.A.items if i["auctionId"] == a1)
        self.snipes[x["buyer"]] = [{"auctionId": a1, "status": "error", "wins": 0, "result": "erreur", "lastBid": 15000}]
        self.A.tick()
        self.assertEqual(x["status"], "uncertain")
        self.assertFalse(any(i["auctionId"] == a2 for i in self.A.items), "vente suivante achetée malgré une issue inconnue")


class AddAccountTool(unittest.TestCase):
    def test_add_account(self):
        """1.42.0 : profil, raccourci, icône, rôle acheteur, session ouverte ; nom vérifié ; pas de doublon."""
        with tempfile.TemporaryDirectory() as d:
            keep = (server.BASE, server.APPS_DIR, server.ICONS_DIR, server.HUB, server.SESSIONS.start)
            started = []
            try:
                server.BASE = os.path.join(d, "inst"); os.makedirs(server.BASE)
                server.APPS_DIR = os.path.join(d, "apps"); server.ICONS_DIR = os.path.join(d, "icons")
                server.HUB = server.HubSettings(os.path.join(d, "hub-settings.json"))
                server.SESSIONS.start = lambda sid, why: started.append(sid)
                self.assertIsNotNone(server.add_account("Admin!", "buyer")[1], "nom invalide accepté")
                self.assertIsNotNone(server.add_account("nom-trop-long!", "buyer")[1])
                x, err = server.add_account("admin", "buyer")
                self.assertIsNone(err)
                self.assertTrue(os.path.isdir(os.path.join(server.BASE, "instance-admin")))
                desk = open(os.path.join(server.APPS_DIR, "chrome-instance-admin.desktop"), encoding="utf-8").read()
                self.assertIn("Exec=", desk); self.assertIn(" admin\n", desk)
                self.assertIn("admin", server.HUB.admin()["buyers"])
                self.assertIn("Icon=chrome-instance-admin-v2", desk)
                self.assertTrue(os.path.isfile(os.path.join(server.ICONS_DIR, "chrome-instance-admin-v2.png")), "icône absente")
                self.assertEqual(started, ["admin"])
                self.assertEqual(server.add_account("admin", "buyer")[1], "ce compte existe déjà")
                x, err = server.add_account("012", "numbered")
                self.assertEqual(x["name"], "12")
                self.assertNotIn("12", server.HUB.admin()["buyers"])
                self.assertEqual([p["name"] for p in server.pending_accounts()], ["12", "admin"])
                x, err = server.add_account("m", "buyer")
                self.assertEqual((x["name"], err), ("M", None), "compte d'une majuscule refusé")
                prefs = json.load(open(os.path.join(server.BASE, "instance-M", "Default", "Preferences")))
                self.assertIs(prefs["safebrowsing"]["enabled"], False, "Safe Browsing actif sur un nouveau compte")
                self.assertIn("M", server.HUB.admin()["buyers"])
                self.assertEqual(server.add_account("m", "buyer")[1], "ce compte existe déjà", "M recréé")
            finally:
                server.BASE, server.APPS_DIR, server.ICONS_DIR, server.HUB, server.SESSIONS.start = keep


class FreshReviewFixes(unittest.TestCase):
    """1.44.0 : corrections de la relecture neuve."""

    def test_stopped_after_bid_is_uncertain(self):
        t = AutoBuyEngine("test_flow")
        t.setUp()
        try:
            a1, a2 = "99999999-9999-9999-9999-999999999999", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
            t.hit(a1, "Tikal", 30); t.hit(a2, "Tikal", 60)
            t.A.tick()
            x = next(i for i in t.A.items if i["auctionId"] == a1)
            t.snipes[x["buyer"]] = [{"auctionId": a1, "status": "stopped", "wins": 0, "result": "remplacée", "lastBid": 9000}]
            t.A.tick()
            self.assertEqual(x["status"], "uncertain")
            self.assertFalse(any(i["auctionId"] == a2 for i in t.A.items), "2e achat après une enchère arrêtée après mise")
        finally:
            t.tearDown()

    def test_new_card_gets_pool_price(self):
        import pool as pricepool
        keep = server.POOL
        server.POOL = pricepool.PricePool(":memory:")
        try:
            st = server.Store()
            now = time.time() * 1000
            P = {"avg": 5, "count": 1, "total": 1, "spanWeeks": 1, "min": 5, "max": 5, "period": "4w", "fetchedAt": now}
            server.pool().upsert("1", {"0000000a|C": P, "0000000b|C": P})
            st.cache = {"2": ("s1", {}, {"items": [{"cardId": "0000000a", "rarity": "C"}]})}
            d = st.price_delta("2", "", 0)
            self.assertEqual(set(d["map"]), {"0000000a|C"})
            d = st.price_delta("2", d["e"], d["s"])
            self.assertEqual(d["map"], {})
            st.cache = {"2": ("s2", {}, {"items": [{"cardId": "0000000a", "rarity": "C"}, {"cardId": "0000000b", "rarity": "C"}]})}   # tirée
            self.assertEqual(set(st.price_delta("2", d["e"], d["s"])["map"]), {"0000000b|C"}, "prix déjà connu jamais livré à la nouvelle carte")
        finally:
            server.POOL = keep

    def test_pool_cancel_and_poisoned_lot(self):
        with tempfile.TemporaryDirectory() as d:
            ls = server.list_sessions
            server.list_sessions = lambda: [(x, "") for x in ("1", "2")]
            try:
                summ = lambda sid: {"id": sid, "job": None}
                J = server.Jobs(os.path.join(d, "jobs.json"))
                J.rarity_of = lambda sid, ids: {}
                J.create("prices", ["1"], ["C"], summ, now=100, plan={"1": [f"{i:08x}" for i in range(150)]})
                c, _ = J.poll("1", "0.56.0", summ, now=101)
                for t in (102, 103):   # même lot en échec deux fois → abandonné
                    J.ack("1", c["id"], "error", "Pool de prix : 3 échecs de suite (500)", now=t)
                    c2, _ = J.poll("1", "0.56.0", summ, now=t + 0.5)
                    if t == 102:
                        self.assertEqual(c2["items"], c["items"], "lot en échec non retenté une fois")
                        c = c2
                self.assertNotEqual(c2["items"], c["items"], "lot empoisonné renvoyé sans fin")
                J.cancel(J.jobs[0]["id"])
                J.tick(102 + server.POOL_LOT_SEC + 10, summ)   # le lot en cours se perd : demande close
                self.assertEqual(J.jobs[0]["status"], "cancelled")
                J.create("prices", ["2"], ["C"], summ, now=1000, plan={"2": [f"{i:08x}" for i in range(150)]})
                J.tick(1000 + server.QUEUED_WAIT_MAX_SEC + 5, summ)
                self.assertEqual(J.jobs[-1]["status"], "error", "demande en pool jamais prise mais jamais close")
            finally:
                server.list_sessions = ls


class Requests21Dec(unittest.TestCase):
    """1.47.0 (demandes du 21/12) : son du site, politique de vente, cartes suspectes après 5 invendus."""

    def test_admin_actions_and_unsold(self):
        import history
        keep = (server.PIN.check, server.list_sessions, server.HUB)
        with tempfile.TemporaryDirectory() as d:
            try:
                server.PIN.check = lambda given: None
                server.list_sessions = lambda: [("12", ""), ("13", "")]
                server.HUB = server.HubSettings(os.path.join(d, "hs.json"))
                self.assertEqual(server.admin_action({"action": "siteSound", "value": "off"})[1], 200)
                self.assertEqual(server.HUB.admin()["siteSound"], "off")
                self.assertEqual(server.admin_action({"action": "siteHoliday", "value": "off"})[1], 200)   # 1.63.0 : thème des fêtes
                self.assertEqual(server.HUB.admin()["siteHoliday"], "off")
                self.assertEqual(server.admin_action({"action": "siteHoliday", "value": "peut-être"})[1], 400)
                r, code = server.admin_action({"action": "sellPolicy", "targets": ["12", "99"], "start": True,
                                               "params": {"startPct": 90, "duration": 180, "toursByRarity": {"C": 1}}})
                self.assertEqual(code, 200)
                pol = server.HUB.admin()["sellPolicy"]
                self.assertEqual((pol["targets"], pol["start"], pol["params"]["startPct"], pol["params"]["duration"], pol["params"]["toursByRarity"]["C"],
                                  pol["params"]["toursByRarity"]["UR"]), (["12"], True, 90, 180, 1, 5))
            finally:
                server.PIN.check, server.list_sessions, server.HUB = keep
            H = history.History(os.path.join(d, "h.db"))
            sh = [{"auctionId": f"a{i}", "cardId": "c1", "rarity": "C", "endedAt": f"2026-12-2{i % 10}T00:00:00Z", "status": "settled_unsold"} for i in range(5)]
            sh.append({"auctionId": "s", "cardId": "c2", "rarity": "C", "endedAt": "2026-12-25T00:00:00Z", "status": "settled_sold", "finalPrice": 3})
            sh += [{"auctionId": f"b{i}", "cardId": "c2", "rarity": "C", "endedAt": f"2026-12-2{i}T00:00:00Z", "status": "settled_unsold"} for i in range(5)]   # avant la vente
            H.write("raw", "12", history.rows_from_raw("12", {"salesHistory": sh}))
            self.assertEqual(H.unsold_streaks(5), {"12": {"c1|C": 5}}, "invendus comptés avant la dernière vente")


class AutoTrades(unittest.TestCase):
    """1.48.0 (demande du 21/12) : échange automatique donneurs → receveur."""

    def test_counterpart_rule(self):
        T = server.Trades
        mk = lambda r, n: [{"id": f"{r}{i}", "rarity": r} for i in range(n)]
        st = {"UR": mk("UR", 3), "SR": mk("SR", 5)}
        self.assertEqual([c["rarity"] for c in T.counterpart("UR", st)], ["UR", "UR"])
        self.assertEqual([c["rarity"] for c in T.counterpart("UR", st)], ["UR", "SR", "SR"], "1 de même rareté + 2 d'en dessous")
        self.assertEqual([c["rarity"] for c in T.counterpart("UR", st)], ["SR", "SR", "SR"], "3 d'en dessous")
        self.assertEqual(T.counterpart("UR", st), [], "rien de disponible")
        self.assertEqual(T.counterpart("C", {"C": []}), [])

    def test_flow(self):
        keep = (server.STORE.cache, server.STORE.summary, server.HUB, server.JOBS, server.ALERTS.balances, server.list_sessions)
        with tempfile.TemporaryDirectory() as d:
            try:
                server.HUB = server.HubSettings(os.path.join(d, "hs.json"))
                server.HUB.set_admin(trade={"enabled": True, "donors": ["12"], "receiver": "M", "triggerMin": 10, "triggerMax": 10})
                server.list_sessions = lambda: [("12", ""), ("M", "")]
                server.JOBS = server.Jobs(os.path.join(d, "jobs.json"))
                server.JOBS.polls = {"12": {"version": "0.65.0", "at": time.time()}, "M": {"version": "0.65.0", "at": time.time()}}
                U12, UP = "11111111-1111-1111-1111-111111111111", "22222222-2222-2222-2222-222222222222"
                cid = lambda i: f"{i:08x}-0000-0000-0000-000000000000"
                donor = [{"id": cid(i), "cardId": cid(100 + i), "rarity": "R", "title": f"t{i}", "tags": ["brume"], "count": 1} for i in range(10)]
                donor.append({"id": cid(50), "cardId": cid(150), "rarity": "R", "tags": ["Non vendu"], "count": 1})
                recv = [{"id": cid(200 + i), "cardId": cid(300 + i), "rarity": "R", "tags": [], "count": 1} for i in range(25)]
                server.STORE.cache = {"12": ("s", {}, {"items": donor, "auctions": {"items": []}}, U12),
                                      "M": ("s", {}, {"items": recv, "auctions": {"items": []}, "collectionLoadedAt": 0}, UP)}
                roles = {"brume": "rule", "non vendu": "unsold"}
                server.STORE.summary = lambda sid: {"id": sid, "job": None, "tags": {"roles": roles}, "auto": {}}
                server.ALERTS.balances = {"12": {"w": 300}}
                T = server.Trades(os.path.join(d, "trades.json"))
                T.tick()
                t = T.items[0]
                self.assertEqual((len(t["give"]), len(t["take"])), (10, 20), "toutes les cartes étiquetées (10) contre le double")
                self.assertNotIn(cid(50), [g["userCardId"] for g in t["give"]], "« Non vendu » envoyée")
                T.tick()
                j = server.JOBS.jobs[-1]
                self.assertEqual((j["kind"], j["session"], j["trade"]["recipientId"]), ("tradeSend", "12", UP))
                server.JOBS.ack("12", j["id"], "started"); server.JOBS.ack("12", j["id"], "error", "Échange : blocage du site (429 )")
                T.tick()
                self.assertEqual(t["status"], "blocked")
                T.step(t, T.cfg(), time.time() + server.TRADE_RETRY_SEC + 1)   # nouvel essai 1 h plus tard
                j = server.JOBS.jobs[-1]
                server.JOBS.ack("12", j["id"], "started"); server.JOBS.ack("12", j["id"], "done", f"trade:{cid(999)};w:200;give:10;take:20")
                T.tick(); T.tick()
                j = server.JOBS.jobs[-1]
                self.assertEqual((t["status"], j["kind"], j["session"], j["trade"]["tradeId"], j["trade"]["initiatorId"], j["trade"]["tag"]), ("sent", "tradeAccept", "M", cid(999), U12, "brume"))
                server.JOBS.ack("M", j["id"], "started"); server.JOBS.ack("M", j["id"], "done", f"accepted:{cid(999)}")
                T.tick(); T.tick()
                self.assertEqual(server.JOBS.jobs[-1]["kind"], "collection")
                server.JOBS.ack("M", server.JOBS.jobs[-1]["id"], "started"); server.JOBS.ack("M", server.JOBS.jobs[-1]["id"], "done", "ok")
                recv += [{"id": cid(400 + i), "cardId": cid(100 + i), "rarity": "R", "tags": [], "count": 1} for i in range(10)]   # cartes reçues
                server.STORE.cache["M"][2]["collectionLoadedAt"] = (time.time() + 5) * 1000
                T.tick(); T.tick()
                j = server.JOBS.jobs[-1]
                self.assertEqual((j["kind"], j["tag"], len(j["items"])), ("tags", "brume", 10), "cartes reçues non étiquetées")
                server.JOBS.ack("M", j["id"], "started"); server.JOBS.ack("M", j["id"], "done", "ok")
                T.tick(); T.tick()   # 1.55.0 : relecture chez le donneur — extension trop ancienne : attendue 2 h, puis terminé
                self.assertEqual(t["status"], "receiving", "mise à jour de l'extension du donneur pas attendue")
                T.step(t, T.cfg(), time.time() + 3 * 3600)
                self.assertEqual(t["status"], "done")
            finally:
                server.STORE.cache, server.STORE.summary, server.HUB, server.JOBS, server.ALERTS.balances, server.list_sessions = keep


class TradeGroups(unittest.TestCase):
    def test_groups(self):
        """1.49.0 : plusieurs groupes distincts donneurs → receveur ; un receveur ne peut pas être donneur."""
        keep = (server.HUB, server.PIN.check, server.list_sessions)
        with tempfile.TemporaryDirectory() as d:
            try:
                server.HUB = server.HubSettings(os.path.join(d, "hs.json"))
                server.PIN.check = lambda g: None
                server.list_sessions = lambda: [(x, "") for x in ("12", "13", "14", "M", "Q")]
                c = server.Trades.cfg()
                self.assertEqual(c["groups"], [], "aucun groupe par défaut")
                self.assertEqual(server.admin_action({"action": "trade", "assign": {"12": "M", "13": "M", "14": "Q"}})[1], 200)
                c = server.Trades.cfg()
                self.assertEqual(c["groups"], [{"receiver": "M", "donors": ["12", "13"]}, {"receiver": "Q", "donors": ["14"]}])
                r, code = server.admin_action({"action": "trade", "assign": {"12": "M", "M": "Q"}})
                self.assertEqual(code, 409, "receveur aussi donneur accepté")
            finally:
                server.HUB, server.PIN.check, server.list_sessions = keep


class Requests22Dec(unittest.TestCase):
    """1.51.0 (demandes du 21/12 au soir)."""

    def test_static(self):
        base = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        html = open(os.path.join(base, "static", "index.html"), encoding="utf-8").read()
        js = open(os.path.join(base, "static", "app.js"), encoding="utf-8").read()
        for x in ('id="tagsPerToggle"', 'id="tagsPerHint"', 'id="swBox"', 'id="wQuick"', 'id="abGo"', 'id="abTitle"', 'id="adminBulkGo"', 'data-apick="recent"'):
            self.assertIn(x, html)
        self.assertNotIn('label: "Règles actives"', js, "colonne Règles actives")
        self.assertNotIn('{ label: "HubMasters", num: true }', js, "colonne HubMasters")
        self.assertNotIn("r.q && r.exact && !r.buy", js, "achat auto limité aux cartes déjà suivies en titre exact")
        self.assertIn('tradeSend: "échange (envoi)"', js, "« undefined : en attente » pour les échanges")
        self.assertIn('tradeReceive: "échange (cartes reçues)"', js)
        src = open(os.path.join(base, "server.py"), encoding="utf-8").read()
        self.assertGreaterEqual(src.count('("tradeSend", "tradeAccept", "tradeReceive")'), 2, "paramètres d'échange non envoyés pour tradeReceive")
        self.assertIn("HUB_PW", js)
        self.assertNotIn('onclick: () => { $("wTagName").value = x; }', js, "clic sur une étiquette recopie son nom (1.56.2)")
        self.assertIn('dataset.popup = "1"', js)
        self.assertIn('`${on.exact ? "En vente" : "1 ex. en vente"} ↗`', js, "lien vers l'annonce (1.54.0)")

    def test_contacts_every_12h(self):
        self.assertEqual(server.Contacts.INC_SEC, 12 * 3600)

    def test_tag_job_ids_in_view(self):
        keep = server.JOBS
        with tempfile.TemporaryDirectory() as d:
            try:
                server.JOBS = J = server.Jobs(os.path.join(d, "jobs.json"))
                now = time.time()
                J.jobs = [{"id": "a1", "session": "5", "kind": "tags", "action": "remove", "tag": "Légendaire", "items": [{"id": "u1"}], "status": "queued",
                           "createdAt": now, "updatedAt": now},
                          {"id": "a2", "session": "5", "kind": "tags", "action": "remove", "tag": "x", "items": [{"id": "u2"}], "status": "done",
                           "createdAt": now - 9000, "updatedAt": now - 9000}]
                v = {j["id"]: j for j in J.view(lambda sid: {"id": sid, "job": None})["jobs"]}
                self.assertEqual(v["a1"].get("tagIds"), ["u1"])
                self.assertNotIn("tagIds", v["a2"], "vieille demande")
                self.assertNotIn("items", v["a1"])
            finally:
                server.JOBS = keep


class TradeKeywords(unittest.TestCase):
    def test_keyword_from_history(self):
        """1.53.0 : mot-clé d'origine lu dans le journal du donneur (pas « échange auto »)."""
        with tempfile.TemporaryDirectory() as d:
            import history
            h = history.History(os.path.join(d, "h.db"))
            with h._conn() as c:
                c.execute("INSERT INTO tags VALUES (?,?,?,?,?)", ("14", "2026-12-21T14:43:16Z", "Biarritz", "Lot", "Viking*"))
                c.execute("INSERT INTO tags VALUES (?,?,?,?,?)", ("M", "2026-12-22T09:21:50Z", "Biarritz", "Lot", "échange auto"))
            self.assertEqual(h.tag_keywords("14", ["Biarritz", "Inconnue"]), {"Biarritz": "Viking*"})
            self.assertEqual(h.tag_keywords("M", ["Biarritz"]), {}, "« échange auto » n'est pas un mot-clé d'origine")


class TradeReceiver22Dec(unittest.TestCase):
    """1.52.0 : stock « Non vendu » du receveur, étiquette de SA règle, fin dès l'acceptation (extension ≥ 0.68.0)."""

    def test_stock_tag_and_fast_path(self):
        keep = (server.STORE.cache, server.STORE.summary, server.JOBS)
        with tempfile.TemporaryDirectory() as d:
            try:
                cid = lambda i: f"{i:08x}-0000-0000-0000-000000000000"
                recv = [{"id": cid(1), "cardId": cid(11), "rarity": "R", "tags": []},
                        {"id": cid(2), "cardId": cid(12), "rarity": "R", "tags": ["Non vendu"]},
                        {"id": cid(3), "cardId": cid(13), "rarity": "R", "tags": ["commerce"]},
                        {"id": cid(4), "cardId": cid(14), "rarity": "R", "tags": ["Non vendu", "commerce"]}]
                server.STORE.cache = {"M": ("s", {}, {"items": recv, "auctions": {"items": []}}, cid(99))}
                server.STORE.summary = lambda sid: {"id": sid, "job": None, "tags": {"roles": {"non vendu": "unsold", "commerce": "rule"},
                                                    "ruleList": [{"i": 0, "tag": "commerce", "enabled": True, "rarity": None}]}, "auto": {}}
                T = server.Trades(os.path.join(d, "t.json"))
                self.assertEqual(sorted(c["id"] for c in T.stock("M", set())["R"]), [cid(1), cid(2)], "« Non vendu » seule = disponible")
                self.assertEqual(T.recv_tag("M"), "commerce")
                server.JOBS = J = server.Jobs(os.path.join(d, "jobs.json"))
                t = {"id": "x", "donor": "14", "receiver": "M", "status": "sent", "tradeId": cid(7), "w": 500, "at": 0,
                     "give": [{"userCardId": cid(20), "cardId": cid(21), "rarity": "C", "title": "Zeste", "tag": "Lot"}], "take": []}
                server.STORE.cache["14"] = ("s", {}, {"items": [], "auctions": {"items": []}}, cid(98))
                T.items = [t]
                J.polls = {"M": {"version": "0.68.0", "at": time.time()}}
                T.step(t, T.cfg(), time.time())
                j = J.jobs[-1]
                self.assertEqual((j["kind"], j["trade"]["tag"], j["trade"]["receive"][0]["title"]), ("tradeAccept", "commerce", "Zeste"))
                self.assertIn("keyword", j["trade"]["receive"][0], "mot-clé d'origine non transmis (1.53.0)")
                J.ack("M", j["id"], "started"); J.ack("M", j["id"], "done", f"accepted:{cid(7)};found:1/1;tagged:1;tag:négoce")
                T.step(t, T.cfg(), time.time())
                self.assertEqual(t["status"], "receiving", "fin côté receveur dès l'acceptation, sans relire la collection")
                self.assertNotIn("collection", [x["kind"] for x in J.jobs])
                # 1.55.0 : le donneur relit ses cartes reçues
                J.polls["14"] = {"version": "0.69.0", "at": time.time()}
                t["take"] = [{"userCardId": cid(30), "cardId": cid(31), "rarity": "R", "title": "Argile"}]
                T.step(t, T.cfg(), time.time())
                j = J.jobs[-1]
                self.assertEqual((j["kind"], j["session"], j["trade"]["receive"][0]["title"]), ("tradeReceive", "14", "Argile"))
                self.assertEqual(j["trade"]["gave"], [cid(20)], "cartes données non transmises au donneur (1.55.3)")
                J.ack("14", j["id"], "started"); J.ack("14", j["id"], "done", "received:1/1")
                T.step(t, T.cfg(), time.time())
                self.assertEqual(t["status"], "done")
                self.assertIn("1/1 carte(s) reçue(s) relue(s)", t["message"])
            finally:
                server.STORE.cache, server.STORE.summary, server.JOBS = keep


class TradeGone(unittest.TestCase):
    def test_traded_copies_never_reoffered(self):
        """1.55.2 : un exemplaire déjà échangé (collection locale pas encore relue) n'est plus proposé ; plan périmé refait."""
        keep = (server.STORE.cache, server.STORE.summary)
        with tempfile.TemporaryDirectory() as d:
            try:
                cid = lambda i: f"{i:08x}-0000-0000-0000-000000000000"
                server.STORE.cache = {"14": ("s", {}, {"items": [{"id": cid(1), "cardId": cid(11), "rarity": "C", "tags": ["Lot"]},
                                                               {"id": cid(2), "cardId": cid(12), "rarity": "C", "tags": ["Lot"]}], "auctions": {"items": []}}, cid(90)),
                                      "M": ("s", {}, {"items": [{"id": cid(3), "cardId": cid(13), "rarity": "C", "tags": []},
                                                              {"id": cid(4), "cardId": cid(14), "rarity": "C", "tags": []}], "auctions": {"items": []}}, cid(91))}
                server.STORE.summary = lambda sid: {"id": sid, "job": None, "tags": {"roles": {"lot": "rule"}}, "auto": {}}
                T = server.Trades(os.path.join(d, "t.json"))
                T.items = [{"id": "a", "donor": "14", "receiver": "M", "status": "done", "at": 0, "give": [{"userCardId": cid(1)}], "take": [{"userCardId": cid(3)}]}]
                self.assertEqual([c["id"] for c in T.eligible("14", T.cfg(), T.gone())], [cid(2)])
                self.assertEqual([c["id"] for c in T.stock("M", T.gone())["C"]], [cid(4)])
                p = {"id": "b", "donor": "14", "receiver": "M", "status": "planned", "at": 0, "give": [{"userCardId": cid(2)}], "take": [{"userCardId": cid(3)}]}
                T.items.append(p)
                T.step(p, T.cfg(), time.time())
                self.assertEqual(p["status"], "skipped", "plan avec une contrepartie déjà partie")
            finally:
                server.STORE.cache, server.STORE.summary = keep


class TradeStaleRefusal(unittest.TestCase):
    def test_refusal_triggers_reloads(self):
        """1.55.4 : refus « carte plus disponible » → relecture des deux collections (staleAt noté)."""
        keep = (server.JOBS, server.STORE.cache, server.STORE.summary)
        with tempfile.TemporaryDirectory() as d:
            try:
                server.JOBS = J = server.Jobs(os.path.join(d, "jobs.json"))
                J.polls = {"20": {"version": "0.69.2", "at": time.time()}, "M": {"version": "0.69.2", "at": time.time()}}
                server.STORE.cache = {"20": ("s", {}, {"items": [], "auctions": {"items": []}, "distinct": 0}, "u20"), "M": ("s", {}, {"items": [], "auctions": {"items": []}, "distinct": 0}, "uP")}
                server.STORE.summary = lambda sid: {"id": sid, "job": None, "tags": {}, "auto": {}}
                T = server.Trades(os.path.join(d, "t.json"))
                J.jobs.append({"id": "j1", "session": "20", "kind": "tradeSend", "status": "error", "message": "Échange refusé par le site (400 Une des cartes sélectionnées n'est plus disponible)",
                               "createdAt": time.time(), "updatedAt": time.time()})
                t = {"id": "x", "donor": "20", "receiver": "M", "status": "planned", "at": 0, "give": [], "take": [], "jobId": "j1", "jobKind": "tradeSend"}
                T.items = [t]
                T.step(t, T.cfg(), time.time())
                self.assertEqual(t["status"], "error")
                self.assertTrue(t.get("staleAt"))
                self.assertEqual(sorted(j["session"] for j in J.jobs if j["kind"] == "collection"), ["M", "20"][::-1] if False else sorted(["20", "M"]))
            finally:
                server.JOBS, server.STORE.cache, server.STORE.summary = keep


class TradeThreshold(unittest.TestCase):
    def test_random_threshold(self):
        """1.56.0 : seuil tiré entre min et max (15–15 = 15), retiré après un envoi ; réglage vérifié."""
        keep = (server.HUB, server.PIN.check, server.list_sessions)
        with tempfile.TemporaryDirectory() as d:
            try:
                server.HUB = server.HubSettings(os.path.join(d, "hs.json"))
                server.PIN.check = lambda g: None
                server.list_sessions = lambda: [(x, "") for x in ("12", "M")]
                self.assertEqual(server.admin_action({"action": "trade", "triggerMin": 15, "triggerMax": 15})[1], 200)
                T = server.Trades(os.path.join(d, "t.json"))
                c = T.cfg()
                self.assertEqual({T.threshold("12", c, redraw=True) for _ in range(20)}, {15})
                server.admin_action({"action": "trade", "triggerMin": 10, "triggerMax": 20})
                c = T.cfg()
                vals = {T.threshold("12", c, redraw=True) for _ in range(200)}
                self.assertTrue(vals <= set(range(10, 21)) and len(vals) > 5, vals)
                n = T.threshold("12", c)
                self.assertEqual(T.threshold("12", c), n, "seuil stable entre deux envois")
                self.assertEqual(server.Trades(os.path.join(d, "t.json")).threshold("12", c), n, "seuil retiré au redémarrage du hub (1.60.1)")
                self.assertEqual(server.admin_action({"action": "trade", "triggerMin": 20, "triggerMax": 10})[1], 400, "min > max accepté")
            finally:
                server.HUB, server.PIN.check, server.list_sessions = keep


class TradeLimit100(unittest.TestCase):
    def test_total_items_le_100(self):
        """1.56.1 : 100 cartes au total par échange (données + reçues)."""
        keep = (server.STORE.cache, server.STORE.summary)
        with tempfile.TemporaryDirectory() as d:
            try:
                cid = lambda i: f"{i:08x}-0000-0000-0000-000000000000"
                donor = [{"id": cid(i), "cardId": cid(1000 + i), "rarity": "C", "tags": ["Lot"]} for i in range(40)]
                recv = [{"id": cid(5000 + i), "cardId": cid(6000 + i), "rarity": "C", "tags": []} for i in range(200)]
                server.STORE.cache = {"14": ("s", {}, {"items": donor, "auctions": {"items": []}}, "u14"), "M": ("s", {}, {"items": recv, "auctions": {"items": []}}, "uP")}
                server.STORE.summary = lambda sid: {"id": sid, "job": None, "tags": {"roles": {"lot": "rule"}}, "auto": {}}
                T = server.Trades(os.path.join(d, "t.json"))
                give, take = T.plan("14", T.cfg(), set(), "M")
                self.assertLessEqual(len(give) + len(take), 100)
                self.assertEqual((len(give), len(take)), (33, 66))
            finally:
                server.STORE.cache, server.STORE.summary = keep


class SwReads(unittest.TestCase):
    def test_admin_and_poll(self):
        """1.58.0 : comptes en essai des lectures sans onglet."""
        keep = (server.HUB, server.PIN.check, server.list_sessions)
        with tempfile.TemporaryDirectory() as d:
            try:
                server.HUB = server.HubSettings(os.path.join(d, "hs.json"))
                server.PIN.check = lambda g: None
                server.list_sessions = lambda: [(x, "") for x in ("12", "13")]
                self.assertEqual(server.admin_action({"action": "swReads", "sids": ["13", "inconnu"]})[1], 200)
                self.assertEqual(server.HUB.admin().get("swReads"), ["13"])
            finally:
                server.HUB, server.PIN.check, server.list_sessions = keep
        src = open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "server.py"), encoding="utf-8").read()
        self.assertIn('out["swReads"] = sid in (HUB.admin().get("swReads") or [])', src)


class PoolWake(unittest.TestCase):
    def test_wake_on_demand_for_pool(self):
        """1.59.0 : 1 compte « à la demande » allumé par tranche de 250 cartes en attente dans le pool."""
        keep = (server.JOBS, server.STORE.summary, server.Sessions.main_pid)
        with tempfile.TemporaryDirectory() as d:
            try:
                server.JOBS = J = server.Jobs(os.path.join(d, "jobs.json"))
                J.helpers_max = lambda: 8
                J.pool_excluded = lambda: set()
                J.watcher = lambda: "achat"
                J.jobs = [{"id": "p", "session": "A", "kind": "prices", "status": "started", "createdAt": time.time(), "updatedAt": time.time(),
                           "pool": {"todo": [["x"] * 50 for _ in range(12)], "out": {}, "n": 0}}]   # 600 cartes
                server.STORE.summary = lambda sid: {"id": sid, "wake": {}, "auto": {}}
                server.Sessions.main_pid = staticmethod(lambda sid: None)
                S = server.Sessions(["7", "8", "9"])
                now = time.time() * 1000
                why = {sid: S.wake_at(sid, now)[1] for sid in ("7", "8", "9")}
                self.assertTrue(why["7"].startswith("aide au pool") and why["8"].startswith("aide au pool"), why)
                self.assertFalse(why["9"].startswith("aide au pool"), "600 cartes = 2 comptes, pas 3")
                J.jobs[0]["pool"]["todo"] = [["x"] * 50 for _ in range(4)]   # 200 cartes : sous le seuil
                self.assertFalse(S.wake_at("7", now)[1].startswith("aide au pool"))
            finally:
                server.JOBS, server.STORE.summary, server.Sessions.main_pid = keep


class BulkThrottle(unittest.TestCase):
    def test_bulk_due(self):
        """1.60.0 : titres gardés / mots-clés envoyés au plus toutes les 30 min par compte (tout de suite la 1re fois)."""
        server._bulk_last.clear()
        t = 1_000_000.0
        self.assertTrue(server.bulk_due("5", "kept", now=t))
        self.assertFalse(server.bulk_due("5", "kept", now=t + 600), "renvoyé avant 30 min")
        self.assertTrue(server.bulk_due("5", "kept", first=True, now=t + 700), "extension sans liste : envoi tout de suite")
        self.assertTrue(server.bulk_due("5", "kept", now=t + 700 + server.BULK_EVERY_SEC))
        self.assertTrue(server.bulk_due("6", "kept", now=t + 10), "par compte")


class TradeStaleBalance(unittest.TestCase):
    def test_w_trigger_needs_fresh_balance(self):
        """1.60.3 : seuil des W seulement avec un solde lu il y a moins de 30 min ; envoi sans carte annulé sinon."""
        keep = (server.ALERTS.balances, server.JOBS)
        with tempfile.TemporaryDirectory() as d:
            try:
                now = time.time()
                c = {"triggerW": 8000}
                server.ALERTS.balances = {"2": {"w": 9866, "at": int((now - 4 * 3600) * 1000)}, "4": {"w": 9000, "at": int((now - 60) * 1000)}}
                self.assertFalse(server.Trades.w_trigger("2", c, now), "solde de 4 h pris en compte")
                self.assertTrue(server.Trades.w_trigger("4", c, now))
                server.JOBS = J = server.Jobs(os.path.join(d, "jobs.json"))
                J.jobs = [{"id": "j1", "session": "2", "kind": "tradeSend", "status": "queued", "createdAt": now, "updatedAt": now}]
                T = server.Trades(os.path.join(d, "t.json"))
                t = {"id": "x", "donor": "2", "receiver": "achat", "status": "planned", "at": 0, "give": [], "take": [], "jobId": "j1", "jobKind": "tradeSend"}
                T.step(t, {**T.cfg(), "triggerW": 8000}, now)
                self.assertEqual((t["status"], J.jobs[0]["status"]), ("skipped", "cancelled"))
            finally:
                server.ALERTS.balances, server.JOBS = keep


class TradeWFillers(unittest.TestCase):
    def test_w_trade_completed_to_20(self):
        """1.61.0 : échange lancé par le solde de W → 20 cartes au moins (étiquetées, puis au hasard parmi sans étiquette /
        « Non vendu », jamais L, favorite ou en vente) ; mêmes contreparties ; cartes au hasard jamais étiquetées à l'arrivée."""
        keep = (server.STORE.cache, server.STORE.summary)
        with tempfile.TemporaryDirectory() as d:
            try:
                cid = lambda i: f"{i:08x}-0000-0000-0000-000000000000"
                donor = [{"id": cid(i), "cardId": cid(1000 + i), "rarity": "C", "tags": ["brume"]} for i in range(5)]
                donor += [{"id": cid(100 + i), "cardId": cid(1100 + i), "rarity": "C", "tags": [] if i % 2 else ["Non vendu"]} for i in range(30)]
                donor += [{"id": cid(200), "cardId": cid(1200), "rarity": "L", "tags": []}, {"id": cid(201), "cardId": cid(1201), "rarity": "C", "tags": [], "starred": True},
                          {"id": cid(202), "cardId": cid(1202), "rarity": "C", "tags": ["perso"]}]
                recv = [{"id": cid(5000 + i), "cardId": cid(6000 + i), "rarity": "C", "tags": []} for i in range(100)]
                server.STORE.cache = {"2": ("s", {}, {"items": donor, "auctions": {"items": []}}, "u2"), "achat": ("s", {}, {"items": recv, "auctions": {"items": []}}, "ud")}
                server.STORE.summary = lambda sid: {"id": sid, "job": None, "tags": {"roles": {"brume": "rule", "non vendu": "unsold"}}, "auto": {}}
                T = server.Trades(os.path.join(d, "t.json"))
                give, take = T.plan("2", T.cfg(), set(), "achat", 20)
                self.assertEqual((len(give), len(take)), (20, 40))
                fill = [g for g in give if g.get("filler")]
                self.assertEqual(len(fill), 15)
                self.assertTrue(all(g["tag"] is None for g in fill), "carte au hasard avec une étiquette à poser")
                ids = {g["userCardId"] for g in fill}
                self.assertFalse(ids & {cid(200), cid(201), cid(202)}, "L, favorite ou carte étiquetée prise au hasard")
                self.assertEqual(len(T.plan("2", T.cfg(), set(), "achat", 0)[0]), 5, "sans le seuil des W : seulement les étiquetées")
            finally:
                server.STORE.cache, server.STORE.summary = keep


class LegendGuards22Dec(unittest.TestCase):
    """1.62.0 (demande du 22/12) : L / L+ jamais défaussées ; L+ vendue seulement à prix fixe (remise en vente au même prix)."""

    def store(self):
        st = fake_store()
        items = st.cache["1"][2]["items"]
        items += [{"id": U(20), "cardId": "l", "title": "Lambda", "rarity": "L", "count": 2, "tags": [], "starred": False},
                  {"id": U(21), "cardId": "lp", "title": "Lambda brillante", "rarity": "L", "shiny": True, "count": 2, "tags": ["Légendaire"], "starred": False},
                  {"id": U(22), "cardId": "lq", "title": "Mu brillante", "rarity": "L", "shiny": True, "count": 1, "tags": ["Garder"]},
                  {"id": U(23), "cardId": "lr", "title": "Nu brillante", "rarity": "L", "shiny": True, "count": 1, "tags": [], "starred": True}]
        st.cache["1"][2]["fixedSales"] = [{"key": "k-live", "cardId": "zz", "state": "on", "title": "Xi"}, {"key": "k-old", "cardId": "yy", "state": "sold"}]
        return st

    def test_discard_never_legend(self):
        out, rej = self.store().check_discard("1", [{"id": U(20), "wanted": 1, "keep": 0}, {"id": U(21), "wanted": 1, "keep": 1}, {"id": U(1), "wanted": 1, "keep": 0}])
        self.assertEqual([x["title"] for x in out], ["Azur"])
        self.assertEqual(rej.get("Légendaire (L / L+) : jamais défaussée"), 2, rej)

    def test_check_fixed(self):
        st = self.store()
        ok = {"id": U(21), "price": 5000, "duration": 720, "tours": 3}
        item, why = st.check_fixed("1", "start", [ok])
        self.assertIsNone(why)
        self.assertEqual((item["price"], item["duration"], item["tours"], item["loop"]), (5000, 720, 3, False))
        self.assertIsNone(st.check_fixed("1", "start", [{**ok, "loop": True}])[0]["tours"], "en boucle : pas de limite")
        self.assertEqual(st.check_fixed("1", "start", [{**ok, "tours": 0}])[0]["tours"], 0)
        bad = {"L non brillante": {**ok, "id": U(20)}, "étiquette exclue": {**ok, "id": U(22)}, "favori": {**ok, "id": U(23)},
               "prix": {**ok, "price": 0}, "durée": {**ok, "duration": 45}, "tours": {**ok, "tours": 101}, "absente": {**ok, "id": U(99)}}
        for name, row in bad.items():
            self.assertIsNone(st.check_fixed("1", "start", [row])[0], name)
        self.assertIsNone(st.check_fixed("1", "start", [ok, ok])[0], "plusieurs cartes d'un coup")
        st.cache["1"][2]["fixedSales"].append({"key": "k2", "cardId": "lp", "state": "waiting"})
        self.assertIn("déjà", st.check_fixed("1", "start", [ok])[1])
        self.assertEqual(st.check_fixed("1", "stop", ["k-live"])[0]["key"], "k-live")
        self.assertIsNone(st.check_fixed("1", "stop", ["k-old"])[0], "arrêt d'une vente terminée")

    def test_fixed_action_password_queue_and_command(self):
        d = tempfile.TemporaryDirectory()
        saved = (server.STORE, server.JOBS, server.PIN, server.list_sessions)
        keep_check = server.PIN.check
        try:
            server.STORE = self.store()
            server.JOBS = server.Jobs(os.path.join(d.name, "jobs.json"))
            server.list_sessions = lambda: [("1", "")]
            server.PIN.check = lambda given: None if given == "bon" else "mot de passe incorrect"
            body = {"kind": "fixedSale", "action": "start", "items": {"1": [{"id": U(21), "price": 5000, "duration": 720, "loop": True}]}}
            self.assertEqual(server.fixed_action(body)[1], 403, "démarrage sans mot de passe")
            self.assertEqual(server.fixed_action({**body, "action": "x", "password": "bon"})[1], 400)
            server.JOBS.polls["1"] = {"at": time.time(), "version": "0.74.0"}
            res, http = server.fixed_action({**body, "password": "bon"})
            self.assertFalse(res["results"][0]["ok"])
            self.assertIn("0.75.0", res["results"][0]["reason"])
            server.JOBS.polls["1"]["version"] = "0.75.0"
            res, http = server.fixed_action({**body, "password": "bon"})
            self.assertTrue(res["results"][0]["ok"], res)
            server.STORE.summary = lambda sid: {"id": sid, "job": {"running": True, "kind": "collection"}}   # tâche lourde en cours : pas de file
            cmd, _ = server.JOBS.poll("1", "0.75.0", server.STORE.summary, now=time.time() + 1)
            self.assertEqual((cmd["kind"], cmd["action"], cmd["item"]["price"], cmd["item"]["tours"], cmd["item"]["loop"]), ("fixedSale", "start", 5000, None, True))
            server.JOBS.ack("1", cmd["id"], "done", "ok")
            res, http = server.fixed_action({"kind": "fixedSale", "action": "stop", "items": {"1": ["k-live"]}})
            self.assertEqual(http, 200, "arrêt : pas de mot de passe")
            self.assertTrue(res["results"][0]["ok"], res)
        finally:
            server.PIN.check = keep_check
            server.STORE, server.JOBS, server.PIN, server.list_sessions = saved
            d.cleanup()

    def test_cards_view_and_sync(self):
        out = server.cards_of("1", {"collection": {"items": []}, "fixedSales": [{"key": "k", "cardId": "c", "price": 9, "state": "on", "userCardId": "secret"}, "x"]})
        self.assertEqual(out["fixedSales"][0]["price"], 9)
        self.assertNotIn("userCardId", out["fixedSales"][0])
        self.assertIn("fixedSales", server.SYNC_KEYS)
        self.assertIn("fixedSale", server.QUICK_KINDS)

    def test_wake_for_due_fixed_sale(self):
        now = datetime.now(timezone.utc)
        ms = now.timestamp() * 1000
        base = {"collection": {"items": []}, "auctions": {"count": 2, "max": 5, "items": []}, "fixedSales": [{"key": "k", "state": "waiting"}]}
        self.assertTrue(server.summarize("7", base, now)["wake"]["fixedDue"])
        self.assertFalse(server.summarize("7", {**base, "auctions": {"count": 5, "max": 5, "items": []}}, now)["wake"]["fixedDue"], "aucune place : réveil en boucle")
        self.assertFalse(server.summarize("7", {**base, "fixedSales": [{"key": "k", "state": "waiting", "retryAt": ms + 600000}]}, now)["wake"]["fixedDue"])
        self.assertFalse(server.summarize("7", {**base, "fixedSales": [{"key": "k", "state": "on"}]}, now)["wake"]["fixedDue"])


class Holiday22Dec(unittest.TestCase):
    """1.63.0 (demande du 22/12) : thème des fêtes du site désactivable partout, comme le son."""

    def test_poll_sends_value_to_new_extensions(self):
        src = open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "server.py"), encoding="utf-8").read()
        self.assertIn('if adm.get("siteHoliday") in ("on", "off") and ver_tuple(d.get("v", "")) >= (0, 76, 0):', src)
        self.assertIn('out["siteHoliday"] = adm["siteHoliday"]', src)
        app = open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "static", "app.js"), encoding="utf-8").read()
        self.assertIn('adminDo({ action: "siteHoliday", value: "off" }', app)


def _iso(t):
    return datetime.fromtimestamp(t, timezone.utc).isoformat().replace("+00:00", "Z")


class Review23Dec(unittest.TestCase):
    """1.64.0 (revue du 23/12) : lenteurs du pont, courses entre fils, accusés perdus, écritures inutiles."""

    def test_unsold_streaks_fast_and_same_result(self):
        """Contact des extensions bloqué 6,6 s toutes les 10 min : sous-requête par invendu. Même résultat, ≈ 100 × plus vite."""
        import history
        import random as rnd
        import sqlite3
        rnd.seed(7)
        with tempfile.TemporaryDirectory() as d:
            H = history.History(os.path.join(d, "h.db"))
            for sid in ("1", "2", "A"):
                sh = []
                for i in range(1500):
                    cid = f"c{rnd.randrange(150)}"
                    st = rnd.choice(["settled_unsold"] * 4 + ["settled_sold"])
                    sh.append({"auctionId": f"{sid}-{i}", "cardId": cid, "rarity": rnd.choice(["C", "R"]), "status": st, "finalPrice": 5,
                               "endedAt": f"2026-12-{10 + rnd.randrange(12):02d}T{rnd.randrange(24):02d}:{rnd.randrange(60):02d}:00Z"})
                H.write("raw", sid, history.rows_from_raw(sid, {"salesHistory": sh}))
            old_sql = ("SELECT s.sid, s.card_id, s.rarity, COUNT(*) FROM sales s WHERE s.status='settled_unsold' AND s.card_id IS NOT NULL "
                       "AND s.ended_at > COALESCE((SELECT MAX(x.ended_at) FROM sales x WHERE x.sid=s.sid AND x.card_id=s.card_id "
                       "AND x.rarity=s.rarity AND x.status='settled_sold'), '') GROUP BY s.sid, s.card_id, s.rarity HAVING COUNT(*) >= ?")
            c = sqlite3.connect(os.path.join(d, "h.db"))
            for n in (1, 3, 5):
                want = {}
                for sid, cid, rar, k in c.execute(old_sql, (n,)):
                    want.setdefault(sid, {})[f"{cid}|{rar}"] = k
                t0 = time.time()
                got = H.unsold_streaks(n)
                self.assertLess(time.time() - t0, 1.0)
                self.assertEqual(got, want, f"seuil {n}")
            c.close()

    def test_unsellable_recompute_never_blocks_bridge(self):
        keep = server.HISTORY

        class SlowHistory:
            def unsold_streaks(self, n):
                time.sleep(0.6)
                return {"5": {"neuve|C": 6}}
        try:
            server.HISTORY = SlowHistory()
            U = server.Unsellable()
            U.data, U.revs, U.at = {"5": {"vieille|C": 5}}, {"5": "r0"}, time.time() - 700
            th = threading.Thread(target=U.get)
            th.start()
            time.sleep(0.1)
            t0 = time.time()
            p = U.payload("5")
            self.assertLess(time.time() - t0, 0.3, "le contact attend le recalcul")
            self.assertEqual(p, {"rev": "r0", "keys": ["vieille|C"]})
            th.join()
            self.assertEqual(U.payload("5")["keys"], ["neuve|C"])
            U2 = server.Unsellable()   # jamais calculé : attendu (pas de liste vide envoyée par erreur)
            self.assertEqual(U2.payload("5")["keys"], ["neuve|C"])
        finally:
            server.HISTORY = keep

    def _disk(self, kind, t0, running=False):
        return {"job": {"kind": kind, "running": running, "startedAt": _iso(t0 + 1), "finishedAt": None if running else _iso(t0 + 2)}}

    def test_result_kinds_wait_for_ack_then_unknown_result_alert(self):
        """Fin d'un envoi d'échange lue sur le disque avant l'accusé : on attend l'accusé (il porte l'identifiant de
        l'échange) ; sans accusé, « résultat inconnu » → alerte, jamais « rien à envoyer » (cartes reproposées)."""
        keep = server.JOBS
        with tempfile.TemporaryDirectory() as d:
            try:
                now = time.time()
                disk = {"2": self._disk("tradeSend", now), "3": self._disk("tradeSend", now)}
                summary = lambda sid: disk.get(sid)
                server.JOBS = J = server.Jobs(os.path.join(d, "jobs.json"))
                J.jobs = [{"id": f"j{s}", "session": s, "kind": "tradeSend", "status": "started", "createdAt": now, "updatedAt": now,
                           "sentAt": now, "startedAt": now + 1, "trade": {"give": [1, 2]}} for s in ("2", "3")]
                J.tick(now + 30, summary)
                self.assertEqual([j["status"] for j in J.jobs], ["started", "started"], "fin lue sur le disque sans attendre l'accusé")
                uuid = "12345678-1234-1234-1234-123456789abc"
                self.assertTrue(J.ack("2", "j2", "done", f"trade:{uuid};w:50", now=now + 40))
                J.tick(now + server.ACK_GRACE_SEC + 10, summary)
                j2, j3 = J.jobs
                self.assertEqual((j2["status"], j2["message"]), ("done", f"trade:{uuid};w:50"))
                self.assertEqual(j3["status"], "done")
                self.assertIn(server.UNKNOWN_RESULT, j3["message"])
                self.assertNotIn("trade", j3, "cartes de l'échange gardées dans le fichier après la fin")
                T = server.Trades(os.path.join(d, "t.json"))
                t = {"id": "x", "donor": "3", "receiver": "M", "status": "planned", "at": 0, "give": [{"userCardId": "u1"}], "take": [],
                     "jobId": "j3", "jobKind": "tradeSend"}
                self.assertTrue(T.step(t, T.cfg(), now + server.ACK_GRACE_SEC + 20))
                self.assertEqual(t["status"], "alert", "envoi d'issue inconnue traité comme « rien à envoyer »")
                t2 = {"id": "y", "donor": "4", "receiver": "M", "status": "planned", "at": 0, "give": [], "take": [], "jobId": "perdu", "jobKind": "tradeSend"}
                self.assertTrue(T.step(t2, T.cfg(), now))
                self.assertEqual(t2["status"], "alert", "demande disparue : échange bloqué ou renvoyé")
                t3 = {"id": "z", "donor": "4", "receiver": "M", "status": "accepted", "at": 0, "give": [], "take": [], "jobId": "perdu", "jobKind": "collection"}
                self.assertTrue(T.step(t3, T.cfg(), now))
                self.assertEqual((t3["status"], "jobId" in t3), ("accepted", False), "étape sans risque : refaite")
            finally:
                server.JOBS = keep

    def test_error_on_disk_is_not_delayed_and_other_kinds_unchanged(self):
        with tempfile.TemporaryDirectory() as d:
            now = time.time()
            disk = {"2": {"job": {**self._disk("tradeSend", now)["job"], "error": "Échange : blocage du site (429)"}},
                    "3": self._disk("collection", now)}
            J = server.Jobs(os.path.join(d, "jobs.json"))
            J.jobs = [{"id": "a", "session": "2", "kind": "tradeSend", "status": "started", "createdAt": now, "updatedAt": now, "sentAt": now},
                      {"id": "b", "session": "3", "kind": "collection", "status": "started", "createdAt": now, "updatedAt": now, "sentAt": now}]
            J.tick(now + 30, lambda sid: disk.get(sid))
            self.assertEqual([(j["status"], j["message"]) for j in J.jobs],
                             [("error", "Échange : blocage du site (429)"), ("done", "terminée (lue sur le disque)")])

    def test_waiting_trade_and_refused_job_do_not_rewrite_files(self):
        keep = (server.JOBS, server.STORE.summary, server.STORE.cache)
        with tempfile.TemporaryDirectory() as d:
            try:
                server.JOBS = J = server.Jobs(os.path.join(d, "jobs.json"))
                J.polls = {"12": {"version": "0.60.0", "at": time.time()}}   # trop ancienne pour l'échange : refusée
                server.STORE.summary = lambda sid: {"id": sid, "job": None, "auto": {}, "tags": {"roles": {}}}
                server.STORE.cache = {"M": ("s", {}, {"items": [], "auctions": {"items": []}}, "uid-p")}
                T = server.Trades(os.path.join(d, "t.json"))
                t = {"id": "x", "donor": "12", "receiver": "M", "status": "planned", "at": 0, "give": [{"userCardId": "u1"}], "take": []}
                self.assertTrue(T.step(t, T.cfg(), time.time()), "1re attente non notée")
                self.assertIn("en attente", t["message"])
                self.assertFalse(T.step(t, T.cfg(), time.time()), "même attente : fichier réécrit toutes les 30 s")
                self.assertFalse(os.path.exists(os.path.join(d, "jobs.json")), "demande refusée : file réécrite")
            finally:
                server.JOBS, server.STORE.summary, server.STORE.cache = keep

    def test_jobs_view_without_trade_payload(self):
        with tempfile.TemporaryDirectory() as d:
            J = server.Jobs(os.path.join(d, "jobs.json"))
            J.polls = {"12": {"version": "0.76.0", "at": time.time()}}
            summ = lambda sid: {"id": sid, "job": None}
            r = J.create("tradeSend", ["12"], [], summ, payload={"12": {"trade": {"give": [{"userCardId": "u"}] * 30}}})
            self.assertTrue(r[0]["ok"])
            cmd, _ = J.poll("12", "0.76.0", summ)
            self.assertEqual(len(cmd["trade"]["give"]), 30, "paramètres de l'échange non envoyés à l'extension")
            self.assertNotIn("trade", J.view(summ)["jobs"][0], "cartes de l'échange dans /api/jobs (jamais lues par la page)")
            J.ack("12", cmd["id"], "started")
            J.save()
            J2 = server.Jobs(os.path.join(d, "jobs.json"))
            self.assertIn("trade", J2.jobs[0], "échange en cours : paramètres perdus au redémarrage")
            J2.jobs[0]["status"] = "done"
            J2.save()
            self.assertNotIn("trade", server.Jobs(os.path.join(d, "jobs.json")).jobs[0], "ancien fichier : cartes des échanges finis gardées")

    def test_stopping_session_gets_no_new_work(self):
        with tempfile.TemporaryDirectory() as d:
            J = server.Jobs(os.path.join(d, "jobs.json"))
            summ = lambda sid: {"id": sid, "job": None, "auto": {}}
            J.paused_for = lambda sid: sid == "10"
            self.assertTrue(J.create("collection", ["10"], [], summ, now=100)[0]["ok"])
            J.jobs.append({"id": "p", "session": "A", "kind": "prices", "status": "started", "createdAt": 100, "updatedAt": 100,
                           "pool": {"todo": [["c1"]], "out": {}, "done": 0, "total": 1, "n": 0, "errors": 0, "by": {}}})
            self.assertEqual(J.poll("10", "0.76.0", summ, now=101), (None, []), "demande ou lot donné à une session qu'on éteint")
            J.paused_for = lambda sid: False
            self.assertEqual(J.poll("10", "0.76.0", summ, now=102)[0]["kind"], "collection")

    def test_stop_decision_marks_stopping_and_stop_clears_it(self):
        keep = (server.STORE.summary, server.JOBS.jobs, server.subprocess.run)
        try:
            S = server.Sessions(["10"])
            S.main_pid = lambda sid: 123
            S.started["10"] = 0
            stops = []
            S.stop = lambda sid, why: stops.append(sid)
            server.STORE.summary = lambda sid: {"wake": {}, "job": None}
            server.JOBS.jobs = [{"session": "10", "status": "queued"}]
            S.stop_ready("10", True, "")
            S.tick(time.time())
            self.assertEqual((stops, S.stopping), ([], set()), "éteinte avec une demande en file")
            server.JOBS.jobs = []
            S.stop_ready("10", True, "")
            S.tick(time.time())
            time.sleep(0.05)
            self.assertEqual((stops, S.stopping), (["10"], {"10"}))
            S.tick(time.time())
            self.assertEqual(stops, ["10"], "réévaluée pendant l'arrêt")
            server.subprocess.run = lambda *a, **k: None
            S2 = server.Sessions([])
            S2.main_pid = lambda sid, max_age=2.0: None
            S2.event = lambda sid, what: None
            S2.stopping.add("10")
            S2.stop("10", "essai")
            self.assertEqual(S2.stopping, set(), "session jamais rendue au pont après l'arrêt")
        finally:
            server.STORE.summary, server.JOBS.jobs, server.subprocess.run = keep

    def test_suspect_rule_throttled(self):
        st = server.Store()
        merged = {f"c{i}|C": {"avg": i + 1} for i in range(100)}
        st.merged_prices = lambda: merged
        r1 = st.suspect_rule()
        server.pool().rev += 1
        self.assertIs(st.suspect_rule(), r1, "recalculé à chaque contact")
        st._suspect = (st._suspect[0], st._suspect[1], time.time() - 61)
        merged.update({f"d{i}|C": {"avg": 1000} for i in range(100)})
        self.assertNotEqual(st.suspect_rule()["over"]["C"], r1["over"]["C"])

    def test_ldb_without_magic_ignored_and_vanished_log_reread(self):
        with tempfile.TemporaryDirectory() as d:
            log_file(os.path.join(d, "000003.log"), [(b"k", b"1")])
            with open(os.path.join(d, "000004.ldb"), "wb") as f:
                f.write(os.urandom(300))   # table en cours d'écriture
            self.assertEqual(leveldb_ro.read_live_dir(d), {"k": 1})
            self.assertFalse(any(k[0] == d and k[1] == "000004.ldb" for k in leveldb_ro._LDB_CACHE), "table incomplète gardée en cache")
            real, calls = leveldb_ro._read, []

            def flaky(p):   # 1re lecture du journal : supprimé entre la liste du dossier et sa lecture
                if p.endswith(".log") and not calls:
                    calls.append(p)
                    raise FileNotFoundError(p)
                return real(p)
            leveldb_ro._read = flaky
            try:
                self.assertEqual(leveldb_ro.read_live_dir(d), {"k": 1}, "journal disparu pendant la lecture : données perdues")
                calls.clear()
                self.assertEqual(leveldb_ro.read_dir(d), {"k": 1}, "IndexedDB : lecture entière abandonnée")
            finally:
                leveldb_ro._read = real

    def test_bad_content_length_and_cache_clear_not_blocked(self):
        import socket
        srv = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        port = srv.server_address[1]
        keep = (server.STORE.tag_log, server.list_sessions)
        try:
            s = socket.create_connection(("127.0.0.1", port))
            s.sendall(b"POST /api/jobs HTTP/1.0\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nX-WMR: 1\r\nContent-Length: abc\r\n\r\n")
            self.assertIn(b" 400 ", s.recv(200))
            s.close()
            server.list_sessions = lambda: [("1", "")]
            server.STORE.tag_log = lambda sids: (time.sleep(0.6), {})[1]
            server.resp_clear()
            th = threading.Thread(target=lambda: urllib.request.urlopen(f"http://127.0.0.1:{port}/api/tags?s=1").read())
            th.start()
            time.sleep(0.2)
            t0 = time.time()
            server.resp_clear()   # pont : pages d'un contact reçues pendant le calcul
            self.assertLess(time.time() - t0, 0.2, "vidage du cache bloqué par un calcul")
            th.join()
            self.assertNotIn(("tags", ("1",)), server.RESP_CACHE, "réponse calculée avant le vidage gardée")
        finally:
            server.STORE.tag_log, server.list_sessions = keep
            srv.shutdown()
            srv.server_close()

    def test_wish_payload_computed_once_per_disk_read(self):
        d = tempfile.mkdtemp()
        c = server.Contacts(os.path.join(d, "c.json"), os.path.join(d, "cc.json"))
        c.cfg["wish"] = {"enabled": True, "src": "A"}   # désactivée par défaut
        c.wish = {"src": "A", "at": 1, "items": [{"cardId": "w1", "rarity": "C"}]}
        n = []
        c.wish_held = lambda: (n.append(1), {})[1]
        p = c.wish_payload("")
        self.assertEqual(p["keys"], ["w1|C"])
        self.assertIsNone(c.wish_payload(p["rev"]))
        c.wish_payload("")
        self.assertEqual(len(n), 1, "toutes les cartes parcourues à chaque contact")
        c.wish = {**c.wish, "at": 2, "items": [{"cardId": "w2", "rarity": "R"}]}
        self.assertEqual(c.wish_payload("")["keys"], ["w2|R"], "nouvelle liste ignorée")

    def test_poll_always_delivers_command_and_bad_admin_input(self):
        """Une erreur dans un réglage annexe du contact ne coupe plus la réponse (la demande remise partait dans le vide)."""
        srv = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        keep = (server.JOBS, server.STORE.session_of_uid, server.RELOAD.wanted, server.STORE.summary)
        with tempfile.TemporaryDirectory() as d:
            try:
                server.JOBS = J = server.Jobs(os.path.join(d, "jobs.json"))
                now = time.time()
                J.jobs = [{"id": "c1", "session": "1", "kind": "collection", "status": "queued", "rarities": [], "createdAt": now, "updatedAt": now, "message": ""}]
                server.STORE.session_of_uid = lambda uid: "1"
                server.STORE.summary = lambda sid: {"id": sid, "job": None, "auto": {}}

                def boom(*a, **k):
                    raise RuntimeError("panne simulée")
                server.RELOAD.wanted = boom
                req = urllib.request.Request(f"http://127.0.0.1:{srv.server_address[1]}/api/bridge/poll", method="POST",
                                             data=json.dumps({"uid": "u", "v": "0.76.2"}).encode(), headers={"Content-Type": "application/json", "X-WMR": "1"})
                with urllib.request.urlopen(req) as r:
                    out = json.loads(r.read())
                self.assertEqual((out["cmd"] or {}).get("id"), "c1", "demande remise mais réponse coupée")
                self.assertEqual(J.jobs[0]["status"], "sent")
            finally:
                server.JOBS, server.STORE.session_of_uid, server.RELOAD.wanted, server.STORE.summary = keep
                srv.shutdown()
                srv.server_close()
        keep = (server.PIN.check, server.list_sessions, server.HUB)
        with tempfile.TemporaryDirectory() as d:
            try:
                server.PIN.check = lambda given: None
                server.list_sessions = lambda: [("12", "")]
                server.HUB = server.HubSettings(os.path.join(d, "hs.json"))
                r, code = server.admin_action({"action": "sellPolicy", "targets": ["12"], "params": {"toursByRarity": {"C": "beaucoup"}}})
                self.assertEqual(code, 400)
                self.assertEqual(server.admin_action({"action": "sellPolicy", "targets": ["12"], "params": {"toursByRarity": {"C": -1}}})[1], 200)
            finally:
                server.PIN.check, server.list_sessions, server.HUB = keep

    def test_alerts_view_never_holds_alerts_lock_while_reading_autobuy(self):
        """Blocage mutuel : AutoBuy.tick (verrou achat auto → verrou alertes) contre Alerts.view (verrou alertes → achat auto)."""
        seen = []
        keep = server.AUTOBUY.view
        try:
            server.AUTOBUY.view = lambda: (seen.append(server.ALERTS.lock.locked()), [])[1]
            server.ALERTS.view()
            self.assertEqual(seen, [False], "achat auto lu sous le verrou des alertes (ordre inverse de AutoBuy.tick)")
        finally:
            server.AUTOBUY.view = keep
        # Scénario réel : la page lit les alertes pendant qu'un achat auto est programmé ; les deux finissent.
        A = server.ALERTS
        keep_hits, keep_snipes, keep_path, keep_buy = A.hits, A.snipes, A.snipes_path, server.AUTOBUY
        with tempfile.TemporaryDirectory() as d:
            try:
                A.snipes_path = os.path.join(d, "s.json")
                A.hits = [{"auctionId": "a" * 8 + "-0000-0000-0000-000000000000", "title": "Tikal", "shiny": False, "endAt": "2099-01-01T00:00:00Z"}]
                A.snipes = []
                B = server.AutoBuy(os.path.join(d, "ab.json"))
                server.AUTOBUY = B
                done = []

                def tick_like():
                    with B.lock:
                        time.sleep(0.2)   # pendant ce temps, la page demande les alertes
                        A.add_snipe("A", A.hits[0]["auctionId"], 10)
                    done.append("tick")
                th = threading.Thread(target=tick_like, daemon=True)
                th.start()
                time.sleep(0.05)
                v = threading.Thread(target=lambda: (A.view(), done.append("view")), daemon=True)
                v.start()
                th.join(3)
                v.join(3)
                self.assertEqual(sorted(done), ["tick", "view"], "blocage mutuel")
            finally:
                A.hits, A.snipes, A.snipes_path, server.AUTOBUY = keep_hits, keep_snipes, keep_path, keep_buy


class Revue23DecUI(unittest.TestCase):
    """1.64.0 (revue 23/12) : page du hub — corrections et allègements (vérifications de source : node n'est pas installé ;
    parcours des 12 onglets dans un Chrome headless fait à part, sans erreur JavaScript)."""

    longMessage = False   # messages courts (sinon tout app.js est recopié dans le rapport d'échec)

    @classmethod
    def setUpClass(cls):
        st = os.path.join(ROOT, "static")
        def read(name):
            with open(os.path.join(st, name), encoding="utf-8") as f:
                return f.read()
        raw = read("app.js")
        # code seul : commentaires de ligne retirés (ligne entière, ou après au moins deux espaces)
        cls.js = "\n".join(re.sub(r"\s{2,}//\s.*$", "", ln) for ln in raw.split("\n") if not ln.lstrip().startswith("//"))
        cls.css = read("recap.css")
        cls.html = read("index.html")

    def assertIn(self, a, b, msg=None):   # noqa: N802 — message court
        super().assertIn(a, b, msg or f"absent : {a[:120]!r}")

    def assertNotIn(self, a, b, msg=None):   # noqa: N802
        super().assertNotIn(a, b, msg or f"présent : {a[:120]!r}")

    def fn(self, name):
        """Corps (approché) d'une fonction de app.js : du mot-clé jusqu'à la fonction suivante de premier niveau."""
        m = re.search(r"\n(?:async )?function " + re.escape(name) + r"\(.*?(?=\n(?:async )?function |\nconst |\nlet |\Z)", self.js, re.S)
        self.assertIsNotNone(m, name)
        return m.group(0)

    def test_unsellable_kept_from_cards(self):
        # le badge « ⚠ invendue ×N » (1.47.0) lit CARDS.unsellable : il était perdu au chargement
        self.assertIn("unsellable: d.unsellable || {}, unsellableTours: d.unsellableTours || null", self.fn("loadCards"))
        self.assertIn("(CARDS.unsellable || {})[s.id]", self.js)

    def test_post_never_rejects(self):
        body = self.fn("post")
        self.assertIn("catch (e) { return { error: `serveur injoignable (${e.message})`, network: true", body)
        self.assertIn("if (r.network)", self.fn("askAction"))   # « rien n'a été demandé, réessayez » + bouton réactivé

    def test_no_current_target_after_await(self):
        self.assertNotIn("ev.currentTarget.disabled = false", self.js)
        self.assertIn("const btn = ev.currentTarget;", self.fn("renderRules"))

    def test_watch_rows_memo_and_prefilter(self):
        rows = self.fn("watchRows")
        self.assertIn("wMemo.cards === CARDS && wMemo.sig === sig", rows)
        self.assertIn("rankCards(maybe, acc.prices", rows)
        self.assertNotIn("rankCards(acc.items, acc.prices, { sellSettings", self.js)
        draw = self.fn("drawWatch")
        self.assertIn("watchRows()", draw)
        self.assertIn("wSyncPicks(); } })", draw)   # cocher une ligne : plus de drawWatch (2 tableaux redessinés)
        self.assertNotIn("findIndex", self.fn("wPickInfo"))
        # 1 000 lignes affichées au plus par tableau ; en-tête = lignes affichées
        self.assertIn("const W_MAX = 1000;", self.js)
        self.assertIn("], val, null, W_MAX);", draw)
        self.assertIn("for (const r of wShown(id))", draw)
        self.assertIn("if (limit && r.length > limit) r = r.slice(0, limit);", self.fn("table"))

    def test_rank_header_checkbox_no_rerank(self):
        body = self.fn("renderRankTable")
        m = re.search(r"const allBox = el\(.*?\} \}\);", body, re.S)
        self.assertIsNotNone(m)
        self.assertNotIn("renderRankTable()", m.group(0))

    def test_item_index_instead_of_find(self):
        self.assertNotIn("items.find(", self.js)
        self.assertIn("function itemById(acc, id)", self.js)

    def test_alert_exclusions_normalized_once(self):
        self.assertIn("alExclSet = new Set((alExcl || []).map(normText))", self.js)
        self.assertNotIn("alExcl.push(", self.js)   # le cache suit l'identité du tableau
        self.assertIn("const muted = endMuted();", self.fn("drawAlertHits"))

    def test_hidden_page(self):
        self.assertIn('document.addEventListener("visibilitychange"', self.js)
        self.assertIn('if (!ALERTS || tab !== "alerts" || document.hidden) return;', self.fn("alertLive"))
        self.assertIn("setInterval(() => { if (!document.hidden) load(); }, 60000);", self.js)

    def test_timers_do_not_stack(self):
        self.assertIn("clearInterval(box.wmrFollow);", self.fn("askReload"))
        self.assertIn("clearInterval(adminTimer);", self.fn("renderAdmin"))
        # setInterval : liste fermée (aucune minuterie créée à chaque rendu sans être arrêtée avant)
        self.assertEqual(self.js.count("setInterval("), 8, "nouvelle minuterie : vérifier qu'elle ne s'empile pas")

    def test_reload_only_for_relevant_job_ends(self):
        m = re.search(r"const RELOAD_KINDS = new Set\(\[(.*?)\]\)", self.js)
        self.assertIsNotNone(m)
        kinds = set(re.findall(r'"(\w+)"', m.group(1)))
        self.assertTrue({"collection", "prices", "discard", "tags", "tradeAccept", "tradeReceive"} <= kinds)
        self.assertNotIn("tradeSend", kinds)
        self.assertIn("RELOAD_KINDS.has(j.kind)", self.fn("loadJobs"))

    def test_periodic_unchanged_responses_skipped(self):
        self.assertIn("KEPT.txt === txt", self.fn("loadKept"))
        self.assertIn("TAGS.txt === txt", self.fn("loadTags"))
        self.assertIn("SALES.txt === txt", self.fn("loadSalesStats"))
        self.assertIn("loadTags().then((changed) => { if (changed && tab === \"tags\") renderTags(); })", self.js)
        self.assertIn("drawKeptTable(false)", self.fn("renderKept"))
        self.assertIn("if (tagLogDrawn && logSig.every((v, i) => v === tagLogDrawn[i])) return;", self.fn("renderTags"))

    def test_stale_load_responses_ignored(self):
        self.assertIn("if (my !== loadSeq && !force) return;", self.fn("load"))

    def test_admin_add_account_keeps_name_on_error(self):
        self.assertIn("return true;", self.fn("adminDo"))
        self.assertIn(".then((ok) => { if (ok) $(\"addName\").value = \"\"; })", self.js)
        self.assertIn('if (!choosingIn($("adminSessions"))) table("adminSessions"', self.js)

    def test_discard_filter_scope_selected_only(self):
        self.assertIn("for (const r of RANK_ALL) if (selected.has(r.sid))", self.fn("targets"))

    def test_no_html_injection_sinks(self):
        for sink in ("innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function"):
            self.assertNotIn(sink, self.js, sink)

    def test_mobile_css(self):
        mob = self.css[self.css.index("@media (max-width: 700px)"):]
        mob = mob[:mob.index("\n}\n")]
        self.assertIn("select { max-width: 100%; }", mob)
        self.assertIn(".rulecols > * { min-width: 0; }", mob)
        self.assertIn(".picker { top: var(--navh, 0px); }", mob)
        self.assertIn('style.setProperty("--navh"', self.js)
        self.assertIn('name="viewport"', self.html)


class Validation23Dec(unittest.TestCase):
    """1.64.0 (validation finale du 23/12) : trous restants du lot (réponse partielle du pont, accusé perdu, file gardée)."""

    def test_partial_poll_keeps_recent_account_rate(self):
        """L'extension lit l'absence de « rate » comme « plafond normal » (25 / min) : une erreur dans un réglage annexe
        du contact ne doit jamais l'enlever à un compte récent (12 / min)."""
        srv = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        keep = (server.JOBS, server.STORE.session_of_uid, server.STORE.summary, server.HISTORY)
        with tempfile.TemporaryDirectory() as d:
            try:
                server.JOBS = J = server.Jobs(os.path.join(d, "jobs.json"))
                J.pool_excluded = lambda: {"14"}
                server.STORE.session_of_uid = lambda uid: "14"
                server.STORE.summary = lambda sid: {"id": sid, "job": None, "auto": {}}

                class Broken:   # première étape du bloc annexe qui touche la base : en panne
                    def ready(self, sid):
                        raise RuntimeError("database is locked")
                server.HISTORY = Broken()
                req = urllib.request.Request(f"http://127.0.0.1:{srv.server_address[1]}/api/bridge/poll", method="POST",
                                             data=json.dumps({"uid": "u", "v": "0.77.0"}).encode(), headers={"Content-Type": "application/json", "X-WMR": "1"})
                with urllib.request.urlopen(req) as r:
                    out = json.loads(r.read())
                self.assertTrue(out["known"])
                self.assertEqual(out.get("rate"), {"limit": 12, "reserve": 4}, "réponse partielle sans plafond : 25 / min pour un compte récent")
                J.pool_excluded = lambda: (_ for _ in ()).throw(RuntimeError("réglages illisibles"))
                with urllib.request.urlopen(req) as r:
                    self.assertEqual(json.loads(r.read()).get("rate"), {"limit": 12, "reserve": 4}, "doute : plafond bas")
            finally:
                server.JOBS, server.STORE.session_of_uid, server.STORE.summary, server.HISTORY = keep
                srv.shutdown()
                srv.server_close()

    def test_ack_wait_ends_even_if_disk_shows_another_task(self):
        """Fin d'un envoi d'échange vue sur le disque, puis l'extension lance une autre tâche avant l'accusé : l'attente se
        termine en « résultat inconnu » (alerte) au bout d'ACK_GRACE_SEC, pas en erreur 30 min plus tard."""
        keep = server.JOBS
        with tempfile.TemporaryDirectory() as d:
            try:
                now = time.time()
                disk = {"2": {"job": {"kind": "tradeSend", "running": False, "startedAt": _iso(now + 1), "finishedAt": _iso(now + 2)}}}
                summary = lambda sid: disk.get(sid)
                server.JOBS = J = server.Jobs(os.path.join(d, "jobs.json"))
                J.jobs = [{"id": "j2", "session": "2", "kind": "tradeSend", "status": "started", "createdAt": now, "updatedAt": now,
                           "sentAt": now, "startedAt": now + 1, "trade": {"give": [1]}}]
                self.assertTrue(J.tick(now + 30, summary), "heure de fin vue sur le disque pas gardée")
                self.assertEqual(J.jobs[0]["status"], "started")
                disk["2"] = {"job": {"kind": "collection", "running": True, "startedAt": _iso(now + 60), "finishedAt": None}}
                J.tick(now + 120, summary)
                self.assertEqual(J.jobs[0]["status"], "started", "attente de l'accusé écourtée")
                J.tick(now + 2 + server.ACK_GRACE_SEC + 1, summary)
                self.assertEqual(J.jobs[0]["status"], "done", "attente sans fin (autre tâche sur le disque)")
                self.assertIn(server.UNKNOWN_RESULT, J.jobs[0]["message"])
                T = server.Trades(os.path.join(d, "t.json"))
                t = {"id": "x", "donor": "2", "receiver": "M", "status": "planned", "at": 0, "give": [{"userCardId": "u1"}], "take": [],
                     "jobId": "j2", "jobKind": "tradeSend"}
                T.step(t, T.cfg(), now + 400)
                self.assertEqual(t["status"], "alert")
            finally:
                server.JOBS = keep

    def test_active_jobs_survive_file_limit(self):
        """Une demande encore en cours plus ancienne que les 200 dernières reste dans data/jobs.json (redémarrage du hub)."""
        with tempfile.TemporaryDirectory() as d:
            J = server.Jobs(os.path.join(d, "jobs.json"))
            mk = lambda i, st: {"id": f"j{i}", "session": "1", "kind": "tags", "status": st, "createdAt": i, "updatedAt": i, "message": ""}
            J.jobs = [mk(0, "queued"), mk(1, "done")] + [mk(i, "done") for i in range(2, 250)]
            J.save()
            ids = [j["id"] for j in server.Jobs(os.path.join(d, "jobs.json")).jobs]
            self.assertIn("j0", ids, "demande en cours perdue au redémarrage")
            self.assertNotIn("j1", ids)
            self.assertEqual(len(ids), 201)


class CollectionFromIndexedDB(unittest.TestCase):
    """1.66.0 (extension ≥ 0.79.0) : collection rangée ligne par ligne dans la table IndexedDB « collection »,
    reconstruite par le hub quand elle n'est plus dans chrome.storage.local (repli disque de la 4.5, contrôle 30 min)."""

    FIX = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures", "idb-collection")

    def expected(self):
        with open(self.FIX + ".json", encoding="utf-8") as f:
            return json.load(f)

    def test_real_chrome_base(self):
        import idb_ro
        raw = leveldb_ro.read_raw(self.FIX)
        self.assertEqual(idb_ro.store_ids(raw), {"pulls": 1, "prices": 2, "summaries": 3, "collection": 4})
        col = idb_ro.collection_from_raw(raw)
        exp = self.expected()
        self.assertEqual(server.val_hash(col), server.val_hash(exp), "collection reconstruite ≠ collection envoyée")
        self.assertEqual([c["id"] for c in col["items"]], ["a1", "b2", "f6", "c3", "a1", "e5", "g7"], "ordre / doublons")
        self.assertEqual([c["count"] for c in col["items"] if c["id"] == "a1"], [1, 3])
        self.assertNotIn("stale", col["items"][1], "champ « undefined » gardé (absent du JSON envoyé)")
        self.assertEqual((col["items"][1]["title"], col["items"][5]["title"]), ("Météorite de Příbram", "東京タワー"))
        self.assertEqual((col["loadedAt"], col["complete"], col["partialNote"]), (1797782999999, True, None))
        self.assertNotIn("d4", [c["id"] for c in col["items"]], "ligne supprimée relue")
        # Autres tables inchangées (prix, tirages)
        self.assertEqual(idb_ro.store_from_raw(raw, idb_ro.PRICES_STORE), {"c-lac|R": {"avg": 42, "count": 3, "fetchedAt": 1797781731210}})
        self.assertEqual(len(idb_ro.store_from_raw(raw, 1)), 1)
        self.assertEqual(idb_ro.read_live_collection(self.FIX), col, "lecture du dossier vivant différente")

    def test_decoder_json_like(self):
        import idb_ro
        # {a: undefined, b: [undefined, NaN], c: {x: 1}, d: <renvoi vers c>} sérialisé comme V8 (version 15)
        nan = struct.pack("<d", float("nan"))
        body = (b"\xff\x0fo" + b'"\x01a_' + b'"\x01bA\x02_N' + nan + b"$\x00\x02"
                + b'"\x01co"\x01xI\x02{\x01' + b'"\x01d^\x02' + b"{\x04")   # objets numérotés : 0 = racine, 1 = b, 2 = c
        v = b"\x01" + body
        self.assertEqual(idb_ro.decode_value(v, json_like=True), {"b": [None, None], "c": {"x": 1}, "d": {"x": 1}})
        loose = idb_ro.decode_value(v)
        self.assertIsNone(loose["a"])   # lecture des prix / tirages : inchangée (None)
        self.assertTrue(loose["b"][1] != loose["b"][1], "NaN attendu hors mode JSON")

    def make_profile(self, d, storage_entries, with_idb=True):
        sid = "Q"
        prof = os.path.join(d, f"instance-{sid}", "Default")
        les = os.path.join(prof, "Local Extension Settings", server.EXT_ID)
        os.makedirs(les)
        log_file(os.path.join(les, "000003.log"), [(k.encode(), json.dumps(v).encode()) for k, v in storage_entries.items()])
        if with_idb:
            idb = os.path.join(prof, "IndexedDB", f"chrome-extension_{server.EXT_ID}_0.indexeddb.leveldb")
            os.makedirs(idb)
            for n in os.listdir(self.FIX):
                with open(os.path.join(self.FIX, n), "rb") as src, open(os.path.join(idb, n), "wb") as dst:
                    dst.write(src.read())
        return sid, les

    def test_read_profile_and_sync_compare(self):
        keep = server.BASE
        try:
            with tempfile.TemporaryDirectory() as d:
                server.BASE = d
                # Profil migré : plus de clé « collection » dans chrome.storage.local → reconstruite depuis la base
                sid, les = self.make_profile(d, {"dailyStats": {}, "state": {"a": 1}, "colRev": 1797782999999})
                raw = server.read_profile(sid, les)
                exp = self.expected()
                self.assertEqual(server.val_hash(raw["collection"]), server.val_hash(exp))
                self.assertEqual(server.summarize(sid, raw)["collection"]["distinct"], 7)
                self.assertEqual(len(server.cards_of(sid, raw)["items"]), 7)
                # Contrôle par le disque : la collection envoyée (JSON) et la table reconstruite sont égales
                S = server.SyncCheck()
                pushed = {k: raw.get(k) for k in server.SYNC_KEYS}
                pushed["collection"] = json.loads(json.dumps(exp))
                S.receive(sid, pushed, True, 10)
                S.compare(sid, raw)
                self.assertEqual(S.view()["differ"], 0, "écart permanent sur la collection")
                self.assertEqual(S.view()["equal"], len(server.SYNC_KEYS))
        finally:
            server.BASE = keep

    def test_profile_not_migrated_and_without_base(self):
        keep = server.BASE
        try:
            with tempfile.TemporaryDirectory() as d:
                server.BASE = d
                old = {"items": [{"id": "z9", "title": "Lac de Tolède"}], "complete": True, "loadedAt": 5}
                sid, les = self.make_profile(d, {"dailyStats": {}, "collection": old})   # extension < 0.79.0 : clé gardée
                self.assertEqual(server.read_profile(sid, les)["collection"], old, "clé de chrome.storage.local remplacée")
            with tempfile.TemporaryDirectory() as d:
                server.BASE = d
                sid, les = self.make_profile(d, {"dailyStats": {}}, with_idb=False)   # jamais chargée, pas de base
                self.assertNotIn("collection", server.read_profile(sid, les))
        finally:
            server.BASE = keep

    @unittest.skipUnless(os.environ.get("WMR_REAL_PROFILE") and os.path.isdir(os.path.join(os.environ.get("WMR_REAL_PROFILE", ""), "IndexedDB")),
                         "profil réel non fourni (WMR_REAL_PROFILE=<dossier Default d'un profil Chrome>)")
    def test_real_profile_copy_read_only(self):
        """Vrai profil (WMR_REAL_PROFILE) copié dans un dossier temporaire (original jamais modifié) : base lue, collection
        trouvée dans chrome.storage.local (extension < 0.79.0) ou dans la table (≥ 0.79.0)."""
        import idb_ro
        src = idb_ro.idb_dir_for(os.environ["WMR_REAL_PROFILE"], server.EXT_ID)
        if not os.path.isdir(src):
            self.skipTest("base IndexedDB absente")
        tmp = leveldb_ro.copy_dir(src)
        try:
            raw = leveldb_ro.read_raw(tmp)
            ids = idb_ro.store_ids(raw)
            self.assertEqual({k: ids[k] for k in ("pulls", "prices", "summaries")}, {"pulls": 1, "prices": 2, "summaries": 3})
            col = idb_ro.collection_from_raw(raw)
            if "collection" in ids:
                self.assertEqual(ids["collection"], 4)
                self.assertTrue(col is None or isinstance(col.get("items"), list))
            else:
                self.assertIsNone(col, "collection inventée pour un profil pas encore migré")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


class DefautsVierges(unittest.TestCase):
    """Version partagée : aucune valeur par défaut liée à des comptes réels (tout se règle dans l'Administration)."""

    def test_trade_disabled_without_donors_or_receiver(self):
        self.assertFalse(server.TRADE_DEFAULT["enabled"], "échange automatique activé par défaut")
        self.assertEqual(server.TRADE_DEFAULT["donors"], [])
        self.assertEqual(server.TRADE_DEFAULT["receiver"], "")
        keep = server.HUB
        with tempfile.TemporaryDirectory() as d:
            try:
                server.HUB = server.HubSettings(os.path.join(d, "hs.json"))
                c = server.Trades.cfg()
                self.assertEqual((c["enabled"], c["assign"], c["donors"], c["groups"]), (False, {}, [], []))
            finally:
                server.HUB = keep

    def test_no_buyer_by_default(self):
        keep_pin, keep_ls, keep_hub, keep_w = server.PIN.check, server.list_sessions, server.HUB, server.JOBS.watcher
        S, keep_s = server.SESSIONS, set(server.SESSIONS.on_demand)
        with tempfile.TemporaryDirectory() as d:
            try:
                server.HUB = server.HubSettings(os.path.join(d, "hs.json"))
                self.assertEqual(server.HUB.admin().get("buyers", []), [])
                server.list_sessions = lambda: [("A", ""), ("achat", "")]
                server.PIN.check = lambda given: None
                server.JOBS.watcher = lambda: None
                # Aucun compte n'est « acheteur » : chacun peut passer « à la demande ».
                for sid in ("A", "achat"):
                    self.assertEqual(server.admin_action({"action": "ondemand", "sid": sid, "value": True, "password": "x"})[1], 200, sid)
                server.HUB.set_admin(buyers=["achat"])
                S.on_demand.discard("achat")
                self.assertEqual(server.admin_action({"action": "ondemand", "sid": "achat", "value": True, "password": "x"})[1], 409,
                                 "un acheteur choisi reste toujours allumé")
            finally:
                server.PIN.check, server.list_sessions, server.HUB, server.JOBS.watcher = keep_pin, keep_ls, keep_hub, keep_w
                S.on_demand = keep_s

    def test_contacts_reference_and_wishlist_empty(self):
        d = tempfile.mkdtemp()
        try:
            c = server.Contacts(os.path.join(d, "c.json"), os.path.join(d, "cc.json"))
            self.assertEqual(c.cfg["contacts"], [])
            self.assertEqual(c.cfg["refAccounts"], [], "compte de référence par défaut")
            self.assertEqual(c.cfg["wish"], {"enabled": False, "src": ""}, "liste de souhaits de référence active par défaut")
            self.assertFalse(c.wish_wanted("A"), "lecture de liste de souhaits demandée sans compte source")
            cfg = c.set_config({"enabled": True}, {"A", "3"})
            self.assertEqual((cfg["refAccounts"], cfg["wish"]), ([], {"enabled": False, "src": ""}))
            cfg = c.set_config({"wish": {"enabled": True, "src": "inconnu"}}, {"A", "3"})
            self.assertEqual(cfg["wish"]["src"], "", "compte source inconnu accepté")
            cfg = c.set_config({"wish": {"enabled": True, "src": "A"}, "refAccounts": ["3", "zz"]}, {"A", "3"})
            self.assertEqual((cfg["refAccounts"], cfg["wish"]), (["3"], {"enabled": True, "src": "A"}))
        finally:
            shutil.rmtree(d, ignore_errors=True)

    def test_ignored_tags_are_only_the_extension_automatic_ones(self):
        # Seules les étiquettes posées automatiquement par l'extension (noms par défaut) : aucune étiquette personnelle.
        self.assertEqual(server.KEPT_IGNORE, ["Non vendu", "Achetée", "Légendaire", "Legendary"])

    def test_label_is_folder_name(self):
        for sid in ("1", "A", "achat", "zeta"):
            self.assertEqual(server.label(sid), sid)

    def test_add_account_accepts_any_valid_name(self):
        with tempfile.TemporaryDirectory() as d:
            keep = (server.BASE, server.APPS_DIR, server.ICONS_DIR, server.HUB, server.SESSIONS.start)
            try:
                server.BASE = os.path.join(d, "inst"); os.makedirs(server.BASE)
                server.APPS_DIR = os.path.join(d, "apps"); server.ICONS_DIR = os.path.join(d, "icons")
                server.HUB = server.HubSettings(os.path.join(d, "hs.json"))
                server.SESSIONS.start = lambda sid, why: None
                for raw, name in (("q", "Q"), ("zeta", "zeta")):
                    x, err = server.add_account(raw, "numbered")
                    self.assertEqual((x and x["name"], err), (name, None), raw)
                self.assertEqual(server.HUB.admin().get("buyers", []), [], "un compte « numéroté » est devenu acheteur")
            finally:
                server.BASE, server.APPS_DIR, server.ICONS_DIR, server.HUB, server.SESSIONS.start = keep

    def test_default_paths_follow_the_shared_layout(self):
        root = os.path.dirname(ROOT)
        if "WMR_EXT_LIB" not in os.environ:
            self.assertEqual(server.EXT_LIB, os.path.join(root, "assistant", "extension", "lib", "logic.js"))
            self.assertTrue(os.path.isfile(server.EXT_LIB), "logic.js de l'extension introuvable")
        if "WMR_LAUNCHER" not in os.environ:
            self.assertEqual(server.CHROME_LAUNCHER, os.path.join(root, "sessions", "chrome-sessions"))

    def test_extension_id_matches_manifest_key(self):
        import base64
        import hashlib
        man = os.path.join(os.path.dirname(ROOT), "assistant", "extension", "manifest.json")
        if not os.path.isfile(man) or "WMR_EXT_ID" in os.environ:
            self.skipTest("extension absente ou identifiant imposé")
        key = json.load(open(man, encoding="utf-8")).get("key")
        h = hashlib.sha256(base64.b64decode(key)).hexdigest()[:32]
        self.assertEqual(server.EXT_ID, "".join(chr(ord("a") + int(ch, 16)) for ch in h), "WMR_EXT_ID ≠ clé du manifeste")

    def test_alerts_no_watcher_account_by_default(self):
        d = tempfile.mkdtemp()
        try:
            a = server.Alerts(os.path.join(d, "a.json"), os.path.join(d, "h.json"))
            self.assertEqual((a.cfg["account"], a.cfg["enabled"], a.cfg["rules"], a.cfg["excludes"]), ("", False, [], []))
            self.assertEqual(a.payload("1", "")["enabled"], False, "un compte reçoit des alertes sans réglage")
        finally:
            shutil.rmtree(d, ignore_errors=True)


class NoProcPortability(unittest.TestCase):
    """Sans /proc (macOS, Windows) : aucun Chrome repéré, aucune exception ; le hub se fie au disque."""

    def test_chrome_main_pids_without_proc(self):
        real = server.os.path.isdir
        server.os.path.isdir = lambda p: False if p == "/proc" else real(p)
        try:
            self.assertEqual(server.chrome_main_pids(max_age=-1), {})
            self.assertIsNone(server.Sessions.main_pid("1", max_age=-1))
        finally:
            server.os.path.isdir = real
            server.chrome_main_pids(max_age=-1)

    def test_sync_without_pid_falls_back_to_disk(self):
        s = server.SyncCheck()
        s.fresh("1", None)   # pid inconnu : pas d'exception
        self.assertIsNone(s.trusted("1", None, time.time(), "9.9.9"), "sans pid : lecture du disque")
