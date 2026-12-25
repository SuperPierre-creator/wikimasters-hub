// Jeu de données de DÉMONSTRATION, entièrement inventé (titres, comptes, montants), pour les captures d'écran de
// docs/captures/. Utilisé par tests/preview.html?demo=1 (tableau de bord) et tests/popup-preview.html?demo=1 (popup).
// Aucun lien avec un compte réel ; aucune requête vers le site. Déterministe : mêmes valeurs à chaque chargement
// (seules les dates suivent l'heure courante).

export const DEMO_VERSION = "0.80.0";

// [titre, rareté, prix moyen indicatif en W, étiquettes, options]
const CARDS = [
  ["Tour Eiffel", "L", 3150, ["Légendaire", "Monuments"], { starred: true }],
  ["Machine à vapeur", "L", 2480, ["Légendaire", "Inventions"], {}],
  ["Grande Muraille de Chine", "L", 2900, ["Légendaire", "Monuments"], { shiny: true }],
  ["Télescope spatial James-Webb", "L", 2210, ["Légendaire", "Astronomie"], {}],
  ["Krakatoa", "UR", 520, ["Volcans"], { count: 2 }],
  ["Imprimerie", "UR", 465, ["Inventions"], {}],
  ["Canal de Panama", "UR", 610, ["Ports"], {}],
  ["Aurore polaire", "UR", 395, [], {}],
  ["Boussole", "UR", 430, ["Inventions"], { count: 2 }],
  ["Port d'Anvers", "SR", 145, ["Ports"], {}],
  ["Piton de la Fournaise", "SR", 132, ["Volcans"], { count: 3 }],
  ["Télégraphe électrique", "SR", 118, ["Inventions"], {}],
  ["Nébuleuse du Crabe", "SR", 160, ["Astronomie"], { starred: true }],
  ["Fjord de Geiranger", "SR", 96, [], { count: 2 }],
  ["Lunette astronomique", "SR", 104, ["Astronomie"], {}],
  ["Etna", "R", 41, ["Volcans"], { count: 2 }],
  ["Port de Rotterdam", "R", 37, ["Ports"], {}],
  ["Montgolfière", "R", 33, ["Inventions"], { count: 4 }],
  ["Tableau périodique des éléments", "R", 46, [], {}],
  ["Viaduc de Millau", "R", 29, ["Monuments"], { count: 2 }],
  ["Éclipse solaire", "R", 35, ["Astronomie"], {}],
  ["Stromboli", "R", 31, ["Volcans"], { count: 3 }],
  ["Port de Brest", "PC", 12, ["Ports"], { count: 5 }],
  ["Baromètre", "PC", 9, ["Inventions"], { count: 3 }],
  ["Comète de Halley", "PC", 14, ["Astronomie"], { count: 2 }],
  ["Lac Baïkal", "PC", 8, [], { count: 4 }],
  ["Phonographe", "PC", 11, ["Inventions"], { count: 2 }],
  ["Archipel des Açores", "PC", 7, [], { count: 6 }],
  ["Pont de Normandie", "C", 5, ["Monuments"], { count: 7 }],
  ["Thermomètre", "C", 4, ["Inventions"], { count: 9 }],
  ["Ceinture d'astéroïdes", "C", 3, ["Astronomie"], { count: 5 }],
  ["Gare de Lyon-Part-Dieu", "C", 3, [], { count: 8 }],
  ["Mont Saint-Michel", "C", 6, ["Monuments"], { count: 4 }],
  ["Port du Havre", "C", 4, ["Ports"], { count: 6 }],
  ["Puy de Dôme", "C", 4, ["Volcans"], { count: 11 }],
  ["Machine à coudre", "C", 3, ["Inventions"], { count: 6 }],
  ["Saturne (planète)", "C", 5, ["Astronomie"], { count: 3 }],
  ["Canal du Midi", "C", 2, [], { count: 12 }],
  ["Phare de Cordouan", "C", 4, ["Monuments"], { count: 5 }],
  ["Delta du Mékong", "C", 2, [], { count: 7 }],
];

