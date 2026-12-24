import {
  DEFAULT_SETTINGS, RARITIES, RARITY_LABELS, auctionForRow, collectionProgress, pullStatsFromAgg, effectiveTagRules, mergeRules, planDiscard, priceLabel, sanitizeRules, planTagging, ruleTagOf, priceKey, profitability, pullStats, rankCards, startingBid, toCsv,
  DURATIONS, FIXED_SALE_MAX_TOURS, fixedSaleParams, fixedSaleRound, isLPlus, neverDiscard,
} from "./lib/logic.js";
import { db } from "./lib/db.js";
import { collectionFromRows, planColFull } from "./lib/colstore.js";
import { IDB_STORES, buildTransfer, readTransfer } from "./lib/transfer.js";

const $ = (id) => document.getElementById(id);
// 0.77.0 (revue 23/12) : un message refusé (service worker injoignable) donne { error } au lieu d'une exception non
// rattrapée qui laissait des boutons grisés pour toujours.
const send = (msg) => chrome.runtime.sendMessage(msg).catch((e) => ({ error: `extension injoignable : ${(e && e.message) || e}` }));
const MAX_ROWS = 300;
// 0.77.0 (revue 23/12) : summaries = null tant que l'aperçu de l'étiquetage ne les a pas demandées (lecture différée).
let data = { settings: { ...DEFAULT_SETTINGS }, collection: { items: [] }, prices: {}, pulls: [], tagOptions: [], state: {}, log: [], salesLog: [], auctions: null, discardLog: [], tagLog: [], summaries: null, soldLog: [], wishSales: null, dailyStats: {} };
let currentRows = [];
const selected = new Set();

