# Historique condensé des versions

Le projet a été développé en un mois (fin novembre → 23/12/2026), au fil des demandes de son utilisateur et des
constats sur le site. Ce résumé regroupe les versions par période et explique les choix. Il n'y a pas de journal
détaillé séparé : ce document fait office d'historique, et les commentaires du code indiquent la version de chaque
changement.

## Sommaire

1. [Extension seule (0.1 → 0.28)](#1-extension-seule-01--028--fin-novembre--13-décembre)
2. [Naissance du hub (0.29 → 0.49 ; hub 1.0 → 1.26)](#2-naissance-du-hub-029--049--hub-10--126--16--20-décembre)
3. [Refonte performances et architecture (0.50 → 0.62 ; hub 1.27 → 1.44)](#3-refonte-050--062--hub-127--144--20-décembre)
4. [Automatismes entre comptes (0.63 → 0.76 ; hub 1.45 → 1.63)](#4-automatismes-entre-comptes-063--076--hub-145--163--21-22-décembre)
5. [Relecture globale et fin de la refonte (0.77 → 0.80 ; hub 1.64 → 1.67)](#5-relecture-globale-et-fin-de-la-refonte-077--080--hub-164--167--23-décembre)
6. [Décisions marquantes](#6-décisions-marquantes)

---

## 1. Extension seule (0.1 → 0.28) — fin novembre → 13 décembre

| Versions | Apports |
|---|---|
| 0.1 – 0.4 | Classement « Plus chères » (prix moyen, ventes), mise en vente, annulation, défausse, étiquettes par mots-clés. **Ouverture en direct** par la touche Espace (0.2.0) au lieu d'appels directs. Score de vente. Défausse par lots de 50 en plusieurs passes. Stockage IndexedDB local. Plus de notifications Chrome (tout dans le Journal). Relecture des cartes rendues sous un nouvel identifiant. |
| 0.5 – 0.8 | Réclamation des succès en cliquant la page (plutôt que d'élargir l'accès au jeton). Liste de souhaits : copie des cartes d'un autre joueur, export / import / vider avec sauvegarde, retirer les possédées. Barre de raccourcis sur le site. Ouverture « au bon moment » calée sur la recharge des paquets. Courbe de valeur. Prix sur les cartes du site (cache seulement). |
| 0.9 – 0.10 | **Enchères auto** (mise du minimum X s avant la fin, max obligatoire), d'abord dans un onglet d'appui puis **sans onglet** (requêtes du service worker) ; chien de garde ; max en % du prix moyen ; enchères sur les souhaits en vente ; budget quotidien ; achat en continu. |
| 0.11 – 0.13 | Interface réorganisée (menu latéral, tuiles, interrupteurs). **Pause de nuit** aléatoire (limite de 120 paquets / 24 h). Prix et totaux sur les échanges. Mesure de la limite du site (~30 prix / min) → 25 / min au plus. |
| 0.14 – 0.19 | **Vente auto en boucle** : 5 places remplies en continu, durée minimale 1 h, ~30 s entre deux mises en vente, 6 h avant la nuit, « Non vendu » après N tours, prix prudent avec peu de ventes, pause sur vérification anti-robot (refus de provoquer ou contourner la vérification). Résumé des ventes. |
| 0.20 – 0.23 | Mots-clés exclus (`-mot`). Mises à jour appliquées la nuit. Relecture passive de la collection. Corrections d'ouvertures bloquées (onglets cachés, service worker arrêté). Étiquette auto des cartes gagnées. |
| 0.24 – 0.27 | Compatibilité Firefox (retirée plus tard). Plafond en W des enchères sur les souhaits. Bascule au bouton « Miser » quand le site demande une vérification, pour cette enchère seulement. Attente sur vérification ramenée de 20 s à 6 s. Ouverture automatique sans changer d'onglet. |
| 0.28 | **Transfert complet du compte** vers un autre PC (export / import de tout). Identifiant du compte lu dans le jeton de session. |

## 2. Naissance du hub (0.29 → 0.49 ; hub 1.0 → 1.26) — 16 → 20 décembre

Le nombre de sessions Chrome augmente (une dizaine) : l'utilisateur veut une vue commune.

| Versions | Apports |
|---|---|
| hub 1.0 – 1.2, ext. 0.29 | Tableau de bord en lecture seule qui **lit les profils Chrome sur le disque** (décodeurs LevelDB / IndexedDB maison). Boutons « Charger la collection » et « Compléter les prix » : demande déposée dans le hub, prise par l'extension chaque minute (pont local). Une carte n'est relevée que par un compte, son prix est partagé. |
| hub 1.3 – 1.8, ext. 0.30 – 0.33 | Défausse et étiquettes depuis le hub (revérifiées 3 fois, mot de passe). Rechargement à distance des extensions (le redémarrage de Chrome ne suffit pas). Nom « HubMasters ». Mémoire commune des mots-clés (une carte échangée garde son mot-clé). Onglet Étiquettes. |
| hub 1.9 – 1.14, ext. 0.34 – 0.37 | Règles d'étiquetage modifiées pour tous les comptes à la fois. **Pool de prix commun** (le plus récent gagne). Grandes demandes découpées en lots. « Collection puis prix ». Statistiques par tranche de score. Prix suspects. Onglet À surveiller. |
| hub 1.15 – 1.22, ext. 0.38 – 0.46 | **Alertes du marché** (légendaires, son, rappel 1 min avant la fin, exclusions), enchère auto depuis une alerte, soldes des comptes. Menu en 4 groupes. Vente en boucle par gain espéré (après une régression mesurée à −52 %). Codes d'erreur expliqués. |
| hub 1.23 – 1.26, ext. 0.47 – 0.49 | **Cartes gardées** (ne pas réétiqueter un titre déjà gardé), lecture incrémentale des collections de contacts, liste de souhaits de référence. Aucune lecture de fond la nuit (sauf alertes et achats). Mémoire du hub plafonnée après un manque de mémoire sur la machine. |

## 3. Refonte (0.50 → 0.62 ; hub 1.27 → 1.44) — 20 décembre

Après 24 h de mesures (hub à 2–3 Go, pont saturé, 71,5 Gio / jour écrits sur le SSD), refonte par étapes. Détail et
chiffres : [ARCHITECTURE-HUB-AVANT-APRES.md](ARCHITECTURE-HUB-AVANT-APRES.md).

| Versions | Apports |
|---|---|
| 1.27 / 0.50 | Pont fiable (accusés, renvois, file gardée), **mise à jour automatique des extensions**, rechargement de la collection chaque jour après la nuit. |
| 1.28 / 0.51 | **Compteur unique** de requêtes par compte (25 / min) — la limite du site est par compte, pas par IP. |
| 0.52 | Safe Browsing coupé, journal regroupé (écritures disque). |
| 1.29 – 1.34 / 0.53 – 0.55 | **Mémoire longue SQLite**, pool de prix en un exemplaire, envois de l'extension comparés au disque, statistiques en SQL, allègement des extensions après accord du hub. |
| 1.35 / 0.56 | Pool partagé : lots de 50 prix répartis entre comptes. |
| 1.36 / 0.57 | Sessions à la demande (Linux). |
| 1.37 – 1.42 / 0.58 – 0.60 | Mise conseillée retirée, filtres plus clairs, Administration, hub sur téléphone, analyse des ventes, **achat automatique des L / L+**, outil d'ajout de compte. Firefox retiré. |
| 1.43 – 1.44 / 0.61 – 0.62 | Deux relectures indépendantes : achat auto sur titre exact seulement, issue incertaine = carte bloquée, rien la nuit, ventes SQLite non réécrites (~11 Gio / jour évités). Nouvelle règle de travail : développement dans un clone, publication par script après les tests. |

## 4. Automatismes entre comptes (0.63 → 0.76 ; hub 1.45 → 1.63) — 21-22 décembre

Nouveaux comptes ajoutés (une vingtaine de sessions au total).

| Versions | Apports |
|---|---|
| 0.63 – 0.64 / 1.47 | Format des appels d'écriture du site relevé sur des actions faites à la main (pour ne rien deviner). Son du site réglé depuis le hub, politique de vente commune, cartes « suspectes ». |
| 0.65 – 0.69 / 1.48 – 1.56 | **Échange automatique** donneurs → receveur, en groupes ; relecture des cartes reçues (nouveaux identifiants) ; mot-clé d'origine transmis ; seuil tiré au hasard ; limites du site (100 cartes, 10 000 W). Comptes récents plafonnés à 12 req / min. File des prix des cartes tirées gardée dans le stockage. `BG_VERSION` contre l'ancien service worker gardé par Chrome. |
| 0.70 – 0.72 / 1.57 – 1.58 | Nettoyage des vieilles migrations ; remise en vente des invendus fusionnée dans la vente en boucle ; essai des lectures sans onglet. |
| 0.73 – 0.74 / 1.59 – 1.61 | Nouveautés seules pour les grosses collections ; titres gardés et mots-clés envoyés ≤ 1 / 30 min (écritures) ; échange lancé par le solde avec au moins 20 cartes. |
| 0.75 / 1.62 | **Garde-fous des légendaires** : L / L+ jamais défaussées, L+ jamais vendues sauf **prix fixe**. |
| 0.76 / 1.63 | Thème des fêtes du site désactivable (charge graphique) ; mots-clés seulement dans la fenêtre de composition des échanges ; totaux seulement sur les échanges reçus (page figée sur un gros historique). |

## 5. Relecture globale et fin de la refonte (0.77 → 0.80 ; hub 1.64 → 1.67) — 23 décembre

| Versions | Apports |
|---|---|
| 0.77 / 1.64 | Relecture complète du code puis vérification : collection gardée en mémoire par l'extension et écrite ≤ 1 / 20 s, plus d'écouteur de stockage dans les pages du site (cause des gels), demandes du hub jamais refaites ; blocage mutuel du hub supprimé, pont p95 5 s → 14 ms. BrowserMetrics de Chrome passé en tmpfs par le lanceur (≈ 2/3 des écritures SSD). |
| 0.78 / 1.65 | Le hub **se fie aux envois** des extensions (le disque devient le secours). |
| 0.79 / 1.66 | **Collection dans IndexedDB**, une ligne par carte (17,7 Mo → ~15 Ko par écriture). |
| 0.80 / 1.67 | **Collection envoyée par différences** (13,6 Mo → quelques Ko). 1.67.1 : valeurs d'un Chrome éteint oubliées aussitôt. |

Le 24/12, le projet a été arrêté et partagé en deux versions (autonome et avec hub), nettoyées de toute donnée privée.

## 6. Décisions marquantes

| Décision | Raison |
|---|---|
| Ouverture des paquets en appuyant sur la page, jamais par la route d'ouverture | Rester au plus près d'un joueur humain. |
| Aucune action dans les fenêtres de vérification ; attendre puis continuer ou s'arrêter | Ne jamais contourner un contrôle anti-robot. |
| Aucune notification Chrome | Choix de l'utilisateur : tout dans la popup, le tableau de bord et le Journal. |
| Jeton de session limité à une liste fermée d'opérations | Étiquettes, descriptions, liste de souhaits et succès n'existent que dans la base Supabase du site. |
| L'étiquette fait foi (une carte étiquetée n'est pas vendue automatiquement) | Logique de tri de l'utilisateur ; pas d'exclusion par rareté, sauf les garde-fous des légendaires. |
| Extension utilisable sans hub | Le hub ne doit pas devenir un point de panne ; il ajoute la coordination. |
| Le hub ne contacte jamais le site | Toutes les requêtes passent par les extensions et leurs limites. |
| Mise conseillée retirée, baisse de prix à 0 % par défaut | Données de ventes : effet nul ou négatif. |
| Firefox retiré | Coût de maintenance ; seule cible Chrome. |
| Long-poll et WebSocket écartés | Une fois le hub allégé, le poll à la minute suffit. |
| Mises à jour pilotées par le hub, jamais pendant une enchère auto proche | Ne pas couper une action en cours. |
