# Installation pas à pas

> **Google Chrome uniquement.** Les autres navigateurs Chromium ne sont pas garantis, Firefox n'est pas pris en charge.
> Le dispositif complet (sessions à la demande, lanceur, garde-fou) a été conçu et testé sous **Linux (Ubuntu, GNOME,
> systemd)**. Sous macOS et Windows, l'extension et l'essentiel du hub fonctionnent en principe (Python 3 standard),
> mais **rien n'y a été testé** ; les adaptations sont décrites plus bas.

## Sommaire

1. [Ce qu'il faut](#1-ce-quil-faut)
2. [Principe : un profil Chrome par compte](#2-principe--un-profil-chrome-par-compte)
3. [Installation sous Linux (systemd utilisateur)](#3-installation-sous-linux-systemd-utilisateur)
4. [Adaptations macOS](#4-adaptations-macos)
5. [Adaptations Windows](#5-adaptations-windows)
6. [Connexion de chaque profil et chargement de l'extension](#6-connexion-de-chaque-profil-et-chargement-de-lextension)
7. [Premier mot de passe du hub](#7-premier-mot-de-passe-du-hub)
8. [Accès depuis le réseau local (téléphone, autre PC)](#8-accès-depuis-le-réseau-local-téléphone-autre-pc)
9. [Variables d'environnement du hub](#9-variables-denvironnement-du-hub)
10. [Sécurité](#10-sécurité)
11. [Premiers réglages conseillés](#11-premiers-réglages-conseillés)
12. [Désinstaller, arrêter](#12-désinstaller-arrêter)

---

## 1. Ce qu'il faut

- **Google Chrome** récent (testé en version 159).
- **Python ≥ 3.8** : le hub n'utilise que la bibliothèque standard. Facultatif, Linux
  seulement : Pillow (icône d'un compte créé depuis le hub ; `pip install -r hub/requirements-optional.txt`).
- Un compte du site par session.
- Mémoire : compter **~0,7 Go par session Chrome** (jusqu'à ~1,2 Go pour une très grosse collection) et 0,5–1 Go pour
  le hub, plus une marge pour le système (mesures de décembre 2026, rapportées par session).
- Pour les tests de l'extension : bash (Linux, macOS ; WSL ou Git Bash sous Windows).

## 2. Principe : un profil Chrome par compte

Chaque compte du site vit dans **son propre profil Chrome**, lancé avec `--user-data-dir=<dossier>` : cookies,
extension et données sont séparés. Le hub retrouve les comptes par le nom de ces dossiers :

```
<dossier des profils>/            (défaut : ~/.wikimasters-profiles, variable WMA_PROFILES_DIR / WMR_BASE)
   instance-1/                    un compte (identifiant « 1 »)
   instance-2/
   instance-A/                    identifiant = un numéro, une majuscule seule ou un nom en minuscules
```

Il n'y a **aucune liste de comptes** à tenir : créer le dossier suffit. L'identifiant (`1`, `2`, `A`…) est celui
affiché par le hub.

Le hub doit tourner **sur la même machine** que les sessions : l'extension le contacte à `http://127.0.0.1:8090` et le
pont refuse toute autre adresse.

Options de lancement de Chrome utilisées pour chaque session :

| Option | Pourquoi |
|---|---|
| `--user-data-dir=<dossier>/instance-<id>` | Profil séparé. |
| `--no-first-run --no-default-browser-check` | Pas d'écran d'accueil. |
| `--disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding` | Sans elles, une fenêtre cachée voit ses minuteries ralenties (ouverture des paquets et enchères bloquées). |
| `--class=chrome-instance-<id>` (Linux) | Une icône par session dans le dock. |

## 3. Installation sous Linux (systemd utilisateur)

Exemple avec le projet copié dans `~/wikimasters-hub` (sinon, adapter les chemins des fichiers d'exemple).

**3.1 Profils et sessions**

```bash
mkdir -p ~/.wikimasters-profiles/instance-1 ~/.wikimasters-profiles/instance-2
~/wikimasters-hub/sessions/chrome-sessions          # ouvre toutes les sessions
~/wikimasters-hub/sessions/chrome-sessions 1        # ou une seule
```

Le lanceur démarre chaque Chrome dans une **unité systemd utilisateur** `chrome-instance-<id>` (isolation mémoire :
un manque de mémoire ne tue que cette session), passe les options ci-dessus, ouvre la page des paquets et place le
fichier de statistiques internes de Chrome (`BrowserMetrics`) en mémoire vive (≈ 2/3 des écritures disque sinon). Voir
`sessions/LISEZMOI.md` pour ses variables (`WMA_PROFILES_DIR`, `WMA_START_URL`, `WMA_CHROME`, `WMA_BOOT_DELAY`).

Sous Linux, en usage durable, ne lancez pas ces sessions avec `google-chrome …` tapé dans un terminal : Chrome
resterait dans le groupe de processus du terminal et mourrait avec lui (ou serait tué avec lui en cas de manque de
mémoire). Le lanceur évite cela en plaçant chaque Chrome dans sa propre unité systemd. Un lancement à la main depuis un
terminal convient seulement pour un essai rapide. (macOS et Windows : pas de lanceur, voir §4 et §5.)

Le hub repère les sessions allumées en cherchant le processus principal de **Google Chrome** (`…/chrome
--user-data-dir=…`) : Chromium n'est pas détecté (les sessions à la demande ne fonctionneraient pas).

Puis, dans chaque fenêtre : [connexion et chargement de l'extension](#6-connexion-de-chaque-profil-et-chargement-de-lextension).

Conseillé : couper Safe Browsing dans ces profils dédiés (Paramètres → Confidentialité et sécurité → Sécurité →
« Aucune protection ») ; il représentait la moitié des écritures disque de Chrome (mesure de décembre 2026). Les profils
créés par l'outil « Ajouter un compte » du hub l'ont déjà coupé.

**3.2 Le hub**

Essai à la main :
```bash
cd ~/wikimasters-hub/hub
python3 server.py                     # http://127.0.0.1:8090
```

En service (redémarrage automatique) :
```bash
mkdir -p ~/.config/systemd/user
cp -r ~/wikimasters-hub/sessions/exemples/systemd/* ~/.config/systemd/user/
# relire et adapter : wikimasters-hub.service (chemin, WMR_ALLOW) et wikimasters-hub.service.d/*.conf
systemctl --user daemon-reload
systemctl --user enable --now wikimasters-hub.service
loginctl enable-linger "$USER"        # facultatif : le hub tourne même sans session ouverte
```

Fichiers d'exemple :

| Fichier | Rôle |
|---|---|
| `wikimasters-hub.service` | Le hub (`python3 -I …/hub/server.py`), `Restart=always`, variables `WMR_PORT`, `WMR_BIND`, `WMR_ALLOW`, `WMR_BASE`. |
| `wikimasters-hub.service.d/memoire.conf` | `OOMScoreAdjust=900` (le hub est sacrifié avant une session Chrome, il redémarre en 10 s), `MemoryHigh=4G`, `MemoryMax=5G`. Ne pas descendre trop bas : à 2,6 Go, le hub freiné répondait en plus de 30 s. |
| `wikimasters-hub.service.d/parallele.conf` | 5 comptes au travail en même temps (les défauts du code sont plus prudents : 2 en tout, 1 pour les prix, 2 pour les collections). |
| `wikimasters-hub.service.d/sessions.conf` | `WMR_ON_DEMAND` : sessions « à la demande » au démarrage (vide = toutes allumées) ; réglable ensuite dans l'Administration. |
| `sessions-garde.service` / `.timer` | Toutes les 10 min : si le hub ne répond plus, toutes les sessions sont rallumées. À activer seulement si vous utilisez les sessions à la demande : `systemctl --user enable --now sessions-garde.timer`. |

**3.3 Démarrage avec le bureau (facultatif)**

`sessions/exemples/bureau/chrome-sessions-autostart.desktop` (à copier dans `~/.config/autostart/`) lance toutes les
sessions à l'ouverture du bureau (`chrome-sessions --boot`, attente de 15 s). `chrome-instance-ID.desktop` est un modèle
de raccourci par session (le hub en crée un tout seul pour les comptes ajoutés depuis l'Administration).

Réglage GNOME utile si le hub réveille des sessions : `gsettings set org.gnome.desktop.wm.preferences
focus-new-windows 'strict'` (une session réveillée s'ouvre derrière la fenêtre en cours).

## 4. Adaptations macOS

Non testé. Ce qui change :

- **Chrome** : `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`.
- **Sessions** : pas de lanceur fourni. Lancer une fois par compte, par exemple dans un petit script :
  ```bash
  CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  P="$HOME/.wikimasters-profiles"
  for d in "$P"/instance-*; do
    "$CHROME" --user-data-dir="$d" --no-first-run --no-default-browser-check \
      --disable-background-timer-throttling --disable-backgrounding-occluded-windows \
      --disable-renderer-backgrounding "https://www.wiki-masters.com/pulls" >/dev/null 2>&1 &
  done
  ```
  Chaque `--user-data-dir` différent ouvre une instance séparée de Chrome.
- **Hub** : `python3 server.py` dans le dossier `hub/` (Python 3 de python.org ou Homebrew). Pour le lancer à
  l'ouverture de session : un agent **launchd** (`~/Library/LaunchAgents/<nom>.plist` avec `ProgramArguments` =
  `python3 -I <chemin>/hub/server.py`, `KeepAlive` = vrai, variables dans `EnvironmentVariables`), puis
  `launchctl load ~/Library/LaunchAgents/<nom>.plist`.
- Indiquer au hub le dossier des profils : variable `WMR_BASE`.
- **Sessions à la demande et « Ajouter un compte » : indisponibles** (systemd, `/proc`, raccourcis GNOME). Laisser
  `WMR_ON_DEMAND` vide et ne mettre aucune session « à la demande » dans l'Administration. Ne pas installer le garde-fou.
- Le placement de `BrowserMetrics` en mémoire vive n'est pas fait : écritures disque plus fortes.
- Sans `/proc`, le hub ne sait pas quel Chrome tourne : il relit toujours les profils sur le disque au lieu de se fier
  aux envois des extensions (fonctionne, mais plus lourd en processeur et en mémoire).

## 5. Adaptations Windows

Non testé. Ce qui change :

- **Sessions** : un **raccourci Chrome par compte**. Clic droit sur le bureau → Nouveau → Raccourci, cible :
  ```
  "C:\Program Files\Google\Chrome\Application\chrome.exe" --user-data-dir="%USERPROFILE%\wikimasters-profiles\instance-1" --no-first-run --no-default-browser-check --disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding https://www.wiki-masters.com/pulls
  ```
  Pour lancer toutes les sessions à l'ouverture de session : copier les raccourcis dans le dossier « Démarrage »
  (`Win+R` → `shell:startup`), ou créer une tâche du **Planificateur de tâches** (déclencheur « À l'ouverture de
  session »).
- **Hub** : installer Python 3 (python.org, cocher « Add to PATH »), puis dans le dossier `hub` :
  ```bat
  set WMR_BASE=%USERPROFILE%\wikimasters-profiles
  python server.py
  ```
  Lancement automatique : tâche du Planificateur (action `python.exe`, argument `-I <chemin>\hub\server.py`, dossier de
  départ `<chemin>\hub`, variables définies dans les variables d'environnement de l'utilisateur). Autoriser Python dans
  le pare-feu seulement si le tableau de bord doit être vu depuis le réseau local.
- **Relecture des profils sur disque** (secours du hub) : non testée sous Windows (Chrome tient ses fichiers ouverts ;
  le hub copie les dossiers avant de les lire). **Sous Windows, cette relecture est le mode normal** : sans `/proc`, le
  hub ne peut pas savoir si le Chrome d'un compte tourne, il ne se fie donc pas aux envois des extensions et relit le
  disque à chaque fois (plus lourd). Sous Linux seulement, il se fie aux envois.
- **Sessions à la demande et « Ajouter un compte » : indisponibles** (comme macOS).
- **Tests de l'extension** : `tools/run_tests.sh` sous WSL (avec un Chrome Linux dans WSL) ou Git Bash (variable
  `WMA_CHROME` vers `chrome.exe`) ; non testé. Tests du hub : `python -m unittest discover -s tests`.

## 6. Connexion de chaque profil et chargement de l'extension

Geste **manuel**, une fois par profil (Chrome ne permet pas de charger durablement une extension non empaquetée en
ligne de commande) :

1. Dans la fenêtre de la session, **connectez-vous au site** avec le compte voulu.
2. Ouvrez `chrome://extensions`, activez le **Mode développeur** (en haut à droite).
3. **Charger l'extension non empaquetée** → choisissez le dossier `assistant/extension` du projet.
4. Épinglez l'icône. Dans la minute, le compte apparaît dans le hub (pastille et Vue d'ensemble).

Remarques :
- Le manifeste contient une clé publique (`key`) : l'**identifiant de l'extension est donc fixe** quel que soit le
  dossier, et le hub le connaît (variable `WMR_EXT_ID`). Si vous retirez ou changez cette clé, l'identifiant change :
  indiquez le nouveau (visible dans `chrome://extensions`) dans `WMR_EXT_ID`, sinon le hub refuse le pont et ne retrouve
  pas les données sur le disque.
  Cette clé a été **générée spécialement pour le partage** ; la clé privée correspondante n'est pas fournie (elle ne
  sert qu'à empaqueter un `.crx`, inutile pour une extension chargée non empaquetée). Chacun peut générer sa propre
  paire, par exemple :
  `openssl genrsa -out cle.pem 2048 && openssl rsa -in cle.pem -pubout -outform DER | base64 -w0` (sous macOS :
  `base64` sans `-w0`) ; la sortie va dans `key`, `cle.pem` reste privé (ne pas le publier). Relever ensuite le nouvel
  identifiant dans `chrome://extensions` et le reporter dans `WMR_EXT_ID`.
- Toutes les sessions doivent charger **le même dossier** : c'est lui que le hub surveille pour les mises à jour
  automatiques.
- Chrome peut afficher un avertissement à chaque démarrage pour les extensions en mode développeur : c'est normal.

## 7. Premier mot de passe du hub

Au premier démarrage, le hub écrit un **mot de passe provisoire** dans `hub/data/mot-de-passe-initial.txt` (lisible
par vous seul). Choisissez le vôtre (8 caractères au moins, saisi sans écho), ce qui efface le provisoire :

```bash
cd hub && python3 server.py --mot-de-passe
```

Seule une empreinte est gardée (`data/motdepasse.hash`, PBKDF2-SHA256, 300 000 tours). 5 erreurs → 15 min de blocage.
Le mot de passe est demandé pour : défausse, retrait d'étiquette, prix fixe, enchère depuis une alerte, achat auto,
toutes les actions de l'Administration. Oubli : relancer simplement `--mot-de-passe` dans un terminal sur la machine du hub
(l'ancien n'est pas demandé ; c'est l'accès à la machine qui protège).

## 8. Accès depuis le réseau local (téléphone, autre PC)

Par défaut, le hub n'accepte que la machine elle-même (`WMR_ALLOW=127.0.0.0/8,::1/128`). Pour ouvrir le tableau de bord
depuis le réseau local, ajoutez le réseau, par exemple :

```
WMR_ALLOW=127.0.0.0/8,::1/128,<adresse du réseau local>/24
```

puis ouvrez `http://<adresse de la machine>:8090` depuis l'autre appareil. `WMR_BIND` (défaut `0.0.0.0`) choisit
l'interface d'écoute ; `127.0.0.1` interdit tout accès extérieur. Le pont `/api/bridge/*` reste réservé à la machine
elle-même dans tous les cas.

Le hub contrôle aussi l'en-tête `Host` : sont acceptés une adresse IPv4 écrite en chiffres, `localhost`, un nom de
machine sans domaine ou un nom en `.local`. Un accès par un nom de domaine complet est refusé (à adapter dans
`host_ok` de `server.py` si besoin, par exemple derrière un proxy inverse).

## 9. Variables d'environnement du hub

Toutes facultatives.

| Variable | Défaut | Rôle |
|---|---|---|
| `WMR_PORT` | `8090` | Port HTTP. **L'extension contacte `127.0.0.1:8090` en dur** (`RECAP_URL` dans `background.js` et `host_permissions` du manifeste) : changer le port impose de modifier l'extension. |
| `WMR_BIND` | `0.0.0.0` | Adresse d'écoute. |
| `WMR_ALLOW` | `127.0.0.0/8,::1/128` | Réseaux autorisés à ouvrir la page (liste séparée par des virgules). |
| `WMR_BASE` (ou `WMA_PROFILES_DIR`) | `~/.wikimasters-profiles` | Dossier des profils `instance-<id>`. |
| `WMR_EXT_ID` | identifiant fixé par la clé du manifeste | Identifiant de l'extension (origine du pont, dossier de stockage dans les profils). |
| `WMR_EXT_LIB` | `../assistant/extension/lib/logic.js` | Fichier de logique servi à la page ; le `manifest.json` voisin donne la version à déployer. |
| `WMR_DATA` | `hub/data` | Dossier des données du hub. |
| `WMR_PASSWORD_FILE` | `data/motdepasse.hash` | Empreinte du mot de passe. |
| `WMR_CACHE_SEC` | `60` | Cache des lectures du disque (relecture des profils, secours). |
| `WMR_MAX_PARALLEL` | `2` | Comptes au travail en même temps, toutes demandes. |
| `WMR_MAX_PRICES` / `WMR_MAX_COLLECTION` / `WMR_MAX_DISCARD` / `WMR_MAX_TAGS` | `1` / `2` / `2` / `2` | Limites par type de demande. |
| `WMR_PRICE_LOT` | `1500` | Cartes par lot de prix (hors pool), lots enchaînés. |
| `WMR_COOLDOWN_SEC` | `0` | Délai entre deux demandes identiques. |
| `WMR_PRICE_MAX_AGE_H` | `168` | Durée de validité d'un prix (7 jours). |
| `WMR_POOL_X` | `100` | Au-delà de ce nombre de cartes, la demande de prix passe par le pool partagé. |
| `WMR_POOL_HELPERS` | `4` | Comptes qui aident au plus (réglable aussi dans l'Administration). |
| `WMR_POOL_Y` | `250` | Une session à la demande allumée par tranche de Y cartes en attente. |
| `WMR_AUTO_UPDATE` | `1` | `0` = pas de mise à jour automatique des extensions. |
| `WMR_ON_DEMAND` | vide | Sessions à la demande au démarrage (identifiants séparés par des virgules ; Linux). |
| `WMR_LAUNCHER` | `../sessions/chrome-sessions` | Lanceur utilisé pour rallumer une session (Linux). |
| `WMR_APPS_DIR`, `WMR_ICONS_DIR` | dossiers XDG de l'utilisateur | Raccourcis et icônes créés par « Ajouter un compte » (Linux). |
| `WMR_DISK` | vide (disque le plus écrit) | Disque suivi dans « Santé du PC » (ex. `sda`, `nvme0n1`). |
| `WMR_VERBOSE` | vide | Journal détaillé des requêtes. |
| `WMR_REAL_PROFILE` | vide | Tests seulement : dossier `Default` d'un vrai profil pour activer le test de lecture réelle (sinon ignoré). |

Variables du lanceur et du garde-fou : voir `sessions/LISEZMOI.md`. Variables des outils de l'extension
(`WMA_CHROME`, `WMA_TEST_PORT`, `WMA_TEST_LOCK`, `WMA_LIVE_DIR`…) : voir `assistant/tools/LISEZMOI.txt` et
[REPRISE.md](REPRISE.md#4-tests).

## 10. Sécurité

- **Le hub n'a pas de HTTPS** et la **lecture** du tableau de bord n'est pas protégée par mot de passe : toute adresse
  autorisée par `WMR_ALLOW` voit les collections, soldes, journaux. À utiliser **uniquement sur un réseau local de
  confiance**. Ne jamais l'exposer sur Internet (pas de redirection de port) ; pour un accès à distance, passer par un
  VPN ou un tunnel avec authentification.
- Les actions sensibles exigent le mot de passe ; les `POST` exigent l'en-tête `X-WMR: 1`, un corps JSON et une origine
  égale à l'hôte (protection contre les requêtes d'autres sites ouverts dans le même navigateur).
- Le pont n'accepte que la machine elle-même et l'origine de l'extension.
- Le hub ne stocke ni le mot de passe (empreinte seulement) ni les jetons du site. L'extension lit le jeton de session
  au moment de l'appel et ne l'envoie qu'à la base du site.
- `hub/data/` contient l'historique de tous les comptes : ne pas le partager.
- Safe Browsing coupé dans les profils de session : ne pas utiliser ces profils pour naviguer ailleurs.

## 11. Premiers réglages conseillés

1. Dans chaque extension : « Charger la collection » (tableau de bord → Plus chères), puis compléter les prix (ou depuis
   le hub : « Collection puis prix »).
2. Régler l'ouverture automatique et la pause de nuit (popup).
3. Écrire quelques règles d'étiquetage (onglet Étiquettes auto), éventuellement des étiquettes exclues.
4. Lancer la vente en boucle sur un compte d'essai, avec l'aperçu, avant de la généraliser (Administration → Politique
   de vente).
5. Dans le hub : choisir le compte qui surveille le marché (Alertes) et, si besoin, les comptes acheteurs
   (Administration) avant d'activer un achat automatique.

## 12. Désinstaller, arrêter

- Arrêter le hub : `systemctl --user disable --now wikimasters-hub` (ou Ctrl+C s'il est lancé à la main).
- Arrêter le garde-fou : `systemctl --user disable --now sessions-garde.timer` (sinon il rallume les sessions si le hub
  ne répond plus).
- Fermer les sessions : `systemctl --user stop 'chrome-instance-*'`.
- Retirer le lancement au démarrage : supprimer le fichier de `~/.config/autostart/`.
- Les profils (`~/.wikimasters-profiles`) et `hub/data/` contiennent toutes les données : les supprimer efface tout.