export const TAG_RULES = [
  { tag: "Volcans", keywords: "volcan*, éruption, cratère", where: "both", enabled: true },
  { tag: "Ports", keywords: "port*, havre, canal", where: "title", enabled: true },
  { tag: "Inventions", keywords: "invention*, machine*, brevet", where: "desc", enabled: true },
  { tag: "Astronomie", keywords: "comète, nébuleuse, télescope*, planète", where: "both", enabled: true },
  { tag: "Monuments", keywords: "pont*, tour, phare, viaduc", where: "title", enabled: false },
];

/** Générateur pseudo-aléatoire à graine (mêmes valeurs à chaque chargement). */
function rng(seed) {
  let s = seed;
  return () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
}
const iso = (t) => new Date(t).toISOString();
const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

/** Données du tableau de bord : { items, prices, summaries, pulls, store }. */
export function demoDashboard({ collectionRecord, DEFAULT_SETTINGS, now }) {
  const rnd = rng(7);
  const H = 3600e3, D = 86400e3;
  const items = CARDS.map(([title, rarity, , tags, o], i) => collectionRecord({
    id: `demo-u${i}`, card_id: `demo-c${i}`, count: o.count || 1, starred: !!o.starred, is_shiny: !!o.shiny,
    tags: tags.map((name) => ({ name })), obtained_at: iso(now - (i * 13 % 40) * D),
    card: { id: `demo-c${i}`, wikipedia_title: title, rarity, image_url: null, wikipedia_url: "https://fr.wikipedia.org/wiki/" + encodeURIComponent(title.replace(/ /g, "_")) },
  }));
  const prices = {};
  CARDS.forEach(([, rarity, avg], i) => {
    if (i === 7) return;   // une carte sans prix connu (à compléter)
    const n = 3 + Math.floor(rnd() * 18);
    prices[`demo-c${i}|${rarity}`] = { avg, count: n, total: n * 4 + Math.floor(rnd() * 30), min: Math.round(avg * 0.7), max: Math.round(avg * 1.45),
      period: rnd() < 0.6 ? "semaine" : "mois", spanWeeks: 8, fetchedAt: now - Math.floor(rnd() * 60) * H };
  });
  // Prix connus de deux cartes de la liste de souhaits (non possédées)
  prices["demo-w1|UR"] = { avg: 560, count: 7, total: 31, min: 400, max: 790, period: "semaine", spanWeeks: 8, fetchedAt: now - 3 * H };
  prices["demo-w2|SR"] = { avg: 110, count: 5, total: 22, min: 80, max: 150, period: "semaine", spanWeeks: 8, fetchedAt: now - 9 * H };
  const summaries = {};
  const pulls = [];
  for (let i = 0; i < 40; i++) {
    const c = items[(i * 7 + 3) % items.length];
    pulls.push({ at: iso(now - (i * 47 + 12) * 60e3), pack: "open", cardId: c.cardId, title: c.title, rarity: c.rarity, url: c.url, image: null });
  }
  pulls.reverse();
  const byCard = (t) => items.find((c) => c.title === t);
  const sale = (t, base, final, hAgo, id) => { const c = byCard(t); return { auctionId: id, title: c.title, cardId: c.cardId, userCardId: c.id, rarity: c.rarity,
    status: final ? "settled_sold" : "settled_unsold", base, finalPrice: final, endedAt: iso(now - hAgo * H) }; };
  const salesHistory = [
    sale("Krakatoa", 480, 545, 3, "h01"), sale("Port d'Anvers", 140, 152, 5, "h02"), sale("Etna", 40, null, 7, "h03"),
    sale("Montgolfière", 32, 38, 9, "h04"), sale("Piton de la Fournaise", 125, 131, 14, "h05"), sale("Baromètre", 9, 11, 20, "h06"),
    sale("Stromboli", 30, null, 26, "h07"), sale("Boussole", 420, 470, 31, "h08"), sale("Comète de Halley", 13, 17, 40, "h09"),
    sale("Viaduc de Millau", 28, 28, 52, "h10"), sale("Fjord de Geiranger", 95, null, 60, "h11"), sale("Phonographe", 11, 14, 70, "h12"),
  ];
  const salesLog = salesHistory.map((h, i) => ({ at: iso(Date.parse(h.endedAt) - 60 * 60e3), title: h.title, rarity: h.rarity, card_id: h.cardId, user_card_id: h.userCardId,
    base_amount: h.base, duration_minutes: 60, ok: true, status: 201, auctionId: h.auctionId, loop: i % 3 !== 0, score: Math.round((0.35 + rnd() * 0.6) * 100) / 100 }));
  const soldLog = salesHistory.filter((h) => h.finalPrice).map((h) => ({ at: h.endedAt, auctionId: h.auctionId, title: h.title, rarity: h.rarity, price: h.finalPrice }));
  const auc = (t, base, bid, minLeft, id) => { const c = byCard(t); return { auctionId: id, userCardId: c.id, cardId: c.cardId, rarity: c.rarity, title: c.title, base, currentBid: bid, endAt: iso(now + minLeft * 60e3) }; };
  const dailyStats = {};
  for (let k = 13; k >= 0; k--) {
    const i = 13 - k;
    dailyStats[dayKey(now - k * D)] = { at: now - k * D, value: 14800 + i * 310 + Math.round(rnd() * 250), balance: 1240 + i * 95 + Math.round(rnd() * 120),
      cards: 168 + i * 6, pulls: 2050 + i * 112, sold: 3900 + i * 140, achievements: 650 + (i > 6 ? 120 : 0) };
  }
  const byDay = {};
  for (let k = 13; k >= 0; k--) {
    const c = 66 + Math.floor(rnd() * 8), pc = 26 + Math.floor(rnd() * 5), r = 12 + Math.floor(rnd() * 4), sr = 3 + Math.floor(rnd() * 3);
    byDay[dayKey(now - k * D)] = { C: c, PC: pc, R: r, SR: sr, UR: k % 4 ? 1 : 2, ...(k === 5 ? { L: 1 } : {}) };
  }
  const tagLog = [
    ["Krakatoa", "Volcans", "volcan*"], ["Port de Rotterdam", "Ports", "port*"], ["Phonographe", "Inventions", "invention*"],
    ["Comète de Halley", "Astronomie", "comète"], ["Stromboli", "Volcans", "éruption"], ["Canal de Panama", "Ports", "canal"],
    ["Machine à coudre", "Inventions", "machine*"], ["Télescope spatial James-Webb", "Légendaire", "rareté L"],
  ].map(([title, tag, keyword], i) => ({ at: iso(now - (i * 5 + 1) * H), title, tag, keyword }));
  const logMsgs = [
    ["info", "Ouverture automatique : 3 paquet(s), statut ok"], ["info", "Prix chargés : 12 carte(s)"], ["info", "Vente en boucle : 4 mise(s) en vente"],
    ["info", "Enchères relues : 3 en cours / 5"], ["warn", "Réponse lente du site (8 s) : nouvel essai dans 1 min"], ["info", "Étiquettes auto : 2 carte(s) étiquetée(s)"],
    ["info", "Succès réclamés : 2 (+60 W)"], ["info", "Ouverture automatique : 4 paquet(s), statut ok"],
  ];
  const log = logMsgs.map(([level, message], i) => ({ at: iso(now - (logMsgs.length - i) * 37 * 60e3), level, message }));
  const store = {
    settings: { ...DEFAULT_SETTINGS, autoOpen: true, wishWatch: true, wishSnipe: true, snipeBudget: 1500, tagRules: TAG_RULES, sellPercent: 110, sellDuration: 60 },
    collection: { items, loadedAt: now - 2 * H, complete: true },
    tagOptions: ["Astronomie", "Inventions", "Légendaire", "Monuments", "Ports", "Volcans"],
    state: { job: null, nextOpenAt: iso(now + 38 * 60e3), packsRemaining: 4 },
    log, salesLog, soldLog, salesHistory, tagLog,
    discardLog: [
      { at: iso(now - 4 * H), title: "Canal du Midi", rarity: "C", id: items[37].id, ok: true },
      { at: iso(now - 4 * H), title: "Delta du Mékong", rarity: "C", id: items[39].id, ok: true },
      { at: iso(now - 28 * H), title: "Gare de Lyon-Part-Dieu", rarity: "C", id: items[31].id, ok: true },
    ],
    auctions: { at: now - 90e3, count: 3, max: 5, finished: [], items: [
      auc("Imprimerie", 470, 495, 42, "b1"), auc("Port d'Anvers", 150, null, 75, "b2"), auc("Éclipse solaire", 36, 39, 118, "b3")] },
    wishSales: { at: now - 120e3, count: 2, items: [
      { auctionId: "a1", cardId: "demo-w1", rarity: "UR", title: "Phare des Baleines", base: 380, currentBid: 410, endAt: iso(now + 95 * 60e3) },
      { auctionId: "a2", cardId: "demo-w2", rarity: "SR", title: "Volcan Arenal", base: 90, currentBid: null, endAt: iso(now + 3.5 * H) }] },
    wishlistCards: { at: now - 600e3, items: [
      { cardId: "demo-w1", rarity: "UR", title: "Phare des Baleines" }, { cardId: "demo-w2", rarity: "SR", title: "Volcan Arenal" },
      { cardId: "demo-w3", rarity: "R", title: "Port de Valparaíso" }, { cardId: "demo-w4", rarity: "L", title: "Pyramide de Khéops" }] },
    wishBuyAlways: [{ k: "demo-w3|R", title: "Port de Valparaíso", rarity: "R" }],
    fixedSales: [
      { key: "f1", cardId: items[2].cardId, rarity: "L", shiny: true, title: items[2].title, price: 8800, duration: 720, tours: null, round: 2, state: "on", why: "", at: now - 5 * H },
      { key: "f0", cardId: "demo-old", rarity: "L", shiny: true, title: "Mont Fuji", price: 7600, duration: 360, tours: 3, round: 2, state: "sold", soldPrice: 7600, why: "vendue 7 600 W", at: now - 2 * D }],
    snipes: [
      { id: "s0", title: "Phare des Baleines", rarity: "UR", max: 450, maxPct: 80, leadMs: 11000, mode: "single", source: "wish", status: "active", auctionId: "a1",
        endAt: iso(now + 95 * 60e3), createdAt: iso(now - 20 * 60e3), lastBid: null },
      { id: "s1", title: "Port de Valparaíso", rarity: "R", max: 30, leadMs: 15000, mode: "loop", target: 0, wins: 2, direct: true, status: "active", auctionId: null,
        createdAt: iso(now - 5 * H), lastBid: null },
      { id: "s2", title: "Volcan Arenal", rarity: "SR", max: 85, leadMs: 11000, mode: "single", status: "lost", auctionId: "a0", result: "dépassée à 92 W",
        endAt: iso(now - 3 * H), createdAt: iso(now - 6 * H), lastBid: { amount: 85 } }],
    snipeSpend: [{ at: iso(now - 2 * H), amount: 28, title: "Port de Valparaíso" }, { at: iso(now - 6 * H), amount: 26, title: "Port de Valparaíso" }],
    dailyStats,
    pullAgg: { total: { C: 1290, PC: 520, R: 255, SR: 92, UR: 31, L: 6 }, byDay, count: 2194 },
  };
  return { items, prices, summaries, pulls, store };
}

/** Données de la popup. */
export function demoPopup({ DEFAULT_SETTINGS, now }) {
  const today = dayKey(now);
  return {
    settings: { ...DEFAULT_SETTINGS, autoOpen: true, wishWatch: true, wishSnipe: true, snipeBudget: 1500 },
    state: { nextOpenAt: iso(now + 38 * 60e3), nextOpenMode: "smart", packsRemaining: 4, packs24h: 92, nightPlan: { start: now + 4 * 3600e3, end: now + 10.2 * 3600e3, target: 117 },
      lastRun: { at: iso(now - 52 * 60e3), trigger: "alarm", opened: 6, status: "ok", cards: ["Nébuleuse du Crabe [SR]", "Etna [R]", "Comète de Halley [PC]"], rarities: { SR: 1, R: 4, PC: 6, C: 19 } } },
    pullAgg: { total: { C: 1290, PC: 520, R: 255, SR: 92, UR: 31, L: 6 }, byDay: { [today]: { C: 41, PC: 17, R: 8, SR: 2, UR: 1 } }, count: 2194 },
    snipeSpend: [{ at: iso(now - 2 * 3600e3), amount: 28 }],
  };
}
