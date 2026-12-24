#!/usr/bin/env python3
"""OK si le Chrome d'une session peut être redémarré sans couper une action de l'extension, sinon NON + raisons.
Usage : python3 tools/peut_redemarrer.py <id de session>
Lecture seule du stockage de l'extension sur le disque. Variables : WMA_PROFILES_DIR (dossier des profils, comme
sessions/chrome-sessions), WMR_EXT_ID (identifiant de l'extension, comme le hub)."""
import os, sys, time
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.normpath(os.path.join(HERE, "..", "..", "hub")))   # lecteur LevelDB du hub
import leveldb_ro  # noqa: E402
from datetime import datetime
BASE = os.environ.get("WMA_PROFILES_DIR") or os.path.expanduser("~/.wikimasters-profiles")
EXT_ID = os.environ.get("WMR_EXT_ID", "oiipflldckkbdcbbhbjfhkfcbkohkfnm")
sid = sys.argv[1]
r = leveldb_ro.read_live_dir(os.path.join(BASE, f"instance-{sid}", "Default", "Local Extension Settings", EXT_ID))
st, now, why = r.get("state") or {}, time.time() * 1000, []
if st.get("running") and now - st["running"] < 15 * 60000: why.append("ouverture en cours")
if (st.get("job") or {}).get("running"): why.append("tâche longue en cours")
if st.get("claiming") or st.get("discarding"): why.append("succès/défausse en cours")
if st.get("nextOpenAt") and 0 <= st["nextOpenAt"] - now < 3 * 60000: why.append("ouverture dans moins de 3 min")
for s in r.get("snipes") or []:
    if s.get("status") == "active" and s.get("endAt"):
        try:
            if abs(datetime.fromisoformat(s["endAt"].replace("Z", "+00:00")).timestamp() * 1000 - now) < 20 * 60000: why.append("enchère auto dans moins de 20 min")
        except ValueError: pass
print("OK" if not why else "NON: " + ", ".join(why))
