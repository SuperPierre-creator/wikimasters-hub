#!/usr/bin/env python3
"""0.79.0 : tests/idb.html dans un Chrome sans affichage (profil temporaire, SANS temps virtuel : la vraie
base IndexedDB n'est pas attendue par --virtual-time-budget). Lancé par tools/run_tests.sh (serveur local déjà ouvert).
Usage : python3 tools/test_idb.py <port du serveur local> [nombre de cartes]
Affiche « base IndexedDB réelle : N / N tests réussis » puis les échecs (« ÉCHEC — … » : tools/run_tests.sh conclut alors
« VERDICT : ÉCHEC ») ; avec un nombre de cartes (ex. 29080, taille d'un gros compte réel), aussi les mesures de temps (une ligne JSON)."""
import json, os, shutil, socket, subprocess, sys, tempfile, time, urllib.request
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cdp import Page, chrome_binary

HP = int(sys.argv[1]) if len(sys.argv) > 1 else 8095
N = sys.argv[2] if len(sys.argv) > 2 else ""


def free_port():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close(); return p


PORT = free_port()
tmp = tempfile.mkdtemp(prefix="wma-idb-")
ch = subprocess.Popen([chrome_binary(), "--headless=new", f"--user-data-dir={tmp}/p", "--no-first-run",
                       f"--remote-debugging-port={PORT}", "--remote-debugging-address=127.0.0.1", "about:blank"],
                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    tl = None
    for _ in range(60):
        try:
            tl = json.load(urllib.request.urlopen(f"http://127.0.0.1:{PORT}/json/list", timeout=5)); break
        except Exception:
            time.sleep(0.5)
    if tl is None:
        print("ÉCHEC — base IndexedDB réelle : pas de résultat (Chrome injoignable)"); sys.exit(0)
    p = Page(PORT, [x for x in tl if x["type"] == "page"][0]["webSocketDebuggerUrl"])
    p.call("Page.navigate", {"url": f"http://127.0.0.1:{HP}/tests/idb.html" + (f"?n={N}" if N else "")})
    done = None
    for _ in range(240):
        time.sleep(0.25)
        try:
            done = p.ev("window.__idbDone || null")
        except Exception:
            done = None
        if done:
            break
    if not done:
        print("ÉCHEC — base IndexedDB réelle : pas de résultat")
    else:
        print(f"base IndexedDB réelle : {done['total'] - done['failed']} / {done['total']} tests réussis")
        for x in p.ev("[...document.querySelectorAll('li.ko')].map((l) => l.textContent)") or []:
            print(x)
        if N:
            print("mesures :", json.dumps(done.get("mes"), ensure_ascii=False))
finally:
    ch.terminate()
    try:
        ch.wait(10)
    except Exception:
        ch.kill()
    shutil.rmtree(tmp, ignore_errors=True)
