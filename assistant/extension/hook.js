// WikiMasters Assistant — script injecté dans la PAGE du site (monde « MAIN »), au chargement.
// Rôle : repérer les réponses d'ouverture de paquet, de réclamation de succès et les listes de cartes du site lui-même (quand on appuie sur Espace ou clique
// « Ouvrir ») et les transmettre au content script de l'extension par window.postMessage.
// Ne modifie aucune requête, ne lit aucun cookie ni jeton.
(() => {
  if (window.__wmaHook) return;
  window.__wmaHook = true;
  const PACK = /^\/api\/packs\/(open|special|pro-daily|grace)$/;
  const CLAIM = /^\/api\/achievements\/claim$/;   // réclamation d'un succès (bouton « Réclamer » du site)
  const LISTS = /^\/api\/(my-collection|cards|marketplace|trades|profile\/[^/]+\/collection)(\/[^/]+)?$/;   // listes de cartes affichées
  const original = window.fetch;
  window.fetch = async function (input, init) {
    const res = await original.apply(this, arguments);
    try {
      const url = typeof input === "string" ? input : (input && input.url) || String(input);
      const u = new URL(url, location.origin);
      const path = u.pathname;
      if (!path.startsWith("/api/")) return res;   // 0.77.0 (revue 23/12) : pages et ressources du site ignorées d'emblée
      // 0.77.0 (revue 23/12) : méthode lue aussi sur un objet Request (fetch(new Request(…, {method}))) ; avant, seul init comptait.
      const method = String((init && init.method) || (input && typeof input === "object" && input.method) || "GET").toUpperCase();
      // 0.77.0 (revue 23/12) : réponse lue UNE fois (un seul clone, une seule analyse JSON partagée) ; avant, une page de
      // MA collection était clonée et analysée deux fois (cartes + étiquettes), un paquet deux fois aussi.
      let jsonP = null;
      const json = () => jsonP || (jsonP = res.clone().json());
      // Collection d'un autre joueur (page profil) : on mémorise la requête du site (filtres en cours : étiquette,
      // rareté, recherche) pour que le bouton « liste de souhaits » suive exactement le filtre affiché.
      if (/^\/api\/profile\/[^/]+\/collection$/.test(path)) {
        window.postMessage({ __wma: "profileQuery", path, search: u.search }, location.origin);
      }
      // Prix demandés par le site LUI-MÊME (ex. fenêtre de mise en vente) : ils comptent dans sa limite (~30 / min) ;
      // on le signale à l'extension, qui les ajoute à son propre compteur (0.13.2). Les requêtes de l'extension ne passent pas ici.
      if (/^\/api\/marketplace\/cards\/[^/]+\/price-history$/.test(path)) window.postMessage({ __wma: "priceSeen" }, location.origin);
      // MA collection affichée par le site : étiquettes et favoris à jour (étiquette retirée sur le site → l'extension le
      // sait sans rien redemander, 03/12). Seulement les champs utiles.
      if (path === "/api/my-collection" && method === "GET" && res.ok) {
        json().then((j) => {
          const items = ((j && j.collection) || []).slice(0, 200).map((x) => ({ id: x.id, card_id: x.card_id, count: x.count, starred: x.starred,
            is_shiny: x.is_shiny, obtained_at: x.obtained_at, tags: x.tags,
            card: x.card ? { id: x.card.id, wikipedia_title: x.card.wikipedia_title, rarity: x.card.rarity, category: x.card.category, image_url: x.card.image_url, wikipedia_url: x.card.wikipedia_url } : null }));
          if (items.length) window.postMessage({ __wma: "myCollectionPage", items }, location.origin);
        }).catch(() => {});
      }
      // Catalogue « Toutes les cartes » : on signale si le filtre « Liste de souhaits » est actif (wishlist=1).
      if (path === "/api/cards") {
        window.postMessage({ __wma: "cardsQuery", search: u.search }, location.origin);
      }
      // Listes de cartes affichées (collection, catalogue, profil, marché, paquet) : on transmet seulement
      // [id de la carte, titre, rareté] pour afficher le prix moyen connu de l'extension sur chaque carte (01/12).
      if ((method === "GET" && LISTS.test(path) && res.ok) || PACK.test(path)) {
        json().then((j) => {
          const cards = [];
          const walk = (o, d) => {
            if (!o || typeof o !== "object" || d > 5 || cards.length > 2000) return;
            if (Array.isArray(o)) { for (const x of o) walk(x, d + 1); return; }
            if (typeof o.wikipedia_title === "string" && typeof o.rarity === "string" && typeof o.id === "string") cards.push([o.id, o.wikipedia_title, o.rarity]);
            for (const k in o) if (o[k] && typeof o[k] === "object") walk(o[k], d + 1);
          };
          walk(j, 0);
          if (cards.length) window.postMessage({ __wma: "cardList", cards }, location.origin);
        }).catch(() => {});
      }
      // 0.63.0 (demande du 21/12) : format des échanges et des préférences du compte, appris sur une action faite À LA MAIN
      // (création / acceptation d'un échange, bouton « Sons »). Seulement ces chemins, jamais un corps contenant un mot de passe.
      if (method !== "GET" && /^\/api\/(trades|settings|preferences|profile|me|users?|account)(\/|$)/.test(path)) {
        const body = init && typeof init.body === "string" ? init.body.slice(0, 3000) : null;
        if (!body || !/pass(word)?|token|secret/i.test(body)) {
          res.clone().text().then((t) => window.postMessage({ __wma: "siteCall", method, path, body, status: res.status, response: String(t || "").slice(0, 2000) }, location.origin))
            .catch(() => {});
        }
      }
      const kind = PACK.test(path) ? "pack" : CLAIM.test(path) ? "claim" : null;
      if (kind) {
        json()
          .then((j) => window.postMessage({ __wma: kind, path, status: res.status, json: j }, location.origin))
          .catch(() => window.postMessage({ __wma: kind, path, status: res.status, json: null }, location.origin));
      }
    } catch (_e) { /* jamais bloquant */ }
    return res;
  };
})();
