# Résumé des fonctionnalités

**WikiMasters avec hub** = une extension Google Chrome par compte du jeu (WikiMasters Assistant 0.80.0) + un tableau de
bord commun (HubMasters 1.67.1) + un lanceur de sessions Chrome (Linux). Compatible **Google Chrome uniquement**.
Détail : [FONCTIONNALITES-EXTENSION.md](FONCTIONNALITES-EXTENSION.md) et [FONCTIONNALITES-HUB.md](FONCTIONNALITES-HUB.md).

## L'extension (dans chaque session)

| Domaine | En bref |
|---|---|
| **Paquets** | Ouverture « en direct » (touche Espace sur la page du site, jamais la route d'ouverture), manuelle ou automatique « au bon moment » (~toutes les 70–90 min) ; jamais le bouton payant ; pause de nuit aléatoire pour rester à 115–119 paquets / 24 h (limite du site : 120). |
| **Vérification du site** | Attente de 6 s une fois, sans rien toucher ; continue si la page est revenue, sinon pause jusqu'à « Reprendre ». Jamais de contournement. |
| **Succès** | Réclamation en un clic ou après chaque ouverture. |
| **Collection et prix** | Chargement interruptible, mise à jour locale, relecture passive, rechargement quotidien après la nuit ; prix moyen (semaine, sinon mois), bas / haut, ventes, cache 7 jours ; ≤ 25 requêtes / min par compte. |
| **Plus chères** | Classement, filtres, score de vente (0–100), sélection, mise en vente, défausse à l'unité. |
| **Ventes** | Mise en vente avec récapitulatif ; annulation en 2 clics ; **vente auto en boucle** des cartes sans étiquette (gain espéré, prix suspects écartés, « Non vendu » après N tours selon la rareté, 6 h avant la nuit) ; **prix fixe** pour les L+ (jamais vendues autrement) ; résumé des ventes. |
| **Enchères auto** | Mise du minimum X s avant la fin (11 s par défaut), jusqu'à un maximum en W ou en % ; sans onglet ; mode boucle ; budget quotidien optionnel ; bascule au bouton « Miser » si le site demande une vérification. |
| **Liste de souhaits** | Copie des cartes manquantes d'un autre joueur, export / import / retirer les possédées / vider (sauvegarde auto), surveillance des souhaits mis en vente et enchère auto optionnelle. |
| **Étiquettes** | Règles par mots-clés (titre, descriptions courte et longue ; `mot*`, `*mot*`, `-mot`), à chaque paquet ; étiquettes auto des légendaires, des cartes gagnées, des invendus ; application à la collection ; export / import. Une carte étiquetée n'est jamais vendue automatiquement. |
| **Défausse** | Par lots de 50 en plusieurs passes, filtres (doublons, sans étiquette, valeur < X…), confirmation en tapant le nombre ; jamais favoris, étiquettes exclues, cartes en vente, **L / L+**. |
| **Échanges** | Totaux et écart sur les échanges reçus et dans la fenêtre de composition ; aucun envoi seul. |
| **Sur le site** | Prix moyen et mot-clé d'origine sur les cartes visibles ; barre de raccourcis. |
| **Suivi** | Progression, tirages, rentabilité, courbe quotidienne, Journal ; export complet et transfert du compte vers un autre PC. |
| **Hors ligne** | Tout fonctionne sans hub ; seules les fonctions communes manquent. |

## Le hub (une page pour tous les comptes)

| Onglet | En bref |
|---|---|
| **Vue d'ensemble, Évolution, Journal** | État de chaque session (version, activité, solde, valeur, req./min), courbes par jour, journaux fusionnés. |
| **Collections** | Classement de toutes les collections ; « Charger la collection », « Compléter les prix », « Collection puis prix » ; défausse et étiquettes en masse (revérifiées par le hub puis par l'extension, mot de passe) ; prix fixe des L+ ; file des demandes. |
| **À surveiller** | Légendaires récentes, cartes de valeur faciles à vendre, retrait d'étiquettes, suivi des prix fixes. |
| **Étiquettes** | Statistiques, règles modifiées pour tous les comptes à la fois, regroupement par fonction, dernières étiquettes. |
| **Cartes gardées** | Ne pas réétiqueter un titre déjà gardé ; lecture des collections de contacts ; liste de souhaits de référence. |
| **Alertes** | Légendaires mises en vente (compte qui surveille, toutes les 45 s), son et bandeau, rappel 1 min avant la fin, enchère auto en un clic, **achat automatique** avec maximum. |
| **Ventes, Tirages, Défausses** | Mémoire longue SQLite : ventes par tranche de score, « Ce qui se vend », tirages, défausses. |
| **Administration** | Sessions toujours allumées ou **à la demande** (Linux), **échange automatique** en groupes donneur → receveur, son et thème des fêtes du site, politique de vente commune, cartes suspectes, lectures sans onglet, ajout de compte, santé du PC, pool partagé des prix. |
| **Automatismes** | Mise à jour automatique des extensions, pool de prix (le plus récent gagne), lots de 50 prix répartis entre comptes, mémoire longue, sessions à la demande. |

Captures du hub et de l'extension (données simulées) : section « Aperçu » du [README](../README.md#aperçu), fichiers
dans [`captures/`](captures/).

## Garde-fous communs

Confirmation avant tout acte irréversible ; mot de passe du hub pour les actions sensibles ; L / L+ jamais défaussées,
L+ jamais vendues sans prix fixe ; favoris et étiquettes exclues protégés ; ≤ 25 requêtes / min par compte ; aucune
lecture de fond la nuit (sauf alertes et enchères) ; aucune action dans les fenêtres de vérification du site ; le hub ne
contacte jamais le site ; une demande n'est jamais exécutée deux fois.
