#!/bin/bash
# Tests de l'extension dans un Chrome sans affichage, profil temporaire (rien n'est envoyé au site).
# Dernière ligne : « VERDICT : OK » ou « VERDICT : ÉCHEC ».
# Prérequis : bash, python3, Google Chrome. Linux et macOS (sous Windows : WSL ou Git Bash, non testé).
# Variables facultatives :
#   WMA_CHROME     chemin de Chrome (CHROME accepté aussi ; sinon recherche automatique, voir tools/cdp.py)
#   WMA_TEST_PORT  port du petit serveur local de test (sinon un port libre)
#   WMA_TEST_LOCK  fichier verrou : plusieurs lancements simultanés attendent leur tour (flock, Linux)
cd "$(dirname "$(readlink -f "$0" 2>/dev/null || echo "$0")")/.." || exit 1
if [ -n "${WMA_TEST_LOCK:-}" ] && command -v flock >/dev/null; then
  exec 9>"$WMA_TEST_LOCK"; flock 9
fi
CHROME="$(python3 -B tools/cdp.py --chrome)" || exit 1
PORT="${WMA_TEST_PORT:-$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')}"
T=$(mktemp -d); cp tools/_boot.html tests/_boot.html
python3 -m http.server "$PORT" --bind 127.0.0.1 >/dev/null 2>&1 & H=$!; sleep 1
TO=""; command -v timeout >/dev/null && TO="timeout 200"
# Temps virtuel (--virtual-time-budget) : les minuteries des tests s'écoulent sans attendre réellement.
$TO "$CHROME" --headless=new --user-data-dir="$T/p" --no-first-run --virtual-time-budget=45000 --dump-dom "http://127.0.0.1:$PORT/tests/tests.html" > "$T/t.html" 2>/dev/null
$TO "$CHROME" --headless=new --user-data-dir="$T/p" --no-first-run --virtual-time-budget=5000 --dump-dom "http://127.0.0.1:$PORT/tests/_boot.html" > "$T/b.html" 2>/dev/null
# Vraie base IndexedDB (collection ligne par ligne), SANS temps virtuel : tests/idb.html par tools/test_idb.py.
${TO:+timeout 150} python3 -B tools/test_idb.py "$PORT" > "$T/i.txt" 2>&1 || echo "ÉCHEC — base IndexedDB réelle : délai dépassé" >> "$T/i.txt"
# Une seule ligne de VERDICT, la dernière : « OK » seulement si les deux résumés sont « N / N » et le module chargé.
# Chaque échec tient sur une ligne.
python3 -c "
import re,html; d=open('$T/t.html', encoding='utf-8').read(); one=lambda x: ' '.join(html.unescape(x).split())
m=re.search(r'id=\"sum\"[^>]*>([^<]*)',d); s1=m.group(1) if m else 'PAS DE RÉSULTAT'; print(s1)
for x in re.findall(r'<li class=\"ko\">(.*?)</li>',d, re.S): print(one(x))
i=open('$T/i.txt', encoding='utf-8').read().rstrip(); print('\n'.join(one(l) for l in i.splitlines() if l.strip()))
b=open('$T/b.html', encoding='utf-8').read(); mod='MODULE OK' in b; print('module :', 'OK' if mod else 'ERREUR'); [print(one(x)) for x in re.findall(r'\n(IMPORT ERR[^\n<]*|ERR [^\n<\"]*)', b)]
full=lambda t: (lambda g: bool(g) and g.group(1) == g.group(2))(re.search(r'(\d+) / (\d+) tests réussis', t))
ok=full(s1) and full(i) and 'ÉCHEC' not in i and mod
print('VERDICT :', 'OK' if ok else 'ÉCHEC')"
kill $H; rm -rf "$T" tests/_boot.html
