// Tests unitaires de lib/logic.js — ouvrir tests.html via un serveur local (voir README).
import * as L from "../extension/lib/logic.js";
import * as T from "../extension/lib/transfer.js";
import * as CS from "../extension/lib/colstore.js";

const results = [];
function test(name, fn) {
  try { fn(); results.push([name, true]); } catch (e) { results.push([name, false, e.message]); }
}
function eq(a, b, msg = "") {
  const sa = JSON.stringify(a), sb = JSON.stringify(b);
  if (sa !== sb) throw new Error(`${msg} attendu ${sb}, obtenu ${sa}`);
}
const ok = (v, msg = "condition fausse") => { if (!v) throw new Error(msg); };

// Réponses réelles observées le 30/11/2026 (abrégées)
const HISTORY = { by_rarity: {
  L: { monthly: [{ start: "2026-11-01", avg: 2567, min: 599, max: 5000, count: 216 }],
       weekly: [{ start: "2026-11-16", avg: 2600, count: 30 }, { start: "2026-11-23", avg: 2710.4, min: 599, max: 3550, count: 25 }, { start: "2026-11-30", avg: 0, count: 0 }] },
  UR: { monthly: [{ start: "2026-06-01", avg: 199, count: 3 }], weekly: [] },
}, computed_at: "2026-11-30T10:15:00Z" };
const item = (id, title, rarity, extra = {}) => ({ id, card_id: "c-" + id, count: 1, starred: false, tags: [], obtained_at: "2026-11-27T23:13:28Z",
  card: { id: "c-" + id, wikipedia_title: title, rarity, image_url: null, wikipedia_url: "https://fr.wikipedia.org/wiki/" + title }, ...extra });

// ------------------------------------------------------------------ planification
test("intervalle aléatoire dans [min, max]", () => {
  eq(L.nextDelayMinutes(15, 40, () => 0), 15);
  eq(L.nextDelayMinutes(15, 40, () => 0.999999), 40);
  for (let i = 0; i < 200; i++) { const d = L.nextDelayMinutes(15, 40); ok(d >= 15 && d <= 40 && Number.isInteger(d), `hors bornes : ${d}`); }
});
test("intervalle jamais sous 10 min, max corrigé si < min", () => {
  eq(L.nextDelayMinutes(1, 2, () => 0), 10);
  eq(L.nextDelayMinutes(30, 20, () => 0.99), 30);
});
test("reprise après erreur : 30, 60, 120 … 360 min", () => {
  eq([1, 2, 3, 4, 5, 9].map(L.backoffMinutes), [30, 60, 120, 240, 360, 360]);
});

// ------------------------------------------------------------------ ouverture
test("réponse d'ouverture : succès", () => eq(L.classifyOpenResponse(200, { cards: [], packs_remaining: 2 }), "ok"));
test("réponse d'ouverture : vérification anti-robot (réponse réelle)", () => {
  eq(L.classifyOpenResponse(403, { error: "Vérification anti-bot requise pour continuer à ouvrir", human_verification_required: true, code: "human_verification_required" }), "verification");
});
test("réponse d'ouverture : autres cas", () => {
  eq(L.classifyOpenResponse(401, {}), "auth");
  eq(L.classifyOpenResponse(429, null), "rate_limited");
  eq(L.classifyOpenResponse(502, null), "server_error");
  eq(L.classifyOpenResponse(400, { error: "Plus de paquet" }), "empty");
});
test("enregistrement d'un tirage", () => {
  const r = L.pullRecord({ id: "c0ffee01", user_card_id: "c0ffee02", wikipedia_title: "(30104) 2000 FA3", rarity: "C" }, "2026-11-30T16:40:00Z");
  eq([r.cardId, r.userCardId, r.title, r.rarity, r.pack], ["c0ffee01", "c0ffee02", "(30104) 2000 FA3", "C", "normal"]);
});

// ------------------------------------------------------------------ prix
test("prix moyen : dernière semaine avec ventes", () => eq(L.pickAvgPrice(HISTORY, "L"), { avg: 2710, count: 25, total: 216, spanWeeks: 4.35, period: "semaine", start: "2026-11-23", min: 599, max: 3550 }));
test("prix moyen : repli sur le mois", () => eq(L.pickAvgPrice(HISTORY, "UR").period, "mois"));
test("prix moyen : rareté sans vente → null", () => { eq(L.pickAvgPrice(HISTORY, "C"), null); eq(L.pickAvgPrice(null, "L"), null); });
test("fraîcheur du cache", () => {
  ok(L.isFresh({ avg: 5, spanWeeks: 4.35, fetchedAt: 1000 }, 24, 1000 + 3600e3));
  ok(!L.isFresh({ avg: 5, spanWeeks: 4.35, fetchedAt: 0 }, 24, 25 * 3600e3));
  ok(!L.isFresh(undefined, 24));
});

// ------------------------------------------------------------------ collection et classement
test("normalisation d'une entrée de collection (format réel)", () => {
  const c = L.collectionRecord(item("u1", "Arsène Lupin", "L", { starred: true, tags: [{ name: "Fiction" }, "Perso"] }));
  eq([c.id, c.cardId, c.rarity, c.starred, c.tags], ["u1", "c-u1", "L", true, ["Fiction", "Perso"]]);
});
const COL = [
  L.collectionRecord(item("a", "Azur", "L")),
  L.collectionRecord(item("b", "Bravo", "UR", { tags: [{ name: "Garder" }] })),
  L.collectionRecord(item("c", "Charlie", "C", { count: 3 })),
  L.collectionRecord(item("d", "Delta", "SR", { starred: true })),
  L.collectionRecord(item("e", "Echo", "R")),
];
const PRICES = { "c-a|L": { avg: 3000, count: 10, fetchedAt: 1 }, "c-b|UR": { avg: 200, count: 3, fetchedAt: 1 },
                 "c-c|C": { avg: 4, count: 50, fetchedAt: 1 }, "c-d|SR": { avg: 900, count: 2, fetchedAt: 1 } };
test("classement par prix décroissant, sans prix en dernier", () => {
  eq(L.rankCards(COL, PRICES).map((r) => r.title), ["Azur", "Delta", "Bravo", "Charlie", "Echo"]);
});
test("exclusion d'étiquette (insensible à la casse)", () => {
  ok(!L.rankCards(COL, PRICES, { excludedTags: ["garder"] }).some((r) => r.title === "Bravo"));
});
test("filtres rareté, favoris, doublons, recherche, avec prix", () => {
  eq(L.rankCards(COL, PRICES, { rarities: ["C", "R"] }).map((r) => r.title), ["Charlie", "Echo"]);
  eq(L.rankCards(COL, PRICES, { favoritesOnly: true }).map((r) => r.title), ["Delta"]);
  ok(!L.rankCards(COL, PRICES, { excludeFavorites: true }).some((r) => r.starred));
  eq(L.rankCards(COL, PRICES, { duplicatesOnly: true, keep: 1 }).map((r) => r.title), ["Charlie"]);
  eq(L.rankCards(COL, PRICES, { query: "ech" }).map((r) => r.title), ["Echo"]);
  ok(!L.rankCards(COL, PRICES, { pricedOnly: true }).some((r) => r.title === "Echo"));
});

// ------------------------------------------------------------------ vente
test("mise de départ : pourcentage arrondi, minimum 1 W, montant fixe", () => {
  eq(L.startingBid(2710, { sellMode: "percent", sellPercent: 90 }), 2439);
  eq(L.startingBid(1, { sellMode: "percent", sellPercent: 10 }), 1);
  eq(L.startingBid(null, { sellMode: "percent", sellPercent: 100 }), null);
  eq(L.startingBid(null, { sellMode: "fixed", sellFixed: 10 }), 10);
});
test("plan de vente : corps exact de POST /api/marketplace", () => {
  const rows = L.rankCards(COL, PRICES);
  const p = L.planSales([rows.find((r) => r.title === "Charlie")], { sellMode: "percent", sellPercent: 100, sellDuration: 10, excludedTags: [] }, 0);
  eq(p.now[0].body, { card_id: "c", base_amount: 4, duration_minutes: 10 });
});
test("plan de vente : favoris, étiquettes exclues et cartes sans prix refusés", () => {
  const rows = L.rankCards(COL, PRICES);
  const p = L.planSales(rows, { sellMode: "percent", sellPercent: 100, sellDuration: 60, excludedTags: ["Garder"] }, 0);
  eq(p.now.map((x) => x.row.title), ["Azur", "Charlie"]);
  eq(p.refused.map((x) => [x.row.title, x.reason]), [["Delta", "favori"], ["Bravo", "étiquette exclue « Garder »"], ["Echo", "pas de prix moyen connu"]]);
});
test("plan de vente : limite de 5 enchères actives", () => {
  const many = Array.from({ length: 7 }, (_, i) => ({ id: "x" + i, title: "X" + i, rarity: "C", tags: [], starred: false, avg: 5 }));
  const p = L.planSales(many, { sellMode: "percent", sellPercent: 100, sellDuration: 60, excludedTags: [] }, 3);
  eq([p.now.length, p.later.length], [2, 5]);
  eq(L.planSales(many, { sellMode: "fixed", sellFixed: 3, sellDuration: 60, excludedTags: [] }, 5).now.length, 0);
});
test("durée invalide → 1 h", () => {
  const p = L.planSales([{ id: "z", title: "Z", rarity: "C", tags: [], starred: false, avg: 5 }], { sellMode: "fixed", sellFixed: 3, sellDuration: 7, excludedTags: [] }, 0);
  eq(p.now[0].body.duration_minutes, 60);
});
test("comptage des enchères actives", () => {
  eq(L.countActiveAuctions({ auctions: [{ status: "active" }, { status: "settled" }, { status: "active" }] }), 2);
  eq(L.countActiveAuctions([{ status: "active" }]), 1);
  eq(L.countActiveAuctions(null), 0);
});

// ------------------------------------------------------------------ défausse et historique
test("aperçu de défausse : raretés, doublons, favoris et étiquettes protégés, maximum", () => {
  const col = [...COL, L.collectionRecord(item("f", "Foxtrot", "C", { count: 2, starred: true })), L.collectionRecord(item("g", "Golf", "C", { count: 5, tags: ["Garder"] }))];
  // 1 exemplaire par carte et par passage (le site défausse un exemplaire par identifiant) ; « wanted » garde le total voulu
  // Multi-passes : tous les exemplaires voulus sont planifiés (le service worker enchaîne les passes)
  eq(L.planDiscard(col, { rarities: ["C"], duplicatesOnly: true, keep: 1, excludedTags: ["garder"] }).map((c) => [c.title, c.discard, c.keep]), [["Charlie", 2, 1]]);
  eq(L.planDiscard(col, { rarities: ["C", "R"], duplicatesOnly: false, max: 1 }).length, 1);
});
test("défausse : filtre de valeur maximale et libellé de prix (nc / - / W)", () => {
  const col = [L.collectionRecord(item("a1", "Argile", "C", { count: 1 })), L.collectionRecord(item("b1", "Basalte", "C", { count: 1 })),
    L.collectionRecord(item("c1", "Craie", "C", { count: 1 })), L.collectionRecord(item("d1", "Dolomie", "C", { count: 1 }))];
  const prices = { [L.priceKey(col[0].cardId, "C")]: { avg: 3 }, [L.priceKey(col[1].cardId, "C")]: { avg: 12 }, [L.priceKey(col[2].cardId, "C")]: { avg: null } };
  const f = { rarities: ["C"], duplicatesOnly: false, prices, maxValue: 10 };
  eq(L.planDiscard(col, f).map((c) => c.title), ["Argile"]);                              // 12 W ≥ 10 ; « - » et « nc » écartées
  eq(L.planDiscard(col, { ...f, includeNoSale: true }).map((c) => c.title), ["Argile", "Craie"]);
  eq(L.planDiscard(col, { ...f, maxValue: 0 }).length, 4);                                // 0 = pas de filtre
  eq([L.priceLabel(undefined), L.priceLabel({ avg: null }), L.priceLabel({ avg: 7 })], ["nc", "-", "7 W"]);
});
test("statistiques des tirages", () => {
  const s = L.pullStats([{ at: "2026-11-30T10:00:00Z", rarity: "C" }, { at: "2026-11-30T11:00:00Z", rarity: "L" }, { at: "2026-11-29T09:00:00Z", rarity: "C" }]);
  eq([s.total, s.byRarity.C, s.byRarity.L, s.byDay["2026-11-30"]], [3, 2, 1, 2]);
});
test("CSV : séparateur ;, guillemets, formules neutralisées", () => {
  const csv = L.toCsv(["a", "b"], [["=1+1", 'x;"y"']]);
  ok(csv.includes("'=1+1") && csv.includes('"x;""y"""'), csv);
});

// ------------------------------------------------------------------ enchères en cours (formats réels du 30/11/2026)
const MINE = { sellingCount: 3, maxConcurrentAuctions: 5 };
const MARKET_MINE = { auctions: [], page: 1, limit: 1, hasMore: true, maxConcurrentAuctions: 5, bidding: [], history: [], won: [], selling: [
  { id: "a-1", card_id: "gen-gala", status: "active", snapshot_rarity: "UR", base_amount: 23, listing_base_amount: 23, current_bid: null,
    end_at: "2026-11-30T19:02:13Z", card: { id: "gen-gala", rarity: "UR", wikipedia_title: "Gala Dalí" } },
  { id: "a-2", card_id: "gen-dalat", status: "active", snapshot_rarity: "PC", base_amount: 8, current_bid: 12,
    end_at: "2026-11-30T19:02:31Z", card: { id: "gen-dalat", rarity: "PC", wikipedia_title: "Gare de Dalat" } },
  { id: "a-3", card_id: "gen-old", status: "settled", snapshot_rarity: "C", base_amount: 6, end_at: "2026-11-30T18:12:54Z", card: { id: "gen-old" } },
] };
const SALES = [{ ok: true, auctionId: "a-1", card_id: "ex-gala", title: "Gala Dalí" }];

test("enchères : comptage sur les formats réels (/mine et ?mine=1)", () => {
  eq(L.countActiveAuctions(MINE), 3);
  eq(L.countActiveAuctions(MARKET_MINE), 2);
});
test("enchères : liste, maximum du site, exemplaire retrouvé via le journal des ventes", () => {
  const a = L.parseMyAuctions(MARKET_MINE, SALES, Date.parse("2026-11-30T18:30:00Z"));
  eq([a.count, a.max], [2, 5]);
  eq(a.items.map((x) => [x.title, x.userCardId, x.base, x.currentBid, x.ended]),
     [["Gala Dalí", "ex-gala", 23, null, false], ["Gare de Dalat", null, 8, 12, false]]);
});
test("enchères : carte déjà en vente repérée et refusée à la vente", () => {
  const a = L.parseMyAuctions(MARKET_MINE, SALES);
  const gala = { id: "ex-gala", cardId: "gen-gala", title: "Gala Dalí", rarity: "UR", tags: [], starred: false, avg: 40 };
  const dalat2 = { id: "ex-dalat-2", cardId: "gen-dalat", title: "Gare de Dalat", rarity: "PC", tags: [], starred: false, avg: 15 };
  eq(L.auctionForRow(gala, a).exact, true);
  eq(L.auctionForRow(dalat2, a).exact, false); // un autre exemplaire est en vente : info seulement
  const p = L.planSales([gala, dalat2], { sellMode: "percent", sellPercent: 100, sellDuration: 60, excludedTags: [] }, a.count, a.max, a);
  eq(p.refused.map((x) => x.reason), ["déjà en vente"]);
  eq(p.now.map((x) => x.row.id), ["ex-dalat-2"]);
  eq(L.planSales([dalat2], { sellMode: "fixed", sellFixed: 5, sellDuration: 60, excludedTags: [] }, 5, 5, a).now.length, 0);
});

// ------------------------------------------------------------------ défausse réelle et réponses périmées (30/11/2026)
test("défausse : jamais une carte en vente, lots de 50", () => {
  const a = L.parseMyAuctions(MARKET_MINE, SALES);
  const gala = { id: "ex-gala", cardId: "gen-gala", title: "Gala Dalí", rarity: "UR", tags: [], starred: false, count: 1 };
  const autre = { id: "ex-x", cardId: "gen-x", title: "X", rarity: "UR", tags: [], starred: false, count: 1 };
  eq(L.planDiscard([gala, autre], { rarities: ["UR"], duplicatesOnly: false, auctions: a }).map((c) => c.id), ["ex-x"]);
  eq(L.chunks(Array.from({ length: 120 }, (_, i) => i), 50).map((l) => l.length), [50, 50, 20]);
});
test("collection : page périmée détectée (étiquettes disparues)", () => {
  const prev = new Map([["u1", { id: "u1", tags: ["azur"] }], ["u2", { id: "u2", tags: [] }]]);
  ok(L.pageLostTags([{ id: "u1", tags: [] }, { id: "u2", tags: [] }], prev), "page périmée non détectée");
  ok(!L.pageLostTags([{ id: "u1", tags: ["azur"] }, { id: "u2", tags: [] }], prev), "page correcte signalée");
  ok(!L.pageLostTags([{ id: "u1", tags: [] }], null), "sans chargement précédent : rien à comparer");
});
test("étiquettes : format réel (objets id, name, color)", () => {
  eq(L.tagNames([{ id: "t", name: "azur", color: "#c084fc", user_id: "u", created_at: "2026-11-30T18:15:24Z" }]), ["azur"]);
});

// ------------------------------------------------------------------ étiquetage automatique (cartes réelles du 30/11/2026)
const RULES = [
  { tag: "espece", keywords: "espèce", where: "desc", enabled: true },
  { tag: "jean", keywords: "Jean", where: "title", enabled: true },
  { tag: "faune", keywords: "ois*, opilion*", where: "both", enabled: true },
  { tag: "inactive", keywords: "jean", where: "both", enabled: false },
];
test("étiquettes auto : accents, majuscules, mot entier, préfixe*", () => {
  eq(L.normText("Espèce d'oiseaux"), "espece d oiseaux");
  eq(L.matchTagRules({ title: "Bulbul à menton jaune", category: "espèce d'oiseaux" }, RULES).map((m) => m.tag), ["espece", "faune"]);
  eq(L.matchTagRules({ title: "Jean Arp", category: "peintre" }, RULES).map((m) => m.tag), ["jean"]);
  eq(L.matchTagRules({ title: "Jeanne d'Arc", category: "" }, RULES).map((m) => m.tag), []);   // mot entier
  eq(L.matchTagRules({ title: "Féminisation (biologie)", category: "développement…", summary: "réservées à la femelle de l'espèce" }, RULES).map((m) => m.tag), ["espece"]);
  eq(L.matchTagRules({ title: "Espèce", category: "" }, RULES).map((m) => m.tag), []);          // « desc » seulement
});
test("étiquettes auto : *mot* = contient, et cas réel Oreské (village, pas hameau)", () => {
  const R = [{ tag: "cosmos", keywords: "comete*,nebuleuse*,*volcan*", where: "both" }, { tag: "localite", keywords: "hameau*", where: "both" }];
  eq(L.matchTagRules({ title: "Kilauea", category: "supervolcan" }, R).map((m) => m.tag), ["cosmos"]);
  eq(L.matchTagRules({ title: "Oreské (district de Skalica)", category: "village de Slovaquie", summary: "Oreské est un village de Slovaquie situé dans la région de Trnava." }, R).map((m) => m.tag), []);
  eq(L.matchTagRules({ title: "Anjubault", category: "", summary: "Anjubault est un ancien hameau français" }, R).map((m) => m.tag), ["localite"]);
});
test("étiquettes auto : plan sans doublon ni étiquette déjà posée", () => {
  const plan = L.planTagging([
    { userCardId: "u1", title: "Caribbiantes cubanus", category: "espèce d'opilions", tags: ["espece"] },
    { userCardId: "u2", title: "Jean Arp", category: "peintre", tags: [] },
    { userCardId: null, title: "Jean sans id", category: "", tags: [] },
  ], RULES);
  eq(plan.map((p) => [p.userCardId, p.tag, p.keyword]), [["u1", "faune", "opilion*"], ["u2", "jean", "Jean"]]);
});
test("ventes terminées : vendue, invendue, annulée (formats réels)", () => {
  const a = L.parseMyAuctions({ selling: [], maxConcurrentAuctions: 5, history: [
    { id: "h1", status: "settled_unsold", final_price: null, base_amount: 6, settled_at: "2026-11-30T18:12:55Z", card: { wikipedia_title: "Féminisation (biologie)" }, snapshot_rarity: "C" },
    { id: "h2", status: "settled_sold", final_price: 6, base_amount: 6, settled_at: "2026-11-30T18:38:19Z", card: { wikipedia_title: "Ric Hochet" }, snapshot_rarity: "SR" },
    { id: "h3", status: "cancelled", final_price: null, base_amount: 40, settled_at: null, end_at: "2026-11-30T18:30:00Z", card: { wikipedia_title: "Derekend" }, snapshot_rarity: "C" },
  ] });
  eq(a.finished.map((x) => [x.title, x.status, x.finalPrice]), [["Ric Hochet", "settled_sold", 6], ["Derekend", "cancelled", null], ["Féminisation (biologie)", "settled_unsold", null]]);
});

// ------------------------------------------------------------------ 0.1.4 : ventes, bas/haut, tri, raretés
test("prix : bas, haut et ventes au total (réponse réelle)", () => {
  const p = L.pickAvgPrice(HISTORY, "L");
  eq([p.avg, p.min, p.max, p.count, p.total], [2710, 599, 3550, 25, 216]);
  eq(L.pickAvgPrice(HISTORY, "UR").total, 3);
});
test("classement : tri par ventes récentes ou au total", () => {
  const col = [{ id: "a", cardId: "A", title: "A", rarity: "C", tags: [], count: 1 }, { id: "b", cardId: "B", title: "B", rarity: "C", tags: [], count: 1 }];
  const prices = { "A|C": { avg: 50, count: 1, total: 40, fetchedAt: 1 }, "B|C": { avg: 10, count: 9, total: 12, fetchedAt: 1 } };
  eq(L.rankCards(col, prices, {}).map((r) => r.id), ["a", "b"]);
  eq(L.rankCards(col, prices, { sort: "sales" }).map((r) => r.id), ["b", "a"]);
  eq(L.rankCards(col, prices, { sort: "salesTotal" }).map((r) => r.id), ["a", "b"]);
});
test("classement : cartes sans étiquette seulement", () => {
  const col = [{ id: "a", cardId: "A", title: "A", rarity: "C", tags: ["azur"], count: 1 }, { id: "b", cardId: "B", title: "B", rarity: "C", tags: [], count: 1 }];
  eq(L.rankCards(col, {}, { untaggedOnly: true }).map((r) => r.id), ["b"]);
});
test("raretés : répartition et pourcentages", () => {
  eq(L.rarityBreakdown([{ rarity: "C" }, { rarity: "C" }, { rarity: "C" }, { rarity: "SR" }]), [{ r: "SR", n: 1, pct: 25 }, { r: "C", n: 3, pct: 75 }]);
});

// ------------------------------------------------------------------ 0.2.3 : score de vente, défausse
test("score de vente : rythme, prix et crédibilité", () => {
  const liquide = { avg: 10, count: 6, total: 20, spanWeeks: 4.35, min: 5, max: 15, period: "semaine" };
  const rare = { avg: 10, count: 1, total: 1, spanWeeks: 4.35, min: 10, max: 10, period: "mois" };
  const a = L.saleScore(liquide, 10), b = L.saleScore(liquide, 5), c = L.saleScore(liquide, 15), d = L.saleScore(rare, 10);
  ok(b.score > a.score && a.score > c.score, `mise basse > moyenne > haute : ${b.score} ${a.score} ${c.score}`);
  ok(d.score < 15, `peu de ventes → score faible : ${d.score}`);
  eq(L.saleScore({ avg: null, count: 0 }, 5), null);
  ok(a.score > 0 && a.score <= 100 && b.score <= 100, "borné 0-100");
});
test("classement : tri par score de vente", () => {
  const col = [{ id: "a", cardId: "A", title: "A", rarity: "C", tags: [], count: 1 }, { id: "b", cardId: "B", title: "B", rarity: "C", tags: [], count: 1 }];
  const prices = { "A|C": { avg: 50, count: 1, total: 2, spanWeeks: 4.35, min: 40, max: 60, period: "mois", fetchedAt: 1 },
                   "B|C": { avg: 5, count: 9, total: 30, spanWeeks: 4.35, min: 2, max: 8, period: "semaine", fetchedAt: 1 } };
  eq(L.rankCards(col, prices, { sort: "score", sellSettings: { sellMode: "percent", sellPercent: 100 } }).map((r) => r.id), ["b", "a"]);
});
test("défausse : sans étiquette seulement, favoris jamais, lots de 50 pour 2 000 cartes", () => {
  const col = [{ id: "1", cardId: "1", title: "T", rarity: "C", tags: ["azur"], count: 1 }, { id: "2", cardId: "2", title: "S", rarity: "C", tags: [], count: 1 },
               { id: "3", cardId: "3", title: "F", rarity: "C", tags: [], count: 1, starred: true }];
  eq(L.planDiscard(col, { rarities: ["C"], untaggedOnly: true }).map((c) => c.id), ["2"]);
  eq(L.planDiscard(col, { rarities: ["C"] }).map((c) => c.id), ["1", "2"]);
  eq(L.chunks(Array.from({ length: 2000 }, (_, i) => i), 50).length, 40);
});

test("ventes : carte vendue après le chargement retirée, une seule fois", () => {
  const items = [{ id: "u1", cardId: "g1", title: "Ric Hochet", rarity: "SR", count: 1 }, { id: "u2", cardId: "g2", title: "Pizza", rarity: "R", count: 2 },
                 { id: "u3", cardId: "g3", title: "Gala", rarity: "UR", count: 1 }];
  const fin = [{ auctionId: "a1", status: "settled_sold", cardId: "g1", rarity: "SR", endedAt: "2026-11-30T18:38:19Z" },
               { auctionId: "a2", status: "settled_sold", cardId: "g2", rarity: "R", userCardId: "u2", endedAt: "2026-11-30T18:40:00Z" },
               { auctionId: "a3", status: "settled_unsold", cardId: "g3", rarity: "UR", endedAt: "2026-11-30T18:41:00Z" },
               { auctionId: "a4", status: "settled_sold", cardId: "g3", rarity: "UR", endedAt: "2026-11-30T17:00:00Z" }];
  const r = L.removeSold(items, fin, Date.parse("2026-11-30T18:00:00Z"));
  eq(r.items.map((c) => [c.id, c.count]), [["u2", 1], ["u3", 1]]);
  eq(r.removed, ["Ric Hochet", "Pizza"]);
  eq(L.removeSold(r.items, fin, Date.parse("2026-11-30T18:00:00Z"), r.applied).removed, []);
});

// ------------------------------------------------------------------ 0.3.0 : cohérence
test("exemplaire « à recharger » : ni vente ni défausse", () => {
  const row = { id: "u", cardId: "g", title: "Pizza", rarity: "R", tags: [], count: 1, avg: 10, stale: true };
  eq(L.planSales([row], { sellMode: "percent", sellPercent: 100, sellDuration: 60, excludedTags: [] }, 0).refused.length, 1);
  eq(L.planDiscard([row], { rarities: ["R"] }).length, 0);
  const r = L.removeSold([{ id: "u2", cardId: "g2", title: "X", rarity: "C", count: 3 }],
    [{ auctionId: "a", status: "settled_sold", cardId: "g2", rarity: "C", endedAt: "2026-11-30T20:00:00Z" }], 0);
  eq([r.items[0].count, r.items[0].stale], [2, true]);
});
test("recherche sans accents ni majuscules", () => {
  const col = [{ id: "a", cardId: "A", title: "Église Saint-Martin de Cousolre", rarity: "C", tags: [], count: 1 }];
  eq(L.rankCards(col, {}, { query: "eglise saint" }).length, 1);
});
test("jour local (et non UTC) pour les statistiques par jour", () => {
  const d = new Date(2026, 10, 30, 23, 30);   // 30/11 23:30 heure locale
  eq(L.localDay(d.toISOString()), "2026-11-30");
});

// ------------------------------------------------------------------ 0.4.0 : moins de requêtes, mise conseillée, stats
test("prix : une réponse /price-history → toutes les raretés + rareté demandée vide", () => {
  const e = Object.fromEntries(L.priceEntriesFromHistory(HISTORY, "g", "C", 1000));
  eq(Object.keys(e).sort(), ["g|C", "g|L", "g|UR"]);
  eq([e["g|L"].avg, e["g|C"].avg, e["g|UR"].period], [2710, null, "mois"]);
});
test("prix : cache de 7 jours pour une carte sans vente, 24 h sinon, ancien format rechargé", () => {
  const now = Date.parse("2026-12-01T00:00:00Z"), h = 3600e3;
  ok(L.isFresh({ avg: null, spanWeeks: null, fetchedAt: now - 100 * h }, 24, now), "sans vente : 100 h < 7 j");
  ok(!L.isFresh({ avg: 5, spanWeeks: 4.35, fetchedAt: now - 30 * h }, 24, now), "avec ventes : 30 h > 24 h");
  ok(!L.isFresh({ avg: 5, fetchedAt: now }, 24, now), "ancien format");
});
test("mise de départ : carte à une seule vente → score décroissant avec la mise", () => {
  const p = { avg: 50, count: 1, total: 1, spanWeeks: 4.35, min: 50, max: 50, period: "semaine" };
  ok(L.saleScore(p, 40).score > L.saleScore(p, 50).score && L.saleScore(p, 50).score > L.saleScore(p, 70).score, "score décroissant avec la mise");
});
test("collection locale : cartes d'un paquet ajoutées sans recharger le site", () => {
  const items = [{ id: "u1", cardId: "g1", title: "A", rarity: "C", count: 1, tags: [] }];
  const out = L.addPackToCollection(items, [{ id: "g1", rarity: "C", user_card_id: "x" }, { id: "g2", rarity: "R", user_card_id: "u2", wikipedia_title: "B" }]);
  eq(out.map((c) => [c.id, c.count]), [["u1", 2], ["u2", 1]]);
});
test("statistiques cumulées et rentabilité", () => {
  const agg = L.addToPullAgg(null, [{ at: "2026-11-30T10:00:00Z", rarity: "C" }, { at: "2026-11-30T11:00:00Z", rarity: "SR" }]);
  eq([agg.count, agg.total.C, agg.total.SR], [2, 1, 1]);
  eq(L.breakdownFromCounts({ C: 3, SR: 1 }), [{ r: "SR", n: 1, pct: 25 }, { r: "C", n: 3, pct: 75 }]);
  const pr = L.profitability([{ cardId: "g", rarity: "C", count: 2 }], { "g|C": { avg: 4 } }, [{ price: 6 }], [{ cardId: "g", rarity: "C" }]);
  eq([pr.value, pr.sales, pr.packValue], [8, 6, 20]);
});

test("règles : import validé (incomplètes rejetées) et fusion par étiquette", () => {
  const r = L.sanitizeRules({ rules: [{ tag: "localite", keywords: "hameau*, village*", where: "both" }, { tag: "", keywords: "x" }, { tag: "cosmos", keywords: "*volcan*", where: "zzz" }] });
  eq([r.rules.length, r.rejected, r.rules[1].where], [2, 1, "both"]);
  ok(L.sanitizeRules("n'importe quoi").invalid, "fichier non valable");
  const m = L.mergeRules([{ tag: "Localite", keywords: "hameau*" }, { tag: "jean", keywords: "jean" }], r.rules);
  eq(m.map((x) => [x.tag, x.keywords]), [["localite", "hameau*, village*"], ["jean", "jean"], ["cosmos", "*volcan*"]]);
});

// ------------------------------------------------------------------ 0.8.0 : ouverture au bon moment, souhaits en vente, évolution
test("ouverture au bon moment : 10 à 30 min avant la réserve pleine (1 paquet / 10 min, 10 max)", () => {
  const now = Date.parse("2026-11-30T21:00:00Z");
  const d = L.smartDelayMinutes(0, "2026-11-30T21:00:00Z", now, () => 0);      // plein à 22:40 → viser 22:30
  eq(d, 90);
  eq(L.smartDelayMinutes(0, "2026-11-30T21:00:00Z", now, () => 1), 70);       // viser 22:10
  eq(L.smartDelayMinutes(9, "2026-11-30T20:55:00Z", now, () => 0), 10);       // presque plein : jamais moins de 10 min
  eq(L.smartDelayMinutes(null, "x", now), null);
});
test("liste de souhaits en vente : notifications du site + détails, enchères terminées écartées", () => {
  const now = Date.parse("2026-11-30T22:30:00Z");
  const notifs = [
    { type: "marketplace_wishlist_listed", created_at: "2026-11-30T22:11:00Z", data: { auction_id: "a1", card_id: "g1", card_title: "Azur" } },
    { type: "marketplace_wishlist_listed", created_at: "2026-11-30T22:07:00Z", data: { auction_id: "a2", card_id: "g2", card_title: "Bêta" } },
    { type: "marketplace_auction_sold", data: { auction_id: "a3" } },
    { type: "marketplace_wishlist_listed", created_at: "2026-11-30T21:54:00Z", data: { auction_id: "a4", card_title: "Gamma" } },
  ];
  const details = { a1: { status: "active", endAt: "2026-11-30T23:00:00Z", base: 10, rarity: "R" }, a2: { status: "settled_sold", endAt: "2026-11-30T22:20:00Z" } };
  eq(L.wishlistOnSale(notifs, details, now).map((x) => [x.title, x.known]), [["Azur", true], ["Gamma", false]]);
});
test("évolution : un instantané par jour, ancien historique élagué", () => {
  let h = L.addDailySnapshot({}, "2026-11-29", { value: 5 });
  h = L.addDailySnapshot(h, "2026-11-30", { value: 7 });
  h = L.addDailySnapshot(h, "2026-11-30", { balance: 337 });
  eq(h["2026-11-30"], { value: 7, balance: 337 });
  eq(Object.keys(L.addDailySnapshot(h, "2026-12-01", { value: 1 }, 2)), ["2026-11-30", "2026-12-01"]);
});

