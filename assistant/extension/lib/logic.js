// WikiMasters Assistant — logique pure (sans accès au navigateur), testée dans tests/tests.html.

export const RARITIES = ["L", "UR", "SR", "R", "PC", "C"];
export const RARITY_LABELS = { L: "Légendaire", UR: "Ultra Rare", SR: "Super Rare", R: "Rare", PC: "Peu Commun", C: "Commun" };
export const DURATIONS = [10, 30, 60, 180, 360, 720];
export const MAX_ACTIVE_AUCTIONS = 5;
export const MIN_INTERVAL_MINUTES = 10;

export const DEFAULT_SETTINGS = {
  tagRules: [],             // [{ tag, keywords: "mot1, mot2*", where: "title"|"desc"|"both", enabled }]
  autoOpen: false,
  reloadOtherTabs: false,   // 0.61.0 : retiré  réglage gardé pour la compatibilité, sans effet
  showToolbar: true,        // barre de raccourcis de l'extension sur les pages du site
  showSitePrices: true,     // prix moyen connu (cache local) affiché sur chaque carte des pages du site
  showSiteKeywords: true,   // mot-clé d'origine affiché sur les cartes (bas de carte, liste des échanges) — 0.39.0
  openTiming: "smart",      // "smart" : se cale sur la recharge des paquets ; "random" : entre minMinutes et maxMinutes
  autoClaim: true,          // réclamer les succès après une ouverture s'il y en a à réclamer
  nightPause: true,         // pause de nuit d'un seul tenant, horaire aléatoire : ~115-119 paquets / 24 h (limite du site : 120)
  nightCollection: true,    // recharger toute la collection chaque jour APRÈS la pause de nuit (0.50.0 ; avant : au début, décoché)
  autoTagL: true,           // toute carte Légendaire reçoit une étiquette (demande du 01/12) — activé par défaut
  autoTagLName: "Légendaire",
  autoTagWon: true,         // carte gagnée à une enchère (auto ou à la main) : étiquette automatique (demande du 05/12)
  autoTagWonName: "Achetée",
  wishWatch: false,         // surveiller les cartes de la liste de souhaits mises en vente — désactivé par défaut
  showClearWishlist: false, // afficher le bouton « Vider la liste de souhaits » (Toutes les cartes) — désactivé par défaut
  minMinutes: 15,
  maxMinutes: 40,
  priceMaxAgeHours: 168,   // prix valable 7 jours (demande du 16/12 : solliciter le site le moins possible)
  excludedTags: [],
  sellMode: "percent",     // "percent" | "fixed" (0.58.0 : « advised », mise conseillée, retiré → migré en 100 %)
  sellPercent: 100,
  sellFixed: 10,
  sellDuration: 60,
  // Enchères auto (01/12, idées 2-3-4) et remise en vente (idée 5)
  snipeBudget: 0,           // W engagés au plus par jour par les enchères auto (0 = sans limite ; 0.60.0 : plus de plafond par défaut)
  wishSnipe: false,         // liste de souhaits en vente → enchère auto programmée d'office — désactivé par défaut
  wishSnipePct: 80,         // … max = 80 % du prix moyen (0 = sans limite en %, il faut alors un max en W)
  wishSnipeLeadSec: 11,     // … mise 11 s avant la fin (0.44.0, demande du 19/12)
  snipeBidMode: "request", // mise des enchères auto : "request" (requête) ou "click" (bouton « Miser » ; choisi d'office à la 1re vérification)
  wishSnipeMaxW: 0,         // … et jamais plus de N W (0 = pas de plafond en W)
};

// Recharge des paquets (code du site, 30/11/2026) : 1 paquet toutes les 10 min, 10 au maximum (compte non PRO).
export const PACK_REGEN_MINUTES = 10;
export const PACK_CAP = 10;

/**
 * Ouverture « au bon moment » : prochaine ouverture juste avant que la réserve soit pleine (aucun paquet gratuit
 * perdu, moins de passages). Plein à : dernière recharge + (10 − restants) × 10 min ; on vise 10 à 30 min avant,
 * jamais moins de 10 min d'ici. Renvoie null si les données manquent (repli sur le délai aléatoire).
 */
export function smartDelayMinutes(remaining, lastRegenAt, now = Date.now(), rng = Math.random) {
  const t0 = Date.parse(lastRegenAt || "");
  if (remaining == null || Number.isNaN(t0)) return null;
  const fullAt = t0 + Math.max(0, PACK_CAP - Number(remaining)) * PACK_REGEN_MINUTES * 60000;
  const target = fullAt - (10 + rng() * 20) * 60000;
  const minutes = Math.round((target - now) / 60000);
  return Math.min(PACK_CAP * PACK_REGEN_MINUTES, Math.max(MIN_INTERVAL_MINUTES, minutes));
}

/** Délai aléatoire (minutes, entier) entre min et max, jamais sous MIN_INTERVAL_MINUTES. */
export function nextDelayMinutes(min, max, rng = Math.random) {
  let lo = Math.max(MIN_INTERVAL_MINUTES, Math.round(Number(min) || 0));
  let hi = Math.max(lo, Math.round(Number(max) || 0));
  return lo + Math.floor(rng() * (hi - lo + 1));
}

/** Délai de reprise après une erreur serveur (minutes) : 30, 60, 120… plafonné à 360. */
export function backoffMinutes(failures) {
  return Math.min(360, 30 * 2 ** Math.max(0, failures - 1));
}

/**
 * Classe une réponse de POST /api/packs/open.
 * @returns {"ok"|"verification"|"empty"|"rate_limited"|"server_error"|"auth"|"error"}
 */
export function classifyOpenResponse(status, json) {
  if (status === 200 && json && Array.isArray(json.cards)) return "ok";
  if (json && (json.code === "human_verification_required" || json.human_verification_required === true)) return "verification";
  if (status === 401) return "auth";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server_error";
  if (status === 400 || status === 403 || status === 409) return "empty"; // plus de paquet disponible (à confirmer)
  return "error";
}

/** Refus « vérification anti-robot » du site (réponse JSON ou message d'erreur), pour les mises et mises en vente. */
export function isVerificationResponse(json, message = "") {
  if (json && (json.code === "human_verification_required" || json.human_verification_required === true)) return true;
  const txt = `${message} ${json ? (json.error || json.message || "") : ""}`;
  return /anti-?bot|v[ée]rification|humain|captcha/i.test(txt);
}

/** Mise par clic sur « Miser » pour cette enchère auto ? Réglage « toujours », ou CETTE enchère du site passée au clic
 *  après une vérification (clickAuction) ; une autre enchère (simultanée ou suivante en mode boucle) reste en requête. */
export function bidsByClick(sn, st) {
  return !!sn && ((st && st.snipeBidMode === "click") || (!!sn.clickAuction && sn.clickAuction === sn.auctionId));
}

/** Normalise une carte renvoyée par l'ouverture d'un paquet en entrée d'historique. */
export function pullRecord(card, openedAt, packType = "normal") {
  return {
    at: openedAt,
    pack: packType,
    userCardId: card.user_card_id || null,
    cardId: card.id,
    title: card.wikipedia_title || "",
    rarity: card.rarity || "?",
    image: card.image_url || null,
    url: card.wikipedia_url || null,
    category: card.category || "",
  };
}

