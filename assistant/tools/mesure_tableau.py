#!/usr/bin/env python3
# Mesure du tableau de bord sur l'aperçu à données simulées (tests/preview.html?n=N), Chrome headless à profil temporaire.
# Aucune requête au site. Usage : python3 tools/mesure_tableau.py [nombre de cartes, 25000 par défaut = ordre de grandeur d'une grosse collection]
# Affiche le temps du premier rendu puis, pour chaque scénario (écriture simulée du moteur, frappe, tri…), le temps de
# travail du fil principal (TaskDuration de Chrome) et la part mise en page. Ajouté le 23/12 (revue des pages, 0.77.0).
import json, os, socket, subprocess, sys, tempfile, time, urllib.request
TOOLS = os.path.dirname(os.path.abspath(__file__)); ROOT = os.path.dirname(TOOLS)
sys.path.insert(0, TOOLS)
from cdp import Page, chrome_binary
N = int(sys.argv[1]) if len(sys.argv) > 1 else 25000
def free_port():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close(); return p
HP, PORT = free_port(), free_port()
tmp = tempfile.mkdtemp()
srv = subprocess.Popen([sys.executable, "-m", "http.server", str(HP), "--bind", "127.0.0.1"], cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
ch = subprocess.Popen([chrome_binary(), "--headless=new", f"--user-data-dir={tmp}/p", "--no-first-run", "--window-size=1400,1000",
                       f"--remote-debugging-port={PORT}", "--remote-debugging-address=127.0.0.1", "about:blank"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
errs = []
try:
    for i in range(40):
        try: tl = json.load(urllib.request.urlopen(f"http://127.0.0.1:{PORT}/json/list")); break
        except Exception: time.sleep(0.5)
    p = Page(PORT, [x for x in tl if x["type"] == "page"][0]["webSocketDebuggerUrl"])
    p.call("Runtime.enable"); p.call("Performance.enable")
    def drain(sec):
        end = time.time() + sec; p.s.settimeout(0.5)
        while time.time() < end:
            try: m = p._recv()
            except Exception: continue
            if m.get("method") == "Runtime.exceptionThrown": errs.append(m["params"]["exceptionDetails"].get("exception", {}).get("description", "?")[:300])
        p.s.settimeout(120)
    def metrics():
        return {m["name"]: m["value"] for m in p.call("Performance.getMetrics")["result"]["metrics"]}
    p.n += 1; p._send({"id": p.n, "method": "Page.navigate", "params": {"url": f"http://127.0.0.1:{HP}/tests/preview.html?n={N}"}})
    for i in range(240):
        drain(0.5)
        if p.ev("typeof window.__firstRender === 'number'"): break
    drain(3)
    print(f"premier rendu : {p.ev('Math.round(window.__firstRender)')} ms ; {p.ev('document.getElementById(\"rankInfo\").textContent')}")
    def scen(name, js, wait=2.5):
        a = metrics(); p.ev(js); drain(wait); b = metrics()
        d = lambda k: round((b.get(k, 0) - a.get(k, 0)) * 1000)
        print(f"{name:40s} fil principal {d('TaskDuration'):6d} ms · mise en page {d('LayoutDuration') + d('RecalcStyleDuration'):5d} ms")
    scen("écriture de l'état (tâche en cours)", "__set({state: {...__store.state, job: {running: true, kind: 'prices', done: 10, total: 500}}})")
    scen("écriture du journal", "__set({log: [...__store.log.slice(-299), {at: new Date().toISOString(), level: 'info', message: 'ligne'}]})")
    scen("écriture des enchères", "__set({auctions: {...__store.auctions, at: Date.now()}})")
    scen("prix chargés (dbRev)", "__set({dbRev: {prices: Date.now()}})", 3)
    scen("écriture de la collection", "__set({collection: {...__store.collection, loadedAt: Date.now()}})", 3)
    scen("10 écritures de l'état (300 ms)", "(async () => { for (let i = 0; i < 10; i++) { __set({state: {...__store.state, runningOpened: i}}); await new Promise((r) => setTimeout(r, 300)); } })()", 3)
    scen("frappe « chateau » dans Recherche", "(async () => { const q = document.getElementById('query'); for (const c of 'chateau') { q.value += c; q.dispatchEvent(new Event('input')); await new Promise((r) => setTimeout(r, 80)); } })()", 3)
    scen("tri par score", "(() => { const s = document.getElementById('sortBy'); s.value = 'score'; s.dispatchEvent(new Event('change')); })()")
    scen("tout cocher", "(() => { const c = document.getElementById('checkAll'); c.checked = true; c.dispatchEvent(new Event('change')); })()")
    print("erreurs JavaScript :", errs or p.ev("window.__errors.length ? JSON.stringify(window.__errors) : 'aucune'"))
finally:
    ch.terminate(); srv.terminate(); ch.wait(10); srv.wait(10)
    subprocess.run(["rm", "-rf", tmp])
