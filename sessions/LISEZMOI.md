# Sessions Chrome — note technique

Une **session** = un profil Chrome distinct = un compte du site, avec l'extension chargée.
Chaque session est un dossier `<WMA_PROFILES_DIR>/instance-<id>` (`<id>` : un numéro, une majuscule seule ou un nom
en minuscules). Il n'y a aucune liste de comptes dans le code : le dossier suffit.

Prévu pour **Linux avec systemd** (session utilisateur) et **Google Chrome**.

## Fichiers

| Fichier | Rôle |
|---|---|
| `chrome-sessions` | Lanceur : ouvre toutes les sessions, ou une seule (`chrome-sessions <id>`). Une session déjà ouverte n'est pas touchée. Le hub l'appelle pour réveiller une session « à la demande ». |
| `sessions-garde` | Garde-fou : si le hub ne répond plus, toutes les sessions sont rallumées. |
| `exemples/systemd/wikimasters-hub.service` | Le hub en service utilisateur (redémarrage automatique). |
| `exemples/systemd/wikimasters-hub.service.d/*.conf` | Réglages complémentaires du hub : mémoire, parallélisme, sessions à la demande. |
| `exemples/systemd/sessions-garde.{service,timer}` | Lance le garde-fou toutes les 10 min. |
| `exemples/bureau/*.desktop` | Lancement à l'ouverture du bureau, raccourci d'une session (le hub crée les raccourcis tout seul). |

## Usage

```bash
mkdir -p ~/.wikimasters-profiles/instance-1     # une première session
sessions/chrome-sessions                         # toutes les sessions
sessions/chrome-sessions 1                       # la session 1 seulement
sessions/chrome-sessions --boot                  # toutes, après 15 s (ouverture du bureau)
```

Dans chaque nouvelle session : se connecter au site, puis charger l'extension (`chrome://extensions` → mode
développeur → « Charger l'extension non empaquetée » → dossier `assistant/extension`). Chrome ne permet pas de la
charger en ligne de commande de façon durable.

Installation des services (chemins à adapter si le projet n'est pas dans `~/wikimasters-hub`) :

```bash
mkdir -p ~/.config/systemd/user
cp -r sessions/exemples/systemd/* ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now wikimasters-hub.service sessions-garde.timer
```

## Variables du lanceur

| Variable | Défaut | Rôle |
|---|---|---|
| `WMA_PROFILES_DIR` | `$HOME/.wikimasters-profiles` | Dossier des profils. Doit être le même que `WMR_BASE` du hub (le hub lit aussi `WMA_PROFILES_DIR` si `WMR_BASE` est absent). |
| `WMA_START_URL` | `https://www.wiki-masters.com/pulls` | Page ouverte au lancement. |
| `WMA_CHROME` | `google-chrome` | Commande de Chrome. |
| `WMA_BOOT_DELAY` | `15` | Attente (s) de l'option `--boot`. |

Garde-fou : `WMR_PORT` (port du hub, `8090`), `WMA_LAUNCHER` (chemin du lanceur, défaut : `chrome-sessions` à côté).

## Choix techniques (et pourquoi)

- **Une unité systemd par session** (`systemd-run --user --unit=chrome-instance-<id>`) : en cas de manque de mémoire,
  le noyau ne tue qu'un onglet ou cette session, jamais le terminal ni les autres programmes (`OOMPolicy=continue`).
  `OOMScoreAdjust=500` pour les sessions, `900` pour le hub : le hub (qui redémarre seul en 10 s) est sacrifié avant
  une session. Le hub arrête une session par `systemctl --user stop chrome-instance-<id>.service`.
- **Pas de ralentissement en arrière-plan** (`--disable-background-timer-throttling`,
  `--disable-backgrounding-occluded-windows`, `--disable-renderer-backgrounding`) : une fenêtre cachée par les autres
  voyait ses minuteries ralenties (1 passage toutes les 9 min constaté), ce qui bloquait l'ouverture des paquets et
  les enchères automatiques.
- **BrowserMetrics en mémoire vive** : Chrome réécrit ce fichier sur le disque toutes les ~30 s ; avec une vingtaine
  de sessions, c'était environ 2/3 des écritures du SSD (mesuré en décembre 2026). Il est remplacé par un lien vers
  `$XDG_RUNTIME_DIR/chrome-metrics/` (tmpfs).
- **Classe de fenêtre propre** (`--class=chrome-instance-<id>`) : une icône par session dans le dock.
- **Jeton d'activation transmis** (GNOME) : une session lancée depuis son icône passe devant les autres fenêtres.
- **Unité « fantôme »** : une unité encore active sans Chrome (processus d'aide restés après un plantage) est arrêtée
  avant la relance, sauf pendant la minute qui suit son lancement.

## Autres systèmes

- **Sans systemd** (Linux) : le lanceur démarre Chrome en arrière-plan (`nohup`), sans isolation mémoire ; l'arrêt
  des sessions « à la demande » par le hub ne fonctionne pas (laisser `WMR_ON_DEMAND` vide).
- **macOS / Windows** : ce lanceur et les services ne s'appliquent pas. Équivalent manuel : lancer Chrome une fois par
  compte avec `--user-data-dir=<dossier>/instance-<id>` et les trois options anti-ralentissement ci-dessus ; mettre ces
  dossiers dans `WMR_BASE` pour le hub. Les fonctions du hub qui allument/éteignent les sessions sont alors inutilisables.