// ----------------------------------------------------------------------------- outils DOM
function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) e.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null) e.append(c.nodeType ? c : document.createTextNode(String(c)));
  return e;
}
const fmtW = (n) => (n == null ? "—" : `${n.toLocaleString("fr-FR")} W`);
const ago = (ms) => {
  if (!ms) return "—";
  const h = (Date.now() - ms) / 3600000;
  return h < 1 ? `${Math.max(1, Math.round(h * 60))} min` : h < 48 ? `${Math.round(h)} h` : `${Math.round(h / 24)} j`;
};
/** Enregistre un fichier local (téléchargement) puis libère l'URL temporaire. */
function saveFile(name, text, type) {
  const a = el("a", { href: URL.createObjectURL(new Blob([text], { type })), download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
const download = (name, text) => saveFile(name, text, "text/csv;charset=utf-8");
async function saveSettings(patch) {
  data.settings = { ...data.settings, ...patch };
  await send({ cmd: "saveSettings", settings: patch });
}

// ----------------------------------------------------------------------------- chargement
/** Données de chrome.storage.local, normalisées (valeur par défaut si la clé est absente). */
function storedData(s) {
  return {
    settings: { ...DEFAULT_SETTINGS, ...(s.settings || {}) },
    collection: s.collection || { items: [] },
    tagOptions: s.tagOptions || [], state: s.state || {}, log: s.log || [], salesLog: s.salesLog || [],
    auctions: s.auctions || null, discardLog: s.discardLog || [], tagLog: s.tagLog || [], soldLog: s.soldLog || [], snipes: s.snipes || [],
    wishSales: s.wishSales || null, dailyStats: s.dailyStats || {}, wishlistCards: s.wishlistCards || null, wishBuyAlways: s.wishBuyAlways || [], snipeSpend: s.snipeSpend || [], sellLoop: s.sellLoop || null, salesHistory: s.salesHistory || [],
    pullAgg: s.pullAgg || null, fixedSales: s.fixedSales || [],
  };
}
// 0.77.0 (revue 23/12) : clés lues par le tableau de bord. Les mises à jour reprennent la nouvelle valeur fournie par
// chrome.storage.onChanged (plus de relecture complète : lire une grosse collection de ~11 Mo, bloquait la page
// ~130 ms et le navigateur ~300 ms à CHAQUE écriture du moteur — état, journal toutes les 2 s, enchères…).
const STORE_KEYS = Object.keys(storedData({}));
const STORE_SET = new Set(STORE_KEYS);
let changeSeq = 0, loading = 0;
// Clé → { seq, v } : valeur reçue PENDANT une lecture complète (plus récente, elle n'est pas écrasée par cette lecture).
// Tenu seulement pendant les lectures, pour ne pas garder une 2e copie de la collection en mémoire.
let lastChange = {};
const lastRev = {};      // dbRev déjà pris en compte (tables de la base locale relues seulement si elles ont changé)

/** Tables de la base locale (IndexedDB). Les descriptions longues ne sont relues que si elles ont déjà été chargées. */
async function loadDb(stores) {
  const [pulls, prices, summaries] = await Promise.all([
    stores.includes("pulls") ? db.allPulls() : data.pulls,
    stores.includes("prices") ? db.getAll("prices") : data.prices,
    stores.includes("summaries") && data.summaries ? db.getAll("summaries") : data.summaries,
  ]);
  Object.assign(data, { pulls, prices, summaries });
}
/**
 * 0.79.0 : collection rangée dans la base locale (table « collection », une ligne par carte, lib/colstore.js),
 * lue ici directement (sans passer par le service worker). Avant la migration (premier démarrage de 0.79.0), elle est
 * encore dans chrome.storage.local : lue là par load(), puis relue dans la table quand le service worker retire l'ancienne
 * clé ou signale une écriture (« colRev »). Lecture impossible : FAILED (l'affichage garde la collection déjà lue).
 */
const FAILED = Symbol("lecture impossible");
async function readColTable() {
  try { return collectionFromRows(await db.colRows()).col; } catch (e) { console.error(e); return FAILED; }
}
/** 0.77.0 (revue 23/12) : descriptions longues (jusqu'à plusieurs Mo) lues seulement pour l'aperçu de l'étiquetage. */
async function ensureSummaries() {
  if (!data.summaries) data.summaries = await db.getAll("summaries");
  return data.summaries;
}
async function load(stores = ["pulls", "prices", "summaries"]) {
  const seq0 = changeSeq;
  loading += 1;
  try {
    const s = await chrome.storage.local.get([...STORE_KEYS, "dbRev"]);
    // Valeur reçue par onChanged pendant la lecture : plus récente, elle est gardée.
    for (const k of STORE_KEYS) if (lastChange[k] && lastChange[k].seq > seq0) s[k] = lastChange[k].v;
    if (s.collection === undefined) { const c = await readColTable(); s.collection = c === FAILED ? data.collection : c; }   // 0.79.0
    Object.assign(lastRev, s.dbRev || {});
    await loadDb(stores);
    Object.assign(data, storedData(s));
  } finally { if (--loading === 0) lastChange = {}; }
}

// ----------------------------------------------------------------------------- onglets
function showTab(name) {
  const b = document.querySelector(`nav button[data-tab="${name}"]`) || document.querySelector("nav button");
  document.querySelectorAll("nav button").forEach((x) => x.classList.toggle("on", x === b));
  document.querySelectorAll("section").forEach((s) => { s.hidden = s.id !== `tab-${b.dataset.tab}`; });
  $("pageTitle").textContent = b.textContent.replace(/^\S+\s/, "");
  if (location.hash.slice(1) !== b.dataset.tab) history.replaceState(null, "", `#${b.dataset.tab}`);
}
document.querySelectorAll("nav button").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));
// Raccourcis : dashboard.html#ranking | #pulls | #discard | #autotag | #journal
window.addEventListener("hashchange", () => showTab(location.hash.slice(1)));
if (location.hash.length > 1) showTab(location.hash.slice(1));
// Barre d'actions du tableau de bord
document.querySelectorAll("[data-act]").forEach((b) => b.addEventListener("click", async () => {
  const act = b.dataset.act;
  b.disabled = true;
  if (act === "open") await send({ cmd: "openNow" });
  if (act === "claim") await send({ cmd: "claimAchievements" });
  if (act === "auctions") await send({ cmd: "refreshAuctions", force: true });
  b.disabled = false;
}));

// ----------------------------------------------------------------------------- plus chères
function rarityChecks(container, name, checkedSet, onChange) {
  container.textContent = "";
  for (const r of RARITIES) {
    const cb = el("input", { type: "checkbox", name, value: r, checked: checkedSet.has(r), onchange: onChange });
    container.append(el("label", { title: RARITY_LABELS[r] }, cb, el("span", { class: `r-${r}` }, r)));
  }
}
const checkedValues = (name) => [...document.querySelectorAll(`input[name=${name}]:checked`)].map((x) => x.value);

let jobReleaseAsked = false;
// 0.77.0 (revue 23/12) : nombre de prix moyens connus, recalculé seulement quand la table des prix change (pas à
// chaque écriture de l'état pendant une tâche).
let pricedMemo = { prices: null, n: 0 };
function pricedCount() {
  if (pricedMemo.prices !== data.prices) pricedMemo = { prices: data.prices, n: Object.values(data.prices).filter((p) => p && p.avg != null).length };
  return pricedMemo.n;
}
function renderJob() {
  const j = data.state.job;
  // Tâche marquée « en cours » : le service worker vérifie qu'elle tourne vraiment (sinon il la libère) — 05/12.
  if (j && j.running && !jobReleaseAsked) { jobReleaseAsked = true; chrome.runtime.sendMessage({ cmd: "releaseStaleRun" }).catch(() => {}); }
  const box = $("jobBox");
  box.hidden = !(j && j.running);
  $("loadCollection").disabled = $("fillPrices").disabled = !!(j && j.running);
  if (j && j.running) {
    $("jobLabel").textContent = j.kind === "collection" ? `Chargement de la collection : page ${j.done || 0}${j.total ? " / " + j.total : ""}` :
      j.kind === "summaries" ? `Descriptions longues : lot ${j.done || 0}${j.total ? " / " + j.total : ""}` :
      `Prix : ${j.done || 0}${j.total ? " / " + j.total : ""}`;
    const p = $("jobProgress");
    if (j.total) { p.max = j.total; p.value = j.done || 0; } else p.removeAttribute("value");
  }
  const c = data.collection;
  const priced = pricedCount();
  $("colInfo").textContent = c.items.length
    ? `${c.items.length.toLocaleString("fr-FR")} entrées${c.complete === false ? " (chargement interrompu : partiel)" : ""} · chargée il y a ${ago(c.loadedAt)} · ${priced.toLocaleString("fr-FR")} prix moyens en cache`
    : "Collection non chargée : cliquez « Charger / actualiser la collection » (environ 1 page par seconde).";
}

function renderTags() {
  const box = $("tagFilter");
  box.textContent = "";
  const all = [...new Set([...data.tagOptions, ...data.settings.excludedTags])].sort((a, b) => a.localeCompare(b, "fr"));
  if (!all.length) { box.append(el("span", { class: "muted" }, "Aucune étiquette trouvée dans la collection chargée.")); return; }
  const excluded = new Set(data.settings.excludedTags);
  for (const t of all) {
    box.append(el("label", {}, el("input", { type: "checkbox", checked: excluded.has(t), onchange: async (e) => {
      const set = new Set(data.settings.excludedTags);
      e.target.checked ? set.add(t) : set.delete(t);
      await saveSettings({ excludedTags: [...set] });
      renderRanking();
    } }), el("span", { class: "tag" }, t)));
  }
}

function filters() {
  const fav = $("favFilter").value;
  return {
    excludedTags: data.settings.excludedTags,
    rarities: checkedValues("rank-r"),
    favoritesOnly: fav === "only",
    excludeFavorites: fav === "exclude",
    duplicatesOnly: $("dupOnly").checked,
    keep: Number($("keep").value) || 0,
    query: $("query").value,
    pricedOnly: $("pricedOnly").checked,
    sort: $("sortBy").value,
    untaggedOnly: $("untaggedOnly").checked,
    onlyTag: $("onlyTag").value || null,   // 0.59.0
    sellSettings: data.settings,
    // 0.59.0 : cartes d'une étiquette = TOUTES ses cartes (raretés, prix, « sans étiquette » ignorés ; la recherche reste).
    ...($("onlyTag").value ? { rarities: [], pricedOnly: false, untaggedOnly: false } : {}),
  };
}

// 0.77.0 (revue 23/12) : liste des étiquettes refaite seulement quand la collection ou les étiquettes connues changent
// (avant : à chaque rendu, donc à chaque frappe dans la recherche, sur une grosse collection).
let onlyTagSrc = null;
function fillOnlyTag() {
  if (onlyTagSrc && onlyTagSrc.items === data.collection.items && onlyTagSrc.opts === data.tagOptions) return;
  onlyTagSrc = { items: data.collection.items, opts: data.tagOptions };
  const sel = $("onlyTag"), cur = sel.value;
  const tags = [...new Set([...(data.tagOptions || []), ...data.collection.items.flatMap((c) => c.tags || [])])].sort((a, b) => a.localeCompare(b, "fr"));
  sel.replaceChildren(el("option", { value: "" }, "(toutes)"), ...tags.map((t) => el("option", { value: t.toLowerCase() }, t)));
  sel.value = tags.some((t) => t.toLowerCase() === cur) ? cur : "";
}
// 0.77.0 (revue 23/12) : classement gardé tant que collection, prix, réglages et filtres sont les mêmes (une écriture des
// enchères ou des ventes à prix fixe ne refait plus le tri de toute la collection).
let rankMemo = null;
function rankedRows() {
  const f = filters();
  const key = JSON.stringify({ ...f, sellSettings: null });
  const m = rankMemo;
  if (m && m.items === data.collection.items && m.prices === data.prices && m.settings === data.settings && m.key === key) return m.rows;
  const rows = rankCards(data.collection.items, data.prices, f);
  rankMemo = { items: data.collection.items, prices: data.prices, settings: data.settings, key, rows };
  return rows;
}
/** Lien vers une page extérieure : seulement http(s) (adresse venant du site). */
const safeUrl = (u) => (/^https?:\/\//i.test(String(u || "")) ? u : null);
/** Tout ce qui se voit dans une ligne de « Plus chères » (sauf la sélection) : lignes redessinées seulement si ça change. */
function rowSig(r, st) {
  const on = auctionForRow(r, data.auctions), live = isLPlus(r) ? fixedLiveFor(r.cardId) : null;
  return [r.id, r.cardId, r.count, r.title, r.image, r.url, r.rarity, isLPlus(r), r.starred, r.stale, r.avg, r.min, r.max, r.sales, r.salesTotal, r.period, r.score,
    r.scoreInfo && r.scoreInfo.buyers, r.scoreInfo && r.scoreInfo.accept, ago(r.priceAt), r.tags.join("\u0001"), startingBid(r.avg, st, r.price),
    on && [on.exact, on.auction.base, on.auction.endAt && fmtEnd(on.auction.endAt)], live && [live.price, live.round, live.tours, live.why]];
}
let rankSig = "";
function renderRanking() {
  fillOnlyTag();
  currentRows = rankedRows();
  const st = data.settings;
  const shown = currentRows.slice(0, MAX_ROWS);
  const sig = JSON.stringify(shown.map((r) => rowSig(r, st)));
  if (sig === rankSig && $("rankBody").childElementCount === shown.length) syncSelection();
  else { rankSig = sig; buildRankRows(shown, st); }
  renderSortHeaders();
  $("rankInfo").textContent = `${currentRows.length.toLocaleString("fr-FR")} carte(s) correspondent${currentRows.length > MAX_ROWS ? ` — ${MAX_ROWS} premières affichées` : ""}.`;
  if (selected.size) { const ids = new Set(currentRows.map((r) => r.id)); for (const id of [...selected]) if (!ids.has(id)) selected.delete(id); }
  updateSellButton();
}
function buildRankRows(shown, st) {
  const body = $("rankBody");
  body.textContent = "";
  shown.forEach((r, i) => {
    const bid = startingBid(r.avg, st, r.price);
    const on = auctionForRow(r, data.auctions);
    const onSale = !!(on && on.exact);
    const badge = on ? el("span", { class: `pill ${on.exact ? "warn" : ""}`, style: "margin-left:6px",
      title: `${on.exact ? "Cet exemplaire est en vente" : "Un exemplaire de cette carte est en vente"} : mise ${fmtW(on.auction.base)}, ${fmtEnd(on.auction.endAt)}` },
      on.exact ? "En vente" : "1 ex. en vente") : r.stale ? el("button", { class: "pill warn linkish", style: "margin-left:6px", title: "Identifiant d'exemplaire à relire : cliquez pour relire cette carte sur le site (1 requête)",
        // 0.77.0 (revue 23/12) : bouton gardé avant l'attente (e.currentTarget vaut null après : « échec » n'était jamais affiché).
        onclick: async (e) => { e.stopPropagation(); const b = e.currentTarget; b.disabled = true; b.textContent = "relecture…";
          const res = await send({ cmd: "refreshCard", card: { cardId: r.cardId, rarity: r.rarity, title: r.title } });
          if (res && res.error) { b.textContent = "échec"; b.title = res.error; } } }, "à recharger ↻") : null;
    const selectable = !onSale && !r.starred && !r.stale;
    body.append(el("tr", { class: `${onSale ? "muted" : ""} ${selected.has(r.id) ? "sel" : ""} ${selectable ? "selectable" : ""}`, "data-i": i,
      onclick: (e) => onRowClick(e, i) },
      el("td", {}, el("input", { type: "checkbox", disabled: !selectable, checked: selected.has(r.id), onclick: (e) => { e.stopPropagation(); onRowClick(e, i, true); } })),
      el("td", { class: "num muted" }, i + 1),
      el("td", {}, r.image ? el("img", { src: r.image, alt: "", loading: "lazy" }) : ""),
      el("td", {}, safeUrl(r.url) ? el("a", { href: r.url, target: "_blank", rel: "noopener noreferrer" }, r.title) : r.title, r.starred ? " ★" : "", badge),
      el("td", { class: `r-${r.rarity}` }, isLPlus(r) ? "L+" : r.rarity),
      el("td", { class: "num" }, el("b", {}, fmtW(r.avg))),
      el("td", { class: "num small muted" }, r.min != null || r.max != null ? `${fmtW(r.min)} / ${fmtW(r.max)}` : "—"),
      // 0.58.0 : « Ventes réc. / tot. » en une colonne (ex. 8 / 867), comme « Bas / haut ».
      el("td", { class: "num", title: `${r.sales || 0} vente(s) sur la ${r.period || "période"} / ${r.salesTotal ?? "?"} au total` },
        r.sales || r.salesTotal != null ? [el("b", {}, String(r.sales || 0)), el("span", { class: "muted" }, ` / ${r.salesTotal ?? "—"}`)] : "—"),
      el("td", { class: "num", title: r.scoreInfo ? `≈ ${r.scoreInfo.buyers} acheteur(s)/semaine à votre mise ; ${r.scoreInfo.accept} % des acheteurs l'acceptent` : "Pas assez de données de ventes" },
        r.score == null ? "—" : el("span", { class: `pill ${r.score >= 60 ? "ok" : r.score >= 30 ? "warn" : "bad"}` }, r.score)),
      el("td", { class: "muted small" }, r.priceAt ? `il y a ${ago(r.priceAt)}` : "—"),
      el("td", {}, el("div", { class: "tags" }, r.tags.map((t) => el("span", { class: "tag" }, t)))),
      el("td", {}, isLPlus(r) ? fixedButton(r, onSale)   // 0.75.0 : une L+ se vend seulement à prix fixe
        : el("button", { class: "ghost", disabled: r.starred || bid == null || onSale,
          title: onSale ? `Déjà en vente : ${fmtEnd(on.auction.endAt)}` : r.starred ? "Favori : jamais mis en vente" : bid == null ? "Pas de prix moyen" : `Mise de départ ${startingBid(r.avg, st, r.price)} W`,
          onclick: () => openSellModal([r]) }, onSale ? "En vente" : "Mettre en vente"),
        el("button", { class: "ghost icon", title: neverDiscard(r) ? "Légendaire (L / L+) : jamais défaussée" : r.starred ? "Favori : jamais défaussé" : onSale ? "En vente : impossible de défausser" : r.stale ? "À recharger d'abord" : "Défausser 1 exemplaire",
          disabled: neverDiscard(r) || r.starred || onSale || r.stale, onclick: (e) => confirmTrash(e.currentTarget, r) }, "🗑")),
    ));
  });
}

const fmtEnd = (iso) => {
  if (!iso) return "—";
  const ms = Date.parse(iso) - Date.now();
  if (ms <= 0) return "terminée (en attente du site)";
  const m = Math.round(ms / 60000);
  return `fin dans ${m < 60 ? m + " min" : Math.floor(m / 60) + " h " + String(m % 60).padStart(2, "0")} (${new Date(iso).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })})`;
};

const STATUS_LABELS = { settled_sold: ["Vendue", "ok"], settled_unsold: ["Invendue (rendue)", "warn"], cancelled: ["Annulée", ""] };
function renderFinished() {
  const f = (data.auctions && data.auctions.finished) || [];
  $("finishedSummary").textContent = `Ventes terminées (${f.length})` + (f.some((x) => x.status === "settled_sold")
    ? ` · ${f.filter((x) => x.status === "settled_sold").reduce((s, x) => s + (x.finalPrice || 0), 0)} W encaissés` : "");
  const box = $("finishedList");
  box.textContent = "";
  box.append(el("table", {}, el("tbody", {}, f.slice(0, 50).map((x) => {
    const [label, cls] = STATUS_LABELS[x.status] || [x.status, ""];
    return el("tr", {}, el("td", { class: "small muted" }, x.endedAt ? new Date(x.endedAt).toLocaleString("fr-FR") : "—"),
      el("td", {}, x.title), el("td", { class: `r-${x.rarity}` }, x.rarity),
      el("td", {}, el("span", { class: `pill ${cls}` }, label)),
      el("td", { class: "num" }, x.finalPrice != null ? el("b", {}, fmtW(x.finalPrice)) : el("span", { class: "muted" }, `mise ${fmtW(x.base)}`)),
      el("td", {}, el("a", { class: "btnlink", href: `https://www.wiki-masters.com/marketplace/${x.auctionId}`, target: "_blank", rel: "noopener noreferrer" }, "Voir ↗")));
  }))));
}

function renderAuctions() {
  renderFinished();
  const a = data.auctions;
  $("auctionCount").textContent = a ? `${a.count} / ${a.max}` : "—";
  $("auctionCount").className = a && a.count >= a.max ? "warn" : "";
  $("auctionAt").textContent = a ? `vérifié il y a ${ago(a.at)}` : "non vérifié";
  const box = $("auctionList");
  box.textContent = "";
  if (!a || !a.items.length) { box.append(el("span", { class: "small muted" }, a ? "Aucune carte en vente." : "")); return; }
  box.append(el("table", {}, el("tbody", {}, a.items.map((x) => el("tr", {},
    el("td", {}, x.title), el("td", { class: `r-${x.rarity}` }, x.rarity),
    el("td", { class: "num" }, `mise ${fmtW(x.base)}`),
    el("td", { class: "num" }, x.currentBid != null ? el("b", {}, `enchère ${fmtW(x.currentBid)}`) : el("span", { class: "muted" }, "aucune enchère")),
    el("td", { class: "small muted" }, fmtEnd(x.endAt)),
    el("td", {}, el("a", { class: "btnlink", href: `https://www.wiki-masters.com/marketplace/${x.auctionId}`, target: "_blank", rel: "noopener noreferrer" }, "Voir l'enchère ↗")),
    el("td", {}, x.currentBid != null ? el("span", { class: "small muted", title: "Une enchère a été placée" }, "—")
      : el("button", { class: "ghost", onclick: (e) => confirmCancel(e.target, x) }, "Annuler")))))));
}

/** Annulation en deux clics (pas de fenêtre du navigateur) : 1er clic = armer, 2e clic dans les 5 s = annuler. */
async function confirmCancel(btn, x) {
  if (!btn.dataset.armed) {
    btn.dataset.armed = "1"; btn.textContent = "Confirmer l'annulation";
    setTimeout(() => { if (btn.isConnected && btn.dataset.armed) { delete btn.dataset.armed; btn.textContent = "Annuler"; } }, 5000);
    return;
  }
  delete btn.dataset.armed; btn.disabled = true; btn.textContent = "Annulation…";   // 0.77.0 : le minuteur ne réécrit plus « Annuler »
  const r = await send({ cmd: "cancelAuction", auctionId: x.auctionId });
  $("auctionAt").textContent = r && r.ok ? `Enchère « ${x.title} » annulée : la carte revient dans la collection (rechargez-la).` : `Échec de l'annulation : ${(r && (r.error || r.status)) || "pas de réponse"}`;
}

// Sélection pour la vente multiple : clic n'importe où sur la ligne (hors liens et boutons) ; Maj+clic = toute la plage
// depuis le dernier clic. Les lignes non sélectionnables (favori, en vente, à recharger) sont ignorées.
let lastClicked = null;
function rowSelectable(r) {
  const on = auctionForRow(r, data.auctions);
  return !(on && on.exact) && !r.starred && !r.stale;
}
function onRowClick(e, i, fromCheckbox = false) {
  if (!fromCheckbox && e.target.closest("a, button, input, select")) return;
  const r = currentRows[i];
  if (!r) return;
  if (e.shiftKey && lastClicked != null) {
    const [a, b] = [Math.min(lastClicked, i), Math.max(lastClicked, i)];
    const on = !selected.has(r.id);
    for (let k = a; k <= b; k++) { const x = currentRows[k]; if (x && rowSelectable(x)) on ? selected.add(x.id) : selected.delete(x.id); }
  } else if (rowSelectable(r)) {
    selected.has(r.id) ? selected.delete(r.id) : selected.add(r.id);
  }
  lastClicked = i;
  syncSelection();
}
/** Mise à jour visuelle de la sélection sans tout redessiner. */
function syncSelection() {
  for (const tr of $("rankBody").children) {
    const x = currentRows[Number(tr.dataset.i)];
    const sel = !!x && selected.has(x.id);
    tr.classList.toggle("sel", sel);
    const cb = tr.querySelector("input[type=checkbox]");
    if (cb) cb.checked = sel;
  }
  updateSellButton();
}

/** Défausse d'un exemplaire depuis « Plus chères » : 1er clic = armer (5 s), 2e clic = confirmer. */
async function confirmTrash(btn, r) {
  if (neverDiscard(r)) return;   // 0.75.0 : L / L+ jamais défaussées (le service worker refuse aussi)
  if (!btn.dataset.armed) {
    btn.dataset.armed = "1"; btn.textContent = "Défausser ?"; btn.classList.add("danger");
    setTimeout(() => { if (btn.isConnected && btn.dataset.armed) { delete btn.dataset.armed; btn.textContent = "🗑"; btn.classList.remove("danger"); } }, 5000);
    return;
  }
  // 0.77.0 (revue 23/12) : armement levé au 2e clic (le minuteur de 5 s effaçait le résultat « ✓ » / « échec »).
  delete btn.dataset.armed; btn.disabled = true; btn.textContent = "…";
  const res = await send({ cmd: "discardConfirm", items: [{ id: r.id, cardId: r.cardId, title: r.title, rarity: r.rarity, wanted: 1, keep: 0, count: r.count }] });
  btn.textContent = res && res.done ? "✓" : "échec";
  btn.title = res && res.done ? `Défaussée${res.balance != null ? ` — solde ${res.balance} W` : ""}` : (res && (res.error || res.stopped)) || "Refusée par le site";
  selected.delete(r.id);
  updateSellButton();
}

function renderSortHeaders() {
  document.querySelectorAll("th.sortable").forEach((th) => {
    th.classList.toggle("sorted", th.dataset.sort === $("sortBy").value || (th.dataset.sort === "sales" && $("sortBy").value === "salesTotal"));
  });
}
document.querySelectorAll("th.sortable").forEach((th) => th.addEventListener("click", () => {
  // 0.58.0 : « Ventes réc. / tot. » trie sur les ventes récentes, puis au 2e clic sur le total (et ainsi de suite).
  $("sortBy").value = th.dataset.sort === "sales" && $("sortBy").value === "sales" ? "salesTotal" : th.dataset.sort;
  renderRanking();
}));

function updateSellButton() {
  $("sellSelected").textContent = `Mettre en vente la sélection (${selected.size})`;
  $("sellSelected").disabled = selected.size === 0;
  $("clearSelection").hidden = selected.size === 0;
}

function renderSellSettings() {
  const st = data.settings;
  $("sellMode").value = st.sellMode;
  // 0.77.0 (revue 23/12) : champ en cours de saisie jamais réécrit par une écriture des réglages venue d'ailleurs.
  if (document.activeElement !== $("sellPercent")) $("sellPercent").value = st.sellPercent;
  if (document.activeElement !== $("sellFixed")) $("sellFixed").value = st.sellFixed;
  $("sellDuration").value = String(st.sellDuration);
  $("pctBox").hidden = st.sellMode !== "percent";
  $("fixedBox").hidden = st.sellMode !== "fixed";
  $("autoTagL").checked = st.autoTagL !== false;
  if (document.activeElement !== $("autoTagLName")) $("autoTagLName").value = st.autoTagLName || "Légendaire";
  $("autoTagWon").checked = st.autoTagWon !== false;
  if (document.activeElement !== $("autoTagWonName")) $("autoTagWonName").value = st.autoTagWonName || "Achetée";
}

// ----------------------------------------------------------------------------- modale de vente
function modal(...children) {
  const box = $("modalBox");
  box.textContent = "";
  box.append(...children);
  $("modal").hidden = false;
}
const closeModal = () => { $("modal").hidden = true; };

async function openSellModal(rows) {
  modal(el("h2", {}, "Préparation de la mise en vente…"), el("p", { class: "muted" }, "Vérification des enchères actives sur le site."));
  const r = await send({ cmd: "sellPreview", rows });
  if (!r || r.error) { modal(el("h2", {}, "Impossible de préparer la vente"), el("p", {}, (r && r.error) || "Pas de réponse."), el("button", { onclick: closeModal }, "Fermer")); return; }
  const { plan, active, max } = r;
  const dur = $("sellDuration").selectedOptions[0].textContent;
  const list = (items, fmt) => el("table", {}, el("tbody", {}, items.map(fmt)));
  modal(
    el("h2", {}, `Confirmer la mise en vente (${plan.now.length})`),
    el("p", { class: "muted small" }, `Enchères en cours sur le site : ${active} / ${max || 5}. Durée : ${dur}.`),
    plan.now.length ? list(plan.now, (x) => el("tr", {}, el("td", {}, x.row.title), el("td", { class: `r-${x.row.rarity}` }, x.row.rarity),
      el("td", { class: "num" }, `moy. ${fmtW(x.row.avg)}`), el("td", { class: "num" }, el("b", {}, `mise ${fmtW(x.body.base_amount)}`))))
      : el("p", { class: "alert warn" }, "Aucune carte ne peut être mise en vente maintenant."),
    plan.later.length ? el("p", { class: "small warn" }, `${plan.later.length} carte(s) non envoyée(s) : limite de ${max || 5} enchères en cours atteinte.`) : "",
    plan.refused.length ? el("div", { class: "small" }, el("p", { class: "muted" }, "Refusées :"),
      list(plan.refused, (x) => el("tr", {}, el("td", {}, x.row.title), el("td", { class: "muted" }, x.reason)))) : "",
    el("div", { class: "row", style: "margin-top:12px" },
      el("button", { disabled: !plan.now.length, onclick: async (e) => {
        e.target.disabled = true; e.target.textContent = "Envoi…";
        const res = await send({ cmd: "sellConfirm", items: plan.now });
        const results = Array.isArray(res) ? res : [];
        modal(el("h2", {}, "Résultat"),
          list(results, (x) => el("tr", {}, el("td", {}, x.title), el("td", { class: "num" }, fmtW(x.base_amount)),
            el("td", {}, x.ok ? el("span", { class: "pill ok" }, "En vente") : el("span", { class: "pill bad" }, x.error || "Échec")))),
          res && res.error ? el("p", { class: "alert bad" }, res.error) : "",
          el("button", { onclick: () => { closeModal(); selected.clear(); refresh(); } }, "Fermer"));
      } }, `Confirmer la mise en vente (${plan.now.length})`),
      el("button", { class: "ghost", onclick: closeModal }, "Annuler")),
  );
}

// ----------------------------------------------------------------------------- vente à prix fixe des L+ (0.75.0)
const FIXED_STATE = { waiting: ["En attente", "warn"], on: ["En vente", "ok"], sold: ["Vendue", "ok"], ended: ["Terminée", ""], stopped: ["Arrêtée", ""] };
const fixedLiveFor = (cardId) => (data.fixedSales || []).find((e) => e.cardId === cardId && (e.state === "on" || e.state === "waiting")) || null;
function fixedButton(r, onSale) {
  const live = fixedLiveFor(r.cardId);
  if (live) return el("span", { class: "pill ok", title: `${live.price} W, ${fixedSaleRound(live)}${live.why ? " — " + live.why : ""}` }, `🔁 ${fmtW(live.price)}`);
  return el("button", { class: "ghost", disabled: r.starred || onSale || r.stale,
    title: r.starred ? "Favori : jamais mis en vente" : onSale ? "Déjà en vente" : r.stale ? "À recharger d'abord" : "L+ : mise en vente à prix fixe, remise en vente au même prix",
    onclick: () => openFixedModal(r) }, "Prix fixe…");
}
function openFixedModal(r) {
  const price = el("input", { type: "number", min: "1", step: "1", value: r.avg ? String(Math.round(r.avg)) : "", style: "width:9em" });
  const dur = el("select", {}, DURATIONS.map((d) => el("option", { value: String(d), selected: d === 720 || null }, d >= 60 ? `${d / 60} h` : `${d} min`)));
  const tours = el("input", { type: "number", min: "0", max: String(FIXED_SALE_MAX_TOURS), step: "1", value: "3", style: "width:5em" });
  const loop = el("input", { type: "checkbox", onchange: () => { tours.disabled = loop.checked; } });
  const msg = el("p", { class: "small" });
  modal(el("h2", {}, `Prix fixe : ${r.title} (L+)`),
    el("p", { class: "muted small" }, `Prix moyen connu : ${fmtW(r.avg)}. La carte est remise en vente au même prix et pour la même durée à chaque retour invendu. Jamais pendant la pause de nuit.`),
    el("div", { class: "row" }, el("label", { class: "field" }, "Prix (W) ", price), el("label", { class: "field" }, "Durée ", dur)),
    el("div", { class: "row", style: "margin-top:8px" }, el("label", { class: "field" }, "Remises en vente au plus ", tours, el("span", { class: "muted small" }, " (0 = aucune)")),
      el("label", { class: "field" }, loop, " en boucle (sans limite)")),
    msg,
    el("div", { class: "row", style: "margin-top:12px" },
      el("button", { onclick: async (e) => {
        const p = fixedSaleParams({ price: price.value, duration: dur.value, tours: tours.value, loop: loop.checked });
        if (p.error) { msg.textContent = p.error; msg.className = "small warn"; return; }
        e.target.disabled = true; e.target.textContent = "Envoi…";
        const res = await send({ cmd: "fixedSaleStart", id: r.id, price: p.price, duration: p.duration, tours: p.tours, loop: loop.checked });
        modal(el("h2", {}, res && res.ok ? "Prix fixe enregistré" : "Prix fixe refusé"),
          el("p", { class: res && res.ok ? "" : "alert bad" }, (res && (res.ok ? res.message || "Enregistré." : res.error)) || "Pas de réponse."),
          el("button", { onclick: () => { closeModal(); refresh(); } }, "Fermer"));
      } }, "Mettre en vente à prix fixe"),
      el("button", { class: "ghost", onclick: closeModal }, "Annuler")));
}
function renderFixedSales() {
  const box = $("fixedList");
  if (!box) return;
  const list = (data.fixedSales || []).slice().sort((a, b) => ((b.state === "on" || b.state === "waiting") - (a.state === "on" || a.state === "waiting")) || (b.at || 0) - (a.at || 0));
  box.textContent = "";
  if (!list.length) { box.append(el("span", { class: "small muted" }, "Aucune. Bouton « Prix fixe… » sur une L+ de l'onglet Plus chères.")); return; }
  box.append(el("table", {}, el("tbody", {}, list.map((e) => {
    const [lab, cls] = FIXED_STATE[e.state] || [e.state, ""];
    const live = e.state === "on" || e.state === "waiting";
    return el("tr", { class: live ? "" : "muted" },
      el("td", {}, e.title), el("td", { class: "r-L" }, "L+"), el("td", { class: "num" }, el("b", {}, fmtW(e.price))),
      el("td", { class: "small" }, `${e.duration >= 60 ? e.duration / 60 + " h" : e.duration + " min"}, ${e.tours == null ? "en boucle" : e.tours ? `${e.tours} remise(s) au plus` : "sans remise"}`),
      el("td", { class: "small" }, e.round ? fixedSaleRound(e) : "—"),
      el("td", {}, el("span", { class: `pill ${cls}` }, e.state === "sold" && e.soldPrice ? `Vendue ${fmtW(e.soldPrice)}` : lab), e.why && e.state !== "sold" ? el("span", { class: "small muted" }, ` ${e.why}`) : ""),
      el("td", {}, live ? el("button", { class: "ghost", title: "Plus de remise en vente (la vente en cours continue)", onclick: async (ev) => {
        ev.target.disabled = true; const res = await send({ cmd: "fixedSaleStop", key: e.key }); ev.target.textContent = res && res.ok ? "Arrêtée" : (res && res.error) || "échec"; } }, "Arrêter") : ""));
  }))));
}

// ----------------------------------------------------------------------------- tirages
// ----------------------------------------------------------------------------- souhaits en vente
function renderWishSales() {
  const on = !!data.settings.wishWatch;
  $("refreshWish").disabled = !on;
  if (!on) {
    $("wishCount").textContent = "désactivé"; $("wishAt").textContent = "";
    $("wishList").textContent = "Option désactivée : cochez « Surveiller les cartes de ma liste de souhaits mises en vente » dans la popup.";
    return;
  }
  const w = data.wishSales;
  $("wishCount").textContent = w ? String(w.count) : "—";
  $("wishAt").textContent = w ? `vérifié il y a ${ago(w.at)}` : "non vérifié";
  const box = $("wishList");
  box.textContent = "";
  if (!w || !w.items.length) { box.append(el("span", { class: "small muted" }, w ? "Aucune carte de votre liste de souhaits en vente." : "")); return; }
  box.append(el("table", {}, el("tbody", {}, w.items.map((x) => {
    const p = x.cardId && x.rarity ? data.prices[priceKey(x.cardId, x.rarity)] : null;
    const price = x.currentBid ?? x.base;
    const diff = p && p.avg && price != null ? Math.round(((price - p.avg) / p.avg) * 100) : null;
    return el("tr", {},
      el("td", {}, x.title), el("td", { class: `r-${x.rarity || ""}` }, x.rarity || "?"),
      el("td", { class: "num" }, x.currentBid != null ? el("b", {}, `enchère ${fmtW(x.currentBid)}`) : `mise ${fmtW(x.base)}`),
      el("td", { class: "num muted small" }, p && p.avg != null ? `moy. ${fmtW(p.avg)}` : "moy. —"),
      el("td", { class: "num" }, diff == null ? "—" : el("span", { class: `pill ${diff <= -20 ? "ok" : diff >= 20 ? "bad" : ""}` }, `${diff > 0 ? "+" : ""}${diff} %`)),
      el("td", { class: "small muted" }, x.endAt ? fmtEnd(x.endAt) : "détail non lu"),
      el("td", {}, el("a", { class: "btnlink", href: `https://www.wiki-masters.com/marketplace/${x.auctionId}`, target: "_blank", rel: "noopener noreferrer" }, "Voir l'enchère ↗")));
  }))));
}

// ----------------------------------------------------------------------------- évolution (courbe de valeur)
function renderHistory() {
  const h = data.dailyStats || {};
  const days = Object.keys(h).sort().slice(-60);
  $("histInfo").textContent = days.length ? `${days.length} jour(s) enregistré(s) — un instantané au plus toutes les 3 h` : "Le premier instantané sera pris à la prochaine ouverture ou à l'ouverture de ce tableau de bord.";
  const chart = $("histChart"), table = $("histTable");
  chart.textContent = ""; table.textContent = "";
  if (!days.length) return;
  const series = [["value", "Valeur estimée de la collection", "#34d399"], ["balance", "Wikibidous", "#fbbf24"]];
  const W = 760, H = 180, P = 34;
  const max = Math.max(1, ...days.flatMap((d) => series.map(([k]) => Number(h[d][k]) || 0)));
  const x = (i) => P + (days.length === 1 ? (W - 2 * P) / 2 : (i * (W - 2 * P)) / (days.length - 1));
  const y = (v) => H - P + 10 - ((Number(v) || 0) / max) * (H - P - 10);
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`); svg.setAttribute("width", "100%"); svg.style.maxWidth = `${W}px`;
  const mk = (tag, attrs) => { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); return e; };
  svg.append(mk("line", { x1: P, y1: H - P + 10, x2: W - P, y2: H - P + 10, stroke: "#263049" }));
  for (const [k, label, color] of series) {
    const pts = days.map((d, i) => (h[d][k] == null ? null : `${x(i)},${y(h[d][k])}`)).filter(Boolean);
    if (pts.length > 1) svg.append(mk("polyline", { points: pts.join(" "), fill: "none", stroke: color, "stroke-width": 2 }));
    days.forEach((d, i) => { if (h[d][k] != null) svg.append(mk("circle", { cx: x(i), cy: y(h[d][k]), r: 3, fill: color })); });
  }
  const t1 = mk("text", { x: P, y: 14, fill: "#8b96ad", "font-size": 11 }); t1.textContent = `max ${max.toLocaleString("fr-FR")} W`;
  svg.append(t1);
  series.forEach(([, label, color], i) => { const t = mk("text", { x: P + 120 + i * 230, y: 14, fill: color, "font-size": 11 }); t.textContent = `● ${label}`; svg.append(t); });
  chart.append(svg);
  table.append(el("table", {}, el("thead", {}, el("tr", {}, ["Jour", "Valeur collection", "Wikibidous", "Exemplaires", "Cartes tirées", "W ventes", "W succès"].map((t, i) => el("th", { class: i ? "num" : "" }, t)))),
    el("tbody", {}, days.slice(-14).reverse().map((d) => el("tr", {}, el("td", {}, d.split("-").reverse().join("/")),
      ...["value", "balance", "cards", "pulls", "sold", "achievements"].map((k) => el("td", { class: "num" }, h[d][k] == null ? "—" : Number(h[d][k]).toLocaleString("fr-FR"))))))));
}

function renderProfit() {
  const p = profitability(data.collection.items, data.prices, data.soldLog, data.pulls);
  const box = $("profitStats");
  box.textContent = "";
  const add = (v, label) => box.append(el("div", {}, el("b", {}, v), el("span", { class: "muted small" }, label)));
  add(fmtW(p.value), `valeur estimée de la collection (${p.priced.toLocaleString("fr-FR")} / ${p.cards.toLocaleString("fr-FR")} exemplaires avec un prix)`);
  // 0.55.0 : l'extension ne garde que le récent (ventes 30 j, tirages 48 h, défausses 7 j) ; l'historique complet est dans HubMasters.
  add(fmtW(p.sales), `encaissés par ${p.salesCount} vente(s) gardée(s) ici (30 j au plus ; tout l'historique : HubMasters)`);
  add(p.packValue != null ? fmtW(p.packValue) : "—", `valeur moyenne d'un paquet (sur ${p.packSample} cartes tirées récemment, avec prix)`);
  add(String(data.discardLog.filter((d) => d.ok).length), "exemplaires défaussés (7 j au plus ici)");
  $("profitNote").textContent = "Valeurs estimées avec les prix moyens connus ; complétez les prix pour les affiner.";
}

function renderPulls() {
  renderProfit();
  renderHistory();
  const s = data.pullAgg && data.pullAgg.count ? pullStatsFromAgg(data.pullAgg) : pullStats(data.pulls);   // 0.55.0 : totaux complets
  const box = $("pullStats");
  box.textContent = "";
  box.append(el("div", {}, el("b", {}, s.total), el("span", { class: "muted small" }, "cartes tirées")));
  for (const r of RARITIES) box.append(el("div", {}, el("b", { class: `r-${r}` }, s.byRarity[r]),
    el("span", { class: "muted small" }, `${RARITY_LABELS[r]}${s.total ? ` · ${((s.byRarity[r] * 100) / s.total).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} %` : ""}`)));
  const days = Object.entries(s.byDay).sort().slice(-14);
  $("pullDays").textContent = days.length ? "Par jour : " + days.map(([d, n]) => `${d.slice(8, 10)}/${d.slice(5, 7)} : ${n}`).join(" · ") : "Aucun tirage enregistré pour l'instant.";
  const body = $("pullBody");
  body.textContent = "";
  for (const p of data.pulls.slice(-300).reverse()) {
    const pr = data.prices[priceKey(p.cardId, p.rarity)];
    body.append(el("tr", {},
      el("td", { class: "small muted" }, new Date(p.at).toLocaleString("fr-FR")),
      el("td", {}, p.image ? el("img", { src: p.image, alt: "", loading: "lazy" }) : ""),
      el("td", {}, safeUrl(p.url) ? el("a", { href: p.url, target: "_blank", rel: "noopener noreferrer" }, p.title) : p.title),
      el("td", { class: `r-${p.rarity}` }, p.rarity),
      el("td", { class: "muted small" }, p.pack),
      el("td", { class: "num" }, fmtW(pr ? pr.avg : null))));
  }
}

// ----------------------------------------------------------------------------- défausse (aperçu)
let discardRows = [];
function renderDiscard() {
  const rarChecked = checkedValues("disc-r");   // 0.77.0 (revue 23/12) : lu une fois (avant : une lecture de la page par favori)
  discardRows = planDiscard(data.collection.items, {
    rarities: rarChecked, excludedTags: data.settings.excludedTags, auctions: data.auctions,
    untaggedOnly: $("discardUntagged").checked,
    duplicatesOnly: $("discardDup").checked, keep: Number($("discardKeep").value) || 0, max: Number($("discardMax").value) || 0,
    maxValue: Number($("discardMaxValue").value) || 0, includeNoSale: $("discardNoSale").checked, prices: data.prices,
  });
  const rar = new Set(rarChecked);
  $("discardFavCount").textContent = data.collection.items.filter((c) => c.starred && rar.has(c.rarity)).length;
  const body = $("discardBody");
  body.textContent = "";
  for (const c of discardRows.slice(0, MAX_ROWS)) {
    const pl = priceLabel(data.prices[priceKey(c.cardId, c.rarity)]);
    body.append(el("tr", {}, el("td", {}, c.title), el("td", { class: `r-${c.rarity}` }, c.rarity),
      el("td", { class: "num" + (pl.endsWith("W") ? "" : " muted"), title: pl === "nc" ? "prix non chargé" : pl === "-" ? "aucune vente" : "" }, pl), el("td", { class: "num" }, c.count),
      el("td", { class: "num" }, el("b", {}, `${c.discard} ex.`)), el("td", {}, c.tags.length ? el("div", { class: "tags" }, c.tags.map((t) => el("span", { class: "tag" }, t))) : el("span", { class: "muted small" }, "—"))));
  }
  const total = discardRows.reduce((s, c) => s + c.discard, 0);
  const passes = discardRows.reduce((m, c) => Math.max(m, c.discard), 0);
  $("discardInfo").textContent = data.collection.items.length
    ? `${discardRows.length.toLocaleString("fr-FR")} carte(s) : ${total.toLocaleString("fr-FR")} exemplaire(s) à défausser` +
      (passes > 1 ? ` en ${passes} passes automatiques.` : ".")
    : "Chargez d'abord la collection (onglet « Plus chères »).";
  const nc = new Set(data.collection.items.filter((c) => rar.has(c.rarity) && !data.prices[priceKey(c.cardId, c.rarity)]).map((c) => c.cardId)).size;
  if (data.collection.items.length && nc) $("discardInfo").textContent += ` ${nc.toLocaleString("fr-FR")} carte(s) des raretés cochées sans prix chargé (nc)` +
    (Number($("discardMaxValue").value) > 0 ? " : écartées par le filtre de valeur." : ".");
  $("discardPrices").textContent = nc ? `Charger les prix (${nc} requête(s))` : "Prix à jour";
  $("discardGo").disabled = !total;
  $("discardGo").textContent = total ? `Défausser ${total} exemplaire(s)…` : "Défausser…";
}

function openDiscardModal() {
  // 0.77.0 (revue 23/12) : garde-fous revérifiés ici aussi (L / L+ et favoris jamais proposés ; le service worker refuse aussi).
  const rows = discardRows.filter((c) => c.discard > 0 && !neverDiscard(c) && !c.starred);
  if (!rows.length) return;
  const stale = data.collection.loadedAt && Date.now() - data.collection.loadedAt > 30 * 60000;
  const byR = {};
  for (const c of rows) byR[c.rarity] = (byR[c.rarity] || 0) + 1;
  const nEx = rows.reduce((s, c) => s + c.discard, 0);
  const word = String(nEx);
  const input = el("input", { type: "text", placeholder: word, style: "width:90px" });
  const go = el("button", { class: "danger", disabled: true }, `Défausser définitivement ${nEx} exemplaire(s)`);
  input.addEventListener("input", () => { go.disabled = input.value.trim() !== word; });
  go.addEventListener("click", async () => {
    go.disabled = true; go.textContent = "Défausse…";
    const prog = el("p", { class: "small" }, `Envoi par lots de 50 : 0 / ${nEx}`);
    go.after(prog);
    const onProg = (ch) => { const d = ch.state && ch.state.newValue && ch.state.newValue.discarding;
      if (d) prog.textContent = `Envoi par lots de 50 : ${d.done} / ${d.total} (passe ${d.pass})`; };
    chrome.storage.onChanged.addListener(onProg);
    let res;
    try {
      res = await send({ cmd: "discardConfirm", items: rows.map((c) => ({ id: c.id, cardId: c.cardId, title: c.title, rarity: c.rarity,
        wanted: c.discard, keep: c.keep, count: c.count })) });
    } finally { chrome.storage.onChanged.removeListener(onProg); }   // 0.77.0 (revue 23/12) : écouteur toujours retiré
    modal(el("h2", {}, "Résultat de la défausse"),
      res && !res.error ? el("p", {}, `${res.done} / ${res.total} exemplaire(s) défaussé(s) en ${res.passes} passe(s)` +
        `${res.failed && res.failed.length ? `, ${res.failed.length} refusé(s) par le site` : ""}${res.stopped ? ` — arrêt : ${res.stopped}` : ""}.${res.balance != null ? ` Solde : ${fmtW(res.balance)}.` : ""}`)
        : el("p", { class: "alert bad" }, (res && res.error) || "Pas de réponse."),
      el("p", { class: "small muted" }, "La collection locale est mise à jour ; les cartes marquées « à recharger » le seront au prochain chargement."),
      el("button", { onclick: () => { closeModal(); refresh(); } }, "Fermer"));
  });
  modal(
    // 0.77.0 (revue 23/12) : titre en exemplaires (avant : le nombre de CARTES suivi de « exemplaire(s) », différent du bouton).
    el("h2", {}, `Défausser ${nEx} exemplaire(s) de ${rows.length} carte(s) ?`),
    el("p", { class: "alert warn" }, "Action définitive : les cartes sont retirées de votre collection (le site verse quelques wikibidous)."),
    stale ? el("p", { class: "alert bad small" }, `Collection chargée il y a ${ago(data.collection.loadedAt)} : rechargez-la d'abord pour être sûr des favoris, étiquettes et exemplaires.`) : "",
    el("p", { class: "small" }, Object.entries(byR).map(([r, n]) => `${n} × ${r}`).join(" · ")),
    // 0.77.0 (revue 23/12) : exemplaires à défausser sur exemplaires possédés (avant : seulement les possédés) ; liste tronquée signalée.
    el("div", { class: "tablewrap", style: "max-height:240px" }, el("table", {}, el("tbody", {}, rows.slice(0, 300).map((c) =>
      el("tr", {}, el("td", {}, c.title), el("td", { class: `r-${c.rarity}` }, c.rarity), el("td", { class: "num muted" }, `${c.discard} ex. sur ${c.count}`)))))),
    rows.length > 300 ? el("p", { class: "small muted" }, `… et ${(rows.length - 300).toLocaleString("fr-FR")} autre(s) carte(s) (liste complète : « Exporter l'aperçu »).`) : "",
    el("p", { class: "small" }, `Pour confirmer, tapez le nombre d'exemplaires (${word}) :`),
    el("div", { class: "row", style: "margin-top:8px" }, input, go, el("button", { class: "ghost", onclick: closeModal }, "Annuler")),
  );
}

// ----------------------------------------------------------------------------- étiquettes automatiques
let ruleDraft = null;
// 0.77.0 (revue 23/12) : règles de départ du brouillon et modifications non enregistrées. HubMasters peut changer les
// règles pendant que la page est ouverte (règles groupées) : un brouillon intact est alors remplacé, sinon un
// avertissement évite d'écraser sans le savoir les changements du hub avec « Enregistrer ».
let ruleBase = null, ruleDirty = false;
const rulesJson = (list) => JSON.stringify(list || []);
function syncRules() {
  if (!ruleDraft || rulesJson(data.settings.tagRules) === ruleBase) return;
  if (!ruleDirty) { ruleDraft = null; renderRules(); return; }
  ruleBase = rulesJson(data.settings.tagRules);
  $("ruleMsg").textContent = "Attention : les règles viennent d'être modifiées ailleurs (HubMasters ou un autre onglet). « Enregistrer » les remplacerait par celles affichées ici ; rechargez la page pour voir les nouvelles.";
}
function renderRules() {
  if (!ruleDraft) { ruleDraft = (data.settings.tagRules || []).map((r) => ({ ...r })); ruleBase = rulesJson(data.settings.tagRules); ruleDirty = false; }
  const body = $("ruleBody");
  body.textContent = "";
  ruleDraft.forEach((r, i) => {
    const upd = (k) => (e) => { ruleDraft[i][k] = e.target.type === "checkbox" ? e.target.checked : e.target.value; ruleDirty = true; $("ruleMsg").textContent = "Modifications non enregistrées."; };
    const where = el("select", { onchange: upd("where") },
      ...[["both", "titre + descriptions"], ["title", "titre"], ["desc", "descriptions"]].map(([v, t]) => el("option", { value: v, selected: (r.where || "both") === v }, t)));
    body.append(el("tr", {},
      el("td", {}, el("input", { type: "checkbox", checked: r.enabled !== false, onchange: upd("enabled") })),
      el("td", {}, el("input", { type: "text", value: r.tag || "", placeholder: "étiquette", style: "width:140px", oninput: upd("tag") })),
      el("td", { style: "width:55%" }, el("input", { type: "text", value: r.keywords || "", placeholder: "mot1, mot2, début*", style: "width:100%", oninput: upd("keywords") })),
      el("td", {}, where),
      el("td", {}, el("button", { class: "ghost", title: "Plus chères : seulement les cartes qui portent cette étiquette", disabled: !r.tag || null,
        onclick: () => { showTab("ranking"); fillOnlyTag(); $("onlyTag").value = String(r.tag || "").toLowerCase(); renderRanking(); } }, "👁 Voir ses cartes"), " ",
        el("button", { class: "ghost", onclick: () => { ruleDraft.splice(i, 1); ruleDirty = true; renderRules(); $("ruleMsg").textContent = "Modifications non enregistrées."; } }, "Supprimer"))));
  });
  if (!ruleDraft.length) body.append(el("tr", {}, el("td", { colspan: 5, class: "muted small" }, "Aucune règle. Cliquez « Ajouter une règle ».")));
}

let tagPlan = [];
// 0.47.0 : titres déjà gardés (HubMasters) — l'aperçu de l'étiquetage les laisse sans étiquette de mots-clés (sauf L).
let keptTitles = new Set(), wishRef = null;
const loadKept = () => chrome.storage.local.get(["keptTitles", "wishRef", "settings"]).then((x) => {
  const k = x.keptTitles; keptTitles = new Set(k && k.enabled !== false ? k.titles || [] : []);
  const w = x.wishRef, tag = ruleTagOf(x.settings || {});
  wishRef = w && w.enabled && tag && (w.keys || []).length ? { keys: new Set(w.keys), tag, kw: w.kw || "souhait" } : null;
}).catch(() => {});
loadKept();
chrome.storage.onChanged.addListener((ch) => { if (ch.keptTitles || ch.wishRef || ch.settings) loadKept(); });
async function renderTagPlan() {
  await ensureSummaries();   // 0.77.0 (revue 23/12) : descriptions longues lues seulement ici, à la demande
  const rules = effectiveTagRules(data.settings);   // + étiquette automatique des Légendaires
  // Le résumé n'existe que dans les tirages (réponse d'ouverture) : on le reprend quand l'exemplaire y figure.
  const fromPulls = new Map(data.pulls.filter((p) => p.cardId && p.summary).map((p) => [p.cardId, p.summary])); // anciens tirages
  const known = data.collection.items.filter((c) => data.summaries[c.cardId] !== undefined || fromPulls.has(c.cardId)).length;
  $("summaryInfo").textContent = data.collection.items.length ? `Descriptions longues connues : ${known} / ${data.collection.items.length}.` : "";
  tagPlan = planTagging(data.collection.items.map((c) => ({ userCardId: c.id, title: c.title, category: c.category, rarity: c.rarity,
    summary: data.summaries[c.cardId] || fromPulls.get(c.cardId) || "", tags: c.tags, cardId: c.cardId })), rules, keptTitles, wishRef);
  const body = $("tagPlanBody");
  body.textContent = "";
  for (const p of tagPlan.slice(0, 300)) body.append(el("tr", {}, el("td", {}, p.title), el("td", {}, el("span", { class: "tag" }, p.tag)), el("td", { class: "muted small" }, /^rareté /.test(p.keyword) ? p.keyword : `mot-clé « ${p.keyword} »`)));
  $("tagPlanInfo").textContent = !data.collection.items.length ? "Chargez d'abord la collection (onglet « Plus chères »)."
    : !rules.length ? "Aucune règle enregistrée." : `${tagPlan.length} étiquette(s) à poser.`;
  $("tagApply").disabled = !tagPlan.length;
  $("tagApply").textContent = tagPlan.length ? `Étiqueter ${tagPlan.length} carte(s)…` : "Étiqueter…";
}

function renderTagLog() {
  const b = $("tagLogBody");
  b.textContent = "";
  for (const t of data.tagLog.slice(-300).reverse()) b.append(el("tr", {}, el("td", { class: "small muted" }, new Date(t.at).toLocaleString("fr-FR")),
    el("td", {}, t.title), el("td", {}, el("span", { class: "tag" }, t.tag)), el("td", { class: "muted small" }, t.keyword)));
}

// ----------------------------------------------------------------------------- journal
function renderSnipes() {
  const al = $("alwaysList");
  al.textContent = "";
  if (!data.wishBuyAlways.length) al.append(el("span", { class: "muted" }, "Aucune (case « racheter même si je la possède » du panneau 🎯)."));
  for (const w of data.wishBuyAlways) {
    const x = el("button", { class: "ghost", title: "Retirer l'exception" }, "✕");
    x.addEventListener("click", async () => { await chrome.storage.local.set({ wishBuyAlways: data.wishBuyAlways.filter((y) => y.k !== w.k) }); });
    al.append(el("span", { class: "pill", style: "margin:2px 4px 2px 0;display:inline-flex;gap:4px;align-items:center" }, `${w.title} [${w.rarity}]`, x));
  }
  const b = $("snipesBody");
  b.textContent = "";
  const list = [...(data.snipes || [])].reverse();
  if (!list.length) { b.append(el("tr", {}, el("td", { colspan: "7", class: "small muted" }, "Aucune enchère auto."))); return; }
  for (const x of list) {
    const lead = x.leadMs >= 60000 ? `${Math.round(x.leadMs / 60000)} min avant la fin` : `${Math.round(x.leadMs / 1000)} s avant la fin`;
    const etat = x.status === "active"
      ? (x.auctionId ? `en attente (fin ${new Date(x.endAt).toLocaleString("fr-FR")})${x.lastBid ? ` · dernière mise ${x.lastBid.amount} W` : ""}${x.clickAuction && x.clickAuction === x.auctionId ? " · mise par « Miser »" : ""}` : "recherche d'une enchère de cette carte")
      : x.result || x.status;
    // Enchère du site concernée : celle en cours, sinon la dernière misée ou essayée (mode boucle entre deux enchères).
    const aid = [x.auctionId, x.lastBid && x.lastBid.auctionId, (x.tried || []).slice(-1)[0]].find((v) => /^[0-9a-f-]{36}$/.test(String(v || ""))) || null;
    const cancel = x.status === "active" ? el("button", { class: "ghost" }, "Annuler") : "";
    if (cancel) cancel.addEventListener("click", async () => { cancel.disabled = true; await send({ cmd: "snipeCancel", id: x.id }); });
    b.append(el("tr", {}, el("td", { class: "small muted" }, new Date(x.createdAt).toLocaleString("fr-FR")), el("td", {}, `${x.source === "wish" ? "★ " : ""}${x.title} `, el("span", { class: `r-${x.rarity}` }, x.rarity)),
      el("td", { class: "num" }, x.maxPct ? `${x.maxPct} %${x.maxCap ? ` ≤ ${fmtW(x.maxCap)}` : ""} (${fmtW(x.max)})` : fmtW(x.max)), el("td", { class: "small" }, lead),
      el("td", { class: "small" }, x.mode === "loop" ? `en boucle : ${x.wins || 0}${x.target > 0 ? `/${x.target}` : " (en continu)"} gagnée(s)` : "cette enchère"),
      el("td", {}, el("span", { class: `pill ${x.status === "active" ? "" : /gagn/.test(x.result || "") ? "ok" : "bad"}` }, etat)),
      el("td", { class: "row", style: "gap:6px;flex-wrap:nowrap" }, ...[aid ? el("a", { class: "btnlink", href: `https://www.wiki-masters.com/marketplace/${aid}`, target: "_blank", rel: "noopener noreferrer" }, "Voir l'enchère ↗") : "", cancel].filter(Boolean))));
  }
}

function renderJournal() {
  const sb = $("salesBody");
  sb.textContent = "";
  for (const s of data.salesLog.slice(-200).reverse()) {
    sb.append(el("tr", {}, el("td", { class: "small muted" }, new Date(s.at).toLocaleString("fr-FR")), el("td", {}, s.title),
      el("td", { class: "num" }, fmtW(s.base_amount)), el("td", {}, `${s.duration_minutes} min`),
      el("td", {}, s.ok ? el("span", { class: "pill ok" }, "Créée") : el("span", { class: "pill bad" }, s.error || "Échec"))));
  }
  const db = $("discardLogBody");
  db.textContent = "";
  for (const d of data.discardLog.slice(-300).reverse()) {
    db.append(el("tr", {}, el("td", { class: "small muted" }, new Date(d.at).toLocaleString("fr-FR")), el("td", {}, d.title),
      el("td", { class: `r-${d.rarity}` }, d.rarity),
      el("td", {}, d.ok ? el("span", { class: "pill" }, "Défaussée") : el("span", { class: "pill bad" }, d.error || "Refusée"))));
  }
  const lb = $("logBody");
  lb.textContent = "";
  for (const l of data.log.slice(-200).reverse()) {
    lb.append(el("tr", {}, el("td", { class: "small muted" }, new Date(l.at).toLocaleString("fr-FR")),
      el("td", {}, el("span", { class: `pill ${l.level === "error" ? "bad" : l.level === "warn" ? "warn" : ""}` }, l.level)), el("td", {}, l.message)));
  }
}

// ----------------------------------------------------------------------------- événements
async function refresh() {
  await load();
  renderJob(); renderTags(); renderSellSettings(); renderAuctions(); renderWishSales(); renderRanking(); renderPulls(); renderDiscard(); renderJournal(); renderSnipes(); renderRules(); renderTagLog(); renderProgress(); renderKpis(); renderSellLoop(); renderSalesSummary(); renderFixedSales();
}

rarityChecks($("rarityFilter"), "rank-r", new Set(RARITIES), renderRanking);
rarityChecks($("discardRarity"), "disc-r", new Set(["C", "PC"]), renderDiscard);
["favFilter", "keep", "dupOnly", "pricedOnly", "sortBy", "untaggedOnly", "onlyTag"].forEach((id) => $(id).addEventListener("change", renderRanking));
// 0.77.0 (revue 23/12) : recherche appliquée 200 ms après la dernière frappe (avant : tri complet à chaque lettre, ~250 ms
// chacune sur une grosse collection, la saisie ramait).
let queryTimer = null;
$("query").addEventListener("input", () => { clearTimeout(queryTimer); queryTimer = setTimeout(renderRanking, 200); });
$("checkAll").addEventListener("change", (e) => {
  currentRows.slice(0, MAX_ROWS).forEach((r) => {
    if (e.target.checked && rowSelectable(r)) selected.add(r.id); else selected.delete(r.id);
  });
  syncSelection();   // 0.77.0 (revue 23/12) : les 300 lignes ne sont plus reconstruites pour cocher leurs cases
});
$("sellMode").addEventListener("change", async (e) => { await saveSettings({ sellMode: e.target.value }); renderSellSettings(); renderRanking(); });
$("sellPercent").addEventListener("change", async (e) => { await saveSettings({ sellPercent: Math.max(1, Number(e.target.value) || 100) }); renderRanking(); });
$("sellFixed").addEventListener("change", async (e) => { await saveSettings({ sellFixed: Math.max(1, Number(e.target.value) || 1) }); renderRanking(); });
$("sellDuration").addEventListener("change", (e) => saveSettings({ sellDuration: Number(e.target.value) }));
$("clearSelection").addEventListener("click", () => { selected.clear(); lastClicked = null; syncSelection(); });
$("sellSelected").addEventListener("click", () => openSellModal(currentRows.filter((r) => selected.has(r.id))));
$("loadCollection").addEventListener("click", () => send({ cmd: "startJob", kind: "collection" }));
$("fillPrices").addEventListener("click", () => send({ cmd: "startJob", kind: "prices", opts: { rarities: checkedValues("rank-r") } }));
$("cancelJob").addEventListener("click", () => send({ cmd: "cancelJob" }));
$("refreshPrices").addEventListener("click", async (e) => {
  const rows = currentRows.slice(0, 25);   // limite du site : 25 prix / minute
  e.target.disabled = true; e.target.textContent = `Actualisation de ${rows.length} prix…`;
  await send({ cmd: "priceRows", rows: rows.map((r) => ({ cardId: r.cardId, rarity: r.rarity })) });
  e.target.disabled = false; e.target.textContent = "Actualiser les prix affichés";
});
$("clearPulls").addEventListener("click", (e) => {
  if (e.target.dataset.armed) { send({ cmd: "clearPulls" }); delete e.target.dataset.armed; e.target.textContent = "Vider l'historique"; return; }
  e.target.dataset.armed = "1"; e.target.textContent = "Confirmer : vider l'historique";
  setTimeout(() => { delete e.target.dataset.armed; e.target.textContent = "Vider l'historique"; }, 5000);
});
$("discardPrices").addEventListener("click", () => send({ cmd: "startJob", kind: "prices", opts: { rarities: checkedValues("disc-r") } }));
["discardDup", "discardKeep", "discardMax", "discardUntagged", "discardMaxValue", "discardNoSale"].forEach((id) => $(id).addEventListener("change", renderDiscard));
$("discardPreview").addEventListener("click", renderDiscard);
$("discardGo").addEventListener("click", () => { renderDiscard(); openDiscardModal(); });
$("discardExport").addEventListener("click", () => download("wikimasters_defausse_apercu.csv", toCsv(
  ["Carte", "Rareté", "Prix moyen", "Exemplaires", "À défausser", "Étiquettes"], discardRows.map((c) => [c.title, c.rarity, priceLabel(data.prices[priceKey(c.cardId, c.rarity)]), c.count, c.discard, c.tags.join(", ")]))));
$("modal").addEventListener("click", (e) => { if (e.target.id === "modal") closeModal(); });

// Rendu ciblé : seules les parties concernées par les clés modifiées sont redessinées (pendant une tâche, « state »
// change à chaque page ; redessiner tout le tableau à chaque fois était inutilement lourd).
// 0.77.0 (revue 23/12) : listes de fonctions (chacune appelée une seule fois par passage, même si plusieurs clés la
// demandent) ; pullAgg ajouté (statistiques des tirages) ; prix : défausse, souhaits, résumé des ventes et compteur de
// prix aussi mis à jour (ils restaient sur les anciens prix jusqu'au rechargement de la page).
const RENDERERS = {
  state: [renderJob],
  collection: [renderJob, renderTags, renderRanking, renderDiscard, renderProgress, renderKpis, renderProfit],
  tagOptions: [renderTags, renderRanking],
  settings: [renderTags, renderSellSettings, renderRanking, renderWishSales, syncRules],
  auctions: [renderAuctions, renderRanking, renderDiscard, renderKpis],
  log: [renderJournal], discardLog: [renderJournal],
  tagLog: [renderTagLog],
  soldLog: [renderPulls],
  pullAgg: [renderPulls],
  wishSales: [renderWishSales, renderKpis],
  snipes: [renderSnipes, renderKpis],
  snipeSpend: [renderKpis],
  sellLoop: [renderSellLoop],
  fixedSales: [renderFixedSales, renderRanking],
  salesHistory: [renderSalesSummary],
  salesLog: [renderJournal, renderSalesSummary],
  dailyStats: [renderHistory, renderKpis],
  wishBuyAlways: [renderSnipes],
  wishlistCards: [renderProgress],
};
// Tables de la base locale (dbRev) : mêmes rendus selon la table relue.
const DB_RENDERERS = {
  pulls: [renderPulls],
  prices: [renderJob, renderRanking, renderDiscard, renderPulls, renderProgress, renderKpis, renderWishSales, renderSalesSummary],
  summaries: [],
};
// 0.77.0 (revue 23/12) : valeurs reçues appliquées sans relire le stockage ; rendu 400 ms après la dernière écriture mais
// au plus tard 2 s après la première (avant : une suite d'écritures rapprochées repoussait le rendu sans fin) ; onglet
// caché : rien n'est fait, tout est appliqué en une fois quand il redevient visible.
let pendingKeys = new Set();
let pendingVals = {};
let pending = null, pendingSince = 0;
let pendingRev = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area && area !== "local") return;
  changeSeq += 1;
  for (const [k, c] of Object.entries(changes)) {
    pendingKeys.add(k);
    if (STORE_SET.has(k)) { pendingVals[k] = c.newValue; if (loading) lastChange[k] = { seq: changeSeq, v: c.newValue }; }
  }
  if (changes.dbRev) pendingRev = { ...(changes.dbRev.newValue || {}) };
  scheduleFlush();
});
function scheduleFlush() {
  if (document.hidden || !pendingKeys.size) return;
  const now = Date.now();
  if (!pendingSince) pendingSince = now;
  clearTimeout(pending);
  pending = setTimeout(flushChanges, Math.max(0, Math.min(400, pendingSince + 2000 - now)));
}
async function flushChanges() {
  pending = null; pendingSince = 0;
  const all = [...pendingKeys], vals = pendingVals, rev = pendingRev;
  pendingKeys = new Set(); pendingVals = {}; pendingRev = null;
  // dbRev : une table de la base locale a changé → relire seulement celle-ci.
  const dbStores = rev ? ["pulls", "prices", "summaries"].filter((t) => lastRev[t] !== rev[t]) : [];
  if (rev) Object.assign(lastRev, rev);
  const keys = all.filter((k) => RENDERERS[k]);
  // 0.79.0 : collection écrite dans la table (« colRev ») ou ancienne clé retirée par la migration → relue
  // dans la table (illisible : collection affichée gardée).
  if (all.includes("colRev") || ("collection" in vals && vals.collection === undefined)) {
    const c = await readColTable();
    vals.collection = c === FAILED ? data.collection : c;
    if (!keys.includes("collection")) keys.push("collection");
  }
  if (!keys.length && !dbStores.length) return;
  const fresh = storedData(vals);
  for (const k of Object.keys(vals)) data[k] = fresh[k];
  if (dbStores.length) await loadDb(dbStores);
  const fns = new Set();
  for (const k of keys) for (const f of RENDERERS[k]) fns.add(f);
  for (const t of dbStores) for (const f of DB_RENDERERS[t]) fns.add(f);
  for (const f of fns) { try { f(); } catch (e) { console.error(e); } }   // une partie en erreur n'empêche plus les autres
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  scheduleFlush();
  renderAuctions();   // comptes à rebours
});
$("ruleAdd").addEventListener("click", () => { ruleDraft.push({ tag: "", keywords: "", where: "both", enabled: true }); ruleDirty = true; renderRules(); });
$("ruleSave").addEventListener("click", async () => {
  const clean = ruleDraft.map((r) => ({ tag: String(r.tag || "").trim(), keywords: String(r.keywords || "").trim(), where: r.where || "both", enabled: r.enabled !== false }))
    .filter((r) => r.tag && r.keywords);
  await saveSettings({ tagRules: clean });
  ruleDraft = clean.map((r) => ({ ...r })); ruleBase = rulesJson(clean); ruleDirty = false;
  renderRules();
  $("ruleMsg").textContent = `${clean.length} règle(s) enregistrée(s).`;
});
$("tagPreview").addEventListener("click", () => renderTagPlan());