test("enchères auto : mise minimale, décision, enchère suivante", () => {
  eq([L.minNextBid({ current_bid: null, base_amount: 5 }), L.minNextBid({ current_bid: 5 }), L.minNextBid({ current_bid: 100 }), L.minNextBid({ current_bid: 9 })], [5, 6, 111, 10]);   // 1.1*100 = 110.000…01 → 111, comme le code du site
  const now = Date.parse("2026-12-01T12:00:00Z");
  const a = (o) => ({ status: "active", seller_id: "vend", current_bid: null, current_bidder_id: null, base_amount: 5, end_at: "2026-12-01T12:00:20Z", ...o });
  eq(L.snipeDecision(a({ end_at: "2026-12-01T12:05:00Z" }), "moi", 20, 30000, now).action, "wait");
  eq(L.snipeDecision(a({}), "moi", 20, 30000, now), { action: "bid", amount: 5 });
  eq(L.snipeDecision(a({ current_bid: 5, current_bidder_id: "moi" }), "moi", 20, 30000, now).action, "lead");
  eq(L.snipeDecision(a({ current_bid: 19, current_bidder_id: "autre" }), "moi", 20, 30000, now), { action: "over-max", needed: 21 });
  eq(L.snipeDecision(a({ seller_id: "moi" }), "moi", 20, 30000, now).action, "own");
  eq(L.snipeDecision(a({ end_at: "2026-12-01T11:59:57Z", current_bid: 7, current_bidder_id: "moi" }), "moi", 20, 30000, now), { action: "ended", won: true, price: 7 });
  // Revue tierce 13/12 : 1 s après l'heure estimée, encore active pour le site → pas encore « terminée » (prolongation possible).
  eq(L.snipeDecision(a({ end_at: "2026-12-01T11:59:59Z", current_bid: 7, current_bidder_id: "moi" }), "moi", 20, 30000, now).action, "lead");
  eq(L.snipeDecision(a({ end_at: "2026-12-01T11:59:59Z", status: "settled_sold", winner_id: "moi", final_price: 7 }), "moi", 20, 30000, now), { action: "ended", won: true, price: 7 });
  const list = [a({ id: "x1", card_id: "c", snapshot_rarity: "C", end_at: "2026-12-01T13:00:00Z" }), a({ id: "x2", card_id: "c", snapshot_rarity: "C", end_at: "2026-12-01T12:30:00Z" }),
    a({ id: "x3", card_id: "c", snapshot_rarity: "R", end_at: "2026-12-01T12:10:00Z" }), a({ id: "x4", card_id: "c", snapshot_rarity: "C", end_at: "2026-12-01T12:20:00Z", current_bid: 50 })];
  eq(L.pickNextAuction(list, { cardId: "c", rarity: "C", max: 20, tried: [] }, "moi", now).id, "x2");
  eq(L.pickNextAuction(list, { cardId: "c", rarity: "C", max: 20, tried: ["x2"] }, "moi", now).id, "x1");
});

test("enchères auto : max en % du prix moyen", () => {
  eq(L.snipeMax({ max: 12 }, null), 12);
  eq(L.snipeMax({ max: 0, maxPct: 80 }, { avg: 10 }), 8);
  eq(L.snipeMax({ maxPct: 80 }, { avg: 1 }), 1);
  eq(L.snipeMax({ maxPct: 80 }, { avg: null }), null);
  eq(L.snipeMax({ maxPct: 80 }, null), null);
});
test("enchère auto : plafond en W en plus du %", () => {
  eq(L.snipeMax({ maxPct: 80, maxCap: 30 }, { avg: 100 }), 30);    // 80 W au % → plafonné à 30
  eq(L.snipeMax({ maxPct: 80, maxCap: 30 }, { avg: 20 }), 16);     // le % est plus bas : il s'applique
  eq(L.snipeMax({ maxPct: 80, maxCap: 0 }, { avg: 100 }), 80);     // 0 = sans plafond
  eq(L.snipeMax({ maxPct: 80, maxCap: 30 }, { avg: null }), null); // toujours rien sans prix moyen connu
});
test("mise refusée : vérification du site reconnue", () => {
  ok(L.isVerificationResponse({ code: "human_verification_required" }));
  ok(L.isVerificationResponse({ error: "Vérification anti-bot requise." }));
  ok(L.isVerificationResponse(null, "Vérification anti-bot requise. (HTTP 403, sans onglet)"));
  ok(!L.isVerificationResponse({ error: "Solde insuffisant" }, "Solde insuffisant (HTTP 400, sans onglet)"));
  ok(!L.isVerificationResponse({ error: "La mise minimale est de 12" }));
  eq(L.DEFAULT_SETTINGS.snipeBidMode, "request");
});
test("mise par clic : seulement l'enchère qui a demandé la vérification", () => {
  const st = { snipeBidMode: "request" };
  ok(L.bidsByClick({ auctionId: "a1", clickAuction: "a1" }, st), "l'enchère vérifiée passe au clic");
  ok(!L.bidsByClick({ auctionId: "a2", clickAuction: "a1" }, st), "l'enchère suivante (boucle) reste en requête");
  ok(!L.bidsByClick({ auctionId: "a3" }, st), "une autre enchère auto reste en requête");
  ok(L.bidsByClick({ auctionId: "a3" }, { snipeBidMode: "click" }), "réglage « toujours »");
});
test("enchère auto liste de souhaits : % sans limite", () => {
  eq(L.wishSnipeLimits({ wishSnipePct: 80, wishSnipeMaxW: 30 }), { maxPct: 80, maxCap: 30, max: 0 });
  eq(L.wishSnipeLimits({ wishSnipePct: 80, wishSnipeMaxW: 0 }), { maxPct: 80, maxCap: 0, max: 0 });
  eq(L.wishSnipeLimits({ wishSnipePct: 0, wishSnipeMaxW: 30 }), { maxPct: null, maxCap: 0, max: 30 });   // max fixe en W
  eq(L.wishSnipeLimits({ wishSnipePct: 0, wishSnipeMaxW: 0 }), null);                                   // aucune limite : refusé
  eq(L.wishSnipeLimits({}), { maxPct: 80, maxCap: 0, max: 0 });                                          // anciens réglages
});
test("enchères auto : budget du jour", () => {
  const now = Date.parse("2026-12-01T15:00:00");
  const T = "2026-12-01T12:00:00";
  const spend = [{ at: "2026-12-01T10:00:00", amount: 40 }, { at: "2026-11-30T10:00:00", amount: 500 }];
  const snipes = [{ id: "a", status: "active", lastBid: { amount: 30, at: T } },
    { id: "b", status: "stopped", lastBid: { amount: 9, at: T } },                    // annulée après une mise : toujours comptée
    { id: "c", status: "done", lastBid: { amount: 99, at: T, settled: true } },      // issue connue : comptée via spend si gagnée
    { id: "d", status: "active", lastBid: { amount: 77, at: "2026-11-30T12:00:00" } }];   // d'hier
  eq(L.budgetAllows(100, spend, snipes, "s", 21, now), { ok: true, committed: 79 });
  eq(L.budgetAllows(100, spend, snipes, "s", 22, now), { ok: false, committed: 79 });
  eq(L.budgetAllows(100, spend, snipes, "a", 51, now), { ok: true, committed: 49 });   // sa propre mise précédente est remboursée
  eq(L.budgetAllows(0, spend, snipes, "s", 1e6, now).ok, true);
});
test("progression de la collection", () => {
  const items = [{ cardId: "a", rarity: "C", count: 2, tags: ["x"] }, { cardId: "b", rarity: "C", count: 1, tags: [] }, { cardId: "c", rarity: "R", count: 1, tags: ["x"] }];
  const prices = { "a|C": { avg: 5 }, "c|R": { avg: null } };
  const p = L.collectionProgress(items, prices, [{ cardId: "a", rarity: "C", title: "A" }, { cardId: "d", rarity: "R", title: "D" }]);
  eq(p.byRarity.C, { distinct: 2, copies: 3, priced: 1, value: 10 });
  eq(p.byRarity.R, { distinct: 1, copies: 1, priced: 1, value: 0 });
  eq(p.byTag.x.distinct, 2); eq(p.byTag["(sans étiquette)"].copies, 1);
  eq([p.wish.total, p.wish.owned, p.wish.missing.map((m) => m.cardId)], [2, 1, ["d"]]);
});

test("pause de nuit : durée, horaire, objectif 115-119", () => {
  const now = new Date(2026, 11, 1, 20, 0).getTime();
  const lo = L.planNightPause(now, () => 0), hi = L.planNightPause(now, () => 0.9999);
  eq([lo.target, (lo.end - lo.start) / 60000, new Date(lo.start).getHours(), new Date(lo.start).getMinutes()], [115, 390, 23, 0]);
  eq([hi.target, (hi.end - hi.start) / 60000, new Date(hi.start).getHours(), new Date(hi.start).getMinutes()], [119, 350, 1, 30]);
  for (const T of [115, 117, 119]) { const D = 1440 - 10 * T + 100; eq(144 - (D - 100) / 10, T); }   // paquets / 24 h ≈ objectif
  const morning = new Date(2026, 11, 2, 9, 0).getTime();          // pause de la nuit passée finie : celle du soir
  ok(new Date(L.planNightPause(morning, () => 0).start).getDate() === 2, "pause du soir même");
});
test("pause de nuit et garde-fou 24 h : délai d'ouverture", () => {
  const now = Date.parse("2026-12-01T21:00:00Z");
  const plan = { start: now + 60 * 60000, end: now + 7 * 3600000, target: 117 };
  eq(L.adjustForLimits(30, { now, plan, rng: () => 0 }), { minutes: 30, mode: "" });
  eq(L.adjustForLimits(55, { now, plan, rng: () => 0 }), { minutes: 58, mode: "prenight" });      // vider la réserve juste avant
  eq(L.adjustForLimits(20, { now: plan.start - 5 * 60000, plan, rng: () => 0 }), { minutes: 366, mode: "night" });
  const times = Array.from({ length: 119 }, (_, i) => now - 23 * 3600000 + i * 60000);
  eq(L.adjustForLimits(10, { now, times, windowEnd: now + 60 * 60000 }), { minutes: 62, mode: "limit" });
  eq(L.adjustForLimits(10, { now, times }).mode, "");                                     // fenêtre du site inconnue : pas de blocage local
  // Fenêtre fixe du site : remise à zéro connue (retry_after) ; la suivante commence à la 1re ouverture après sa fin.
  const reset = Date.parse("2026-12-01T17:52:39Z");
  const pulls = ["2026-12-01T16:00:00Z", "2026-12-01T19:25:00Z", "2026-12-01T19:25:00Z", "2026-12-01T20:00:00Z"];
  eq(L.packsInWindow(pulls, now, reset).count, 2);
  eq(L.packsInWindow(pulls, now, null).count, 0);
  const later = Date.parse("2026-12-02T19:00:00Z");                                      // fenêtre finie le 02 à 17:52, nouvelle à la 1re ouverture suivante (aucune)
  eq(L.packsInWindow(pulls, later, reset).count, 0);
  const w = L.packsInWindow([...pulls, "2026-12-02T18:30:00Z", "2026-12-02T18:40:00Z"], later, reset);
  eq([w.count, new Date(w.start).toISOString()], [2, "2026-12-02T18:30:00.000Z"]);
});

test("limite des prix : 25 par minute glissante", () => {
  const now = 1_000_000;
  eq(L.rateWait([], now), 0);
  eq(L.rateWait(Array.from({ length: 24 }, (_, i) => now - i * 1000), now), 0);
  const full = Array.from({ length: 25 }, (_, i) => now - 50000 + i * 100);     // 25 dans la dernière minute, la plus ancienne il y a 50 s
  eq(L.rateWait(full, now), 10250);
  eq(L.rateWait(full.map((t) => t - 70000), now), 0);                           // toutes hors fenêtre
});

test("vente auto en boucle : choix des cartes et mises", () => {
  const it = (id, tags = [], starred = false) => ({ id: "u" + id, cardId: id, rarity: "R", tags, starred, title: id });
  const items = [it("a"), it("b", ["x"]), it("c", [], true), it("d"), it("e"), it("f")];
  const prices = { "a|R": { avg: 100 }, "b|R": { avg: 500 }, "c|R": { avg: 400 }, "d|R": { avg: 50 }, "e|R": { avg: 80 }, "f|R": { avg: null } };
  const loop = { startPct: 100, stepPct: 10, floorPct: 50 };
  const p = L.sellLoopPlan(items, prices, new Set(["e|R"]), loop, 5);
  eq(p.map((x) => [x.row.cardId, x.base]), [["a", 100], ["d", 50]]);        // b étiquetée, c favorite, e en vente, f sans prix
  eq(L.sellLoopPlan(items, prices, new Set(), loop, 1, { "a|R": { last: 100, n: 1 } })[0].base, 90);   // invendue : −10 %
  eq(L.sellLoopPlan(items, prices, new Set(), loop, 1, { "a|R": { last: 52, n: 5 } })[0].base, 50);    // palier mini
  eq(L.sellLoopPlan(items, prices, new Set(), { ...loop, stepPct: 0 }, 1, { "a|R": { last: 100, n: 1 } })[0].base, 100);   // non dégressif
  eq(L.sellLoopPlan(items, prices, new Set(), loop, 1, { "a|R": { last: 70, n: 2, sold: true } })[0].base, 70);          // vendue : même mise
  eq(L.sellLoopPlan(items, prices, new Set(), loop, 0), []);
});

test("étiquette automatique des Légendaires et délai de grâce de la vente en boucle", () => {
  const rules = L.effectiveTagRules({ tagRules: [{ tag: "cosmos", keywords: "volcan*", where: "both", enabled: true }], autoTagL: true, autoTagLName: "Légendaire" });
  const plan = L.planTagging([{ userCardId: "u1", title: "Napoléon", rarity: "L", tags: [] }, { userCardId: "u2", title: "Volcan", rarity: "C", tags: [] },
    { userCardId: "u3", title: "Volcan X", rarity: "L", tags: ["Légendaire"] }], rules);
  eq(plan.map((p) => [p.userCardId, p.tag]), [["u1", "Légendaire"], ["u2", "cosmos"], ["u3", "cosmos"]]);
  eq(L.effectiveTagRules({ tagRules: [], autoTagL: false }).length, 0);
  const now = Date.parse("2026-12-01T21:00:00Z");
  const items = [{ id: "a", cardId: "a", rarity: "R", tags: [], local: true, obtainedAt: "2026-12-01T20:59:00Z" }, { id: "b", cardId: "b", rarity: "R", tags: [], obtainedAt: "2026-12-01T20:50:00Z" }];
  const prices = { "a|R": { avg: 100 }, "b|R": { avg: 50 } };
  eq(L.sellLoopPlan(items, prices, new Set(), { startPct: 100, floorPct: 50 }, 5, {}, now).map((x) => x.row.id), ["b"]);
  eq(L.sellLoopPlan(items, prices, new Set(), { startPct: 100, floorPct: 50 }, 5, {}, now + 2 * 60000).map((x) => x.row.id), ["a", "b"]);   // après 2 min   // « a » tirée il y a 1 min
});

test("vente en boucle et pause de nuit : 6 h avant la pause, rien pendant", () => {
  const plan = { start: 1_000_000_000, end: 1_000_000_000 + 6 * 3600000 };
  eq(L.sellLoopDuration(10, plan, plan.start - 3600000), 10);
  eq(L.sellLoopDuration(10, plan, plan.start - 5 * 60000), 360);
  eq(L.sellLoopDuration(60, plan, plan.start - 30 * 60000), 360);
  eq(L.sellLoopDuration(10, plan, plan.start + 60000), null);
  eq(L.sellLoopDuration(10, plan, plan.end + 1), 10);
  eq(L.sellLoopDuration(10, null, 5), 10);
});

test("vente en boucle : étiquette « Non vendu »", () => {
  eq(L.sellLoopUnsold({ n: 4 }), null);
  eq(L.sellLoopUnsold({ n: 5 }), "5 tours sans acheteur");
  eq(L.sellLoopUnsold({ n: 2, atFloor: true, floorN: 1 }), "1 tour(s) invendu(s) au palier mini");
  eq(L.sellLoopUnsold({ n: 2, atFloor: true, floorN: 1 }, { floorTours: 2 }), null);           // réglé à 2 tours au palier
  eq(L.sellLoopUnsold({ n: 9, atFloor: true, floorN: 2 }, { unsoldTours: 0, floorTours: 0 }), null);   // 0 = jamais
  const one = [{ id: "a", cardId: "a", rarity: "R", tags: [] }];
  eq(L.sellLoopPlan(one, { "a|R": { avg: 100 } }, new Set(), { startPct: 100, stepPct: 10, floorPct: 50 }, 1, { "a|R": { last: 90, n: 0, sold: true } })[0].round, 1);   // après une vente : 1er tour
  const items = [{ id: "a", cardId: "a", rarity: "R", tags: [] }];
  const p = L.sellLoopPlan(items, { "a|R": { avg: 100 } }, new Set(), { startPct: 100, stepPct: 10, floorPct: 80 }, 1, { "a|R": { last: 85, n: 3 } });
  eq([p[0].base, p[0].floor, p[0].atFloor], [80, 80, true]);
  eq(L.sellLoopPlan(items, { "a|R": { avg: 100 } }, new Set(), { startPct: 100, stepPct: 10, floorPct: 80 }, 1, {})[0].atFloor, false);
});

test("vente en boucle : prix prudent sous 3 ventes", () => {
  const it = (id, r) => ({ id, cardId: id, rarity: r, tags: [] });
  const items = [it("juan", "C"), it("a", "C"), it("b", "C"), it("c", "C"), it("r", "R")];
  const prices = { "juan|C": { avg: 5502, total: 1 }, "a|C": { avg: 50, total: 9 }, "b|C": { avg: 55, total: 4 }, "c|C": { avg: 70, total: 3 }, "r|R": { avg: 80, total: 1 } };
  const loop = { startPct: 100, stepPct: 5, floorPct: 80 };
  const p = L.sellLoopPlan(items, prices, new Set(), loop, 5);
  const j = p.find((x) => x.row.id === "juan");
  eq([j.base, j.floor, j.prudent, j.realAvg, j.sales], [110, 88, true, 5502, 1]);       // médiane C = 55 → 2 × 55
  eq(p.find((x) => x.row.id === "r").base, 80);                                         // aucune R fiable : prix moyen gardé
  eq(p.map((x) => x.row.id), ["juan", "r", "c", "b", "a"]);
  eq(L.sellLoopPlan(items, prices, new Set(), { ...loop, minSales: 0 }, 1)[0].base, 5502);   // seuil 0 = désactivé
});

test("règles d'étiquettes : mots exclus (« -mot »)", () => {
  const rules = [{ tag: "mer", keywords: "*mer*, -amer, -merci", where: "title", enabled: true }];
  const t = (title) => L.matchTagRules({ title }, rules).map((m) => m.tag);
  eq(t("Mer Noire"), ["mer"]);
  eq(t("Jean Mermoz"), ["mer"]);
  eq(t("Amer Picon"), []);
  eq(t("Merci Jacques"), []);
  eq(t("Merci la mer"), ["mer"]);                       // « mer » reste après le retrait de « merci »
  eq(L.matchTagRules({ title: "Hippodrome de Vincennes" }, [{ tag: "x", keywords: "*drome*, -*podrome", where: "title" }]).length, 0);
  eq(L.matchTagRules({ title: "Saint Jean Baptiste" }, [{ tag: "x", keywords: "jean, -saint jean", where: "title" }]).length, 0);
});

test("ouverture bloquée : libération de l'état (04/12)", () => {
  const m = 60000, now = 1e12;
  eq(L.runIsStale(null, false, now), false);
  eq(L.runIsStale(now - 30e3, false, now), false);        // tout juste commencée : on attend
  eq(L.runIsStale(now - 8 * m, false, now), true);        // orpheline (extension rechargée) : libérée dès 1 min (cas du 04/12)
  eq(L.runIsStale(now - 11 * m, true, now), false);       // en cours ici : délai maximal pas encore atteint
  eq(L.runIsStale(now - 16 * m, true, now), true);        // au-delà de 15 min : libérée dans tous les cas
  eq(L.runIsStale(now - 7 * 3600e3, false, now), true);   // cas réel : figée 7 h
});

test("enchères gagnées : lecture et exemplaire reçu (05/12)", () => {
  const json = { selling: [], history: [], won: [
    { id: "a1", status: "settled_sold", card: { id: "c1", wikipedia_title: "Collybie radicante", rarity: "PC" }, snapshot_rarity: "PC", final_price: 6, settled_at: "2026-12-01T18:32:26.008Z", owned: true },
    { id: "a2", status: "active", card: { id: "c2" } },
    { id: "a3", status: "settled_sold", card: { id: "c3", wikipedia_title: "Gabrielle Russier" }, snapshot_rarity: "UR", final_price: 4, settled_at: "2026-12-01T17:54:51Z", owned: false }] };
  const w = L.parseMyAuctions(json).won;
  eq(w.map((x) => [x.auctionId, x.rarity, x.price, x.owned]), [["a1", "PC", 6, true], ["a3", "UR", 4, false]]);
  const rec = (id, cardId, rarity, obtainedAt, count = 1) => ({ id, cardId, rarity, obtainedAt, count });
  eq(L.pickWonCopy([rec("x", "c1", "PC", "2026-12-01T18:32:26.000Z")], w[0]).copy.id, "x");
  eq(L.pickWonCopy([rec("x", "c1", "PC", "2026-11-20T10:00:00Z")], w[0]), null);                      // ancien exemplaire seul : rien
  eq(L.pickWonCopy([rec("x", "c1", "PC", "2026-11-20T10:00:00Z", 2)], w[0]).fallback, true);         // regroupé : repli
  eq(L.pickWonCopy([rec("x", "c1", "C", "2026-12-01T18:32:26Z")], w[0]), null);                      // autre rareté
});

// Manifest compatible Chrome ET Firefox : les deux clés de fond, un identifiant Firefox, Firefox ≥ 128 (monde MAIN).
const MANIFEST = await fetch("../extension/manifest.json", { cache: "no-store" }).then((r) => r.json()).catch(() => null);
test("manifest : Chrome (service worker module) — Firefox retiré en 0.61.0", () => {
  ok(MANIFEST, "manifest illisible");
  eq(MANIFEST.background.service_worker, "background.js", "Chrome :");
  eq(MANIFEST.background.type, "module");
});

