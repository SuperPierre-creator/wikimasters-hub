# Limites découvertes et ce qui a été mis en place

Fiche tirée des essais et des mesures faits en **novembre–décembre 2026** (dates indiquées au format jour/mois). Les
chiffres viennent d'essais réels sur le site, de traçages (bpftrace, `/proc`, cgroups) et de deux campagnes de mesure de
24 h sur un PC Linux de bureau faisant tourner une vingtaine de sessions Chrome et le hub. Le site peut changer à tout moment :
**revérifiez avant de vous fier à un chiffre**.

## Sommaire

1. [Le site wiki-masters.com](#1-le-site-wiki-masterscom)
2. [Chrome et Manifest V3](#2-chrome-et-manifest-v3)
3. [La machine : mémoire, disque, processeur](#3-la-machine--mémoire-disque-processeur)
4. [Le hub](#4-le-hub)
5. [Ventes : ce que disent les données](#5-ventes--ce-que-disent-les-données)
6. [Inconnues restantes](#6-inconnues-restantes)

---

## 1. Le site wiki-masters.com

### 1.1 Requêtes par minute (« automation_limit »)

| Constat | Mise en place |
|---|---|
| **01/12** — `GET /api/marketplace/cards/{id}/price-history`, cartes différentes : sans pause → **403** `{"code":"automation_limit","error":"Trop de requêtes automatisées…"}` à la **31e** requête (30 en 6,6 s) ; à 2 / s → 403 à la 31e aussi (30 en 21 s), débloqué **~60 s après la 1re requête** de la série ; à 1 toutes les 2,1 s (~28 / min) → 45 / 45 acceptées. Pas de 429, pas d'en-tête de limite. | Prix espacés d'au moins 2,5 s, ≤ 25 / minute glissante ; sur 403 `automation_limit` : pause de 65 s puis un seul nouvel essai. |
| **20/12** — La limite (~30 à 37 / min) est **par compte, pas par adresse IP** : 2 comptes à 24 / min chacun (48 / min depuis la même IP) pendant 2 min → 96 / 96 acceptées ; 1 compte à ~43 / min → 37 acceptées puis 8 × 403. | **Compteur unique par compte** (`siteSlot`, extension 0.51.0) pour TOUTES les requêtes de l'extension : plafond 25 / min ; lectures de fond ≤ 20 / min espacées de 3 s (réserve 5 ; 10 sur le compte qui surveille le marché ou à < 10 min d'une enchère auto ; 24 à < 3 min d'une mise) ; actions « high » jusqu'au plafond ; mise d'enchère auto « critical », jamais retardée. Tout 429 ou `automation_limit` met le compte en attente 65 s. Côté hub : pause de 15 min **pour ce compte seulement** après un blocage (avant : tous les comptes). |
| Le hub, en supposant une limite par IP, ne laissait travailler qu'1 compte pour les prix et 2 en tout. | Limites de la file relevées (plusieurs comptes en parallèle, réglable) et **pool partagé** des prix (lots de 50 répartis entre comptes). |
| Les requêtes faites par les pages du site elles-mêmes (page Paquets pendant l'ouverture, Collection, Échanges) et les appels Supabase ne passent pas par le compteur. | Couvertes par la réserve de 5 / min (sans preuve mesurée). Piste : compter `POST /api/packs/open` vu par `hook.js`. |
| **21/12** — Un compte **récent** (créé le jour même) est bloqué après **~15 requêtes en 1 min**, là où les anciens tiennent 20–25 / min. | Le hub envoie un plafond de **12 / min** (lectures de fond ≤ 8) aux comptes de moins de 14 jours et ne les fait pas aider au pool. Levée automatique à 14 jours (à surveiller : remonter par paliers si les 403 reviennent). |
| Le 20/12, avant le compteur unique, un compte qui surveillait le marché en plus d'un relevé de prix atteignait 25–28 / min (blocages à deux reprises dans la journée). | Avec le compteur : 15 / min stables sur ce compte, aucun blocage. En régime normal, chaque compte utilise moins de 10 % de son plafond (~0,7 à 3,5 req / min). |

### 1.2 Paquets

| Constat | Mise en place |
|---|---|
| Recharge : **1 paquet toutes les 10 min, 10 au maximum** (code du site ; compte PRO : 3 min, 20). | Ouverture « au bon moment » : 10 à 30 min avant la réserve pleine (~toutes les 70–90 min). |
| **120 paquets par fenêtre FIXE de 24 h** (01/12 : 127 paquets acceptés sur 24 h glissantes ; le refus 429 `rate_limit_daily` donne `retry_after` = remise à zéro). | Pause de nuit d'un seul tenant, horaire aléatoire (objectif 115–119 / 24 h) ; garde-fou à 119 depuis la remise à zéro connue ; attente de `retry_after` sur 429. |
| L'ouverture n'existe qu'en appuyant sur la page ; une route `/api/packs/*` appelée directement serait un comportement de robot évident. | Ouverture « en direct » (Espace sur `/pulls`), réponses lues par `hook.js` ; aucune route `/api/packs/*` dans la liste blanche. |
| Fenêtre de vérification pendant l'ouverture : elle se valide souvent seule en **3–4 s** et le site ouvre alors le paquet **de lui-même ~3 s plus tard** (constaté le 30/11). Sa fenêtre n'a pas le rôle `dialog`. | Une seule attente de 6 s (20 s au début, ramenée à 6 s le 11/12), détection par l'absence de l'écran du paquet, reprise en regardant ce qui est affiché (cartes → révéler ; paquet → Espace). Jamais d'action dans la fenêtre. |
| À 0 paquet, Espace n'envoie aucune requête : la réponse du site « plus de paquet » reste inconnue. | Lecture du compteur affiché « N / 10 paquets disponibles ». |
| Onglet en arrière-plan : minuteries de la page ralenties par Chrome (04/12 : une ouverture a tourné 1 h 30 avec 1 tour toutes les 9 min). | Options de lancement `--disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding` ; durée maximale d'une ouverture (12 min dans la page, 15 min en tout) ; libération des ouvertures orphelines. |
| 19/12 : si le premier onglet d'un Chrome est la page Collection, l'ouverture en direct peut rester bloquée sur la 1re carte. | Constaté, non corrigé (contournement : ne pas garder la page Collection en premier onglet). |

### 1.3 Marché et enchères

| Constat | Mise en place |
|---|---|
| Une enchère **invendue ou annulée** rend la carte sous un **nouvel identifiant** d'exemplaire (« vous ne possédez plus la carte »). | Relecture de la seule carte rendue (`q=titre`), un nouvel essai avec le nouvel identifiant ; badge « à recharger ». |
| Vente réglée **~3 s** après la fin de l'enchère. | Relecture des enchères juste après chaque fin. |
| **5 enchères simultanées** par compte (« Limite de 5 »). | La vente en boucle remplit les places libres ; le prix fixe des L+ est prioritaire. |
| Mise minimale = mise de départ sans mise, sinon `max(ceil(1,1 × mise actuelle), mise actuelle + 1)` (calcul flottant : 100 → 111). Mise débitée puis remboursée si surenchéri. **Une mise dans les 10 dernières secondes prolonge la fin de 60 s.** | L'enchère auto mise seulement le minimum, 11 s avant la fin par défaut, relit l'enchère après chaque mise (fin prolongée prise en compte). |
| La réponse à une mise ne contient pas l'identifiant du miseur ; l'historique peut contenir des achats. | Identifiant du compte lu dans le jeton de session (`sub` = `seller_id` / `bidder_id`, vérifié le 13/12), jamais appris d'un clic. |
| `POST /api/marketplace` peut répondre **« Vérification anti-bot requise. »** (01/12 : la vente en boucle avait enchaîné plus de 40 essais). | Une attente de 6 s puis un essai, puis pause de 10 min, puis attente de la prochaine ouverture de paquets prévue ; aucune rafale ; l'utilisateur fait la vérification lui-même. |
| Mise par requête refusée pour vérification. | CETTE enchère passe par le bouton « Miser » de la page (champ `aria-label="Montant de la mise"`, setter natif React), attente ≤ 6 s après le clic. |
| Mettre en vente une carte engagée dans un échange en attente → **409** « Cette carte est déjà engagée dans un échange en attente ». Le champ `pendingTradeCardIds` de la collection est **vide** (inutilisable). | La vente en boucle lit `/api/trades` et écarte ces exemplaires ; carte refusée écartée 30 min. |
| Liste du marché : **`limit` 50 au plus** (100 → 403), mise en cache côté site **~40 s**, environ **30 légendaires mises en vente par minute** (18/12) ; pas de filtre « brillante » (`shiny=1` ignoré). | Alertes : 50 dernières L toutes les 45 s, jusqu'à 3 pages si tout est nouveau ; filtre L+ fait localement (`is_shiny`). |
| Les enchères (et les notifications) ne donnent pas `is_shiny` pour les ventes faites à la main ; la clé de prix « carte\|L » ne distingue pas L et L+. | Limite connue : une vente faite à la main est rattachée par carte + rareté ; le prix moyen d'une L+ est souvent celui de la L. Relecture tenant compte de la version pour les prix fixes. |
| `GET /api/notifications` = 50 dernières, tous types ; type `marketplace_wishlist_listed` avec `auction_id`. | Surveillance des souhaits à coût fixe (1 requête + ≤ 25 détails). |
| Pas de notification « enchère gagnée » ; mais la liste `mine=1` contient `won` (sans identifiant d'exemplaire) et l'`obtained_at` de l'exemplaire reçu = `settled_at` à la milliseconde. | Étiquette auto des cartes gagnées : exemplaire retrouvé par la date (± 2 min). |

**Enchères auto : comportements vérifiés lors d'essais réels sur le site (décembre 2026, petites mises)**

- Un maximum inférieur à la mise minimale est refusé dès le panneau : rien n'est programmé.
- Annuler depuis le panneau : l'enchère passe « annulée », aucune mise n'est envoyée.
- Programmer deux fois la même enchère remplace la première (un essai avait montré deux enchères actives : corrigé).
- Sans onglet : la mise du minimum part à l'instant choisi (15 à 20 s avant la fin dans les essais) et peut gagner.
- Avec onglet d'appui : la surveillance démarre ~1 min 45 avant la fin ; si l'enchère dépasse déjà le maximum, abandon
  annoncé dans le journal.
- Contre-offre d'un autre joueur : nouvelle mise automatique en ~2 s ; contre-offre au-dessus du maximum : abandon.
- Mode boucle : enchère perdue → recherche d'une autre vente de la même carte ; s'il n'y en a pas, nouvelle recherche
  toutes les 30 min (avec une ligne de journal).
- Rechargement de l'extension pendant une enchère auto : la surveillance est replanifiée tout de suite.
- Surveillance interrompue (service worker arrêté) : relancée par le chien de garde.
- Enchère auto sur sa propre vente : refusée par le site (« C'est votre propre enchère ») et désormais dès le panneau.

### 1.4 Collection, catalogue, profils

| Constat | Mise en place |
|---|---|
| `/api/my-collection` renvoie parfois, pendant quelques minutes après un changement, une **page périmée sans étiquettes**. | Page redemandée jusqu'à 2 fois (2,5 s). |
| L'identifiant d'exemplaire **n'est pas unique** dans la collection renvoyée (ex. quelques dizaines d'identifiants en double sur une grosse collection). | Clé de stockage `identifiant#n` (rang de l'occurrence). |
| La session du site expire au bout d'**environ 1 h** ; elle ne se renouvelle pas dans un onglet `/robots.txt`. | Opérations faites de préférence dans un vrai onglet du site ; rechargement de l'onglet si besoin. |
| Catalogue : **~2,8 millions** de cartes. | Pas de « progression globale » (sans intérêt) ; progression par rareté, étiquette et liste de souhaits. |
| Collection d'un autre joueur : par pseudo seulement (par identifiant → 404), 50 / page, triée par rareté puis date d'obtention décroissante ; **filtre par étiquette ignoré**, liste d'étiquettes vide pour un visiteur ; `rarity=` accepté. | Lecture incrémentale (arrêt à la 1re carte connue + une page de sécurité par rareté : une carte invendue revient avec une nouvelle date d'obtention) ; impossible de ne lire qu'une catégorie. |
| Le filtre `rarity=` est parfois ignoré sur sa propre collection. | Repli sur la lecture complète. |
| Grosse collection (plusieurs dizaines de milliers de cartes, plusieurs centaines de pages de 50) : environ une demi-heure de lecture à 20 pages / min. | Comptes à grosse collection : nouveautés seulement chaque jour, lecture complète tous les 7 jours. |

### 1.5 Échanges

| Constat | Mise en place |
|---|---|
| **100 cartes au plus au total** par échange (données + reçues, toute répartition) et **10 000 W au plus de chaque côté** (22/12). | Plan du hub arrêté avant de dépasser 100 cartes (33 données au plus avec deux contreparties chacune) ; W tirés ≤ 8 000 ; refus de l'extension au-delà. |
| Une carte échangée **change d'identifiant** chez le nouveau propriétaire. | Relecture des cartes reçues (recherche par titre, exemplaires inconnus, les plus récents d'abord) ; cartes données retirées de la collection locale ; exemplaire déjà échangé jamais reproposé. |
| Refus « une des cartes sélectionnées n'est plus disponible » si la collection locale est en retard. | Relecture des deux collections avant tout nouveau plan pour ce donneur. |
| Page Historique des échanges : ~100 échanges, ~1 800 lignes de cartes ; une boucle d'affichage mal bornée figeait la page (~16 s de calcul toutes les 2 s, mesuré le 23/12). | Totaux seulement sur l'onglet Reçues ; chaque bloc limité à ses 2 en-têtes ; résultat mis en cache. Leçon : toute boucle du script de page doit rester bornée à un petit bloc et être mesurée sur une vraie page chargée. |

### 1.6 Préférences du site

| Constat | Mise en place |
|---|---|
| Son et thème des fêtes sont de simples valeurs `localStorage` (`wiki-masters-sound`, `wiki-masters-holiday` = « off » / « on ») lues **une fois au chargement** ; thème actif du 1er décembre au 6 janvier (~150 éléments animés). Le site peut remettre le thème malgré « off ». | Consigne du hub appliquée par l'extension sans requête ; feuille de style locale qui masque les décorations aussitôt (reposée si la page la retire) ; rechargement seulement pour réactiver. |
| Thème des fêtes animé : avec les options de lancement qui empêchent la mise en veille des fenêtres cachées, toutes les fenêtres redessinaient les guirlandes : le compositeur graphique du bureau à **28–32 % d'un cœur → 10 %** après désactivation (22/12) ; sur un autre PC, carte graphique chargée en continu. | Bouton « Thème des fêtes du site » dans l'Administration du hub. |

## 2. Chrome et Manifest V3

| Constat | Mise en place |
|---|---|
| Le service worker peut être arrêté à tout moment ; un drapeau « en cours » écrit dans le stockage survit à la tâche (04/12 : plus d'ouverture auto pendant 6 h ; tâche de prix « en cours » impossible à relancer). | Drapeaux d'activité en mémoire ; libération des tâches orphelines au réveil, par une alarme de 30 min et par la popup ; une ouverture ne survit jamais à un redémarrage du service worker (seuil 1 min). |
| Recharger une extension **efface ses alarmes**. | Toutes les alarmes recréées à chaque réveil et à l'installation. |
| Les scripts de contenu ne sont pas injectés dans les onglets ouverts avant un rechargement ; l'ancienne copie continue de tourner (« Extension context invalidated », barre en double). | Réinjection dans les onglets ouverts après une mise à jour ; chaque copie marque son interface et se retire si l'extension n'existe plus ; un seul point d'envoi protégé (`toBg`). Une erreur Chrome « ligne N » d'une copie orpheline montre la ligne du fichier ACTUEL. |
| **Redémarrer Chrome ne recharge pas le code d'une extension non empaquetée modifiée** : Chrome garde le service worker enregistré de l'ancienne version, alors que le manifeste est relu (`getManifest()` renvoie la nouvelle version). Une session redémarrée juste après une publication a annoncé la nouvelle version en exécutant l'ancien code (22/12). | Rechargement par `chrome.runtime.reload()` (piloté par le hub, session libre) ; constante `BG_VERSION` = version du manifeste (vérifiée par un test) : écart au démarrage → rechargement. **Ne jamais publier pendant un redémarrage de Chrome.** |
| `chrome.storage.session` est vidé par `chrome.runtime.reload()` (perte des clés à envoyer au hub). | Avant chaque rechargement volontaire : journal et collection écrits, liste des clés à envoyer recopiée dans `chrome.storage.local` et reprise au démarrage. |
| `chrome.storage.local` (LevelDB) **réécrit une clé en entier** à chaque écriture, puis compacte : une collection de 12,8 Mo réécrite à chaque paquet ou vente (10 cartes changées = 17,7 Mo écrits, 730 ms ; jusqu'à 108 Mo avec un compactage). | 0.77.0 : collection en mémoire, écrite au plus toutes les 20 s si elle change. 0.79.0 : table IndexedDB, une ligne par exemplaire, seules les lignes changées : **~15 Ko, 30 ms** (moyenne avec compactages 18,5 Mo → 0,54 Mo, mesuré le 23/12). |
| `chrome.storage.onChanged` livre l'ancienne ET la nouvelle valeur à chaque page abonnée : 2 × 12,7 Mo envoyés à chaque onglet du site à chaque écriture de la collection → pages figées (23/12). | Plus d'écouteur dans les pages du site : petites clés relues toutes les 3 s / 15 s, collection demandée au service worker seulement quand un petit signal de révision (`colRev`) change et si l'onglet montre des cartes. |
| Chargement d'une extension non empaquetée : **geste manuel** dans chaque profil (Mode développeur → Charger l'extension non empaquetée). L'identifiant d'une extension non empaquetée dépend du chemin du dossier. | Documenté (INSTALLATION). L'identifiant doit être connu du hub (lecture des profils, contrôle de l'origine du pont). |
| Les scripts injectés dans le monde de la page (`world: MAIN`) peuvent être imités par la page. | Limite acceptée : `hook.js` ne fait que lire ; le service worker n'accepte depuis un onglet du site qu'une liste fermée de commandes. |
| **Safe Browsing** réécrit ses listes en continu : **52 % des écritures logiques** de Chrome (19,7 Gio / jour sur 38, mesure bpftrace du 20/12). | Coupé dans chaque profil (`safebrowsing.enabled=false` dans `Default/Preferences`, Chrome arrêté) ; les profils créés par le hub le sont sans Safe Browsing. Choix assumé : moins de protection contre les sites malveillants dans ces profils dédiés à un seul site. |
| **`BrowserMetrics/BrowserMetrics-*.pma`** : fichier de statistiques internes de 4 Mio projeté en mémoire, réécrit par le noyau toutes les ~30 s : **95 à 152 Mio / h par session**, nuit comprise, soit **≥ 53–56 Gio / jour** sur ~86 (≈ 2/3 du SSD, mesuré le 23/12). `--disable-features=PersistentHistograms` est **sans effet** sur Chrome 159. | Le lanceur remplace le dossier `BrowserMetrics` du profil par un lien vers un dossier en mémoire (`$XDG_RUNTIME_DIR/chrome-metrics/<profil>`, tmpfs) à chaque lancement (Chrome supprime le lien, le lanceur le repose). Mesuré : 180 Kio / 2 min au lieu de 4 452. Attendu : SSD ~86 → ~30–35 Gio / jour. |
| Cache HTTP : ~480 Mo par profil sur le disque, mais seulement ~0,37 Gio / jour d'écritures pour tout le processus réseau. | Rien (le plafonner ne ferait gagner que de la place). |
| Firefox (historique) : un `Promise.reject(...)` renvoyé dans un `.then()` de script de contenu devient « non-unwrappable cross-compartment wrapper ». | Support Firefox retiré le 20/12 (Chrome seulement). |

## 3. La machine : mémoire, disque, processeur

| Constat (date) | Mise en place |
|---|---|
| **Mémoire par session Chrome** : 0,5–0,65 Go (11/12) ; 0,55–0,7 Go pour un compte ordinaire et ~1,2 Go pour une grosse collection (20/12) ; 661 Mio en moyenne par session (22/12), montée lente jusqu'à ~740 Mio pour les sessions neuves. Une session à la demande allumée : ~330 Mo, 1,6 % d'un cœur. Le Chrome principal d'un utilisateur : ~0,75 Go. | Compter ~0,7 Go par session + ~1 Go pour le hub + une marge. |
| 19/12, machine trop juste en mémoire : un Chrome tué par le noyau (manque de mémoire) alors que le hub occupait 3,8 Go. | Hub allégé (voir §4) ; unité du hub avec `OOMScoreAdjust=900` (le hub est sacrifié avant un Chrome, redémarrage en 10 s), `MemoryHigh` / `MemoryMax` ; ajout de mémoire. |
| **Ne jamais lancer Chrome depuis un terminal** (ou un outil qui l'exécute dans son groupe de processus) : ses processus restent dans le groupe du terminal, sont tués avec lui, et un manque de mémoire dans ce groupe a tué le programme parent (25/11). | Chaque session tourne dans sa propre unité systemd utilisateur (`systemd-run --user`, `OOMPolicy=continue`). |
| **Écritures SSD** : ~5,5 Gio / jour par session (19–20/12) ; ~4,3 Gio / jour par session (22/12) ; ~3,7 Gio / jour par session le 23/12 avant le correctif BrowserMetrics. Répartition logique le 20/12 : Safe Browsing 52 %, `chrome.storage` de l'extension 28 %, IndexedDB 6 %, cache HTTP 4 %, indexeur de fichiers du bureau 2 %. Écart disque / logique × 2,4 (journal ext4, ~600 fsync / h par Chrome). Le 22/12, dans les écritures de l'extension : collection ~45 %, historique des ventes ~23 %, liste des titres gardés ~15 %, journal ~5 %. | Safe Browsing coupé ; journal regroupé (1 écriture / 2 s) ; IndexedDB en transactions « relaxed » ; titres gardés et mots-clés envoyés ≤ 1 / 30 min ; collection en IndexedDB ligne par ligne ; BrowserMetrics en tmpfs. Restent : historique des ventes en une table, mots-clés à part (gain estimé faible). |
| **Sessions à la demande** (22/12, sur quelques comptes) : éveillées 37 % du jour, 0 % la nuit, ~27 allumages par jour et par compte (dont ~80 % pour les paquets) ; un réveil ≈ 10 s de processeur + 10–15 Mo écrits. Gain par compte : mémoire ~0,25 Go en moyenne, processeur négligeable, écritures ~2 Gio / jour — gain qui tombe à **~0,2 Gio / jour** une fois BrowserMetrics en tmpfs. Mesure du 23/12 sur l'ensemble des sessions : écritures de ces Chrome −37 %, ~2 allumages / h par compte. | Gardé comme option par compte (Administration), à réévaluer : coût = démarrages de Chrome, retards, code de réveil / extinction. Piste : extinction seulement si rien dans les 30 min au lieu de 10. |
| Recharger toutes les extensions en même temps = rafale de relectures du site depuis la même adresse. | Rechargements étalés : 3 au plus toutes les 20 s. |
| Bureau GNOME : une session réveillée par le hub prenait le premier plan. | Réglage `org.gnome.desktop.wm.preferences focus-new-windows` = `strict` (le lanceur transmet le jeton d'activation pour qu'un clic sur l'icône passe devant). Propre à GNOME. |
| GNOME garde les icônes en cache par nom de fichier. | Pour changer l'icône d'un raccourci, changer le nom du fichier (suffixe `-v2`). |

## 4. Le hub

| Constat (date) | Mise en place |
|---|---|
| **Mémoire** : 2,2–3,3 Go et ¼ de cœur en continu (19–20/12) à décoder chaque minute les profils Chrome et à fusionner une base de prix par compte (**1,8 Go et 38 s** de calcul mesurés). | Mémoire longue SQLite, pool de prix en un exemplaire, envois directs des extensions, collection par différences (voir [ARCHITECTURE-HUB-AVANT-APRES](ARCHITECTURE-HUB-AVANT-APRES.md)) : **0,5–0,6 Go**, 5 % d'un cœur (22/12) ; ~0,6–0,8 Go le 23/12 avec une vingtaine de comptes. `malloc_trim` après chaque relecture (Linux). |
| Hub freiné par `MemoryHigh` 2,6 Go (1 068 événements « high » en une matinée, 20/12) : réponses au poll > 30 s, abandonnées par l'extension → demandes « non confirmées ». Une enchère demandée depuis une alerte est arrivée avec **11 min** de retard. | Limites relevées (4 / 5 Go) puis consommation divisée par 4 ; accusé de départ obligatoire et renvoi ; temps de réponse du pont mesuré en continu : p95 **5,0 s → 14 ms**, max 7,6 s → 181 ms (23/12). |
| **Taille des corps de requête** : 10 Ko par défaut. Un envoi de prix dans le contact (> 10 Ko) faisait refuser **tout** le contact, commandes et enchères comprises (20/12) ; 10 pages de cartes d'un contact (~75 Ko) étaient refusées (19/12). | Limites par route : contact 2 Mo, envois de données 40 Mo, demandes 32 Mo, contacts et liste de souhaits 5 Mo, alertes 2 Mo. **Toute nouvelle route qui reçoit un gros envoi doit être ajoutée à cette liste** (`body_json` dans `server.py`). |
| Collection entière renvoyée au hub à chaque changement : **993 Mo reçus en 5,8 h** (23/12 ; une grosse collection = 12,7–13,6 Mo par envoi). | Envoi par différences (extension 0.80.0, hub 1.67.0) : un petit changement ≈ 0,5 Ko. |
| `/api/cards` (toutes les collections + prix) : 2,6 s en moyenne, **9,3 s au 95e centile** ; `/api/sales-stats` 12,2 s au pire. | 0,6 s avec une vingtaine de comptes ; 0,08 s. Calculs lourds un à la fois, cache 30 s. |
| Calcul des cartes suspectes 6,8 s fait sous un verrou dans le contact ; blocage mutuel possible entre alertes et achat auto (le hub pouvait se figer). | Calcul hors verrou (0,04 s) ; verrous réordonnés (1.64.0). |
| Après un redémarrage du hub, toutes les extensions renvoient leur état complet presque ensemble (pic ~0,9 Go estimé). | Accepté ; piste : étaler les demandes d'état complet. |
| `/api/data` : ~2 Mo (450 Ko compressés) toutes les 60 s par page ouverte (~27 Mo / h sur un téléphone). | Compression gzip ; piste : n'envoyer journaux et ventes que s'ils changent. |
| Horodatages relus sur le disque sous la forme `1797781731210.0` alors que l'extension envoie `1797781731210` : faux écarts. | Comparaison normalisée. |
| Importer `server.py` dans un script de diagnostic expirait les demandes en file (avant 1.12.1). | Plus d'effet de bord à l'import ; préférer les modules de lecture (`leveldb_ro`, `pool`) dans les scripts. |
| Le hub sert `static/` depuis son dossier : changer de branche git à chaud change la page servie. | Ne jamais changer de branche dans le dossier en service ; intégrer par avance rapide. |
| Les tests Python ne chargent pas `static/app.js` : une erreur de syntaxe = page blanche. | Vérifier la page dans un Chrome sans affichage (aucune exception JavaScript) après toute modification. |
| Pas de HTTPS ni de compte utilisateur : la lecture du tableau de bord est ouverte à toute adresse autorisée. | Liste d'adresses autorisées, pont réservé à la machine, mot de passe pour les actions, en-tête maison `X-WMR: 1` + contrôle de l'origine contre les requêtes d'autres sites. **Réseau local de confiance uniquement.** |

## 5. Ventes : ce que disent les données

Analyse du 19/12 sur plus de 16 000 enchères terminées (dont ~15 000 d'une heure), sur trois semaines, puis données jusqu'au
22/12 :

- La **chance de vente** varie peu (16–24 % selon le prix), mais le **gain par enchère** suit le prix : < 20 W → 1,7 W ;
  20–50 → 8 W ; 200–500 → 45 W ; 500+ → 255 W. Par rareté : C 12,6 W, UR 66 W, L 728 W par enchère.
- Trier la vente en boucle par **score seul** a fait chuter le gain de 52 % (9,7 W par enchère au lieu de 20,1) :
  tri par **gain espéré** (score × mise) depuis.
- Mise à 0,9–1,0 × le prix moyen : 27 % vendues ; au-dessus du prix moyen : 1–5 %. Le milieu de la fourchette bas / haut
  vend le mieux.
- Tours : 30–32,5 % vendues au 1er tour, puis 18 %, 15 %, 14 %, puis ~9–11 % à partir du 5e–6e. D'où l'abandon plus tôt
  des cartes communes (« Non vendu » après 2 tours pour C / PC, 3 pour R / SR, 5 pour UR / L).
- Baisse de 10 % par tour : aucun effet net mesurable → baisse 0 % par défaut.
- 25 % des ventes partent au-dessus de la mise (prix final ≈ 1,19 × la mise).
- 38 % des couples compte + carte n'ont jamais été vendus mais ont occupé 56 % des heures de place (petites cartes, prix
  suspects).
- Le score de vente prédit moyennement (AUC 0,66) : c'est une probabilité hebdomadaire. Un modèle logistique appris sur
  les ventes (AUC 0,70) a été proposé mais **non mis en place** (voir [REPRISE](REPRISE.md#8-idées-non-réalisées-et-décisions-en-attente)).
- Prix suspects : une règle « > 99e centile avec ≤ 2 ventes récentes » était trop large (~900 enchères sur 7 jours) ;
  la règle retenue vise ~110 cartes.

## 6. Inconnues restantes

- La réponse du site quand il n'y a plus de paquet (aucune requête n'est envoyée).
- L'effet réel des requêtes non comptées (pages du site) sur la limite par minute.
- Le comportement exact des comptes récents après 14 jours.
- La surveillance côté site (`cheat_strikes`) : seuils inconnus.
- Le fonctionnement sous macOS et Windows (non testé).
