# Le hub avant et après la refonte (SQLite, envois directs)

Ce document explique comment HubMasters fonctionnait à l'origine (versions 1.0 à 1.28, du 16 au 20/12/2026), pourquoi il
a été refondu, et comment il fonctionne depuis (versions 1.29 à 1.67, du 20 au 23/12/2026). Les chiffres sont des
mesures faites sur la machine d'origine (une dizaine, puis une vingtaine de sessions Chrome).

## Sommaire

1. [Avant : un lecteur de profils Chrome](#1-avant--un-lecteur-de-profils-chrome)
2. [Pourquoi changer : les mesures de départ](#2-pourquoi-changer--les-mesures-de-départ)
3. [Architectures envisagées](#3-architectures-envisagées)
4. [Après : les étapes de la refonte](#4-après--les-étapes-de-la-refonte)
5. [Après : fonctionnement actuel](#5-après--fonctionnement-actuel)
6. [Bilan chiffré](#6-bilan-chiffré)
7. [Ce qui reste à faire, idées](#7-ce-qui-reste-à-faire-idées)

---

## 1. Avant : un lecteur de profils Chrome

À sa création (16/12), le hub était un tableau de bord **en lecture seule** : il ne recevait rien des extensions, il
allait lire leurs données directement sur le disque.

```
  Profils Chrome sur disque (un par compte)
  <base>/instance-<nom>/Default/
     ├─ Local Extension Settings/<id de l'extension>/   ← chrome.storage.local (LevelDB : .ldb + .log)
     └─ IndexedDB/chrome-extension_<id>_0.indexeddb.leveldb/  ← base « wma » (prix, tirages, descriptions)
             │
             │ toutes les 60 s : copie du dossier, décodage
             ▼
  server.py ── leveldb_ro.py : format LevelDB + décompression snappy écrits en Python pur
            ── idb_ro.py     : clés IndexedDB + enveloppe Blink + sous-ensemble de la sérialisation V8
            ── tout recalculé en mémoire : résumés, classements, ventes, statistiques
            ── data/*.json   : file des demandes (jobs.json), mots-clés, contacts, alertes, réglages
             │
             ▼
  Page web (/api/data, /api/cards, …)
```

- **Relecture** : toutes les 60 s, le hub repérait les profils modifiés (date de modification), copiait le dossier
  LevelDB (Chrome le tient ouvert), gardait en mémoire les tables `.ldb` (immuables) et relisait le journal `.log`.
- **Décodage maison** : aucune bibliothèque externe ; la décompression snappy, le format des tables LevelDB et le
  décodage des valeurs IndexedDB (préfixe de version, enveloppe Blink `0xFF 0x15 [0xFE + 12 octets]`, puis V8
  `0xFF 0x10 …`) sont écrits dans `leveldb_ro.py` et `idb_ro.py`.
- **Prix** : le hub relisait la base de prix IndexedDB de chaque extension (≈ 100 000 prix chacune, 13 copies presque
  identiques) et les fusionnait.
- **Actions** (à partir de la 1.2.0) : la page déposait une demande dans `data/jobs.json` ; chaque extension venait la
  chercher chaque minute (`POST /api/bridge/poll`) et l'exécutait ; le hub voyait le résultat… en relisant le disque.
- **Historique** : limité à ce que gardait l'extension (5 000 dernières ventes et défausses, 300 lignes de journal).

Avantages de ce modèle : aucune modification de l'extension pour lire ses données, fonctionnement même si l'extension
ne coopère pas. Inconvénients : voir ci-dessous.

## 2. Pourquoi changer : les mesures de départ

Campagne de mesure de 24 h (19/12 17 h → 20/12 17 h, 2 906 relevés toutes les 30 s : `/proc`, cgroups, temps de
réponse des routes du hub, tailles des profils) :

| Problème | Mesure |
|---|---|
| Mémoire du hub | 2,2 à 3,3 Go ; décodage des 13 bases de prix seul : **1,8 Go et 38 s** de calcul |
| Processeur du hub | ~¼ de cœur en continu (décodage des profils toutes les 60 s) |
| Temps de réponse | `/api/cards` 2,6 s en moyenne, **9,3 s** au 95e centile ; `/api/sales-stats` jusqu'à 12 s |
| Pont saturé | Freiné par sa limite mémoire, le hub répondait au poll en plus de 30 s : l'extension abandonnait, la demande était « non confirmée » ; une enchère demandée depuis une alerte est arrivée **11 min** plus tard |
| Écritures SSD | **71,5 Gio / jour** (~26 To / an), dont la majorité par Chrome (Safe Browsing, réécritures de `chrome.storage`) |
| Requêtes au site | Hypothèse fausse « limite par adresse IP » : file bridée à 1 compte pour les prix ; collection lue à ~40 req / min hors de tout compteur |
| Fiabilité de la file | Accusé perdu = demande en erreur ; « occupé » = état final ; file perdue au redémarrage du hub |
| Données | 13 copies du même pool de prix ; une collection de 11,6 Mo réécrite en entier dans `chrome.storage` |

Constat utile : le dédoublonnage des prix entre comptes ne rapporte presque rien (0,5 % de titres en commun) ; le gain
vient du **parallélisme** (plusieurs comptes qui relèvent chacun une partie).

## 3. Architectures envisagées

Trois propositions, soumises à une relecture critique séparée qui a soulevé 4 objections bloquantes (intégrées au
plan) :

| Proposition | Idée | Décision |
|---|---|---|
| **A — Hub unique allégé** | Un processus Python, bibliothèque standard ; SQLite (WAL) pour la file, le pool de prix, l'historique ; les extensions envoient leurs données ; relecture du disque en secours ; long-poll en option. | **Retenue**, sans le long-poll. |
| B — Deux services + WebSocket | Noyau (pont, file, sessions) séparé de la vitrine (pages, statistiques) ; canal WebSocket. Demande un paquet Python en plus. | En réserve. La séparation en deux processus a été remplacée par une « protection légère » (mesure continue du temps de réponse) car, une fois le hub allégé, les pages lourdes ne freinaient plus le pont. |
| C — Extensions minces, hub cerveau | Le hub décide de tout, l'extension exécute. | **Écartée** : contraire au principe « l'extension fonctionne seule » ; le hub deviendrait un point de panne. |

Règles du plan : chaque étape testée, déployée sans couper d'enchère auto, versionnée (git), avec retour arrière ; les
nouveaux canaux tournent **en parallèle** de l'ancien et sont **comparés** avant qu'on s'y fie.

## 4. Après : les étapes de la refonte

| Étape | Versions | Contenu | Pourquoi / effet mesuré |
|---|---|---|---|
| Pont fiable | hub 1.27.0, ext. 0.50.0 | Accusé de départ obligatoire (renvoi 3 × 90 s), « occupé » remis en file (≥ 60 s, pendant 3 h), file gardée au redémarrage, limite du site par compte, lots de prix enchaînés, part des prix envoyée à part (`/api/bridge/share`) pour une réponse de poll légère, **mise à jour automatique des extensions**. | Plus aucune demande perdue sur une réponse lente. Presque toutes les extensions mises à jour en 2 min 30. |
| Compteur unique | hub 1.28.0, ext. 0.51.0 | Toutes les requêtes de l'extension au site passent par un seul compteur (25 / min) ; le hub affiche « Req./min ». | Collection ~20 pages / min au lieu de ~40 ; relevé de prix d'un compte surveillant le marché à 15 / min sans blocage. |
| Écritures SSD (1) | ext. 0.52.0 | Safe Browsing coupé dans les profils ; journal regroupé ; IndexedDB « relaxed ». | Safe Browsing = 52 % des écritures logiques. |
| **Mémoire longue SQLite** | hub 1.29.0 | `data/hub.db` (WAL) : tables `sales`, `listings`, `pulls`, `discards`, `tags`, `daily`, `achievements`, `snipe_spend`, `meta`. Alimentée sans doublon (clés naturelles, `INSERT OR IGNORE` / `ON CONFLICT … DO UPDATE`) par un **fil d'écriture dédié** : la relecture et les pages ne l'attendent jamais. | Import initial : tout l'historique des extensions (des dizaines de milliers de ventes, mises en vente et défausses, plus de 100 000 tirages). L'historique ne dépend plus de ce que garde l'extension. |
| **Pool de prix en un exemplaire** | hub 1.30.0, ext. 0.53.0 | `pool.py`, table `prices` de `hub.db` : chaque extension **pousse** les prix qu'elle relève (`pPush` dans le poll, accusé `pPushOk`) ; numéro croissant par prix nouveau (gardé au redémarrage) ; chaque compte ne reçoit que les prix de SES cartes et de sa liste de souhaits. | **Hub 2,2 Go → 0,53–0,64 Go** ; `/api/cards` 0,4 s ; `/api/sales-stats` 0,07 s. |
| **Envois comparés au disque** | hub 1.31.0, ext. 0.54.0 | L'extension marque chaque écriture des clés lues par le hub et les envoie (`/api/bridge/sync`) ; le hub compare chaque clé (empreinte) à sa lecture du disque ; écarts durables (> 5 min) signalés. | Phase de validation : 2 145 clés identiques, 40 écarts passagers, aucun écart durable au premier contrôle. |
| Protection légère | hub 1.32.0 | Temps de réponse du pont mesuré en continu (médiane, 95 %, max). | Médiane 15 ms. |
| Statistiques depuis SQLite | hub 1.33.0 | Ventes, défausses, mises en vente, succès, dépenses et statistiques par score calculées en SQL. | Chiffres identiques vérifiés sur tous les comptes ; hub ~350 Mo. |
| Allègement des extensions | hub 1.34.0, ext. 0.55.0 | Accord `trimOk` si l'historique et les tirages ont été versés depuis moins de 3 h ; l'extension garde journal et défausses 7 j, ventes 30 j, tirages 48 h, prix de ses cartes et souhaits. | ~7 500–10 000 tirages détaillés et ~87 000–110 000 prix d'autres comptes supprimés par extension ; chiffres du hub inchangés. |
| Pool partagé des prix | hub 1.35.0, ext. 0.56.0 | > 100 cartes → lots de 50 répartis entre comptes. | Environ 9 prix / min par compte qui aide ; une grosse collection (plus de 20 000 prix) relevée en moins de 3 h (≈ 20 h pour un compte seul). |
| Sessions à la demande | hub 1.36.0, ext. 0.57.0 | Le hub éteint / rallume les sessions (Linux) avec l'accord de l'extension ; garde-fou indépendant. | Voir [Limites](LIMITES-ET-MISES-EN-PLACE.md#3-la-machine--mémoire-disque-processeur). |
| Fonctions | hub 1.37–1.42 | Administration, téléphone, analyse des ventes, filtres, achat auto, ajout de compte. | — |
| Relectures indépendantes | hub 1.43–1.44 | Corrections, dont : **ventes et totaux du jour SQLite réécrits seulement s'ils changent**. | ~11 Gio / jour d'écritures évitées. |
| Relecture globale | hub 1.64.0, ext. 0.77.0 | Blocage mutuel supprimé ; calcul lourd hors du contact ; collection gardée en mémoire par l'extension (écriture ≤ 1 / 20 s). | Pont p95 **5,0 s → 14 ms** ; pages du site de nouveau fluides. |
| **Se fier aux envois** | hub 1.65.0, ext. 0.78.0 | Le hub sert les **valeurs reçues** au lieu de décoder les profils, à 3 conditions : Chrome tourne (même processus que lors de l'état complet), contact depuis moins de 5 min, état complet reçu depuis le dernier lancement de ce Chrome. Sinon le disque. Contrôle par le disque toutes les 30 min par compte ; écart → contrôle chaque minute ; > 10 min → retour au disque et état complet redemandé. | Condition préalable trouvée : `chrome.storage.session` vidé par le rechargement de l'extension faisait perdre la dernière ligne de journal (écarts durables) → clés à envoyer recopiées avant chaque rechargement. Premier contrôle : 598 clés égales, 0 écart durable. |
| **Collection en IndexedDB** | hub 1.66.0, ext. 0.79.0 | L'extension range la collection dans la table IndexedDB `collection` (une ligne par exemplaire) ; le hub sait la relire sur le disque (table retrouvée par son nom, ordre et doublons gardés). | Écriture locale de 10 cartes changées : 17,7 Mo → ~15 Ko. **Installer le hub avant l'extension** ; pas de retour à un hub < 1.66 ensuite. |
| **Collection par différences** | hub 1.67.0, ext. 0.80.0 | L'extension n'envoie que les lignes changées depuis la dernière version **acceptée** par le hub. | Grosse collection : 13,6 Mo par changement → ~0,5 Ko. |

## 5. Après : fonctionnement actuel

```
  Extension (chaque session)                         Hub (server.py)
  ───────────────────────────                        ─────────────────────────────────────────
  chrome.storage.local (petites clés)                SyncCheck : valeurs reçues par compte
  IndexedDB « wma » : collection (lignes),             ├─ fiables ? (Chrome vivant, contact < 5 min,
     prix de ses cartes, tirages 48 h                  │   état complet reçu) → servies aux pages
        │                                              └─ sinon : relecture du disque (leveldb_ro, idb_ro)
        │ poll chaque minute ─────────────────────▶  pont /api/bridge/poll
        │   (état, prix poussés, colDiff annoncé)      ├─ réponse : demande, réglages, prix (≤ 2 000)
        │                                              │   syncFull / colOk / colResync
        │ sync (clés marquées, colDiff) ──────────▶  /api/bridge/sync ─┐
        │                                                               ▼
        │                                            data/hub.db (SQLite, WAL)
        │                                              ├─ prices : pool unique (seq croissant)
        │                                              └─ sales, listings, pulls, discards, tags,
        │                                                 daily, achievements, snipe_spend
        │                                                 (fil d'écriture unique, sans doublon,
        │                                                  réécrit seulement si changé)
        │                                            data/*.json : file, échanges, alertes, réglages
```

### 5.1 Envois de l'extension (`/api/bridge/sync`)

- L'extension marque chaque écriture d'une des clés lues par le hub (collection, état, réglages, ventes, journal,
  étiquettes, enchères auto, vente en boucle, ventes à prix fixe…) et l'envoie après le contact suivant : **valeur
  entière de la clé**, 3 Mo au plus par envoi (une clé plus grosse part seule), un envoi à la fois, repoussé à moins de
  3 min d'une mise d'enchère auto.
- Les marques sont gardées en mémoire de session et recopiées dans `chrome.storage.local` avant un rechargement
  volontaire.
- **Repères** : `upto` (« tout ce qui a été écrit avant cette heure est envoyé ») et `syncUpto` (contact sans envoi en
  attente) ; le hub s'en sert pour « Collection puis prix » (au lieu de l'heure de relecture du disque).
- **`syncFull`** : le hub demande un état complet (à son démarrage, après un écart, pour un compte oublié).
  **`syncFresh`** : l'extension annonce qu'elle a redémarré sans ses marques (import, rechargement manuel, lancement de
  Chrome) → le hub oublie ses valeurs et redemande UN état complet.

### 5.2 Collection par différences

- Format des lignes, le même que la table IndexedDB : clé `identifiant#n` (n = rang de l'occurrence, car l'identifiant
  n'est pas unique), valeur `{o: rang, c: carte}` ; ligne 0 = `{n: nombre de lignes, top: métadonnées}`.
- Le contact du hub annonce `colDiff: true` ; l'extension envoie `colDiff {base, rev, puts, dels, meta}` hors des clés.
- Le hub applique la différence et répond **`colOk`** ; l'extension ne retient sa nouvelle base que sur cette réponse
  (base gardée sous forme d'empreintes dans `chrome.storage.session` pour survivre aux réveils du service worker).
- Base inconnue (hub redémarré, compte oublié) ou nombre de lignes incohérent → **`colResync`** : rien n'est appliqué,
  la version gardée par le hub reste intacte, l'extension renvoie tout une fois. Différence vide = rien à recalculer.

### 5.3 Valeurs de confiance et contrôle par le disque

- Les valeurs reçues sont servies tant que : Chrome tourne (identifiant de processus inchangé depuis l'état complet),
  contact depuis moins de 5 min, extension assez récente, aucun écart durable.
- Un Chrome éteint (session à la demande) → valeurs oubliées tout de suite ; le disque est relu s'il change.
- Contrôle : relecture du disque toutes les 30 min par compte et comparaison par empreinte ; disque plus récent que
  `upto` (tâche longue en cours) → contrôle remis à plus tard ; extension qui n'envoie plus rien depuis 15 min alors que
  le disque change → retour au disque ; lecture partielle de la table IndexedDB (nombre de lignes vérifié) → valeur
  précédente gardée.
- `/api/data` indique la source de chaque compte (« envois » ou « disque ») ; Administration → `sync` donne les
  compteurs (`diskReads`, `pushBuilds`, `colDiffs`, `colFull`, `colResync`, écarts).

### 5.4 Calculs SQL

- Ventes (liste et nombre), défausses, mises en vente sur 24 h, succès, dépenses des enchères auto, statistiques par
  tranche de score et « Ce qui se vend » sont calculés à partir de `hub.db`.
- Cartes « suspectes » (invendues N fois depuis la dernière vente) : requête SQLite toutes les 10 min, hors de tout
  verrou du pont (6,8 s → 0,04 s).
- Écritures : un seul fil, transactions courtes, `PRAGMA synchronous=NORMAL` (sûr en WAL après une coupure, sans fsync
  à chaque transaction) ; un prix plus ancien n'écrase jamais un plus récent ; lignes réécrites seulement si elles
  changent ; repère de versement au plus toutes les 10 min.

### 5.5 Ce qui reste du modèle « avant »

La relecture des profils (`leveldb_ro.py`, `idb_ro.py`) est gardée comme **secours** : compte muet, Chrome éteint,
démarrage du hub, extension trop ancienne, contrôle toutes les 30 min. Elle suppose que les profils sont dans
`<base>/instance-<nom>/` sur la même machine et que l'identifiant de l'extension est connu du hub.

## 6. Bilan chiffré

| Indicateur | Avant (19–20/12) | Après |
|---|---|---|
| Mémoire du hub | 2,2–3,3 Go | 0,5–0,6 Go en moyenne avec une vingtaine de comptes (22/12), pire 0,85 Go ; ~0,6–0,8 Go le 23/12 |
| Processeur du hub | ~25 % d'un cœur | ~5 % (−79 %) |
| `/api/cards` | 2,6 s (p95 9,3 s) | 0,47–0,6 s avec une vingtaine de comptes (−82 %) |
| Pont (contact) | réponses > 30 s sous charge | p95 14 ms, max 181 ms |
| Pool de prix | une copie par extension, ~105 000 prix chacune | 1 copie (~195 000 prix, base de 75 Mo) ; ~0,5 Mo de prix par extension (−96 %) |
| Collection envoyée au hub | 993 Mo en 5,8 h | quelques Ko par changement |
| Écriture locale d'une grosse collection | 17,7 Mo par écriture | ~15 Ko |
| Écritures SSD totales | ~5,5 Gio / jour par session | ~4,3 Gio / jour par session avant le correctif BrowserMetrics ; ~1,5 Gio / jour par session attendu avec BrowserMetrics en tmpfs (non remesuré sur 24 h) |
| Relevé des prix d'une grosse collection | ~20 h (un compte) | moins de 3 h (une douzaine de comptes) |

L'objectif « écritures SSD ÷ 3 à 5 » n'était pas atteint par la seule refonte : la cause principale (BrowserMetrics)
n'a été trouvée qu'à la fin. La mesure de 24 h après ce correctif n'a pas été faite.

## 7. Ce qui reste à faire, idées

- **Mesurer 24 h** après le passage de BrowserMetrics en tmpfs, puis décider du mode « à la demande » (gain réduit à
  ~1 Gio / jour).
- **Historique des ventes de l'extension en une table IndexedDB** (au lieu de deux clés de ~0,4 Mo réécrites à chaque
  vente) et **mots-clés à part** : gain estimé faible (~0,5 Mo par écriture).
- **`/api/data` allégée** : journaux et ventes seulement s'ils changent (~−90 % de volume pour la page).
- **Étaler les états complets** demandés après un redémarrage du hub.
- **Long-poll** (délai ~1 s au lieu de ≤ 60 s) : écarté jusqu'ici ; utile seulement si un jour un délai de 60 s gêne
  (enchères très courtes).
- **Mettre en cache** la lecture du `manifest.json` (relu à chaque contact).
- **Mode « lectures sans onglet »** : essayé sans repli sur plusieurs comptes ; à généraliser ou retirer.
- Pour un portage hors Linux : rendre facultatives la gestion des sessions et la relecture du disque (le pont, la base
  et les pages n'en dépendent pas). Point clé : le hub ne se fie aux envois d'une extension que s'il connaît le
  processus de son Chrome, repéré dans `/proc`. Sans `/proc` (macOS, Windows), `chrome_main_pids()` renvoie une liste
  vide : aucun Chrome n'est vu « en marche », le hub relit donc toujours le profil sur le disque (plus lourd, non testé
  sous Windows). Un portage devrait repérer les processus autrement (par exemple avec le module `psutil`).
