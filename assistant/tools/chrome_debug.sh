#!/bin/bash
# chrome_debug.sh <session> <port> on|off : redémarre le Chrome d'une session avec (on) ou sans (off) l'interface de
# débogage DevTools (127.0.0.1 seulement, à utiliser avec tools/cdp.py). « off » le relance normalement par le lanceur.
# Linux + systemd (comme sessions/chrome-sessions). Variables : WMA_PROFILES_DIR, WMA_LAUNCHER, WMA_START_URL.
s=$1; PORT=$2
BASE="${WMA_PROFILES_DIR:-$HOME/.wikimasters-profiles}"
LAUNCHER="${WMA_LAUNCHER:-$(dirname "$(readlink -f "$0")")/../../sessions/chrome-sessions}"
DIR="$BASE/instance-$s"; UNIT="chrome-instance-$s"
[ -d "$DIR" ] || { echo "Session inconnue : $s" >&2; exit 1; }
systemctl --user stop "$UNIT"; for i in $(seq 1 30); do systemctl --user is-active --quiet "$UNIT" || break; sleep 1; done; sleep 2
systemctl --user reset-failed "$UNIT.service" 2>/dev/null
if [ "$3" = on ]; then
  systemd-run --user --quiet --collect --unit="$UNIT" -p OOMPolicy=continue -p OOMScoreAdjust=500 --description="Chrome session $s (wiki-masters)" \
    google-chrome --user-data-dir="$DIR" --no-first-run --no-default-browser-check --start-maximized --class="chrome-instance-$s" \
    --disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding \
    --remote-debugging-port="$PORT" --remote-debugging-address=127.0.0.1 "${WMA_START_URL:-https://www.wiki-masters.com/pulls}"
  for i in $(seq 40); do curl -s -o /dev/null "http://127.0.0.1:$PORT/json/version" && break; sleep 1; done
else
  "$LAUNCHER" "$s" >/dev/null 2>&1
fi
echo "$s $3 : $(systemctl --user is-active "$UNIT")"
