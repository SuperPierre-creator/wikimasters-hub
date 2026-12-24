# Routes du site connues (observées en novembre–décembre 2026)

Ces routes ne sont **pas documentées par le site** : elles ont été relevées dans le code des pages et en observant les
échanges du navigateur, du 30/11 au 23/12/2026. Elles peuvent changer sans prévenir. Les formats ci-dessous ne
montrent que les champs utilisés.

Toutes les requêtes partent du navigateur connecté (cookies du site). L'extension ne les appelle que depuis une **liste
blanche** (`ALLOWED` dans `assistant/extension/content.js`) ; toute nouvelle route appelée par `background.js` doit y
être ajoutée (un test le vérifie).

> Rappel : limite d'environ **30 à 37 requêtes par minute et par compte** (≈ 15 pour un compte récent), réponse
> 403 `automation_limit` au-delà, débloquée après ~1 min. Voir [LIMITES-ET-MISES-EN-PLACE.md](LIMITES-ET-MISES-EN-PLACE.md).

## Sommaire

- [Collection](#collection) · [Catalogue et liste de souhaits](#catalogue-et-liste-de-souhaits) · [Prix](#prix)
- [Marché et enchères](#marché-et-enchères) · [Défausse](#défausse) · [Échanges](#échanges)
- [Paquets](#paquets) · [Succès](#succès) · [Solde, notifications, contacts, profils](#solde-notifications-contacts-profils)
- [Base Supabase du site](#base-supabase-du-site) · [Préférences de la page](#préférences-de-la-page) · [Interface (DOM)](#repères-dans-linterface-dom)

---

## Collection

| Requête | Réponse / remarques |
|---|---|
| `GET /api/my-collection?sort=rarity&page=N&stats=0` | 50 exemplaires par page : `{collection:[{id (exemplaire), card_id, card{id, wikipedia_title, rarity, category, …}, tags, count, starred, obtained_at, is_shiny, …}], total, …}`. `id` n'est pas unique dans la liste. Page parfois périmée (sans étiquettes) quelques minutes après un changement. `pendingTradeCardIds` présent mais toujours vide. |
| … `&q=texte` | Recherche par titre (relecture ciblée d'une carte). |
| … `&rarity=R` | Filtre par rareté (parfois ignoré : vérifier). |
| … `&owned_by=<pseudo>` | Utilisé par l'écran d'échange avec un ami. |
| `GET /api/my-collection/stats?sort=rarity` | Effectifs par rareté. |

## Catalogue et liste de souhaits

| Requête | Réponse / remarques |
|---|---|
| `GET /api/cards?page=N&sort=rarity` | Catalogue (~2,8 millions de cartes), 50 par page : `{cards[{id, wikipedia_title, rarity, summary, category, …}], total, rarityCounts, ownedCardIds, wishlistCardIds, friendOwners}`. Paramètres `q=`, `rarity=` (`rarities=` ignoré). Chaque carte a **une seule rareté**. `ownedCardIds` n'inclut pas les cartes en vente. |
| `GET /api/cards?page=N&sort=rarity&wishlist=1` | Cartes de SA liste de souhaits (lecture sans jeton). |
| Écriture de la liste | Seulement par la base Supabase (voir plus bas). |

## Prix

| Requête | Réponse / remarques |
|---|---|
| `GET /api/marketplace/cards/{carte}/price-history` | Historique des prix de la carte, `by_rarity` pour toutes les raretés (une requête couvre toutes les raretés). En-tête `cache-control: private, max-age=300`. C'est la route la plus surveillée par la limite par minute. |
| `GET /api/marketplace/cards/{carte}/sales` | `{recent:[{id (enchère), final_price, settled_at, rarity}]}`. |

Calcul de l'extension : prix moyen de la dernière semaine avec des ventes, sinon du dernier mois, pour la rareté ;
bas / haut sur la même période ; nombre de ventes récentes et totales.

## Marché et enchères

| Requête | Réponse / remarques |
|---|---|
| `GET /api/marketplace?page=N&limit=50&sort=recent[&rarity=L][&q=titre]` | Ventes en cours. `limit` ≤ 50 (100 → 403). Liste mise en cache ~40 s côté site. Pas de filtre « brillante » (`shiny=1` ignoré) : lire `auction.is_shiny` / `card.is_shiny`. |
| `GET /api/marketplace?page=1&limit=1&sort=recent&mine=1` | Mes enchères : `selling` (en cours), `history` (terminées : `settled_sold`, `settled_unsold`, `cancelled` ; peut contenir des achats), `won` (gagnées : `card`, `snapshot_rarity`, `final_price`, `settled_at`, `owned` ; sans identifiant d'exemplaire), `bidding`. `seller_id` = mon identifiant. |
| `GET /api/marketplace/{enchère}` | `{auction:{status, end_at, base_amount, current_bid, current_bidder_id, snapshot_rarity, card, is_shiny, seller_id, …}, bids:[{bidder_id, bidder{username}, amount, placed_at}]}`. |
| `POST /api/marketplace` `{card_id: <exemplaire>, base_amount, duration_minutes}` | 201 `{auction_id}`. Erreurs vues : « Vous ne possédez pas cette carte » (identifiant périmé), « Limite de 5 », **409** « Cette carte est déjà engagée dans un échange en attente », « Vérification anti-bot requise. ». |
| `DELETE /api/marketplace/{enchère}` | `{status:"cancelled"}` ; seulement sans mise ; la carte revient sous un **nouvel identifiant**. |
| `POST /api/marketplace/{enchère}/bid` `{amount}` | `{auction_id, current_bid, bidder_balance}` (pas d'identifiant du miseur). Mise minimale = `base_amount` sans mise, sinon `max(ceil(1.1 × current_bid), current_bid + 1)`. Mise débitée, remboursée si surenchéri. Mise dans les 10 dernières secondes → fin + 60 s. Peut demander une vérification. |

Une vente est réglée environ 3 s après la fin de l'enchère.

## Défausse

| Requête | Réponse / remarques |
|---|---|
| `POST /api/user-cards/bulk-discard` `{card_ids:[exemplaires]}` | `{balance, discarded_count, failed}`. **Définitif.** Un exemplaire par carte et par passe. |

## Échanges

| Requête | Réponse / remarques |
|---|---|
| `GET /api/trades` | `{trades:[{id, status, items:[{card{id, rarity, wikipedia_title}, snapshot_rarity, offered_by, user_card_id}], initiator{id, username}, recipient{…}, initiator_id, recipient_id, initiator_wikibidous, recipient_wikibidous}]}`. |
| `GET /api/trades?active=1` | Échanges en attente. |
| `POST /api/trades` `{recipient_id, items:[{user_card_id, card_id, offered_by}], initiator_wikibidous, recipient_wikibidous}` | Crée un échange (format relevé le 21/12 sur un échange fait à la main). |
| `PATCH /api/trades/{id}` `{action:"accept"}` | Accepte. |

Limites : 100 cartes au total par échange, 10 000 W au plus de chaque côté. Une carte échangée change d'identifiant chez
le nouveau propriétaire.

## Paquets

| Requête | Réponse / remarques |
|---|---|
| `POST /api/packs/open` | Envoyée **par la page** quand on appuie sur Espace (l'extension ne l'appelle jamais). La réponse contient les 5 cartes (lue par `hook.js`). |
| Refus quotidien | 429 `rate_limit_daily` avec `retry_after` (remise à zéro d'une fenêtre fixe de 24 h, 120 paquets). |
| Vérification | Réponse `human_verification_required` ou fenêtre de vérification dans la page. |
| Recharge | 1 paquet / 10 min, 10 au maximum (compte PRO : 3 min, 20). Compteur affiché « N / 10 paquets disponibles ». |

## Succès

| Requête | Réponse / remarques |
|---|---|
| `POST /api/achievements/check` `{event:"achievements_sync"}` | `{unlocked, progress:[{code, current, target}]}`. Sans corps → 500. Appelée par la page Succès au chargement. |
| `POST /api/achievements/claim` `{achievement_id}` | `{ok, already_claimed, claimed_at, amount}`. L'extension clique les boutons « Réclamer » de la page au lieu de l'appeler. |
| Tables Supabase `achievements`, `user_achievements` | Liste des succès et succès non réclamés (`claimed_at` nul). |

## Solde, notifications, contacts, profils

| Requête | Réponse / remarques |
|---|---|
| `GET /api/wikibidous` | `{balance}`. |
| `GET /api/notifications` | `{notifications:[{type, data, read, created_at}]}`, 50 dernières tous types. Types vus : `marketplace_wishlist_listed` (`card_id`, `card_title`, `auction_id`, sans `is_shiny`), `marketplace_auction_sold`, `marketplace_auction_unsold`, `marketplace_auction_midpoint_nudge`, `trade_offer`. |
| `GET /api/friends` | `{friendships:[{addressee{id, username}, requester{id, username}, status}]}`. |
| `GET /api/profile/{pseudo}/collection?page=N&sort=rarity&stats=1[&rarity=R]` | Collection d'un joueur, 50 / page, triée par rareté (L → C) puis date d'obtention décroissante : `{collection:[{id, card, tags, count, card_id, starred, obtained_at, owned_by_viewer}], total, rarityCounts, tagOptions, profileId}`. Par identifiant → 404. Filtre `tag_id` ignoré et `tagOptions` vide pour un visiteur. |

## Base Supabase du site

Les étiquettes, les descriptions longues, la liste de souhaits et les succès sont dans une base Supabase
(`https://<projet>.supabase.co/rest/v1/…`). L'extension retrouve l'adresse et la clé publique (rôle `anon`) dans les
scripts `/_next/` de la page (gardées 7 jours) et utilise le **jeton de session** de l'utilisateur, lu dans le cookie
au moment de l'appel, jamais stocké.

| Opération | Requête |
|---|---|
| Lister ses étiquettes | `GET tags?select=id,name,color&user_id=eq.<moi>&order=name.asc` |
| Créer une étiquette | `POST tags` |
| Étiqueter | `POST user_card_tags?on_conflict=user_card_id,tag_id` (lots de 100) |
| Retirer une étiquette | `DELETE user_card_tags?tag_id=eq.<t>&user_card_id=in.(…)&select=user_card_id` (renvoie les lignes retirées) |
| Descriptions longues | `GET cards?select=id,summary&id=in.(…)` (100 par requête) |
| Liste de souhaits | `POST wishlist_items {user_id, card_id}` ; `DELETE wishlist_items?user_id=eq.<moi>&card_id=in.(…)` ; vider : `DELETE wishlist_items?user_id=eq.<moi>` |
| Succès non réclamés | `GET user_achievements?select=achievement_id&user_id=eq.<moi>&claimed_at=is.null` |

L'identifiant de l'utilisateur est le champ `sub` du jeton de session (= `seller_id` / `bidder_id` du marché).

## Préférences de la page

Valeurs `localStorage` du site (aucune requête) : `wiki-masters-sound` (« off »), `wiki-masters-holiday` (« off » /
« on », lue une fois au chargement ; thème actif du 1er décembre au 6 janvier, classe `holiday` sur `<html>`, éléments
`.holiday-only`, `.holiday-lights`), ainsi que `wiki-masters-theme`, `-3d`, `-haptics`, `-tilt`.

## Repères dans l'interface (DOM)

Utilisés par `content.js` ; à revérifier si le site change d'interface.

- Page Paquets (`/pulls`) : textes « Ouvrir un paquet », « N / 10 paquets disponibles », « Carte k / 5 », bouton
  « Continuer » ; la fenêtre de vérification n'a pas le rôle `dialog`.
- Tuile de carte : élément dont la classe contient `glow-<rareté>` ; 1re ligne du texte = rareté, 2e = titre.
- Page d'une enchère : champ `input[aria-label="Montant de la mise"]` (React : setter natif + événement `input`), bouton
  « Miser ».
- Page Échanges (`/trades`) : onglets Reçues / Envoyées / Historique (même adresse ; onglet actif souligné
  `border-b-2`) ; lignes compactes « R · Titre » ; « Détail de l'échange » = fenêtre `.fixed.inset-0` ; composition =
  autre fenêtre avec « Moi : N cartes » et onglets « Mes cartes » / « Cartes de X » (le site ajoute le nombre de cartes
  au nom de l'onglet) ; tuile sélectionnée = bouton avec la classe `border-[var(--color-accent)]`.
- Le site utilise `window.confirm` pour certaines actions.