// Firefox (0.27.1) : Promise.reject(...) renvoyé dans un .then() de fetch masque l'erreur réelle dans un content script
// (« non-unwrappable cross-compartment wrapper ») ; content.js ne doit plus utiliser ce motif.
const CONTENT_SRC = await fetch("../extension/content.js", { cache: "no-store" }).then((r) => r.text()).catch(() => "");
// Transfert du compte (13/12) : export complet, état d'exécution neutralisé, fichier étranger refusé.
test("transfert : export puis import à l'identique, onglets et tâche en cours neutralisés", () => {
  const storage = { settings: { autoOpen: true }, myUserId: "u-1", snipes: [{ id: "s1" }], log: [{ at: "x" }],
                    state: { paused: true, nextOpenAt: "2026-12-13T10:00:00Z", snipeTabId: 42, pullsTabId: 7, running: "open", job: { k: 1 } } };
  const tables = { pulls: [{ seq: 3, at: "a" }], prices: { "c|L": { avg: 10 } }, summaries: { c: "texte" } };
  const f = JSON.parse(JSON.stringify(T.buildTransfer(storage, tables, "9.9.9", new Date("2026-12-13T00:00:00Z"))));
  const r = T.readTransfer(f);
  ok(!r.error, r.error);
  eq(r.storage.settings, storage.settings); eq(r.storage.snipes, storage.snipes); eq(r.storage.myUserId, "u-1");
  eq(r.storage.state, { paused: true, nextOpenAt: "2026-12-13T10:00:00Z", running: null, job: null });
  eq(r.idb, tables);
  eq([r.summary.pulls, r.summary.prices, r.summary.snipes, r.summary.myUserId], [1, 1, 1, "u-1"]);
  ok(T.readTransfer({ app: "WikiMasters Assistant", storage: {}, pulls: [] }).error, "une sauvegarde simple n'est pas un transfert");
  eq(T.readTransfer({ app: "WikiMasters Assistant", storage: {}, pulls: [] }).legacy, true, "ancienne sauvegarde non reconnue :");
  ok(!T.readTransfer(f).legacy, "transfert pris pour une ancienne sauvegarde");
  ok(T.readTransfer({ ...f, format: 2 }).error, "format inconnu accepté");
  ok(T.readTransfer(null).error, "fichier vide accepté");
});
// Revue du 13/12 (partie pages) : mode avec onglet aussi tracé, saisie de la popup préservée, téléchargements libérés.
const BG_SRC = await fetch("../extension/background.js", { cache: "no-store" }).then((r) => r.text()).catch(() => "");
const POPUP_SRC = await fetch("../extension/popup.js", { cache: "no-store" }).then((r) => r.text()).catch(() => "");
const DASH_SRC = await fetch("../extension/dashboard.js", { cache: "no-store" }).then((r) => r.text()).catch(() => "");
const DASH_HTML = await fetch("../extension/dashboard.html", { cache: "no-store" }).then((r) => r.text()).catch(() => "");
test("revue 13/12 : lectures ratées tracées aussi avec onglet, saisie popup préservée, URL libérées", () => {
  ok(/pollFail/.test(CONTENT_SRC) && /"poll-error"/.test(CONTENT_SRC), "content.js : échecs de lecture non tracés");
  ok(!/sleep\(3000\); continue; \}\s*\/\/ lenteur passagère/.test(CONTENT_SRC), "content.js : ancien nouvel essai silencieux");
  for (const id of ["minMinutes", "maxMinutes", "snipeBudget", "wishSnipePct", "wishSnipeLeadSec", "wishSnipeMaxW"])
    ok(new RegExp(`setVal\\([^)]*${id}`).test(POPUP_SRC), `popup.js : ${id} réécrit sans setVal`);
  eq((DASH_SRC.match(/URL\.createObjectURL/g) || []).length, 1, "dashboard.js : createObjectURL");
  eq((DASH_SRC.match(/revokeObjectURL/g) || []).length, 1, "dashboard.js : revokeObjectURL");
});
// Revue tierce du 13/12 : identifiant du compte jamais déduit d'un clic, garde-fous en source.
test("revue tierce 13/12 : identifiant du compte, onglets occupés, une fin par enchère, commandes du site limitées", () => {
  ok(/wma-whoami/.test(CONTENT_SRC) && /sessionUserId/.test(CONTENT_SRC), "content.js : identifiant du compte non lu dans la session");
  ok(!/bidderId: a\.current_bidder_id/.test(CONTENT_SRC), "content.js : identifiant déduit d'une mise constatée");
  ok(!/myId = c\.bidderId/.test(BG_SRC), "background.js : identifiant appris d'un clic");
  ok(/myId: await checkMyId\(\)/.test(BG_SRC), "directStart sans vérification de l'identifiant");
  ok(/busyTabs\.has\(t\.id\)/.test(BG_SRC) && /bidTabs\.values\(\)/.test(BG_SRC), "reloadSiteTabs recharge les onglets occupés");
  ok(/snipeEnding\.has\(endKey\)/.test(BG_SRC), "fin d'enchère traitée plusieurs fois");
  ok(/SITE_TAB_CMDS\.has\(msg\.cmd\)/.test(BG_SRC), "commandes sensibles acceptées depuis le site");
  ok(/if \(openPacksBusy\)/.test(BG_SRC) && /if \(liveBusy\)/.test(CONTENT_SRC), "deux ouvertures simultanées possibles");
  // Toutes les commandes envoyées par content.js doivent rester autorisées depuis le site.
  const sent = [...new Set([...CONTENT_SRC.matchAll(/cmd: "([a-zA-Z]+)"/g)].map((m) => m[1]))];
  const allowed = (BG_SRC.match(/SITE_TAB_CMDS = new Set\(\[([^\]]*)\]/) || [])[1] || "";
  for (const c of sent) ok(allowed.includes(`"${c}"`), `commande ${c} de content.js bloquée`);
});
test("transfert : tirages invalides écartés à l'import", () => {
  const f = T.buildTransfer({}, { pulls: [{ seq: 1, at: "a" }, { seq: -2, at: "b" }, { at: 5 }, { at: "c" }] }, "1");
  eq(T.readTransfer(JSON.parse(JSON.stringify(f))).idb.pulls, [{ seq: 1, at: "a" }, { at: "c" }]);
});
// Enchère auto (0.27.2) : une lecture ratée de l'enchère n'est plus silencieuse et n'attend plus 15 s + 3 s près de la fin.
test("enchère auto : lectures ratées notées au Journal, essais rapides près de la fin", () => {
  ok(BG_SRC.length > 1000, "background.js illisible");
  ok(/kind === "poll-error"\) return log\("warn"/.test(BG_SRC), "échec de lecture non noté au Journal");
  ok(/nearEnd\(\) \? 4000 : 15000/.test(BG_SRC) && /nearEnd\(\) \? 700 : 3000/.test(BG_SRC), "délais courts près de la fin absents");
  ok(!/sleep\(3000\); continue; \}\s*\/\/ lenteur passagère/.test(BG_SRC), "ancien nouvel essai silencieux encore présent");
});
// Revue du 13/12 (partie A) : garde-fous du service worker vérifiés sur le source.
test("revue 13/12 : page de mise gardée, souhaits sous verrou, alarme d'ouverture sans rejet perdu", () => {
  ok(/if \(mine \|\| !directRuns\.has\(o\.sid\)\) closeBidTab\(o\.sid\)/.test(BG_SRC), "une ancienne surveillance ferme la page de mise de la nouvelle");
  ok(/withLock\("wishSales", \(\) => refreshWishSalesNow\(force\)\)/.test(BG_SRC), "liste de souhaits relue deux fois en même temps");
  ok(/openPacks\("alarm"\)\.catch\(/.test(BG_SRC), "rejet de l'ouverture automatique non intercepté");
});
test("content.js : pas de Promise.reject dans les requêtes (Firefox)", () => {
  ok(CONTENT_SRC.length > 1000, "content.js illisible");
  ok(!/Promise\.reject\(/.test(CONTENT_SRC), "Promise.reject( trouvé dans content.js");
});

// 0.49.1 (19/12) : aucune lecture de fond pour HubMasters pendant la pause de nuit.
test("0.49.1 : pas de requête pendant la pause de nuit", () => {
  ok(/async function nightPauseNow\(\)/.test(BG_SRC), "contrôle absent");
  const bodyOf = (f) => { const a = BG_SRC.indexOf(`async function ${f}(`); return a < 0 ? "" : BG_SRC.slice(a, BG_SRC.indexOf("\nasync function ", a + 10)); };
  for (const f of ["balanceForHub", "friendsForHub", "sendWishlistToHub", "contactsTick"]) ok(/nightPauseNow\(\)/.test(bodyOf(f)), `${f} lit le site pendant la pause de nuit`);
  // 0.49.2 : alertes du marché et achats de la liste de souhaits continuent la nuit.
  for (const f of ["alertTick", "refreshWishSalesNow", "wishAutoSnipe", "runSnipe"]) ok(bodyOf(f) && !/nightPauseNow\(\)|nightPlan/.test(bodyOf(f)), `${f} arrêté pendant la pause de nuit`);
});

// 0.49.0 (19/12) : liste de souhaits de référence → étiquette de collection du compte, mot-clé « souhait ».
test("0.49.0 : liste de souhaits de référence", () => {
  eq(L.ruleTagOf({ tagRules: [{ tag: "cap", keywords: "a" }, { tag: "cap", keywords: "b" }, { tag: "x", keywords: "c" }, { tag: "Légendaire", rarity: "L" }] }), "cap");
  eq(L.ruleTagOf({ tagRules: [{ tag: "cap", keywords: "a", enabled: false }] }), null);
  const rules = L.effectiveTagRules({ tagRules: [{ tag: "cap", keywords: "*tikal*", where: "title", enabled: true }], autoTagL: false });
  const wish = { keys: new Set(["w1|C"]), tag: "cap", kw: "souhait" };
  const kept = new Set([L.normText("Tikal")]);
  const cards = [{ userCardId: "a", cardId: "w1", title: "Tikal", rarity: "C", tags: [] }, { userCardId: "b", cardId: "z2", title: "Tikal", rarity: "R", tags: [] }];
  eq(L.planTagging(cards, rules, kept, wish).map((p) => [p.userCardId, p.tag, p.keyword]), [["a", "cap", "souhait"]], "souhait prioritaire sur titre gardé, une seule étiquette :");
  ok(/planTagging\(pulled, rules, kept, wish\)/.test(BG_SRC) && /cardId: c\.id, title: c\.wikipedia_title/.test(BG_SRC), "ouverture sans liste de souhaits");
  ok(/keyword: \(action === "add" && \(c\.kw \|\| opts\.keyword\)\) \|\| "récap du PC"/.test(BG_SRC), "mot-clé « souhait » non noté pour une demande du hub");   // 0.68.1 : mot-clé par carte d'abord
  ok(/if \(res\.wishReq === true\) sendWishlistToHub\(\)/.test(BG_SRC), "liste de souhaits non envoyée au hub");
});

// 0.48.0 (19/12) : lecture des contacts pilotée par HubMasters (tout est gardé dans le hub).
test("0.48.0 : contacts pilotés par le hub", () => {
  ok(!/contactsState: all/.test(BG_SRC), "cartes ou avancement encore gardés dans l'extension");
  ok(/cursor: \{ rIdx, page \}, done: done && !stop/.test(BG_SRC), "avancement non renvoyé au hub");
  ok(/let \{ rIdx, page \} = job;/.test(BG_SRC) && /job\.full \|\| extra \? null : \(job\.marks \|\| \{\}\)\[r\]/.test(BG_SRC), "consigne du hub non suivie (avancement, repères)");
  ok(!/contactsState/.test(BG_SRC), "ancienne clé encore citée (0.70.0 : migration retirée)");
  ok(/const wait = soft && n < 3 \? 3 : 30;/.test(BG_SRC) && /soft = res\.status >= 500/.test(BG_SRC), "erreur passagère du site (5xx) : pause de 30 min au lieu de 3");
});

// 0.47.0 (19/12) : cartes gardées (titre déjà gardé → pas d'étiquette auto de mots-clés, sauf L) ; lecture des contacts.
test("0.47.0 : titre déjà gardé et lecture des contacts", () => {
  const rules = L.effectiveTagRules({ tagRules: [{ tag: "inca", keywords: "*empire inca*", where: "title", enabled: true }], autoTagL: true, autoTagLName: "Légendaire" });
  const kept = new Set([L.normText("Empire inca")]);
  const cards = [{ userCardId: "a", title: "Empire inca", rarity: "R", tags: [] }, { userCardId: "b", title: "Empire inca", rarity: "L", tags: [] },
    { userCardId: "c", title: "Empire inca d'Orient", rarity: "C", tags: [] }];
  eq(L.planTagging(cards, rules, kept).map((p) => [p.userCardId, p.tag]), [["b", "inca"], ["b", "Légendaire"], ["c", "inca"]], "titre gardé (R) sans étiquette, L toujours :");
  eq(L.planTagging(cards, rules).length, 4, "sans liste : comme avant");
  const list = [{ id: "u1", obtained_at: "2026-12-19T10:00:00Z", tags: [{ name: "amis" }], card: { wikipedia_title: "Pétra", rarity: "L" }, is_shiny: true },
    { id: "u2", obtained_at: "2026-12-18T10:00:00Z", tags: [], card: { wikipedia_title: "Sans", rarity: "L" } },
    { id: "u3", obtained_at: "2026-12-10T10:00:00Z", tags: [{ name: "x" }], card: { wikipedia_title: "Vieux", rarity: "L" } }];
  const full = L.contactPage(list, null);
  eq(full.items.map((x) => x.t), ["Pétra", "Vieux"], "seulement les étiquetées :");
  eq([full.newest, full.end], ["2026-12-19T10:00:00Z", true]);
  const inc = L.contactPage(list, "2026-12-18T10:00:00Z");
  eq([inc.items.map((x) => x.t), inc.reachedMark], [["Pétra"], true], "nouvelles seulement :");
  eq(L.SITE_RARITY_ORDER, ["L", "UR", "SR", "R", "PC", "C"]);
  // 0.49.3 (20/12) : une page de plus par rareté après la 1re carte connue, lue sans repère.
  eq(L.contactStep({ reachedMark: false, end: false }, false), { next: "page", extra: false }, "page sans carte connue :");
  eq(L.contactStep({ reachedMark: true, end: false }, false), { next: "page", extra: true }, "carte connue → page de sécurité :");
  eq(L.contactStep({ reachedMark: false, end: false }, true), { next: "rarity", extra: false }, "après la page de sécurité :");
  eq(L.contactStep({ reachedMark: true, end: true }, false), { next: "rarity", extra: false }, "dernière page :");
  ok(/contactPage\(j\.collection, job\.full \|\| extra \? null/.test(BG_SRC) && /rIdx, page, extra \}/.test(BG_SRC), "page de sécurité lue avec repère ou non gardée");
  ok(/CONTACT_PAGES_PER_TICK = 10;/.test(BG_SRC) && /await priceSlot\(\);\s*\/\/ 0\.48\.2/.test(BG_SRC), "lecture des contacts hors du compteur de requêtes");
  ok(/job\.full \? `\$\{SITE\}\/api\/profile\/\$\{encodeURIComponent\(job\.u\)\}\/collection\?page=\$\{page\}`/.test(BG_SRC), "lecture complète encore filtrée par rareté (lente, 504)");
  ok(/contactsPauseUntil: Date\.now\(\) \+ wait \* 60000/.test(BG_SRC), "pas de pause sur vérification / 429");
  ok(/planTagging\(pulled, rules, kept[,)]/.test(BG_SRC) && /rules, keptTitles[,)]/.test(DASH_SRC), "règle non appliquée (ouverture ou aperçu)");
});

// 0.46.0 (19/12) : codes d'erreur expliqués dans les journaux ; sans baisse, une invendue repart à la mise de départ.
test("0.46.0 : erreurs expliquées, retour à la mise de départ", () => {
  eq(L.explainHttp("Relecture des enchères : Enchères : erreur 429"), "Relecture des enchères : Enchères : erreur 429 (trop de requêtes, le site freine)");
  eq(L.explainHttp("Prix indisponible (429)"), "Prix indisponible (429 : trop de requêtes, le site freine)");
  eq(L.explainHttp("Ouverture en direct (alarm) : 1 paquet(s), statut server_error — Réponse du site 500"), "Ouverture en direct (alarm) : 1 paquet(s), statut server_error — Réponse du site 500 (erreur interne du site)");
  eq(L.explainHttp("Ouverture refusée par le site : 429 null"), "Ouverture refusée par le site : 429 (trop de requêtes, le site freine) null");
  eq(L.explainHttp("notifications : HTTP 403"), "notifications : HTTP 403 (accès refusé ou vérification)");
  eq(L.explainHttp("« Lanterne » mise en vente 429 W (prix moyen 404 W, tour 1)"), "« Lanterne » mise en vente 429 W (prix moyen 404 W, tour 1)", "montant pris pour un code :");
  eq(L.explainHttp("erreur 429 (trop de requêtes, le site freine)"), "erreur 429 (trop de requêtes, le site freine)", "expliqué deux fois :");
  ok(/message: explainHttp\(message\)/.test(BG_SRC), "journal non expliqué");
  const one = [{ id: "a", cardId: "a", rarity: "C", tags: [] }];
  eq(L.sellLoopPlan(one, { "a|C": { avg: 73 } }, new Set(), { startPct: 100, stepPct: 0, floorPct: 50 }, 1, { "a|C": { last: 65, n: 2 } })[0].base, 73, "invendue baissée avant la 0.44 :");
  eq(L.sellLoopPlan(one, { "a|C": { avg: 73 } }, new Set(), { startPct: 100, stepPct: 0, floorPct: 50 }, 1, { "a|C": { last: 80, n: 0, sold: true } })[0].base, 80, "après une vente :");
});

// 0.45.0 (19/12) : solde de W envoyé au hub (choix du compte qui achète une alerte).
test("0.45.0 : solde envoyé au hub", () => {
  ok(/async function balanceForHub\(\)/.test(BG_SRC) && /Date\.now\(\) - cur\.at < every/.test(BG_SRC), "solde relu trop souvent");
  ok(/\/api\/wikibidous`, \{ credentials: "include"/.test(BG_SRC), "lecture du solde absente");
  ok(/post\("\/api\/bridge\/poll", \{[^\n]*snipeOk: true,[^\n]*\.\.\.\(bal \? \{ bal \} : \{\}\)/.test(BG_SRC), "solde non envoyé au hub");
  const f = BG_SRC.slice(BG_SRC.indexOf("async function balanceForHub()"), BG_SRC.indexOf("async function recapPoll()"));
  ok(/s0\.paused && \/v\[ée\]rification/.test(f), "lecture du solde pendant une vérification du site");
});

// 0.44.0 (19/12) : boucle sans baisse automatique, abandon selon la rareté ; enchères auto à 11 s ; enchère auto demandée par le hub.
test("0.44.0 : abandon selon la rareté, 11 s, enchère auto depuis le hub", () => {
  eq(L.SELL_LOOP_TOURS_BY_RARITY, { C: 2, PC: 2, R: 3, SR: 3, UR: 5, L: 5 });
  const loop = { toursByRarity: L.SELL_LOOP_TOURS_BY_RARITY, floorTours: 1 };
  eq(L.sellLoopUnsold({ n: 2 }, loop, "C"), "2 tours sans acheteur", "C après 2 tours :");
  eq(L.sellLoopUnsold({ n: 2 }, loop, "UR"), null, "UR encore en jeu au 2e tour :");
  eq(L.sellLoopUnsold({ n: 5 }, loop, "L"), "5 tours sans acheteur");
  eq(L.sellLoopUnsold({ n: 3 }, { unsoldTours: 5 }, "C"), null, "ancienne campagne sans réglage par rareté :");
  ok(/sellLoopUnsold\(ch, loop, f\.rarity\)/.test(BG_SRC), "rareté non transmise");
  eq(L.DEFAULT_SETTINGS.wishSnipeLeadSec, 11);
  ok(/data-lead type="number" min="3" value="11"/.test(CONTENT_SRC), "panneau : 11 s par défaut");
  ok(/const SNIPE_LEAD_DEFAULT_MS = 11000;/.test(BG_SRC), "moment par défaut ≠ 11 s");
  ok(!/migrate044/.test(BG_SRC), "migration 0.44.0 retirée en 0.70.0 (faite sur tous les comptes)");
  ok(/leadMs: SNIPE_LEAD_DEFAULT_MS(\}\);|,)/.test(BG_SRC) && /post\("\/api\/bridge\/snipe"/.test(BG_SRC), "enchère auto du hub non traitée");
  ok(/id="loopStep" min="0" max="90" value="0"/.test(DASH_HTML) && /id="loopToursLow"/.test(DASH_HTML), "écran : baisse 0 % et tours par rareté");
  // Sans baisse : même mise à chaque tour (plan de la boucle).
  const one = [{ id: "a", cardId: "a", rarity: "C", tags: [] }];
  eq(L.sellLoopPlan(one, { "a|C": { avg: 100 } }, new Set(), { startPct: 100, stepPct: 0, floorPct: 50 }, 1, { "a|C": { last: 100, n: 1 } })[0].base, 100);
});

// 0.43.0 (19/12, relecture indépendante) : alertes fiables (renvoi, course de réglage, pause), libellé « = », réglages sous verrou.
test("0.43.0 : correctifs de la relecture", () => {
  ok(/alertPending: sent \? \[\] : pending/.test(BG_SRC), "alerte perdue si le hub ne répond pas");
  ok(/const changed = !cfgNow \|\| cfgNow\.rev !== cfg\.rev;/.test(BG_SRC) && /if \(fresh\.length && !changed\)/.test(BG_SRC), "course réglage / lecture");
  ok(/s0\.paused && \/v\[ée\]rification/.test(BG_SRC), "lecture du marché pendant une pause pour vérification");
  ok(/br\.ok === false && Date\.now\(\) - \(br\.at \|\| 0\) > 10 \* 60000/.test(BG_SRC), "lecture du marché sans hub");
  ok(/const after = await mutate\("settings"/.test(BG_SRC), "réglages écrits hors verrou");
  eq(L.alertRuleLabel({ q: "Venise", mode: "plus", exact: true }), "= Venise (L+)");
  eq(L.alertRuleLabel({ q: "Venise", mode: "plus" }), "Venise (L+)");
  eq(L.alertRuleLabel({ q: "", mode: "both" }), "toutes les L / L+");
});

// 0.42.0 (19/12) : vente en boucle plus claire (4 réglages principaux, avancés repliés, exemple chiffré).
test("0.42.0 : vente en boucle simplifiée", () => {
  const html = DASH_HTML;
  ok(html.length > 1000, "tableau de bord non lu");
  for (const id of ["loopHours", "loopDuration", "loopStart", "loopFloor", "loopStep", "loopToursLow", "loopToursMid", "loopToursHigh", "loopFloorTours", "loopMinSales", "loopPrudentMult", "loopGo", "loopStop", "loopInfo", "loopExample"]) ok(html.includes(`id="${id}"`), `champ ${id} absent`);
  const adv = html.slice(html.indexOf("⚙ Réglages avancés"));
  ok(adv.indexOf('id="loopStep"') > 0 && adv.indexOf('id="loopPrudentMult"') > 0 && html.indexOf('id="loopStart"') < html.indexOf("⚙ Réglages avancés"), "réglages avancés mal rangés");
  ok(!/la plus chère/.test(html.slice(html.indexOf("🔁 Vente auto en boucle"), html.indexOf("⚙ Réglages avancés"))), "explication périmée (« la plus chère »)");
  ok(/function loopExample\(\)/.test(DASH_SRC) && /\$\(id\)\.addEventListener\("input", loopExample\)/.test(DASH_SRC), "exemple chiffré absent");
});

// 0.39.0 (18/12) : option « Mot-clé d'origine sur les cartes » (Affichage sur le site), indépendante des prix.
test("0.39.0 : option d'affichage du mot-clé", () => {
  eq(L.DEFAULT_SETTINGS.showSiteKeywords, true);
  ok(/showSiteKeywords: \$\("showSiteKeywords"\)\.checked/.test(POPUP_SRC) && /"showSiteKeywords", "openTiming"/.test(POPUP_SRC), "option non enregistrée par le popup");
  ok(/let kw = showKw && !hideKw \? kwIdx\.get/.test(CONTENT_SRC), "mot-clé du bas de carte affiché malgré l'option");
  ok(!/tradeKw\(/.test(CONTENT_SRC), "mot-clé encore posé sur la liste des échanges (retiré en 0.76.1)");
  ok(/if \(!showKw\) document\.querySelectorAll\(`\[data-wma-kw="\$\{INST\}"\]`\)\.forEach\(\(b\) => b\.remove\(\)\)/.test(CONTENT_SRC), "mots-clés déjà affichés non retirés");
  ok(!/if \(!showPrices\) \{ document\.querySelectorAll\(`\[data-wma-price="\$\{INST\}"\],\[data-wma-kw/.test(CONTENT_SRC), "prix et mot-clé encore liés");
});

// 0.38.0 (18/12) : vente en boucle par score décroissant sans prix suspects ; alertes légendaires (compte choisi dans le hub).
test("0.38.0 / 0.42.1 : vente en boucle par gain espéré, prix suspects écartés", () => {
  const rule = { over: { C: 100 }, mult: 3, maxTotal: 3, multRecent: 10, maxRecent: 2 };
  ok(L.isSuspect({ avg: 173832, count: 1, total: 2 }, "C", rule), "C vendue une fois 173 832 W non suspecte");
  ok(!L.isSuspect({ avg: 250, count: 1, total: 2 }, "C", rule), "2,5 × le seuil : pas suspect");
  ok(L.isSuspect({ avg: 1500, count: 1, total: 40 }, "C", rule), "15 × le seuil avec 1 vente récente : suspect");
  ok(!L.isSuspect({ avg: 1500, count: 5, total: 40 }, "C", rule), "15 × le seuil avec 5 ventes récentes : pas suspect");
  ok(!L.isSuspect({ avg: 173832, count: 1 }, "C", null), "sans règle du hub : jamais suspect");
  const it = (id) => ({ id: "u" + id, cardId: id, rarity: "C", tags: [], title: id });
  const items = [it("cher"), it("liquide"), it("gonfle"), it("lent")];
  const prices = { "cher|C": { avg: 90, count: 1, total: 2, spanWeeks: 8, min: 90, max: 90, period: "semaine" },
    "liquide|C": { avg: 40, count: 20, total: 300, spanWeeks: 8, min: 20, max: 60, period: "semaine" },
    "gonfle|C": { avg: 173832, count: 1, total: 2, spanWeeks: 8, min: 173832, max: 173832, period: "semaine" },
    "lent|C": { avg: 60, count: 1, total: 4, spanWeeks: 8, min: 50, max: 70, period: "semaine" } };
  const plan = L.sellLoopPlan(items, prices, new Set(), { startPct: 100, floorPct: 50, minSales: 0, suspect: rule }, 3);
  // 0.42.1 : ordre par gain espéré (score / 100 × mise), suspect écarté.
  ok(!plan.some((x) => x.row.cardId === "gonfle"), "prix suspect mis en vente");
  ok(plan.every((x, i) => i === 0 || (plan[i - 1].expected ?? -1) >= (x.expected ?? -1)), "gains espérés non décroissants");
  ok(plan.every((x) => x.expected === Math.round((x.score / 100) * x.base * 10) / 10), "gain espéré ≠ score × mise");
  // Une carte chère moins liquide passe devant une carte bon marché très liquide si elle rapporte plus en moyenne.
  const it2 = [it("bonmarche"), it("chere")];
  const p2 = { "bonmarche|C": { avg: 10, count: 30, total: 400, spanWeeks: 8, min: 5, max: 15, period: "semaine" },
    "chere|C": { avg: 400, count: 3, total: 40, spanWeeks: 8, min: 300, max: 500, period: "semaine" } };
  eq(L.sellLoopPlan(it2, p2, new Set(), { startPct: 100, floorPct: 50, minSales: 0 }, 2).map((x) => x.row.cardId), ["chere", "bonmarche"], "gain espéré :");
  eq(L.sellLoopPlan(items, prices, new Set(), { startPct: 100, floorPct: 50, minSales: 0, suspect: rule }, 1).length, 1, "une seule place :");
  ok((BG_SRC.match(/suspect: await suspectRuleNow\(\)/g) || []).length === 2, "règle des suspects non transmise à la boucle");
  // Hors ligne (sans HubMasters) : règle calculée sur les prix du compte, mêmes seuils que le hub.
  const pr = {}; for (let i = 1; i <= 100; i++) pr[`c${i}|C`] = { avg: i };
  pr["big|C"] = { avg: 173832, count: 1, total: 2 };
  const loc = L.suspectRuleFrom(pr);
  eq(loc.over.C, 100); ok(L.isSuspect(pr["big|C"], "C", loc), "hors ligne : prix gonflé non repéré");
  ok(/if \(hub && br && br\.ok\) return hub;/.test(BG_SRC) && /suspectRuleFrom\(await db\.getAll\("prices"\)\)/.test(BG_SRC), "pas de repli hors ligne");
});

test("0.38.0 : alertes légendaires", () => {
  const A = (id, title, shiny, extra = {}) => ({ id, status: "active", snapshot_rarity: "L", is_shiny: shiny, card: { rarity: "L", wikipedia_title: title, is_shiny: shiny }, ...extra });
  const auctions = [A("1", "Kylian Mbappé", false), A("2", "Kylian Mbappé", true), A("3", "Pétra", true), A("4", "Paris", false), A("5", "Kylian Mbappé", true, { status: "settled_sold" })];
  eq(L.matchAlerts(auctions, [{ q: "mbappe", mode: "plus" }]).map((x) => x.auction.id), ["2"], "L+ seulement, sans accent ni majuscule :");
  eq(L.matchAlerts(auctions, [{ q: "Mbappé", mode: "leg" }]).map((x) => x.auction.id), ["1"], "L non brillante seulement :");
  eq(L.matchAlerts(auctions, [{ q: "mbappé", mode: "both" }]).map((x) => x.auction.id), ["1", "2"], "les deux (enchère terminée ignorée) :");
  eq(L.matchAlerts(auctions, [{ q: "", mode: "plus" }]).map((x) => x.auction.id), ["2", "3"], "toutes les L+ :");
  // 0.40.0 : titre exact — « Venise » ne prend plus « Carnaval de Venise ».
  const T = [A("7", "Venise", true), A("8", "Carnaval de Venise", true)];
  eq(L.matchAlerts(T, [{ q: "venise", mode: "plus", exact: true }]).map((x) => x.auction.id), ["7"], "titre exact :");
  eq(L.matchAlerts(T, [{ q: "venise", mode: "plus" }]).map((x) => x.auction.id), ["7", "8"], "contient :");
  ok(/mode: x\.mode, exact: !!x\.exact/.test(BG_SRC), "« titre exact » non reçu du hub");
  // 0.41.0 : carte exclue (titre exact, accents ignorés) jamais signalée, même visée par une règle.
  const G = [A("9", "Gaspard Monge", true), A("10", "Marc Gaspard", true)];
  eq(L.matchAlerts(G, [{ q: "gaspard", mode: "plus" }], ["Gaspard Monge"]).map((x) => x.auction.id), ["10"], "exclusion :");
  eq(L.matchAlerts(G, [{ q: "", mode: "plus" }], ["gaspard monge"]).map((x) => x.auction.id), ["10"], "exclusion sans majuscules :");
  ok(/matchAlerts\(fresh, cfg\.rules, cfg\.excludes \|\| \[\]\)/.test(BG_SRC), "exclusions non utilisées");
  eq(L.matchAlerts([A("6", "Rome", false, { snapshot_rarity: "R", card: { rarity: "R", wikipedia_title: "Rome" } })], [{ q: "", mode: "both" }]), [], "pas une L :");
  ok(/const ALERT_PERIOD_MIN = 0\.75;/.test(BG_SRC), "lecture plus fréquente que toutes les 45 s");
  ok(/isVerificationResponse\(j\) \|\| r\.status === 403 \|\| r\.status === 429\) \{\s*await set\(\{ alertPauseUntil: Date\.now\(\) \+ 15 \* 60000 \}\)/.test(BG_SRC), "pas de pause sur vérification");
  ok(/limit=50&sort=recent&rarity=L/.test(BG_SRC) && /page <= 3/.test(BG_SRC), "plus de 3 pages ou limite > 50");
  ok(/aRev, susRev[,}]/.test(BG_SRC), "révisions non envoyées au hub");
  ok(/alertCfg: cfg, alertSeen: \[\]/.test(BG_SRC), "liste changée : ventes en cours non recomparées");
  ok(/get\("alertCfg", null\)\.then\(\(c\) => syncAlertAlarm\(c\)\)/.test(BG_SRC), "alarme des alertes perdue après un rechargement");
});

// 0.37.0 (18/12) : score vente noté dans salesLog à chaque mise en vente (statistiques par tranche dans HubMasters 1.13.0).
test("0.37.0 / 0.43.0 : score vente et prix du marché notés à la mise en vente", () => {
  ok(/async function listingSnap\(cardId, rarity, base, known\)/.test(BG_SRC), "fonction absente");
  // 0.71.0 : remise en vente séparée retirée ; la vente en boucle note son score et son prix (vérifié plus haut)
  ok(/loop: true, score, mkt, round: p\.round \}/.test(BG_SRC), "vente en boucle sans score ni prix");
  ok(/\.\.\.\(await listingSnap\(it\.row\.cardId, it\.row\.rarity, body\.base_amount\)\)/.test(BG_SRC), "mise en vente manuelle sans score");
  const p = { avg: 100, count: 4, total: 20, spanWeeks: 8, min: 50, max: 200, period: "semaine" };
  ok(L.saleScore(p, 60).score > L.saleScore(p, 180).score, "une mise plus haute devrait baisser le score");
  eq(L.saleScore(null, 60), null);
});

// 0.36.3 (18/12, relecture indépendante) : pas de mot-clé repris d'une autre rareté ni d'un titre qui commence pareil.
test("0.36.3 : mot-clé exact (rareté unique, titre exact sauf « … »)", () => {
  ok(/lastAny\.has\(String\(c\.title\)\.trim\(\)\) && rarOf\.get\(String\(c\.title\)\.trim\(\)\)\.size === 1/.test(CONTENT_SRC), "repli sur une carte d'une autre rareté");
});

