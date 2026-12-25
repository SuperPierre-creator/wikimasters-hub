# WikiMasters avec hub

Ensemble d'outils pour jouer à [WikiMasters](https://www.wiki-masters.com) (jeu de cartes à collectionner : paquets,
enchères, échanges, monnaie « W » appelée wikibidous) avec **plusieurs comptes**, chacun dans sa propre session
Google Chrome, pilotés depuis **un tableau de bord web commun** sur le réseau local.

Le projet comprend trois parties :

| Dossier | Partie | Rôle |
|---|---|---|
| `assistant/` | **WikiMasters Assistant** (extension Chrome, version 0.80.0, Manifest V3) | Travaille dans chaque session : ouverture des paquets, prix, vente en boucle, enchères auto, étiquettes, défausse, échanges… Fonctionne seule ; avec le hub, elle reçoit des demandes et lui envoie ses données. |
| `hub/` | **HubMasters** (serveur Python, version 1.67.1, port 8090 par défaut) | Tableau de bord de tous les comptes (PC et téléphone), file de demandes, pool de prix partagé, alertes du marché, achat auto, échanges automatiques, sessions à la demande, mémoire longue SQLite. |
| `sessions/` | **Lanceur de sessions Chrome** (Linux) | Une session Chrome par compte (profil séparé), lancée dans une unité systemd utilisateur ; garde-fou ; exemples d'unités. |

Une version **autonome** de l'extension (sans hub) existe à part ; ce dépôt-ci est la version « avec hub ».

> **Compatibilité : Google Chrome uniquement.** L'extension n'est testée que sur Google Chrome (version 159 en
> décembre 2026). Les autres navigateurs Chromium récents (Edge, Brave, Chromium) ne sont pas garantis. Firefox n'est
> pas pris en charge : l'extension l'a été un temps (versions 0.24 à 0.60), puis ce support a été retiré ; s'il reste
> des traces dans le code, elles ne sont ni maintenues ni testées.

> **Avertissement.** Automatiser un jeu peut être contraire à ses règles. Le site surveille les comportements
> suspects (vérification anti-robot, compteur de triche côté serveur). Le projet a été conçu pour rester sobre (rythme
> limité, aucune action dans les fenêtres de vérification), mais l'usage reste sous votre responsabilité.

## Sommaire

