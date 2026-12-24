# WikiMasters Assistant — fonctionnalités détaillées (version 0.80.0)

Extension Google Chrome (Manifest V3), chargée « non empaquetée » en mode développeur, une copie par session Chrome.
Elle agit **sur le compte connecté dans ce Chrome**. Toutes ses données restent dans le profil Chrome
(`chrome.storage.local` et une base IndexedDB `wma`). Elle ne contacte que le site et, si présent, le hub local
(`http://127.0.0.1:8090`).

Chaque section indique ce que l'extension fait **seule** et, quand c'est le cas, ce qu'elle fait **avec le hub**.

## Sommaire

1. [Interface](#1-interface)
2. [Ouverture des paquets](#2-ouverture-des-paquets)
3. [Pause de nuit et limites quotidiennes](#3-pause-de-nuit-et-limites-quotidiennes)
4. [Succès](#4-succès)
5. [Collection, prix et classement « Plus chères »](#5-collection-prix-et-classement--plus-chères-)
6. [Score de vente](#6-score-de-vente)
7. [Mes ventes : mise en vente, annulation, suivi](#7-mes-ventes--mise-en-vente-annulation-suivi)
8. [Vente auto en boucle](#8-vente-auto-en-boucle)
9. [Vente à prix fixe des L+](#9-vente-à-prix-fixe-des-l)
10. [Enchères auto (achat)](#10-enchères-auto-achat)
11. [Liste de souhaits](#11-liste-de-souhaits)
12. [Étiquettes automatiques](#12-étiquettes-automatiques)
13. [Défausse](#13-défausse)
14. [Échanges](#14-échanges)
15. [Affichage sur les pages du site](#15-affichage-sur-les-pages-du-site)
16. [Progression, tirages, statistiques](#16-progression-tirages-statistiques)
17. [Journal, sauvegarde et transfert vers un autre PC](#17-journal-sauvegarde-et-transfert-vers-un-autre-pc)
18. [Fonctions liées au hub](#18-fonctions-liées-au-hub)
19. [Robustesse et maintenance](#19-robustesse-et-maintenance)
20. [Réglages et valeurs par défaut](#20-réglages-et-valeurs-par-défaut)

---

## 1. Interface

| Endroit | Contenu |
|---|---|
| **Popup** (icône de l'extension) | État (prochaine ouverture, pause, chrono d'attente), 4 gros boutons (Ouvrir, Succès, Enchères, Tableau), sections repliables avec interrupteurs : Ouverture automatique, Enchères auto et liste de souhaits, Affichage sur le site, Dernière ouverture ; raccourcis vers les onglets du tableau de bord et du site. Version affichée en gris à côté du titre. |
| **Tableau de bord** (`dashboard.html`) | Menu latéral groupé : *Collection* (Plus chères, Défausse, Progression), *Marché* (Enchères, Souhaits), *Activité* (Tirages, Journal), *Automatisation* (Étiquettes auto). Tuiles d'indicateurs cliquables (collection, valeur estimée, solde, ventes en cours n / max, enchères auto actives, souhaits en vente). Adresse directe d'un onglet : `dashboard.html#ranking`, `#pulls`, `#discard`, `#autotag`, `#journal`… |
| **Barre sur le site** | En haut au centre des pages du site, repliable (« WMA ◂/▸ ») et désactivable : Ouvrir les paquets, Récupérer les succès, Reprendre (si en pause), Tableau de bord, plus des boutons propres à la page (Collection : Plus chères / Défausse / Étiquettes ; Marché : Mes enchères ; Paquets : Tirages…). |
| **Panneaux dans les pages du site** | 🎯 Enchère auto (page d'une enchère), ★ Ajouter à ma liste de souhaits (profil d'un autre joueur), outils de la liste de souhaits (Toutes les cartes, filtre « Liste de souhaits »). |

- **Aucune notification Chrome** : toutes les informations passent par la popup, le tableau de bord, le Journal et la
  pastille de l'icône (nombre de paquets ouverts, ⏸ en attente, ! problème, secondes restantes pendant une attente).
- Les réglages et l'état de l'affichage (filtres, champs de la vente en boucle, panneau 🎯) sont conservés après un
  redémarrage de Chrome.

## 2. Ouverture des paquets

**Principe : ouverture « en direct ».** L'extension n'appelle jamais la route d'ouverture du site : elle affiche
l'onglet « Paquets » (`/pulls`) et **appuie sur Espace**, comme un joueur. Le site fait lui-même la requête ; un script
injecté dans la page (`hook.js`) lit la réponse pour enregistrer les cartes tirées.

Déroulement :
1. Espace ouvre le paquet ; 4 appuis révèlent les cartes 2 à 5 (0,9 à 1,7 s par carte) ; un appui de plus ramène à
   l'écran du paquet ;
2. pause de 2 à 4,5 s, puis paquet suivant, jusqu'à 0 ;
3. à 0 paquet, rien n'est fait : **le bouton payant « Rechargez 10 paquets » n'est jamais touché** ;
4. au plus 12 paquets par ouverture.

| Mode | Fonctionnement |
|---|---|
| **Bouton « Ouvrir »** (popup, barre du site) | L'onglet Paquets passe au premier plan (créé s'il n'existe pas). |
| **Ouverture automatique** (désactivée par défaut) | En arrière-plan : l'onglet n'est pas affiché, vous restez sur votre onglet. Si rien ne s'ouvre en arrière-plan, un seul nouvel essai avec l'onglet affiché. |
| Moment « au bon moment » (défaut) | Le site recharge 1 paquet toutes les 10 min, 10 au maximum. L'extension ouvre 10 à 30 min avant que la réserve soit pleine, soit environ toutes les 70 à 90 min. |
| Moment « aléatoire » | Entre deux durées réglables (15 et 40 min par défaut), jamais moins de 10 min. |

**Fenêtre ou vérification du site** : l'extension attend **6 s une seule fois** sans rien toucher. Si la page est de
nouveau utilisable (la vérification se valide souvent toute seule en 3–4 s), elle continue ; si le site a ouvert le
paquet de lui-même entre-temps, elle révèle les cartes et continue. Sinon elle arrête ; s'il s'agit d'une vérification,
elle se met en pause jusqu'au clic sur **Reprendre**. Un chrono s'affiche. **L'extension ne valide, ne ferme et ne
contourne jamais la vérification.**

Autres points :
- les ouvertures faites **à la main** sur le site sont aussi enregistrées (historique, prix, étiquettes) ;
- après une ouverture : réclamation des succès (option), prix des cartes tirées mis en file (gardée dans le stockage,
  reprise au démarrage et toutes les 30 min), instantané quotidien des statistiques ;
- une ouverture bloquée est libérée au redémarrage de l'extension ou après 15 min au plus (12 min pour la boucle de la
  page), puis la suivante est reprogrammée ;
- si une enchère auto doit miser dans les 3 minutes, l'ouverture automatique est reportée de 5 min ;
- au démarrage de Chrome, l'ouverture déjà prévue est gardée (pas de nouveau tirage du délai).

## 3. Pause de nuit et limites quotidiennes

- **Limite du site : 120 paquets par fenêtre fixe de 24 h.** Au-delà, le site répond 429 `rate_limit_daily` avec
  `retry_after` (heure de remise à zéro). La fenêtre n'est **pas** glissante.
- **Pause de nuit** (activée par défaut, n'agit que si l'ouverture automatique est active) : chaque nuit, un objectif
  T entre 115 et 119 paquets par 24 h est tiré au hasard ; la durée de la pause vaut `1440 − 10 × T + 100` minutes
  (350 à 390 min) ; le début est tiré entre 23:00 et 01:30. Une ouverture « juste avant la pause » vide la réserve
  (au moins 10 min après la précédente) ; rien pendant ; reprise 1 à 6 min après la fin.
- **Garde-fou** : l'ouverture automatique s'arrête à 119 paquets depuis la dernière remise à zéro connue ; sur un 429,
  l'extension attend l'heure donnée par le site (sans recul exponentiel ni « ! »). La popup affiche « Ouverts depuis la
  remise à zéro du site : N / 120 (prochaine : hh:mm) ».
- **Pendant la pause de nuit** : aucune lecture de fond (collection, solde, contacts, lots du pool, vente en boucle,
  ventes à prix fixe). **Exceptions voulues** : la surveillance du marché (alertes) et les enchères auto (dont les achats
  de la liste de souhaits) continuent.

## 4. Succès

- Bouton **Succès** : ouvre la page Succès du site, clique chaque « Réclamer » (1,5 à 3 s d'écart), lit le montant
  gagné, puis referme l'onglet. Résultat dans la popup et le Journal.
- Option **réclamer après une ouverture** (activée par défaut) : l'extension demande au site la liste de SES succès
  non réclamés et ne lance la réclamation que s'il y en a.

## 5. Collection, prix et classement « Plus chères »

**Collection**
- « Charger / actualiser la collection » : environ 1 page de 50 cartes par 1,2 s, interruptible ; une page « périmée »
  renvoyée par le site (sans étiquettes, quelques minutes après un changement) est redemandée jusqu'à 2 fois.
- Mise à jour **locale** ensuite : paquets tirés, ventes, défausses, étiquettes posées, cartes gagnées.
- **Relecture passive** : chaque page de collection affichée par le site met à jour étiquettes, favoris, nombre et
  identifiants, sans requête.
- **Rechargement quotidien** (option, activée par défaut) : chaque jour 10 à 40 min **après** la fin de la pause de
  nuit. Pour les comptes à grosse collection (rôle « acheteur » donné par le hub), lecture des **nouveautés seulement**
  (rareté par rareté, arrêt une page après la première carte connue) et lecture complète tous les 7 jours.
- Une carte rendue par une enchère invendue ou annulée revient **sous un nouvel identifiant** : l'extension la relit
  (1 requête, recherche par titre). Badge « à recharger ↻ » cliquable pour relire une carte.
- Stockage : table IndexedDB `collection`, une ligne par exemplaire ; seules les lignes changées sont écrites (au plus
  une fois toutes les 20 s).

**Prix**
- Une requête `price-history` par carte du catalogue (elle renvoie toutes les raretés). Prix moyen = dernière semaine
  avec des ventes, sinon dernier mois, pour la rareté de l'exemplaire ; aussi bas / haut et nombre de ventes.
- Cache de **7 jours** ; « Compléter les prix L / UR / SR » (raretés cochées), « Actualiser les prix affichés »
  (25 cartes par clic).
- Rythme : au plus **25 requêtes par minute** pour tout le compte (voir [Limites](LIMITES-ET-MISES-EN-PLACE.md)).
- Avec le hub : prix des autres comptes reçus par le pool commun, prix relevés envoyés au hub.

**Classement « Plus chères »**
- Colonnes : prix moyen, bas / haut, ventes récentes / totales (ex. `8 / 867`), score de vente, étiquettes, date
  d'obtention.
- Tri par en-tête (prix, ventes récentes puis total au 2e clic, score) ou menu « Trier par ».
- Filtres : rareté, favoris, doublons, avec prix seulement, sans étiquette, recherche sans accents, **étiquettes
  exclues** (jamais affichées ni vendues), « Seulement l'étiquette … ».
- Sélection : clic sur une ligne, Maj+clic pour une plage, « Tout désélectionner ».
- 🗑 sur une ligne : défausse d'un exemplaire en 2 clics (désactivé pour les favoris, cartes en vente, « à recharger »,
  L et L+).

## 6. Score de vente

Score de 0 à 100 : probabilité estimée de vendre la carte à **votre mise de départ** (modèle simple, hebdomadaire).
- **Demande** : acheteurs supposés arriver au hasard (Poisson), fréquence estimée sur les ventes par semaine (60 %
  période récente, 40 % moyenne longue).
- **Prix** : part des acheteurs qui acceptent la mise, placée entre le prix bas et le prix haut (demande linéaire) ;
  avec une seule vente connue, courbe en S autour du prix moyen.
- **Crédibilité** : × n / (n + 2), n = nombre de ventes.
- Formule finale : `100 × (1 − e^(−acheteurs par semaine / 2))` (≈ 39 pour 1 acheteur/semaine, 63 pour 2, 92 pour 5).
- Couleurs : vert ≥ 60, orange 30–59, rouge < 30. Le score de chaque mise en vente est noté (le hub en tire le taux de
  vente réel par tranche).
- Limite connue : c'est une probabilité hebdomadaire, pas une chance de vente en 1 h (pouvoir prédictif moyen, voir
  [Limites](LIMITES-ET-MISES-EN-PLACE.md#5-ventes--ce-que-disent-les-données)).

## 7. Mes ventes : mise en vente, annulation, suivi

- **Mise en vente** (une carte ou une sélection) : mise de départ en % du prix moyen (100 % par défaut) ou montant
  fixe, durée de 10 min à 12 h, récapitulatif à confirmer. La limite d'enchères simultanées est celle du site
  (5 par compte).
- **Jamais mises en vente** : favoris, cartes portant une étiquette exclue, cartes déjà en vente, cartes « à
  recharger », cartes engagées dans un échange en attente, L+ (sauf prix fixe).
- **Enchères en cours N / 5** : « Voir l'enchère ↗ », « Annuler » (2 clics, seulement sans mise).
- **Ventes terminées** (vendue avec son prix, invendue, annulée) notées au Journal ; carte vendue retirée de la
  collection locale ; carte rendue relue.
- **Résumé des ventes** : filtres vendues / non vendues et période (24 h, 7 j, 30 j, tout) ; prix de base, prix
  vendu, valeur, écart en %, origine (boucle / à la main), lien vers l'enchère ; ligne de synthèse.
- Rentabilité (onglet Tirages) : W gagnés par les ventes et les succès comparés aux tirages.

## 8. Vente auto en boucle

Vend en continu les cartes **sans étiquette** de plus grande valeur, en gardant les places d'enchères du compte
occupées.

- **Lancement** : « Démarrer… » → aperçu (places libres, premières cartes, mises, score) → « Confirmer le démarrage ».
  « Arrêter » à tout moment (les enchères en cours continuent).
- **Choix des cartes** : sans étiquette, non favorite, pas en vente, prix moyen connu, pas engagée dans un échange,
  tirée depuis plus de 2 min (le temps de l'étiqueter), jamais une L+, jamais une carte au **prix suspect** (règle
  fournie par le hub, sinon calculée sur place une fois par jour), jamais une carte « suspecte » signalée par le hub.
  Classement par **gain espéré** (score × mise).
- **Réglages visibles** : durée de la campagne en heures (0 = sans fin), mise de départ en % du prix moyen (100),
  baisse à chaque invendu en % (0 = jamais), prix plancher en % du prix moyen (50), durée de chaque enchère (au moins
  1 h).
- **Réglages avancés** : nombre de tours sans acheteur avant d'étiqueter « Non vendu » selon la rareté (C/PC 2,
  R/SR 3, UR/L 5 ; 0 = jamais), tours au plancher (1), prix prudent si moins de N ventes connues (3) : référence =
  min(prix moyen, M × prix typique de la rareté) avec M = 2. Modifiables pendant une campagne.
- **Rythme** : 25 à 35 s entre deux mises en vente ; une carte vendue libère sa place pour la suivante ; une carte
  invendue revient (nouvel identifiant), est relue puis reprend sa place dans le classement.
- **Pause de nuit** : la dernière enchère avant la pause dure 6 h ; aucune mise en vente pendant la pause.
- **Vérification anti-robot du site** sur une mise en vente : une attente de 6 s puis un essai ; encore refusé →
  pause de 10 min ; de nouveau → attente de la prochaine ouverture de paquets prévue (jamais déclenchée exprès), puis un
  essai. Aucune rafale d'essais.
- Une carte refusée par le site est écartée 30 min ; une vente annulée à la main écarte la carte jusqu'au prochain
  démarrage ; une carte relue sur le site avant sa 1re mise en vente (favori ou étiquette posés entre-temps → écartée).
- Les ventes faites à la main qui reviennent invendues sont reprises par la boucle (sauf L+).
- **Avec le hub** : « Politique de vente » envoyée à plusieurs comptes d'un coup ; cartes « suspectes » (invendues
  N fois depuis leur dernière vente) exclues.

## 9. Vente à prix fixe des L+

Une L+ n'est **jamais** vendue par la vente en boucle ni à un prix calculé. Bouton **Prix fixe…** (Plus chères ou hub) :
prix, durée, nombre de remises en vente (0 = aucune) ou « en boucle ». À chaque retour invendu, la carte est relue sur le
site puis remise en vente au même prix et pour la même durée (jamais pendant la pause de nuit). Fin à la vente, après N
remises, si la carte n'est plus possédée, si la vente est annulée sur le site, si la carte devient favorite ou reçoit une
étiquette exclue, après 3 refus du site, ou sur « Arrêter ». Suivi dans la carte « 🔁 Ventes à prix fixe (L+) ».
Prioritaire sur la vente en boucle pour les places libres.

## 10. Enchères auto (achat)

**Panneau 🎯 sur la page d'une enchère du site**
- Mise maximale en W ou en % du prix moyen (obligatoire, jamais dépassée) ; moment de la mise (11 s avant la fin par
  défaut, 10 min au plus) ; confirmation sur le bouton (« Confirmer : jusqu'à X W »).
- L'extension ne mise **que le minimum** demandé par le site (`max(ceil(1,1 × mise actuelle), mise actuelle + 1)`,
  ou la mise de départ), et seulement si vous ne menez pas ; elle relance après une surenchère, jusqu'au maximum.
- **Sans onglet** par défaut : surveillance et mise par requêtes du service worker (cookies du site), relecture toutes
  les 20 s, puis 5 s dans la dernière minute, puis 1,5–3 s dans les 15 dernières secondes ; chien de garde qui relance
  une surveillance muette.
- **Mode boucle** : après la fin, cherche une autre enchère de la même carte et de la même rareté (recherche toutes les
  10 min, 7 jours au plus) ; « À gagner : 0 = en continu ».
- Jamais sur ses propres ventes ; jamais sur une carte déjà possédée (sauf exception « racheter même si je la possède »).
- **Vérification demandée pour une mise par requête** : CETTE enchère passe au bouton « Miser » du site (page de
  l'enchère ouverte en arrière-plan 30 s avant, champ rempli puis clic), avec 6 s d'attente au plus après le clic ; les
  autres enchères restent par requête. Option « toujours par clic » dans la popup.
- **Budget quotidien** (0 = sans limite, défaut) : vérifié et réservé avant chaque mise.
- Liste des enchères auto dans l'onglet Souhaits, avec « Voir l'enchère ↗ » et « Annuler ».
- La mise d'une enchère auto est prioritaire sur toute autre requête (jamais retardée par le compteur) ; les lectures de
  fond sont presque arrêtées dans les 3 min qui précèdent une mise.
- **Avec le hub** : enchère programmée depuis une alerte du marché, ou par l'achat automatique (hors budget quotidien).

## 11. Liste de souhaits

- **Profil d'un autre joueur** (bouton ★) : ajoute à SA liste de souhaits toutes les cartes de ce joueur que vous ne
  possédez pas, selon le filtre affiché sur le site, avec des cases par rareté ; panneau de confirmation (nombre,
  titres) ; ajout par lots de 100.
- **Toutes les cartes, filtre « Liste de souhaits »** : Exporter (JSON), Importer, **Retirer les possédées** (liste à
  cases, cartes à garder mémorisées), **Vider** (bouton masqué par défaut ; 2 clics ; sauvegarde téléchargée
  automatiquement avant).
- **Souhaits en vente** (option, désactivée par défaut) : utilise les notifications du site « carte de votre liste mise
  en vente » (coût fixe, quelle que soit la taille de la liste), puis lit le détail des enchères ouvertes (25 au plus) ;
  bloc « ★ Liste de souhaits en vente » (mise, moyenne, écart, fin, lien) et bouton dans la barre du site.
- **Enchère auto sur les souhaits en vente** (option, désactivée par défaut, activation confirmée) : maximum = % du prix
  moyen (80 % par défaut) et/ou plafond en W (le plus bas s'applique ; il faut au moins l'un des deux), mise 11 s avant
  la fin ; une seule fois par enchère.

## 12. Étiquettes automatiques

- **Règle** = une étiquette + des mots-clés + où chercher (titre, descriptions, ou les deux). Les deux descriptions du
  site sont utilisées : la courte (« catégorie ») et la longue (résumé).
- **Syntaxe** : recherche sans accents ni majuscules, sur des mots entiers ; `mot*` = commence par ; `*mot*` =
  contient ; `-mot` = exclu (ex. `*port* -sport -portrait` : « contient port », sauf « sport » et « portrait »).
- **Quand** : à chaque paquet ouvert (étiquettes prévues avant même l'ajout à la collection locale) ; une étiquette qui
  n'existe pas est créée. Une ligne qui échoue est réessayée aux ouvertures suivantes (3 essais).
- **Appliquer à la collection** : aperçu puis confirmation (charger d'abord les descriptions longues, 100 cartes par
  requête, une seule fois).
- **Étiquettes automatiques par fonction** (noms réglables) : légendaires (option activée par défaut), cartes gagnées
  aux enchères (option activée par défaut ; repérées dans la liste « gagnées » du site, l'exemplaire est retrouvé par
  sa date d'obtention), invendues de la vente en boucle (« Non vendu »).
- **Logique de protection** : une carte étiquetée n'est jamais vendue par la vente en boucle ; retirer son étiquette la
  rend vendable.
- **Export / import des règles** (JSON) : aperçu, puis Fusionner (même étiquette remplacée) ou Remplacer.
- « 👁 Voir ses cartes » sur chaque règle ; journal des étiquettes posées.
- Mot-clé d'origine affiché en bas des cartes étiquetées par une règle (voir §15).
- **Avec le hub** : règles modifiables pour tous les comptes à la fois (groupes de règles), mémoire commune des
  mots-clés (une carte échangée garde son mot-clé), « cartes gardées » (un titre déjà gardé ailleurs n'est pas
  réétiqueté, sauf L / L+), liste de souhaits de référence (carte souhaitée tirée → étiquette de collection du compte,
  mot-clé « souhait »), ajout / retrait d'étiquettes demandés depuis le hub.

Accès technique : les étiquettes, les descriptions longues, la liste de souhaits et les succès vivent dans la base
Supabase du site. L'extension y accède avec le jeton de session lu dans le cookie **au moment de l'appel**, jamais
stocké, envoyé seulement à cette base, pour une liste fermée d'opérations (lister / créer des étiquettes, étiqueter,
retirer une étiquette, lire des descriptions, ajouter / retirer / vider SA liste de souhaits, lire SES succès).

## 13. Défausse

- **Filtres** : raretés, doublons seulement (en gardant N exemplaires), sans étiquette, valeur inférieure à X (avec ou
  sans les cartes sans vente), nombre maximum ; colonne « Prix moyen » et export CSV de l'aperçu.
- **Toujours exclus** : favoris, étiquettes exclues, cartes en vente, cartes « à recharger », **L et L+ (jamais, même
  cochées)**. La rareté est revérifiée juste avant l'envoi au site.
- **Confirmation** : il faut taper le nombre d'exemplaires.
- Envoi **par lots de 50** ; le site défausse un exemplaire par carte et par passe : entre deux passes, seules les cartes
  concernées sont relues (recherche par titre), jusqu'au nombre voulu ; arrêt si une carte devient favorite ou reçoit
  une étiquette exclue.
- **Avec le hub** : défausse demandée depuis le hub (mot de passe), revérifiée par le hub puis par l'extension sur SA
  collection.

## 14. Échanges

- Page Échanges du site, onglet **Reçues** (échanges en attente) et leur détail : prix estimé de chaque partie, total
  et écart pour vous (vert / rouge), en comptant les W. Rien sur Envoyées ni Historique (aucun calcul, aucune requête).
- Fenêtre de composition (offre / contre-offre) : prix de la carte sélectionnée, totaux « je donne / je reçois / écart ».
- Seule, l'extension **n'accepte, ne refuse ni n'envoie** aucun échange.
- **Avec le hub : échange automatique** entre vos comptes (voir [FONCTIONNALITES-HUB](FONCTIONNALITES-HUB.md#échange-automatique)) :
  - donneur : crée l'échange (`POST /api/trades`) après avoir revérifié ses cartes (possédées, ni favorites, ni en
    vente) ; refus local au-delà de 100 cartes ou 10 000 W ;
  - receveur : n'accepte que l'échange annoncé par le hub, venant du donneur prévu, sans W demandés ; relit les cartes
    reçues (nouveaux identifiants) et pose l'étiquette de SA règle (avec le mot-clé d'origine) ;
  - donneur ensuite : relit les cartes reçues et retire les cartes données de sa collection locale (jamais
    d'étiquette chez lui).

## 15. Affichage sur les pages du site

- **Prix moyen sur chaque carte** (Collection, Toutes les cartes, profils, marché, paquets) : « nc » = non chargé,
  « - » = aucune vente. Aucune requête (cache local seulement). Seulement sur les cartes visibles (et ~800 px autour),
  rien dans un onglet caché.
- **Mot-clé d'origine** en bas des cartes étiquetées par une règle (entre ATK et DEF). Sur les échanges : seulement dans
  la fenêtre de composition. Option à part pour le masquer partout.
- **Son et thème des fêtes du site** (avec le hub) : l'extension applique la consigne du hub en écrivant les
  préférences de la page (`localStorage` : `wiki-masters-sound`, `wiki-masters-holiday`), comme les interrupteurs des
  préférences du site, sans requête. Thème désactivé : décorations masquées aussitôt par une feuille de style locale ;
  la réactivation recharge les onglets une fois (session libre, hors nuit, 3 fois par jour au plus).

## 16. Progression, tirages, statistiques

- **Progression** : par rareté et par étiquette (cartes, exemplaires, % chiffrées, valeur) ; liste de souhaits
  possédées / manquantes avec leur prix (lecture sur bouton).
- **Tirages** : historique (48 h de détail quand le hub a confirmé avoir tout gardé, sinon plus), statistiques par
  rareté (dernière ouverture, aujourd'hui, total, 2 décimales), rentabilité.
- **Évolution** : courbe quotidienne (valeur estimée de la collection, solde, exemplaires, cartes tirées, W de ventes et
  de succès), instantané au plus toutes les 3 h, 365 jours.

## 17. Journal, sauvegarde et transfert vers un autre PC

- **Journal** de toutes les actions (300 lignes, écrit au plus toutes les 2 s) ; codes d'erreur du site expliqués en
  quelques mots (429, 500, 403…).
- **Exporter tout** : fichier JSON avec toute l'extension du compte (réglages, état, enchères auto, vente en boucle,
  journaux, statistiques, tirages, caches de prix et de descriptions, collection).
- **Importer…** dans l'extension connectée au **même compte** sur un autre PC : tout est remplacé (une sauvegarde
  automatique est téléchargée avant), l'extension se fige pendant l'import puis redémarre et replanifie. Avertissement
  si le fichier vient d'un autre compte. Arrêtez l'extension sur l'ancien PC.
- Export / import des règles d'étiquettes (§12).

## 18. Fonctions liées au hub

Tout contact avec le hub est **facultatif** : en cas d'échec, l'extension continue sans bruit (voir
[REPRISE.md](REPRISE.md#2-protocole-extension--hub) pour le protocole).

| Fonction | Ce que fait l'extension |
|---|---|
| Contact chaque minute (`/api/bridge/poll`) | Annonce version, identifiant du compte, demande en cours, requêtes/min, solde ; pousse les prix relevés ; reçoit une demande, des réglages communs et des données partagées. |
| Demandes du hub | Collection, prix, défausse, étiquettes, règles, échanges, prix fixe, lots du pool : chaque demande est accusée (démarrée, finie, occupée, erreur), **jamais exécutée deux fois** (50 dernières gardées) ; une action coupée par un redémarrage n'est jamais relancée d'office. Refus « occupé » pendant une ouverture, une autre tâche, une pause. |
| Envois de données (`/api/bridge/sync`) | Les clés du stockage lues par le hub sont envoyées quand elles changent ; la collection par différences (seulement les cartes changées). |
| Pool de prix | Envoie les prix relevés ; reçoit les prix de SES cartes et de sa liste de souhaits relevés par les autres comptes (le plus récent gagne). |
| Aide au pool | Relève un lot de 50 prix pour un autre compte quand le hub le demande. |
| Alertes du marché | Sur le compte choisi : lit les 50 dernières L mises en vente toutes les 45 s et envoie au hub celles qui correspondent aux cartes suivies (continue la nuit). |
| Enchères du hub | Programme l'enchère auto demandée (alerte ou achat auto), hors budget quotidien. |
| Sessions à la demande | Répond à « prête à t'éteindre ? » : non si enchère auto à moins de 20 min, tâche, ouverture, pause, envois en attente, rechargement du jour à faire, file de prix récente… |
| Mise à jour | Se recharge quand le hub voit une nouvelle version dans le dossier, dès que la session est libre. |
| Allègement | Raccourcit ses historiques (journal et défausses 7 j, ventes 30 j, tirages 48 h, prix limités à ses cartes et souhaits) **seulement** si le hub confirme avoir tout versé dans sa mémoire longue depuis moins de 3 h. Sans hub : rien n'est raccourci. |
| Réglages reçus | Rôle (acheteur / autre), plafond de requêtes (comptes récents), lectures sans onglet, son, thème des fêtes, règle « prix suspect », cartes invendables, politique de vente, cartes gardées, mots-clés communs. Le dernier état reçu est gardé hors ligne. |

## 19. Robustesse et maintenance

- Un seul compteur de requêtes au site par compte (voir [Limites](LIMITES-ET-MISES-EN-PLACE.md)).
- Toute lecture-modification-écriture du stockage passe par un verrou par clé.
- Garde-fou des tâches orphelines : ouverture, tâche longue, réclamation de succès coupées par la fermeture du navigateur
  sont libérées au réveil du service worker, par une alarme de 30 min ou par la popup ; une tâche de prix relancée
  reprend (prix déjà frais non redemandés).
- Alarmes recréées à chaque réveil et rechargement (un rechargement de l'extension efface les alarmes Chrome).
- Après une mise à jour, les scripts des onglets du site déjà ouverts sont réinjectés (sinon l'ancienne copie
  continue de tourner) ; une copie orpheline retire son interface d'elle-même.
- `BG_VERSION` (constante du code = version du manifeste) : si Chrome a gardé un ancien service worker, l'extension se
  recharge au démarrage.
- Mise à jour de secours sans hub : pendant la pause de nuit (ou 3 h–5 h), jamais pendant une ouverture, une tâche ou une
  enchère auto finissant dans les 20 min.
- 429 ou `automation_limit` : tout le compte attend 65 s (sauf la mise d'une enchère auto).

## 20. Réglages et valeurs par défaut

Valeurs du code (`DEFAULT_SETTINGS` dans `assistant/extension/lib/logic.js`) dans la version partagée. Tout ce qui
engage le compte (ouverture auto, vente en boucle, enchères sur les souhaits) est **désactivé par défaut** ; les listes
(règles, étiquettes exclues) sont **vides**.

| Réglage | Clé | Défaut | Rôle |
|---|---|---|---|
| Ouverture automatique | `autoOpen` | non | Ouvre les paquets seule. |
| Moment d'ouverture | `openTiming` | `smart` | « au bon moment » ou `random`. |
| Délai aléatoire min / max | `minMinutes` / `maxMinutes` | 15 / 40 min | Mode aléatoire (jamais < 10 min). |
| Pause de nuit | `nightPause` | oui | ~115–119 paquets / 24 h. |
| Rechargement quotidien de la collection | `nightCollection` | oui | 10–40 min après la pause de nuit. |
| Réclamer les succès après une ouverture | `autoClaim` | oui | |
| Barre de raccourcis sur le site | `showToolbar` | oui | |
| Prix sur les cartes du site | `showSitePrices` | oui | Cache local seulement. |
| Mot-clé d'origine sur les cartes | `showSiteKeywords` | oui | |
| Étiquette auto des légendaires | `autoTagL` / `autoTagLName` | oui / « Légendaire » | |
| Étiquette auto des cartes gagnées | `autoTagWon` / `autoTagWonName` | oui / « Achetée » | |
| Règles d'étiquetage | `tagRules` | vide | |
| Étiquettes exclues | `excludedTags` | vide | Jamais vendues, défaussées ni affichées dans Plus chères. |
| Surveiller les souhaits en vente | `wishWatch` | non | |
| Bouton « Vider la liste de souhaits » | `showClearWishlist` | non | |
| Durée de validité d'un prix | `priceMaxAgeHours` | 168 h | 7 jours. |
| Mode de mise en vente | `sellMode` / `sellPercent` / `sellFixed` / `sellDuration` | `percent` / 100 % / 10 W / 60 min | Mise en vente manuelle. |
| Budget quotidien des enchères auto | `snipeBudget` | 0 (sans limite) | |
| Enchère auto sur les souhaits | `wishSnipe` | non | |
| … max en % du prix moyen / plafond W | `wishSnipePct` / `wishSnipeMaxW` | 80 % / 0 (aucun) | Il faut au moins l'un des deux. |
| … moment de la mise | `wishSnipeLeadSec` | 11 s | |
| Mise des enchères auto | `snipeBidMode` | `request` | `click` = bouton « Miser ». |
| Vente en boucle : durée / mise / baisse / plancher | champs du tableau de bord | 0 (sans fin) / 100 % / 0 % / 50 % | |
| Vente en boucle : tours avant « Non vendu » | idem | C/PC 2, R/SR 3, UR/L 5 ; au plancher 1 | 0 = jamais. |
| Vente en boucle : prix prudent | idem | < 3 ventes → × 2 du prix typique | 0 = désactivé. |