// 0.36.2 (17/12) : étiquette de règle remplacée à la main (« trade ») → le mot-clé reste sur la carte.
test("0.36.2 : mot-clé gardé quand l'étiquette de règle est remplacée à la main", () => {
  ok(/if \(!kws\.length && c\.tags\.some\(\(t\) => t !== "Non vendu"\) && lastAny\.has/.test(CONTENT_SRC), "mot-clé perdu après « random » → « trade »");
});

// 0.36.1 (17/12) : fenêtre d'échange sans identifiant des cartes de l'autre partie → mot-clé par titre + rareté.
test("0.36.1 : mot-clé par titre dans la fenêtre d'échange, version dans le popup", () => {
  ok(/kw = sharedByTitle\[keyOf\(lines\[1\], r\)\]/.test(CONTENT_SRC), "pas de repli par titre");
  ok(/byTitle\[k\] = v/.test(BG_SRC) && /sharedKw: \{ rev: [^}]*map, byTitle \}/.test(BG_SRC), "mots-clés par titre non gardés");
  ok(/if \(!onTrades && !meSpan && !\[\.\.\.document\.querySelectorAll\("span, p, h3, h4"\)\]\.some\(\(e\) => !e\.children\.length && \/\^En échange de\$\/i/.test(CONTENT_SRC), "fenêtre d'échange hors /trades non reconnue");
  ok(/\$\("ver"\)\.textContent = "v" \+ chrome\.runtime\.getManifest\(\)\.version/.test(POPUP_SRC), "version absente du popup");
});

// 0.36.0 (17/12) : pool de prix commun via HubMasters ; scripts réinjectés dans les onglets après un rechargement.
test("0.36.0 : pool de prix commun et réinjection après rechargement", () => {
  ok(/kwRev, pSync[,}]/.test(BG_SRC), "numéro du pool non envoyé au hub");
  ok(/const n = await importSharedPrices\(res\.prices\.map\);\s*await set\(\{ priceSync:/.test(BG_SRC), "numéro avancé sans import (ou avant)");
  ok(/!known\[k\] \|\| !\(known\[k\]\.fetchedAt >= v\.fetchedAt\)/.test(BG_SRC), "un prix plus ancien pourrait remplacer le plus récent");
  ok(/chrome\.runtime\.onInstalled\.addListener\(\(d\) => \{ if \(d\.reason === "update"/.test(BG_SRC) && /async function reinjectSiteTabs/.test(BG_SRC), "onglets ouverts non mis à jour après rechargement");
  ok(/wma-ping[\s\S]{0,80}continue;/.test(BG_SRC), "script réinjecté même dans un onglet déjà à jour");
});

// 0.35.0 (17/12) : mot-clé d'origine aussi sur les cartes de l'autre partie pendant un échange.
test("0.35.0 : mot-clé d'origine affiché sur la page Échanges", () => {
  ok(/\|\| inCompose \|\| \/\^\\\/collection\/\.test/.test(CONTENT_SRC), "fenêtre de composition exclue du mot-clé partagé");
  ok(/i\.snapshot_rarity \|\| \(i\.card && i\.card\.rarity\)[\s\S]{0,120}idx\.set\(keyOf\(n, ir\), cid\)/.test(CONTENT_SRC), "identifiants des cartes d'échange non appris");
});

// 0.28.1 (13/12) : l'ancienne « sauvegarde » sans prix a été prise pour le transfert ; un seul export complet reste.
test("0.28.1 : un seul export (complet), ancienne sauvegarde importable", () => {
  ok(!/backupExport/.test(DASH_SRC), "bouton d'ancienne sauvegarde encore présent");
  ok(/t\.legacy\) \{ \$\("transferMsg"\)\.textContent = "Ancienne sauvegarde partielle/.test(DASH_SRC) && !/restoreBackup/.test(DASH_SRC), "ancienne sauvegarde : message clair attendu (0.70.0)");
});
// 0.28.1 : copie orpheline de content.js : « Extension context invalidated » (erreur synchrone de sendMessage).
test("0.28.1 : content.js n'appelle sendMessage qu'à travers toBg", () => {
  eq((CONTENT_SRC.match(/chrome\.runtime\.sendMessage\(/g) || []).length, 1, "appels directs :");
  ok(/const toBg = \(m\) => \{ if \(!alive\(\)\) return Promise\.resolve\(null\); try \{/.test(CONTENT_SRC), "toBg sans garde");
});

// 0.28.2 (13/12) : écritures du service worker pendant un import (journal / returnedApplied revenus) ; 1er clic « Tableau » perdu.
test("0.28.2 : service worker gelé pendant l'import", () => {
  ok(/const set = \(obj\) => \(importing \? Promise\.resolve\(\)/.test(BG_SRC), "set() non gelé");
  ok(/importBegin: async \(\) => \{ importing = true;( colPending = false; clearTimeout\(colTimer\); colTimer = null;| colStore\.cancel\(\); await colStore\.idle\(\); colStore\.forget\(\);)? await chrome\.alarms\.clearAll\(\)/.test(BG_SRC), "importBegin absent");   // 0.79.0 : colStore
  ok(!/"importBegin"/.test((BG_SRC.match(/SITE_TAB_CMDS = new Set\(\[([^\]]*)\]/) || [])[1] || ""), "importBegin accessible depuis le site");
  const i = DASH_SRC.indexOf('send({ cmd: "importBegin" })'), c = DASH_SRC.indexOf("await chrome.storage.local.clear()");
  ok(i > 0 && c > i, "gel après l'écriture");
  ok(DASH_SRC.indexOf('send({ cmd: "importBegin" })') < DASH_SRC.indexOf("for (const st of IDB_STORES) await db.clear(st)"), "gel après le vidage de la base");
});
test("0.28.2 : la popup attend l'ouverture du tableau de bord avant de se fermer", () => {
  ok(/await Promise\.race\(\[send\(\{ cmd: "openDashboard"/.test(POPUP_SRC), "popup fermée sans attendre");
  ok(!/send\(\{ cmd: "openDashboard", tab: b\.dataset\.tab \}\); window\.close\(\)/.test(POPUP_SRC), "ancien code présent");
});

// 0.29.0 (16/12) : pont avec l'interface « WikiMasters Récap » du PC (demandes manuelles collection / prix).
test("0.29.0 : pont récap limité à ce PC et aux tâches connues", () => {
  ok(/const RECAP_URL = "http:\/\/127\.0\.0\.1:8090";/.test(BG_SRC), "adresse du récap hors de ce PC");
  ok(MANIFEST && MANIFEST.host_permissions.includes("http://127.0.0.1:8090/*"), "permission locale absente");
  eq(MANIFEST.host_permissions.filter((h) => !/wiki-masters\.com|127\.0\.0\.1:8090/.test(h)).length, 0, "autre hôte :");
  ok(/const RECAP_JOB_KINDS = new Set\(\["collection", "prices", "discard", "tags", "rules"(, "help")?(, "tradeSend", "tradeAccept")?(, "tradeReceive")?(, "fixedSale")?\]\)/.test(BG_SRC), "tâches acceptées");
  ok(/!RECAP_JOB_KINDS\.has\(cmd\.kind\)/.test(BG_SRC), "tâche non filtrée");
  ok(/if \(jobActive\) \{ await ack\("busy"/.test(BG_SRC), "pas de refus si une tâche tourne");
  ok(/chrome\.alarms\.create\(RECAP_ALARM, \{ periodInMinutes: 1 \}\)/.test(BG_SRC), "interrogation plus d'une fois par minute");
  ok(/only\.has\(c\.cardId\)/.test(BG_SRC), "prix : cartes attribuées non filtrées");
});
test("0.29.0 : prix partagés validés avant écriture", () => {
  const a = BG_SRC.indexOf("const PRICE_KEY_RE"), b = BG_SRC.indexOf("\n}\n", BG_SRC.indexOf("function sharedPriceOk"));
  const okFn = new Function(BG_SRC.slice(a, b + 2) + "\nreturn sharedPriceOk;")();
  const good = { avg: 10, count: 1, total: 2, spanWeeks: 3, min: 9, max: 11, period: "semaine", fetchedAt: Date.now() - 1000 };
  ok(okFn("5a5a5a5a-1b1b-4c4c-8d8d-0e0e0e0e0e0e|PC", good), "entrée valide refusée");
  ok(okFn("5a5a5a5a-1b1b-4c4c-8d8d-0e0e0e0e0e0e|UR", { ...good, avg: null, min: null, max: null, spanWeeks: null, period: null }), "carte sans vente refusée");
  ok(!okFn("5f12a044|X", good), "rareté inconnue acceptée");
  ok(!okFn("../../x|C", good), "clé invalide acceptée");
  ok(!okFn("5f12a044-2336|C", { ...good, fetchedAt: Date.now() + 3600e3 }), "date future acceptée");
  ok(!okFn("5f12a044-2336|C", { ...good, avg: "10" }), "texte à la place d'un nombre accepté");
  ok(!okFn("5f12a044-2336|C", { ...good, period: "x".repeat(50) }), "texte trop long accepté");
  ok(!okFn("5f12a044-2336|C", { ...good, fetchedAt: Date.now() - 40 * 86400000 }), "prix de plus de 30 jours accepté");
  ok(!okFn("5f12a044-2336|C", { ...good, avg: -5 }), "prix négatif accepté");
  ok(!okFn("5f12a044-2336|C", { ...good, min: 50 }), "bas > moyenne accepté");
  ok(!okFn("5f12a044-2336|C", { ...good, count: 1.5 }), "nombre de ventes non entier accepté");
  ok(/!known\[k\] \|\| !\(known\[k\]\.fetchedAt >= v\.fetchedAt\)/.test(BG_SRC), "un prix plus récent du compte serait écrasé");
});
test("0.29.0 (revue de charge) : prix arrêtés sur blocage du site, statut réel, refus en pause", () => {
  ok(/if \(e && e\.limit\) throw new Error\(`Prix arrêtés/.test(BG_SRC), "pas d'arrêt sur limite du site");
  ok(/if \(fails >= 3\) throw new Error/.test(BG_SRC), "pas d'arrêt après 3 échecs");
  ok(/return failure \? \{ status: "error", message: failure \}/.test(BG_SRC), "runJob renvoie toujours « done »");
  ok(/if \(st\.paused\) \{ await ack\("busy"/.test(BG_SRC), "demande lancée pendant une pause");
  ok(/blocked > Date\.now\(\)\) \{ await ack\("busy"/.test(BG_SRC), "prix lancés pendant un blocage");
  ok(/res\.cancel\.includes\(recapCurrent\)/.test(BG_SRC), "arrêt depuis le récap absent");
  ok(/post\("\/api\/bridge\/poll"/.test(BG_SRC) && !/fetch\(`\$\{RECAP_URL\}\/api\/bridge\/poll\?/.test(BG_SRC), "interrogation en GET (modifiable par n'importe quelle page)");
});

// 0.30.0 (16/12) : prix valables 7 jours ; défausse et étiquettes depuis le récap.
test("0.30.0 : prix valables 7 jours (réglage par défaut et ancienne valeur 24 h remplacée)", () => {
  const now = 1_000 * 86400e3, d = 86400e3;
  eq(L.DEFAULT_SETTINGS.priceMaxAgeHours, 168);
  ok(L.isFresh({ avg: 5, spanWeeks: 4, fetchedAt: now - 6 * d }, L.DEFAULT_SETTINGS.priceMaxAgeHours, now), "6 jours : encore valable");
  ok(!L.isFresh({ avg: 5, spanWeeks: 4, fetchedAt: now - 8 * d }, L.DEFAULT_SETTINGS.priceMaxAgeHours, now), "8 jours : à recharger");
  ok(L.isFresh({ avg: null, spanWeeks: null, fetchedAt: now - 6 * d }, 24, now), "sans vente : toujours 7 jours au moins");
  ok(!/priceMaxAgeHours === 24/.test(BG_SRC), "migration 24 h → 7 j retirée en 0.70.0 (faite partout)");
});
// Vérification locale d'une défausse demandée par le récap (fonction extraite du service worker, stockage simulé).
const recapDiscard = (() => {
  const a = BG_SRC.indexOf("const UUID_RE"), b = BG_SRC.indexOf("\n}\n", BG_SRC.indexOf("async function recapDiscardItems"));
  return (store) => new Function("settings", "get", "neverDiscard", BG_SRC.slice(a, b + 2) + "\nreturn recapDiscardItems;")(
    async () => ({ excludedTags: ["Garder"] }), async (k, f) => (k in store ? store[k] : f), L.neverDiscard);
})();
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const DISC_CASES = (async () => {
  const col = { items: [
    { id: U(1), cardId: "a", title: "Azur", rarity: "C", count: 4, tags: [], starred: false },
    { id: U(2), cardId: "b", title: "Bêta", rarity: "C", count: 3, tags: [], starred: true },
    { id: U(3), cardId: "c", title: "Gamma", rarity: "R", count: 2, tags: ["garder"], starred: false },
    { id: U(4), cardId: "d", title: "Delta", rarity: "C", count: 2, tags: [], starred: false, stale: true },
    { id: U(5), cardId: "e", title: "Epsilon", rarity: "SR", count: 2, tags: [], starred: false },
    { id: U(6), cardId: "f", title: "Zêta", rarity: "C", count: 1, tags: [], starred: false },
    { id: U(8), cardId: "g", title: "Êta", rarity: "L", count: 3, tags: [], starred: false, shiny: true },
    { id: U(9), cardId: "h", title: "Thêta", rarity: "L", count: 2, tags: [], starred: false } ] };
  const fn = recapDiscard({ collection: col, auctions: { items: [{ userCardId: U(5) }] } });
  return fn([{ id: U(1), wanted: 9, keep: 1 }, { id: U(1), wanted: 1, keep: 0 }, { id: U(2), wanted: 1, keep: 0 }, { id: U(3), wanted: 1, keep: 0 },
    { id: U(4), wanted: 1, keep: 0 }, { id: U(5), wanted: 1, keep: 0 }, { id: U(6), wanted: 1, keep: 1 }, { id: U(7), wanted: 1, keep: 0 },
    { id: "pas-un-uuid", wanted: 1, keep: 0 }, { id: U(1) }, { id: U(8), wanted: 1, keep: 0 }, { id: U(9), wanted: 1, keep: 1 }]);
})();
const DISC_RES = await DISC_CASES.catch((e) => ({ error: e.message }));
test("0.30.0 : défausse du récap — seules les lignes sûres passent, nombre ramené à (exemplaires − à garder)", () => {
  ok(!DISC_RES.error, DISC_RES.error);
  eq(DISC_RES.items.map((x) => [x.title, x.wanted, x.keep]), [["Azur", 3, 1]]);
  eq(DISC_RES.rejected, 11);   // 0.75.0 : + une L+ et une L (jamais défaussées)
});
test("0.30.0 : défausse du récap — arrêt possible, refus pendant ouverture / défausse / succès", () => {
  ok(/if \(await cancelled\(\)\) \{ stopped = "arrêtée à la demande"; return; \}   \/\/ récap/.test(BG_SRC), "pas d'arrêt entre deux lots");
  ok(/recapDiscardItems\(opts\.items\)/.test(BG_SRC), "lignes non revérifiées");
  ok(/st\.running && Date\.now\(\) - st\.running < 15 \* 60000\) \{ await ack\("busy"/.test(BG_SRC), "défausse pendant une ouverture");
  ok(/if \(st\.discarding \|\| st\.claiming\) \{ await ack\("busy"/.test(BG_SRC), "défausse pendant une autre défausse");
  ok(/cmd\.items\.length > 3000\) \{ await ack\("error"/.test(BG_SRC), "taille de la liste non bornée");
});
test("0.30.0 (relecture indépendante) : défausse sûre en cas d'échec et de concurrence", () => {
  const src = BG_SRC.slice(BG_SRC.indexOf("async function discardConfirm"), BG_SRC.indexOf("// ----", BG_SRC.indexOf("async function discardConfirm")));
  ok(/if \(discardActive\) throw new Error/.test(src), "deux défausses en même temps");
  ok(/\} finally \{\n\s+\/\/ Toujours exécuté/.test(src), "état non libéré après une erreur");
  ok(/\} finally \{\n\s+discardVerified\.clear\(\);\n\s+discardActive = false;/.test(src), "drapeau non libéré");
  ok(/await flushLog\(\);\n\s+await progress\(\);/.test(src), "journal écrit seulement à la fin");
  ok(/!ids\.has\(x\.id\)/.test(src), "même identifiant envoyé deux fois dans une passe");
  ok(/hits\.find\(\(c\) => c\.id === x\.id\)/.test(src), "relecture : mauvaise entrée possible");
  ok(/onSale\.has\(hit\.id\)/.test(src), "carte mise en vente entre deux passes non écartée");
  ok(/if \(w\.notFound \|\| w\.unknown\) return \[\{ \.\.\.c, stale: true \}\];/.test(src), "carte introuvable supprimée localement");
  ok(/if \(hooks\.verifyFirst\)/.test(src) && /verifyFirst: true/.test(BG_SRC), "pas de relecture avant la 1re passe (récap)");
  ok(/if \(s\.discarding && !discardActive\)/.test(BG_SRC), "défausse orpheline jamais libérée");
  ok(/if \(method !== "GET" && !\/Receiving end does not exist/.test(BG_SRC), "requête d'écriture renvoyée après une page changée");
  ok(/!busyTabs\.has\(t\.id\)/.test(BG_SRC), "l'ouverture des paquets peut prendre l'onglet d'une défausse");
  ok(/if \(discardActive\) return 0;/.test(BG_SRC), "vente en boucle pendant une défausse");
  ok(!/relistOne/.test(BG_SRC), "remise en vente séparée retirée en 0.71.0");
});
test("0.30.1 : identifiant du compte lu dans la session du site quand il manque (constaté sur deux comptes)", () => {
  const src = BG_SRC.slice(BG_SRC.indexOf("async function recapPoll"), BG_SRC.indexOf("const post =", BG_SRC.indexOf("async function recapPoll")));
  ok(/if \(!uid && Date\.now\(\) - recapWhoAt > 10 \* 60000\)/.test(src), "lecture non bornée ou absente");
  ok(/uid = await checkMyId\(\)/.test(src), "identifiant non lu dans la session");
  ok(!/api\(/.test(src), "requête au site pour l'identifiant");
});
test("0.30.0 : retrait d'étiquette limité à SES cartes, lignes réellement retirées comptées", () => {
  ok(/op === "removeTags"/.test(CONTENT_SRC), "opération absente");
  ok(/user_card_tags\?tag_id=eq\.\$\{args\.tagId\}&user_card_id=in\./.test(CONTENT_SRC), "filtre étiquette + exemplaires absent");
  ok(/Prefer: "return=representation"/.test(CONTENT_SRC.slice(CONTENT_SRC.indexOf('op === "removeTags"'))), "lignes retirées non renvoyées");
  ok(/\.slice\(0, 100\);\n\s+if \(!ids\.length \|\| !\/\^\[0-9a-f-\]\{36\}\$\/\.test\(String\(args\.tagId\)\)\)/.test(CONTENT_SRC), "identifiants non validés");
  ok(/gone\.has\(c\.id\) \? ok : missed/.test(BG_SRC), "retrait compté sans vérifier la réponse");
  ok(/refreshed >= 50/.test(BG_SRC), "relectures non bornées");
});

// 0.31.0 (16/12) : mot-clé de l'étiquetage auto affiché en bas des cartes du site.
const autoKw = (() => {
  const a = CONTENT_SRC.indexOf("function autoTagKeywords"), b = CONTENT_SRC.indexOf("\n  }\n", a);
  return new Function(CONTENT_SRC.slice(a, b + 4) + "\nreturn autoTagKeywords;")();
})();
test("0.31.0 : mot-clé de la règle pour les cartes qui portent encore l'étiquette", () => {
  const log = [
    { title: "Rome antique", tag: "Histoire", keyword: "*pirate*" },
    { title: "Rome antique", tag: "Ville", keyword: "*antique*" },
    { title: "Rome antique", tag: "Histoire", keyword: "*cesar*" },          // plus récent : gardé
    { title: "Paris", tag: "Non vendu", keyword: "4 tours sans acheteur" }, // vente en boucle : pas une règle
    { title: "Lyon", tag: "Butin", keyword: "enchère gagnée" },
    { title: "Nice", tag: "Argile", keyword: "récap du PC" },
    { title: "Metz", tag: "Est", keyword: "*metz*" },                       // étiquette retirée depuis
  ];
  const items = [
    { title: "Rome antique", rarity: "UR", tags: ["histoire", "Ville"] },
    { title: "Rome antique", rarity: "C", tags: [] },
    { title: "Paris", rarity: "C", tags: ["Non vendu"] }, { title: "Lyon", rarity: "R", tags: ["Butin"] },
    { title: "Nice", rarity: "C", tags: ["Argile"] }, { title: "Metz", rarity: "SR", tags: [] },
  ];
  const m = autoKw(log, items);
  eq([...m.entries()], [["Rome antique|UR", "*cesar* · *antique*"]]);
  ok(autoKw(null, null).size === 0, "données absentes");
  ok(/bottom:0;left:50%;transform:translateX\(-50%\)/.test(CONTENT_SRC), "pas collé au bas, centré");
  ok(/\[data-wma-kw="\$\{INST\}"\]/.test(CONTENT_SRC), "pastille non retirée quand l'affichage est coupé");
});

test("0.32.0 : rechargement demandé par le récap, seulement si rien n'est en cours", () => {
  const src = BG_SRC.slice(BG_SRC.indexOf("async function recapPoll"), BG_SRC.indexOf("// Annulation demandée dans le récap"));
  ok(/if \(res\.reload === true\) \{\n\s+const to = await diskVersionIfNewer\(\);\n\s+if \(to && await idleForReload\(\)\)/.test(src), "rechargement sans vérifier version ou activité");
  const idle = BG_SRC.slice(BG_SRC.indexOf("async function idleForReload"), BG_SRC.indexOf("async function selfReload"));
  for (const k of ["s.running", "claimActive", "directRuns.size", "jobActive", "discardActive", "recapCurrent", "importing", "snipes"]) ok(idle.includes(k), `non vérifié : ${k}`);
  ok(/async function nightUpdateCheck\(\) \{[\s\S]*?if \(!\(await idleForReload\(\)\)\) return;/.test(BG_SRC), "mise à jour de nuit sans vérification");
});

test("0.33.0 : mot-clé d'une carte reçue d'un autre compte (mémoire commune de HubMasters)", () => {
  ok(/running: recapCurrent, kwRev[,}]/.test(BG_SRC), "révision des mots-clés non envoyée");
  ok(/if \(PRICE_KEY_RE\.test\(k\) && typeof v === "string" && v\.length <= 200\) map\[k\] = v;/.test(BG_SRC), "mots-clés reçus non vérifiés");
  ok(/ownKeys\.has\(keyOf\(lines\[1\], r\)\) \|\| inCompose \|\| /.test(CONTENT_SRC), "mot-clé commun affiché hors Collection / composition d'un échange");
});

// 0.34.0 : règles d'étiquetage modifiées depuis HubMasters (fonction extraite, réglages simulés).
const RULES_RES = await (async () => {
  const a = BG_SRC.indexOf("async function recapRules"), b = BG_SRC.indexOf("\n}\n", a);
  let st = { tagRules: [{ tag: "brume", keywords: "*Viking*", where: "both", enabled: true }, { tag: "brume", keywords: "*Gaspard*", where: "title", enabled: true }] };
  const logs = [];
  const fn = new Function("mutate", "log", BG_SRC.slice(a, b + 2) + "\nreturn recapRules;")(async (_k, _f, up) => { st = await up(st); return st; }, async (l, m) => logs.push([l, m]));
  const r = await fn([
    { i: 0, expectTag: "brume", expectKeywords: "*Viking*", keywords: "*Viking*,*Skalde*", where: "desc", enabled: true, tag: "CORSAIRE" },
    { i: 1, expectTag: "brume", expectKeywords: "*Autre*", keywords: "*x*", where: "both", enabled: true },   // modifiée entre-temps
    { i: 5, expectTag: "brume", expectKeywords: "", keywords: "*y*", where: "both", enabled: true },          // n'existe pas
  ]);
  return { r, st, logs };
})().catch((e) => ({ error: e.message }));
test("0.34.0 : règles modifiées depuis HubMasters — nom d'étiquette intact, règle vérifiée", () => {
  ok(!RULES_RES.error, RULES_RES.error);
  eq(RULES_RES.st.tagRules[0], { tag: "brume", keywords: "*Viking*,*Skalde*", where: "desc", enabled: true });
  eq(RULES_RES.st.tagRules[1].keywords, "*Gaspard*", "règle modifiée entre-temps écrasée :");
  eq(RULES_RES.r.applied, 1);
  ok(/const RECAP_JOB_KINDS = new Set\(\["collection", "prices", "discard", "tags", "rules"(, "help")?(, "tradeSend", "tradeAccept")?(, "tradeReceive")?(, "fixedSale")?\]\)/.test(BG_SRC), "tâche non acceptée");
  ok(BG_SRC.indexOf('if (cmd.kind === "rules")') < BG_SRC.indexOf("if (jobActive) { await ack(\"busy\""), "règles refusées quand une tâche tourne");
});

test("0.50.0 : pont fiable, rechargement quotidien après la pause, mise à jour par le hub", () => {
  ok(/if \(recapCurrent === cmd\.id\) \{ await ack\("started"\); return; \}/.test(BG_SRC), "demande renvoyée relancée en double");
  ok(BG_SRC.indexOf("if (recapCurrent === cmd.id)") < BG_SRC.indexOf('if (jobActive) { await ack("busy"'), "demande renvoyée refusée « occupé »");
  ok(/for \(let i = 0; i < 3; i\+\+\) \{\s*try \{ if \(\(await post\("\/api\/bridge\/ack"/.test(BG_SRC), "accusé non réessayé");
  ok(/cmd\.shareSep/.test(BG_SRC) && /\/api\/bridge\/share/.test(BG_SRC), "part des prix pas demandée à part");
  ok(/running: recapCurrent/.test(BG_SRC), "tâche en cours non annoncée au hub");
  ok(/nextCollectionDue\(s\.dailyCollectionDue, s\.nightCollectionAt, lim\.plan\.end, now\)/.test(BG_SRC) && L.nextCollectionDue(0, 0, 10, 5, 0) === 10 + 600000, "rechargement pas après la pause");   // 0.67.1
  ok(!/lim\.plan\.start \+ \(2 \+ Math\.random\(\) \* 4\)/.test(BG_SRC), "rechargement encore au début de la pause");
  ok(/if \(await nightPauseNow\(\)\) return;\s*(if \(!\(await get\("collection"|const col = await get\("collection", null\);\s*if \(!col\) return;)/.test(BG_SRC), "rechargement possible pendant la pause");   // 0.77.0 : collection lue une fois
  ok(/const br = await get\("recapBridge", null\);\s*if \(br && br\.ok\) return;/.test(BG_SRC), "mise à jour de nuit malgré le hub");
  eq(L.DEFAULT_SETTINGS.nightCollection, true, "rechargement quotidien décoché par défaut :");
});

test("0.51.0 : compteur unique par compte (toutes les requêtes au site)", () => {
  const W = L.siteWait, now = 1000000;
  eq(W([], now), 0);
  // lectures de fond : au plus 20 / min (réserve de 5) et espacées de 3 s
  eq(W([now - 1000], now), 2000, "pas d'espacement :");
  const t20 = Array.from({ length: 20 }, (_, i) => now - 59000 + i * 100);
  ok(W(t20, now) > 0, "plus de 20 lectures de fond par minute");
  eq(W(t20, now, { prio: "high" }), 0, "alerte bloquée alors que la réserve est libre :");
  const t25 = Array.from({ length: 25 }, (_, i) => now - 59000 + i * 100);
  ok(W(t25, now, { prio: "high" }) > 0, "plus de 25 requêtes par minute");
  eq(W(t25, now, { prio: "critical" }), 0, "enchère auto retardée :");
  const t15 = Array.from({ length: 15 }, (_, i) => now - 59000 + i * 100);
  ok(W(t15, now, { reserve: L.SITE_RESERVE_WATCHER }) > 0, "réserve du compte qui surveille non appliquée");
  eq(L.SITE_RATE_LIMIT, 25);
  // tout passe par le compteur
  ok(/async function api\(tabId, method, path, body, prio = "low"\) \{[\s\S]{0,1600}?\n  await siteSlot\(prio\);   \/\/ 0\.51\.0/.test(BG_SRC), "api() hors compteur");
  const direct = BG_SRC.match(/^.*fetch\(`\$\{SITE\}.*$/gm) || [];
  const lines = BG_SRC.split("\n");
  for (const l of direct) {
    const i = lines.indexOf(l);
    ok(/siteSlot\(|priceSlot\(/.test(lines.slice(Math.max(0, i - 3), i).join("\n")), `requête directe hors compteur : ${l.trim().slice(0, 80)}`);
  }
  ok(/rpm: await siteRpm\(\)/.test(BG_SRC), "requêtes/min non envoyées au hub");
});
const CT_SRC = await fetch("../extension/content.js", { cache: "no-store" }).then((r) => r.text()).catch(() => "");
test("0.51.0 : content.js se lit sans erreur et compte ses requêtes", () => {
  try { new Function(CT_SRC); } catch (e) { ok(false, `content.js : ${e.message}`); }
  ok((CT_SRC.match(/type: "wma-price-seen"/g) || []).length >= 4, "requêtes de la page non comptées");
});

const DB_SRC = await fetch("../extension/lib/db.js", { cache: "no-store" }).then((r) => r.text()).catch(() => "");
const COLSTORE_SRC = await fetch("../extension/lib/colstore.js", { cache: "no-store" }).then((r) => r.text()).catch(() => "");
test("0.52.0 : moins d'écritures disque", () => {
  ok(/logBuf\.push\(/.test(BG_SRC) && /setTimeout\(\(\) => \{ logTimer = null; flushLog\(\); \}, 2000\)/.test(BG_SRC), "journal réécrit à chaque ligne");
  ok(/await flushLog\(\);[^\n]*\n(\s*await flushCollection\(\)\.catch\(\(\) => \{\}\);[^\n]*\n)?(\s*if \(syncDirty\.size\)[^\n]*\n)?\s*chrome\.runtime\.reload\(\);/.test(BG_SRC), "journal perdu au rechargement");   // 0.77.0 : + collection ; 0.78.0 : + envois en attente
  ok(/alertSeen: \[\.\.\.seenL, \.\.\.fresh\.map\(\(a\) => a\.id\)\]\.slice\(-600\)/.test(BG_SRC), "alertSeen trop long");
  ok(/async function tx\(storeName, mode, fn, durability = "relaxed"\)/.test(DB_SRC) && /d\.transaction\(storeName, mode, \{ durability \}\)/.test(DB_SRC), "transactions IndexedDB synchronisées");   // 0.79.0 : « strict » seulement pour la migration de la collection
  ok((DB_SRC.match(/"strict"/g) || []).length === 1 && /strict \? "strict" : "relaxed"/.test(DB_SRC), "écritures de la collection synchronisées (hors migration)");
});

test("0.53.0 : prix relevés envoyés au hub (pool en un exemplaire)", () => {
  ok(/await db\.putMany\("prices", entries\);\s*queuePricePush\(entries\)/.test(BG_SRC), "prix relevé non mis en boîte d'envoi");
  ok(/\.\.\.\(pPush \? \{ pPush \} : \{\}\)/.test(BG_SRC), "boîte d'envoi non envoyée au hub");
  ok(/res\.pPushOk === Object\.keys\(pPush\)\.length\) await pricePushDone\(pPush\)/.test(BG_SRC), "boîte vidée sans accusé du hub");
  ok(/pricePush\[k\]\.fetchedAt === v\.fetchedAt/.test(BG_SRC), "prix plus récent effacé avant d'être envoyé");
  ok(/let res, pPush = null;/.test(BG_SRC), "pPush non déclaré");
  const imp = BG_SRC.slice(BG_SRC.indexOf("async function importSharedPrices"), BG_SRC.indexOf("async function importSharedPrices") + 800);
  ok(!/queuePricePush/.test(imp), "prix reçus du hub renvoyés au hub");
});

test("0.54.0 : clés modifiées envoyées au hub", () => {
  // 0.77.0 : écriture par storeSet (copie en mémoire de la collection), toujours marquée après l'écriture
  ok(/const set = \(obj\) => \(importing \? Promise\.resolve\(\) : storeSet\(obj\)\.then\(\(\) => syncMark\(Object\.keys\(obj\)\)\)\);/.test(BG_SRC), "écriture non marquée");
  ok(/function storeSet\(obj\) \{\n  if \(!\("collection" in obj\)\) return chrome\.storage\.local\.set\(obj\);/.test(BG_SRC), "storeSet n'écrit pas dans chrome.storage");
  for (const k of ["collection", "state", "settings", "salesHistory", "salesLog", "tagLog", "discardLog", "dailyStats", "myUserId"])
    ok(new RegExp(`"${k}"`).test(BG_SRC.slice(BG_SRC.indexOf("const SYNC_KEYS"), BG_SRC.indexOf("const SYNC_KEYS") + 400)), `clé ${k} non envoyée`);
  ok(/syncPush\(post, res\.syncFull === true\)/.test(BG_SRC), "envoi complet demandé par le hub ignoré");
  ok(/if \(syncDirty\.get\(k\) === v\) syncDirty\.delete\(k\)/.test(BG_SRC), "clé réécrite pendant l'envoi perdue");
  ok(/chrome\.storage\.session\.get\(\["syncDirty", "syncSession"\]\)/.test(BG_SRC) && /ses\.syncDirty/.test(BG_SRC), "marques perdues à l'arrêt du service worker");   // 0.79.1 : lecture groupée
  ok(/if \(!syncDirty\.size \|\| importing\) return;/.test(BG_SRC), "envoi pendant un import");
  ok(/PRICE_PUSH_BATCH = 1500/.test(BG_SRC), "envoi de prix trop gros pour le contact");
});

test("0.55.0 : allègement seulement avec l'accord du hub", () => {
  const now = Date.parse("2026-12-20T12:00:00Z"), day = 86400000;
  const l = [{ at: new Date(now - 8 * day).toISOString() }, { at: new Date(now - 2 * day).toISOString() }, { x: 1 }];
  eq(L.keepRecent(l, "at", now - 7 * day).length, 2, "ligne récente ou sans date perdue :");
  eq(L.KEEP_DAYS, { log: 7, discardLog: 7, salesLog: 30, salesHistory: 30, soldLog: 30 });
  eq(L.TRIM_FIELD.salesHistory, "endedAt");
  eq(L.KEEP_PULLS_HOURS, 48);
  const st = L.pullStatsFromAgg({ total: { C: 3, R: 1 }, byDay: { "2026-12-19": { C: 2 }, "2026-12-20": { C: 1, R: 1 } }, count: 4 });
  eq([st.total, st.byRarity.C, st.byRarity.R, st.byDay["2026-12-20"]], [4, 3, 1, 2]);
  ok(/if \(res\.trimOk === true\) trimHistory\(\)/.test(BG_SRC), "allègement sans accord du hub");
  ok(/now - \(s\.trimAt \|\| 0\) < 20 \* 3600000\) return;/.test(BG_SRC), "allègement trop fréquent");
  ok(/if \(trimming \|\| importing \|\| jobActive \|\| discardActive/.test(BG_SRC), "allègement pendant une tâche");
  ok(/if \(col && Array\.isArray\(col\.items\) && col\.items\.length\)/.test(BG_SRC), "prix supprimés sans collection connue");
  ok(/wishRef/.test(BG_SRC.slice(BG_SRC.indexOf("async function trimHistory"), BG_SRC.indexOf("async function trimHistory") + 2500)), "souhaits non gardés");
});
test("0.55.0 : statistiques des tirages complètes malgré l'allègement", () => {
  ok(/pullStatsFromAgg\(data\.pullAgg\)/.test(DASH_SRC), "statistiques calculées sur 48 h seulement");
  // 0.77.0 (revue 23/12) : liste des clés tirée de storedData (même lecture au chargement et aux mises à jour).
  ok((/"salesHistory", "pullAgg"(, "fixedSales")?\]\)/.test(DASH_SRC) || /const STORE_KEYS = Object\.keys\(storedData\(\{\}\)\)/.test(DASH_SRC)) && /pullAgg: s\.pullAgg \|\| null/.test(DASH_SRC), "agrégat non chargé");
  ok(!/exportPulls/.test(DASH_SRC), "export CSV des tirages encore présent");
  try { new (Object.getPrototypeOf(async function () {}).constructor)(DASH_SRC.replace(/^import[\s\S]*?from "[^"]+";$/gm, "")); } catch (e) { ok(false, `dashboard.js : ${e.message}`); }
});

test("0.56.0 : aide au pool de prix partagé", () => {
  ok(/const RECAP_JOB_KINDS = new Set\(\[[^\]]*"help"[^\]]*\]\)/.test(BG_SRC), "lot du pool refusé");
  const h = BG_SRC.slice(BG_SRC.indexOf('} else if (kind === "help") {'), BG_SRC.indexOf('} else if (kind === "prices") {'));
  ok(/await queuePricePush\(entries\)/.test(h), "prix du lot non envoyés au hub");
  ok(/const own = entries\.filter\(\(\[k\]\) => mine\.has\(k\)\)/.test(h), "prix d'autres comptes gardés dans l'extension");
  ok(/automation_limit[\s\S]*throw new Error\(`Pool de prix : limite/.test(h), "limite du site ignorée pendant un lot");
  ok(!/sleep\(/.test(h), "espacement fixe en plus du compteur");
  ok(/\(cmd\.kind === "prices" \|\| cmd\.kind === "help"\) && blocked > Date\.now\(\)/.test(BG_SRC), "lot accepté pendant un blocage du site");
  ok(/\.slice\(0, 100\);\s*if \(!items\.length\) \{ await ack\("error", "lot invalide"\)/.test(BG_SRC), "lot non vérifié");
});

test("0.57.0 : sessions à la demande", () => {
  ok(/chrome\.runtime\.onStartup\.addListener\(\(\) => \{ schedule\(\{ keepPlanned: true \}\);/.test(BG_SRC), "ouverture prévue perdue au démarrage de Chrome");
  ok(/if \(opts\.keepPlanned && s\.nextOpenAt/.test(BG_SRC), "ouverture prévue ignorée");
  const r = BG_SRC.slice(BG_SRC.indexOf("async function stopReadiness"), BG_SRC.indexOf("async function stopReadiness") + 1600);
  ok(/20 \* 60000/.test(r) && /!x\.endAt \|\|/.test(r), "extinction possible près d'une enchère auto (ou en recherche)");
  ok(/jobActive \|\| discardActive \|\| recapCurrent/.test(r), "extinction pendant une tâche");
  ok(/s\.paused/.test(r), "extinction pendant une vérification du site");
  ok(/syncDirty\.size/.test(r) && /pricePush/.test(r), "extinction avec des envois au hub en attente");
  ok(/if \(res\.offerStop === true\)/.test(BG_SRC) && /\/api\/bridge\/stopready/.test(BG_SRC), "pas de réponse au hub");
  ok(/if \(res\.offerStop === true\) \{[\s\S]{0,400}await syncing;/.test(BG_SRC), "réponse avant la fin des envois au hub");
});

test("0.58.0 : « Mise conseillée » retirée (décision du 20/12) — réglage resté sur « advised » = 100 % du prix moyen", () => {
  ok(L.bestBid === undefined, "calcul de la mise conseillée encore présent");
  eq(L.startingBid(10, { sellMode: "advised" }, null), 10);
  eq(L.startingBid(10, { sellMode: "percent", sellPercent: 80 }, null), 8);
  ok(!/sellMode === "advised"/.test(BG_SRC), "migration 0.58.0 retirée en 0.70.0 (faite sur tous les comptes)");
  ok(!/advice/.test(DASH_SRC), "colonne « Mise conseillée » encore dans le tableau de bord");
  ok(/0\.58\.0 : « Ventes réc\. \/ tot\. » en une colonne/.test(DASH_SRC), "ventes non fusionnées");
});

test("0.59.0 : voir seulement les cartes d'une étiquette (ou d'une règle)", () => {
  const col = [{ id: "a", cardId: "a", title: "Tikal", rarity: "L", count: 1, tags: ["Antique"] }, { id: "b", cardId: "b", title: "Lune", rarity: "C", count: 1, tags: ["Non vendu"] },
    { id: "c", cardId: "c", title: "Ver", rarity: "C", count: 1, tags: [] }];
  eq(L.rankCards(col, {}, { onlyTag: "antique" }).map((r) => r.id), ["a"]);
  eq(L.rankCards(col, {}, { onlyTag: "non vendu", excludedTags: ["Non vendu"] }).map((r) => r.id), ["b"], "exclusion appliquée malgré le choix :");
  eq(L.rankCards(col, {}, { excludedTags: ["Non vendu"] }).map((r) => r.id).sort(), ["a", "c"]);
  ok(/👁 Voir ses cartes/.test(DASH_SRC) && /\$\("onlyTag"\)\.value = String\(r\.tag/.test(DASH_SRC), "bouton « Voir ses cartes » absent");
});

test("0.60.0 (décision du 20/12) : enchères du hub hors budget ; pas de budget par défaut", () => {
  eq(L.DEFAULT_SETTINGS.snipeBudget, 0);
  ok(/sn && \/\^hub\/\.test\(sn\.source \|\| ""\) \? \{ ok: true, committed: 0 \} : budgetAllows/.test(BG_SRC), "enchère du hub soumise au budget");
  ok(/source: x\.source === "hub-auto" \? "hub-auto" : "hub"/.test(BG_SRC), "origine hub non transmise");
  ok(/msg\.source === "hub" \|\| msg\.source === "hub-auto" \? msg\.source : "panel"/.test(BG_SRC), "origine du panneau confondue avec le hub");
  ok(!/Number\(st\.snipeBudget\) === 100/.test(BG_SRC), "migration du budget retirée en 0.70.0 (faite partout)");
});

test("0.61.0 (relecture finale) : sessions à la demande sûres, mise protégée, points 6 et 8, Firefox retiré", () => {
  ok(/if \(Array\.isArray\(res\.snipes\) && res\.snipes\.length\) \{ await post\("\/api\/bridge\/stopready", \{ ok: false/.test(BG_SRC), "extinction acceptée avec une enchère du hub dans la réponse");
  ok(/if \(auctionsBusy\) return \{ ok: false/.test(BG_SRC), "extinction pendant une remise en vente");
  ok(/Math\.abs\(Date\.parse\(x\.endAt\) - Date\.now\(\)\) < 3 \* 60000\)\) v = 24;/.test(BG_SRC), "lectures de fond pendant la dernière minute d'une enchère auto");
  ok(!/reloadSiteTabs\(true\)/.test(BG_SRC), "autres onglets encore rechargés");
  eq(L.DEFAULT_SETTINGS.reloadOtherTabs, false);
  ok(/=== "numbered" \? \(donorMin > 0 \? donorMin \* 60000 : 6 \* 3600000\) : 10 \* 60000/.test(BG_SRC), "solde relu toutes les 10 min sur un numéroté");   // 0.74.0 : 30 min pour un donneur
});
const MANI = await fetch("../extension/manifest.json", { cache: "no-store" }).then((r) => r.json()).catch(() => ({}));
test("0.61.0 : Chrome seulement (Firefox retiré, décision du 20/12)", () => {
  ok(!MANI.browser_specific_settings, "réglages Firefox encore présents");
  ok(MANI.background && MANI.background.service_worker && !MANI.background.scripts, "background.scripts (Firefox) encore présent");
});

test("0.62.0 (relecture neuve) : ventes cumulées stables malgré l'allègement ; carte en erreur sautée dans un lot du pool", () => {
  ok(/const sold = await soldTotalNow\(\);/.test(BG_SRC), "ventes cumulées calculées sur soldLog (30 j)");
  ok(/await soldTotalNow\(\);\s*\/\/ compteur initialisé AVANT l'ajout/.test(BG_SRC), "ventes comptées deux fois à l'initialisation");
  ok(/Math\.max\(fromLog, fromDaily\)/.test(BG_SRC), "total repris trop bas");
  const h = BG_SRC.slice(BG_SRC.indexOf('} else if (kind === "help") {'), BG_SRC.indexOf('} else if (kind === "prices") {'));
  ok(/\+\+fails >= 10/.test(h) && !/fails = 0;/.test(h), "lot du pool abandonné pour 3 cartes en erreur");
});

const HOOK_SRC = await fetch("../extension/hook.js", { cache: "no-store" }).then((r) => r.text()).catch(() => "");
test("0.63.0 : format des échanges et des préférences relevé sur une action faite à la main", () => {
  ok(/\/\^\\\/api\\\/\(trades\|settings\|preferences/.test(HOOK_SRC) || /api\\\/\(trades\|settings/.test(HOOK_SRC), "chemins relevés");
  ok(/pass\(word\)\?\|token\|secret/.test(HOOK_SRC), "corps avec mot de passe relevé");
  ok(/method !== "GET"/.test(HOOK_SRC), "lectures relevées aussi");
  ok(/mutate\("siteCalls", \[\]/.test(BG_SRC) && /\.slice\(-30\)/.test(BG_SRC), "relevés non bornés");
  try { new Function(HOOK_SRC); } catch (e) { ok(false, `hook.js : ${e.message}`); }
});

const CT2 = await fetch("../extension/content.js", { cache: "no-store" }).then((r) => r.text()).catch(() => "");
test("0.64.0 (demandes du 21/12) : son du site, politique de vente, cartes suspectes", () => {
  const items = [{ cardId: "0000000a", rarity: "C", tags: [] }, { cardId: "0000000b", rarity: "C", tags: [] }];
  const P = { avg: 50, count: 5, total: 20, spanWeeks: 4, min: 40, max: 60, period: "semaine", fetchedAt: Date.now() };
  const plan = L.sellLoopPlan(items, { "0000000a|C": P, "0000000b|C": P }, new Set(), { startPct: 100, floorPct: 50, unsellable: ["0000000a|C"] }, 5, {});
  eq(plan.map((x) => x.row.cardId), ["0000000b"], "carte suspecte remise en vente :");
  ok(/localStorage\.setItem\("wiki-masters-sound", "off"\)/.test(CT2) && /localStorage\.removeItem\("wiki-masters-sound"\)/.test(CT2), "son du site non réglé");
  ok(/async function applySellPolicy\(pol\)/.test(BG_SRC) && /sellPolicyRev/.test(BG_SRC), "politique de vente non appliquée");
  ok(/\.\.\.l, \.\.\.p, until:/.test(BG_SRC), "vente en cours remplacée (chaîne perdue)");
});

test("0.65.0 (demande du 21/12) : échange automatique — W ajoutés et contrôles", () => {
  const T = L.tradeAmount;
  eq([T(5000, 0), T(5000, 0.999), T(5050, 0.5)], [4000, 4900, 4500]);   // entre solde − 1 000 et le solde, par 100
  eq([T(8000, 0.999), T(12000, 0), T(12000, 0.999)], [7900, 7000, 8000], "plafond 8 000 / tirage 7 000–8 000 :");
  eq([T(50, 0.9), T(0, 0.5), T(null, 0.5)], [0, 0, 0]);
  for (let i = 0; i < 200; i++) { const b = Math.floor(Math.random() * 20000), v = T(b); ok(v % 100 === 0 && v <= Math.max(b, 0) && v <= 8000 && (b <= 8000 ? v >= Math.max(0, b - 1000) - 99 : v >= 7000), `solde ${b} → ${v}`); }
  const acc = BG_SRC.slice(BG_SRC.indexOf('} else if (kind === "tradeAccept") {'), BG_SRC.indexOf('} else if (kind === "help") {'));
  ok(/t\.initiator_id !== opts\.initiatorId \|\| Number\(t\.recipient_wikibidous \|\| 0\) !== 0/.test(acc), "échange accepté sans vérifier l'expéditeur ou les W demandés");
  ok(/\{ action: "accept" \}/.test(acc), "format d'acceptation");
  const snd = BG_SRC.slice(BG_SRC.indexOf('} else if (kind === "tradeSend") {'), BG_SRC.indexOf('} else if (kind === "tradeAccept") {'));
  ok(/recipient_wikibidous: 0/.test(snd) && /offered_by: opts\.recipientId/.test(snd) && /offered_by: opts\.myId/.test(snd), "format de création");
  ok(/!c\.starred && !onSale\.has\(g\.userCardId\)/.test(snd), "carte favorite ou en vente envoyée");
  ok(/blocage du site/.test(snd) && /blocage du site/.test(acc), "blocage non signalé au hub");
});

test("0.66.0 : plafond de requêtes plus bas pour un compte récent (donné par le hub)", () => {
  const t12 = Array.from({ length: 8 }, (_, i) => 1000000 - 50000 + i * 1000);
  ok(L.siteWait(t12, 1000000, { prio: "low", limit: 12, reserve: 4 }) > 0, "plus de 8 lectures de fond / min sur un compte récent");
  ok(/siteWait\(priceTimes, now, \{ prio, reserve, limit \}\)/.test(BG_SRC) && /set\(\{ siteRate: rate \}\)/.test(BG_SRC), "plafond du hub ignoré");
  // 0.66.1 : toute constante de logic.js utilisée dans background.js doit y être importée (SITE_RATE_LIMIT oubliée en 0.66.0)
  const imp = BG_SRC.slice(0, BG_SRC.indexOf('} from "./lib/logic.js"'));
  for (const k of Object.keys(L).filter((k) => /^[A-Z][A-Z0-9_]+$/.test(k))) if (new RegExp(`\\b${k}\\b`).test(BG_SRC.slice(imp.length))) ok(imp.includes(k), `${k} utilisée sans import`);
});

test("0.67.0 : toute route appelée par background.js est autorisée par content.js (POST /api/trades refusée en 0.65.0)", () => {
  const block = CONTENT_SRC.slice(CONTENT_SRC.indexOf("const ALLOWED = ["), CONTENT_SRC.indexOf("];", CONTENT_SRC.indexOf("const ALLOWED = [")));
  const allowed = [...block.matchAll(/method: "([A-Z]+)", re: (\/.+\/)\s*\}/g)].map((m) => ({ method: m[1], re: eval(m[2]) }));
  ok(allowed.length >= 15, "liste des routes non lue");
  const U = "0a1b2c3d-0000-4000-8000-00000000abcd";
  const calls = [...BG_SRC.matchAll(/api\(tabId, "([A-Z]+)", [`"](\/api\/[^`"]*)[`"]/g)].map((m) => [m[1], m[2].replace(/\$\{[^}]+\}/g, U)]);
  ok(calls.length >= 10, "appels au site non trouvés");
  for (const [m, p] of calls) if (!/\?/.test(p) || !p.includes(U)) ok(allowed.some((a) => a.method === m && a.re.test(p)), `route non autorisée : ${m} ${p}`);
  for (const [m, p] of [["POST", "/api/trades"], ["GET", "/api/trades?active=1"], ["PATCH", `/api/trades/${U}`]]) ok(allowed.some((a) => a.method === m && a.re.test(p)), `échange : ${m} ${p} refusée`);
});

test("0.67.1 : le rechargement quotidien de la collection n'est plus repoussé par l'ouverture de paquets du matin", () => {
  const H = 3600000, end1 = 100 * H, end2 = 124 * H;
  const due1 = L.nextCollectionDue(0, 0, end1, 90 * H, 0);
  ok(due1 === end1 + 10 * 60000, "1re échéance");
  ok(L.nextCollectionDue(due1, 0, end2, end1 + 60000, 0.5) === null, "ouverture juste après la pause : l'échéance du jour est gardée");
  ok(L.nextCollectionDue(due1, due1 + 1000, end2, end1 + H, 0) === end2 + 10 * 60000, "faite : échéance suivante");
  ok(L.nextCollectionDue(due1, 0, end2, due1 + 13 * H, 0) === end2 + 10 * 60000, "manquée depuis plus de 12 h : échéance suivante");
  ok(L.nextCollectionDue(end2 + 600000, 0, end2, end1 + H) === null, "déjà prévue pour cette pause");
  ok(/nextCollectionDue\(s\.dailyCollectionDue, s\.nightCollectionAt, lim\.plan\.end, now\)/.test(BG_SRC), "background.js n'utilise pas la règle");
});

test("0.67.2 : prix des cartes tirées en file gardée (perdus quand la session s'éteignait juste après l'ouverture)", () => {
  ok(/function queuePrices\(cards\) \{\s*addPullPrices\(cards\)\.then\(\(\) => drainPullPrices\(\)\)/.test(BG_SRC), "file encore en mémoire");
  ok(/mutate\("pullPriceTodo"/.test(BG_SRC) && /seedPullPrices\(\)\.then\(\(\) => drainPullPrices\(\)\)/.test(BG_SRC), "pas de reprise au démarrage");
  ok(/"prix des cartes tirées en cours"/.test(BG_SRC), "extinction possible avec des prix en file");
  ok(/a\.name === UPDATE_ALARM\) \{.*drainPullPrices\(\)/.test(BG_SRC), "pas de reprise périodique");
  ok(!/priceQueue/.test(BG_SRC), "ancienne file en mémoire restée");
});

test("0.68.0 : le receveur relit seulement les cartes reçues (pas toute sa collection) et pose l'étiquette de sa règle", () => {
  ok(/const recv = \(Array\.isArray\(t\.receive\)/.test(BG_SRC) && /receive: recv/.test(BG_SRC) && /tag: typeof t\.tag === "string"/.test(BG_SRC), "paramètres receive / tag non lus");   // 0.69.0 : liste lue une fois
  const i = BG_SRC.indexOf('} else if (kind === "tradeAccept")'), blk = BG_SRC.slice(i, BG_SRC.indexOf('} else if (kind === "help")', i));
  ok(/readReceivedCards\(tabId, rec\)/.test(blk) && !/page=\$\{page\}/.test(blk), "relecture complète de la collection dans l'acceptation");
  const rr = BG_SRC.slice(BG_SRC.indexOf("async function readReceivedCards"), BG_SRC.indexOf("async function recapTags"));
  ok(/\/api\/my-collection\?sort=rarity&page=0&stats=0&q=\$\{q\}/.test(rr) && /!known\.has\(c\.id\)/.test(rr), "un exemplaire déjà possédé pourrait être pris pour une carte reçue");
  ok(/kind === "tradeAccept" && opts\.tag && opts\.tradeFresh/.test(BG_SRC) && /\{ needsApp: true \}\)\.catch/.test(BG_SRC), "étiquetage hors d'un onglet de l'application");
  ok(/;tagged:\$\{n \? n\[1\] : 0\};tag:\$\{opts\.tag\}/.test(BG_SRC), "résultat non annoncé au hub");
  ok(!/withLock\("collection", \(\) => mutate\("collection"/.test(BG_SRC), "verrou pris deux fois (blocage)");
});

test("0.68.1 : la carte reçue garde son mot-clé d'origine (« Viking* »…) au lieu de « échange auto »", () => {
  ok(/keyword: \(action === "add" && \(c\.kw \|\| opts\.keyword\)\)/.test(BG_SRC), "mot-clé par carte ignoré dans le journal");
  ok(/kw: typeof x\.keyword === "string"/.test(BG_SRC) && /keyword: kwOf\.get\(/.test(BG_SRC), "mot-clé d'origine non transmis");
});

test("0.69.0 : le donneur relit les cartes reçues après l'échange (sans les étiqueter)", () => {
  ok(/RECAP_JOB_KINDS = new Set\([^)]*"tradeReceive"/.test(BG_SRC), "demande tradeReceive refusée");
  const i = BG_SRC.indexOf('} else if (kind === "tradeReceive")'), blk = BG_SRC.slice(i, BG_SRC.indexOf('} else if (kind === "help")', i));
  ok(i > 0 && /readReceivedCards\(tabId, rec\)/.test(blk) && !/recapTags|addTags/.test(blk), "cartes reçues non relues, ou étiquetées chez le donneur");
  ok(/async function readReceivedCards\(tabId, rec\)/.test(BG_SRC) && /!known\.has\(c\.id\)/.test(BG_SRC), "relecture partagée absente");
});

const MAN_0691 = await fetch("../extension/manifest.json", { cache: "no-store" }).then((r) => r.json()).catch(() => ({}));
test("0.69.1 : le code du service worker porte la version du manifeste (ancien script gardé par Chrome → rechargement)", () => {
  const man = MAN_0691;
  const m = /const BG_VERSION = "([\d.]+)";/.exec(BG_SRC);
  ok(m && m[1] === man.version, `BG_VERSION (${m && m[1]}) ≠ manifeste (${man.version}) : à mettre à jour à chaque version`);
  ok(/(chrome\.runtime\.reload\(\)|await reloadExtension\(\));\n\}\)\(\)\.catch/.test(BG_SRC) && /codeFixAt < 10 \* 60000/.test(BG_SRC), "rechargement sans garde anti-boucle");   // 0.78.0 : reloadExtension
});

test("0.69.2 : les cartes données par échange quittent la collection locale (donneur et receveur)", () => {
  ok(/async function removeFromCollection\(ids\)/.test(BG_SRC), "retrait absent");
  ok(/removeFromCollection\(\(t\.items \|\| \[\]\)\.filter\(\(i\) => i && i\.offered_by && i\.offered_by !== t\.initiator_id\)/.test(BG_SRC), "receveur : cartes données gardées");
  ok(/await removeFromCollection\(opts\.gave \|\| \[\]\)/.test(BG_SRC) && /gave: \(Array\.isArray\(t\.gave\)/.test(BG_SRC), "donneur : cartes données gardées");
});

test("0.69.3 : échange de toutes les cartes étiquetées — jusqu'à 40 cartes données et 120 contreparties acceptées", () => {
  ok(/id\.test\(String\(x\.cardId\)\)\)\.slice\(0, 130\);/.test(BG_SRC), "listes d'échange encore coupées à 40");
  ok(/\.slice\(0, 130\)\.map\(\(x\) => \(\{ cardId: x\.cardId/.test(BG_SRC), "cartes reçues coupées à 40");
});

test("0.69.4 : limites d'un échange — 100 cartes au total, 10 000 W", () => {
  ok(/> 100\) throw new Error\(`Échange : \$\{give\.length/.test(BG_SRC) && /if \(w > 10000\) throw/.test(BG_SRC), "limites du site non vérifiées avant l'envoi");
  ok(L.tradeAmount(999999, 0.999) <= 10000, "W au-delà de la limite du site");
});

test("0.69.5 : session à la demande — pas d'extinction tant que le rechargement du jour est à faire ; vérifié chaque minute", () => {
  ok(/why: "rechargement quotidien de la collection à faire"/.test(BG_SRC), "extinction avant le rechargement du jour");
  ok(/a\.name === RECAP_ALARM\) \{ recapPoll\(\)\.catch\(\(\) => \{\}\); nightCollectionRefresh\(\)/.test(BG_SRC), "rechargement du jour pas vérifié chaque minute");
  ok(/now - s\.dailyCollectionDue < 12 \* 3600000/.test(BG_SRC), "blocage sans limite de temps");
});

test("0.70.0 : vieilles migrations retirées (vérifiées faites sur tous les comptes)", () => {
  ok(!/dbMigrated|migrate044|"0\.48\.1"|sellMode === "advised"/.test(BG_SRC), "ancienne migration encore là");
});

test("0.71.0 : remise en vente des invendus « à la main » fusionnée dans la vente en boucle", () => {
  ok(!/relistAuto|relistStepPct|relistFloorPct|relistPrice/.test(BG_SRC + JSON.stringify(L.DEFAULT_SETTINGS)), "ancienne remise en vente encore là");
  ok(!/relistAuto/.test(DASH_SRC), "réglages encore dans le tableau de bord");
  ok(/Carte\(s\) rendue\(s\) relue\(s\) \(nouvel identifiant\)/.test(BG_SRC), "carte revenue invendue plus relue (la vente en boucle ne la verrait pas)");
});

test("0.72.0 : lectures du site sans onglet — essai compte par compte, repli sur l'onglet", () => {
  ok(/if \(!needsApp && await swReadsEnabled\(\)\) \{\s*const h = \{ lazy: true/.test(BG_SRC), "pas de poignée paresseuse");
  ok(/tabId\.lazy && method === "GET" && await swReadsEnabled\(\)\) \{/.test(BG_SRC), "écritures sans onglet possibles, ou lectures jamais sans onglet");
  ok(/tabId = await realTab\(tabId\);/.test(BG_SRC) && !/chrome\.tabs\.sendMessage\(tabId,/.test(BG_SRC), "envoi à une poignée paresseuse sans onglet réel");
  ok(/swFailUntil = Date\.now\(\) \+ 3600000/.test(BG_SRC), "pas de retour à l'onglet après 3 échecs");
  ok(/typeof res\.swReads === "boolean"/.test(BG_SRC), "réglage du hub ignoré");
});

test("0.73.0 : comptes acheteurs — nouveautés de la collection chaque jour, lecture complète tous les 7 jours", () => {
  eq(L.collectionMarks([{ rarity: "C", obtainedAt: "2026-12-20" }, { rarity: "C", obtainedAt: "2026-12-21" }, { rarity: "L", obtainedAt: "2026-12-01" }, { rarity: "R" }]), { C: "2026-12-21", L: "2026-12-01" });
  const now = Date.parse("2026-12-22T08:00:00Z"), d = 864e5;
  ok(!L.fullCollectionDue("buyer", now - 2 * d, now), "acheteur : nouveautés seulement avant 7 jours");
  ok(L.fullCollectionDue("buyer", now - 7 * d, now) && L.fullCollectionDue("buyer", 0, now), "acheteur : complète après 7 jours ou jamais faite");
  ok(L.fullCollectionDue("numbered", now - d, now), "compte numéroté : toujours complète");
  ok(/runJob\("collection", full \? \{\} : \{ incremental: true \}\)/.test(BG_SRC), "rechargement du jour sans le choix nouveautés / complète");
  ok(/rarity=\$\{r\}`\);/.test(BG_SRC) && /le site ignore le filtre par rareté — lecture complète à la place/.test(BG_SRC), "pas de repli si le filtre par rareté est ignoré");
  ok(/if \(complete\) await patchState\(\{ fullCollectionAt: Date\.now\(\) \}\)/.test(BG_SRC), "date de la lecture complète non notée");
});

test("0.74.0 : échange lancé par le solde de W — cartes ajoutées au hasard jamais étiquetées ; solde des donneurs toutes les 30 min", () => {
  ok(/filler: x\.filler === true/.test(BG_SRC), "marque « au hasard » perdue");
  ok(/for \(const g of opts\.receive \|\| \[\]\) if \(!g\.filler\)/.test(BG_SRC) && /items: tagged\.map\(/.test(BG_SRC), "cartes au hasard étiquetées chez le receveur");
  ok(/donorMin > 0 \? donorMin \* 60000 : 6 \* 3600000/.test(BG_SRC) && /res\.balEvery/.test(BG_SRC), "solde des donneurs pas relu régulièrement");
  ok(/await set\(\{ balanceNow: \{ w: Math\.max\(0, bal - w\)/.test(BG_SRC), "ancien solde renvoyé au hub après un envoi");
});

test("0.75.0 : L et L+ jamais défaussées (extension et hub), même cochées", () => {
  ok(L.neverDiscard({ rarity: "L" }) && L.neverDiscard({ rarity: "L", shiny: true }) && L.neverDiscard({ rarity: "L+" }), "L / L+ défaussables");
  ok(!L.neverDiscard({ rarity: "UR" }) && !L.neverDiscard(null), "autre rareté bloquée");
  const col = [{ id: "l", cardId: "a", rarity: "L", count: 3, tags: [] }, { id: "lp", cardId: "b", rarity: "L", shiny: true, count: 2, tags: [] },
    { id: "u", cardId: "c", rarity: "UR", count: 2, tags: [] }];
  eq(L.planDiscard(col, { rarities: ["L", "UR"], keep: 0 }).map((x) => x.id), ["u"]);
  eq(L.planDiscard(col, { rarities: ["L", "UR"], duplicatesOnly: true, keep: 1 }).map((x) => x.id), ["u"]);
  // Dernier garde-fou : api() refuse toute défausse d'un identifiant non vérifié par discardConfirm.
  const api = BG_SRC.slice(BG_SRC.indexOf("async function api("), BG_SRC.indexOf("await siteSlot(prio);", BG_SRC.indexOf("async function api(")));
  ok(/path === "\/api\/user-cards\/bulk-discard"/.test(api) && /ids\.some\(\(id\) => !discardVerified\.has\(id\)\)\) throw/.test(api), "défausse non vérifiée envoyée");
  const dc = BG_SRC.slice(BG_SRC.indexOf("async function discardConfirm"), BG_SRC.indexOf("async function discardRun"));
  ok(/const c = byId\.get\(x && x\.id\);\n\s+if \(!c \|\| neverDiscard\(c\) \|\| neverDiscard\(x\)\) \{ legend \+= 1; continue; \}/.test(dc), "rareté prise chez l'appelant au lieu de la collection locale");
  ok(/discardVerified\.add\(c\.id\)/.test(dc), "identifiant local non vérifié");
  ok(/if \(neverDiscard\(hit\)\) \{ x\.gone = true; return; \}/.test(BG_SRC) && /discardVerified\.add\(hit\.id\)/.test(BG_SRC), "relecture : Légendaire non écartée");
  ok(/onSale\.has\(c\.id\) \|\| neverDiscard\(c\)/.test(BG_SRC), "défausse du hub : Légendaire non écartée");
  ok(/disabled: neverDiscard\(r\) \|\| r\.starred/.test(DASH_SRC) && /if \(neverDiscard\(r\)\) return;/.test(DASH_SRC), "bouton 🗑 actif sur une Légendaire");
});

test("0.75.0 : L+ jamais en vente auto (même sans étiquette) ; vente manuelle à prix fixe seulement", () => {
  ok(L.isLPlus({ rarity: "L", shiny: true }) && L.isLPlus({ rarity: "L", is_shiny: true }) && !L.isLPlus({ rarity: "L" }) && !L.isLPlus({ rarity: "UR", shiny: true }), "L+ mal reconnue");
  const items = [{ id: "lp", cardId: "a", rarity: "L", shiny: true, tags: [] }, { id: "l", cardId: "b", rarity: "L", tags: [] }];
  const prices = { "a|L": { avg: 9000, total: 10 }, "b|L": { avg: 5000, total: 10 } };
  eq(L.sellLoopPlan(items, prices, new Set(), { startPct: 100, floorPct: 50 }, 5).map((x) => x.row.id), ["l"]);
  const ps = L.planSales([{ ...items[0], avg: 9000 }, { ...items[1], avg: 5000 }], { ...L.DEFAULT_SETTINGS, sellMode: "advised" }, 0, 5);
  eq(ps.now.map((x) => x.row.id), ["l"]);
  ok(/prix fixe/.test(ps.refused[0].reason), "refus non expliqué");
  ok(/body\.card_id !== fixedSaleId\) \{[\s\S]{0,200}if \(isLPlus\(c\)\) throw/.test(BG_SRC), "api() laisse vendre une L+ hors prix fixe");
  ok(/\|\| isLPlus\(fresh\)\) \{ loop\.skip\[key\]/.test(BG_SRC) && /if \(isLPlus\(row\)\) \{ loop\.skip\[key\]/.test(BG_SRC), "vente en boucle : L+ non écartée au dernier moment");
  ok(/isLPlus\(r\) \? fixedButton\(r, onSale\)/.test(DASH_SRC), "tableau de bord : « Mettre en vente » au prix calculé sur une L+");
});

test("0.75.0 : vente à prix fixe d'une L+ — réglages, tours, remise en vente", () => {
  eq(L.fixedSaleParams({ price: "5000", duration: "720", tours: "3" }), { price: 5000, duration: 720, tours: 3 });
  eq(L.fixedSaleParams({ price: 5000, duration: 60, tours: 7, loop: true }), { price: 5000, duration: 60, tours: null });
  eq(L.fixedSaleParams({ price: 5000, duration: 60, tours: 0 }).tours, 0);
  ok(L.fixedSaleParams({ price: 0, duration: 60, tours: 1 }).error && L.fixedSaleParams({ price: 10, duration: 45, tours: 1 }).error
    && L.fixedSaleParams({ price: 10, duration: 60, tours: -1 }).error && L.fixedSaleParams({ price: 10, duration: 60, tours: 101 }).error, "réglage invalide accepté");
  const e = { price: 5000, tours: 2, round: 1 };
  eq(L.fixedSaleAfter(e, { status: "settled_sold", finalPrice: 5200 }).state, "sold");
  eq(L.fixedSaleAfter(e, { status: "cancelled" }).state, "stopped");
  eq(L.fixedSaleAfter(e, { status: "settled_unsold" }).state, "waiting");
  eq(L.fixedSaleAfter({ ...e, round: 3 }, { status: "settled_unsold" }).state, "ended");   // 1re vente + 2 remises
  eq(L.fixedSaleAfter({ ...e, tours: 0 }, { status: "settled_unsold" }).state, "ended");   // 0 = aucune remise
  eq(L.fixedSaleAfter({ ...e, tours: null, round: 50 }, { status: "settled_unsold" }).state, "waiting");   // en boucle
  eq(L.fixedSaleRound({ round: 2, tours: 3 }), "tour 2/4");
  eq(L.fixedSaleRound({ round: 5, tours: null }), "tour 5, en boucle");
  const tick = BG_SRC.slice(BG_SRC.indexOf("async function fixedSaleTickNow"), BG_SRC.indexOf("// ----", BG_SRC.indexOf("async function fixedSaleTickNow")));
  ok(/fixedNow = await fixedSaleTick\(tabId, a\)[\s\S]{0,400}listedNow = await sellLoopTick\(tabId, a\)/.test(BG_SRC), "prix fixe pas prioritaire sur la vente en boucle");
  ok(/discardActive \|\| await nightPauseNow\(\)\) return 0;/.test(tick), "remise en vente pendant la pause de nuit ou une défausse");
  ok(/c\.cardId === e\.cardId && isLPlus\(c\) && !onSaleIds\.has\(c\.id\)/.test(tick), "relecture : autre version que la L+ possible");
  ok(/if \(hit\.starred\)/.test(tick) && /étiquette exclue/.test(tick), "favori / étiquette exclue non respectés");
  ok(/fixedSaleId = hit\.id;[\s\S]{0,300}finally \{ fixedSaleId = null; \}/.test(tick), "marque de vente à prix fixe jamais levée");
  ok(/!\(x\.state === "stopped" && \(x\.at \|\| 0\) >= t0\)/.test(tick), "« Arrêter » écrasé par un passage en cours");
  ok(/tries >= 3 \? \{ state: "ended", why: "carte plus possédée/.test(tick), "carte plus possédée : essais sans fin");
  ok(/fixed: true/.test(tick), "mise en vente absente du journal des ventes");
  ok(/if \(a\.name === FIXED_SALE_ALARM\) fixedSaleAlarm\(\)/.test(BG_SRC) && /if \(await nightPauseNow\(\)\) \{ await chrome\.alarms\.create\(FIXED_SALE_ALARM/.test(BG_SRC), "nouvel essai absent ou requête la nuit");
  ok(/remise en vente à prix fixe \(L\+\) à faire/.test(BG_SRC), "session à la demande éteinte avant la remise en vente");
  ok(/"fixedSale"\]\);/.test(BG_SRC) && /if \(cmd\.kind === "fixedSale"\)/.test(BG_SRC), "demande du hub ignorée");
  ok(/"tagOptions", "fixedSales"\]\);/.test(BG_SRC), "ventes à prix fixe non envoyées au hub");
  ok(/const sh = typeof card\.shiny === "boolean" \? card\.shiny : null;/.test(BG_SRC), "relecture d'une carte : L+ confondue avec la L");
  ok(/fixedSaleStart: \(\) => fixedSaleStart\(msg, "tableau de bord"\)/.test(BG_SRC) && !/"fixedSaleStart"/.test(BG_SRC.slice(BG_SRC.indexOf("const SITE_TAB_CMDS"), BG_SRC.indexOf("const SITE_TAB_CMDS") + 600)), "commande ouverte aux onglets du site");
});

test("0.76.0 : thème des fêtes du site réglé depuis HubMasters (bouton comme le son), onglets rechargés une fois, session libre", () => {
  ok(/localStorage\.setItem\("wiki-masters-holiday", v\)/.test(CT2) && /if \(v !== "on" && v !== "off"\) return;/.test(CT2), "valeur du site non écrite");
  // 0.78.0 : la désactivation passe par une feuille de style locale (plus de rechargement demandé par la page)
  ok(/st\.id = "wma-holiday-off";/.test(CT2) && /\.holiday-only,\.holiday-snow,\.holiday-lights,\.holiday-bank\{display:none!important\}/.test(CT2) && !/wma-holiday-reload/.test(CT2), "thème désactivé non masqué par la feuille de style");
  ok(/ch\.siteHoliday && alive\(\)\) applyHoliday\(ch\.siteHoliday\.newValue\)/.test(CT2), "changement du hub non appliqué aux onglets ouverts");
  ok(/res\.siteHoliday === "on" \|\| res\.siteHoliday === "off"/.test(BG_SRC) && /if \(res\.siteHoliday === "on"\) await patchState\(\{ holidayReload: Date\.now\(\) \+ 5000 \}\)/.test(BG_SRC), "réglage du hub ignoré");
  const f = BG_SRC.slice(BG_SRC.indexOf("async function holidayReloadMaybe"), BG_SRC.indexOf("async function idleForReload"));
  ok(/auctionsBusy \|\| !\(await idleForReload\(\)\) \|\| await nightPauseNow\(\)\) return;/.test(f), "rechargement pendant une action ou la nuit");
  ok(/if \(n >= 3\)/.test(f) && /holidayReloads: \{ day, n: n \+ 1 \}/.test(f), "rechargements sans limite (boucle si le site change)");
  ok(/await reloadSiteTabs\(\);/.test(f), "onglets d'appui ou occupés rechargés");
  ok(!/msg\.type === "wma-holiday-reload"/.test(BG_SRC), "signal des onglets encore traité (0.78.0 : feuille de style, plus de rechargement)");
});

// 0.76.1 (22/12) : mots-clés des échanges seulement dans la fenêtre de composition (offre / contre-offre).
test("0.76.1 : mots-clés des échanges seulement dans la fenêtre de composition", () => {
  const a = CONTENT_SRC.indexOf("const composeMark = "), b = CONTENT_SRC.indexOf('document.querySelectorAll("span[data-wma-kw]")');
  ok(a > 0 && b > a, "repérage de la fenêtre de composition absent");
  // Pages simulées d'après le site (relevé du 22/12) : vrai = mot-clé permis sur la tuile.
  const run = (html, pathname) => {
    const d = document.implementation.createHTMLDocument(""); d.body.innerHTML = html;
    const r = new Function("document", "location", CONTENT_SRC.slice(a, b) + "\nreturn { compose, tradeView };")(d, { pathname });
    return [...d.querySelectorAll('[class*="glow-"]')].map((t) => (!!r.compose && r.compose.contains(t)) || !r.tradeView(t));
  };
  const tile = (n) => `<div class="glow-c">C ${n}</div>`;
  const list = `<div class="card-frame"><span>· Accepté</span><p>Vous offrez</p><span>C · Godepert</span></div>`;
  eq(run(`${list}<div class="fixed inset-0 sheet-overlay"><h2>Détail de l'échange</h2><p>Vous offrez</p>${tile("A")}${tile("B")}</div>`, "/trades"), [false, false]);
  eq(run(`${list}<div class="fixed inset-0 p-2"><div class="max-w-5xl"><div><span>Moi : 0 cartes</span><span>Ombrelle : 0 cartes</span></div><button>Mes cartes</button><button>Cartes de Ombrelle</button><div>${tile("A")}${tile("B")}</div></div></div>`, "/trades"), [true, true]);
  eq(run(`<div class="fixed inset-0"><div><span>Moi : 2 cartes</span></div>${tile("A")}</div>`, "/profile/kuro"), [true]);
  eq(run(`<div class="fixed inset-0"><h2>Détail de l'échange</h2>${tile("A")}</div><div>${tile("B")}</div>`, "/profile/kuro"), [false, true]);
  eq(run(`<div>${tile("A")}</div>`, "/collection"), [true]);
  ok(!/tradeKw|KW_INLINE/.test(CONTENT_SRC), "pastilles encore posées sur les lignes « R · Titre » de la liste des échanges");
  ok(/document\.querySelectorAll\("span\[data-wma-kw\]"\)\.forEach\(\(b\) => b\.remove\(\)\)/.test(CONTENT_SRC), "anciennes pastilles de la liste non retirées");
  ok(/const hideKw = !inCompose && tradeView\(t\);\s*let kw = showKw && !hideKw \? kwIdx\.get/.test(CONTENT_SRC), "mot-clé de sa collection encore affiché sur la liste ou le détail");
  ok(/if \(!kw && showKw && !hideKw\)/.test(CONTENT_SRC) && /else if \(!kw && \(inCompose \|\| ownKeys/.test(CONTENT_SRC), "mot-clé partagé hors composition");
  ok(!/inTrade/.test(CONTENT_SRC), "ancien repérage de la page entière encore utilisé");
});

// 0.76.2 (23/12) : page Échanges figée sur un gros historique (boucle des totaux ~16 s toutes les 2 s) ; totaux sur « Reçues » seulement.
test("0.76.2 : totaux des échanges sur « Reçues » seulement, bloc limité à un échange", () => {
  const mk = (html) => { const d = document.implementation.createHTMLDocument(""); d.body.innerHTML = html; return d; };
  // Onglet actif (même adresse /trades) : rien sur Envoyées ni Historique.
  const a = CONTENT_SRC.indexOf("const tab = onTrades ?"), b = CONTENT_SRC.indexOf("if (!listTotals) document.querySelectorAll");
  ok(a > 0 && b > a, "onglet actif non lu");
  const lt = (active, onTrades = true) => new Function("document", "onTrades", CONTENT_SRC.slice(a, b) + "\nreturn listTotals;")(mk(["Reçues", "Envoyées (6)", "Historique"].map((t) => `<button class="${t.startsWith(active) ? "text-x border-b-2" : "text-y"}">${t}</button>`).join("")), onTrades);
  eq([lt("Reçues"), lt("Envoyées"), lt("Historique"), lt("Historique", false)], [true, false, false, true]);
  ok(/if \(!listTotals && !meSpan\) return;\n\s+if \(!tradesBusy/.test(CONTENT_SRC), "liste des échanges relue sur Envoyées / Historique");
  // Bloc d'un échange : premier parent avec exactement ses 2 en-têtes (liste relevée le 23/12 : « De X / X offre / En échange de »,
  // « À X / Vous offrez / X offre ») ; jamais la liste entière.
  const c = CONTENT_SRC.indexOf("const headText = "), e = CONTENT_SRC.indexOf("        const tr = tradeFor(box);");
  ok(c > 0 && e > c, "recherche du bloc absente");
  const card = (h1, h2, extra = "") => `<div class="card-frame"><span>· Accepté</span><div class="flex"><div><p>${h1}${extra}</p><span>C · Godepert</span></div><div><p>${h2}</p><span>R · Wojtek</span></div></div></div>`;
  const doc = mk(`<div id="list">${card("Vous offrez", "Ombrelle offre")}${card("Lune42 offre", "En échange de", '<span data-wma-trade="I1">≈ 5 W</span>')}${card("Vous offrez", "Corvette. offre")}</div>`);
  const run = new Function("document", "INST", "listTotals", "const found = [];\n" + CONTENT_SRC.slice(c, e) + "\nfound.push([headText(h), box.className, hs.length]); }\nreturn found;");
  eq(run(doc, "I1", true), [["Vous offrez", "flex", 2], ["Lune42 offre", "flex", 2], ["Vous offrez", "flex", 2]]);
  eq(run(doc, "I1", false), []);
  // Échange cherché parmi ceux en attente, résultat gardé ; prix chargés pour les échanges reçus seulement.
  ok(/if \(tr\.status !== "pending"\) continue;/.test(CONTENT_SRC) && /const got = boxTrade\.get\(box\);\s*if \(got && got\.sig === sig\) return got\.tr;/.test(CONTENT_SRC), "échange recherché à chaque passage parmi tout l'historique");
  ok(/t\.status === "pending" && \(!myId \|\| t\.recipient_id === myId\)/.test(CONTENT_SRC), "prix chargés pour les échanges envoyés");
  ok(!/while \(box && box !== document\.body && \[\.\.\.box\.querySelectorAll/.test(CONTENT_SRC), "remontée jusqu'à la liste entière encore présente");
  ok(/const texts = tiles\.map\(\(t\) => t\.innerText\);/.test(CONTENT_SRC), "lecture des cartes mêlée aux ajouts (mise en page forcée par carte)");
});

// ------------------------------------------------------------------ revue 23/12 — moteur
// Fonction pure du service worker, reprise depuis sa source (background.js ne peut pas être importé ici).
const bgFn = (name) => {
  const i = BG_SRC.indexOf(`\nfunction ${name}(`), j = BG_SRC.indexOf("\n}\n", i);
  if (i < 0 || j < 0) throw new Error(`fonction ${name} introuvable dans background.js`);
  return new Function(`${BG_SRC.slice(i, j + 2)}\nreturn ${name};`)();
};
const bgBody = (head) => { const i = BG_SRC.indexOf(head); return i < 0 ? "" : BG_SRC.slice(i, BG_SRC.indexOf("\n}\n", i) + 2); };

test("revue 23/12 : collection gardée en mémoire, écrite seulement par le service worker", () => {
  ok(/const v = key === "collection" \? await readCollection\(\)/.test(BG_SRC), "get() relit la collection dans chrome.storage");
  // 0.79.0 : copie en mémoire tenue par lib/colstore.js (createColStore) ; même règle, vérifiée par l'exécution (COLSTORE).
  ok(/if \(v !== UNREAD && mem === UNREAD\) mem = v;/.test(COLSTORE_SRC), "une lecture lente peut écraser une écriture plus récente");   // exécuté : COL63.slowRead
  ok(/colStore\.set\(obj\.collection\);/.test(bgBody("function storeSet(obj)")) && /function set\(v\) \{\n    mem = v;\n    pending = true;/.test(COLSTORE_SRC), "copie en mémoire non mise à jour à l'écriture");
  // Aucune autre page n'écrit « collection » (sinon la copie en mémoire serait périmée) ; l'import gèle puis redémarre.
  for (const [n, src] of [["dashboard", DASH_SRC], ["content", CONTENT_SRC]]) ok(!/set\(\{[^}]*\bcollection\s*:/.test(src), `${n}.js écrit la collection`);
  ok(!/col\.items = /.test(BG_SRC), "collection modifiée sur place (copie en mémoire partagée)");
});

test("revue 23/12 : mutate n'écrit rien quand la valeur rendue est la même", () => {
  ok(/const next = await update\(cur\);\n    if \(next !== cur\) await set\(\{ \[key\]: next \}\);/.test(BG_SRC), "écriture même sans changement");
  // Mises à jour de la collection qui rendent la même valeur quand rien ne change.
  ok(/return hit \? \{ \.\.\.col, items \} : col;/.test(bgBody("async function applyTagPlan")), "étiquetage déjà fait : collection réécrite");
  ok(/JSON\.stringify\(col\.items\[i\]\) === JSON\.stringify\(hit\)\) return col;/.test(bgBody("async function refreshCard")), "carte relue identique : collection réécrite");
  ok(/return n \? \{ \.\.\.cl, items \} : cl;/.test(bgBody("async function removeFromCollection")), "rien retiré : collection réécrite");
  ok(/return removed \? kept : l;/.test(bgBody("async function trimHistory")), "allègement sans effet : liste réécrite");
  ok(/!col\.items\.some\(\(c\) => c\.id === pick\.copy\.id\)[\s\S]{0,200}: col\)\);/.test(bgBody("async function tagWonCardsNow")), "carte gagnée déjà connue : collection réécrite");
  ok(!/storage\.local\.remove\("relistChain"\)/.test(BG_SRC), "écriture à chaque réveil (ancienne migration)");
  ok(/\(await get\("hubRole", null\)\) !== res\.role\) set\(\{ hubRole/.test(BG_SRC), "rôle du hub réécrit à chaque contact");
});

test("revue 23/12 : paquet — une L+ tirée ne s'ajoute plus à la L déjà possédée (et inversement)", () => {
  const items = [{ id: "u1", cardId: "g1", title: "A", rarity: "L", count: 1, shiny: false, tags: [] }];
  const out = L.addPackToCollection(items, [{ id: "g1", rarity: "L", is_shiny: true, user_card_id: "x" }, { id: "g1", rarity: "L", user_card_id: "y" }]);
  eq(out.map((c) => [c.id, c.count, !!c.shiny]), [["u1", 2, false], ["x", 1, true]]);
  ok(L.isLPlus(out[1]) && !L.isLPlus(out[0]), "version perdue");
});

test("revue 23/12 : cartes vues sur le site — deux exemplaires de la même carte ne s'écrasent plus", () => {
  const merge = bgFn("mergeSeenItems");
  const c = (id, cardId, extra = {}) => ({ id, cardId, title: cardId, rarity: "R", count: 1, starred: false, shiny: false, tags: [], ...extra });
  // T (23/12) : 2 exemplaires de la même carte|rareté ; la page montre le 1er → l'autre n'est plus remplacé par lui.
  const items = [c("a1", "X"), c("a2", "X"), c("b1", "Y", { rarity: "L", shiny: true }), c("b2", "Y", { rarity: "L" }), c("z", "Z")];
  let m = merge(items, [c("a1", "X"), c("b2", "Y", { rarity: "L" })]);
  eq([m.changed, m.items === items], [0, true], "rien ne change :");
  // Étiquette posée sur le site : même identifiant → mise à jour ; nouvel identifiant d'une carte à un seul exemplaire → repris.
  m = merge(items, [c("a2", "X", { tags: ["Garde"] }), c("z9", "Z", { starred: true })]);
  eq(m.changed, 2);
  eq(m.items.map((x) => x.id), ["a1", "a2", "b1", "b2", "z9"]);
  eq([m.items[1].tags, m.items[4].starred, items[4].id], [["Garde"], true, "z"], "entrées :");
  // Identifiant inconnu d'une carte à 2 exemplaires, ou d'une autre version (L / L+) : ignoré (prochain chargement).
  m = merge(items, [c("a9", "X"), c("b9", "Y", { rarity: "L", shiny: true })]);
  eq(m.items.map((x) => x.id), ["a1", "a2", "b9", "b2", "z"], "L+ reprise sur la L+ seulement :");
  // Deux identifiants inconnus pour une seule entrée : un seul repris (pas d'aller-retour).
  m = merge([c("z", "Z")], [c("z1", "Z"), c("z2", "Z")]);
  eq([m.changed, m.items.map((x) => x.id)], [1, ["z1"]]);
  // Entrée reconnue par son identifiant (2 exemplaires regroupés localement après un paquet) : l'autre exemplaire de la
  // page ne la reprend pas.
  m = merge([c("u1", "G", { count: 2 })], [c("x9", "G"), c("u1", "G")]);
  eq([m.changed, m.items.map((x) => [x.id, x.count])], [1, [["u1", 1]]]);
  // Ancienne fusion par « carte|rareté » : remplaçait la 2e entrée par la 1re (identifiant en double).
  ok(!/new Map\(col\.items\.map\(\(c, i\) => \[`\$\{c\.cardId\}\|\$\{c\.rarity\}`, i\]\)\)/.test(BG_SRC), "ancienne fusion encore là");
});

test("revue 23/12 : historique des ventes réécrit seulement s'il change", () => {
  const merge = bgFn("mergeSalesHistory");
  const h = [{ auctionId: "a", status: "settled_sold", endedAt: "2026-12-22T10:00:00Z", finalPrice: 10 }];
  eq(merge(h, [{ auctionId: "a", status: "settled_sold", endedAt: "2026-12-22T10:00:00Z", finalPrice: 10 }, { auctionId: "b", status: "active" }]) === h, true, "relecture sans nouveauté :");
  const n = merge(h, [{ auctionId: "c", status: "settled_unsold", endedAt: "2026-12-23T09:00:00Z" }, { auctionId: "a", status: "settled_sold", endedAt: "2026-12-22T10:00:00Z", finalPrice: 12 }]);
  eq(n.map((x) => [x.auctionId, x.finalPrice ?? null]), [["c", null], ["a", 12]]);
  ok(/await mutate\("salesHistory", \[\], \(h\) => mergeSalesHistory\(h, a\.finished\)\)/.test(BG_SRC), "fusion non utilisée");
  // Ventes à retirer de la collection : rien de nouveau → la collection n'est pas recopiée.
  ok(/if \(soldNew\.length\) await withLock\("collection"/.test(BG_SRC), "collection recopiée à chaque relecture des enchères");
});

// Morceaux asynchrones du service worker exécutés avec de faux chrome / site (aucune requête réelle).
const bgPart = (from, to) => { const i = BG_SRC.indexOf(from), j = BG_SRC.indexOf(to, i); return i < 0 || j < 0 ? "" : BG_SRC.slice(i, j); };
const REVUE_BG = await (async () => {
  const out = {};
  // 1. Envoi au hub : une seule mise en texte, collection lue en mémoire, versions relevées avant la lecture, un envoi à la fois.
  try {
    const src = bgPart("let syncRun = null;", "/** 0.77.0 (revue 23/12) : une enchère auto active");
    const syncDirty = new Map([["collection", 5], ["log", 6]]);
    const bodies = [];
    let release;
    const gate = new Promise((r) => { release = r; });
    const post = () => {}; post.uid = "u1";
    post.raw = async (path, raw) => { bodies.push([path, raw]); syncDirty.set("log", 7); await gate; return { ok: true, json: async () => ({ ok: true }) }; };
    const fakeChrome = { storage: { local: { get: async (keys) => { if (keys.includes("collection")) throw new Error("collection relue dans chrome.storage"); return { log: [{ m: "é" }] }; } } } };
    const make = new Function("syncDirty", "importing", "snipeBidSoon", "chrome", "readCollection", "syncSave", "syncMark", "SYNC_KEYS", "SYNC_MAX_BYTES", `${src}\nreturn syncPush;`);
    const syncPush = make(syncDirty, false, async () => false, fakeChrome, async () => ({ items: [{ id: "a" }] }), () => {}, () => {}, new Set(), 3e6);
    const p1 = syncPush(post, false), p2 = syncPush(post, false);
    out.syncSame = p1 === p2;
    release(); await p1;
    out.syncBody = bodies.length === 1 ? JSON.parse(bodies[0][1]) : bodies.length;
    out.syncLeft = [...syncDirty.keys()];
  } catch (e) { out.syncErr = String(e && e.message || e); }
  // 2. Relectures des enchères regroupées : 3 demandes pendant une relecture → 2 relectures, la 3e partage la 2e.
  try {
    const src = bgPart("let auctionsRun = null, auctionsNext = null;", "/**\n * 0.77.0 (revue 23/12) : relecture des enchères DE FOND");
    let n = 0;
    const make = new Function("get", "AUCTIONS_TTL_MS", "withSiteTab", "fetchAuctions", `let auctionsBusy = 0;\n${src}\nreturn { refreshAuctions, busy: () => auctionsBusy };`);
    const m = make(async () => null, 120000, (fn) => fn(1), async () => { n += 1; const k = n; await new Promise((r) => setTimeout(r, 20)); return { run: k }; });
    const r = await Promise.all([m.refreshAuctions(true), m.refreshAuctions(true), m.refreshAuctions(true)]);
    out.auc = { runs: n, got: r.map((x) => x.run), busy: m.busy() };
  } catch (e) { out.aucErr = String(e && e.message || e); }
  // 3. Relecture de fond pendant la pause de nuit : aucune requête, réveil après la fin de la pause ; échec → nouvel essai.
  try {
    const src = bgBody("async function bgRefreshAuctions");
    const alarms = [];
    let calls = 0;
    const make = (end, fail) => new Function("nightPauseEnd", "chrome", "refreshAuctions", "log", "AUCTION_ALARM", `${src}\nreturn bgRefreshAuctions;`)(
      async () => end, { alarms: { create: async (n, o) => { alarms.push([n, o]); } } }, async () => { calls += 1; if (fail) throw new Error("site"); return { ok: 1 }; }, async () => {}, "wma-auctions");
    const end = Date.now() + 3600000;
    await make(end, false)();
    out.night = { calls, when: alarms[0] && alarms[0][1].when - end };
    await make(0, false)();
    await make(0, true)();
    out.day = { calls, retry: alarms[1] && alarms[1][1].delayInMinutes };
  } catch (e) { out.nightErr = String(e && e.message || e); }
  // 4. Lecture sans onglet : 429 ou vérification → réponse rendue (pas de 2e requête par l'onglet), comptée comme échec.
  try {
    const src = bgBody("async function swFetch") + bgBody("async function swFailed");
    const make = (status, json) => new Function("fetch", "swCount", "log", "isVerificationResponse", "SITE", `let swFails = 0, swFailUntil = 0;\n${src}\nreturn { swFetch, st: () => [swFails, swFailUntil > 0] };`)(
      async () => ({ status, json: async () => { if (json === undefined) throw new Error("non JSON"); return json; } }), async () => {}, async () => {}, L.isVerificationResponse, "https://x");
    const a = make(429, undefined), b = make(403, { code: "human_verification_required" }), c = make(401, { error: "auth" }), d = make(200, { ok: 1 });
    out.sw = [await a.swFetch("/p"), await b.swFetch("/p"), await c.swFetch("/p"), await d.swFetch("/p")].map((r) => (r ? r.status : null));
    out.swFails = a.st()[0] + b.st()[0] + c.st()[0] + d.st()[0];
  } catch (e) { out.swErr = String(e && e.message || e); }
  // 5. 429 / limite du site vus par api() : tout le compte attend 65 s (jamais raccourci).
  try {
    const src = bgBody("async function siteLimitSeen");
    const sess = { priceBlockedUntil: 0 };
    const fakeChrome = { storage: { session: { get: async () => ({ ...sess }), set: async (o) => Object.assign(sess, o) } } };
    const f = new Function("chrome", "withLock", `${src}\nreturn siteLimitSeen;`)(fakeChrome, (_k, fn) => fn());
    await f({ status: 200, json: {} });
    const t0 = sess.priceBlockedUntil;
    await f({ status: 429, json: null });
    const t1 = sess.priceBlockedUntil;
    sess.priceBlockedUntil = Date.now() + 10 * 60000;
    await f({ status: 403, json: { code: "automation_limit" } });
    out.limit = { t0, t1: t1 - Date.now(), kept: sess.priceBlockedUntil - Date.now() > 9 * 60000 };
  } catch (e) { out.limitErr = String(e && e.message || e); }
  return out;
})();

// 0.79.0 : table « collection » simulée (mêmes méthodes que db.colRows / db.colApply, copies comme IndexedDB).
function fakeColTable() {
  const m = new Map(), applies = [];
  const cmp = (a, b) => (typeof a === typeof b ? (a < b ? -1 : a > b ? 1 : 0) : typeof a === "number" ? -1 : 1);
  const t = { m, applies, fail: false, reads: 0, calls: 0,
    rows: async () => { t.reads += 1; return [...m.keys()].sort(cmp).map((k) => [k, structuredClone(m.get(k))]); },
    apply: async (plan, strict) => {
      t.calls += 1;
      if (t.fail) throw new Error("disque plein");
      applies.push({ clear: !!plan.clear, puts: plan.puts.map((p) => p[0]), dels: plan.dels.slice(), meta: !!plan.meta, strict: !!strict });
      if (plan.clear) m.clear();
      for (const k of plan.dels) m.delete(k);
      for (const [k, v] of plan.puts) m.set(k, structuredClone(v));
      if (plan.meta) m.set(CS.COL_META, structuredClone(plan.meta));
    } };
  return t;
}
function fakeColStorage(old) {
  const st = { old, revs: 0, removed: 0,
    getOld: async () => st.old, removeOld: async () => { st.removed += 1; st.old = undefined; }, setRev: async () => { st.revs += 1; } };
  return st;
}
const REVUE_COLW = await (async () => {
  try {
    const timers = [], writes = [];
    const tb = fakeColTable();
    await tb.apply(CS.planColFull({ items: [{ id: "d1", title: "Disque" }], complete: true }));
    tb.applies.length = 0;
    const st = fakeColStorage();
    const store = CS.createColStore({ table: tb, storage: st, setTimer: (fn) => { timers.push(fn); return timers.length; }, clearTimer: () => {} });
    // storeSet du service worker exécuté sur sa source : la collection va à colStore, le reste à chrome.storage.local.
    const fakeChrome = { storage: { local: { set: async (o) => { writes.push(Object.keys(o).join(",")); } } } };
    const storeSet = new Function("chrome", "colStore", `${bgBody("function storeSet(obj)")}\nreturn storeSet;`)(fakeChrome, store);
    const out = {};
    out.first = (await store.read()).items[0].title;
    await storeSet({ collection: { items: [{ id: "a", title: "A" }], complete: true } });
    await storeSet({ collection: { items: [{ id: "b", title: "B" }], complete: true }, soldApplied: [] });
    out.mem = (await store.read()).items[0].id;
    out.before = [writes.slice(), tb.applies.length, timers.length];
    await timers[0]();                      // fin du délai : une seule écriture, la dernière valeur
    out.after = [tb.applies.map((x) => `${x.puts.join("+")}/-${x.dels.join("+")}/${x.meta ? "meta" : ""}`), st.revs];
    await store.flush();                    // rien en attente : aucune écriture
    out.again = [tb.applies.length, st.revs];
    tb.fail = true;
    await storeSet({ collection: { items: [{ id: "c", title: "C" }], complete: true } });
    await store.flush().catch(() => {});
    out.failPending = store.isPending();
    out.failMem = (await store.read()).items[0].id;
    out.chromeWrites = writes;
    return out;
  } catch (e) { return { err: String(e && e.stack || e) }; }
})();
test("revue 23/12 : collection écrite en différé (au plus une fois par 20 s), jamais perdue avant un arrêt prévu", () => {
  const r = REVUE_COLW;
  ok(!r.err, r.err);
  eq([r.first, r.mem, r.before], ["Disque", "b", [["soldApplied"], 0, 1]], "avant l'écriture :");
  // 0.79.0 : une transaction dans la table (ligne b#0 écrite, d1#0 supprimée, ligne 0 inchangée), puis « colRev »
  eq([r.after, r.again], [[["b#0/-d1#0/"], 1], [1, 1]], "écriture groupée :");
  eq([r.failPending, r.failMem, r.chromeWrites], [true, "c", ["soldApplied"]], "échec d'écriture (et collection jamais écrite dans chrome.storage) : ");
  ok(/const COL_WRITE_DELAY_MS = 20000;/.test(BG_SRC), "délai changé");
  ok(/await reloadExtension\(\);/.test(bgBody("async function selfReload")) && /await flushCollection\(\)\.catch\(\(\) => \{\}\);[^\n]*\n(\s*if \(syncDirty\.size\)[^\n]*\n)?\s*chrome\.runtime\.reload\(\);/.test(bgBody("async function reloadExtension")), "collection en attente perdue à la mise à jour");   // 0.78.0 : reloadExtension
  ok(/try \{ await flushCollection\(\); \} catch/.test(bgBody("async function stopReadiness")), "session éteinte avec une collection pas encore écrite");
  ok(/await recordChain;[^\n]*\n\s*await flushCollection\(\)/.test(BG_SRC), "collection non écrite à la fin d'une ouverture");
  ok(/importBegin: async \(\) => \{ importing = true; colStore\.cancel\(\); await colStore\.idle\(\);/.test(BG_SRC), "écriture différée faite pendant un import");   // 0.79.0
  // Actions des pages et tâches : écriture immédiate à la fin (le tableau de bord relit la collection dans chrome.storage).
  ok(/const done = \(r\) => \(fromSite \? Promise\.resolve\(\) : flushCollection\(\)\.catch\(\(\) => \{\}\)\)\.then\(\(\) => sendResponse\(r\)\);/.test(BG_SRC), "action d'une page : collection affichée 20 s plus tard");
  // 0.77.0 (validation) : pas d'écriture forcée pour les demandes des onglets du site (pastilles de prix toutes les 1,5 s)
  ok(/const fromSite = !!sender\.tab && !String\(sender\.url \|\| ""\)\.startsWith\(chrome\.runtime\.getURL\(""\)\);/.test(BG_SRC), "pastilles de prix : collection écrite à chaque demande");
  ok(/\} finally \{\n\s+await flushCollection\(\)\.catch\(\(\) => \{\}\);[^\n]*\n\s+const j = \(await state\(\)\)\.job/.test(BG_SRC), "fin de tâche annoncée avant l'écriture de la collection");
});

test("revue 23/12 : envoi au hub — une mise en texte, collection en mémoire, un envoi à la fois", () => {
  const r = REVUE_BG;
  ok(!r.syncErr, r.syncErr);
  ok(r.syncSame, "deux envois simultanés des mêmes clés");
  ok(Number.isFinite(r.syncBody && r.syncBody.upto) && Math.abs(r.syncBody.upto - Date.now()) < 3600000, "repère « upto » absent de l'envoi complet");   // 0.78.0
  eq({ ...r.syncBody, upto: undefined }, { uid: "u1", keys: { collection: { items: [{ id: "a" }] }, log: [{ m: "é" }] }, full: false, upto: undefined }, "corps de l'envoi :");
  eq(r.syncLeft, ["log"], "clé réécrite pendant l'envoi oubliée (ou envoyée effacée) :");
  ok(!/JSON\.stringify\(vals\[k\] === undefined \? null : vals\[k\]\)\.length/.test(BG_SRC), "clés encore mises en texte deux fois");
  ok(/if \(await snipeBidSoon\(\)\) return;/.test(bgBody("async function syncPushNow")), "gros envoi pendant la mise d'une enchère auto");
  ok(/await flushLog\(\);\n\s+if \(syncDirty\.size\) await syncPush\(post, false\)/.test(BG_SRC), "journal écrit après le dernier envoi (extinction refusée)");
});

test("revue 23/12 : relectures des enchères regroupées, rien de fond pendant la pause de nuit", () => {
  const r = REVUE_BG;
  ok(!r.aucErr, r.aucErr);
  eq(r.auc, { runs: 2, got: [1, 2, 2], busy: 0 }, "relectures :");
  ok(!r.nightErr, r.nightErr);
  ok(r.night.calls === 0 && r.night.when >= 2 * 60000 && r.night.when <= 8 * 60000, `relecture pendant la nuit : ${JSON.stringify(r.night)}`);
  eq(r.day, { calls: 2, retry: 10 }, "jour / nouvel essai :");
  ok(/a\.name === AUCTION_ALARM\) bgRefreshAuctions\(\)/.test(BG_SRC) && /l && l\.active \? bgRefreshAuctions\(\)/.test(BG_SRC), "alarmes de fond sans contrôle de la nuit");
  ok(/bgRefreshAuctions\(\)\.catch/.test(bgBody("async function resumeSellLoop")), "relecture au démarrage pendant la nuit");
  ok(/if \(auctionsBusy\) return false;/.test(bgBody("async function idleForReload")), "rechargement pendant une mise en vente");
});

test("revue 23/12 : programmation des ouvertures et rechargement du jour", () => {
  ok(/function schedule\(opts = \{\}\) \{ return withLock\("schedule", \(\) => scheduleNow\(opts\)\); \}/.test(BG_SRC), "programmations simultanées");
  ok(/chrome\.runtime\.onInstalled\.addListener\(\(\) => \{ schedule\(\{ keepPlanned: true \}\);/.test(BG_SRC), "ouverture prévue perdue à chaque mise à jour");
  ok(/!\(await chrome\.alarms\.get\(ALARM\)\)\) \{ await schedule\(\{ keepPlanned: true \}\);/.test(BG_SRC), "alarme perdue : nouvelle attente tirée");
  ok(/if \(s\.packs24h !== p24 \|\| s\.packsWindowEnd !== w\.end\)/.test(BG_SRC), "état réécrit à chaque programmation");
  ok(/if \(nightColBusy\) return;/.test(BG_SRC), "rechargement du jour lancé deux fois");
  ok(/r\.status === "busy"\) return patchState\(\{ nightCollectionAt: s\.nightCollectionAt \|\| 0 \}\)/.test(BG_SRC), "rechargement du jour perdu si une tâche démarre entre-temps");
});

test("revue 23/12 : requêtes au site — 429 et vérification jamais contournés, enchère auto sans attente", () => {
  const r = REVUE_BG;
  ok(!r.swErr, r.swErr);
  eq(r.sw, [429, 403, null, 200], "réponses (null = repli sur l'onglet) :");
  eq(r.swFails, 3, "échecs comptés :");
  ok(!r.limitErr, r.limitErr);
  ok(r.limit.t0 === 0 && r.limit.t1 > 60000 && r.limit.t1 <= 65000 && r.limit.kept, `blocage du compte : ${JSON.stringify(r.limit)}`);
  ok(/return siteLimitSeen\(res\);\n\}/.test(bgBody("async function api(")) && /if \(r\) return siteLimitSeen\(r\);/.test(BG_SRC), "api() ne réagit pas au 429");
  ok(/const rl = prio === "critical" \? \{\} : \(await get\("siteRate", null\)\) \|\| \{\};/.test(BG_SRC), "enchère auto : lecture du stockage avant la mise");
  ok(/Date\.now\(\) - o\.clickAt > 10000/.test(BG_SRC), "réglages relus à chaque tour de la surveillance");
  ok(!/await siteSlot\("low"\);\n\s+const br = await api/.test(BG_SRC), "échange : requête comptée deux fois");
});

const REVUE_SNIPE = await (async () => {
  try {
    // Fenêtre : mise dans moins de 3 min (11 s avant la fin), jusqu'à 5 min après la fin prévue ; recherche (sans enchère) exclue.
    const f = (list) => new Function("get", "SNIPE_LEAD_DEFAULT_MS", `${bgBody("async function snipeBidSoon")}\nreturn snipeBidSoon;`)(async () => list, 11000)();
    const at = (ms) => new Date(Date.now() + ms).toISOString();
    return await Promise.all([
      f([{ status: "active", endAt: at(2 * 60000), leadMs: 11000 }]),
      f([{ status: "active", endAt: at(10 * 60000), leadMs: 11000 }, { status: "active", endAt: null }, { status: "done", endAt: at(60000) }]),
      f([{ status: "active", endAt: at(-6 * 60000) }]),
      f([{ status: "active", endAt: at(-60000) }]),
    ]);
  } catch (e) { return String(e && e.message || e); }
})();
test("revue 23/12 : enchère auto — rien ne s'ajoute pendant la surveillance", () => {
  eq(REVUE_SNIPE, [true, false, false, true], "fenêtre de la mise :");
  const run = bgBody("async function directRun");
  ok(/\n\s+ev\("beat", \{ endAt: a\.end_at \}\);/.test(run) && !/await ev\("beat", \{ endAt/.test(run), "la mise attend le signal de vie (stockage)");
  const op = bgBody("async function openPacksRun");
  ok(/if \(trigger === "alarm" && await snipeBidSoon\(\)\) \{/.test(op), "ouverture automatique pendant la mise d'une enchère auto");
  ok(op.indexOf("snipeBidSoon") > 0 && op.indexOf("snipeBidSoon") < op.indexOf("await patchState({ running: startedAt"), "report décidé après le début de l'ouverture");
  // Signaux de vie des enchères finies ou annulées oubliés (clés de session qui s'accumulaient).
  ok(/session\.remove\(`beat:\$\{sn\.id\}`\)/.test(bgBody("async function onSnipeEvent")) && /session\.remove\(`beat:\$\{id\}`\)/.test(bgBody("async function snipeCancel")), "clés beat:… jamais effacées");
});

// ------------------------------------------------------------------ revue 23/12 — pages
// Tableau de bord réel chargé dans un cadre (tests/preview.html : faux chrome.*, données simulées, aucune requête au site).
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const PV = await new Promise((resolve) => {
  const f = document.createElement("iframe");
  f.style.cssText = "position:absolute;left:-4000px;top:0;width:1300px;height:900px";
  f.src = "preview.html?memdb=1";
  document.body.append(f);
  const t0 = Date.now();
  const poll = () => { const w = f.contentWindow; if (w && typeof w.__firstRender === "number") resolve(w); else if (Date.now() - t0 > 12000) resolve(null); else setTimeout(poll, 50); };
  poll();
});
// Observations faites dans le cadre (étapes asynchrones), vérifiées ensuite par des tests synchrones. Les pauses comptent
// dans le temps virtuel de tools/run_tests.sh (15 s pour tout tests.html) : ~6,5 s ici.
const PO = {};
if (PV) try {
  const d = PV.document, $p = (id) => d.getElementById(id), txt = (id) => $p(id).textContent;
  await pause(100);
  PO.firstErrors = [...PV.__errors];
  PO.xss = { shown: [...d.querySelectorAll("#rankBody td")].some((td) => td.textContent.includes("<img src=x")), ran: PV.__xss || null,
    jsLink: [...d.querySelectorAll("a")].some((a) => /^javascript:/i.test(a.getAttribute("href") || "")) };
  const rowsL = [...d.querySelectorAll("#rankBody tr")].filter((tr) => tr.querySelector("td.r-L"));
  PO.trashL = rowsL.length && rowsL.every((tr) => [...tr.querySelectorAll("button")].pop().disabled);
  PO.fixedBtn = [...d.querySelectorAll("#rankBody button")].filter((b) => b.textContent.includes("Prix fixe")).length;
  // Écriture du moteur (journal) : aucune relecture du stockage, ligne affichée.
  const realGet = PV.chrome.storage.local.get; let gets = 0;
  PV.chrome.storage.local.get = (...a) => { gets += 1; return realGet(...a); };
  PV.__set({ log: [...PV.__store.log, { at: new Date().toISOString(), level: "info", message: "Ligne venue du moteur" }] });
  await pause(450);
  PO.logShown = txt("logBody").includes("Ligne venue du moteur"); PO.getsAfterLog = gets;
  PV.chrome.storage.local.get = realGet;
  // Sélection, puis écriture des enchères sans changement visible : sélection gardée, lignes non reconstruites.
  const row0 = d.querySelector("#rankBody tr.selectable");
  row0.children[1].click();
  PO.selBefore = txt("sellSelected");
  PV.__set({ auctions: { ...PV.__store.auctions, at: Date.now() } });
  await pause(450);
  PO.selAfter = txt("sellSelected"); PO.rowKept = row0.isConnected;
  $p("clearSelection").click();
  // Enchère sur une carte affichée : sa ligne est redessinée.
  const piz = PV.__store.collection.items[11];
  PV.__set({ auctions: { ...PV.__store.auctions, items: [...PV.__store.auctions.items, { auctionId: "b9", userCardId: piz.id, cardId: piz.cardId, rarity: piz.rarity, title: piz.title, base: 50, currentBid: null, endAt: new Date(Date.now() + 3600e3).toISOString() }] } });
  await pause(450);
  PO.newSale = [...d.querySelectorAll("#rankBody tr")].some((tr) => tr.textContent.includes("Pizza") && tr.textContent.includes("En vente"));
  // Onglet caché : rien n'est redessiné ; au retour, tout est appliqué.
  Object.defineProperty(d, "hidden", { configurable: true, get: () => true });
  PV.__set({ log: [...PV.__store.log, { at: new Date().toISOString(), level: "warn", message: "Ligne onglet caché" }] });
  await pause(450);
  PO.hiddenSkipped = !txt("logBody").includes("Ligne onglet caché");
  Object.defineProperty(d, "hidden", { configurable: true, get: () => false });
  d.dispatchEvent(new Event("visibilitychange"));
  await pause(450);
  PO.hiddenApplied = txt("logBody").includes("Ligne onglet caché");
  // Écritures rapprochées (toutes les 150 ms pendant 3 s) : rendu au plus tard 2 s après la première.
  let n = 0; const iv = setInterval(() => PV.__set({ state: { ...PV.__store.state, job: { running: true, kind: "prices", done: ++n, total: 99 } } }), 150);
  await pause(2200);
  PO.burstLabel = txt("jobLabel");
  clearInterval(iv);
  PV.__set({ state: { job: null } });
  await pause(450);
  // Règles changées par HubMasters : brouillon intact remplacé, brouillon modifié gardé avec un avertissement.
  PV.__set({ settings: { ...PV.__store.settings, tagRules: [{ tag: "Volcans", keywords: "volcan*", where: "both", enabled: true }] } });
  await pause(450);
  PO.rulesTaken = [...d.querySelectorAll("#ruleBody input[type=text]")].some((i) => i.value === "Volcans");
  const kw = [...d.querySelectorAll("#ruleBody input[type=text]")][1];
  if (kw) { kw.value = "volcan*, cratère"; kw.dispatchEvent(new Event("input")); }
  PV.__set({ settings: { ...PV.__store.settings, tagRules: [{ tag: "Volcans", keywords: "volcan*, lave", where: "both", enabled: true }] } });
  await pause(450);
  PO.rulesWarn = txt("ruleMsg"); PO.rulesKept = ([...d.querySelectorAll("#ruleBody input[type=text]")][1] || {}).value;
  // Descriptions longues : pas lues au chargement, lues pour l'aperçu de l'étiquetage.
  PO.sumBefore = txt("summaryInfo");
  $p("tagPreview").click();
  await pause(100);
  PO.sumAfter = txt("summaryInfo");
  // Fenêtre de défausse (doublons, garder 1) : exemplaires et cartes, aucune L ni favori.
  $p("discardGo").click();
  await pause(50);
  PO.discardModal = $p("modalBox").innerText;
  $p("modal").hidden = true;
  // Recherche : appliquée après la frappe.
  const q = $p("query");
  for (const c of "garf") { q.value += c; q.dispatchEvent(new Event("input")); }
  PO.searchImmediate = d.querySelectorAll("#rankBody tr").length;
  await pause(250);
  PO.searchRows = [...d.querySelectorAll("#rankBody tr")].map((tr) => (tr.children[3].querySelector("a") || tr.children[3]).textContent);
  q.value = ""; q.dispatchEvent(new Event("input"));
  await pause(250);
  PO.errors = [...PV.__errors];
} catch (e) { PO.scenarioError = `${e.message} — ${(e.stack || "").split("\n")[1] || ""}`; }   // une étape cassée = un échec, pas la suite entière
test("revue 23/12 — pages : tableau de bord chargé sans erreur JavaScript", () => {
  ok(PV, "aperçu du tableau de bord non chargé (tests/preview.html)");
  ok(!PO.scenarioError, `scénario interrompu : ${PO.scenarioError}`);
  eq(PO.firstErrors, []); eq(PO.errors, []);
});
test("revue 23/12 — pages : titres et adresses du site jamais interprétés", () => {
  const x = PO.xss || {};
  ok(x.shown, "titre à balises non affiché tel quel"); eq(x.ran, null, "code du titre exécuté :");
  ok(PO.xss && !x.jsLink, "adresse javascript: transformée en lien");
  ok(!/innerHTML|insertAdjacentHTML|outerHTML\s*=/.test(DASH_SRC + POPUP_SRC), "HTML injecté dans les pages de l'extension");
});
test("revue 23/12 — pages : garde-fous L / L+ et favoris (🗑, prix fixe, fenêtre de défausse)", () => {
  ok(PO.trashL, "🗑 actif sur une L / L+"); eq(PO.fixedBtn, 1, "bouton « Prix fixe… » :");
  ok(/^Défausser 4 exemplaire\(s\) de 2 carte\(s\) \?/.test(PO.discardModal || ""), `titre de la fenêtre : ${String(PO.discardModal).slice(0, 60)}`);
  ok(/1 ex\. sur 2/.test(PO.discardModal || "") && /3 ex\. sur 4/.test(PO.discardModal || ""), "exemplaires à défausser / possédés absents");
  ok(PO.discardModal && !/Arsène|Jeanne|Cléopâtre|Alexandre/.test(PO.discardModal), "L / L+ ou favori proposés à la défausse");
  ok(/rows = discardRows\.filter\(\(c\) => c\.discard > 0 && !neverDiscard\(c\) && !c\.starred\)/.test(DASH_SRC), "garde-fou de la fenêtre de défausse absent");
  ok(/finally \{ chrome\.storage\.onChanged\.removeListener\(onProg\); \}/.test(DASH_SRC), "écouteur de progression de la défausse jamais retiré en cas d'erreur");
});
test("revue 23/12 — pages : écritures du moteur appliquées sans relire le stockage (collection de 11 Mo)", () => {
  ok(PO.logShown, "ligne du journal non affichée"); eq(PO.getsAfterLog, 0, "lectures du stockage après une écriture du journal :");
  const h = DASH_SRC.slice(DASH_SRC.indexOf("async function flushChanges"), DASH_SRC.indexOf('document.addEventListener("visibilitychange"'));
  ok(h.length > 100 && !/chrome\.storage\.local\.get|await load\(/.test(h), "relecture complète du stockage à chaque écriture");
  ok(/pullAgg: \[renderPulls\]/.test(DASH_SRC), "statistiques des tirages non mises à jour (pullAgg)");
  ok(/prices: \[renderJob, renderRanking, renderDiscard, renderPulls, renderProgress, renderKpis, renderWishSales, renderSalesSummary\]/.test(DASH_SRC), "rendus des prix incomplets");
});
test("revue 23/12 — pages : sélection gardée, lignes redessinées seulement si elles changent", () => {
  ok(/\(1\)/.test(PO.selBefore) && PO.selAfter === PO.selBefore, `sélection perdue : ${PO.selBefore} → ${PO.selAfter}`);
  ok(PO.rowKept, "300 lignes reconstruites sans changement visible");
  ok(PO.newSale, "nouvelle enchère non affichée sur sa ligne");
});
test("revue 23/12 — pages : onglet caché sans rendu, rendu au plus tard 2 s pendant des écritures rapprochées", () => {
  ok(PO.hiddenSkipped, "rendu fait onglet caché"); ok(PO.hiddenApplied, "changements perdus au retour sur l'onglet");
  ok(/Prix : \d+ \/ 99/.test(PO.burstLabel || ""), `rendu repoussé sans fin par les écritures rapprochées : « ${PO.burstLabel} »`);
});
test("revue 23/12 — pages : règles d'étiquetage changées par HubMasters pendant que la page est ouverte", () => {
  ok(PO.rulesTaken, "brouillon intact non remplacé par les règles du hub");
  ok(/modifiées ailleurs/.test(PO.rulesWarn || "") && PO.rulesKept === "volcan*, cratère", "brouillon modifié écrasé ou sans avertissement");
});
test("revue 23/12 — pages : descriptions longues lues à la demande, recherche après la frappe", () => {
  eq(PO.sumBefore, "", "descriptions longues lues au chargement :");
  ok(/Descriptions longues connues/.test(PO.sumAfter || ""), "aperçu de l'étiquetage sans les descriptions");
  ok(PO.searchImmediate > 1, "tri relancé à chaque lettre");
  eq(PO.searchRows, ["James A. Garfield"]);
});
test("revue 23/12 — pages : messages refusés rattrapés, popup sans rendus en parallèle", () => {
  for (const [name, src] of [["dashboard.js", DASH_SRC], ["popup.js", POPUP_SRC]])
    ok(/const send = \(msg\) => chrome\.runtime\.sendMessage\(msg\)\.catch\(/.test(src), `${name} : message refusé non rattrapé`);
  ok(/const b = e\.currentTarget; b\.disabled = true;/.test(DASH_SRC) && !/e\.currentTarget\.textContent = "échec"/.test(DASH_SRC), "« à recharger » : bouton lu après l'attente");
  ok(/if \(rendering\) \{ renderAgain = true; return rendering; \}/.test(POPUP_SRC), "popup : rendus en parallèle");
  ok(/staleAskedFor !== state\.running/.test(POPUP_SRC), "popup : releaseStaleRun envoyé à chaque rendu");
  ok(/changes\.snipeSpend/.test(POPUP_SRC), "popup : « Gagné aujourd'hui » non mis à jour");
  ok(!/accepte aussi les anciennes sauvegardes/.test(DASH_HTML), "aide de l'import : anciennes sauvegardes annoncées alors qu'elles sont refusées");
});

// Complément (demande du coordinateur) : commande du hub renvoyée après la perte de son accusé final → jamais refaite.
const REVUE_REPLAY = await (async () => {
  try {
    let store = [];
    const mutate = async (_k, _f, up) => { const n = up(store); store = n; return n; };
    const get = async () => store;
    const m = new Function("mutate", "get", `${bgBody("function recapDoneNote")}\n${bgBody("async function recapDoneGet")}\nconst RECAP_DONE_MAX = 3;\nreturn { recapDoneNote, recapDoneGet };`)(mutate, get);
    await m.recapDoneNote("a", "tradeSend", "started", "");
    await m.recapDoneNote("a", "tradeSend", "done", "trade:t1;w:500");
    await m.recapDoneNote("b", "discard", "started", "");
    await m.recapDoneNote("c", "tags", "busy", "occupé");        // occupé : rien noté
    await m.recapDoneNote("d", "collection", "done", "12 pages");
    await m.recapDoneNote("e", "prices", "done", "x");
    await m.recapDoneNote("f", "help", "done", "y");             // 3 au plus (ici) : les plus anciennes partent
    const ids = store.map((x) => x.id);
    await m.recapDoneNote("f", "help", "busy", "");               // « occupé » après coup : note effacée
    return { ids, afterBusy: store.map((x) => x.id), a: null, gotE: (await m.recapDoneGet("e")).message };
  } catch (e) { return { err: String(e && e.message || e) }; }
})();
test("revue 23/12 (complément) : commande du hub déjà terminée renvoyée → rien refait, même réponse", () => {
  const replay = bgFn("recapReplay");
  eq(replay({ id: "a", status: "done", message: "trade:t1;w:500" }, "tradeSend"), { status: "done", message: "trade:t1;w:500" }, "échange terminé :");
  eq(replay({ status: "error", message: "refusée" }, "fixedSale"), { status: "error", message: "refusée" }, "erreur :");
  eq(replay({ status: "cancelled", message: "arrêtée" }, "discard").status, "cancelled");
  // Commencée puis coupée (redémarrage) : une action n'est jamais relancée ; une lecture l'est.
  for (const k of ["discard", "tags", "tradeSend", "tradeAccept", "fixedSale"]) eq(replay({ status: "started" }, k).status, "error", `${k} relancé :`);
  for (const k of ["collection", "prices", "help", "tradeReceive", "rules"]) eq(replay({ status: "started" }, k), null, `${k} non relancé :`);
  eq(replay(null, "tradeSend"), null, "nouvelle demande :");
  const r = REVUE_REPLAY;
  ok(!r.err, r.err);
  eq([r.ids, r.afterBusy, r.gotE], [["d", "e", "f"], ["d", "e"], "x"], "mémoire des demandes :");
  // Branchement : note écrite AVANT l'accusé, contrôle avant toute exécution, demande « en cours » marquée avant l'accusé.
  const poll = bgBody("async function recapPoll");
  ok(/const ack = async \(status, message = ""\) => \{\n\s+await recapDoneNote\(cmd\.id, cmd\.kind, status, message\)/.test(poll), "résultat noté après l'accusé (perdu si l'extension s'arrête)");
  const i = poll.indexOf("recapReplay(await recapDoneGet(cmd.id), cmd.kind)");
  ok(i > poll.indexOf("if (recapCurrent === cmd.id)") && i < poll.indexOf('if (cmd.kind === "rules")') && i < poll.indexOf('if (cmd.kind === "fixedSale")'), "contrôle placé après une exécution possible");
  ok(!/await ack\("started"\);\n\s+recapCurrent = cmd\.id;/.test(poll) && (poll.match(/recapCurrent = cmd\.id;[^\n]*\n\s+await ack\("started"\);/g) || []).length === 4, "demande pas encore « en cours » pendant son accusé de départ");
  ok(/"recapDone"/.test(BG_SRC) && !/"recapDone"/.test(BG_SRC.slice(BG_SRC.indexOf("const SYNC_KEYS"), BG_SRC.indexOf("const SYNC_KEYS") + 400)), "mémoire des demandes envoyée au hub");
});

// ------------------------------------------------------------------ revue 23/12 — page
// content.js exécuté dans un cadre (DOM synthétique : tuiles « glow- », faux chrome.*) : prix posés sur les cartes visibles,
// aucun écouteur chrome.storage.onChanged, collection relue à la demande, seules les différences de la page Collection envoyées.
const PAGE_SIM = await (async () => {
  const r = { errs: [], onChanged: 0, colGets: 0, colStorageGets: 0, sent: [], keysAsked: 0 };
  try {
    const f = document.createElement("iframe");
    f.style.cssText = "position:fixed;left:0;top:0;width:1000px;height:700px;border:0;z-index:9";   // visible : les cartes hors écran ne sont pas traitées
    document.body.append(f);
    const w = f.contentWindow, d = f.contentDocument;
    d.open(); d.write("<!doctype html><html><body style='margin:0'><div id='g'></div></body></html>"); d.close();
    let html = "";
    for (let i = 0; i < 400; i++) html += `<div class="relative glow-${["c", "r", "l"][i % 3]}" style="height:180px"><span>${["C", "R", "L"][i % 3]}</span><p>Carte ${i}</p><span>ATK 3</span></div>`;
    d.getElementById("g").innerHTML = html;
    const id = (i) => `${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`;
    const items = Array.from({ length: 400 }, (_, i) => ({ id: `u${i}`, cardId: id(i), title: `Carte ${i}`, rarity: ["C", "R", "L"][i % 3], tags: i === 1 ? ["cap"] : [], starred: false, count: 1 }));
    const store = { settings: { showSitePrices: true, showSiteKeywords: true }, tagLog: [{ title: "Carte 1", tag: "cap", keyword: "mot" }], sharedKw: { map: {}, byTitle: {} } };
    // 0.79.0 : collection tenue par le service worker (lib/colstore.js), copie réduite demandée par « collectionLite »
    const swCol = CS.createColStore({ table: fakeColTable(), storage: fakeColStorage(), delayMs: 1e9 });
    swCol.set({ items });
    w.addEventListener("error", (e) => r.errs.push(String(e.message)));
    w.addEventListener("unhandledrejection", (e) => r.errs.push(String(e.reason && (e.reason.stack || e.reason))));
    w.chrome = {
      runtime: { id: "essai", onMessage: { addListener() {} }, sendMessage: async (m) => {
        if (m.cmd === "priceLabels") { r.keysAsked += m.keys.length; return Object.fromEntries(m.keys.map((k) => [k, "12 W"])); }
        if (m.cmd === "collectionLite") { r.colGets += 1; return JSON.parse(JSON.stringify({ items: await swCol.lite() })); }
        if (m.type === "wma-collection-seen") r.sent.push(m.items.map((x) => x.id));
        return null;
      } },
      storage: {
        local: { get: async (keys) => { const ks = typeof keys === "string" ? [keys] : keys; if (ks.includes("collection")) r.colStorageGets += 1;
          return JSON.parse(JSON.stringify(Object.fromEntries(ks.filter((k) => k in store).map((k) => [k, store[k]])))); }, set: async (o) => Object.assign(store, o) },
        onChanged: { addListener() { r.onChanged += 1; } },
      },
    };
    const wait = (ms) => new Promise((ok2) => setTimeout(ok2, ms));
    // Visibilité simulée (les images du navigateur sans affichage ne sont pas garanties en temps virtuel) : cartes dont le haut
    // est à moins de 1 500 px = visibles, signalées comme le ferait IntersectionObserver (de façon asynchrone).
    w.IntersectionObserver = class { constructor(cb) { this.cb = cb; } observe(t) { setTimeout(() => this.cb([{ target: t, isIntersecting: t.getBoundingClientRect().top < 1500 }], this), 20); } unobserve() {} disconnect() {} };
    w.eval(CONTENT_SRC);
    await wait(2600);
    const badges = () => d.querySelectorAll("[data-wma-price]").length;
    r.priced = badges(); r.kw = [...d.querySelectorAll("[data-wma-kw]")].map((b) => b.textContent);
    r.colGetsStart = r.colGets;
    const page = (list) => w.eval(`window.postMessage(${JSON.stringify({ __wma: "myCollectionPage", items: list })}, location.origin)`);   // envoyé depuis le cadre (e.source === window)
    const row = (i, extra = {}) => ({ id: `u${i}`, card_id: id(i), count: 1, starred: false, tags: i === 1 ? [{ name: "cap" }] : [], card: { id: id(i), rarity: ["C", "R", "L"][i % 3] }, ...extra });
    page([row(0), row(1), row(2, { tags: [{ name: "garder" }] }), row(999)]);   // 0 et 1 identiques, 2 changée, 999 inconnue
    await wait(200);
    page([row(0), row(1), row(2, { tags: [{ name: "garder" }] })]);              // même page revue : rien à renvoyer
    await wait(200);
    store.colRev = 1; store.settings = { showSitePrices: false, showSiteKeywords: true };
    await wait(6000);
    r.pricedAfterOff = badges(); r.colGetsEnd = r.colGets; r.tiles = 400;
    f.remove();
  } catch (e) { r.errs.push(`banc : ${e.message}`); }
  return r;
})();
test("revue 23/12 — page : content.js dans un cadre (cartes visibles, aucun onChanged, collection à la demande, différences seules)", () => {
  eq(PAGE_SIM.errs, [], "erreurs JavaScript :");
  eq(PAGE_SIM.onChanged, 0, "écouteurs chrome.storage.onChanged :");
  ok(PAGE_SIM.priced > 0 && PAGE_SIM.priced < PAGE_SIM.tiles, `prix sur ${PAGE_SIM.priced} cartes (seulement les visibles attendues sur ${PAGE_SIM.tiles})`);
  ok(PAGE_SIM.keysAsked < PAGE_SIM.tiles, `${PAGE_SIM.keysAsked} clés de prix demandées pour ${PAGE_SIM.tiles} cartes`);
  eq(PAGE_SIM.kw, ["mot"], "mot-clé de la carte étiquetée par une règle :");
  eq(PAGE_SIM.colGetsStart, 1, "collection lue au chargement :");
  eq(PAGE_SIM.sent, [["u2"]], "cartes de la page Collection envoyées au service worker :");
  eq(PAGE_SIM.pricedAfterOff, 0, "prix encore affichés après « prix sur le site » décoché :");
  eq(PAGE_SIM.colGetsEnd, 2, "collection relue après colRev :");
  eq(PAGE_SIM.colStorageGets, 0, "collection lue dans chrome.storage (0.79.0 : dans la base de l'extension, demandée au service worker) :");
});
test("revue 23/12 — page : content.js sans écouteur onChanged, scans limités aux fenêtres, relectures bornées", () => {
  ok(!/chrome\.storage\.onChanged\.addListener/.test(CONTENT_SRC), "écouteur chrome.storage.onChanged présent (reçoit toute la collection à chaque écriture)");
  ok(!/chrome\.storage\.local\.get\(\[[^\]]*"collection"/.test(CONTENT_SRC), "collection lue à chaque chargement de page");
  ok(/const STORE_FAST = \[[^\]]*"colRev"/.test(CONTENT_SRC), "révision de la collection non suivie");
  ok(/new IntersectionObserver\(/.test(CONTENT_SRC) && /const tiles = visibleTiles\(all\);/.test(CONTENT_SRC), "toutes les cartes de la page lues à chaque passage");
  ok(/keys: \[\.\.\.new Set\(todo\)\]\.slice\(0, 500\)/.test(CONTENT_SRC), "demandes de prix de plus de 500 clés");
  ok(/if \(!onTrades && !onProfile && !overlays\.length\) \{ selection\.clear\(\); return; \}/.test(CONTENT_SRC), "page entière parcourue toutes les 2 s hors échanges");
  ok(/tradesAt = Date\.now\(\);\n\s+try \{/.test(CONTENT_SRC) && /if \(!res\.ok\) throw/.test(CONTENT_SRC), "/api/trades relu toutes les 2 s en cas d'échec");
  ok(/asked\.set\(`\$\{c\.cardId\}\|\$\{c\.rarity\}`, Date\.now\(\) \+ 60000\)/.test(CONTENT_SRC), "prix en échec redemandés à chaque passage");
  ok(/if \(idx\.size > IDX_MAX\)/.test(CONTENT_SRC) && /if \(labels\.size > LABELS_MAX\) labels\.clear\(\);/.test(CONTENT_SRC), "index ou cache des prix sans limite");
  // Différences de la page Collection : mêmes champs que mergeSeenCollection (service worker).
  const a = CONTENT_SRC.indexOf("const tagNamesOf = "), b = CONTENT_SRC.indexOf("    window.addEventListener", a);
  const seenDiff = new Function(CONTENT_SRC.slice(a, b) + "\nreturn seenDiff;")();
  const byKey = new Map([["g1|C|false", { id: "u1", tags: ["a", "b"], starred: false, count: 2 }], ["g2|R|false", { id: "u2", tags: [], starred: false, count: 1 }],
    ["g4|L|false", { id: "u4", tags: ["Légendaire"], starred: false, count: 1 }], ["g4|L|true", { id: "u5", tags: [], starred: true, count: 1 }]]);
  const row = (cid, r, x) => ({ card_id: cid, card: { id: cid, rarity: r }, ...x });
  eq(seenDiff([row("g1", "C", { id: "u1", tags: [{ name: "b" }, "a"], starred: false, count: 2 }), row("g2", "R", { id: "u2", tags: [], count: 1 })], byKey).length, 0, "identiques :");
  eq(seenDiff([row("g2", "R", { id: "u9", tags: [], count: 1 })], byKey).map((x) => x.id), ["u9"], "nouvel exemplaire :");
  eq(seenDiff([row("g2", "R", { id: "u9", tags: [], count: 1 })], byKey).length, 0, "copie locale mise à jour :");
  eq(seenDiff([row("g1", "C", { id: "u1", tags: [{ tag: { name: "a" } }], starred: true, count: 2 })], byKey).length, 1, "favori / étiquette :");
  eq(seenDiff([row("g3", "C", { id: "u3", tags: [] })], byKey).length, 0, "carte absente localement :");
  // L et L+ de la même carte : chacune comparée à sa propre ligne (sinon renvoyées à chaque affichage).
  const lp = [row("g4", "L", { id: "u4", tags: ["Légendaire"], count: 1 }), row("g4", "L", { id: "u5", tags: [], starred: true, count: 1, is_shiny: true })];
  eq(seenDiff(lp, byKey).length, 0, "L / L+ identiques :");
});
// hook.js exécuté avec un faux fetch : une seule lecture du corps, messages attendus.
const HOOK_SIM = await (async () => {
  const posted = [], r = { posted, clones: 0, errs: [] };
  try {
    const body = { collection: [{ id: "u1", card_id: "g1", count: 1, starred: false, tags: [{ name: "x" }], card: { id: "g1", wikipedia_title: "Azur", rarity: "C" } }] };
    const fakeRes = (obj, status = 200) => { const res = new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } }); const c = res.clone.bind(res); res.clone = () => { r.clones += 1; return c(); }; return res; };
    const responses = { "/api/my-collection?page=2": fakeRes(body), "/api/packs/open": fakeRes({ cards: [{ id: "g2", wikipedia_title: "Bravo", rarity: "R" }] }), "/collection": fakeRes({}), "/api/cards?page=0": fakeRes({}, 500) };
    const win = { fetch: async (u) => responses[u], postMessage: (m) => posted.push(m) };
    new Function("window", "location", HOOK_SRC)(win, { origin: "https://www.wiki-masters.com" });
    for (const u of Object.keys(responses)) await win.fetch(u, u === "/api/packs/open" ? { method: "POST" } : undefined);
    await new Promise((ok2) => setTimeout(ok2, 100));
  } catch (e) { r.errs.push(e.message); }
  return r;
})();
test("revue 23/12 — page : hook.js lit chaque réponse une seule fois, ignore les pages et les erreurs", () => {
  eq(HOOK_SIM.errs, []);
  eq(HOOK_SIM.clones, 2, "clones (collection + paquet, un chacun) :");
  const kinds = HOOK_SIM.posted.map((m) => m.__wma).sort();
  eq(kinds, ["cardList", "cardList", "cardsQuery", "myCollectionPage", "pack"], "messages :");
  ok(HOOK_SIM.posted.find((m) => m.__wma === "myCollectionPage").items[0].tags[0].name === "x", "étiquettes de la page Collection perdues");
  ok(HOOK_SIM.posted.find((m) => m.__wma === "pack").json.cards.length === 1, "réponse du paquet perdue");
  eq((HOOK_SRC.match(/res\.clone\(\)\.json\(\)/g) || []).length, 1, "lectures JSON du corps dans hook.js :");
});
test("revue 23/12 — page : logic.js — étiquetage auto rapide et identique, L+ jamais fondue dans la L", () => {
  const rules = [{ tag: "a", keywords: "port*, *gare*, -aerogare, -saint jean", where: "both" }, { tag: "b", keywords: "jean, -jean de", where: "title" }, { tag: "c", keywords: "*guerre*, -*podrome", where: "desc" }];
  const t = (title, category = "") => L.matchTagRules({ title, category }, rules).map((m) => m.tag);
  eq(t("Aérogare de Porto"), ["a"]); eq(t("Gare de Lyon"), ["a"]); eq(t("Saint Jean de Luz"), []); eq(t("Jean Arp"), ["b"]);
  eq(t("Bataille", "guerre de Cent Ans"), ["c"]); eq(t("Aéroport"), []);
  // 5 000 cartes × 20 règles de 16 mots : les mots-clés ne sont plus analysés à chaque carte (avant : ~0,8 s ici, 4,2 s sur une grosse collection).
  const many = Array.from({ length: 20 }, (_, i) => ({ tag: "t" + i, keywords: Array.from({ length: 15 }, (_, k) => `mot${i}x${k}*`).join(", ") + ", -exclu", where: "both" }));
  const cards = Array.from({ length: 5000 }, (_, i) => ({ userCardId: "u" + i, title: `Carte ${i} de la rivière`, category: "Lieu", rarity: "C", tags: [] }));
  const t0 = performance.now(); L.planTagging(cards, many); const ms = performance.now() - t0;
  ok(ms < 1500, `planTagging : ${Math.round(ms)} ms pour 5 000 cartes`);
  // R13 : L+ tirée alors que la L est possédée → entrée à part, brillante, jamais vendue par la boucle.
  const items = [{ id: "u1", cardId: "g1", title: "Tikal", rarity: "L", count: 1, shiny: false, tags: [] }];
  const out = L.addPackToCollection(items, [{ id: "g1", rarity: "L", is_shiny: true, user_card_id: "u2", wikipedia_title: "Tikal" }, { id: "g1", rarity: "L", user_card_id: "u3", wikipedia_title: "Tikal" }]);
  eq(out.map((c) => [c.id, c.count, c.shiny]), [["u1", 2, false], ["u2", 1, true]]);
  ok(L.isLPlus(out[1]) && !L.isLPlus(out[0]), "L+ non reconnue");
  const plan = L.sellLoopPlan(out.map((c) => ({ ...c, obtainedAt: "2026-01-01T00:00:00Z" })), { "g1|L": { avg: 5000, count: 5, total: 9, spanWeeks: 8, min: 4000, max: 6000, period: "semaine" } }, new Set(), { startPct: 100, floorPct: 80 }, 5);
  eq(plan.map((p) => p.row.id), ["u1"], "vente en boucle : ");
});

// ------------------------------------------------------------------ validation 23/12 (relecture finale du lot 0.77.0)
// Écriture différée de la collection exécutée sur sa source : écritures en série, flushCollection rend la main seulement
// quand la collection est écrite (même si l'écriture a été lancée par un autre appelant), nouvel essai après un échec.
const VALID_FLUSH = await (async () => {
  try {
    // 0.79.0 : exécuté sur lib/colstore.js (écriture différée sortie de background.js) ; écritures dans la table simulée.
    const writes = [], waiters = [];
    const tb = { rows: async () => [], apply: (plan) => { writes.push(plan.puts.map(([, r]) => r.c.id).join("")); return new Promise((res, rej) => waiters.push({ res, rej })); } };
    const m = CS.createColStore({ table: tb, storage: fakeColStorage(), delayMs: 1e9 });
    const st = () => ({ colPending: m.isPending(), timer: m.hasTimer(), writing: m.isWriting() });
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const col = (id) => ({ items: [{ id }] });
    const done = { p2: false, p3: false };
    m.set(col("A"));
    const p1 = m.flush();
    await tick();
    m.set(col("B"));
    const p2 = m.flush().then(() => { done.p2 = true; });
    const p3 = m.flush().then(() => { done.p3 = true; });
    await tick();
    const whileFirst = { writes: writes.slice(), p2: done.p2, p3: done.p3 };   // 2e écriture pas encore partie
    waiters[0].res(); await p1; await tick();
    const afterFirst = { writes: writes.slice(), p3: done.p3 };                // B partie, p3 attend encore
    waiters[1].res(); await p2; await p3;
    m.set(col("C"));
    const p4 = m.flush();
    await tick(); waiters[2].rej(new Error("disque plein"));
    let failed = false; try { await p4; } catch (_e) { failed = true; }
    const afterFail = st();
    const p5 = m.flush(); await tick(); waiters[3].res(); await p5;
    return { whileFirst, afterFirst, failed, afterFail, writes, end: st() };
  } catch (e) { return { err: String(e && e.stack || e) }; }
})();
test("validation 23/12 : collection — écritures en série, flushCollection attend l'écriture en cours, nouvel essai après échec", () => {
  const r = VALID_FLUSH;
  ok(!r.err, r.err);
  eq(r.whileFirst, { writes: ["A"], p2: false, p3: false }, "pendant la 1re écriture :");
  eq(r.afterFirst, { writes: ["A", "B"], p3: false }, "flushCollection rendue avant la fin de l'écriture en cours :");
  ok(r.failed && r.afterFail.colPending && r.afterFail.timer, `échec d'écriture non repris : ${JSON.stringify(r.afterFail)}`);
  eq(r.writes, ["A", "B", "C", "C"], "écritures :");
  eq(r.end, { colPending: false, timer: false, writing: false }, "état final :");
});
test("validation 23/12 : page Collection — exemplaires en double comparés chacun à sa ligne (identifiant d'abord)", () => {
  const a = CONTENT_SRC.indexOf("const tagNamesOf = "), b = CONTENT_SRC.indexOf("    window.addEventListener", a);
  const seenDiff = new Function(CONTENT_SRC.slice(a, b) + "\nreturn seenDiff;")();
  // Deux entrées locales pour g1|C (clé partagée → null), une pour g2|R.
  const e1 = { id: "u1", tags: ["a"], starred: false, count: 1 }, e2 = { id: "u2", tags: [], starred: true, count: 1 }, e3 = { id: "u3", tags: [], starred: false, count: 1 };
  const byId = new Map([["u1", e1], ["u2", e2], ["u3", e3]]);
  const byKey = new Map([["g1|C|false", null], ["g2|R|false", e3]]);
  const row = (cid, r, x) => ({ card_id: cid, card: { id: cid, rarity: r }, ...x });
  const page = [row("g1", "C", { id: "u1", tags: ["a"], count: 1 }), row("g1", "C", { id: "u2", tags: [], starred: true, count: 1 })];
  eq(seenDiff(page, byKey, byId).length, 0, "doublons identiques renvoyés :");
  eq(seenDiff(page, byKey, byId).length, 0, "doublons renvoyés au 2e affichage :");
  eq(seenDiff([row("g1", "C", { id: "u9", tags: [], count: 1 })], byKey, byId).length, 0, "nouvel exemplaire d'une carte en double (le service worker l'ignore) :");
  // Exemplaire rendu sous un nouvel identifiant (une seule entrée locale) : envoyé une fois, index à jour.
  eq(seenDiff([row("g2", "R", { id: "u7", tags: [], count: 1 })], byKey, byId).map((x) => x.id), ["u7"], "identifiant changé :");
  ok(byId.get("u7") === e3 && !byId.has("u3"), "index par identifiant non mis à jour");
  eq(seenDiff([row("g2", "R", { id: "u7", tags: [], count: 1 })], byKey, byId).length, 0, "renvoyé au 2e affichage :");
  // Même lot : une entrée reconnue par son identifiant n'est pas reprise par un autre exemplaire (comme mergeSeenItems).
  eq(seenDiff([row("g2", "R", { id: "u7", tags: [], count: 1 }), row("g2", "R", { id: "u8", tags: [], count: 1 })], byKey, byId).length, 0, "entrée reprise deux fois :");
  ok(/seenDiff\(items, colByKey, colById\)/.test(CONTENT_SRC) && /colByKey\.set\(k, colByKey\.has\(k\) \? null : c\)/.test(CONTENT_SRC), "index par identifiant non branché");
});
test("validation 23/12 : signal de vie, lectures de la page au plafond du compte", () => {
  const ev = bgBody("async function onSnipeEvent");
  ok(/patchSnipe\(sn0\.id, \(x\) => \(x\.status === "active" && x\.auctionId === m\.auctionId \? \{ endAt: m\.endAt \} : \{\}\)\)/.test(ev), "signal de vie tardif : heure de fin remise sur l'enchère suivante");
  ok(/const gap = pageReadAt \+ await pageGapMs\(\) - Date\.now\(\);/.test(CONTENT_SRC) && /Math\.ceil\(60000 \/ \(lim - 1\)\)/.test(CONTENT_SRC), "lectures de la page plus rapides que le plafond du compte (12 / min)");
  ok(/await send\(\{ cmd: "flushCollection" \}\);\n\s+const storage = await chrome\.storage\.local\.get\(null\);/.test(DASH_SRC) && /flushCollection: async \(\) => \{ await readCollection\(\); return \{ ok: true \}; \}/.test(BG_SRC), "export sans la collection en attente");   // 0.79.0 : migration faite avant
});

// 0.77.0 (validation 23/12) : vente en boucle jamais relancée pendant la pause de nuit (enchère auto gagnée la nuit).
test("0.77.0 : aucune mise en vente en boucle pendant la pause de nuit", () => {
  const f = BG_SRC.slice(BG_SRC.indexOf("async function sellLoopTickNow"), BG_SRC.indexOf("async function sellLoopTickNow") + 1500);
  ok(/if \(discardActive\) return 0;[^\n]*\n(\s*\/\/[^\n]*\n)*\s*if \(await nightPauseNow\(\)\) return 0;/.test(f), "vente en boucle possible la nuit");
  ok(f.indexOf("await nightPauseNow()") < f.indexOf("for (const f of a.finished"), "contrôle de nuit placé après le traitement des enchères");
});

test("0.78.0 : envois au hub en attente gardés à travers un rechargement de l'extension ; thème des fêtes masqué sans rechargement", () => {
  const f = BG_SRC.slice(BG_SRC.indexOf("async function reloadExtension"), BG_SRC.indexOf("async function reloadExtension") + 400);
  ok(/await flushLog\(\);/.test(f) && /await flushCollection\(\)/.test(f), "journal ou collection perdus au rechargement");
  ok(/if \(syncDirty\.size\) await chrome\.storage\.local\.set\(\{ syncCarry: \[\.\.\.syncDirty\.keys\(\)\] \}\)/.test(f) && f.indexOf("syncCarry") < f.indexOf("chrome.runtime.reload()"), "clés en attente perdues (stockage de session vidé par le rechargement)");
  ok(/chrome\.storage\.local\.get\("syncCarry"\)/.test(BG_SRC) && /syncMark\(syncCarry\.filter/.test(BG_SRC) && /chrome\.storage\.local\.remove\("syncCarry"\)/.test(BG_SRC), "clés gardées non reprises au démarrage");
  ok((BG_SRC.match(/chrome\.runtime\.reload\(\)/g) || []).length === 2 && /reloadExtension\(\)\.catch\(\(\) => chrome\.runtime\.reload\(\)\)/.test(BG_SRC), "rechargement direct qui perd les envois en attente");
  ok(/await reloadExtension\(\);   \/\/ journal/.test(BG_SRC) && /différent de sa version \(\$\{mv\}\) : rechargement`\);\n  await reloadExtension\(\);/.test(BG_SRC), "mise à jour ou code différent : rechargement sans garder les envois");
  ok(!/wma-holiday-reload/.test(BG_SRC), "ancien message de rechargement de la page encore traité");
  ok(/setInterval\(\(\) => \{ if \(holidayWant === "off" && alive\(\) && !document\.getElementById\("wma-holiday-off"\)\) applyHoliday\("off"\); \}, 10000\);/.test(CT2), "feuille de style retirée par la page non reposée");
  ok(/else if \(v === "on" && st\) st\.remove\(\);/.test(CT2), "réactivation : feuille de style laissée");
  // repère « tout ce qui a été écrit avant cet instant est envoyé » (collection puis prix)
  const sp = BG_SRC.slice(BG_SRC.indexOf("async function syncPushNow"), BG_SRC.indexOf("async function snipeBidSoon"));
  ok(sp.indexOf("const readAt = Date.now();") > sp.indexOf("const vers0") && sp.indexOf("const readAt = Date.now();") < sp.indexOf("await chrome.storage.local.get(others)"), "heure de lecture prise après la lecture des valeurs");
  ok(/\{ skipped = true; continue; \}/.test(sp) && /\$\{skipped \? "" : `,"upto":\$\{readAt\}`\}/.test(sp), "repère envoyé alors que des clés sont remises à plus tard");
  ok(/\.\.\.\(!syncReady \|\| syncFresh \|\| syncDirty\.size \|\| syncRun \? \{\} : \{ syncUpto: Date\.now\(\) \}\)/.test(BG_SRC), "contact sans envoi en attente : repère non donné (ou donné pendant un envoi / avant la fin du démarrage)");   // 0.79.1
});

// ------------------------------------------------------------------ 0.79.0 : collection ligne par ligne
// lib/colstore.js exécuté sur une table simulée (mêmes méthodes et mêmes copies qu'IndexedDB ; la vraie base est vérifiée
// par tests/idb.html, lancé par tools/run_tests.sh sans temps virtuel). Données discrètes et naturelles.
const COL63 = await (async () => {
  const out = {};
  const RAR = ["C", "PC", "R", "SR", "UR", "L"];
  const mk = (i, extra = {}) => ({ id: `e${String(i).padStart(5, "0")}`, cardId: `c${i % 700}`, title: `Abbaye de Valmont ${i}`, rarity: RAR[i % 6], image: null,
    url: null, category: "Lieu", count: 1 + (i % 3), starred: i % 37 === 0, shiny: false, tags: i % 5 ? [] : ["Histoire"], obtainedAt: `2026-12-${String(1 + (i % 22)).padStart(2, "0")}T10:00:00Z`, ...extra });
  const J = CS.colText;   // champs du haut triés : la relecture les remet avant « items » (sans effet pour les lecteurs ni le hub)
  const fromTable = (tb) => CS.collectionFromRows([...tb.m.keys()].sort((a, b) => (typeof a === typeof b ? (a < b ? -1 : a > b ? 1 : 0) : typeof a === "number" ? -1 : 1)).map((k) => [k, structuredClone(tb.m.get(k))]));
  const newSw = (tb, old) => CS.createColStore({ table: tb, storage: fakeColStorage(old), delayMs: 1e9 });
  try {
    // 1. Migration : clé de chrome.storage.local (doublons d'identifiant comme sur T) → table, vérifiée, clé retirée.
    const items = Array.from({ length: 1200 }, (_, i) => mk(i));
    items.splice(400, 0, { ...mk(7), count: 9 });
    items.splice(900, 0, { ...mk(7), tags: ["Garder"] });
    items.push(mk(55));
    const old = { items, loadedAt: 1797781731210, complete: true };
    const tb = fakeColTable(), st = fakeColStorage(structuredClone(old)), logs = [];
    const s1 = CS.createColStore({ table: tb, storage: st, delayMs: 1e9, log: (l, m) => logs.push(m) });
    const got = await s1.read();
    out.mig = { same: J(got) === J(old), removed: st.removed, applies: tb.applies.map((a) => [a.clear, a.puts.length, a.strict]), rows: tb.m.size,
      dup: [...tb.m.keys()].filter((k) => typeof k === "string" && k.startsWith("e00007#")).sort(), logged: logs.some((m) => /rangée dans la base locale \(1203 carte/.test(m)) };
    const s1b = newSw(tb);   // nouveau service worker : relecture de la table
    const base = await s1b.read();
    out.reread = [J(base) === J(old), tb.applies.length];
    // 2. Seules les lignes changées : 10 cartes modifiées (comparaison avec la table relue au redémarrage).
    tb.applies.length = 0;
    const it2 = base.items.slice();
    for (const i of [3, 50, 120, 400, 401, 777, 900, 1000, 1100, 1199]) it2[i] = { ...it2[i], tags: ["Vendue bientôt"] };
    s1b.set({ ...base, items: it2 }); await s1b.flush();
    const sum = () => tb.applies.map((a) => `${a.clear ? "vidée " : ""}+${a.puts.length} -${a.dels.length}${a.meta ? " meta" : ""}`);
    out.ten = sum(); tb.applies.length = 0;
    const it3 = [...it2, mk(5000)];                              // paquet : carte ajoutée en fin
    s1b.set({ ...base, items: it3 }); await s1b.flush();
    const it4 = it3.filter((_c, i) => i !== 10);                  // vente : carte retirée
    s1b.set({ ...base, items: it4 }); await s1b.flush();
    const it5 = [...it4.slice(0, 600), mk(6000), ...it4.slice(600)];   // carte reçue insérée au milieu
    s1b.set({ ...base, items: it5 }); await s1b.flush();
    const it6 = it5.map((c) => ({ ...c }));                       // rechargement complet : nouveaux objets, mêmes valeurs
    s1b.set({ ...base, items: it6, loadedAt: 1797781999999 }); await s1b.flush();
    const first7 = it6.findIndex((c) => c.id === "e00007");      // 1er doublon retiré : les suivants changent de rang « #n »
    const it7 = it6.filter((_c, i) => i !== first7);
    s1b.set({ ...base, items: it7, loadedAt: 1797781999999 }); await s1b.flush();
    out.steps = sum();
    out.afterSteps = J(fromTable(tb).col) === J(await s1b.read());
    out.restart = J(await newSw(tb).read()) === J({ ...base, items: it7, loadedAt: 1797781999999 });
    // 3. Migrations coupées : reprise sans perte ni doublon.
    const cut = {};
    const tbA = fakeColTable(); tbA.fail = true;
    const stA = fakeColStorage(structuredClone(old));
    const sA = CS.createColStore({ table: tbA, storage: stA, delayMs: 1e9 });
    cut.duringWrite = [J(await sA.read()) === J(old), stA.removed, tbA.m.size];   // écriture refusée (Chrome fermé) : ancienne clé lue, gardée
    // Nouvel essai de migration pas avant 10 min (sinon toute la collection réécrite à chaque écriture différée)
    sA.set({ ...old, loadedAt: 9 });
    let flushFailed = false;
    await sA.flush().catch(() => { flushFailed = true; });
    cut.backoff = [tbA.calls, flushFailed, sA.isPending(), (await sA.read()).loadedAt];
    tbA.fail = false;
    const stB = fakeColStorage(structuredClone(old));
    let crash = true;
    stB.removeOld = async () => { if (crash) { crash = false; throw new Error("service worker arrêté"); } stB.removed += 1; stB.old = undefined; };
    const sB = CS.createColStore({ table: tbA, storage: stB, delayMs: 1e9 });
    cut.beforeRemove = [J(await sB.read()) === J(old), stB.old !== undefined, tbA.m.size];   // table écrite, clé pas encore retirée
    const sC = CS.createColStore({ table: tbA, storage: stB, delayMs: 1e9 });               // redémarrage : tout refait
    cut.resumed = [J(await sC.read()) === J(old), stB.old === undefined, tbA.m.size, tbA.applies.filter((a) => a.clear).length];
    const sD = newSw(tbA);
    cut.afterRemove = [J(await sD.read()) === J(old), tbA.applies.length];
    out.cut = cut;
    // 4. Relecture identique après 300 changements au hasard (insertions, doublons, retraits, déplacements, copies).
    let seed = 7;
    const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    const tbF = fakeColTable();
    const sF = CS.createColStore({ table: tbF, storage: fakeColStorage(), delayMs: 1e9 });
    let cur = { items: Array.from({ length: 300 }, (_, i) => mk(i)), loadedAt: 1, complete: true };
    let bad = 0, n = 10000;
    for (let step = 0; step < 300; step++) {
      const a = cur.items.slice(), op = rnd(7), i = rnd(a.length + 1), j = rnd(Math.max(1, a.length));
      if (op === 0) a.splice(i, 0, mk(n++));
      else if (op === 1 && a.length) a.splice(i, 0, { ...a[j], count: 1 + rnd(4) });   // doublon d'identifiant
      else if (op === 2 && a.length) a.splice(j, 1);
      else if (op === 3 && a.length) a[j] = { ...a[j], tags: rnd(2) ? ["Échange"] : [], starred: !!rnd(2) };
      else if (op === 4 && a.length) { const [c] = a.splice(j, 1); a.splice(rnd(a.length + 1), 0, c); }
      else if (op === 5) a.push(mk(n++));
      else cur = { ...cur, loadedAt: step };
      cur = { ...cur, items: op === 6 ? a.map((c) => ({ ...c })) : a };
      sF.set(cur);
      if (step % 3 === 2 || step === 299) { await sF.flush(); if (J(fromTable(tbF).col) !== J(cur)) bad += 1; }
    }
    out.fuzz = { bad, restart: J(await newSw(tbF).read()) === J(cur), dupIds: cur.items.length - new Set(cur.items.map((c) => c.id)).size };
    // 5. Rangs à virgule épuisés (80 insertions au même endroit) : renumérotation, ordre gardé.
    const tbR = fakeColTable();
    const sR = CS.createColStore({ table: tbR, storage: fakeColStorage(), delayMs: 1e9 });
    let colR = { items: [mk(1), mk(2)] };
    sR.set(colR); await sR.flush();
    for (let k = 0; k < 80; k++) { colR = { items: [...colR.items.slice(0, 1 + k), mk(100 + k), colR.items[colR.items.length - 1]] }; sR.set(colR); await sR.flush(); }
    out.ranks = { same: J(await newSw(tbR).read()) === J(colR), renumbered: tbR.applies.some((a) => a.puts.length > 40) };
    // 6. Collection effacée puis vide (jamais chargée / chargement sans carte).
    const tbN = fakeColTable();
    const sN = CS.createColStore({ table: tbN, storage: fakeColStorage(), delayMs: 1e9 });
    sN.set({ items: [mk(1)], complete: true }); await sN.flush();
    sN.set(null); await sN.flush();
    const afterNull = [tbN.m.size, await newSw(tbN).read()];
    sN.set({ items: [], complete: false }); await sN.flush();
    out.empty = [afterNull[0], afterNull[1] === undefined, J(await newSw(tbN).read())];
    // 7. Copie réduite pour les onglets du site.
    out.lite = (await (newSw(tb)).lite()).slice(0, 1);
    // 8 bis. Lecture lente de la table : une écriture faite pendant la relecture garde la priorité.
    let release;
    const gate = new Promise((r) => { release = r; });
    const tbS = fakeColTable();
    await tbS.apply(CS.planColFull({ items: [mk(1)] }));
    const sS = CS.createColStore({ table: { rows: async () => { await gate; return tbS.rows(); }, apply: tbS.apply }, storage: fakeColStorage(), delayMs: 1e9 });
    const pr = sS.read();
    sS.set({ items: [mk(2)] });
    release();
    out.slowRead = [(await pr).items[0].id, (await sS.read()).items[0].id];
    // 8. Clés et rangs.
    out.keys = CS.rowKeys([{ id: "a" }, { id: "b" }, { id: "a" }, { id: "a" }]);
    out.planRanks = CS.planRanks(["x#0", "a#0", "b#0", "c#0", "y#0"], new Map([["a#0", { o: 5 }], ["b#0", { o: 2 }], ["c#0", { o: 9 }]]));
  } catch (e) { out.err = String(e && e.stack || e); }
  return out;
})();
test("0.79.0 : migration de la collection vers la base locale — doublons d'identifiant gardés, clé retirée après vérification", () => {
  const r = COL63;
  ok(!r.err, r.err);
  eq(r.mig, { same: true, removed: 1, applies: [[true, 1203, true]], rows: 1204, dup: ["e00007#0", "e00007#1", "e00007#2"], logged: true }, "migration :");
  eq(r.reread, [true, 1], "relecture par un nouveau service worker (sans écriture) :");
});
test("0.79.0 : seules les lignes changées sont écrites (10 cartes, ajout, retrait, insertion, rechargement, doublon)", () => {
  const r = COL63;
  ok(!r.err, r.err);
  eq(r.ten, ["+10 -0"], "10 cartes modifiées :");
  eq(r.steps, ["+1 -0 meta", "+0 -1 meta", "+1 -0 meta", "+0 -0 meta", "+2 -1 meta"], "ajout en fin, retrait, insertion, rechargement complet, 1er doublon retiré :");
  ok(r.afterSteps && r.restart, "table différente de la copie en mémoire");
});
test("0.79.0 : migration coupée (écriture refusée, arrêt avant le retrait de la clé) reprise sans perte ni doublon", () => {
  const c = COL63.cut;
  ok(c, COL63.err);
  eq(c.duringWrite, [true, 0, 0], "écriture refusée :");
  eq(c.backoff, [1, true, true, 9], "migration retentée trop tôt (appels à la table, échec, en attente, copie en mémoire) :");
  eq(c.beforeRemove, [true, true, 1204], "arrêt avant le retrait de la clé :");
  eq(c.resumed, [true, true, 1204, 2], "reprise :");
  eq(c.afterRemove, [true, 2], "après la migration :");
});
test("0.79.0 : relecture identique (ordre, doublons) après 300 changements au hasard ; rangs épuisés ; collection vide", () => {
  const r = COL63;
  ok(!r.err, r.err);
  ok(r.fuzz.bad === 0 && r.fuzz.restart, `relectures différentes : ${JSON.stringify(r.fuzz)}`);
  ok(r.fuzz.dupIds > 5, `trop peu de doublons d'identifiant dans l'essai : ${r.fuzz.dupIds}`);
  eq(r.ranks, { same: true, renumbered: true }, "rangs à virgule épuisés :");
  eq(r.empty, [0, true, CS.colText({ complete: false, items: [] })], "collection effacée puis vide :");
  eq(r.lite, [["e00000", "c0", "Abbaye de Valmont 0", "C", ["Histoire"], true, 1, false]], "copie réduite :");
  eq(r.keys, ["a#0", "b#0", "a#1", "a#2"], "clés des doublons :");
  eq(r.slowRead, ["e00002", "e00002"], "lecture lente de la table qui écrase une écriture plus récente :");
  const pr = r.planRanks;
  // anciens rangs a=5, b=2, c=9 dans l'ordre x, a, b, c, y : une plus longue suite croissante (2 lignes sur 3) est gardée
  ok(pr.every((v, i) => !i || v > pr[i - 1]) && pr[3] === 9 && (pr[1] === 5) !== (pr[2] === 2), `rangs : ${JSON.stringify(pr)}`);
});
test("0.79.0 : vente retirée de la collection — entrées inchangées gardées (même objet), tableau d'origine intact", () => {
  const it = [L.collectionRecord(item("a", "Azur", "C")), L.collectionRecord(item("b", "Bravo", "R", { count: 2 })), L.collectionRecord(item("c", "Charlie", "C"))];
  const r = L.removeSold(it, [{ status: "settled_sold", auctionId: "v1", userCardId: "b", cardId: "c-b", rarity: "R", endedAt: "2026-12-23T09:00:00Z" },
    { status: "settled_sold", auctionId: "v2", userCardId: "c", cardId: "c-c", rarity: "C", endedAt: "2026-12-23T09:00:00Z" }], 0);
  eq(r.items.map((c) => [c.id, c.count, !!c.stale]), [["a", 1, false], ["b", 1, true]]);
  ok(r.items[0] === it[0], "entrée inchangée recopiée (réécrite pour rien dans la table)");
  ok(it.length === 3 && it[1].count === 2 && !it[1].stale, "tableau d'origine modifié");
});
test("0.79.0 : collection jamais réécrite dans chrome.storage.local ; lectures par la table ou le service worker", () => {
  ok(!/storage\.local\.set\(\{[^}]*\bcollection\b/.test(BG_SRC + DASH_SRC + CONTENT_SRC + POPUP_SRC), "écriture de « collection » dans chrome.storage.local");
  ok(/if \(!\("collection" in obj\)\) return chrome\.storage\.local\.set\(obj\);\n  colStore\.set\(obj\.collection\);\n  const rest = \{ \.\.\.obj \};\n  delete rest\.collection;/.test(bgBody("function storeSet(obj)")), "storeSet : collection envoyée à chrome.storage");
  ok(!/chrome\.storage\.local\.get\("collection"\)/.test(CONTENT_SRC) && /toBg\(\{ cmd: "collectionLite" \}\)/.test(CONTENT_SRC), "content.js lit encore la collection dans chrome.storage");
  ok(/"collectionLite"/.test((BG_SRC.match(/SITE_TAB_CMDS = new Set\(\[([^\]]*)\]/) || [])[1] || ""), "collectionLite refusée aux onglets du site");
  ok(/collectionLite: async \(\) => \(\(await snipeBidSoon\(60000\)\) \? \{ later: true \}/.test(BG_SRC), "copie pour un onglet faite pendant la mise d'une enchère auto");
  ok(/if \(!d\.objectStoreNames\.contains\("collection"\)\) d\.createObjectStore\("collection"\);/.test(DB_SRC) && /const DB_VERSION = 2;/.test(DB_SRC), "table « collection » absente de la mise à niveau");
  ok(DB_SRC.indexOf('createObjectStore("summaries")') < DB_SRC.indexOf('createObjectStore("collection")'), "table créée avant « summaries » (numéro lu par le hub)");
  ok(/chrome\.storage\.local\.getKeys\(\)\.then\(\(ks\) => \{ if \(Array\.isArray\(ks\) && ks\.includes\("collection"\)\) readCollection\(\)/.test(BG_SRC), "migration pas lancée au démarrage");
  // Gardes inchangées : écriture avant rechargement, avant « prête à s'éteindre », à la fin d'une ouverture ou d'une tâche.
  ok(/await flushCollection\(\)\.catch\(\(\) => \{\}\);/.test(bgBody("async function reloadExtension")) && /try \{ await flushCollection\(\); \} catch/.test(bgBody("async function stopReadiness")), "collection non écrite avant rechargement / extinction");
});
// Tableau de bord (aperçu) : collection écrite par le « service worker » → relue dans la table ; export et import.
const PO63 = {};
if (PV) try {
  const d = PV.document;
  const realGet = PV.chrome.storage.local.get; let colGets = 0;
  PV.chrome.storage.local.get = (keys, ...a) => { if (keys === null || keys === undefined || keys === "collection" || (Array.isArray(keys) && keys.includes("collection"))) colGets += 1; return realGet(keys, ...a); };
  const extra = { ...PV.__store.collection.items[0], id: "u-zephyr", title: "Zéphyr de Montréal", starred: false, tags: [] };   // même carte générique (prix connu)
  PV.__set({ collection: { ...PV.__store.collection, items: [...PV.__store.collection.items, extra] } });
  await pause(700);
  PO63.shown = [...d.querySelectorAll("#rankBody tr")].some((tr) => tr.textContent.includes("Zéphyr de Montréal"));
  PO63.colGets = colGets;
  PV.chrome.storage.local.get = realGet;
  // Export : la collection lue dans la table part dans le fichier (storage.collection, format inchangé).
  const blobs = [];
  const realUrl = PV.URL.createObjectURL;
  PV.URL.createObjectURL = (b) => { blobs.push(b); return "#"; };
  // Aucun vrai téléchargement (un téléchargement en cours bloque la fin du Chrome sans affichage des tests)
  const realClick = PV.HTMLAnchorElement.prototype.click;
  PV.HTMLAnchorElement.prototype.click = function () { if (!this.hasAttribute("download")) realClick.call(this); };
  d.getElementById("transferExport").click();
  await pause(400);
  const exp = blobs.length ? JSON.parse(await blobs[0].text()) : null;
  PO63.exported = exp ? [exp.storage.collection.items.length, exp.storage.collection.items.some((c) => c.title === "Zéphyr de Montréal"), exp.format] : null;
  // Import : la collection du fichier va dans la table, jamais dans chrome.storage.local.
  const file = JSON.parse(JSON.stringify(exp));
  file.storage.collection = { items: [{ ...extra, id: "u-lac", title: "Lac de Tolède" }, { ...extra, id: "u-lac", title: "Lac de Tolède", count: 2 }], loadedAt: 5, complete: true };
  const inp = d.getElementById("transferImport");
  // Fichier simulé (lecture immédiate : la lecture d'un vrai fichier n'est pas attendue par le temps virtuel des tests)
  Object.defineProperty(inp, "files", { configurable: true, get: () => [{ name: "transfert.json", text: async () => JSON.stringify(file) }] });
  let colSets = 0;
  const realSet = PV.chrome.storage.local.set;
  PV.chrome.storage.local.set = (o) => { if (o && "collection" in o) colSets += 1; return realSet(o); };
  inp.dispatchEvent(new PV.Event("change"));
  await pause(300);
  const go = [...d.querySelectorAll("#modalBox button")].find((b) => b.textContent.includes("Importer et remplacer"));
  if (go) go.click();
  await pause(600);
  PO63.imported = { msg: d.getElementById("transferMsg").textContent, table: J63(CS.collectionFromRows(await PV.__db.colRows()).col), colSets, sw: PV.__sent.filter((m) => m.cmd === "importBegin").length };
  PV.chrome.storage.local.set = realSet;
  PV.URL.createObjectURL = realUrl;
  PV.HTMLAnchorElement.prototype.click = realClick;
} catch (e) { PO63.err = `${e.message} — ${(e.stack || "").split("\n")[1] || ""}`; }
function J63(v) { return JSON.stringify(v); }
test("0.79.0 : tableau de bord — collection relue dans la table au signal colRev ; export et import par la table", () => {
  ok(PV, "aperçu du tableau de bord non chargé");
  ok(!PO63.err, PO63.err);
  ok(PO63.shown, "carte écrite par le service worker non affichée (colRev)");
  eq(PO63.colGets, 0, "collection relue dans chrome.storage :");
  eq(PO63.exported, [16, true, 1], "export (cartes, nouvelle carte, format) :");
  ok(/redémarrage/.test(PO63.imported.msg), `import non terminé : ${PO63.imported.msg}`);
  const t = JSON.parse(PO63.imported.table || "null") || {};
  eq([t.loadedAt, t.complete, (t.items || []).map((c) => [c.id, c.title, c.count])], [5, true, [["u-lac", "Lac de Tolède", 1], ["u-lac", "Lac de Tolède", 2]]], "collection importée dans la table (doublon d'identifiant compris) :");
  eq([PO63.imported.colSets, PO63.imported.sw], [0, 1], "collection écrite dans chrome.storage / gel du service worker :");
});

test("0.79.1 (relecture du 23/12) : redémarrage sans clés gardées signalé au hub, migration, verdict des tests", () => {
  const st = BG_SRC.slice(BG_SRC.indexOf("let syncFresh = false, syncReady = false;"), BG_SRC.indexOf("async function reloadExtension"));
  ok(st.length > 0 && /if \(Array\.isArray\(syncCarry\)\) \{[\s\S]*\} else if \(!ses\.syncSession\) syncFresh = true;/.test(st), "rechargement sans clés gardées (import, à la main, lancement de Chrome) non signalé");
  ok(/if \(!ses\.syncSession\) await chrome\.storage\.session\.set\(\{ syncSession: true \}\);/.test(st) && /\.finally\(\(\) => \{ syncReady = true; \}\)/.test(st), "marque de session absente : signalé à chaque réveil du service worker");
  ok(/\.\.\.\(syncFresh \? \{ syncFresh: true \} : \{\}\)/.test(BG_SRC), "signal « syncFresh » absent du contact");
  ok(/if \(res\.syncFull === true\) syncFresh = false;[^\n]*\n(\s*hubColDiff = [^\n]*\n)?\s*const syncing = syncPush\(post, res\.syncFull === true\)/.test(BG_SRC), "signal gardé après la demande d'état complet (oubli en boucle côté hub)");
  ok(!/chrome\.storage\.session\.get\("syncDirty"\)\.then/.test(BG_SRC), "ancienne reprise des clés à envoyer encore présente (en double)");
  const cs = COLSTORE_SRC || "";
  ok(!cs || /await storage\.removeOld\(\);[^\n]*\n\s*\} catch \(e\) \{\n\s*migrateFailAt = Date\.now\(\);/.test(cs), "échec du retrait de l'ancienne clé hors de l'attente de 10 min");
});

// 0.80.0 : collection envoyée au hub par différences (vrai code de syncPush avec un faux hub)
const COLDIFF_BG = await (async () => {
  const out = {};
  try {
    const src = bgPart("let syncRun = null;", "/** 0.77.0 (revue 23/12) : une enchère auto active");
    const syncDirty = new Map([["collection", 5]]);
    const bodies = [];
    let reply = { ok: true, colOk: true };
    const post = () => {}; post.uid = "u1";
    post.raw = async (path, raw) => { bodies.push(JSON.parse(raw)); return { ok: true, json: async () => reply }; };
    let col = { complete: true, items: [{ id: "a", t: 1 }, { id: "b", t: 1 }] };
    const session = {};
    const fakeChrome = { storage: { local: { get: async () => ({}) }, session: { get: async (k) => ({ [k]: session[k] }), set: async (o) => { Object.assign(session, o); } } } };
    const make = new Function("syncDirty", "importing", "snipeBidSoon", "chrome", "readCollection", "syncSave", "syncMark", "SYNC_KEYS", "SYNC_MAX_BYTES", "planColSync", "colSentText", "colSentParse",
      `${src}\nreturn { syncPush, setHub: (v) => { hubColDiff = v; }, sent: () => colSent };`);
    const mark = (ks) => { for (const k of ks) syncDirty.set(k, Date.now()); };
    const mk = () => make(syncDirty, false, async () => false, fakeChrome, async () => col, () => {}, mark, new Set(["collection"]), 3e6, CS.planColSync, CS.colSentText, CS.colSentParse);
    let B = mk();
    B.setHub(true);
    await B.syncPush(post, false);
    out.first = bodies[0];
    col = { ...col, items: [col.items[0], { id: "b", t: 2 }] }; syncDirty.set("collection", 6);
    await B.syncPush(post, false);
    out.second = bodies[1];
    reply = { ok: true, colResync: true }; col = { ...col, items: [...col.items, { id: "c", t: 1 }] }; syncDirty.set("collection", 7);
    await B.syncPush(post, false);
    out.left = [...syncDirty.keys()]; out.sentAfterResync = B.sent();
    reply = { ok: true, colOk: true };
    await B.syncPush(post, false);
    out.fourth = bodies[3];
    out.leftEnd = [...syncDirty.keys()];
    // réveil du service worker : nouvelles variables, même stockage de session → différences, pas tout
    B = mk(); B.setHub(true);
    col = { ...col, items: [col.items[0], col.items[1], { id: "c", t: 5 }] }; syncDirty.set("collection", 8);
    await B.syncPush(post, false);
    out.wake = bodies[4];
    out.wakeBase = bodies[3].colDiff.rev;
    // hub qui ne répond pas « colOk » (ancienne version) : base oubliée, collection laissée à envoyer
    reply = { ok: true }; col = { ...col, items: [...col.items, { id: "d" }] }; syncDirty.set("collection", 9);
    await B.syncPush(post, false);
    out.silentLeft = [...syncDirty.keys()]; out.silentSent = B.sent(); out.silentStored = session.colSent;
    reply = { ok: true, colOk: true };
    B.setHub(false); syncDirty.set("collection", 10);
    await B.syncPush(post, false);
    out.oldHub = bodies[6];
  } catch (e) { out.err = String(e && e.stack || e); }
  return out;
})();
test("0.80.0 : collection envoyée au hub par différences (hub ≥ 1.67.0), base gardée au réveil, renvoyée en entier si le hub n'a pas la base", () => {
  const r = COLDIFF_BG;
  ok(!r.err, r.err);
  ok(r.first && r.first.colDiff && r.first.colDiff.base === null && r.first.colDiff.puts.length === 2 && !("collection" in r.first.keys), "1er envoi : collection entière attendue en différences (base null)");
  ok(r.second && r.second.colDiff.base === r.first.colDiff.rev && r.second.colDiff.puts.length === 1 && r.second.colDiff.puts[0][0] === "b#0" && r.second.colDiff.meta === null && r.second.colDiff.dels.length === 0, "2e envoi : seule la carte changée attendue");
  eq(r.left, ["collection"], "refus du hub : collection plus à envoyer :");
  ok(r.sentAfterResync === null, "refus du hub : ancienne base gardée");
  ok(r.fourth && r.fourth.colDiff.base === null && r.fourth.colDiff.puts.length === 3, "après le refus : collection entière non renvoyée");
  eq(r.leftEnd, [], "collection acceptée mais encore à envoyer :");
  ok(r.wake && r.wake.colDiff.base === r.wakeBase && r.wake.colDiff.puts.length === 1 && r.wake.colDiff.puts[0][0] === "c#0", `réveil du service worker : tout renvoyé au lieu de la seule carte changée (${JSON.stringify(r.wake && r.wake.colDiff && { base: r.wake.colDiff.base, n: r.wake.colDiff.puts.length })})`);
  eq(r.silentLeft, ["collection"], "réponse sans « colOk » prise pour une acceptation :");
  ok(r.silentSent === null && r.silentStored === null, "réponse sans « colOk » : base gardée");
  ok(r.oldHub && r.oldHub.keys && Array.isArray(r.oldHub.keys.collection && r.oldHub.keys.collection.items) && !r.oldHub.colDiff, "hub ancien : collection non envoyée entière");
  ok(/hubColDiff = res\.colDiff === true;/.test(BG_SRC) && /if \(full\) \{ syncMark\(\[\.\.\.SYNC_KEYS\]\); setColSent\(null\); \}/.test(BG_SRC), "état complet demandé : différences envoyées quand même");
  const p = CS.planColSync(undefined, null, "r1");
  ok(p.body.none === true && p.body.base === null, "collection absente : pas signalée au hub");
  const back = CS.colSentParse(CS.colSentText({ rev: "r9", metaJson: '{"n":1}', map: new Map([["x#0", { o: 1.5, h: "ab.cd" }]]) }));
  ok(back && back.rev === "r9" && back.metaJson === '{"n":1}' && back.map.get("x#0").o === 1.5 && back.map.get("x#0").h === "ab.cd" && CS.colSentParse("r\n\nmauvais") === null, "version acceptée mal relue après un réveil");
});

test("version partagée : réglages par défaut vierges (aucune règle, étiquette exclue ni surveillance personnelles)", () => {
  const D = L.DEFAULT_SETTINGS;
  eq(D.tagRules, [], "règles d'étiquetage :");
  eq(D.excludedTags, [], "étiquettes exclues :");
  eq([D.autoOpen, D.wishWatch, D.wishSnipe], [false, false, false], "ouverture auto / liste de souhaits :");
  eq(D.snipeBudget, 0);
});

// ------------------------------------------------------------------ affichage
const out = document.getElementById("out");
for (const [name, pass, err] of results) {
  const li = document.createElement("li");
  li.className = pass ? "ok" : "ko";
  li.textContent = pass ? `OK — ${name}` : `ÉCHEC — ${name} : ${err}`;
  out.append(li);
}
const failed = results.filter((r) => !r[1]).length;
document.getElementById("sum").textContent = `${results.length - failed} / ${results.length} tests réussis`;
document.getElementById("sum").className = failed ? "ko" : "ok";
window.__testsDone = { total: results.length, failed };

