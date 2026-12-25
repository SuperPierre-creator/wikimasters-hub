# Guide de reprise du projet

Pour un développeur qui reprend le projet sans le connaître. À lire après le [README](../README.md) et le
[résumé](RESUME.md).

**Convention des commentaires.** Interface, commentaires et journal sont en français. Beaucoup de commentaires
commencent par une version et parfois une date : « 0.58.0 : … », « 1.64.0 : … » ou « 1.48.0 (demande du 21/12) : … ».
Le numéro est la version de l'extension (0.x) ou du hub (1.x) qui a introduit le comportement ; la date (jour/mois,
2026) est celle de la demande ou du constat. Ces mentions forment l'historique des choix : elles expliquent pourquoi un
code est ainsi (souvent un incident ou une limite du site, voir [LIMITES](LIMITES-ET-MISES-EN-PLACE.md)). Les tests
reprennent la même convention dans leur titre. Résumé par période : [HISTORIQUE](HISTORIQUE.md).

## Sommaire

1. [Arborescence et rôle des fichiers](#1-arborescence-et-rôle-des-fichiers)
2. [Protocole extension ↔ hub](#2-protocole-extension--hub)
3. [Stockage](#3-stockage)
4. [Tests](#4-tests)
5. [Procédure de mise à jour sûre](#5-procédure-de-mise-à-jour-sûre)
6. [Règles de conception à respecter](#6-règles-de-conception-à-respecter)
7. [Pièges connus](#7-pièges-connus)
8. [Idées non réalisées et décisions en attente](#8-idées-non-réalisées-et-décisions-en-attente)
9. [Par où commencer](#9-par-où-commencer)

---

## 1. Arborescence et rôle des fichiers

```
wikimasters-hub/
├─ README.md                    présentation, schéma, compatibilité
├─ docs/                        cette documentation ; captures/ = captures d'écran (données simulées)
├─ assistant/                   EXTENSION (WikiMasters Assistant 0.80.0)
│  ├─ extension/                dossier à charger dans Chrome (« non empaquetée »)
│  │  ├─ manifest.json          MV3 ; permissions storage, unlimitedStorage, alarms, scripting ;
│  │  │                         accès au site et à http://127.0.0.1:8090 ; clé « key » = identifiant fixe
│  │  ├─ background.js          service worker : alarmes, ouverture, prix, vente, enchères, défausse,
│  │  │                         étiquettes, tâches, pont avec le hub, compteur de requêtes
│  │  ├─ content.js             script des pages du site (monde isolé) : liste blanche ALLOWED des routes,
│  │  │                         ouverture en direct (Espace), accès Supabase limité (supa()), barre,
│  │  │                         prix et mots-clés sur les cartes, panneaux 🎯 / ★, totaux des échanges
│  │  ├─ hook.js                script injecté dans la page (monde MAIN) : lit les réponses du site
│  │  │                         (paquets, listes de cartes, prix vus) ; ne modifie rien
│  │  ├─ lib/logic.js           logique pure, testée : prix, score, plans de vente / défausse /
│  │  │                         étiquetage, pause de nuit, compteur, décisions d'enchère, réglages par défaut
│  │  ├─ lib/db.js              IndexedDB « wma » v2 : pulls, prices, summaries, collection
│  │  ├─ lib/colstore.js        collection ligne par ligne (écriture des lignes changées, différences
│  │  │                         pour le hub, migration)
│  │  ├─ lib/transfer.js        export / import complet (transfert vers un autre PC)
│  │  ├─ popup.*, dashboard.*, ui.css   interface
│  │  └─ icons/
│  ├─ tests/                    tests.html + tests.js (tests de logique, de garde et de rendu),
│  │                            idb.html (vraie base IndexedDB), live-sim.html (simulation de la page
│  │                            Paquets), preview.html / popup-preview.html (aperçus avec données simulées ;
│  │                            ?demo=1 = jeu de démonstration de demo-data.js, celui des captures)
│  ├─ tools/                    run_tests.sh, test_idb.py, cdp.py, publier.sh, peut_redemarrer.py,
│  │                            chrome_debug.sh, mesure_tableau.py, verif_tags.py (voir tools/LISEZMOI.txt)
│  └─ outils/lire_stockage.py   lecture seule du chrome.storage d'un profil sur disque (diagnostic)
├─ hub/                         HUB (HubMasters 1.67.1)
│  ├─ server.py                 serveur HTTP (ThreadingHTTPServer), pont, file, pool partagé, alertes,
│  │                            achat auto, échanges, sessions, SyncCheck, pages /api/*
│  ├─ history.py                mémoire longue SQLite (data/hub.db), fil d'écriture unique
│  ├─ pool.py                   pool de prix en un exemplaire (table prices de hub.db)
│  ├─ leveldb_ro.py             lecteur LevelDB + snappy en Python pur (lecture seule, sur copie)
│  ├─ idb_ro.py                 décodeur IndexedDB (enveloppe Blink + sous-ensemble V8)
│  ├─ static/                   index.html, app.js (page unique), recap.css, ui.css
│  ├─ tests/                    test_recap.py (unittest) + fixtures (données synthétiques)
│  ├─ tools/apercu.py           aperçu de la page avec des comptes inventés (voir §4, « Aperçu »)
│  └─ data/                     créé au premier lancement (jamais versionné) : voir §3
└─ sessions/                    LANCEUR (Linux)
   ├─ chrome-sessions           une session Chrome par dossier instance-<id>, dans une unité systemd
   ├─ sessions-garde            rallume toutes les sessions si le hub ne répond plus
   ├─ LISEZMOI.md               note technique du lanceur
   └─ exemples/                 unités systemd (hub, garde-fou, réglages) et raccourcis de bureau
```

Noms internes : le hub s'appelait d'abord « WikiMasters Récap » ; d'où les noms `recap` restés dans le code
(`RECAP_URL`, alarme `wma-recap`, `recapPoll`, `recapDone`, `test_recap.py`, `recap.css`). Les identifiants
`WMR_*` (variables du hub) et `WMA_*` (extension, lanceur, outils) suivent la même origine.

Le hub sert à la page le fichier `assistant/extension/lib/logic.js` tel quel (`/ext/logic.js`) : classement et score de
vente sont calculés par le même code des deux côtés. Il lit aussi `assistant/extension/manifest.json` pour connaître
la version à déployer.

## 2. Protocole extension ↔ hub

### Règles communes

- Adresse fixe côté extension : `http://127.0.0.1:8090` (`RECAP_URL` dans `background.js`, et `host_permissions` du
  manifeste). Changer le port du hub impose de changer ces deux endroits.
- Routes `/api/bridge/*` : **réservées à la machine elle-même** (adresse de bouclage).
- Tout `POST` doit porter l'en-tête **`X-WMR: 1`**, un `Content-Type: application/json`, et une origine égale à l'hôte du
  hub ou, pour le pont, à `chrome-extension://<identifiant de l'extension>`. Sinon : 400.
- **Taille maximale du corps** par route : 10 000 octets par défaut ; `/api/bridge/poll` 2 Mo ; `/api/bridge/sync`
  40 Mo ; `/api/jobs` 32 Mo ; `/api/bridge/contacts` et `/api/bridge/wish` 5 Mo ; `/api/bridge/alerts` 2 Mo
  (`body_json` dans `server.py`). Une nouvelle route volumineuse doit être ajoutée à cette liste.
- Côté extension, **tout appel au hub est facultatif** : délai court, échec silencieux, rien n'attend le hub.

### Routes du pont

| Route | Sens | Contenu |
|---|---|---|
| `POST /api/bridge/poll` | ext. → hub, **chaque minute** (alarme `wma-recap`, délai 30 s) | Requête : identifiant du compte, version, demande en cours, révisions des données partagées, `pSync` (repère du pool), requêtes/min, statistiques des lectures sans onglet, **prix relevés `pPush`** (≤ 1 500), solde, contacts, signal `syncFresh`, repères `upto` / `syncUpto`. Réponse : `cmd` (demande), `cancel`, `role`, `rate` (plafond), `swReads`, `siteSound`, `siteHoliday`, `offerStop`, `syncFull`, `pPushOk`, `prices` (≤ 2 000, ses cartes + souhaits), `kept` et `keywords` (≤ 1 / 30 min), `contacts`, `wish`, `snipes`, `alerts`, `suspect`, `unsellable`, `sellPolicy`, `trimOk`, `reload`, `colDiff` (le hub accepte les différences). |
| `POST /api/bridge/ack` | ext. → hub | Accusé d'une demande : `started`, `done`, `busy`, `error`, `cancelled`. 8 s, 3 essais. |
| `POST /api/bridge/share` | ext. → hub | Prix connus de ses cartes pour une demande de prix (jusqu'à ~1 Mo). |
| `POST /api/bridge/sync` | ext. → hub | Valeur entière des clés modifiées (≤ 3 Mo par envoi) et `colDiff {base, rev, puts, dels, meta}`. Réponse : `colOk` ou `colResync`. |
| `POST /api/bridge/stopready` | ext. → hub | Réponse à `offerStop` : `{ok, why}`. |
| `POST /api/bridge/snipe` | ext. → hub | Enchère auto demandée par le hub : programmée ou refusée. |
| `POST /api/bridge/alerts` | ext. → hub | Ventes trouvées par le compte qui surveille + état. |
| `POST /api/bridge/contacts` | ext. → hub | Pages lues de la collection d'un contact, curseur. |
| `POST /api/bridge/wish` | ext. → hub | Liste de souhaits de référence. |

### Cycle de vie d'une demande

```
POST /api/jobs (page, après « Confirmer »)
   → queued ──poll, limites OK──▶ sent ──ack started──▶ started ──ack done──▶ done
                                   │  pas d'accusé en 90 s → renvoi (3 fois) → error
                                   │  ack busy → queued (≥ 60 s, pendant 3 h)
                                   │  redémarrage du hub → queued
   queued : expire si l'extension est muette 15 min, ou après 3 h
   started : error si 30 min sans tâche visible ; fin aussi constatée par les données reçues
```

- Types de demandes acceptés par l'extension : `collection`, `prices`, `discard`, `tags`, `rules`, `help` (lot du pool),
  `tradeSend`, `tradeAccept`, `tradeReceive`, `fixedSale`.
- L'extension garde les **50 dernières demandes** (`recapDone`) : une demande renvoyée reçoit le même accusé, **jamais
  une seconde exécution** ; une action coupée par un redémarrage finit en erreur (« interrompue, vérifiez sur le
  site »), jamais relancée.
- Échange, cartes reçues, prix fixe : si la fin n'est vue que dans les données, le hub attend l'accusé 5 min puis lève
  une alerte « vérifiez sur le site » (jamais de renvoi).
- Limites de la file (variables) : comptes au travail en même temps, par type de demande ; lots de prix de 1 500 hors
  pool ; pool au-delà de 100 cartes ; pause de 15 min pour un compte bloqué par le site.

### Routes de la page

`GET` : `/api/data` (résumés, journaux, ventes), `/api/cards?s=…`, `/api/jobs`, `/api/alerts?since=…`,
`/api/hub-settings`, `/api/admin`, `/api/kept`, `/api/tags`, `/api/sales-stats`, `/api/sales-analysis?days=`,
`/api/estimate`, `/api/health`, `/api/history` (contrôle de la mémoire longue et des envois), `/api/sessions`,
`/ext/logic.js`. `POST` : `/api/jobs` (+ `dryRun`), `/api/jobs/cancel`, `/api/reload`, `/api/admin`, `/api/alerts`,
`/api/alerts/clear`, `/api/alerts/snipe`, `/api/kept`, `/api/hub-settings`. Réponses compressées (gzip) au-delà de
2 Ko ; calculs lourds un à la fois.

Exemple (depuis la machine du hub) : demander le rechargement des extensions de deux comptes :
```bash
curl -s -X POST -H 'Content-Type: application/json' -H 'X-WMR: 1' \
     -d '{"sessions":["<compte1>","<compte2>"]}' http://127.0.0.1:8090/api/reload
```

## 3. Stockage

### Extension (profil Chrome)

| Où | Contenu |
|---|---|
| `chrome.storage.local` | `settings`, `state`, `log`, `auctions`, `salesLog`, `salesHistory`, `soldLog`, `discardLog`, `tagLog`, `tagOptions`, `achievementsLog`, `pullAgg`, `dailyStats`, `snipes`, `snipeSpend`, `sellLoop`, `fixedSales`, `uiPrefs`, `snipePrefs`, `myUserId`, `colRev`, `dbRev`, `supaCfg`, `wishSales`, `wishlistCards`, `wishKeep`, `wishBuyAlways`, `pullPriceTodo`, `recapDone`, `syncCarry`, clés venues du hub (`sharedKw`, `keptTitles`, `priceSync`, `recapBridge`, `hubRole`, `siteRate`, `swReads`, `siteSound`, `siteHoliday`, `unsellable`, `suspectRule`…). |
| IndexedDB `wma` (version 2) | Tables dans cet ordre : `pulls` (index `at`), `prices` (clé `carte|rareté`), `summaries` (descriptions longues), `collection` (n° 4 ; clé `identifiant#n`, valeur `{o, c}`, ligne 0 = `{n, top}`). **Ne jamais supprimer ni réordonner une table** : le hub retrouve les tables par leur nom, mais l'ordre sert aussi de repère. |
| `chrome.storage.session` | Horodatages du compteur de requêtes, boîte des prix à pousser, clés à envoyer au hub, base des différences de collection (empreintes), signaux de vie des enchères auto. Vidé par un rechargement de l'extension. |

Clés envoyées au hub quand elles changent (`SYNC_KEYS`) : `achievementsLog`, `auctions`, `collection`, `dailyStats`,
`discardLog`, `log`, `myUserId`, `pullAgg`, `recapBridge`, `salesHistory`, `salesLog`, `sellLoop`, `settings`,
`snipes`, `snipeSpend`, `soldLog`, `state`, `tagLog`, `tagOptions`, `fixedSales`. Le hub ne publie jamais `supaCfg` ni
d'identifiant complet de compte.

### Hub (`hub/data/`, à ne jamais versionner ni partager)

| Fichier | Contenu |
|---|---|
| `hub.db` (+ `-wal`, `-shm`) | SQLite en WAL : `prices` (pool), `sales`, `listings`, `pulls`, `discards`, `tags`, `daily`, `achievements`, `snipe_spend`, `meta`. ~75 Mo et ~+0,4 Mo / jour par compte (décembre 2026). |
| `jobs.json` | File et historique des demandes (survit au redémarrage). |
| `hub-settings.json` | Réglages du hub et de l'Administration (`admin` : sessions à la demande, acheteurs, échanges, pool, son, thème, politique de vente…), groupes de mots-clés, rappels. |
| `alerts.json`, `alerts-hits.json`, `alerts-snipes.json`, `alerts-autobuy.json` | Cartes suivies, ventes trouvées, enchères demandées, achat auto. |
| `trades.json`, `trade-next.json` | Échanges automatiques et seuils tirés. |
| `contacts*.json`, `wish.json`, `keywords.json` | Contacts lus, liste de souhaits de référence, mémoire commune des mots-clés. |
| `motdepasse.hash`, `mot-de-passe-initial.txt` | Empreinte du mot de passe ; mot de passe provisoire du premier démarrage (lisible par l'utilisateur seulement, effacé au premier choix). |

Toutes les écritures JSON sont atomiques (fichier temporaire unique puis renommage).

## 4. Tests

### Extension

```bash
cd assistant
bash tools/run_tests.sh            # dernière ligne : « VERDICT : OK » ou « VERDICT : ÉCHEC »
```

- Lance un **Chrome sans affichage avec un profil temporaire** et un petit serveur HTTP local ; rien n'est envoyé au
  site. Trois volets : `tests/tests.html` (199 tests : logique, garde-fous, rendu du tableau de bord), un contrôle de
  chargement des modules, et `tests/idb.html` (6 tests sur une vraie base IndexedDB, par `tools/test_idb.py`).
- Prérequis : bash, Python 3, Google Chrome (chemin trouvé par `tools/cdp.py --chrome`, ou variable `WMA_CHROME`, `CHROME` accepté aussi).
  Variables facultatives : `WMA_TEST_PORT`, `WMA_TEST_LOCK` (verrou pour sérialiser plusieurs lancements, Linux).
- **Windows** : passer par WSL ou Git Bash (non testé). **macOS** : en principe identique à Linux.
- Pas de Node.js nécessaire : tout tourne dans Chrome. Un test `async` doit être attendu explicitement (le petit
  moteur de test n'attend pas une fonction asynchrone : un test asynchrone mal écrit passe toujours).
- Tests de garde importants : chaque commande envoyée a un traitant, chaque `$("id")` existe dans le HTML, chaque route
  appelée est dans `ALLOWED`, chaque constante de `logic.js` utilisée est importée, `BG_VERSION` = version du manifeste,
  commandes acceptées depuis un onglet du site = liste `SITE_TAB_CMDS`.
- Aperçus : servir le dossier (`python3 -m http.server --bind 127.0.0.1`) et ouvrir `tests/preview.html` (tableau de
  bord simulé), `tests/popup-preview.html`, `tests/live-sim.html` (page Paquets avec vérification simulée).
  `?demo=1` sur les deux premiers : jeu de démonstration inventé de `tests/demo-data.js` (celui des captures de
  `docs/captures/`) ; les tests ne l'utilisent pas.

### Hub

```bash
cd hub
python3 -m unittest discover -s tests     # 175 tests (1 ignoré sans WMR_REAL_PROFILE) ; ports libres, jamais 8090
```

Les tests Python ne chargent pas `static/app.js` : après toute modification de la page, l'ouvrir dans un Chrome sans
affichage et vérifier qu'aucune exception JavaScript n'est levée (une erreur de syntaxe = page blanche). L'aperçu
ci-dessous sert à cela.

### Aperçu avec des données simulées

```bash
python3 hub/tools/apercu.py            # ou --port N ; affiche l'adresse http://127.0.0.1:<port>/ ; Ctrl+C pour arrêter
```

- Lance le **vrai serveur** (`server.py` importé : mêmes routes `/api/*`, mêmes calculs, même page) sur six comptes
  inventés (Lune, Ombrelle, Corail, Azur, Sorbier, Galet) dont le stockage d'extension est généré par le script :
  collections, prix, ventes, tirages, journaux, alertes, sessions à la demande. Aucun profil Chrome n'est lu, aucune
  session n'est lancée, aucune requête n'est faite au site.
- Ce que le serveur écrit (mémoire longue `hub.db`, réglages, file des demandes) va dans un dossier temporaire
  supprimé à l'arrêt (Ctrl+C ou SIGTERM). Écoute sur 127.0.0.1 seulement, sur un port libre par défaut (jamais
  8090 sauf si on le demande).
- Lecture seule : toutes les actions (POST) répondent 403. La santé du PC (Administration) est simulée elle aussi.
- Bibliothèque standard uniquement. Les captures de `docs/captures/` ont été faites ainsi, dans un Chrome sans
  affichage à profil temporaire (fenêtre de 1440 px de large, page seule).
- Points de branchement (si le serveur change) : `list_sessions`, `read_profile`, `disk_mtime`, `Store.signature`,
  `SYNC.trusted`, `Sessions.main_pid`, `admin_view` et `Handler.do_POST` sont remplacés au démarrage ; `HISTORY`,
  `POOL` et `TRADES` sont créés dans le dossier temporaire (dans `main()` du serveur, normalement).

## 5. Procédure de mise à jour sûre

Le hub **déploie automatiquement** toute nouvelle version de l'extension dès que le `manifest.json` du dossier chargé
change. Modifier ce dossier en place revient donc à publier.

1. **Travailler dans un clone** (dossier de travail), jamais dans le dossier chargé par les sessions : une session qui
   redémarre chargerait du code à moitié écrit.
2. Changer le code, ajouter les tests, résumer le changement dans `docs/HISTORIQUE.md`.
3. **Changer la version EN DERNIER**, à deux endroits : `manifest.json` et `BG_VERSION` dans `background.js` (un test
   vérifie l'égalité).
4. `bash tools/run_tests.sh` → `VERDICT : OK`.
5. Vérifier qu'**aucune enchère auto ne mise dans les 20 min** et qu'aucune action longue ne tourne
   (`tools/peut_redemarrer.py <compte>`, ou onglet Administration). L'extension refuse d'elle-même de se recharger dans
   ces cas, mais autant éviter.
6. **Ne jamais publier pendant un redémarrage de Chrome** (Chrome garderait l'ancien service worker).
7. Publier : `WMA_LIVE_DIR=<dossier chargé> bash tools/publier.sh` (relance les tests, refuse un dossier non commité,
   met à jour le dossier chargé par avance rapide git). Le hub recharge ensuite les extensions, 3 au plus toutes les
   20 s, quand chaque session est libre.
8. Si le format des données change (stockage, envois), **mettre à jour le hub d'abord** : par exemple le hub 1.66 devait
   précéder l'extension 0.79 (collection en IndexedDB), et un hub plus ancien ne lit plus ces profils.
9. Pour le hub : ne pas le redémarrer pendant qu'une enchère auto est proche (sans effet sur l'enchère, qui tourne dans
   l'extension, mais la file et les envois sont perturbés quelques minutes) ; ne pas changer de branche git dans le
   dossier servi.

## 6. Règles de conception à respecter

Héritées des exigences de l'utilisateur d'origine ; elles expliquent beaucoup de choix du code.

| Règle | Où c'est vérifié |
|---|---|
| **Aucune action irréversible sans confirmation explicite** (vente, défausse avec saisie du nombre, annulation en 2 clics, étiquetage de la collection, achat). Le service worker n'exécute aucun de ces actes sans une commande venant d'une page de l'extension ou d'une demande confirmée dans le hub. | `openSellModal`, `openDiscardModal`, `confirmCancel` ; `SITE_TAB_CMDS` ; mot de passe du hub. |
| **Favoris jamais vendus ni défaussés** ; étiquettes exclues idem. | `planSales`, `planDiscard`, revérifié à chaque relecture. |
| **L et L+ jamais défaussées** (extension et hub, même cochées) ; **L+ jamais vendues** automatiquement, seulement à prix fixe. | `neverDiscard`, `isLPlus` ; `api()` refuse une défausse non vérifiée et une vente de L+ hors prix fixe ; `check_discard` côté hub. |
| **Bouton payant du site jamais touché.** | Ouverture uniquement par Espace sur l'écran du paquet ; rien à 0 paquet. |
| **Ouverture des paquets en direct**, jamais par la route `/api/packs/*`. | Absente de `ALLOWED`. |
| **Solliciter le site le moins possible** ; rythme ≤ 25 req / min par compte (12 pour un compte récent). | `siteSlot` ; caches (prix 7 jours) ; relectures ciblées. |
| **Pause de nuit** : aucune lecture de fond, sauf alertes du marché et enchères auto. | `nightPauseNow()` dans toute lecture périodique. |
| **Jamais contourner la vérification humaine** : ni clic, ni fermeture, ni masquage ; attendre (6 s) puis continuer ou s'arrêter ; jamais déclencher exprès une action pour qu'une vérification se valide. | `content.js`, vente en boucle, enchères. |
| **Données locales au profil** ; aucune télémétrie ; le hub reste sur la machine / le réseau local. | — |
| **Jeton de session** : lu au moment de l'appel, envoyé seulement à la base du site, pour une liste fermée d'opérations. | `supa()` dans `content.js`. |
| **Aucune notification Chrome.** | Pas de permission `notifications`. |
| **Pas de code distant, pas d'`eval`** (MV3). | CSP du manifeste. |
| **Extension utilisable sans hub** ; toute nouvelle fonction doit dégrader proprement sans lui. | Appels au hub facultatifs. |
| **Le hub ne contacte jamais le site.** | La page n'a droit qu'à `connect-src 'self'`. |
| **Une demande du hub n'est jamais exécutée deux fois.** | `recapDone`. |
| Noms des objets de test créés sur le vrai site : neutres (jamais « test »), pour ne pas attirer l'attention. | — |

## 7. Pièges connus

**Chrome et l'extension**
- Redémarrer Chrome ne recharge pas le code modifié d'une extension non empaquetée (voir [Limites](LIMITES-ET-MISES-EN-PLACE.md#2-chrome-et-manifest-v3)).
  Recharger par le hub, par `chrome://extensions` (⟳) ou par `chrome.runtime.reload()`.
- Un rechargement efface les alarmes et vide `chrome.storage.session` ; les onglets ouverts gardent l'ancienne copie de
  `content.js` (réinjection faite par le code).
- Toute nouvelle route du site appelée par `background.js` doit être ajoutée à `ALLOWED` (sinon « Route non
  autorisée ») ; toute constante de `logic.js` utilisée doit être importée (sinon erreur seulement en production).
- `schedule()` est appelé à chaque ouverture : ne jamais y recalculer une échéance encore à faire (un rechargement
  quotidien a été repoussé chaque jour à cause de ça).
- `dashboard.js` contient un `await` de premier niveau (module) : un contrôle de syntaxe par `new Function` le signale
  à tort.
- Une boucle du script de page doit rester bornée et être mesurée sur une vraie page chargée (Historique des échanges
  de ~100 échanges : 16 s de calcul toutes les 2 s avant correctif).
- `lire_stockage.py` ne lit que le journal `.log` de LevelDB : une clé compactée dans un `.ldb` peut sembler absente.
  **Ne jamais conclure de l'absence d'une clé.**
- L'identifiant d'exemplaire n'est pas unique dans la collection ; une carte rendue, échangée ou invendue change
  d'identifiant.
- La clé de prix `carte|L` ne distingue pas L et L+.

**Hub**
- Toute nouvelle route qui reçoit un gros envoi doit être ajoutée aux limites de `body_json`.
- Ne pas importer `server.py` dans un script de diagnostic pour lire des données : utiliser `leveldb_ro`, `idb_ro`,
  `pool` ou les routes GET.
- Après un redémarrage du hub, toutes les extensions renvoient un état complet (pic de mémoire passager).
- Le hub sert `static/` et `/ext/logic.js` depuis le disque : une modification est en ligne aussitôt.
- Arrêter un serveur lancé à la main par son PID : un `pkill -f "<motif>"` peut tuer le terminal qui contient ce motif.

**Système (Linux)**
- Ne jamais lancer Chrome directement depuis un terminal ou un outil automatisé : passer par le lanceur (unité
  systemd), sinon Chrome meurt avec le terminal et un manque de mémoire peut tuer le terminal.
- Une minuterie systemd `--on-active` est recalculée à chaque `daemon-reload` : utiliser `--on-calendar` pour une heure
  absolue.
- Des sessions ouvertes par un outil automatisé peuvent ne pas être rattachées à leur icône dans le dock GNOME :
  les fermer et les rouvrir depuis l'icône.

## 8. Idées non réalisées et décisions en attente

| Sujet | État |
|---|---|
| **Mesure de 24 h** après le passage de BrowserMetrics en tmpfs | Non faite. À faire avant toute décision sur les sessions à la demande. |
| **Sessions à la demande** pour tous les comptes ordinaires | Décidé « à essayer puis remesurer, annulable ». Gain réduit à ~1 Gio / jour d'écritures ; coût ~27 démarrages de Chrome par jour et par compte. Piste : extinction si rien dans les 30 min (au lieu de 10). |
| **Comptes récents** (plafond 12 / min, exclus du pool) | Levée automatique à 14 jours ; décider s'il faut remonter par paliers (15, 20, 25) en surveillant les 403. |
| **Chance de vente en 1 h** apprise sur les ventes (modèle logistique, AUC 0,70 contre 0,66 pour le score) ; classement par W espérés par heure de place ; essai contrôlé des mises à 0,9 / 1,0 / 1,1 × le prix moyen ; placer la nuit les UR / L déjà passées 2 tours | Proposé le 19/12 ; seuls « sans baisse » et « abandon plus tôt » ont été appliqués. |
| Seuil minimal de ventes pour se fier au prix moyen (une seule vente très chère fausse le prix) | Proposé ; le « prix prudent » couvre une partie du cas. |
| Historique des ventes de l'extension en table IndexedDB ; mots-clés à part | Reste de la refonte, gain faible. |
| `/api/data` allégée (journaux et ventes seulement s'ils changent) | Non fait (~−90 % de volume pour la page, utile sur téléphone). |
| Compter dans le compteur les requêtes de la page Paquets | Non fait. |
| Lectures sans onglet pour tous les comptes | Essai sans repli sur une vingtaine de comptes ; à généraliser ou retirer. |
| Lecture d'une collection par pseudo pour le pool partagé (collections) | Non fait (le pool ne partage que les prix). |
| Long-poll ou WebSocket (délai hub → extension ~1 s au lieu de ≤ 60 s) | Écarté tant que le poll suffit. |
| Bilan achats / ventes par carte | Abandonné (le hub suffisait). |
| Portage du hub hors Linux | Rendre facultatives la gestion des sessions et la relecture du disque ; tester les décodeurs LevelDB / IndexedDB sur des profils Windows et macOS. Aujourd'hui, sans `/proc`, le hub ne voit aucun Chrome en marche et relit toujours le disque (plus lourd) : repérer les processus autrement (ex. `psutil`) pour qu'il se fie aux envois des extensions. |
| Extension empaquetée (`.crx`, Chrome Web Store en privé) | Non étudié ; permettrait un chargement sans mode développeur et des mises à jour par Chrome. Le déploiement par le hub repose aujourd'hui sur le dossier non empaqueté. |
| Mot de passe et HTTPS pour la lecture du tableau de bord | Non fait (réseau local de confiance). À envisager avant tout accès hors du réseau local (un tunnel ou un proxy inverse avec authentification serait plus simple que de modifier le hub). |

Restes de code à connaître : la clé `reloadOtherTabs` des réglages est gardée sans effet ; d'éventuelles traces de
compatibilité Firefox ne sont ni maintenues ni testées.

## 9. Par où commencer

1. Installer un compte de test sur une machine Linux (voir [INSTALLATION.md](INSTALLATION.md)), lancer les tests des
   deux parties.
2. Lire `lib/logic.js` (logique pure, la plus simple à comprendre), puis `background.js` en suivant une fonction de bout
   en bout (ex. `openPacks`, puis `recapPoll`).
3. Côté hub, lire la classe `Jobs` (file, méthode `poll`), le traitement du pont dans `do_POST` (branche
   `/api/bridge/poll`), `SyncCheck`, puis `history.py` et `pool.py`.
4. Vérifier sur le site, en lecture seule, que les routes de [API-DU-SITE.md](API-DU-SITE.md) répondent toujours de la
   même façon avant de modifier quoi que ce soit.