- [Aperçu](#aperçu)
- [Architecture](#architecture)
- [Compatibilité par système](#compatibilité-par-système)
- [Démarrage rapide](#démarrage-rapide)
- [Plan de la documentation](#plan-de-la-documentation)
- [Vocabulaire](#vocabulaire)
- [Licence](#licence)

## Aperçu

Captures faites avec des **données simulées** (six comptes inventés : Lune, Ombrelle, Corail, Azur, Sorbier, Galet ;
cartes et montants inventés), sans session Chrome réelle ni connexion au site. Pour les refaire ou essayer
l'interface : `python3 hub/tools/apercu.py` (voir [docs/REPRISE.md](docs/REPRISE.md#aperçu-avec-des-données-simulées)).

### Le hub (HubMasters)

![Hub, vue d'ensemble](docs/captures/hub-vue-ensemble.png)
*Vue d'ensemble : solde, valeur, tirages et ventes de tous les comptes, état de chaque session.*

![Hub, évolution](docs/captures/hub-evolution.png)
*Évolution : une courbe par compte (ici le solde sur 30 jours).*

![Hub, collections](docs/captures/hub-collections.png)
*Collections : les cartes de plusieurs comptes dans un seul classement, avec prix partagés, ventes en cours et prix fixes des L+.*

![Hub, ventes](docs/captures/hub-ventes.png)
*Ventes : ventes des dernières 24 h par compte, vente en boucle, statistiques par tranche de score.*

![Hub, alertes](docs/captures/hub-alertes.png)
*Alertes : légendaires suivies mises en vente sur le marché, enchère auto en un clic et achat automatique.*

![Hub, administration](docs/captures/hub-administration.png)
*Administration : sessions toujours allumées ou à la demande, version de chaque extension, requêtes par minute.*

### L'extension (dans chaque session)

L'interface est la même que celle de la version autonome ; d'autres captures du tableau de bord se trouvent dans le
README de la version autonome.

<p align="center"><img src="docs/captures/extension-popup.png" alt="Popup de l'extension" width="300"></p>
<p align="center"><em>La popup : prochaine ouverture automatique, paquets restants, raccourcis et réglages principaux.</em></p>

![Extension, Plus chères et vente](docs/captures/extension-plus-cheres.png)
*Tableau de bord de l'extension, « Plus chères et vente » : collection du compte classée par prix moyen, filtres et mise en vente.*

## Architecture

```
                         Internet
   ┌──────────────────────────────────────────────────────┐
   │  wiki-masters.com : /api/* (marché, collection, prix, │
   │  paquets, échanges, solde) + base Supabase du site    │
   │  (étiquettes, succès, descriptions, liste de souhaits)│
   └──────────────▲───────────────▲───────────────▲───────┘
                  │ HTTPS (cookies de chaque compte)
   ┌──────────────┴───┐ ┌─────────┴────────┐ ┌────┴─────────────┐
   │ Session Chrome A │ │ Session Chrome B │ │ Session Chrome … │   un profil Chrome
   │  extension       │ │  extension       │ │  extension       │   (--user-data-dir)
   │  (service worker,│ │                  │ │                  │   par compte du site
   │   pages du site) │ │                  │ │                  │
   └───────┬──────────┘ └────────┬─────────┘ └────────┬─────────┘
           │ HTTP local 127.0.0.1:8090, toutes les minutes (« poll »)
           │ + envois de données (sync, prix, alertes…)
   ┌───────▼──────────────────────▼──────────────────────▼─────────┐
   │ HubMasters (server.py, Python 3, bibliothèque standard)        │
   │  - pont /api/bridge/* (réservé à la machine elle-même)         │
   │  - file des demandes, pool de prix, alertes, achat auto,       │
   │    échanges automatiques, sessions à la demande                │
   │  - data/hub.db (SQLite, WAL) + data/*.json                     │
   │  - relecture des profils Chrome sur disque (secours)           │
   └───────┬──────────────────────────────┬────────────────────────┘
           │ HTTP sur le réseau local     │ démarre / arrête les sessions
           ▼ (adresses autorisées)        ▼ (Linux : systemd + lanceur)
   Navigateur du PC ou du téléphone   sessions/ (lanceur, garde-fou)
   (tableau de bord, mot de passe
    pour les actions sensibles)
```

Points clés :

- **L'extension est autonome** : sans hub, elle fait tout son travail de compte (ouverture, ventes, enchères,
  étiquettes…). Le hub ajoute la vue d'ensemble, la coordination entre comptes et la mémoire longue.
- **Le hub ne contacte jamais le site.** Toutes les requêtes au site partent des extensions, au rythme propre à chaque
  compte (≤ 25 requêtes par minute).
- **Le hub et les sessions Chrome tournent sur la même machine** : l'extension contacte le hub à l'adresse fixe
  `http://127.0.0.1:8090` et le pont n'accepte que la machine elle-même. Le tableau de bord, lui, est consultable depuis
  le réseau local.
- **Aucune action irréversible sans confirmation** (vente, défausse, retrait d'étiquette, achat) ; les actions
  sensibles du hub demandent son mot de passe.

## Compatibilité par système

| Élément | Linux | macOS | Windows |
|---|---|---|---|
| Extension (dans Google Chrome) | ✅ testé | ✅ en principe (non testé) | ✅ en principe (non testé) |
| Hub : tableau de bord, pont, pool de prix, alertes, échanges, achat auto | ✅ testé | ✅ en principe : Python 3 standard (non testé) | ✅ en principe : Python 3 standard (non testé) |
| Hub : relecture des profils sur disque (secours) | ✅ | ✅ en principe | ⚠ non testé (fichiers ouverts par Chrome) |
| Hub : se fier aux envois des extensions plutôt qu'au disque | ✅ (repère les Chrome en marche via `/proc`) | ❌ pas de `/proc` : relecture du disque à chaque fois (plus lourde) | ❌ idem |
| Hub : sessions à la demande, outil « Ajouter un compte » | ✅ (systemd, `/proc`, raccourcis GNOME) | ❌ à désactiver | ❌ à désactiver |
| Lanceur `sessions/`, unités systemd, garde-fou | ✅ | ❌ (équivalent manuel ou launchd, voir INSTALLATION) | ❌ (raccourcis Chrome, voir INSTALLATION) |
| Tests de l'extension (script bash + Chrome sans affichage) | ✅ | ✅ en principe | via WSL ou Git Bash |
| Tests du hub (`unittest`) | ✅ | ✅ en principe | ✅ en principe |

Sans `/proc` (macOS, Windows), le hub ne peut pas savoir si le Chrome d'un compte tourne : il ne se fie donc jamais
aux valeurs envoyées par l'extension et relit le profil sur le disque (plus de processeur et de mémoire, et le risque de
fichiers verrouillés par Chrome sous Windows). Tout continue de fonctionner, en plus lourd.

Le hub n'utilise que la bibliothèque standard de Python ≥ 3.8. Seule une fonction annexe, propre à Linux, utilise en plus
un module facultatif : Pillow (`PIL`, voir `hub/requirements-optional.txt`), pour dessiner l'icône d'un compte
ajouté depuis le hub. Sans lui, le reste
fonctionne.

## Démarrage rapide

Pas à pas complet (Linux, macOS, Windows) : [docs/INSTALLATION.md](docs/INSTALLATION.md). En bref, sous Linux :

1. **Un profil Chrome par compte.** Créez un dossier de profils (par défaut `~/.wikimasters-profiles/instance-<nom>`) et
   lancez une session par compte avec le lanceur de `sessions/` (unités systemd). Pour un simple essai,
   `google-chrome --user-data-dir=<dossier>` suffit, mais un Chrome lancé depuis un terminal meurt avec lui : en usage
   durable, passez par le lanceur (voir INSTALLATION §3).
2. **Dans chaque session** : connectez-vous au site, ouvrez `chrome://extensions`, activez le **Mode développeur**,
   cliquez sur **Charger l'extension non empaquetée** et choisissez `assistant/extension/`.
3. **Lancez le hub** : `cd hub && python3 server.py` (voir les variables d'environnement dans INSTALLATION), puis
   choisissez son mot de passe : `python3 server.py --mot-de-passe`.
4. Ouvrez `http://127.0.0.1:8090` : chaque compte apparaît dans la minute qui suit son premier contact.
5. Réglez chaque extension (popup et tableau de bord) : ouverture automatique, vente en boucle, étiquettes… Rien
   n'est automatisé à l'installation (ouverture automatique coupée, aucune règle, aucun acheteur, échange automatique
   coupé). Restent actifs par défaut : l'affichage sur le site, la réclamation des succès, la pause de nuit (n'agit que
   si l'ouverture automatique est activée) et les étiquettes automatiques « Légendaire » et « Achetée » (désactivables).

## Plan de la documentation

| Document | Contenu |
|---|---|
| [docs/RESUME.md](docs/RESUME.md) | Résumé des fonctionnalités (extension et hub), 2 pages. |
| [docs/FONCTIONNALITES-EXTENSION.md](docs/FONCTIONNALITES-EXTENSION.md) | Toutes les fonctions de l'extension en détail, seule et avec le hub, réglages et valeurs par défaut. |
| [docs/FONCTIONNALITES-HUB.md](docs/FONCTIONNALITES-HUB.md) | Tous les onglets et cartes du hub, Administration, actions, automatismes. |
| [docs/LIMITES-ET-MISES-EN-PLACE.md](docs/LIMITES-ET-MISES-EN-PLACE.md) | Limites découvertes (site, Chrome, machine, hub), mesures datées, et ce qui a été mis en place pour chacune. |
| [docs/ARCHITECTURE-HUB-AVANT-APRES.md](docs/ARCHITECTURE-HUB-AVANT-APRES.md) | Le hub avant (lecture des profils sur disque) et après la refonte (SQLite, envois directs, différences), avec les mesures. |
| [docs/REPRISE.md](docs/REPRISE.md) | Guide de reprise : arborescence, protocole extension ↔ hub, stockage, tests, procédure de mise à jour, règles de conception, pièges, idées. |
| [docs/INSTALLATION.md](docs/INSTALLATION.md) | Installation pas à pas (Linux, macOS, Windows), variables, réseau, sécurité. |
| [docs/API-DU-SITE.md](docs/API-DU-SITE.md) | Routes du site connues et formats observés (décembre 2026). |
| [docs/HISTORIQUE.md](docs/HISTORIQUE.md) | Historique condensé des versions et des choix. |

L'historique des versions (extension et hub) est résumé dans [docs/HISTORIQUE.md](docs/HISTORIQUE.md) ; le code est
commenté (voir la convention des commentaires dans [docs/REPRISE.md](docs/REPRISE.md)).

## Vocabulaire

| Terme | Sens |
|---|---|
| **Session** | Un Chrome lancé avec son propre profil (`--user-data-dir`), connecté à un compte du site. |
| **Compte** (dans le hub) | Une session vue par le hub, identifiée par le nom de son dossier de profil (`instance-<nom>`). |
| **Rareté** | C (commune), PC (peu commune), R (rare), SR, UR, L (légendaire). **L+** = légendaire « brillante » (`is_shiny`). |
| **Exemplaire** | Une carte possédée (`user_card`, identifiant propre) ; une même carte du catalogue peut être possédée en plusieurs exemplaires. |
| **W, wikibidous** | Monnaie du jeu. |
| **Étiquette** | Étiquette (tag) posée sur un exemplaire, sur le site. L'extension s'en sert comme protection (une carte étiquetée n'est pas vendue automatiquement). |
| **Poll / contact** | Requête de l'extension vers le hub, chaque minute : elle annonce son état, le hub répond avec une demande éventuelle et des réglages. |
| **Demande du hub** | Tâche confiée à une extension depuis le hub (charger la collection, compléter les prix, défausser, étiqueter, échanger…). |
| **Pool de prix** | Prix des cartes relevés par tous les comptes, gardés une fois par le hub et redistribués. |
| **Pause de nuit** | Plage de 6 h environ, tirée au hasard chaque nuit, pendant laquelle l'extension n'ouvre pas de paquets ni ne fait de lectures de fond. |
| **Session à la demande** | Session éteinte par le hub quand elle n'a rien à faire, rallumée juste avant ses tâches (Linux). |

## Licence

Distribué sous **licence MIT** (voir le fichier [`LICENSE`](LICENSE)) : chacun peut utiliser, copier, modifier,
redistribuer ou intégrer ce code, y compris dans un autre projet, à condition de conserver la mention de copyright
(« Les contributeurs de WikiMasters Assistant ») et le texte de la licence. Le logiciel est fourni « tel quel »,
sans aucune garantie : les auteurs ne sont pas responsables des conséquences de son utilisation (par exemple
une restriction de compte décidée par le site).
