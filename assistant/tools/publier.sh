#!/bin/bash
# Publication de l'extension (facultatif). Principe : le dossier CHARGÉ par les Chrome (« publié ») n'est jamais modifié
# à la main. On travaille dans un clone git (dossier de travail), on teste, on commite, puis ce script :
#   1) relance les tests dans le dossier de travail (arrêt s'ils échouent) ;
#   2) met à jour le dossier publié d'un coup (git pull --ff-only) — le hub déploie ensuite la nouvelle version dès
#      que chaque session est libre (mise à jour automatique, WMR_AUTO_UPDATE).
# Variables : WMA_DEV_DIR (dossier de travail, défaut : le dépôt qui contient ce script),
#             WMA_LIVE_DIR (dossier publié, clone git du dossier de travail ; obligatoire),
#             WMA_BRANCH (branche publiée, défaut main).
# Dispositif simple (sans publication) : charger directement assistant/extension dans Chrome ; ce script est inutile.
set -e
DEV="${WMA_DEV_DIR:-$(git -C "$(dirname "$(readlink -f "$0")")" rev-parse --show-toplevel)}"
LIVE="${WMA_LIVE_DIR:?indiquer le dossier publié dans WMA_LIVE_DIR}"
SUB="$(cd "$(dirname "$(readlink -f "$0")")/.." && git rev-parse --show-prefix)"   # assistant/ dans le dépôt, ou vide
cd "$DEV"
[ -z "$(git status --porcelain)" ] || { echo "Dossier de travail non commité : commitez d'abord."; exit 1; }
out="$(bash "${SUB}tools/run_tests.sh" 2>&1 | tail -4)"; echo "$out"
# Seule la ligne de verdict compte (dernière ligne, calculée par run_tests.sh)
[ "$(echo "$out" | tail -1)" = "VERDICT : OK" ] || { echo "Tests en échec : rien n'est publié."; exit 1; }
cd "$LIVE"
[ -z "$(git status --porcelain)" ] || { echo "Le dossier publié a des modifications locales : rien n'est publié."; exit 1; }
git pull --ff-only "$DEV" "${WMA_BRANCH:-main}"
echo "Publié : $(python3 -c "import json;print(json.load(open('${SUB}extension/manifest.json'))['version'])")"