// ----------------------------------------------------------------------------- étiquetage automatique
/** Minuscules, sans accents ni ponctuation : « Espèce d'oiseaux » → « espece d oiseaux ». */
export function normText(s) {
  return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * Mots-clés d'une règle : séparés par des virgules ; « mot* » = commence par ; « *mot* » = contient ;
 * « -mot » = mot EXCLU (ex. « *mer*, -amer, -merci »), avec les mêmes jokers (« -*drome »).
 */
export function parseKeywords(text) {
  return String(text || "").split(/[,;\n]/).map((k) => k.trim()).filter(Boolean).map((k) => {
    const exclude = k.startsWith("-");
    const body = exclude ? k.slice(1).trim() : k;
    const contains = body.startsWith("*");
    const prefix = contains || body.endsWith("*");
    return { raw: k, words: normText(body.replace(/^\*+|\*+$/g, "")), prefix, contains, exclude };
  }).filter((k) => k.words);
}
/** Retire du texte (déjà normalisé) les mots exclus ; un mot exclu en plusieurs mots est retiré comme expression. */
function stripExcluded(text, excl) {
  if (!excl.length) return text;
  // 0.77.0 (revue 23/12) : aucun mot exclu présent dans le texte → texte inchangé, sans découpage (un mot exclu ne retire
  // que des mots qui le contiennent : « contient », « commence par », mot exact et expression impliquent tous includes()).
  if (!excl.some((k) => text.includes(k.words))) return text;
  let t = ` ${text} `;
  for (const x of excl.filter((k) => k.words.includes(" "))) t = t.split(` ${x.words} `).join("  ");
  const single = excl.filter((k) => !k.words.includes(" "));
  return t.split(" ").filter((w) => !single.some((k) => (k.contains ? w.includes(k.words) : k.prefix ? w.startsWith(k.words) : w === k.words))).join(" ").replace(/\s+/g, " ").trim();
}
/**
 * 0.77.0 (revue 23/12) : mots-clés d'une règle analysés UNE fois par texte de règle (avant : à chaque carte ; « Aperçu »
 * des étiquettes auto sur une grosse collection avec une vingtaine de règles : 4,2 s de calcul, page figée). Objets partagés, jamais modifiés.
 */
const KW_CACHE = new Map();
function ruleKeywords(text) {
  const key = String(text || "");
  let v = KW_CACHE.get(key);
  if (!v) {
    if (KW_CACHE.size >= 500) KW_CACHE.clear();
    const kws = parseKeywords(key);
    // needle : chaîne cherchée dans le texte encadré d'espaces (même règle que l'ancien hasKeyword, sans concaténation par carte).
    v = { incl: kws.filter((k) => !k.exclude).map((k) => ({ ...k, needle: k.contains ? k.words : k.prefix ? ` ${k.words}` : ` ${k.words} ` })),
          excl: kws.filter((k) => k.exclude) };
    KW_CACHE.set(key, v);
  }
  return v;
}

/**
 * Étiquettes à poser sur une carte selon les règles.
 * card : { title, category, summary } ; « desc » = catégorie + résumé (le résumé n'existe qu'à l'ouverture).
 * @returns [{ tag, keyword }]
 */
export function matchTagRules(card, rules) {
  const title = normText(card.title);
  const desc = normText(`${card.category || ""} ${card.summary || ""}`);
  const pt = ` ${title} `, pd = ` ${desc} `;
  const out = [];
  for (const r of rules || []) {
    if (!r || r.enabled === false || !String(r.tag || "").trim()) continue;
    if (r.rarity) {   // règle de rareté (ex. toute L) : mots-clés facultatifs
      if (card.rarity !== r.rarity) continue;
      if (!String(r.keywords || "").trim()) { if (!out.some((o) => o.tag.toLowerCase() === r.tag.trim().toLowerCase())) out.push({ tag: r.tag.trim(), keyword: `rareté ${r.rarity}` }); continue; }
    }
    const where = r.where || "both";
    const { incl, excl } = ruleKeywords(r.keywords);
    // 0.77.0 (revue 23/12) : textes encadrés d'espaces une fois par carte (pt, pd) ; recherche = includes(needle), comme avant.
    const pad = (t, p) => { const s = stripExcluded(t, excl); return s === t ? p : ` ${s} `; };
    const texts = where === "title" ? [pad(title, pt)] : where === "desc" ? [pad(desc, pd)] : [pad(title, pt), pad(desc, pd)];
    const kw = incl.find((k) => texts.some((t) => t.includes(k.needle)));
    if (kw && !out.some((o) => o.tag.toLowerCase() === r.tag.trim().toLowerCase())) out.push({ tag: r.tag.trim(), keyword: kw.raw });
  }
  return out;
}

/**
 * Règles importées d'un fichier : nettoyage et validation (étiquette et mots-clés non vides, « where » connu).
 * Accepte { rules:[…] } (fichier exporté par l'extension) ou directement un tableau.
 * @returns { rules:[…], rejected: nombre }
 */
export function sanitizeRules(input) {
  const list = Array.isArray(input) ? input : input && Array.isArray(input.rules) ? input.rules : null;
  if (!list) return { rules: [], rejected: 0, invalid: true };
  const rules = [];
  let rejected = 0;
  for (const r of list) {
    const tag = String((r && r.tag) || "").trim().slice(0, 40);
    const keywords = String((r && r.keywords) || "").trim().slice(0, 2000);
    if (!tag || !keywords) { rejected += 1; continue; }
    rules.push({ tag, keywords, where: ["title", "desc", "both"].includes(r.where) ? r.where : "both", enabled: r.enabled !== false });
  }
  return { rules, rejected };
}

/** Fusion : les règles importées remplacent celles de même étiquette (sans tenir compte de la casse), les autres s'ajoutent. */
export function mergeRules(current, imported) {
  const out = (current || []).map((r) => ({ ...r }));
  for (const r of imported) {
    const i = out.findIndex((x) => x.tag.toLowerCase() === r.tag.toLowerCase());
    if (i >= 0) out[i] = { ...r }; else out.push({ ...r });
  }
  return out;
}

/**
 * Plan d'étiquetage : [{ userCardId, title, tag, keyword }] en ignorant les étiquettes déjà présentes.
 * cards : [{ userCardId, title, category, summary, tags:[noms] }]
 */
/** Règles réellement appliquées : celles de l'utilisateur + l'étiquette automatique des Légendaires (réglage autoTagL). */
export function effectiveTagRules(st) {
  const rules = [...((st && st.tagRules) || [])];
  if (st && st.autoTagL !== false) rules.push({ tag: String(st.autoTagLName || "Légendaire").trim() || "Légendaire", rarity: "L", keywords: "", where: "both", enabled: true, auto: true });
  return rules;
}
export function planTagging(cards, rules, kept = null, wish = null) {
  const out = [];
  for (const c of cards) {
    if (!c.userCardId) continue;
    const have = new Set((c.tags || []).map((t) => t.toLowerCase()));
    // 0.49.0 (demande du 19/12) : carte de la liste de souhaits de référence (celle du compte source choisi dans le hub) → étiquette de collection
    // automatique du compte, mot-clé « souhait » (prioritaire sur « titre déjà gardé » : elle est gardée pour le compte source).
    if (wish && wish.tag && wish.keys && c.cardId && wish.keys.has(`${c.cardId}|${c.rarity}`) && !have.has(wish.tag.toLowerCase())) {
      out.push({ userCardId: c.userCardId, title: c.title, tag: wish.tag, keyword: wish.kw || "souhait" });
      have.add(wish.tag.toLowerCase());
    }
    // 0.47.0 (demande du 19/12) : titre déjà gardé ailleurs (étiquette auto sur un de mes comptes, ou carte étiquetée
    // d'un contact) → pas d'étiquette de mots-clés, la carte reste vendable. Jamais pour une L / L+ ; les règles de
    // rareté (Légendaire) et les autres étiquettes automatiques (Non vendu, Achetée) ne sont pas concernées.
    const skipKw = !!(kept && kept.size && c.rarity !== "L" && kept.has(normText(c.title)));
    for (const m of matchTagRules(c, rules)) {
      if (skipKw && !String(m.keyword || "").startsWith("rareté ")) continue;
      if (!have.has(m.tag.toLowerCase())) out.push({ userCardId: c.userCardId, title: c.title, ...m });
    }
  }
  return out;
}

/** Étiquette de collection automatique d'un compte : celle de ses règles de mots-clés actives (la plus fréquente). */
export function ruleTagOf(settings) {
  const cnt = new Map();
  for (const r of (settings && settings.tagRules) || []) {
    if (!r || r.enabled === false || r.rarity || !String(r.tag || "").trim()) continue;
    cnt.set(r.tag.trim(), (cnt.get(r.tag.trim()) || 0) + 1);
  }
  let best = null;
  for (const [t, n] of cnt) if (!best || n > cnt.get(best)) best = t;
  return best;
}

/** Raretés dans l'ordre du site (collection d'un profil : rareté, puis plus récente d'abord). */
export const SITE_RARITY_ORDER = ["L", "UR", "SR", "R", "PC", "C"];
/**
 * Lecture d'une page de collection d'un contact (0.47.0) : cartes étiquetées seulement, au format court, et si la
 * lecture « nouvelles cartes » peut s'arrêter (carte au plus aussi récente que la dernière déjà vue pour cette rareté).
 * @returns { items:[{id,t,r,s,o,tags}], newest, reachedMark, end }
 */
export function contactPage(list, mark, pageSize = 50) {
  const items = [];
  let reachedMark = false, newest = null;
  for (const x of list || []) {
    const o = x && x.obtained_at ? String(x.obtained_at) : "";
    if (!newest || o > newest) newest = o;
    if (mark && o && o <= mark) { reachedMark = true; continue; }
    const tags = ((x && x.tags) || []).map((t) => (t && typeof t === "object" ? t.name : t)).filter((t) => typeof t === "string" && t);
    if (tags.length && x.card) items.push({ id: x.id, t: x.card.wikipedia_title || "", r: x.card.rarity || "", s: !!x.is_shiny, o, tags: tags.slice(0, 10) });
  }
  return { items, newest, reachedMark, end: !list || list.length < pageSize };
}

/**
 * Lecture des nouvelles cartes d'un contact (0.49.3, demande du 20/12) : après la page où apparaît une carte déjà connue,
 * UNE page de plus est lue en entier (sans repère), par sécurité, avant de passer à la rareté suivante.
 * Retour : "rarity" (rareté suivante) ou "page" (page suivante ; extra = cette page suivante est la page de sécurité).
 */
/** 0.73.0 : repères d'une collection — obtention la plus récente par rareté (lecture des nouveautés seulement). */
export function collectionMarks(items) {
  const m = {};
  for (const c of items || []) {
    const o = c && c.obtainedAt ? String(c.obtainedAt) : "";
    if (o && c.rarity && !(m[c.rarity] >= o)) m[c.rarity] = o;
  }
  return m;
}
/** 0.73.0 : lecture complète de la collection due ? (comptes acheteurs : nouveautés chaque jour, complète tous les 7 jours) */
export const FULL_COLLECTION_DAYS = 7;
export function fullCollectionDue(role, fullAt, now = Date.now()) {
  return role !== "buyer" || !(fullAt > 0) || now - fullAt >= FULL_COLLECTION_DAYS * 864e5;
}

export function contactStep(pg, extra) {
  if (pg.end || extra) return { next: "rarity", extra: false };
  return { next: "page", extra: !!pg.reachedMark };
}

/**
 * Prix moyen à retenir pour une rareté donnée à partir de /price-history.
 * Dernière semaine avec des ventes, sinon dernier mois ; null si aucune vente.
 */
export function pickAvgPrice(history, rarity) {
  const r = history && history.by_rarity && history.by_rarity[rarity];
  if (!r) return null;
  const last = (arr) => (Array.isArray(arr) ? [...arr].reverse().find((p) => p && p.count > 0 && typeof p.avg === "number") : null);
  // Ventes au total : somme des mois (à défaut, des semaines) pour cette rareté.
  const sum = (arr) => (Array.isArray(arr) ? arr.reduce((s, p) => s + (Number(p && p.count) || 0), 0) : 0);
  const total = sum(r.monthly) || sum(r.weekly);
  // Durée couverte (en semaines) pour le rythme de ventes à long terme.
  const spanWeeks = Array.isArray(r.monthly) && r.monthly.length ? r.monthly.length * 4.35
    : Array.isArray(r.weekly) && r.weekly.length ? r.weekly.length : null;
  const out = (p, period) => ({ avg: Math.round(p.avg), count: p.count, total, spanWeeks, period, start: p.start,
    min: typeof p.min === "number" ? Math.round(p.min) : null, max: typeof p.max === "number" ? Math.round(p.max) : null });
  const w = last(r.weekly);
  if (w) return out(w, "semaine");
  const m = last(r.monthly);
  if (m) return out(m, "mois");
  return null;
}

/**
 * 0.67.1 : heure du rechargement quotidien de la collection (10 à 40 min après la fin de la pause de nuit).
 * Avant, chaque ouverture de paquets recalculait l'heure avec la pause SUIVANTE : la 1re ouverture du matin (juste après
 * la pause) repoussait le rechargement au lendemain, qui n'avait donc jamais lieu (plusieurs comptes : rien pendant plusieurs jours).
 * Une échéance encore à faire (pas faite, de moins de 12 h) est gardée. Renvoie la nouvelle échéance, ou null (inchangée).
 */
export function nextCollectionDue(prevDue, doneAt, planEnd, now, rnd = Math.random()) {
  if (!(planEnd > now) || (prevDue || 0) >= planEnd) return null;
  if (prevDue && prevDue > (doneAt || 0) && prevDue > now - 12 * 3600000) return null;   // encore à faire : gardée
  return Math.round(planEnd + (10 + rnd * 30) * 60000);
}

export function priceKey(cardId, rarity) {
  return `${cardId}|${rarity}`;
}

/** Prix moyen affiché : « nc » si le prix n'est pas chargé, « - » si la carte n'a aucune vente, sinon « N W ». */
export function priceLabel(entry) {
  if (!entry) return "nc";
  return entry.avg == null ? "-" : `${entry.avg} W`;
}

/**
 * Entrées de prix tirées d'UNE réponse /price-history : toutes les raretés présentes (une seule requête par carte),
 * plus une entrée vide pour la rareté demandée si elle n'a aucune vente.
 */
export function priceEntriesFromHistory(history, cardId, wantedRarity, now = Date.now()) {
  const rarities = new Set(Object.keys((history && history.by_rarity) || {}));
  if (wantedRarity) rarities.add(wantedRarity);
  return [...rarities].map((r) => {
    const p = pickAvgPrice(history, r);
    return [priceKey(cardId, r), { avg: p ? p.avg : null, count: p ? p.count : 0, total: p ? p.total : 0, spanWeeks: p ? p.spanWeeks : null,
      min: p ? p.min : null, max: p ? p.max : null, period: p ? p.period : null, fetchedAt: now }];
  });
}

/**
 * Prix encore valable ? maxAgeHours (7 jours par défaut depuis 0.30.0), et au moins 7 jours pour une carte sans vente.
 * Une entrée d'un ancien format (sans spanWeeks) est à recharger.
 */
export function isFresh(entry, maxAgeHours, now = Date.now()) {
  if (!entry || entry.spanWeeks === undefined) return false;
  const hours = Math.max(Number(maxAgeHours) || 168, entry.avg == null ? 7 * 24 : 0);
  return now - entry.fetchedAt < hours * 3600 * 1000;
}

/** Noms d'étiquettes d'une entrée de collection (formats possibles : chaînes ou objets). */
export function tagNames(tags) {
  if (!Array.isArray(tags)) return [];
  return tags
    .map((t) => (typeof t === "string" ? t : t && (t.name || t.label || (t.tag && (t.tag.name || t.tag.label)))))
    .filter(Boolean)
    .map(String);
}

/** Normalise une entrée de GET /api/my-collection. */
export function collectionRecord(item) {
  const c = item.card || {};
  return {
    id: item.id,                    // identifiant de MON exemplaire (sert à la mise en vente)
    cardId: item.card_id || c.id,
    title: c.wikipedia_title || "",
    rarity: c.rarity || "?",
    image: c.image_url || null,
    url: c.wikipedia_url || null,
    category: c.category || "",
    count: item.count || 1,
    starred: !!item.starred,
    shiny: !!item.is_shiny,
    tags: tagNames(item.tags),
    obtainedAt: item.obtained_at || null,
  };
}

/**
 * Lignes du classement « Plus chères ».
 * @param {Array} collection  entrées collectionRecord
 * @param {Object} prices     { "cardId|rarity": {avg, count, fetchedAt} }
 * @param {Object} f          { excludedTags:[], rarities:[], favoritesOnly, excludeFavorites, duplicatesOnly, keep, query, pricedOnly }
 */
export function rankCards(collection, prices, f = {}) {
  const excluded = new Set((f.excludedTags || []).map((t) => t.toLowerCase()));
  const rarities = f.rarities && f.rarities.length ? new Set(f.rarities) : null;
  const q = normText(f.query || "");
  const keep = Math.max(0, Number(f.keep ?? 1));
  const rows = [];
  for (const c of collection) {
    if (rarities && !rarities.has(c.rarity)) continue;
    if (!f.onlyTag && c.tags.some((t) => excluded.has(t.toLowerCase()))) continue;
    if (f.untaggedOnly && c.tags.length) continue;
    // 0.59.0 : seulement les cartes d'une étiquette (ou de l'étiquette d'une règle) ; les exclusions ne s'appliquent pas alors.
    if (f.onlyTag && !c.tags.some((t) => t.toLowerCase() === f.onlyTag)) continue;
    if (f.favoritesOnly && !c.starred) continue;
    if (f.excludeFavorites && c.starred) continue;
    if (f.duplicatesOnly && c.count <= keep) continue;
    if (q && !normText(c.title).includes(q)) continue;
    const p = prices[priceKey(c.cardId, c.rarity)];
    if (f.pricedOnly && !(p && p.avg != null)) continue;
    const sc = f.sellSettings ? saleScore(p, startingBid(p ? p.avg : null, f.sellSettings, p)) : null;
    rows.push({ ...c, price: p || null, score: sc ? sc.score : null, scoreInfo: sc, avg: p ? p.avg : null, sales: p ? p.count : 0, salesTotal: p ? (p.total ?? null) : null,
      min: p ? (p.min ?? null) : null, max: p ? (p.max ?? null) : null, period: p ? p.period : null, priceAt: p ? p.fetchedAt : null });
  }
  // Tri : prix moyen (défaut), ventes récentes (période du prix) ou ventes au total.
  const key = f.sort === "sales" ? (r) => r.sales : f.sort === "salesTotal" ? (r) => r.salesTotal : f.sort === "score" ? (r) => r.score
    : (r) => r.avg;
  rows.sort((a, b) => (key(b) ?? -1) - (key(a) ?? -1) || (b.avg ?? -1) - (a.avg ?? -1) || a.title.localeCompare(b.title, "fr"));
  return rows;
}

/**
 * Score de probabilité de vente (0 à 100) d'une carte mise en vente à la mise « bid ».
 * Modèle (économie des marchés d'enchères, simplifié) :
 *  - Demande : les acheteurs arrivent au hasard (processus de Poisson). Leur fréquence est estimée par le rythme de
 *    ventes hebdomadaire, mélange du rythme récent (60 %) et du rythme long terme (40 %).
 *  - Prix : part des acheteurs prêts à payer la mise, interpolée dans la fourchette observée [bas, haut] des ventes
 *    (courbe de demande linéaire). Sans fourchette : rapport mise / prix moyen.
 *  - Crédibilité : peu de ventes = estimation incertaine → multipliée par n / (n + 2) (lissage bayésien).
 *  - Score = 100 × (1 − e^(−acheteurs attendus par semaine / 2)) : 1 acheteur/sem. ≈ 39, 2 ≈ 63, 5 ≈ 92.
 * @returns { score, buyers, accept } ou null sans données de ventes.
 */
export function saleScore(p, bid) {
  if (!p || p.avg == null || !(p.count > 0 || p.total > 0)) return null;
  const recentWeekly = p.period === "semaine" ? p.count : (p.count || 0) / 4.35;
  const longWeekly = p.total && p.spanWeeks ? p.total / p.spanWeeks : recentWeekly;
  const weekly = 0.6 * recentWeekly + 0.4 * longWeekly;
  const b = bid == null ? p.avg : bid;
  let accept;
  if (p.min != null && p.max != null && p.max > p.min) accept = (p.max - b) / (p.max - p.min);
  // Pas de fourchette (souvent une seule vente : bas = haut = moyenne) : courbe de demande en S autour du prix moyen,
  // 50 % des acheteurs au prix moyen, la demande chute vite au-dessus (élasticité 3).
  else accept = 1 / (1 + (b / p.avg) ** 3);
  accept = Math.min(1, Math.max(0.02, accept));
  const n = p.total || p.count || 0;
  const credibility = n / (n + 2);
  const buyers = weekly * accept * credibility;
  const prob = 1 - Math.exp(-buyers / 2);   // valeur exacte (le score affiché est arrondi)
  return { score: Math.round(100 * prob), prob, buyers: Math.round(buyers * 100) / 100, accept: Math.round(accept * 100) };
}

/**
 * Mise de départ selon le mode choisi (entier, minimum 1 W) : « percent » (% du prix moyen), « fixed » (montant).
 * 0.58.0 : le mode « advised » (mise conseillée) est retiré (décision du 20/12) ; un réglage resté sur « advised »
 * vaut 100 % du prix moyen (migration de l'utilisateur).
 */
export function startingBid(avg, settings, _p = null) {
  if (settings.sellMode === "fixed") return Math.max(1, Math.round(Number(settings.sellFixed) || 1));
  if (avg == null) return null; // pas de prix moyen : impossible de calculer un pourcentage
  if (settings.sellMode === "advised") return Math.max(1, Math.round(avg));
  return Math.max(1, Math.round((avg * (Number(settings.sellPercent) || 100)) / 100));
}

/**
 * Plan de mise en vente : contrôle de sécurité final (favoris, étiquettes exclues, prix),
 * puis limite des enchères actives. Renvoie { now:[…], later:[…], refused:[{row, reason}] }.
 */
export function planSales(rows, settings, activeAuctions, maxAuctions = MAX_ACTIVE_AUCTIONS, auctions = null) {
  const excluded = new Set((settings.excludedTags || []).map((t) => t.toLowerCase()));
  const duration = DURATIONS.includes(Number(settings.sellDuration)) ? Number(settings.sellDuration) : 60;
  const ok = [];
  const refused = [];
  for (const row of rows) {
    if (row.starred) { refused.push({ row, reason: "favori" }); continue; }
    if (isLPlus(row)) { refused.push({ row, reason: "L+ : vente à prix fixe seulement (bouton « Prix fixe »)" }); continue; }
    if (row.stale) { refused.push({ row, reason: "à recharger (un exemplaire vient d'être défaussé ou vendu)" }); continue; }
    const on = auctionForRow(row, auctions);
    if (on && on.exact) { refused.push({ row, reason: "déjà en vente" }); continue; }
    const bad = row.tags.find((t) => excluded.has(t.toLowerCase()));
    if (bad) { refused.push({ row, reason: `étiquette exclue « ${bad} »` }); continue; }
    const bid = startingBid(row.avg, settings, row.price);
    if (bid == null) { refused.push({ row, reason: "pas de prix moyen connu" }); continue; }
    ok.push({ row, body: { card_id: row.id, base_amount: bid, duration_minutes: duration } });
  }
  const free = Math.max(0, (Number(maxAuctions) || MAX_ACTIVE_AUCTIONS) - (Number(activeAuctions) || 0));
  return { now: ok.slice(0, free), later: ok.slice(free), refused };
}

/**
 * Compte les enchères actives. Formats réels (30/11/2026) :
 *  - GET /api/marketplace/mine → {sellingCount, maxConcurrentAuctions}
 *  - GET /api/marketplace?…&mine=1 → {selling:[enchères], maxConcurrentAuctions, …}
 * Autres formats (liste) acceptés par tolérance.
 */
export function countActiveAuctions(json) {
  if (json && typeof json.sellingCount === "number") return json.sellingCount;
  const list = Array.isArray(json) ? json
    : json && (json.selling || json.auctions || json.items || Object.values(json).find(Array.isArray));
  if (!Array.isArray(list)) return 0;
  return list.filter((a) => !a.status || a.status === "active").length;
}

/**
 * Mes enchères en cours à partir de GET /api/marketplace?page=1&limit=1&sort=recent&mine=1.
 * Dans `selling`, card_id est l'identifiant GÉNÉRIQUE de la carte (l'exemplaire quitte la collection).
 * salesLog (mises en vente faites par l'extension) permet de retrouver l'exemplaire via auction_id.
 */
export function parseMyAuctions(json, salesLog = [], now = Date.now()) {
  const byAuction = new Map(salesLog.filter((x) => x.ok && x.auctionId).map((x) => [x.auctionId, x]));
  const items = ((json && json.selling) || [])
    .filter((a) => !a.status || a.status === "active")
    .map((a) => {
      const c = a.card || {};
      const mine = byAuction.get(a.id);
      return {
        auctionId: a.id,
        cardId: c.id || a.card_id,
        userCardId: mine ? mine.card_id : null,
        title: c.wikipedia_title || (mine && mine.title) || "",
        rarity: a.snapshot_rarity || c.rarity || "?",
        base: a.listing_base_amount ?? a.base_amount ?? null,
        currentBid: a.current_bid ?? null,
        endAt: a.end_at || null,
        ended: a.end_at ? Date.parse(a.end_at) <= now : false,
      };
    });
  const max = Number(json && json.maxConcurrentAuctions) || MAX_ACTIVE_AUCTIONS;
  // Ventes terminées (constaté le 30/11 : réglées ~3 s après la fin ; settled_sold → la carte quitte la collection
  // et le prix est versé ; settled_unsold → la carte est rendue ; cancelled → annulée par moi).
  const finished = ((json && json.history) || []).map((a) => ({
    auctionId: a.id, title: (a.card && a.card.wikipedia_title) || "",
    cardId: (a.card && a.card.id) || a.card_id || null,
    userCardId: byAuction.get(a.id) ? byAuction.get(a.id).card_id : null, rarity: a.snapshot_rarity || (a.card && a.card.rarity) || "?",
    status: a.status, finalPrice: a.final_price ?? null, base: a.listing_base_amount ?? a.base_amount ?? null,
    endedAt: a.settled_at || a.end_at || null,
  })).sort((x, y) => String(y.endedAt).localeCompare(String(x.endedAt)));
  // Enchères GAGNÉES (champ « won » de la même réponse, constaté le 05/12) : mises à la main et enchères auto.
  const won = ((json && json.won) || []).filter((a) => a.status === "settled_sold").map((a) => ({
    auctionId: a.id, cardId: (a.card && a.card.id) || a.card_id || null, title: (a.card && a.card.wikipedia_title) || "",
    rarity: a.snapshot_rarity || (a.card && a.card.rarity) || "?", price: a.final_price ?? null,
    settledAt: a.settled_at || a.end_at || null, owned: a.owned !== false,
  }));
  return { count: items.length, max, items, finished, won, at: now };
}

/**
 * Exemplaire reçu par une enchère gagnée, parmi les entrées de collection relues (collectionRecord) : même carte,
 * même rareté, obtenu au moment du règlement (constaté le 05/12 : obtained_at = settled_at à la milliseconde).
 * Repli : la carte est regroupée (count > 1) sous un autre exemplaire → cet exemplaire (fallback: true).
 */
export function pickWonCopy(records, won, windowMs = 2 * 60000) {
  const same = (records || []).filter((c) => c.cardId === won.cardId && c.rarity === won.rarity);
  const t = Date.parse(won.settledAt || "");
  const near = same.filter((c) => c.obtainedAt && Number.isFinite(t) && Math.abs(Date.parse(c.obtainedAt) - t) <= windowMs)
    .sort((a, b) => Math.abs(Date.parse(a.obtainedAt) - t) - Math.abs(Date.parse(b.obtainedAt) - t));
  if (near.length) return { copy: near[0], fallback: false };
  const grouped = same.find((c) => (c.count || 1) > 1);
  return grouped ? { copy: grouped, fallback: true } : null;
}

/**
 * Retire de la collection les exemplaires vendus APRÈS son chargement (enchères « settled_sold »).
 * Exemplaire exact si connu (mise en vente par l'extension), sinon même carte et même rareté.
 * @returns { items, removed:[titres], applied:[auctionIds] }
 */
export function removeSold(items, finished, loadedAt, alreadyApplied = []) {
  const done = new Set(alreadyApplied);
  // 0.79.0 : copie du tableau seulement (les entrées touchées sont remplacées, jamais modifiées sur place) :
  // les entrées inchangées gardent leur objet, l'écriture de la collection les reconnaît sans les comparer en texte.
  const out = items.slice();
  const removed = [];
  const applied = [];
  for (const f of finished || []) {
    if (f.status !== "settled_sold" || done.has(f.auctionId)) continue;
    if (!f.endedAt || !(Date.parse(f.endedAt) > (loadedAt || 0))) continue; // déjà pris en compte au chargement
    let i = f.userCardId ? out.findIndex((c) => c && c.id === f.userCardId) : -1;
    if (i < 0) i = out.findIndex((c) => c && c.cardId === f.cardId && c.rarity === f.rarity);
    applied.push(f.auctionId);
    if (i < 0) continue;
    removed.push(out[i].title);
    if (out[i].count > 1) out[i] = { ...out[i], count: out[i].count - 1, stale: true }; // identifiant à recharger
    else out[i] = null;
  }
  return { items: out.filter(Boolean), removed, applied };
}

/** Enchère en cours pour une ligne de collection : exemplaire exact, sinon même carte et même rareté. */
export function auctionForRow(row, auctions) {
  const items = (auctions && auctions.items) || [];
  const exact = items.find((a) => a.userCardId && a.userCardId === row.id);
  if (exact) return { auction: exact, exact: true };
  const same = items.find((a) => !a.userCardId && a.cardId === row.cardId && a.rarity === row.rarity);
  return same ? { auction: same, exact: false } : null;
}

/**
 * Garde-fous des Légendaires (0.75.0, demande du 22/12) : une L ou une L+ n'est JAMAIS défaussée (extension ou hub), même
 * cochée ; une L+ (L brillante, is_shiny) n'est JAMAIS mise en vente automatiquement (vente en boucle), même sans
 * étiquette : seulement à la main, à prix fixe (fixedSale*).
 */
export const neverDiscard = (c) => !!c && (c.rarity === "L" || c.rarity === "L+");
export const isLPlus = (c) => !!c && ((c.rarity === "L" && !!(c.shiny ?? c.is_shiny)) || c.rarity === "L+");

/**
 * Vente à prix fixe d'une L+ (0.75.0) : même mise et même durée à chaque remise en vente. tours = remises en vente
 * permises après la 1re mise en vente (0 = aucune) ; loop = sans limite (tours null). Renvoie {price, duration, tours}
 * ou {error}.
 */
export const FIXED_SALE_MAX_TOURS = 100;
export const FIXED_SALE_MAX_PRICE = 10000000;
export function fixedSaleParams(m = {}) {
  const price = Math.round(Number(m.price));
  const duration = Number(m.duration);
  const loop = m.loop === true || m.tours === null;
  const tours = loop ? null : Math.round(Number(m.tours));
  if (!(price >= 1 && price <= FIXED_SALE_MAX_PRICE)) return { error: "prix invalide" };
  if (!DURATIONS.includes(duration)) return { error: "durée invalide" };
  if (!loop && !(tours >= 0 && tours <= FIXED_SALE_MAX_TOURS)) return { error: `nombre de remises en vente invalide (0 à ${FIXED_SALE_MAX_TOURS})` };
  return { price, duration, tours };
}
/** Fin d'une enchère à prix fixe : état suivant (sold | stopped | ended | waiting) et raison. round = mises en vente faites. */
export function fixedSaleAfter(e, f) {
  if (f.status === "settled_sold") return { state: "sold", why: `vendue ${f.finalPrice ?? e.price} W` };
  if (f.status === "cancelled") return { state: "stopped", why: "vente annulée sur le site" };
  const relists = Math.max(0, (e.round || 1) - 1);
  if (e.tours != null && relists >= e.tours) return { state: "ended", why: e.tours ? `invendue après ${e.tours} remise(s) en vente` : "invendue (sans remise en vente)" };
  return { state: "waiting", why: "invendue : remise en vente au même prix" };
}
/** Libellé court de l'avancement (tableau de bord, hub) : « tour 2/4 » ou « tour 3, en boucle ». */
export function fixedSaleRound(e) {
  const n = Math.max(1, e.round || 1);
  return e.tours == null ? `tour ${n}, en boucle` : `tour ${n}/${e.tours + 1}`;
}

/**
 * Plan de défausse : mêmes garde-fous que la vente, plus les cartes en vente.
 * Le site défausse UN exemplaire par identifiant (POST /api/user-cards/bulk-discard {card_ids:[id d'exemplaire]}) :
 * une entrée de collection regroupe ses copies sous un seul id, donc 1 exemplaire par carte et par passage.
 * @param {Object} f { rarities:[], excludedTags:[], keep, duplicatesOnly, max, auctions }
 */
export function planDiscard(collection, f = {}) {
  const rar = new Set(f.rarities || []);
  const excluded = new Set((f.excludedTags || []).map((t) => t.toLowerCase()));
  const keep = Math.max(0, Number(f.keep ?? 1));
  const maxValue = Number(f.maxValue) || 0;
  const out = [];
  for (const c of collection) {
    if (!rar.has(c.rarity)) continue;
    if (neverDiscard(c)) continue;                 // 0.75.0 : L et L+ jamais défaussées, même cochées
    if (c.starred) continue;                       // favoris : jamais défaussés (le site les protège aussi)
    if (c.stale) continue;                         // exemplaire déjà défaussé/vendu : identifiant à recharger
    if (f.untaggedOnly && c.tags.length) continue;
    if (c.tags.some((t) => excluded.has(t.toLowerCase()))) continue;
    // Valeur maximale (demande du 01/12) : seulement les cartes dont le prix moyen connu est < maxValue.
    // Prix non chargé (« nc ») : toujours écartée (prudence). Aucune vente (« - ») : écartée sauf includeNoSale.
    if (maxValue > 0) {
      const p = (f.prices || {})[priceKey(c.cardId, c.rarity)];
      if (!p) continue;
      if (p.avg == null ? !f.includeNoSale : !(p.avg < maxValue)) continue;
    }
    const on = auctionForRow(c, f.auctions);
    if (on && on.exact) continue;
    const n = f.duplicatesOnly ? c.count - keep : c.count;
    if (n <= 0) continue;
    out.push({ ...c, discard: n, wanted: n, keep: f.duplicatesOnly ? keep : 0 });
  }
  const max = Number(f.max) || 0;
  return max > 0 ? out.slice(0, max) : out;
}

/** Découpe une liste en lots (bulk-discard : 50 identifiants au plus par requête). */
export function chunks(list, size = 50) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * Étiquettes douteuses : le site renvoie parfois une page de collection périmée (constaté le 30/11/2026 :
 * 1 réponse sur 4 sans aucune étiquette pendant quelques minutes après une modification).
 * Renvoie true si la page reçue a perdu toutes les étiquettes que le chargement précédent connaissait
 * pour ces mêmes exemplaires.
 */
export function pageLostTags(newItems, previousById) {
  if (!previousById) return false;
  let before = 0, after = 0;
  for (const it of newItems) {
    const prev = previousById.get(it.id);
    if (prev && prev.tags && prev.tags.length) before += 1;
    if (it.tags && it.tags.length) after += 1;
  }
  return before > 0 && after === 0;
}

/** Résumé par rareté d'une liste de tirages : [{ r, n, pct }] pour les raretés présentes (ordre L → C). */
export function rarityBreakdown(pulls) {
  const total = pulls.length;
  const n = Object.fromEntries(RARITIES.map((r) => [r, 0]));
  for (const p of pulls) if (p.rarity in n) n[p.rarity] += 1;
  return RARITIES.filter((r) => n[r]).map((r) => ({ r, n: n[r], pct: total ? Math.round((n[r] * 10000) / total) / 100 : 0 }));
}

/**
 * Ajoute à la collection locale les cartes d'un paquet (sans recharger le site) : même carte et même rareté déjà
 * possédées → +1 exemplaire (l'identifiant du groupe est conservé) ; sinon nouvelle entrée (id = user_card_id).
 */
export function addPackToCollection(items, cards, now = new Date().toISOString()) {
  const out = items.slice();
  // 0.77.0 (revue 23/12, R13) : une carte brillante (L+) ne rejoint jamais l'entrée NON brillante de la même carte (ni
  // l'inverse) : le site les tient sur des lignes distinctes (is_shiny par exemplaire). Avant, une L+ tirée alors que la L
  // était déjà possédée devenait « un 2e exemplaire de la L » : isLPlus() ne la voyait plus (vente en boucle possible).
  const index = new Map(out.map((c, i) => [`${c.cardId}|${c.rarity}|${!!c.shiny}`, i]));
  for (const c of cards || []) {
    if (!c || !c.user_card_id) continue;
    const k = `${c.id}|${c.rarity}|${!!c.is_shiny}`;
    if (index.has(k)) { const i = index.get(k); out[i] = { ...out[i], count: (out[i].count || 1) + 1 }; continue; }
    index.set(k, out.length);
    out.push({ id: c.user_card_id, cardId: c.id, title: c.wikipedia_title || "", rarity: c.rarity || "?", image: c.image_url || null,
      url: c.wikipedia_url || null, category: c.category || "", count: 1, starred: false, shiny: !!c.is_shiny, tags: [], obtainedAt: now, local: true });
  }
  return out;
}

/** Statistiques cumulées des tirages (tenues à jour à chaque paquet, sans relire tout l'historique). */
export function addToPullAgg(agg, recs) {
  const a = { total: { ...((agg && agg.total) || {}) }, byDay: { ...((agg && agg.byDay) || {}) }, count: (agg && agg.count) || 0 };
  for (const r of recs) {
    a.total[r.rarity] = (a.total[r.rarity] || 0) + 1;
    const d = localDay(r.at);
    a.byDay[d] = { ...(a.byDay[d] || {}) };
    a.byDay[d][r.rarity] = (a.byDay[d][r.rarity] || 0) + 1;
    a.count += 1;
  }
  return a;
}

/** Répartition par rareté à partir d'un objet { rareté: nombre }. */
export function breakdownFromCounts(counts) {
  const total = Object.values(counts || {}).reduce((s, n) => s + n, 0);
  return RARITIES.filter((r) => counts && counts[r]).map((r) => ({ r, n: counts[r], pct: total ? Math.round((counts[r] * 10000) / total) / 100 : 0 }));
}

/**
 * Rentabilité : valeur estimée de la collection (prix moyen × exemplaires), W encaissés par les ventes,
 * valeur moyenne d'un paquet (5 cartes) d'après les prix connus des cartes tirées.
 */
export function profitability(collection, prices, soldLog, pulls) {
  let value = 0, priced = 0;
  for (const c of collection) { const p = prices[priceKey(c.cardId, c.rarity)]; if (p && p.avg != null) { value += p.avg * c.count; priced += c.count; } }
  const sales = (soldLog || []).reduce((s, x) => s + (Number(x.price) || 0), 0);
  let pv = 0, pn = 0;
  for (const x of pulls || []) { const p = prices[priceKey(x.cardId, x.rarity)]; if (p && p.avg != null) { pv += p.avg; pn += 1; } }
  return { value: Math.round(value), priced, cards: collection.reduce((s, c) => s + c.count, 0), sales, salesCount: (soldLog || []).length,
           packValue: pn ? Math.round((pv / pn) * 5 * 10) / 10 : null, packSample: pn };
}

/**
 * Cartes de la liste de souhaits mises en vente, à partir des notifications du site (type marketplace_wishlist_listed)
 * et des détails d'enchères connus. Renvoie les enchères encore actives, triées par fin la plus proche.
 */
export function wishlistOnSale(notifications, details, now = Date.now()) {
  const out = [];
  const seen = new Set();
  for (const n of notifications || []) {
    if (!n || n.type !== "marketplace_wishlist_listed" || !n.data || !n.data.auction_id || seen.has(n.data.auction_id)) continue;
    seen.add(n.data.auction_id);
    const d = (details || {})[n.data.auction_id];
    if (d && (d.status !== "active" || Date.parse(d.endAt) <= now)) continue;
    out.push({ auctionId: n.data.auction_id, cardId: n.data.card_id || (d && d.cardId) || null, title: n.data.card_title || (d && d.title) || "",
      rarity: d ? d.rarity : null, base: d ? d.base : null, currentBid: d ? d.currentBid : null, endAt: d ? d.endAt : null, listedAt: n.created_at || null, known: !!d });
  }
  return out.sort((a, b) => String(a.endAt || "9").localeCompare(String(b.endAt || "9")));
}

/** Instantané quotidien (courbe de valeur) : une entrée par jour local, la dernière valeur du jour l'emporte. */
export function addDailySnapshot(history, day, snap, keepDays = 365) {
  const h = { ...(history || {}), [day]: { ...((history || {})[day] || {}), ...snap } };
  const days = Object.keys(h).sort();
  for (const d of days.slice(0, Math.max(0, days.length - keepDays))) delete h[d];
  return h;
}

/** Jour local AAAA-MM-JJ (et non UTC) : cohérent avec « aujourd'hui » de la popup. */
export function localDay(at) {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? String(at).slice(0, 10)
    : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * W ajoutés par un donneur à un échange automatique (demande du 21/12) : valeur au hasard entre (solde − 1 000) et le
 * solde, par tranches de 100, 8 000 au plus ; si le solde dépasse 8 000 : au hasard de 7 000 à 8 000 par tranches de 100.
 */
export function tradeAmount(balance, rnd = Math.random()) {
  const b = Math.max(0, Math.floor(Number(balance) || 0));
  if (b > 8000) return 7000 + 100 * Math.min(10, Math.floor(rnd * 11));
  const lo = Math.max(0, b - 1000);
  return Math.min(8000, Math.floor((lo + rnd * (b - lo)) / 100) * 100);
}

/** Statistiques des tirages depuis l'agrégat par jour et rareté (0.55.0 : le détail n'est gardé que 48 h). */
export function pullStatsFromAgg(agg) {
  const byRarity = Object.fromEntries(RARITIES.map((r) => [r, Number(((agg && agg.total) || {})[r]) || 0]));
  const byDay = {};
  for (const [d, m] of Object.entries((agg && agg.byDay) || {})) byDay[d] = Object.values(m || {}).reduce((s, n) => s + (Number(n) || 0), 0);
  return { total: Object.values(byRarity).reduce((s, n) => s + n, 0), byRarity, byDay };
}

/**
 * Durées gardées dans l'extension (0.55.0 ; décisions de l'utilisateur du 20/12) : HubMasters garde
 * tout (mémoire longue) ; l'extension ne garde que le récent. Appliqué seulement quand le hub confirme avoir tout gardé.
 */
export const KEEP_DAYS = { log: 7, discardLog: 7, salesLog: 30, salesHistory: 30, soldLog: 30 };
export const KEEP_PULLS_HOURS = 48;   // limite de 120 paquets / 24 h glissantes : 48 h de détail suffisent
export const TRIM_FIELD = { log: "at", discardLog: "at", salesLog: "at", salesHistory: "endedAt", soldLog: "at" };
/** Lignes d'un historique encore dans la durée gardée (une ligne sans date est gardée). */
export function keepRecent(list, field, cutoffMs) {
  return (Array.isArray(list) ? list : []).filter((x) => {
    const t = x && Date.parse(x[field]);
    return !Number.isFinite(t) || t >= cutoffMs;
  });
}

/** Statistiques de l'historique des tirages. */
export function pullStats(pulls) {
  const byRarity = Object.fromEntries(RARITIES.map((r) => [r, 0]));
  const byDay = {};
  for (const p of pulls) {
    if (p.rarity in byRarity) byRarity[p.rarity] += 1;
    const day = localDay(p.at);
    byDay[day] = (byDay[day] || 0) + 1;
  }
  return { total: pulls.length, byRarity, byDay };
}

function csvCell(v) {
  let s = v == null ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // neutralise les formules dans les tableurs
  return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(headers, rows) {
  return "﻿" + [headers, ...rows].map((r) => r.map(csvCell).join(";")).join("\r\n");
}

// ----------------------------------------------------------------------------- enchères automatiques (demande du 01/12)
// Règles du site constatées le 01/12/2026 (page d'une enchère et son code) :
//   mise minimale = prix de départ s'il n'y a aucune mise, sinon max(ceil(1,1 × mise actuelle), mise actuelle + 1) ;
//   la mise est débitée tout de suite et remboursée si on est surenchéri ;
//   une mise dans les 10 dernières secondes prolonge la fin de 60 s.
export function minNextBid(a) {
  if (!a) return null;
  if (a.current_bid === null || a.current_bid === undefined) return Number(a.base_amount) || 1;
  const c = Number(a.current_bid);
  return Math.max(Math.ceil(1.1 * c), c + 1);
}

/**
 * Décision à un instant donné pour une enchère suivie.
 * @returns {{action:"ended", won:boolean, price:number|null} | {action:"own"} | {action:"lead"} | {action:"wait", inMs:number}
 *          | {action:"bid", amount:number} | {action:"over-max", needed:number}}
 */
export function snipeDecision(a, myId, max, leadMs, now = Date.now()) {
  const end = new Date(a.end_at).getTime();
  // Horloge du site estimée à la seconde près : « terminée » seulement si le site le dit, ou 2 s après l'heure de fin
  // (revue tierce du 13/12 : une surenchère dans cette fraction de seconde prolonge l'enchère de 60 s).
  if (a.status !== "active" || end <= now - 2000) {
    const winner = a.winner_id || a.current_bidder_id || null;
    return { action: "ended", won: !!myId && winner === myId, price: a.final_price ?? a.current_bid ?? null };
  }
  if (myId && a.seller_id === myId) return { action: "own" };
  if (myId && a.current_bidder_id === myId) return { action: "lead" };
  if (end - now > leadMs) return { action: "wait", inMs: end - now - leadMs };
  const need = minNextBid(a);
  if (need > max) return { action: "over-max", needed: need };
  return { action: "bid", amount: need };
}

/** Mode « en boucle » : prochaine enchère de la MÊME carte (même carte et même rareté), mise minimale ≤ max, fin la plus proche. */
export function pickNextAuction(list, snipe, myId, now = Date.now()) {
  const tried = new Set(snipe.tried || []);
  return (list || [])
    .filter((a) => a && a.status === "active" && a.card_id === snipe.cardId && (a.snapshot_rarity || (a.card && a.card.rarity)) === snipe.rarity)
    .filter((a) => !tried.has(a.id) && (!myId || a.seller_id !== myId) && new Date(a.end_at).getTime() > now + 15000)
    .filter((a) => minNextBid(a) <= snipe.max)
    .sort((x, y) => new Date(x.end_at) - new Date(y.end_at))[0] || null;
}

// ----------------------------------------------------------------------------- enchères auto : max en %, budget (01/12)
/** Max effectif : en W, ou en % du prix moyen (null si le prix moyen est inconnu ou nul), plafonné à maxCap W s'il est fixé. */
export function snipeMax(sn, priceEntry) {
  if (!sn || !sn.maxPct) return sn ? sn.max : null;
  const avg = priceEntry && priceEntry.avg;
  if (!(avg > 0)) return null;
  const pct = Math.max(1, Math.floor((avg * sn.maxPct) / 100));
  return sn.maxCap > 0 ? Math.min(pct, Math.floor(sn.maxCap)) : pct;
}
/**
 * Limites de l'enchère auto « liste de souhaits » (réglages) : % du prix moyen (0 = sans limite en %) et max en W
 * (0 = sans plafond). Les deux à 0 → null : aucune enchère (jamais de mise sans aucune limite).
 */
export function wishSnipeLimits(st) {
  const num = (v, d) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n >= 0 ? n : d; };
  const pct = Math.min(1000, num(st && st.wishSnipePct, 80));
  const cap = num(st && st.wishSnipeMaxW, 0);
  if (pct > 0) return { maxPct: pct, maxCap: cap > 0 ? cap : 0, max: 0 };
  if (cap > 0) return { maxPct: null, maxCap: 0, max: cap };   // max fixe en W : pas besoin du prix moyen
  return null;
}
/** Jour local AAAA-MM-JJ (budget quotidien). */
export function dayKey(t = Date.now()) {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
/**
 * Budget des enchères auto : W engagés aujourd'hui = enchères gagnées aujourd'hui (spendLog) + dernières mises du jour
 * des AUTRES enchères auto dont l'issue n'est pas encore connue (lastBid sans « settled »), QUEL QUE SOIT leur état
 * (annulée, remplacée ou en erreur après une mise : la mise reste sur le site et peut gagner). Une mise surenchérie
 * reste comptée jusqu'à la fin de son enchère (prudent). La nouvelle mise passe si le total reste ≤ budget.
 */
export function budgetAllows(budget, spendLog, snipes, sid, amount, now = Date.now()) {
  if (!(budget > 0)) return { ok: true, committed: 0 };
  const today = dayKey(now);
  const spent = (spendLog || []).filter((x) => dayKey(Date.parse(x.at)) === today).reduce((s, x) => s + (Number(x.amount) || 0), 0);
  const pending = (snipes || []).filter((x) => x.id !== sid && x.lastBid && !x.lastBid.settled && dayKey(Date.parse(x.lastBid.at)) === today)
    .reduce((s, x) => s + (Number(x.lastBid.amount) || 0), 0);
  const committed = spent + pending;
  return { ok: committed + amount <= budget, committed };
}

// ----------------------------------------------------------------------------- progression de la collection (01/12)
/**
 * Par rareté et par étiquette : cartes distinctes, exemplaires, cartes chiffrées, valeur estimée (prix moyen × exemplaires).
 * Liste de souhaits (si fournie : [{cardId, title, rarity}]) : possédées / manquantes, avec le prix moyen connu.
 */
export function collectionProgress(items, prices, wishlist) {
  const blank = () => ({ distinct: 0, copies: 0, priced: 0, value: 0 });
  const byRarity = {}, byTag = {};
  const owned = new Set();
  for (const c of items || []) {
    owned.add(priceKey(c.cardId, c.rarity));
    const p = (prices || {})[priceKey(c.cardId, c.rarity)];
    const groups = [byRarity[c.rarity] || (byRarity[c.rarity] = blank())];
    for (const t of c.tags && c.tags.length ? c.tags : ["(sans étiquette)"]) groups.push(byTag[t] || (byTag[t] = blank()));
    for (const g of groups) {
      g.distinct += 1; g.copies += c.count || 1;
      if (p) { g.priced += 1; g.value += (p.avg || 0) * (c.count || 1); }
    }
  }
  let wish = null;
  if (Array.isArray(wishlist)) {
    const missing = wishlist.filter((w) => !owned.has(priceKey(w.cardId, w.rarity)))
      .map((w) => ({ ...w, price: (prices || {})[priceKey(w.cardId, w.rarity)] || null }));
    wish = { total: wishlist.length, owned: wishlist.length - missing.length, missing };
  }
  return { byRarity, byTag, wish };
}

// ----------------------------------------------------------------------------- limite quotidienne des paquets (01/12)
// Site : 120 paquets ouverts au plus par 24 h ; recharge 1 paquet / 10 min (144 / 24 h), réserve de 10 au plus.
export const PACKS_DAILY_LIMIT = 120;
/**
 * Ouverture marquée « en cours » mais abandonnée (04/12) : à libérer si elle n'appartient pas au service worker actuel
 * (service worker redémarré, ex. extension rechargée) et date de plus de staleMs (1 min), ou dans tous les cas au-delà de maxMs.
 */
export function runIsStale(running, activeHere, now, staleMs = 60000, maxMs = 15 * 60000) {
  if (!running) return false;
  const age = now - running;
  return age > maxMs || (!activeHere && age > staleMs);
}

export const PACKS_DAILY_SAFE = 119;           // garde-fou : jamais plus de 119 sur 24 h glissantes
/**
 * Pause de nuit (remplace « éteindre Chrome la nuit ») : objectif T ∈ [115, 119] tiré au hasard. Paquets ouverts
 * par 24 h ≈ 144 − (D − 100) / 10 (la réserve vidée juste avant la pause se remplit en 100 min, la recharge est
 * ensuite perdue) → D = 1440 − 10 T + 100 minutes (350 à 390 min). Début au hasard entre 23 h 00 et 01 h 30 (heure locale).
 * @returns {{start:number, end:number, target:number}} (ms)
 */
export function planNightPause(now = Date.now(), rng = Math.random) {
  const target = 115 + Math.floor(rng() * 5);
  const minutes = 1440 - 10 * target + 100;
  const d = new Date(now);
  d.setHours(23, 0, 0, 0);
  let start = d.getTime() + Math.floor(rng() * 151) * 60000;
  if (start + minutes * 60000 <= now) start += 86400000;            // la pause de cette nuit est déjà passée : la suivante
  return { start, end: start + minutes * 60000, target };
}
/**
 * Paquets ouverts dans la fenêtre de 24 h du SITE. Constaté le 01/12 : le refus « limite quotidienne » donne
 * retry_after = fin de la fenêtre (fenêtre FIXE de 24 h, pas glissante : 127 paquets acceptés sur 24 h glissantes).
 * resetAt connu (dernier retry_after) : la fenêtre en cours commence à resetAt (puis à la 1re ouverture qui suit chaque
 * fin de fenêtre) ; inconnu : pas de comptage (seul le refus du site fait foi).
 * @returns {{count:number, start:number|null, end:number|null, times:number[]}}
 */
export function packsInWindow(pullTimes, now = Date.now(), resetAt = null) {
  const all = [...new Set((pullTimes || []).map((t) => Date.parse(t)).filter((x) => !Number.isNaN(x) && x <= now))].sort((a, b) => a - b);
  if (!resetAt) return { count: 0, start: null, end: null, times: [] };
  let start = resetAt;
  while (start + 86400000 <= now) {                               // fenêtres suivantes : commencent à la 1re ouverture après la fin
    const next = all.find((t) => t >= start + 86400000);
    if (next == null || next > now) return { count: 0, start: null, end: null, times: [] };
    start = next;
  }
  const times = all.filter((t) => t >= start && t <= now);
  return { count: times.length, start, end: start + 86400000, times };
}
/**
 * Prochaine ouverture compte tenu de la pause de nuit et du garde-fou 24 h.
 * @param {number} minutes délai prévu (ouverture « au bon moment » ou aléatoire)
 * @returns {{minutes:number, mode:string}} mode : "" | "night" (pendant la pause) | "prenight" (vider la réserve juste avant) | "limit"
 */
export function adjustForLimits(minutes, { now = Date.now(), plan = null, times = [], windowEnd = null, rng = Math.random } = {}) {
  let out = minutes, mode = "";
  if (plan) {
    const at = now + minutes * 60000;
    if (now >= plan.start - 10 * 60000 && now < plan.end) { out = (plan.end - now) / 60000 + 1 + rng() * 5; mode = "night"; }
    else if (at > plan.start - 10 * 60000 && at < plan.end) { out = Math.max(MIN_INTERVAL_MINUTES, (plan.start - now) / 60000 - 2 - rng() * 6); mode = "prenight"; }
  }
  // Garde-fou : 119 paquets déjà ouverts dans la fenêtre du site → attendre sa fin (windowEnd).
  if (times.length >= PACKS_DAILY_SAFE && windowEnd) {
    const until = windowEnd + 120000;
    const m = (until - now) / 60000;
    if (m > out) { out = m; mode = "limit"; }
  }
  return { minutes: Math.max(1, Math.round(out)), mode };
}

// ----------------------------------------------------------------------------- limite du site sur les prix (essais du 01/12)
// Constaté : /api/marketplace/cards/{id}/price-history → 403 {code:"automation_limit"} à la 31e requête d'une minute
// (30 en 6,6 s comme en 21 s), débloqué ~60 s après la 1re requête de la série. On s'impose 25 par minute glissante.
export const PRICE_RATE_LIMIT = 25;
export const PRICE_RATE_WINDOW_MS = 60000;
/** Attente (ms) avant la prochaine requête de prix, d'après les horodatages des précédentes (fenêtre glissante). */
export function rateWait(times, now = Date.now(), limit = PRICE_RATE_LIMIT, windowMs = PRICE_RATE_WINDOW_MS) {
  const recent = (times || []).filter((t) => now - t < windowMs).sort((a, b) => a - b);
  if (recent.length < limit) return 0;
  return recent[recent.length - limit] + windowMs - now + 250;
}

// ----------------------------------------------------------------------------- compteur unique par compte (0.51.0)
// Refonte (20/12) : la limite du site est PAR COMPTE (~30–37 requêtes / min, test du 20/12). TOUTES les requêtes
// du compte au site passent par ce compteur (prix, collection, ventes, défausse, contacts, alertes, enchères, souhaits…).
export const SITE_RATE_LIMIT = 25;        // plafond du compte, toutes requêtes confondues (fenêtre glissante d'1 min)
export const SITE_RESERVE = 5;            // part gardée pour l'usage courant (alertes, ventes, enchères, paquets)
export const SITE_RESERVE_WATCHER = 10;   // compte qui surveille le marché ou a une enchère auto proche : réserve plus grande
/**
 * Attente (ms) avant une requête au site. prio « low » (lectures de fond et tâches lourdes) : au plus limit − reserve par
 * minute, espacées d'au moins 60 s / (limit − reserve) (pas de rafale) ; « high » (alertes, actions) : au plus limit ;
 * « critical » (mise d'une enchère auto) : jamais retardée, seulement comptée.
 */
export function siteWait(times, now = Date.now(), { prio = "low", limit = SITE_RATE_LIMIT, reserve = SITE_RESERVE, windowMs = PRICE_RATE_WINDOW_MS } = {}) {
  if (prio === "critical") return 0;
  const cap = prio === "high" ? limit : Math.max(1, limit - reserve);
  let w = rateWait(times, now, cap, windowMs);
  if (prio === "low") {
    const recent = (times || []).filter((t) => now - t < windowMs && t <= now);
    if (recent.length) w = Math.max(w, Math.max(...recent) + Math.floor(windowMs / cap) - now);
  }
  return Math.max(0, w);
}

// ----------------------------------------------------------------------------- vente auto en boucle (demande du 01/12)
/**
 * Cartes à mettre en vente pour remplir `slots` places : cartes SANS étiquette, non favorites, pas déjà en vente, au prix
 * moyen connu (> 0), de la plus chère à la moins chère. Mise : 1re fois startPct % du prix moyen ; carte revenue invendue
 * (chaîne connue) : dernière mise − stepPct % (0 = mise fixe), jamais sous le palier floorPct % du prix moyen (au moins 1 W) ;
 * carte déjà vendue à ce prix (autre exemplaire) : même mise.
 * @returns [{ row, base, avg, round }]
 */
export const SELL_LOOP_UNSOLD_TOURS = 5;          // « Non vendu » après 5 tours sans acheteur (ou un tour au palier mini)
export const SELL_LOOP_UNSOLD_TAG = "Non vendu";
/** Étiquette « Non vendu » à poser ? (enchère de la boucle revenue invendue) — demande du 01/12. */
export const SELL_LOOP_FLOOR_TOURS = 1;           // … ou après 1 tour invendu au palier mini (réglables ; 0 = jamais)
/**
 * 0.44.0 (analyse des ventes du 19/12) : abandon plus tôt selon la rareté. Au-delà de ces tours, une place rapporte moins
 * qu'une nouvelle carte (C/PC : 6–10 W/h dès le 2e tour ; UR/L encore rentables jusqu'au 5e).
 */
export const SELL_LOOP_TOURS_BY_RARITY = { C: 2, PC: 2, R: 3, SR: 3, UR: 5, L: 5 };
/** ch : entrée de chaîne APRÈS l'invendu (n = tours, floorN = tours invendus au palier) ; loop : toursByRarity (0.44.0) ou unsoldTours, floorTours. */
export function sellLoopUnsold(ch, loop = {}, rarity = null) {
  if (!ch) return null;
  const byR = loop.toursByRarity && rarity ? loop.toursByRarity[rarity] : undefined;
  const nMax = byR ?? loop.unsoldTours ?? SELL_LOOP_UNSOLD_TOURS, fMax = loop.floorTours ?? SELL_LOOP_FLOOR_TOURS;
  if (fMax > 0 && ch.atFloor && (ch.floorN || 0) >= fMax) return `${ch.floorN} tour(s) invendu(s) au palier mini`;
  if (nMax > 0 && (ch.n ?? 1) >= nMax) return `${ch.n ?? 1} tours sans acheteur`;
  return null;
}
export const SELL_LOOP_GRACE_MS = 2 * 60000;    // carte tirée depuis moins de 2 min : jamais vendue (le temps de l'étiqueter)
export function sellLoopPlan(items, prices, onSale, loop, slots, chain = {}, now = Date.now()) {
  // 0.64.0 (demande du 21/12) : cartes « suspectes » pour le hub (non vendues 5 fois) : plus remises en vente.
  const unsellable = loop.unsellable instanceof Set ? loop.unsellable : new Set(loop.unsellable || []);
  if (!(slots > 0)) return [];
  const out = [];
  const fresh = (c) => c.local && c.obtainedAt && now - Date.parse(c.obtainedAt) < SELL_LOOP_GRACE_MS;
  // Prix peu fiable (moins de minSales ventes connues) : référence prudente = min(prix moyen, mult × prix typique de la
  // rareté), prix typique = médiane des prix moyens des cartes de même rareté ayant assez de ventes (demande du 02/12).
  const minSales = loop.minSales ?? 3, mult = loop.prudentMult ?? 2;
  const typical = {};
  if (minSales > 0) {
    const by = {};
    for (const c of items || []) { const p = (prices || {})[priceKey(c.cardId, c.rarity)]; if (p && p.avg > 0 && (p.total || 0) >= minSales) (by[c.rarity] = by[c.rarity] || []).push(p.avg); }
    for (const [r, arr] of Object.entries(by)) { arr.sort((a, b) => a - b); typical[r] = arr.length % 2 ? arr[(arr.length - 1) / 2] : (arr[arr.length / 2 - 1] + arr[arr.length / 2]) / 2; }
  }
  const refOf = (c, p) => {
    if (!(minSales > 0) || (p.total || 0) >= minSales || !typical[c.rarity]) return { ref: p.avg, prudent: false };
    const capped = Math.round(Math.min(p.avg, mult * typical[c.rarity]));
    return { ref: capped, prudent: capped < p.avg };
  };
  // 0.38.0 (demande du 18/12) : prix suspects (valeur gonflée, règle de HubMasters dans loop.suspect) jamais mis en
  // vente. 0.42.1 (analyse du 19/12) : places remplies par GAIN ESPÉRÉ décroissant = score vente / 100 × mise.
  // Le tri par score seul (0.38.0) choisissait surtout des cartes à moins de 50 W : 28 % vendues mais 9,7 W par
  // enchère, contre 20,1 W avant ; sur 15 000 enchères d'1 h, le gain espéré classe le mieux le gain réel.
  // 0.75.0 (demande du 22/12) : une L+ n'est jamais mise en vente par la boucle, même sans étiquette.
  const cands = (items || []).filter((c) => !(c.tags && c.tags.length) && !c.starred && !isLPlus(c) && !fresh(c) && !onSale.has(priceKey(c.cardId, c.rarity))
    && !unsellable.has(priceKey(c.cardId, c.rarity)))
    .map((c) => ({ c, p: (prices || {})[priceKey(c.cardId, c.rarity)] }))
    .filter((x) => x.p && x.p.avg > 0 && !isSuspect(x.p, x.c.rarity, loop.suspect))
    .map((x) => ({ ...x, ...refOf(x.c, x.p) }));
  for (const { c, p: p0, ref, prudent } of cands) {
    const p = { ...p0, avg: ref };
    const key = priceKey(c.cardId, c.rarity);
    const floor = Math.max(1, Math.ceil((p.avg * (Number(loop.floorPct) || 0)) / 100));
    const ch = chain[key];
    let base, round = 1;
    if (ch && ch.last) {
      round = (ch.n ?? 0) + 1;   // n = 0 après une vente : on repart du 1er tour
      // 0.46.0 : sans baisse (stepPct 0), une invendue repart à la mise de départ (prix moyen actuel), pas à son
      // ancienne mise déjà baissée ; après une vente : même mise.
      base = ch.sold ? ch.last : !(Number(loop.stepPct) > 0) ? Math.round((p.avg * (Number(loop.startPct) || 100)) / 100)
        : Math.min(ch.last - 1, Math.floor(ch.last * (1 - Number(loop.stepPct) / 100)));
    } else base = Math.round((p.avg * (Number(loop.startPct) || 100)) / 100);
    const sc = saleScore(p0, Math.max(floor, base));
    const bid = Math.max(floor, base);
    out.push({ row: c, base: bid, avg: p.avg, round, floor, atFloor: bid <= floor, prudent, realAvg: p0.avg, sales: p0.total || 0, score: sc ? sc.score : null,
      expected: sc ? Math.round((sc.score / 100) * bid * 10) / 10 : null });
  }
  out.sort((a, b) => (b.expected ?? -1) - (a.expected ?? -1) || b.avg - a.avg);
  return out.slice(0, slots);
}

/**
 * Prix suspect (HubMasters 1.14.0, demande du 18/12) : valeur probablement gonflée (ex. une C vendue une fois
 * 173 832 W). rule = { over: {rareté: 99e centile des prix moyens}, mult, maxTotal, multRecent, maxRecent } envoyée
 * par le hub ; sans règle : jamais suspect.
 */
export function isSuspect(p, rarity, rule) {
  if (!p || p.avg == null || !rule || !rule.over || !(rule.over[rarity] > 0)) return false;
  const o = rule.over[rarity], total = p.total || p.count || 0, recent = p.count || 0;
  return (p.avg > rule.mult * o && total <= rule.maxTotal) || (p.avg > rule.multRecent * o && recent <= rule.maxRecent);
}

/**
 * Règle « prix suspect » calculée par l'extension elle-même (mode hors ligne, 0.38.0) : mêmes seuils que HubMasters
 * (99e centile du prix moyen de chaque rareté, × 3 avec ≤ 3 ventes au total, × 10 avec ≤ 2 ventes récentes), sur les prix
 * connus de ce compte. prices = { "cardId|rareté": {avg, …} }.
 */
export function suspectRuleFrom(prices) {
  const by = {};
  for (const [k, v] of Object.entries(prices || {})) {
    if (!v || typeof v.avg !== "number") continue;
    const r = k.slice(k.lastIndexOf("|") + 1);
    (by[r] = by[r] || []).push(v.avg);
  }
  const over = {};
  for (const [r, a] of Object.entries(by)) { a.sort((x, y) => x - y); over[r] = a[Math.min(a.length - 1, Math.floor(a.length * 0.99))]; }
  return { rev: "local", over, mult: 3, maxTotal: 3, multRecent: 10, maxRecent: 2 };
}

/**
 * Codes d'erreur du site expliqués en quelques mots dans les journaux (demande du 19/12) : « erreur 429 » →
 * « erreur 429 (trop de requêtes, le site freine) ». Seulement après « erreur », « HTTP », « Réponse du site »,
 * « refusée par le site : », « statut » ou entre parenthèses — jamais un montant (« 429 W »).
 */
export const HTTP_HINTS = { 400: "demande refusée", 401: "non connecté", 403: "accès refusé ou vérification", 404: "introuvable", 409: "conflit, carte déjà engagée",
  429: "trop de requêtes, le site freine", 500: "erreur interne du site", 502: "site injoignable", 503: "site indisponible", 504: "site trop lent" };
export function explainHttp(msg) {
  return String(msg || "").replace(/((?:erreur|HTTP|Réponse du site|refusée par le site :|statut)\s+|\()([45]\d\d)\b(?!\s*W)(?!\s*\()(?! :)/g,
    (m, pre, code) => (HTTP_HINTS[code] ? `${pre}${code} (${HTTP_HINTS[code]})` : m)).replace(/\((\d{3}) \(([^()]+)\)\)/g, "($1 : $2)");
}

/** Libellé d'une carte suivie (« = » si titre exact, 0.43.0), identique côté HubMasters pour compter ses ventes. */
export function alertRuleLabel(r) {
  return r.q ? `${r.exact ? "= " : ""}${r.q} (${{ plus: "L+", leg: "L", both: "L / L+" }[r.mode]})` : `toutes ${{ plus: "les L+", leg: "les L", both: "les L / L+" }[r.mode]}`;
}

/** Titre normalisé pour les alertes (minuscules, sans accents ni espaces doubles). */
export function normAlert(t) {
  return String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Alertes légendaires (0.38.0, demande du 18/12) : ventes du marché (rarity=L) qui correspondent aux cartes suivies.
 * rules = [{ q, mode }] : q = morceau de titre (vide = toutes), mode « plus » (L+ brillante), « leg » (L non brillante),
 * « both ». Seulement les enchères actives. @returns [{ auction, rule }]
 */
export function matchAlerts(auctions, rules, excludes = []) {
  const out = [];
  const R = (rules || []).map((r) => ({ ...r, n: normAlert(r.q) }));
  const X = new Set((excludes || []).map(normAlert));   // 0.41.0 : cartes exclues (titre exact), jamais signalées
  for (const a of auctions || []) {
    if (!a || (a.status && a.status !== "active")) continue;
    const rar = a.snapshot_rarity || (a.card && a.card.rarity);
    if (rar !== "L") continue;
    const shiny = !!(a.is_shiny || (a.card && a.card.is_shiny));
    const title = normAlert(a.card && a.card.wikipedia_title);
    if (X.has(title)) continue;
    // 0.40.0 : « exact » = titre identique (sans accents ni majuscules) ; sinon le titre contient le texte.
    const r = R.find((x) => (x.mode === "both" || (x.mode === "plus") === shiny) && (!x.n || (x.exact ? title === x.n : title.includes(x.n))));
    if (r) out.push({ auction: a, rule: alertRuleLabel(r) });
  }
  return out;
}

/**
 * Durée d'une mise en vente de la boucle face à la pause de nuit (demande du 01/12) : pendant la pause, aucune mise en
 * vente (null) ; juste avant (une enchère normale finirait pendant la pause), enchère de 6 h ; sinon la durée choisie.
 */
export function sellLoopDuration(duration, plan, now = Date.now()) {
  if (!plan || !plan.start || !plan.end) return duration;
  if (now >= plan.start && now < plan.end) return null;
  if (now < plan.start && now + duration * 60000 > plan.start) return 360;
  return duration;
}
