# HubMasters — fonctionnalités détaillées (version 1.67.1)

HubMasters est un serveur web Python (`hub/server.py`, bibliothèque standard) qui réunit tous les comptes. Il sert un
tableau de bord (PC et téléphone) sur le réseau local et un **pont** local réservé aux extensions de la même machine.

Principes :
- **Le hub ne fait aucune requête au site.** Chaque action passe par l'extension du compte concerné, avec ses propres
  garde-fous (rythme, revérification des cartes, refus si occupée).
- **Rien ne part sans un clic** sur « Confirmer » (estimation de la charge ou vérification affichée avant).
- Les actions sensibles (défausse, retrait d'étiquette, achat, prix fixe, réglages d'Administration, ajout de compte)
  exigent le **mot de passe du hub**. Seule son empreinte est gardée (PBKDF2-SHA256, 300 000 tours) ; 5 erreurs =
  15 min de blocage. Après une action réussie, la page le retient en mémoire (jamais stocké).
- La page n'a le droit de contacter que le hub (en-tête `Content-Security-Policy: connect-src 'self'`). Les seuls liens
  vers le site sont des liens vers une enchère, ouverts par un clic.

## Sommaire

- [Barre du haut et choix des comptes](#barre-du-haut-et-choix-des-comptes)
- Groupe **Comptes** : [Vue d'ensemble](#-vue-densemble), [Évolution](#-évolution), [Journal](#-journal)
- Groupe **Cartes** : [Collections](#-collections), [À surveiller](#-à-surveiller), [Étiquettes](#-étiquettes), [Cartes gardées](#-cartes-gardées)
- Groupe **Marché** : [Alertes et achat automatique](#-alertes), [Ventes](#-ventes)
- Groupe **Historique** : [Tirages](#-tirages), [Défausses](#-défausses)
- [⚙ Administration](#-administration) : sessions, [échange automatique](#échange-automatique), son, thème, politique de vente, ajout de compte, santé, pool partagé
- [Automatismes du serveur](#automatismes-du-serveur)
- [Téléphone](#téléphone)
- [Valeurs par défaut](#valeurs-par-défaut-et-réglages)

---

## Barre du haut et choix des comptes

- **Pastilles des comptes** : clic = ajouter / retirer de la sélection, Ctrl+clic = ce compte seul, « Tous » /
  « Aucun ». Couleur : vert actif, bleu en pause de nuit, orange en pause ou calme, rouge muet depuis plus de 3 h ou
  illisible. La sélection s'applique à presque tous les onglets (masquée sur Alertes).
- **⬆ Mettre à jour les extensions** : demande à toutes les extensions de se recharger (suivi « N / total en version
  … » toutes les 5 s). Depuis la 1.27.0, la mise à jour est de toute façon **automatique** dès que la version du
  dossier de l'extension change (voir [Automatismes](#automatismes-du-serveur)).
- Bandeau des **rappels** (ajoutés depuis la machine elle-même, bouton « Fait »).
- Menu en 4 groupes ; une ligne d'explication sous chaque titre d'onglet.

## 📊 Vue d'ensemble

Tableau des sessions : version de l'extension et dernier contact, état (ouverture, pause, tâche), prochaine ouverture,
paquets du jour, solde, valeur estimée de la collection, ventes en cours, enchères auto, requêtes au site de la dernière
minute (« Req./min »), source des données (« envois » ou « disque »). Tri par colonne. « Aujourd'hui » = écart avec le
dernier relevé de la veille.

## 📈 Évolution

Courbes par jour et par compte (ou total des comptes choisis) : solde, valeur estimée, exemplaires, cartes tirées, W de
ventes et de succès. Tableau « Par jour ».

## 📜 Journal

Journal fusionné des extensions choisies (300 dernières lignes par compte), avec filtre ; codes d'erreur du site
expliqués en quelques mots.

## 🗂 Collections

Classement des cartes des comptes choisis, avec les mêmes calculs que l'extension (le hub sert le fichier
`lib/logic.js` de l'extension tel quel à la page).

- **Colonnes** : compte, carte, rareté, prix moyen, bas / haut, ventes récentes / totales (`8 / 867`), score de vente,
  étiquettes, date d'obtention, « En vente » (lien vers l'annonce), badges ⚠ prix suspect et ⚠ invendue ×N.
- **🔎 Filtres** : rareté, favoris, doublons, sans étiquette (coché par défaut), recherche, « Valeur < X W » + « cartes
  sans vente (-) » (coché par défaut), prix suspects (afficher / masquer / seulement), suspectes, « Voir seulement les
  cartes de l'étiquette … » (bandeau « Tout afficher »).
- **Boutons de lecture** (comptes choisis, rien avant « Confirmer », estimation de la charge affichée) :
  - **Charger / actualiser la collection** ;
  - **Compléter les prix (raretés cochées)** : une carte n'est demandée que par UN compte, les prix connus depuis moins
    de 7 jours par n'importe quel compte ne sont pas redemandés ; au-delà de 100 cartes, la demande passe par le
    [pool partagé](#pool-partagé-des-prix) ;
  - **Collection puis prix** : recharge la collection puis, pour chaque compte dès que sa collection est terminée et
    reçue, lance les prix calculés sur la collection à jour.
- **🛠 Actions sur les cartes** (cartes cochées, ou toutes celles du filtre ; découpées en lots de 3 000 si besoin) :
  - **Défausser…** : nombre d'exemplaires à garder par carte. Le serveur revérifie chaque carte (**L / L+ jamais**,
    favori, étiquette exclue du compte, carte en vente, exemplaire périmé) et affiche le détail des cartes écartées et
    l'âge de la collection de chaque compte (alerte au-delà de 2 h) ; « Confirmer » + mot de passe. L'extension
    revérifie encore sur SA collection avant d'agir.
  - **Ajouter / Retirer l'étiquette…** : nom libre (40 caractères), créée si besoin ; retrait = mot de passe
    (retirer une étiquette exclue rend les cartes vendables et défaussables : avertissement).
  - **🔁 Prix fixe…** sur une L+ (voir l'extension, §9).
- **Dernières demandes** : file et historique des demandes (en file, envoyée, démarrée, finie, erreur, expirée), avec
  progression des lots et boutons Annuler / Arrêter. Temps de réponse du pont (médiane, 95 %, max sur 1 h).

## ⭐ À surveiller

- **🌟 Légendaires obtenues** ces N derniers jours (3 par défaut), L+ signalées.
- **💎 Cartes de valeur faciles à vendre** : cartes ≥ X W (1 000) avec score ≥ Y (90), suspects exclus ; cases
  « masquer les étiquetées » / « masquer les légendaires ».
- **🛠 Étiquettes des cartes cochées** : retirer / ajouter une étiquette (même chemin que Collections) ; clic sur une
  étiquette d'une ligne = fenêtre de retrait pour CETTE carte (Échap pour fermer). Étiquette barrée pendant le retrait.
- **🔁 Ventes à prix fixe (L+)** : suivi (7 jours d'historique), Arrêter.
- 1 000 lignes au plus par tableau.

## 🏷 Étiquettes

- Chiffres 24 h : posées, retirées, cartes étiquetées, cartes protégées par une étiquette exclue, mots-clés partagés.
- **Par compte** (replié par défaut, ligne Total).
- **🧩 Règles d'étiquetage automatique (tous les comptes)** : les règles au contenu identique (mots-clés, où chercher,
  rareté) sont regroupées ; une modification s'applique à tous les comptes du groupe, chacun gardant son nom
  d'étiquette ; « + rattacher » une règle d'un autre compte ; « 👁 Voir ses cartes ». Appliqué par chaque extension dans
  la minute (aucune requête au site).
- **Étiquettes les plus portées** : étiquettes automatiques regroupées par fonction (règles, légendaires, cartes gagnées,
  invendus) ; 🛡 = étiquette exclue.
- **Dernières étiquettes** : origine (règle, rareté, invendu, enchère gagnée, hub, retirée), mot-clé, filtre ; ⚙ pour
  regrouper des mots-clés (ex. trois variantes d'un même mot) et masquer des groupes de la liste déroulante (réglages
  propres au hub).

## 📚 Cartes gardées

Règle facultative « ne pas étiqueter un titre déjà gardé ailleurs » (sauf nouvelle L / L+) :
- **Titre gardé** = carte portant une étiquette de **règle** sur un de vos comptes, ou carte étiquetée chez un
  **contact** lu par le hub. Une telle carte n'est plus étiquetée automatiquement ailleurs (elle reste donc vendable).
  Les étiquettes par fonction (invendus, cartes gagnées, légendaires) sont toujours posées.
- **Comptes de référence** : comptes dont toutes les étiquettes comptent (pas seulement les règles), sauf leurs
  étiquettes « légendaire » et « invendu ».
- **👥 Contacts lus** : collection d'un autre joueur lue par l'extension d'un de vos comptes qui l'a en contact (sans
  prix, 10 pages par minute au plus) : en entier la première fois, puis seulement les cartes arrivées depuis (arrêt à la
  première carte connue + une page de sécurité par rareté), toutes les 12 h ; « ⟳ Relire en entier ». Tout est gardé
  dans le hub.
- **Liste de souhaits de référence** : liste d'un compte source, relue toutes les 6 h ; une carte de cette liste tirée
  ou possédée par un de vos comptes reçoit l'étiquette de collection automatique du compte (la plus fréquente de ses
  règles) avec le mot-clé « souhait » ; bouton « 🏷 Étiqueter maintenant » pour les cartes déjà possédées.
- Liste des titres gardés par source, recherche, rareté.

## 🔔 Alertes

Surveillance des **légendaires** mises en vente sur le marché, par **un** compte choisi (« compte qui surveille »).
- **Interrupteur et compte** en haut (enregistrés aussitôt).
- **➕ Ajouter des cartes** : plusieurs d'un coup (une par ligne ou séparées par « ; »), « * » = toutes ; version L+,
  L ou les deux ; « ≈ » contient / « = » titre exact.
- **📋 Cartes suivies** : 3 colonnes, nombre de ventes trouvées par carte, ✕ pour retirer ; bloc **🚫 Exclues** (titres
  exacts jamais signalés).
- **🛒 Ventes trouvées** : lien (📋 Copier, ↗ Ouvrir l'offre), fin, mise ; historique En cours / 24 h / 3 j / 7 j / Tout
  (2 000 gardées) ; 🚫 Exclure ; « Vider la liste ».
- **Signal** (réglé dans le navigateur) : son (Web Audio, répété pendant 1 min même onglet en arrière-plan), bandeau
  clignotant, titre de la page ; rappel **1 min avant la fin** d'une vente (son différent, 🔔/🔕 par vente) ; bouton
  Tester ; arrêt par « OK » ou un clic.
- **🎯 Enchère auto depuis une vente trouvée** : compte acheteur (pastilles avec leur solde et son âge, du plus riche au
  moins riche ; solde insuffisant en rouge), prix maximum, mot de passe ; l'enchère part au compte au contact suivant
  (hors file des demandes) ; état affiché sur la ligne.
- **🤖 Achat automatique** : une carte (titre exact + version L / L+) avec un maximum en W. Moteur toutes les 30 s :
  - ignore une carte possédée par un compte acheteur ou déjà achetée ;
  - une seule enchère par carte : la vente qui finit la première sous le maximum, au moins 2 min 30 avant la fin, puis
    la suivante si elle est perdue ;
  - acheteur choisi parmi les comptes « acheteurs » (Administration) dont le solde moins les W engagés couvre le
    maximum, en alternance ;
  - enchère auto 11 s avant la fin, hors budget quotidien de l'extension ;
  - issue incertaine (erreur après une mise, enchère introuvable, arrêt) = carte **bloquée « à vérifier »**, jamais
    rachetée d'office ;
  - suivi : programmée, gagnée, perdue, ignorée (raison), prix, lien. Aucune carte active par défaut.
- Côté extension : lecture des 50 dernières L toutes les 45 s (continue la nuit) ; pause de 15 min sur blocage ; arrêt
  si le hub est muet 10 min.

## 💸 Ventes

- **Par compte** et **Dernières ventes** (lien vers l'offre), depuis la mémoire longue SQLite.
- **📐 Par tranche de score vente** : enchères terminées (annulées exclues), par tranche de 10 points de score à la mise
  de départ : mises en vente, ventes, % vendues, prix moyen, « vendue après N enchères » (1 − (1 − p)^N), « enchères pour
  X % », % des ventes, % des gains ; filtres période / rareté / durée ; « peu de données » sous 30 enchères ; ligne à part
  pour les prix suspects.
- **🔎 Ce qui se vend** (tous les comptes, mémoire longue) : taux de vente et W par mise en vente selon la rareté, la mise
  rapportée au prix moyen, la durée, l'heure de fin, le tour, le compte (W / heure) ; cartes qui rapportent le plus et
  jamais vendues ; constats (rien n'est changé tout seul).

## 🎲 Tirages

Tirages par rareté, par compte et par jour (comptes choisis), collection par rareté (exemplaires).

## 🗑 Défausses

Cartes défaussées avec succès, par compte et par jour, d'après la mémoire longue.

## ⚙ Administration

Toutes les actions demandent le mot de passe du hub (champ en haut de l'onglet). Réglages gardés dans
`data/hub-settings.json` (clé `admin`).

**Sessions** (Linux)
- État de chaque session (allumée / éteinte), mode (toujours allumée / à la demande), rôle (surveille le marché,
  acheteur, récent, donneur → receveur, receveur), prochain besoin, dernière réponse « prête à s'éteindre », version,
  requêtes/min ; boutons Allumer / Éteindre (l'extinction attend l'accord de l'extension) ; cases par groupe et actions
  groupées.
- **Session à la demande** : allumée 2 min 30 avant ses paquets, à la fin d'une de ses ventes, 15 min avant une enchère
  auto, pour le rechargement du jour, pour une demande du hub, une vente à prix fixe ou un lot du pool ; éteinte
  (SIGTERM au Chrome principal, puis arrêt de l'unité) seulement si rien n'est prévu dans les 10 min, allumée depuis au
  moins 5 min, et après le « oui » de l'extension. Un démarrage par minute, ≥ 4 Gio de mémoire libre. Le compte qui
  surveille le marché et les comptes acheteurs ne peuvent pas passer « à la demande ». Rien pendant la pause de nuit
  d'un compte.
- **Journal des sessions**.

### Échange automatique

Transfert automatique de cartes étiquetées de comptes **donneurs** vers un compte **receveur** (groupes donneur →
receveur ; un receveur ne peut pas être donneur). Désactivé par défaut ; « Envoyer maintenant » possible.
- **Déclenchement** pour un donneur : nombre de cartes étiquetées par une règle ≥ un seuil tiré au hasard entre un
  minimum et un maximum (10–20 par défaut ; nouveau tirage après chaque envoi), ou solde ≥ 8 000 W (seulement avec un
  solde relu il y a moins de 30 min).
- **Contenu** : toutes les cartes du donneur étiquetées par une règle (L en option), dans la limite du site (100 cartes
  au total par échange, contreparties comprises → 33 cartes données au plus) ; lancé par le solde : au moins 20 cartes,
  complétées au hasard parmi les cartes sans étiquette ou « invendues » (jamais L, favorite ou en vente) ; W ajoutés au
  hasard selon le solde (8 000 au plus, ≤ 10 000 de chaque côté).
- **Contreparties** : le double de cartes sans étiquette (ou seulement « invendues ») de même rareté chez le receveur,
  sinon 1 + 2 ou 3 de la rareté d'en dessous.
- **Enchaînement** : création par le donneur → acceptation vérifiée par le receveur (relit les cartes reçues et pose
  l'étiquette de SA règle, avec le mot-clé d'origine ; jamais d'étiquette sur les cartes complétées au hasard) →
  relecture des cartes reçues chez le donneur. Un exemplaire déjà échangé n'est jamais reproposé.
- **Incidents** : refus « une des cartes n'est plus disponible » → relecture des deux collections avant tout nouveau
  plan ; blocage du site → nouvel essai 1 h plus tard, second blocage = alerte ; accusé perdu → attente 5 min puis
  alerte « vérifiez sur le site » (jamais renvoyé). Rien pendant la pause de nuit du donneur ou du receveur.

**🔊 Son du site** et **🎄 Thème des fêtes du site** : coupé / actif sur toutes les sessions (même effet que les
préférences du site ; aucune requête). Le thème des fêtes animé chargeait fortement la carte graphique et le processeur
(voir [Limites](LIMITES-ET-MISES-EN-PLACE.md)).

**🔁 Politique de vente** : réglages de la vente en boucle envoyés aux comptes cochés (au contact suivant) ; une vente en
boucle en cours est mise à jour (cartes et compteurs gardés), sinon démarrée seulement si « démarrer » est coché. Seuil
des **cartes suspectes** : invendues N fois depuis leur dernière vente (5 par défaut ; calcul SQLite toutes les 10 min)
→ badge dans Collections et plus remises en vente par la vente en boucle.

**🧪 Lectures du site sans onglet** (essai, par compte) : les lectures de l'extension passent par le service worker au
lieu d'un onglet ; repli sur l'onglet au moindre refus (3 échecs : onglet pendant 1 h) ; statistiques par compte.

**➕ Ajouter un compte** (Linux) : nom (numéro ou nom en minuscules, ou une seule majuscule), rôle (numéroté ou
acheteur) ; crée le profil Chrome (Safe Browsing coupé), le raccourci « Chrome <nom> » et son icône, ajoute un acheteur à
la liste des acheteurs, ouvre la session. Il reste à se connecter au site et à charger l'extension à la main (consignes
affichées tant que le compte n'a pas pris contact).

**Santé du PC** : mémoire, charge, mémoire du hub, swap, écritures disque depuis le démarrage du hub, temps de réponse du
pont, écarts entre envois et disque.

### Pool partagé des prix

Une demande de prix de plus de **100 cartes** est découpée en **lots de 50**, donnés au contact de chaque compte libre :
compte d'origine + N comptes qui aident (4 par défaut, réglable), en montée progressive. Jamais le compte qui surveille
le marché, ni un compte occupé, en pause « limite » (15 min) ou créé depuis moins de 14 jours (réglage d'exclusion en
plus). Lot sans nouvelle en 6 min → remis en jeu ; lot en échec 2 fois → abandonné ; arrêt de la demande après 60 lots
en échec. Une session à la demande peut être allumée pour aider par tranche de 250 cartes en attente (jamais la nuit).
Mesuré le 21/12/2026 : le relevé des prix d'une grosse collection (plus de 20 000 prix) a pris moins de 3 h avec
une douzaine de comptes, contre ≈ 20 h pour un compte seul.

## Automatismes du serveur

| Automatisme | Fréquence | Effet |
|---|---|---|
| Réponse au contact de chaque extension | ≤ 1 / min / compte | Demande éventuelle, réglages, prix de ses cartes (≤ 2 000), enchères à programmer, alertes, cartes gardées et mots-clés (≤ 1 / 30 min). |
| Mise à jour automatique des extensions | à chaque contact | Version du `manifest.json` du dossier ≠ version annoncée → l'extension se recharge dès qu'elle est libre ; 3 au plus toutes les 20 s ; abandon après 60 min. Variable pour couper : voir INSTALLATION. |
| Relecture des profils sur disque (secours) | 60 s (seulement les profils modifiés) ; contrôle toutes les 30 min par compte | Pour un compte muet, un Chrome éteint, ou au démarrage du hub ; comparaison avec les envois. |
| Mémoire longue SQLite | continu (fil d'écriture dédié) | Ventes, mises en vente, tirages, défausses, étiquettes, totaux du jour, succès, dépenses des enchères auto ; insertion sans doublon. |
| Achat auto, échange auto, sessions à la demande | 30 s | Voir plus haut. |
| Cartes suspectes | 10 min | Calcul SQLite. |
| Prix suspects | ≤ 1 / min | Seuil = 99e centile du prix moyen de chaque rareté ; suspect si moyenne > 3 × seuil avec ≤ 3 ventes au total, ou > 10 × seuil avec ≤ 2 ventes récentes. Règle envoyée aux extensions. |

## Téléphone

Toute l'interface s'adapte à un écran de 390 px : menu en bandeau défilant, tableaux défilant dans leur carte, cibles
tactiles. Attention au volume : la page relit environ 450 Ko compressés par minute avec une vingtaine de comptes.

## Valeurs par défaut et réglages

Les valeurs ci-dessus sont celles du code. Les réglages se font par variables d'environnement (port, adresses
autorisées, limites de la file, pool, mise à jour auto, sessions à la demande…) et par l'onglet Administration ;
liste complète dans [INSTALLATION.md](INSTALLATION.md#9-variables-denvironnement-du-hub). Au départ, rien n'est défini :
aucune carte suivie, aucun compte qui surveille le marché, aucun achat auto, aucun acheteur, échange automatique
désactivé sans donneur ni receveur, aucun compte ni liste de souhaits de référence, aucun contact, aucune session à la
demande. Le nom affiché d'un compte est celui de son dossier `instance-<id>`.