// ----------------------------------------------------------------------------- export / import des règles (fichier local)
$("rulesExport").addEventListener("click", () => {
  const rules = data.settings.tagRules || [];
  const out = { app: "WikiMasters Assistant", type: "tagRules", version: chrome.runtime.getManifest().version, at: new Date().toISOString(), rules };
  saveFile(`wikimasters_regles_${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(out, null, 2), "application/json");
  $("ruleMsg").textContent = `${rules.length} règle(s) exportée(s).`;
});
$("rulesImport").addEventListener("change", async (e) => {
  const f = e.target.files && e.target.files[0];
  e.target.value = "";
  if (!f) return;
  let json;
  try { json = JSON.parse(await f.text()); } catch (_e) { $("ruleMsg").textContent = "Fichier illisible (JSON attendu)."; return; }
  const { rules, rejected, invalid } = sanitizeRules(json);
  if (invalid || !rules.length) { $("ruleMsg").textContent = "Aucune règle valable dans ce fichier."; return; }
  const current = data.settings.tagRules || [];
  const apply = async (list, how) => {
    await saveSettings({ tagRules: list });
    ruleDraft = list.map((r) => ({ ...r })); ruleBase = rulesJson(list); ruleDirty = false;
    renderRules();
    closeModal();
    $("ruleMsg").textContent = `${rules.length} règle(s) importée(s) (${how})${rejected ? `, ${rejected} ignorée(s) car incomplète(s)` : ""}.`;
  };
  modal(el("h2", {}, `Importer ${rules.length} règle(s) ?`),
    el("div", { class: "tablewrap", style: "max-height:220px" }, el("table", {}, el("tbody", {}, rules.map((r) =>
      el("tr", {}, el("td", {}, el("span", { class: "tag" }, r.tag)), el("td", { class: "small" }, r.keywords),
        el("td", { class: "muted small" }, r.where === "title" ? "titre" : r.where === "desc" ? "descriptions" : "titre + descriptions")))))),
    rejected ? el("p", { class: "small warn" }, `${rejected} règle(s) incomplète(s) ignorée(s).`) : "",
    el("p", { class: "small muted" }, `Règles actuelles : ${current.length}. « Fusionner » remplace les règles de même étiquette et garde les autres ; « Remplacer » efface les règles actuelles.`),
    el("div", { class: "row", style: "margin-top:8px" },
      el("button", { onclick: () => apply(mergeRules(current, rules), "fusion") }, "Fusionner"),
      el("button", { class: "ghost", onclick: () => apply(rules, "remplacement") }, "Remplacer"),
      el("button", { class: "ghost", onclick: closeModal }, "Annuler")));
});
$("loadSummaries").addEventListener("click", () => { send({ cmd: "startJob", kind: "summaries" }); $("summaryInfo").textContent = "Chargement des descriptions longues… (progression en haut de l'onglet « Plus chères »)"; });
$("tagApply").addEventListener("click", async () => {
  await renderTagPlan();
  if (!tagPlan.length) return;
  modal(el("h2", {}, `Poser ${tagPlan.length} étiquette(s) sur le site ?`),
    el("p", { class: "small muted" }, "Les étiquettes manquantes seront créées. Rien n'est retiré."),
    el("div", { class: "tablewrap", style: "max-height:240px" }, el("table", {}, el("tbody", {}, tagPlan.slice(0, 300).map((p) =>
      el("tr", {}, el("td", {}, p.title), el("td", {}, el("span", { class: "tag" }, p.tag))))))),
    el("div", { class: "row", style: "margin-top:10px" },
      el("button", { onclick: async (e) => {
        e.target.disabled = true; e.target.textContent = "Étiquetage…";
        const r = await send({ cmd: "tagCollection", plan: tagPlan });
        modal(el("h2", {}, "Étiquetage"),
          r && !r.error ? el("p", {}, `${r.applied} étiquette(s) posée(s)${r.created && r.created.length ? ` ; créée(s) : ${r.created.join(", ")}` : ""}. Rechargez la collection pour les voir ici.`)
            : el("p", { class: "alert bad" }, (r && r.error) || "Pas de réponse."),
          el("button", { onclick: () => { closeModal(); refresh(); } }, "Fermer"));
      } }, "Confirmer"),
      el("button", { class: "ghost", onclick: closeModal }, "Annuler")));
});
$("refreshAuctions").addEventListener("click", async (e) => {
  e.target.disabled = true;
  const r = await send({ cmd: "refreshAuctions", force: true });
  e.target.disabled = false;
  if (r && r.error) $("auctionAt").textContent = r.error;
});
setInterval(() => { if (!document.hidden) renderAuctions(); }, 60000); // compte à rebours (0.77.0 : rien si l'onglet est caché)
$("version").textContent = "v" + chrome.runtime.getManifest().version;

// ----------------------------------------------------------------------------- derniers réglages du tableau de bord
// Mémorisés dans le profil Chrome (clé uiPrefs) et repris à la prochaine ouverture, même après avoir fermé Chrome (02/12).
const PREF_IDS = ["favFilter", "keep", "dupOnly", "pricedOnly", "sortBy", "untaggedOnly",
  "discardDup", "discardUntagged", "discardMaxValue", "discardNoSale", "discardKeep", "discardMax",
  "sumFilter", "sumPeriod",
  "loopHours", "loopStart", "loopStep", "loopFloor", "loopDuration", "loopToursLow", "loopToursMid", "loopToursHigh", "loopFloorTours", "loopMinSales", "loopPrudentMult"];
const PREF_GROUPS = ["rank-r", "disc-r"];
function savePrefs() {
  const p = {};
  for (const id of PREF_IDS) { const e = $(id); if (e) p[id] = e.type === "checkbox" ? e.checked : e.value; }
  for (const g of PREF_GROUPS) p[`group:${g}`] = checkedValues(g);
  chrome.storage.local.set({ uiPrefs: p }).catch(() => {});
}
async function restorePrefs() {
  let p = null;
  try { p = (await chrome.storage.local.get("uiPrefs")).uiPrefs; } catch (_e) { /* aucun */ }
  if (p) {
    for (const id of PREF_IDS) {
      const e = $(id);
      if (!e || !(id in p)) continue;
      if (e.tagName === "SELECT" && ![...e.options].some((o) => o.value === String(p[id]))) continue;   // valeur retirée (ex. 10 min)
      if (e.type === "checkbox") e.checked = !!p[id]; else e.value = p[id];
    }
    for (const g of PREF_GROUPS) if (Array.isArray(p[`group:${g}`])) document.querySelectorAll(`input[name=${g}]`).forEach((cb) => { cb.checked = p[`group:${g}`].includes(cb.value); });
  }
  for (const id of PREF_IDS) { const e = $(id); if (e) e.addEventListener("change", savePrefs); }
  for (const g of PREF_GROUPS) document.querySelectorAll(`input[name=${g}]`).forEach((cb) => cb.addEventListener("change", savePrefs));
}
await restorePrefs();
["sumFilter", "sumPeriod"].forEach((id) => $(id).addEventListener("change", () => renderSalesSummary()));
refresh();
send({ cmd: "refreshAuctions" }); // lecture à l'ouverture, au plus toutes les 2 min (sinon valeurs gardées)
send({ cmd: "refreshWishSales" }); // au plus toutes les 5 min
send({ cmd: "snapshot" });         // au plus toutes les 3 h
$("refreshWish").addEventListener("click", async (e) => { e.target.disabled = true; const r = await send({ cmd: "refreshWishSales", force: true }); e.target.disabled = false; if (r && r.error) $("wishAt").textContent = r.error; });

// ----------------------------------------------------------------------------- sauvegarde / restauration (fichier local)
// 0.70.0 : restauration des anciennes sauvegardes partielles (avant 0.28.1) retirée.

// ----------------------------------------------------------------------------- transfert complet du compte (13/12)
async function exportTransfer(prefix) {
  // 0.77.0 (validation 23/12) : collection gardée en mémoire du service worker et écrite en différé (≤ 20 s) : écrite d'abord,
  // sinon l'export (et la copie « avant import ») pouvait manquer les derniers changements. Sans réponse : export quand même.
  await send({ cmd: "flushCollection" });
  const storage = await chrome.storage.local.get(null);
  const [pulls, prices, summaries, col] = await Promise.all([db.allPulls(), db.getAll("prices"), db.getAll("summaries"), readColTable()]);
  // 0.79.0 : collection lue dans la table et rangée dans le fichier comme avant (storage.collection : format 1
  // inchangé, fichier lisible par les versions précédentes). Encore dans chrome.storage.local (migration pas encore faite) :
  // celle-là fait foi. Table illisible : export refusé (il serait incomplet).
  if (col === FAILED && storage.collection === undefined) throw new Error("collection illisible dans la base locale");
  if (storage.collection === undefined && col !== undefined && col !== FAILED) storage.collection = col;
  const out = buildTransfer(storage, { pulls, prices, summaries }, chrome.runtime.getManifest().version);
  saveFile(`wikimasters_${prefix}_${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(out), "application/json");
  return { keys: Object.keys(storage).length, pulls: pulls.length, prices: Object.keys(prices).length };
}
$("transferExport").addEventListener("click", async (e) => {
  e.target.disabled = true;
  try {
    const n = await exportTransfer("transfert");
    $("transferMsg").textContent = `Transfert exporté : ${n.keys} rubrique(s), ${n.pulls} tirage(s), ${n.prices} prix.`;
  } catch (err) { $("transferMsg").textContent = `Export impossible : ${err.message || err}`; }
  finally { e.target.disabled = false; }
});
$("transferImport").addEventListener("change", async (e) => {
  const f = e.target.files && e.target.files[0];
  e.target.value = "";
  if (!f) return;
  let t, raw;
  try { raw = JSON.parse(await f.text()); t = readTransfer(raw); } catch (_e) { $("transferMsg").textContent = "Fichier illisible."; return; }
  if (t.legacy) { $("transferMsg").textContent = "Ancienne sauvegarde partielle (avant 0.28.1) : plus prise en charge. Utilisez un fichier « Exporter tout »."; return; }
  if (t.error) { $("transferMsg").textContent = t.error; return; }
  const sm = t.summary;
  const here = (await chrome.storage.local.get("myUserId")).myUserId || null;
  const other = here && sm.myUserId && here !== sm.myUserId;
  modal(el("h2", {}, "Importer le transfert du compte ?"),
    el("p", {}, `Export du ${new Date(sm.at).toLocaleString("fr-FR")} (version ${sm.version}) : ${sm.keys} rubrique(s), ${sm.pulls} tirage(s), ${sm.prices} prix, ${sm.snipes} enchère(s) auto, ${sm.sales} vente(s), ${sm.log} ligne(s) de journal.`),
    other ? el("p", { class: "alert bad small" }, "Attention : ce fichier vient d'un AUTRE compte du site que celui déjà connu de cette extension. N'importez que si ce navigateur est connecté au compte d'origine.") : "",
    el("p", { class: "small muted" }, "Une copie des données actuelles est d'abord téléchargée (wikimasters_avant_import_…json). Si le navigateur est connecté à un autre compte que celui du fichier, l'extension corrige seule l'identifiant du compte avant toute enchère auto."),
    el("p", { class: "alert warn small" }, "TOUTES les données actuelles de l'extension dans ce navigateur seront remplacées, puis l'extension redémarrera. Pensez à arrêter l'extension sur l'ancien PC pour que les deux ne travaillent pas en même temps sur le même compte."),
    el("div", { class: "row" }, el("button", { onclick: async (ev) => {
      ev.target.disabled = true;
      let frozen = false;
      try {
        // Copie des données actuelles téléchargée d'abord (revue tierce du 13/12 : un import raté ne perd plus rien).
        await exportTransfer("avant_import");
        // Gel du service worker (0.28.2) : plus aucune écriture ni alarme jusqu'au redémarrage.
        const fr = await send({ cmd: "importBegin" });
        if (!fr || !fr.ok) throw new Error("extension occupée, réessayez");
        frozen = true;
        // Base locale d'abord (la plus volumineuse, donc la plus susceptible d'échouer), stockage ensuite.
        for (const st of IDB_STORES) await db.clear(st);
        if (t.idb.pulls.length) await db.putPulls(t.idb.pulls);
        await db.putMany("prices", Object.entries(t.idb.prices));
        await db.putMany("summaries", Object.entries(t.idb.summaries));
        // 0.79.0 : collection du fichier (storage.collection) écrite dans la table « collection » (vidée
        // d'abord ; fichier sans collection → table vide), jamais dans chrome.storage.local (vidé : plus d'ancienne clé
        // qu'une migration recopierait par-dessus).
        const { collection: importedCol, ...importedStorage } = t.storage;
        await db.colApply(planColFull(importedCol), true);
        await chrome.storage.local.clear();
        await chrome.storage.local.set({ ...importedStorage, dbRev: { pulls: Date.now(), prices: Date.now(), summaries: Date.now() } });
        closeModal();
        $("transferMsg").textContent = "Transfert importé : redémarrage de l'extension…";
        setTimeout(() => chrome.runtime.reload(), 800);   // alarmes, enchères auto, vente en boucle replanifiées au redémarrage
      } catch (err) {
        if (frozen) await send({ cmd: "importAbort" }).catch(() => {});
        ev.target.disabled = false; $("transferMsg").textContent = `Import interrompu : ${err.message || err}. Réimportez le fichier.`; }
    } }, "Importer et remplacer"), el("button", { class: "ghost", onclick: closeModal }, "Annuler")));
});

// ----------------------------------------------------------------------------- progression (idée 8 du 01/12)
function renderProgress() {
  const items = (data.collection && data.collection.items) || [];
  const wl = data.wishlistCards;
  const p = collectionProgress(items, data.prices, wl ? wl.items : null);
  const table = (head, rows) => el("table", {}, el("thead", {}, el("tr", {}, head.map((h) => el("th", {}, h)))), el("tbody", {}, rows));
  const line = (label, g) => el("tr", {}, el("td", {}, label), el("td", { class: "num" }, String(g.distinct)), el("td", { class: "num" }, String(g.copies)),
    el("td", { class: "num" }, `${g.distinct ? Math.round((100 * g.priced) / g.distinct) : 0} %`), el("td", { class: "num" }, fmtW(Math.round(g.value))));
  const head = ["", "Cartes", "Exemplaires", "Prix connus", "Valeur estimée"];
  $("progRarity").textContent = "";
  if (!items.length) $("progRarity").append(el("p", { class: "small muted" }, "Collection non chargée."));
  else {
    const tot = Object.values(p.byRarity).reduce((t, g) => ({ distinct: t.distinct + g.distinct, copies: t.copies + g.copies, priced: t.priced + g.priced, value: t.value + g.value }), { distinct: 0, copies: 0, priced: 0, value: 0 });
    $("progRarity").append(table(head, [...RARITIES.filter((r) => p.byRarity[r]).map((r) => line(el("span", { class: `r-${r}` }, `${r} · ${RARITY_LABELS[r] || r}`), p.byRarity[r])), line(el("b", {}, "Total"), tot)]));
  }
  $("progTag").textContent = "";
  const tags = Object.entries(p.byTag).sort((a, b) => b[1].value - a[1].value || b[1].distinct - a[1].distinct).slice(0, 40);
  if (tags.length) $("progTag").append(table(["Étiquette", ...head.slice(1)], tags.map(([t, g]) => line(t, g))));
  $("progWish").textContent = "";
  if (!p.wish) { $("progWishInfo").textContent = "non lue"; return; }
  $("progWishInfo").textContent = `${p.wish.owned} / ${p.wish.total} possédées (${p.wish.total ? Math.round((100 * p.wish.owned) / p.wish.total) : 0} %) · lue il y a ${ago(wl.at)}`;
  const miss = [...p.wish.missing].sort((a, b) => ((b.price && b.price.avg) || -1) - ((a.price && a.price.avg) || -1));
  $("progWish").append(table(["Carte manquante", "Rareté", "Prix moyen"], miss.slice(0, 500).map((m) => el("tr", {}, el("td", {}, m.title),
    el("td", {}, el("span", { class: `r-${m.rarity}` }, m.rarity)), el("td", { class: "num" }, priceLabel(m.price))))));
}
$("progWishLoad").addEventListener("click", async (e) => {
  e.target.disabled = true; e.target.textContent = "Lecture…";
  const r = await send({ cmd: "readWishlist" }).catch((x) => ({ error: String(x) }));
  e.target.disabled = false; e.target.textContent = "Lire ma liste de souhaits";
  if (r && r.error) $("progWishInfo").textContent = r.error;
});
$("progWishPrices").addEventListener("click", async (e) => {
  // 0.77.0 (revue 23/12) : cartes possédées dans un ensemble (avant : la collection entière parcourue pour chaque souhait).
  const owned = new Set(((data.collection && data.collection.items) || []).map((c) => priceKey(c.cardId, c.rarity)));
  const rows = (data.wishlistCards ? data.wishlistCards.items : []).filter((w) => !owned.has(priceKey(w.cardId, w.rarity)))
    .filter((w) => !data.prices[priceKey(w.cardId, w.rarity)]).slice(0, 25);
  if (!rows.length) { $("progWishInfo").textContent = "Aucun prix à charger."; return; }
  e.target.disabled = true; e.target.textContent = `Chargement de ${rows.length} prix…`;
  await send({ cmd: "priceRows", rows });
  e.target.disabled = false; e.target.textContent = "Charger les prix des manquantes";
});

// Remise en vente automatique (idée 5) : activation confirmée sur un bouton (R1), réglages enregistrés aussitôt.
// 0.71.0 : réglages de remise en vente des invendus retirés

// ----------------------------------------------------------------------------- indicateurs clés (en tête de page)
function renderKpis() {
  const items = (data.collection && data.collection.items) || [];
  let copies = 0, value = 0, priced = 0;
  for (const c of items) {
    copies += c.count || 1;
    const p = data.prices[priceKey(c.cardId, c.rarity)];
    if (p) { priced += 1; value += (p.avg || 0) * (c.count || 1); }
  }
  const days = Object.keys(data.dailyStats || {}).sort();
  const lastDay = days.length ? data.dailyStats[days[days.length - 1]] : null;
  const today = new Date().toDateString();
  const won = (data.snipeSpend || []).filter((x) => new Date(x.at).toDateString() === today).reduce((t, x) => t + (Number(x.amount) || 0), 0);
  const activeSnipes = (data.snipes || []).filter((x) => x.status === "active").length;
  const a = data.auctions;
  const tile = (label, val, sub, tab) => {
    const t = el("div", { class: "kpi", style: tab ? "cursor:pointer" : "" }, el("span", {}, label), el("b", {}, val), sub ? el("small", {}, sub) : "");
    if (tab) t.addEventListener("click", () => showTab(tab));
    return t;
  };
  $("kpis").replaceChildren(
    tile("Collection", items.length ? items.length.toLocaleString("fr-FR") : "—", items.length ? `${copies.toLocaleString("fr-FR")} exemplaires` : "à charger", "ranking"),
    tile("Valeur estimée", items.length ? fmtW(Math.round(value)) : "—", items.length ? `${Math.round((100 * priced) / items.length)} % des prix connus` : "", "progress"),
    tile("Solde", lastDay && lastDay.balance != null ? fmtW(lastDay.balance) : "—", lastDay ? `relevé ${ago(lastDay.at)}` : ""),
    tile("Mes ventes", a ? `${a.count} / ${a.max}` : "—", a ? `lu il y a ${ago(a.at)}` : "", "market"),
    tile("Enchères auto", String(activeSnipes), won ? `${won} W gagnés aujourd'hui` : "actives", "wishes"),
    tile("Souhaits en vente", data.wishSales ? String(data.wishSales.count) : "—", data.wishSales ? "" : "surveillance coupée", "wishes"),
  );
}

// ----------------------------------------------------------------------------- vente auto en boucle (demande du 01/12)
function renderSellLoop() {
  const L = data.sellLoop;
  const on = !!(L && L.active);
  $("loopState").textContent = on ? (L.until ? `active jusqu'à ${new Date(L.until).toLocaleString("fr-FR", { weekday: "short", hour: "2-digit", minute: "2-digit" })}` : "active, sans fin") : "arrêtée";
  $("loopState").className = `pill ${on ? "ok" : ""}`;
  $("loopGo").hidden = on; $("loopStop").hidden = !on;
  if (on) {
    const tb = L.toursByRarity || {};
    if (document.activeElement !== $("loopToursLow")) $("loopToursLow").value = tb.C ?? L.unsoldTours ?? 2;
    if (document.activeElement !== $("loopToursMid")) $("loopToursMid").value = tb.R ?? L.unsoldTours ?? 3;
    if (document.activeElement !== $("loopToursHigh")) $("loopToursHigh").value = tb.UR ?? L.unsoldTours ?? 5;
    if (document.activeElement !== $("loopFloorTours")) $("loopFloorTours").value = L.floorTours ?? 1;
    if (document.activeElement !== $("loopMinSales")) $("loopMinSales").value = L.minSales ?? 3;
    if (document.activeElement !== $("loopPrudentMult")) $("loopPrudentMult").value = L.prudentMult ?? 2;
    $("loopHours").value = L.hours; $("loopStart").value = L.startPct; $("loopStep").value = L.stepPct; $("loopFloor").value = L.floorPct; $("loopDuration").value = String(Math.max(60, L.duration || 60));
  }
  loopExample();
  const ex = Object.values((L && L.excluded) || {});
  $("loopInfo").textContent = L ? `${on ? "En cours" : "Dernière campagne"} : ${L.listed || 0} mise(s) en vente, ${L.soldN || 0} vendue(s) pour ${(L.soldW || 0).toLocaleString("fr-FR")} W.`
    + (on && L.verify ? (L.verify.afterOpen ? " En pause (vérification du site) : reprise après la prochaine ouverture de paquets." : ` En pause (vérification du site) : prochain essai vers ${new Date(L.verify.next).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}.`) : "")
    + (ex.length ? ` Écartées (vente annulée) : ${ex.map((t) => (t === true ? "?" : t)).join(", ")}.` : "") : "";
}
/** Exemple chiffré des réglages (0.42.0, demande du 19/12 : vente en boucle plus claire). */
function loopExample() {
  const p = loopParams(), avg = 100;
  const floor = Math.max(1, Math.ceil((avg * (p.floorPct || 0)) / 100));
  const seq = [];
  let b = Math.round((avg * (p.startPct || 100)) / 100);
  for (let i = 0; i < Math.max(1, Math.min(p.toursLow || 6, 8)); i++) {
    seq.push(Math.max(floor, b));
    if (!(p.stepPct > 0) || b <= floor) break;
    b = Math.min(b - 1, Math.floor(b * (1 - p.stepPct / 100)));
  }
  const atFloor = seq[seq.length - 1] <= floor;
  $("loopExample").textContent = `Exemple, carte au prix moyen de 100 W : mises successives ${seq.join(" → ")} W${p.stepPct > 0 ? "" : " (même prix à chaque tour)"}, jamais sous ${floor} W ; `
    + `« Non vendu » après ${[["C/PC", p.toursLow], ["R/SR", p.toursMid], ["UR/L", p.toursHigh]].map(([r, n]) => `${n ? `${n} tour(s)` : "jamais"} (${r})`).join(", ")}${p.floorTours && atFloor && p.stepPct > 0 ? `, ou ${p.floorTours} tour(s) à ${floor} W` : ""}. `
    + `Enchères de ${p.duration >= 60 ? `${p.duration / 60} h` : `${p.duration} min`}${p.hours ? `, pendant ${p.hours} h` : ", sans fin"}.`;
}
const loopParams = () => ({ hours: Number($("loopHours").value), startPct: Number($("loopStart").value), stepPct: Number($("loopStep").value),
  floorPct: Number($("loopFloor").value), duration: Number($("loopDuration").value),
  toursLow: Number($("loopToursLow").value), toursMid: Number($("loopToursMid").value), toursHigh: Number($("loopToursHigh").value), floorTours: Number($("loopFloorTours").value),
  minSales: Number($("loopMinSales").value), prudentMult: Number($("loopPrudentMult").value) });
// « Non vendu » : appliqué tout de suite à la campagne en cours.
["loopStep", "loopToursLow", "loopToursMid", "loopToursHigh", "loopFloorTours", "loopMinSales", "loopPrudentMult"].forEach((id) => $(id).addEventListener("change", () => { if (data.sellLoop && data.sellLoop.active) send({ cmd: "sellLoopSet", ...loopParams() }); }));
["loopHours", "loopStart", "loopStep", "loopFloor", "loopDuration", "loopToursLow", "loopToursMid", "loopToursHigh", "loopFloorTours", "loopMinSales", "loopPrudentMult"].forEach((id) => {
  $(id).addEventListener("change", () => { delete $("loopGo").dataset.armed; $("loopGo").textContent = "Démarrer…"; });
  $(id).addEventListener("input", loopExample);
});
loopExample();
$("loopGo").addEventListener("click", async () => {
  const b = $("loopGo");
  if (!b.dataset.armed) {   // 1er clic : aperçu des cartes et des mises, puis confirmation (R1)
    b.disabled = true; b.textContent = "Aperçu…";
    const r = await send({ cmd: "sellLoopPreview", ...loopParams() }).catch((e) => ({ error: String(e) }));
    b.disabled = false;
    if (!r || r.error) { b.textContent = "Démarrer…"; $("loopInfo").textContent = (r && r.error) || "Échec"; return; }
    const p = r.params;
    $("loopInfo").textContent = `Aperçu : ${r.free} place(s) libre(s) sur ${r.max}. Les premières cartes mises en vente seraient : ${r.plan.map((x) => `${x.title} [${x.rarity}] à ${x.base} W${x.expected != null ? ` (gain espéré ≈ ${x.expected} W, score ${x.score})` : ""}`).join(" · ") || "aucune (pas de carte sans étiquette avec un prix connu)"}.`;
    b.dataset.armed = "1";
    b.textContent = `Confirmer le démarrage (${p.hours ? `${p.hours} h` : "sans fin"})`;
    return;
  }
  delete b.dataset.armed; b.disabled = true;
  await send({ cmd: "sellLoopStart", ...loopParams() });
  b.disabled = false; b.textContent = "Démarrer…";
});
$("loopStop").addEventListener("click", () => send({ cmd: "sellLoopStop" }));

// Étiquette automatique des Légendaires (demande du 01/12)
$("autoTagL").addEventListener("change", async (e) => { await saveSettings({ autoTagL: e.target.checked }); renderTagPlan(); });
$("autoTagWon").addEventListener("change", (e) => saveSettings({ autoTagWon: e.target.checked }));
$("autoTagWonName").addEventListener("change", (e) => saveSettings({ autoTagWonName: String(e.target.value || "").trim().slice(0, 40) || "Achetée" }));
$("autoTagLName").addEventListener("change", async (e) => { await saveSettings({ autoTagLName: String(e.target.value || "").trim().slice(0, 40) || "Légendaire" }); renderTagPlan(); });

// ----------------------------------------------------------------------------- résumé des ventes (demande du 02/12)
function renderSalesSummary() {
  const f = $("sumFilter").value, days = Number($("sumPeriod").value);
  const since = days ? Date.now() - days * 86400000 : 0;
  const origin = new Map((data.salesLog || []).filter((x) => x.ok && x.auctionId).map((x) => [x.auctionId, x.loop ? "boucle" : x.relist ? "remise en vente" : "à la main"]));
  const rows = (data.salesHistory || []).filter((h) => (h.status === "settled_sold" || h.status === "settled_unsold") && Date.parse(h.endedAt || 0) >= since)
    .filter((h) => f === "all" || (f === "sold") === (h.status === "settled_sold"))
    .sort((a, b) => String(b.endedAt).localeCompare(String(a.endedAt)));
  const pct = (v, ref) => (v != null && ref > 0 ? Math.round(((v - ref) / ref) * 100) : null);
  const fmtPct = (p) => (p == null ? "—" : `${p > 0 ? "+" : ""}${p} %`);
  let soldN = 0, soldW = 0, devSum = 0, devN = 0, unsoldN = 0;
  const body = rows.slice(0, 500).map((h) => {
    const val = (data.prices[priceKey(h.cardId, h.rarity)] || {}).avg ?? null;
    const sold = h.status === "settled_sold";
    const p = pct(sold ? h.finalPrice : h.base, val);
    if (sold) { soldN += 1; soldW += h.finalPrice || 0; if (p != null) { devSum += p; devN += 1; } } else unsoldN += 1;
    return el("tr", {}, el("td", { class: "small muted" }, new Date(h.endedAt).toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })),
      el("td", {}, `${h.title} `, el("span", { class: `r-${h.rarity}` }, h.rarity)),
      el("td", {}, el("span", { class: `pill ${sold ? "ok" : "bad"}` }, sold ? "Vendue" : "Non vendue")),
      el("td", { class: "num" }, fmtW(h.base)), el("td", { class: "num" }, sold ? fmtW(h.finalPrice) : "—"),
      el("td", { class: "num" }, val == null ? "nc" : fmtW(val)),
      el("td", { class: "num", style: p == null ? "" : `color:${p >= 0 ? "var(--accent)" : "var(--bad)"}` }, fmtPct(p)),
      el("td", { class: "small muted" }, origin.get(h.auctionId) || "à la main"),
      el("td", {}, h.auctionId ? el("a", { class: "btnlink", href: `https://www.wiki-masters.com/marketplace/${h.auctionId}`, target: "_blank", rel: "noopener noreferrer" }, "Voir l'enchère ↗") : ""));
  });
  $("sumStats").textContent = `${soldN} vendue(s) pour ${soldW.toLocaleString("fr-FR")} W · ${unsoldN} non vendue(s)`
    + (devN ? ` · écart moyen des ventes : ${devSum / devN > 0 ? "+" : ""}${Math.round(devSum / devN)} % par rapport à la valeur` : "");
  $("sumTable").replaceChildren(rows.length ? el("table", {}, el("thead", {}, el("tr", {}, ["Fin", "Carte", "Résultat", "Prix de base", "Prix vendu", "Valeur", "Écart", "Origine", ""].map((t, i) => el("th", { class: i >= 3 && i <= 6 ? "num" : "" }, t)))), el("tbody", {}, body))
    : el("p", { class: "small muted" }, "Aucune enchère terminée sur la période (l'historique se remplit à chaque relecture des enchères)."));
}
