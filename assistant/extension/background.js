// WikiMasters Assistant — service worker (Manifest V3).
// Tout l'état est dans chrome.storage.local : le service worker peut s'endormir à tout moment.
import {
  DEFAULT_SETTINGS, addDailySnapshot, addPackToCollection, addToPullAgg, backoffMinutes, chunks, classifyOpenResponse, collectionRecord, isFresh, localDay,
  smartDelayMinutes, wishlistOnSale, minNextBid, pickNextAuction, snipeDecision, snipeMax, budgetAllows, rateWait, siteWait, SITE_RATE_LIMIT, SITE_RESERVE, SITE_RESERVE_WATCHER, KEEP_DAYS, KEEP_PULLS_HOURS, TRIM_FIELD, keepRecent, tradeAmount, sellLoopPlan, sellLoopDuration, sellLoopUnsold, SELL_LOOP_UNSOLD_TAG, SELL_LOOP_TOURS_BY_RARITY, DURATIONS, effectiveTagRules, planNightPause, packsInWindow, adjustForLimits, PACKS_DAILY_SAFE,
  nextDelayMinutes, pageLostTags, parseMyAuctions, planSales, planTagging, priceEntriesFromHistory, priceKey, priceLabel, pullRecord, removeSold, runIsStale, pickWonCopy, wishSnipeLimits, isVerificationResponse, bidsByClick, saleScore, matchAlerts, suspectRuleFrom, explainHttp, normText, contactPage, contactStep, SITE_RARITY_ORDER, ruleTagOf, nextCollectionDue, collectionMarks, fullCollectionDue,
  neverDiscard, isLPlus, fixedSaleParams, fixedSaleAfter, fixedSaleRound,
} from "./lib/logic.js";
import { db } from "./lib/db.js";
import { createColStore, planColSync, colSentText, colSentParse } from "./lib/colstore.js";

/**
 * Score vente (0-100) d'une mise en vente, noté dans salesLog au moment où elle est créée (HubMasters : statistiques
 * par tranche de score, 18/12). Même formule que la colonne « Score vente », à la mise de départ réelle. null sans prix.
 */
/**
 * 0.43.0 (analyse des ventes du 19/12) : prix du marché connus AU MOMENT de la mise en vente, notés avec le score dans
 * salesLog. Sans eux, les statistiques utilisent des prix relevés après coup (qui comptent déjà notre propre vente).
 */
async function listingSnap(cardId, rarity, base, known) {
  try {
    const p = known !== undefined ? known : await db.get("prices", priceKey(cardId, rarity));
    const sc = saleScore(p, base);
    return { score: sc ? sc.score : null, mkt: p ? { avg: p.avg ?? null, min: p.min ?? null, max: p.max ?? null, count: p.count ?? null, total: p.total ?? null, period: p.period || null, at: p.fetchedAt || null } : null };
  } catch (_e) { return { score: null, mkt: null }; }
}

const SITE = "https://www.wiki-masters.com";
const ALARM = "wma-open";
const AUCTION_ALARM = "wma-auctions";
const AUCTIONS_TTL_MS = 2 * 60000;  // enchères relues au plus toutes les 2 min (sauf action ou fin d'enchère)
const WISH_ALARM = "wma-wish";
const SELL_LOOP_ALARM = "wma-sell-loop";   // vente auto en boucle : relecture de secours toutes les 15 min
const NIGHT_COLLECTION_ALARM = "wma-night-collection";   // rechargement quotidien de la collection, APRÈS la pause de nuit (0.50.0)
const UPDATE_ALARM = "wma-update";
// Pont avec l'interface « WikiMasters Récap » du PC (0.29.0, demande du 16/12) : serveur LOCAL de ce PC uniquement.
// L'extension va y chercher, au plus une fois par minute, une demande faite À LA MAIN dans l'interface (charger la
// collection, compléter les prix ; depuis 0.30.0 défausse et étiquettes, revérifiées ici). Rien n'est envoyé au serveur
// à part l'identifiant du compte, la version et l'état / le résultat de la demande.
const RECAP_URL = "http://127.0.0.1:8090";
const CONTACTS_ALARM = "wma-contacts";   // cartes étiquetées des contacts (0.47.0) : lecture par étapes
const ALERT_ALARM = "wma-alerts";       // alertes légendaires : lecture du marché (compte choisi dans HubMasters)
const RECAP_ALARM = "wma-recap";          // mise à jour automatique de l'extension pendant la pause de nuit (03/12)
const WISH_TTL_MS = 5 * 60000;       // liste de souhaits en vente : au plus 1 relecture toutes les 5 min
const SNAPSHOT_TTL_MS = 3 * 3600000; // instantané de valeur : au plus toutes les 3 h
const STALE_MS = 10 * 60000;         // tâche, ouverture ou réclamation sans nouvelle depuis 10 min = interrompue
const RUN_MAX_MS = 15 * 60000;       // ouverture en direct : durée maximale (au-delà, abandon et reprogrammation ; 04/12)
let liveRunActive = false;           // une ouverture est en cours DANS ce service worker (perdue s'il redémarre)
let jobActive = false;               // idem pour une tâche longue (collection, prix, descriptions) — 05/12
let claimActive = false;             // idem pour la réclamation des succès
const PRICE_SPACING_MS = 2500;   // ~24 requêtes de prix par minute (le site bloque au-delà de 30 / min, essais du 01/12)
const PAGE_SPACING_MS = 1200;    // chargement de la collection
const SELL_SPACING_MS = 1500;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();

// ----------------------------------------------------------------------------- stockage
/**
 * 0.77.0 (revue 23/12) : collection gardée en mémoire du service worker. Une grosse collection (plusieurs dizaines de milliers de cartes) fait ~11 Mo : chaque
 * lecture la recopiait entièrement depuis chrome.storage (≈ 40 Mo d'objets), jusqu'à 6 fois par mise en vente (garde-fou
 * L+ d'api(), vente en boucle, relectures, relecture des enchères, envoi au hub). Seul le service worker écrit la
 * collection (l'import d'un transfert le gèle puis le redémarre) : la copie en mémoire est donc toujours la dernière écrite.
 * Les lecteurs ne modifient jamais l'objet rendu (copies : slice, map, { ...col }).
 *
 * 0.79.0 : la collection n'est plus dans chrome.storage.local mais dans la table IndexedDB
 * « collection », une ligne par exemplaire (lib/colstore.js) : chaque écriture n'écrit plus que les cartes changées
 * (avant : toute la clé, 13,6 Mo sur un gros compte, puis compactage LevelDB). Migration au premier démarrage (clé recopiée dans la
 * table, vérifiée, puis seulement retirée ; reprise si elle est coupée). Rien n'écrit plus la clé « collection » de
 * chrome.storage.local. Les pages de l'extension lisent la table (tableau de bord) ; les onglets du site demandent une
 * copie réduite au service worker (« collectionLite ») quand « colRev » change.
 */
const COL_WRITE_DELAY_MS = 20000;   // écriture différée (voir storeSet)
const colStore = createColStore({
  table: { rows: () => db.colRows(), apply: (plan, strict) => db.colApply(plan, strict) },
  storage: {
    getOld: async () => (await chrome.storage.local.get("collection")).collection,
    removeOld: () => chrome.storage.local.remove("collection"),
    setRev: () => chrome.storage.local.set({ colRev: Date.now() }),
  },
  importing: () => importing,
  log: (level, message) => { log(level, message); },
  delayMs: COL_WRITE_DELAY_MS,
});
function readCollection() {
  return colStore.read();
}
async function get(key, fallback) {
  const v = key === "collection" ? await readCollection() : (await chrome.storage.local.get(key))[key];
  return v === undefined ? fallback : v;
}
/**
 * Écriture dans chrome.storage. 0.77.0 (revue 23/12) : la collection est écrite en différé, au plus une fois toutes les
 * 20 s (la copie en mémoire, lue par tout le service worker, est à jour tout de suite). Chaque écriture réécrivait toute
 * la clé (11 Mo sur un gros compte) : une ouverture de 12 paquets = 12 écritures, plus les relectures et étiquettes qui suivent.
 * Écriture forcée (flushCollection) avant un rechargement de l'extension, avant de répondre « prête à s'éteindre » au hub
 * et à la fin d'une ouverture. Perte possible en cas de plantage de Chrome : 20 s de mises à jour locales, refaites au
 * prochain chargement de la collection (le site fait foi).
 * 0.79.0 : l'écriture différée va dans la table « collection » (lignes changées seulement), toujours avec « colRev ».
 */
function storeSet(obj) {
  if (!("collection" in obj)) return chrome.storage.local.set(obj);
  colStore.set(obj.collection);
  const rest = { ...obj };
  delete rest.collection;
  return Object.keys(rest).length ? chrome.storage.local.set(rest) : Promise.resolve();
}
/** Écrit tout de suite la collection en attente (sans effet s'il n'y en a pas, ou pendant un import). 0.79.0 : lignes changées seulement. */
function flushCollection() {
  return colStore.flush();
}
// 0.79.0 : collection encore dans chrome.storage.local (premier démarrage de 0.79.0, migration coupée) → rangée tout de
// suite dans la table (getKeys : sans relire la valeur ; Chrome ≥ 130).
if (chrome.storage.local.getKeys) chrome.storage.local.getKeys().then((ks) => { if (Array.isArray(ks) && ks.includes("collection")) readCollection().catch(() => {}); }).catch(() => {});
// Import d'un transfert en cours (0.28.2) : le service worker n'écrit plus rien dans le stockage jusqu'au redémarrage.
// Sans ce gel, une tâche lancée avant l'import (remise en vente…) réécrivait son ancienne valeur par-dessus (constaté le 13/12 :
// journal et « returnedApplied » du navigateur d'arrivée revenus après l'import).
let importing = false;
const set = (obj) => (importing ? Promise.resolve() : storeSet(obj).then(() => syncMark(Object.keys(obj))));

/**
 * Différences envoyées à HubMasters (0.54.0) : les clés que le hub lit sur le disque sont marquées
 * à chaque écriture et envoyées (valeur entière de la clé) après le contact suivant. Pendant 3 à 7 jours, le hub
 * compare ces envois avec sa lecture du disque ; ensuite il pourra cesser de décoder les profils chaque minute.
 */
const SYNC_KEYS = new Set(["achievementsLog", "auctions", "collection", "dailyStats", "discardLog", "log", "myUserId", "pullAgg",
  "recapBridge", "salesHistory", "salesLog", "sellLoop", "settings", "snipes", "snipeSpend", "soldLog", "state", "tagLog", "tagOptions", "fixedSales"]);
const syncDirty = new Map();   // clé → version (horodatage croissant) ; gardée en mémoire de session (arrêts du service worker)
let syncVer = 0, syncSaveTimer = null;
function syncSave() {
  if (!syncSaveTimer) syncSaveTimer = setTimeout(() => { syncSaveTimer = null; chrome.storage.session.set({ syncDirty: [...syncDirty] }).catch(() => {}); }, 500);
}
function syncMark(keys) {
  let n = 0;
  for (const k of keys) if (SYNC_KEYS.has(k)) { syncVer = Math.max(syncVer + 1, Date.now()); syncDirty.set(k, syncVer); n++; }
  if (n) syncSave();
}
// 0.78.0 (programme du 23/12) : chrome.storage.session est VIDÉ par le rechargement de l'extension (mise à jour de
// l'extension) : la dernière ligne du journal, écrite juste avant, n'était jamais envoyée au hub (écart « log » de
// plusieurs heures la nuit, jusqu'à la ligne suivante). Les clés en attente sont gardées dans chrome.storage.local
// (une écriture par rechargement seulement) et reprises au démarrage suivant.
// 0.79.1 (relecture du 23/12) : stockage de session vide SANS clés gardées = rechargement qui n'est pas passé par
// reloadExtension (import d'un transfert, rechargement à la main) ou lancement de Chrome : des écritures ont pu ne jamais
// partir → « syncFresh » dans le contact : le hub oublie ce qu'il a reçu et redemande UN état complet (avant : il servait
// les anciennes valeurs jusqu'au contrôle par le disque). Pas de repère « syncUpto » tant que ce démarrage n'est pas fini.
let syncFresh = false, syncReady = false;
(async () => {
  const ses = await chrome.storage.session.get(["syncDirty", "syncSession"]);
  for (const [k, v] of Array.isArray(ses.syncDirty) ? ses.syncDirty : []) if (SYNC_KEYS.has(k) && !syncDirty.has(k)) syncDirty.set(k, v);
  const { syncCarry } = await chrome.storage.local.get("syncCarry");
  if (Array.isArray(syncCarry)) {
    syncMark(syncCarry.filter((k) => typeof k === "string"));
    await chrome.storage.local.remove("syncCarry");
  } else if (!ses.syncSession) syncFresh = true;
  if (!ses.syncSession) await chrome.storage.session.set({ syncSession: true });
})().catch(() => {}).finally(() => { syncReady = true; });
/** 0.78.0 : rechargement de l'extension sans rien perdre (journal, collection, envois au hub en attente). */
async function reloadExtension() {
  await flushLog();
  await flushCollection().catch(() => {});
  if (syncDirty.size) await chrome.storage.local.set({ syncCarry: [...syncDirty.keys()] }).catch(() => {});
  chrome.runtime.reload();
}
const SYNC_MAX_BYTES = 3_000_000;   // par envoi (une clé plus grosse part seule)

/**
 * Verrou par clé : les lectures-modifications-écritures d'une même clé (state, log, pulls, prices…) passent l'une
 * après l'autre. Sans lui, deux mises à jour simultanées (ouverture en direct + enregistrement des paquets +
 * messages de progression) pouvaient s'écraser.
 */
const locks = new Map();
function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  locks.set(key, next.catch(() => {}));
  return next;
}
/**
 * Modifie une clé sous verrou : update(valeurActuelle) → nouvelle valeur.
 * 0.77.0 (revue 23/12) : update rend la MÊME valeur (référence) → rien n'a changé, aucune écriture (ni envoi au hub).
 * Avant, une page « Ma collection » vue sur le site, une carte gagnée déjà connue ou l'étiquetage d'un paquet déjà
 * étiqueté réécrivaient la collection entière (11 Mo sur un gros compte). Règle : update ne modifie jamais sa valeur sur place.
 */
function mutate(key, fallback, update) {
  return withLock(key, async () => {
    const cur = await get(key, fallback);
    const next = await update(cur);
    if (next !== cur) await set({ [key]: next });
    return next;
  });
}

async function settings() {
  return { ...DEFAULT_SETTINGS, ...(await get("settings", {})) };
}
async function state() {
  return { paused: false, pauseReason: null, failures: 0, nextOpenAt: null, lastRun: null,
           packsRemaining: null, packsLastRegenAt: null, running: null, job: null, ...(await get("state", {})) };
}
function patchState(p) {
  return withLock("state", async () => {
    const n = { ...(await state()), ...p };
    await set({ state: n });
    return n;
  });
}
// 0.52.0 ( : écritures SSD) : lignes du journal regroupées. Avant, CHAQUE ligne réécrivait les 300 lignes
// (~40 Ko) dans chrome.storage ; maintenant une seule écriture toutes les 2 s au plus.
let logBuf = [], logTimer = null;
function flushLog() {
  if (logTimer) { clearTimeout(logTimer); logTimer = null; }
  if (!logBuf.length) return Promise.resolve();
  const b = logBuf; logBuf = [];
  return mutate("log", [], (l) => [...l, ...b].slice(-300)).catch(() => {});
}
function log(level, message) {
  // Codes d'erreur du site expliqués en quelques mots (0.46.0) : « erreur 429 (trop de requêtes, le site freine) ».
  logBuf.push({ at: nowIso(), level, message: explainHttp(message) });
  if (!logTimer) logTimer = setTimeout(() => { logTimer = null; flushLog(); }, 2000);
  return Promise.resolve();
}

// ----------------------------------------------------------------------------- base locale (IndexedDB)
/** Signale aux pages de l'extension qu'une table de la base a changé (elles relisent alors seulement cette table). */
function bump(store) {
  return mutate("dbRev", {}, (r) => ({ ...r, [store]: Date.now() }));
}

// 0.70.0 : migration vers IndexedDB (0.4.0) retirée — faite sur tous les comptes de l'époque (vérifié le 22/12).

// ----------------------------------------------------------------------------- onglet du site
async function waitComplete(tabId, timeoutMs = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error("Onglet WikiMasters fermé");
    if (tab.status === "complete") return;
    await sleep(400);
  }
  throw new Error("Le site WikiMasters ne répond pas");
}

/** Recharge les onglets wiki-masters.com ouverts (paquets restants, collection à jour), sans toucher aux pages de saisie. */
async function reloadSiteTabs(skipPulls = false) {
  const tabs = await chrome.tabs.query({ url: `${SITE}/*` });
  for (const t of tabs) {
    if (/\/(messages|guilds?|settings|parametres)/.test(t.url || "")) continue;
    if (skipPulls && /\/pulls(\?|#|$)/.test(t.url || "")) continue; // déjà à jour (ouverture en direct)
    if (/\/robots\.txt$/.test(t.url || "")) continue;   // onglets d'appui (enchère auto, requêtes) : jamais rechargés (revue du 02/12)
    if (busyTabs.has(t.id) || [...bidTabs.values()].includes(t.id)) continue;   // onglet utilisé par une tâche ou une mise par clic (13/12)
    try { await chrome.tabs.reload(t.id); } catch (_e) { /* onglet fermé */ }
  }
}

/**
 * Exécute fn(tabId) avec un onglet wiki-masters.com. S'il n'y en a pas, ouvre en arrière-plan la petite page
 * /robots.txt (quelques octets, au lieu d'une page complète du site et de tous ses fichiers), puis la referme.
 * Seule la découverte de la configuration de la base du site exige une vraie page (une fois par semaine au plus).
 */
const busyTabs = new Map();   // tabId → nombre d'opérations withSiteTab en cours (revue tierce du 13/12)
const createdTabs = new Set(); // onglets d'appui créés par withSiteTab : fermés par leur dernier utilisateur
// 0.72.0 : lectures du site SANS onglet, depuis le service worker — essai compte par compte
// (réglage « swReads » envoyé par HubMasters). withSiteTab passe alors une poignée « paresseuse » : un onglet n'est
// obtenu (ou ouvert) que pour une écriture, une opération de la page (étiquettes, succès…) ou un repli. Repli sur
// l'onglet à la moindre réponse refusée ou illisible ; 3 échecs → lectures par l'onglet pendant 1 h.
let swFails = 0, swFailUntil = 0;
// 0.72.2 : compteurs gardés en mémoire de session (le service worker s'endort après 30 s : ils repartaient de zéro)
async function swCount(field, last) {
  const { swStats = { ok: 0, fallback: 0, last: "" } } = await chrome.storage.session.get("swStats");
  swStats[field] = (swStats[field] || 0) + 1;
  if (last) swStats.last = last;
  await chrome.storage.session.set({ swStats });
}
async function swReadsEnabled() { return Date.now() > swFailUntil && (await get("swReads", false)) === true; }
async function pickSiteTab(needsApp) {
  const tabs = await chrome.tabs.query({ url: `${SITE}/*` });
  const appTabs = tabs.filter((t) => !/\/robots\.txt$/.test(t.url || ""));
  // needsApp : opération utilisant la session du site (étiquettes, succès…) → un vrai onglet du site de préférence ;
  // /robots.txt seulement si aucun n'est ouvert et que la configuration est déjà connue.
  const needApp = needsApp && !(await get("supaCfg", null));
  const pool = needsApp && appTabs.length ? appTabs : needApp ? appTabs : tabs;
  let tab = pool.find((t) => t.status === "complete") || pool[0];
  let created = false;
  if (!tab) {
    tab = await chrome.tabs.create({ url: `${SITE}${needApp ? "/collection" : "/robots.txt"}`, active: false });
    createdTabs.add(tab.id);
    created = true;
  }
  return { id: tab.id, created };
}
/** Poignée → identifiant d'onglet (ouvert à la demande pour une poignée paresseuse). */
async function realTab(h) {
  if (typeof h === "number") return h;
  if (!h || typeof h !== "object") throw new Error("onglet du site introuvable");
  if (!h.id) {
    const t = await pickSiteTab(h.needsApp);
    h.id = t.id;
    busyTabs.set(h.id, (busyTabs.get(h.id) || 0) + 1);
    await waitComplete(h.id);
  }
  return h.id;
}
function releaseTab(id) {
  const n = (busyTabs.get(id) || 1) - 1;
  if (n > 0) busyTabs.set(id, n);
  else { busyTabs.delete(id); if (createdTabs.delete(id)) chrome.tabs.remove(id).catch(() => {}); }
}
async function withSiteTab(fn, { needsApp = false } = {}) {
  if (!needsApp && await swReadsEnabled()) {
    const h = { lazy: true, needsApp, id: null };
    try { return await fn(h); } finally { if (h.id) releaseTab(h.id); }
  }
  const { id } = await pickSiteTab(needsApp);
  busyTabs.set(id, (busyTabs.get(id) || 0) + 1);
  try {
    await waitComplete(id);
    return await fn(id);
  } finally {
    releaseTab(id);
  }
}
/** Lecture sans onglet (0.72.0) : réponse du site, ou null pour se replier sur l'onglet. */
async function swFetch(path) {
  try {
    // compteur du compte : siteSlot(prio) déjà pris par api(), seul appelant de swFetch
    const res = await fetch(`${SITE}${path}`, { credentials: "include", cache: "no-store", headers: { Accept: "application/json" } });
    let json = null;
    try { json = await res.json(); } catch (_e) { /* non JSON */ }
    if (json && (res.status === 200 || (json.code === "automation_limit") || res.status === 404 || res.status === 409)) { swFails = 0; await swCount("ok"); return { status: res.status, json }; }
    // 0.77.0 (revue 23/12) : site qui freine (429) ou demande une vérification → réponse rendue telle quelle, JAMAIS renvoyée
    // aussitôt par l'onglet (une 2e requête identique ressemblerait à un contournement) ; comptée comme un échec des
    // lectures sans onglet (3 de suite → lectures par l'onglet pendant 1 h).
    if (res.status === 429 || (json && isVerificationResponse(json))) { await swFailed(`HTTP ${res.status} (le site freine ou vérifie)`); return { status: res.status, json }; }
    throw new Error(`HTTP ${res.status}${json ? ` ${String(json.error || json.message || json.code || "").slice(0, 60)}` : " (réponse non JSON)"}`);
  } catch (e) {
    await swFailed(String((e && e.message) || e).slice(0, 120));
    return null;
  }
}
async function swFailed(last) {
  await swCount("fallback", last);
  swFails += 1;
  if (swFails >= 3) {
    swFails = 0;
    swFailUntil = Date.now() + 3600000;
    await log("warn", `Lectures sans onglet : 3 échecs de suite (${last}) — retour aux lectures par l'onglet pendant 1 h`);
  }
}

async function api(tabId, method, path, body, prio = "low") {
  // 0.75.0 (demande du 22/12) : derniers garde-fous, quel que soit l'appelant. Défausse : seulement des identifiants
  // vérifiés « pas une Légendaire » par discardConfirm. Mise en vente d'une L+ : seulement par la vente à prix fixe.
  if (method === "POST" && path === "/api/user-cards/bulk-discard") {
    const ids = (body && body.card_ids) || [];
    if (!ids.length || ids.some((id) => !discardVerified.has(id))) throw new Error("Défausse refusée : carte non vérifiée (une Légendaire L / L+ n'est jamais défaussée)");
  }
  if (method === "POST" && path === "/api/marketplace" && body && body.card_id !== fixedSaleId) {
    const c = (((await get("collection", null)) || {}).items || []).find((x) => x.id === body.card_id);
    if (isLPlus(c)) throw new Error("Mise en vente refusée : une L+ se vend seulement à prix fixe (bouton « Prix fixe »)");
  }
  await siteSlot(prio);   // 0.51.0 : toute requête au site passe par le compteur unique du compte
  if (typeof tabId === "object" && tabId && tabId.lazy && method === "GET" && await swReadsEnabled()) {   // 0.72.0 : sans onglet
    const r = await swFetch(path);
    if (r) return siteLimitSeen(r);
  }
  tabId = await realTab(tabId);
  const msg = { type: "wma-api", method, path, body };
  let res;
  try {
    res = await chrome.tabs.sendMessage(await realTab(tabId), msg);
  } catch (e) {
    // Onglet ouvert avant l'installation : on injecte le content script puis on réessaie. Seulement si le message n'a
    // jamais atteint la page (« Receiving end does not exist ») : une requête d'écriture (défausse, vente…) peut être
    // partie si la page a changé pendant l'envoi, elle n'est alors jamais renvoyée (revue du 16/12).
    if (method !== "GET" && !/Receiving end does not exist|Could not establish connection/i.test(String((e && e.message) || e))) throw new Error(`Réponse du site perdue (${(e && e.message) || e}) : requête non renvoyée`);
    await chrome.scripting.executeScript({ target: { tabId: await realTab(tabId) }, files: ["content.js"] });
    res = await chrome.tabs.sendMessage(await realTab(tabId), msg);
  }
  if (!res) throw new Error("Pas de réponse du site");
  if (res.error && !res.status) throw new Error(res.error);
  return siteLimitSeen(res);
}
/**
 * 0.77.0 (revue 23/12) : le site freine (429) ou signale la limite de requêtes (403 automation_limit) → TOUTES les requêtes
 * de ce compte (sauf l'enchère auto) attendent 65 s (siteSlot). Avant, seuls les prix et le pool réagissaient : les autres
 * lectures (collection, relectures, ventes) continuaient au même rythme.
 */
async function siteLimitSeen(res) {
  if (res && (res.status === 429 || (res.status === 403 && res.json && res.json.code === "automation_limit"))) {
    const until = Date.now() + 65000;
    await withLock("priceRate", async () => {
      const { priceBlockedUntil = 0 } = await chrome.storage.session.get("priceBlockedUntil");
      if (until > priceBlockedUntil) await chrome.storage.session.set({ priceBlockedUntil: until });
    }).catch(() => {});
  }
  return res;
}

// ----------------------------------------------------------------------------- prix
/**
 * Prix d'une carte : UNE requête /price-history couvre toutes ses raretés (toutes enregistrées). Rien n'est demandé
 * au site si le prix connu est encore valable (7 jours depuis 0.30.0).
 * @returns l'entrée de la rareté demandée
 */
async function fetchPrice(tabId, cardId, rarity, force = false) {
  const key = priceKey(cardId, rarity);
  if (!force) {
    const known = await db.get("prices", key);
    if (isFresh(known, (await settings()).priceMaxAgeHours)) return known;
  }
  let r = await api(tabId, "GET", `/api/marketplace/cards/${cardId}/price-history`);   // créneau pris dans api()
  if (r.status === 403 && r.json && r.json.code === "automation_limit") {
    // Limite du site atteinte malgré tout (autre onglet, requêtes du site lui-même…) : pause de 65 s, puis UN nouvel essai.
    await log("warn", "Prix : limite de requêtes du site atteinte, pause de 65 s");
    await chrome.storage.session.set({ priceBlockedUntil: Date.now() + 65000 });
    r = await api(tabId, "GET", `/api/marketplace/cards/${cardId}/price-history`);
  }
  if (r.status === 403 && r.json && r.json.code === "automation_limit") { const e = new Error("Prix : limite de requêtes du site atteinte deux fois de suite"); e.limit = true; throw e; }
  if (r.status !== 200) throw new Error(`Prix indisponible (${r.status})`);
  const entries = priceEntriesFromHistory(r.json, cardId, rarity);
  await db.putMany("prices", entries);
  queuePricePush(entries).catch(() => {});   // 0.53.0 : envoyé à HubMasters au prochain contact (pool commun)
  schedulePriceBump();
  return Object.fromEntries(entries)[key];
}
/**
 * Créneau pour UNE requête au site (0.51.0 : compteur UNIQUE du compte, toutes requêtes confondues ;
 * avant, seuls les prix étaient comptés). Plafond 25 / min glissante (SITE_RATE_LIMIT) ; les lectures de fond (« low »)
 * laissent une réserve (5, ou 10 sur le compte qui surveille le marché ou a une enchère auto proche) et sont espacées ;
 * « high » (alertes) peut utiliser la réserve ; « critical » (enchère auto) n'attend jamais, il est seulement compté.
 * Rien (sauf « critical ») pendant un blocage signalé par le site. Sous verrou ; attente par tranches de 10 s.
 */
async function siteSlot(prio = "low") {
  // Verrou tenu seulement pour « vérifier + inscrire » (pas pendant l'attente) : les requêtes de la page du site
  // (wma-price-seen) sont donc comptées à temps (revue du 02/12).
  // 0.66.0 (21/12) : un compte RÉCENT est bloqué par le site après ~15 requêtes / min : le hub lui donne un plafond plus bas.
  // 0.77.0 (revue 23/12) : « critical » (enchère auto) n'attend jamais : plafond et réserve inutiles, aucune lecture de
  // chrome.storage.local sur le chemin de la mise (une lecture attend la fin d'une grosse écriture, ex. une grosse collection).
  const rl = prio === "critical" ? {} : (await get("siteRate", null)) || {};
  const limit = Number(rl.limit) > 0 ? Math.min(SITE_RATE_LIMIT, Number(rl.limit)) : SITE_RATE_LIMIT;
  const reserve = prio === "low" ? Math.min(limit - 1, Math.max(await siteReserve(), Number(rl.reserve) || 0)) : SITE_RESERVE;
  for (;;) {
    const wait = await withLock("priceRate", async () => {
      const { priceTimes = [], priceBlockedUntil = 0 } = await chrome.storage.session.get(["priceTimes", "priceBlockedUntil"]);
      const now = Date.now();
      const w = Math.max(siteWait(priceTimes, now, { prio, reserve, limit }), prio === "critical" ? 0 : priceBlockedUntil - now);
      if (w <= 0) await chrome.storage.session.set({ priceTimes: [...priceTimes.filter((t) => now - t < 60000), now] });
      return w;
    });
    if (wait <= 0) return;
    await sleep(Math.min(wait, 10000) + Math.random() * 300);   // petit décalage : plusieurs demandeurs ne repartent pas ensemble
  }
}
const priceSlot = () => siteSlot("low");
/** Réserve du compte : plus grande s'il surveille le marché (alertes) ou a une enchère auto qui finit dans les 10 min. */
let reserveCache = { at: 0, v: SITE_RESERVE };
async function siteReserve() {
  if (Date.now() - reserveCache.at < 15000) return reserveCache.v;
  let v = SITE_RESERVE;
  try {
    const [cfg, snipes] = [await get("alertCfg", null), await get("snipes", [])];
    const soon = snipes.some((x) => x.status === "active" && x.endAt && Date.parse(x.endAt) - Date.now() < 10 * 60000);
    if ((cfg && cfg.enabled) || soon) v = SITE_RESERVE_WATCHER;
    // 0.61.0 : à moins de 3 min d'une mise, les lectures de fond s'arrêtent presque (1 / min) : la
    // surveillance de l'enchère (« critical ») ne doit jamais pousser le compte vers la limite du site.
    if (snipes.some((x) => x.status === "active" && x.endAt && Math.abs(Date.parse(x.endAt) - Date.now()) < 3 * 60000)) v = 24;
  } catch (_e) { /* réserve normale */ }
  reserveCache = { at: Date.now(), v };
  return v;
}
/**
 * Prix relevés par CE compte, à envoyer à HubMasters (0.53.0) : le hub ne relit plus les bases de prix
 * de toutes les extensions (1,8 Go de mémoire) ; il garde un seul exemplaire du pool. Boîte d'envoi en mémoire de session
 * (gardée tant que Chrome tourne), vidée quand le hub confirme la réception. Sans hub : elle se remplit puis plafonne.
 */
const PRICE_PUSH_MAX = 20000, PRICE_PUSH_BATCH = 1500;   // 1 500 ≈ 0,25 Mo par contact
function queuePricePush(entries) {
  return withLock("pricePush", async () => {
    const { pricePush = {} } = await chrome.storage.session.get("pricePush");
    for (const [k, v] of entries) pricePush[k] = v;
    const keys = Object.keys(pricePush);
    if (keys.length > PRICE_PUSH_MAX) for (const k of keys.slice(0, keys.length - PRICE_PUSH_MAX)) delete pricePush[k];
    await chrome.storage.session.set({ pricePush });
  });
}
async function pricePushBatch() {
  const { pricePush = {} } = await chrome.storage.session.get("pricePush");
  const keys = Object.keys(pricePush).slice(0, PRICE_PUSH_BATCH);
  return keys.length ? Object.fromEntries(keys.map((k) => [k, pricePush[k]])) : null;
}
function pricePushDone(sent) {
  return withLock("pricePush", async () => {
    const { pricePush = {} } = await chrome.storage.session.get("pricePush");
    for (const [k, v] of Object.entries(sent)) if (pricePush[k] && pricePush[k].fetchedAt === v.fetchedAt) delete pricePush[k];
    await chrome.storage.session.set({ pricePush });
  });
}
/** Envoi des clés modifiées au hub (0.54.0) ; full : le hub n'a pas (ou plus) l'état de ce compte → tout renvoyer. */
let syncRun = null;
// 0.80.0 : collection envoyée par différences quand le hub le propose (« colDiff » dans la réponse du contact, hub
// ≥ 1.67.0). colSent = dernière version acceptée par le hub, gardée aussi dans chrome.storage.session (empreintes des
// lignes, sans les cartes : le service worker s'endort après 30 s et se réveille ~1 fois par minute ; sans elle, chaque
// réveil renvoyait tout — relecture du 23/12). Demande d'état complet, refus « colResync » ou réponse sans « colOk » →
// tout est renvoyé une fois. Gros compte : 13,6 Mo à chaque changement → quelques Ko.
let colSent = null, colSentLoaded = false, hubColDiff = false;
function setColSent(v) {
  colSent = v;
  colSentLoaded = true;
  chrome.storage.session.set({ colSent: colSentText(v) }).catch(() => {});
}
async function loadColSent() {
  if (colSentLoaded) return;
  colSentLoaded = true;
  try { if (!colSent) colSent = colSentParse((await chrome.storage.session.get("colSent")).colSent); } catch (_e) { colSent = null; }
}
function syncPush(post, full) {
  if (full) { syncMark([...SYNC_KEYS]); setColSent(null); }
  // 0.77.0 (revue 23/12) : un seul envoi à la fois. Une grosse collection (11 Mo) peut mettre plus d'une minute à partir :
  // le contact suivant relançait un 2e envoi des mêmes clés en parallèle (mémoire et processeur en double).
  return syncRun || (syncRun = syncPushNow(post, full).finally(() => { syncRun = null; }));
}
async function syncPushNow(post, full) {
  if (!syncDirty.size || importing) return;
  // 0.77.0 : mise d'une enchère auto dans moins de 3 min → envoi remis au contact suivant (un gros envoi occupe le
  // service worker plusieurs dixièmes de seconde ; rien ne doit retarder la surveillance de l'enchère).
  if (await snipeBidSoon()) return;
  const keys = [...syncDirty.keys()];
  // 0.77.0 : versions relevées AVANT la lecture (une clé réécrite pendant la lecture reste marquée et repart au contact suivant)
  const vers0 = new Map(keys.map((k) => [k, syncDirty.get(k)]));
  // 0.78.0 : tout ce qui a été écrit avant cet instant part dans cet envoi (sauf clés remises pour la taille) :
  // le hub s'en sert pour « collection puis prix » (la collection terminée est connue) au lieu de l'heure de relecture du disque.
  const readAt = Date.now();
  const others = keys.filter((k) => k !== "collection");
  const vals = others.length ? await chrome.storage.local.get(others) : {};
  if (keys.includes("collection")) vals.collection = await readCollection();   // copie en mémoire : pas de relecture de 11 Mo
  // 0.77.0 : chaque clé mise en texte UNE fois (avant : une fois pour la taille, une 2e fois pour l'envoi)
  const parts = [], vers = {};
  let size = 0, skipped = false, colPart = "", colCommit = null;
  for (const k of keys) {
    let json;
    if (k === "collection" && hubColDiff) {   // 0.80.0 : seulement les cartes changées depuis la dernière version acceptée
      await loadColSent();
      const plan = planColSync(vals.collection, colSent, `${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}`);
      json = JSON.stringify(plan.body);
      if (size && size + json.length > SYNC_MAX_BYTES) { skipped = true; continue; }
      colPart = `,"colDiff":${json}`;
      colCommit = plan.commit;
    } else {
      json = JSON.stringify(vals[k] === undefined ? null : vals[k]);
      if (size && size + json.length > SYNC_MAX_BYTES) { skipped = true; continue; }
      parts.push(`${JSON.stringify(k)}:${json}`);
    }
    vers[k] = vers0.get(k);
    size += json.length;
  }
  const sent = parts.length + (colPart ? 1 : 0);
  const r = await post.raw("/api/bridge/sync", `{"uid":${JSON.stringify(post.uid)},"keys":{${parts.join(",")}}${colPart},"full":${!!full && sent === keys.length}${skipped ? "" : `,"upto":${readAt}`}}`, 60000);
  const res = r.ok ? ((await r.json().catch(() => ({}))) || {}) : {};
  if (res.ok !== true) return;
  // Le hub n'avait pas la version de base (redémarré, ou il a oublié ce compte) : rien d'appliqué pour la collection →
  // elle reste à envoyer, en entier la prochaine fois. Sinon la version acceptée devient la base des prochains envois.
  // 0.80.0 (vérification du 23/12) : base retenue seulement sur « colOk » (un hub qui ignore « colDiff » ne doit pas
  // passer pour une acceptation) ; refus ou silence → base oubliée, collection laissée à envoyer (entière la prochaine fois).
  if (colPart && res.colOk !== true) { setColSent(null); delete vers.collection; }
  else if (colCommit) setColSent(colCommit);
  for (const [k, v] of Object.entries(vers)) if (syncDirty.get(k) === v) syncDirty.delete(k);
  syncSave();
}
/** 0.77.0 (revue 23/12) : une enchère auto active doit-elle miser dans les `ms` prochaines millisecondes (ou mise en cours) ? */
async function snipeBidSoon(ms = 3 * 60000) {
  const now = Date.now();
  return (await get("snipes", [])).some((x) => x.status === "active" && x.endAt
    && Date.parse(x.endAt) - (x.leadMs || SNIPE_LEAD_DEFAULT_MS) - now < ms && Date.parse(x.endAt) - now > -5 * 60000);
}
/**
 * Allègement (0.55.0 ; décisions de l'utilisateur du 20/12) : journal et défausses 7 jours, ventes 30
 * jours, détail des tirages 48 h (l'agrégat garde les totaux), prix des seules cartes du compte et des souhaits.
 * SEULEMENT quand HubMasters confirme avoir gardé tout l'historique de ce compte (trimOk) ; au plus une fois par 20 h ;
 * jamais pendant une tâche. Sans hub : rien n'est raccourci (comme avant).
 */
let trimming = false;
async function trimHistory() {
  const s = await state(), now = Date.now();
  if (trimming || importing || jobActive || discardActive || now - (s.trimAt || 0) < 20 * 3600000) return;
  trimming = true;
  try {
    await patchState({ trimAt: now });
    const out = [];
    for (const [k, days] of Object.entries(KEEP_DAYS)) {
      const cut = now - days * 86400000;
      let removed = 0;
      await mutate(k, [], (l) => { const kept = keepRecent(l, TRIM_FIELD[k], cut); removed = (Array.isArray(l) ? l.length : 0) - kept.length; return removed ? kept : l; });   // 0.77.0 : rien d'enlevé → pas d'écriture
      if (removed) out.push(`${k} −${removed}`);
    }
    const pulls = await db.deletePullsBefore(new Date(now - KEEP_PULLS_HOURS * 3600000).toISOString()).catch(() => 0);
    if (pulls) { out.push(`tirages −${pulls}`); await bump("pulls"); }
    // Prix : seulement si la collection est connue (sinon on ne sait pas quelles cartes garder).
    const col = await get("collection", null);
    if (col && Array.isArray(col.items) && col.items.length) {
      const keep = new Set(col.items.filter((c) => c.cardId).map((c) => priceKey(c.cardId, c.rarity)));
      for (const k of ((await get("wishRef", null)) || {}).keys || []) keep.add(k);
      for (const x of await get("snipes", [])) if (x.cardId && x.rarity) keep.add(priceKey(x.cardId, x.rarity));
      for (const a of ((await get("auctions", null)) || {}).items || []) if (a.cardId && a.rarity) keep.add(priceKey(a.cardId, a.rarity));
      const n = await db.prunePrices(keep).catch(() => 0);
      if (n) { out.push(`prix −${n} (cartes d'autres comptes)`); await bump("prices"); }
    }
    if (out.length) await log("info", `Allègement (HubMasters garde l'historique complet) : ${out.join(", ")}`);
  } finally { trimming = false; }
}
/**
 * Sessions à la demande (0.57.0) : le hub demande « prêt à t'éteindre ? » (offerStop) ; l'extension
 * répond selon ce qu'elle a en cours. Rien n'est éteint sans ce « oui » : enchère auto à moins de 20 min (tous modes),
 * tâche, défausse, ouverture de paquets, réclamation, vérification du site, envois au hub pas encore partis.
 */
async function stopReadiness() {
  const s = await state(), now = Date.now();
  if (jobActive || discardActive || recapCurrent || importing || trimming) return { ok: false, why: "tâche en cours" };
  if (auctionsBusy) return { ok: false, why: "relecture des enchères ou remise en vente en cours" };   // 0.61.0
  if ((s.running && now - s.running < STALE_MS) || claimActive || directRuns.size) return { ok: false, why: "ouverture de paquets ou succès en cours" };
  if (s.paused) return { ok: false, why: `extension en pause${s.pauseReason ? " : " + s.pauseReason : ""}` };
  const sn = (await get("snipes", [])).filter((x) => x.status === "active");
  if (sn.some((x) => !x.endAt || Date.parse(x.endAt) - now < 20 * 60000)) return { ok: false, why: "enchère auto active (moins de 20 min ou en recherche)" };
  await flushLog();
  try { await flushCollection(); } catch (_e) { return { ok: false, why: "collection pas encore écrite" }; }   // 0.77.0 : écriture différée faite avant l'extinction
  if (syncDirty.size) return { ok: false, why: "envois au hub en attente" };
  const { pricePush = {} } = await chrome.storage.session.get("pricePush");
  if (Object.keys(pricePush).length) return { ok: false, why: "prix pas encore envoyés au hub" };
  // 0.69.5 : rechargement quotidien de la collection à faire (session à la demande réveillée par le hub 1 min avant :
  // elle se rendormait avant l'heure, et plusieurs comptes n'étaient plus rechargés depuis plusieurs jours)
  if ((await settings()).nightCollection && s.dailyCollectionDue && (s.nightCollectionAt || 0) < s.dailyCollectionDue
      && s.dailyCollectionDue - now < 5 * 60000 && now - s.dailyCollectionDue < 12 * 3600000 && await get("collection", null))
    return { ok: false, why: "rechargement quotidien de la collection à faire" };
  // 0.67.2 : prix des cartes tirées encore en file (gardée : reprise au prochain allumage au-delà de 15 min)
  if ((await get("pullPriceTodo", [])).some((x) => now - x.at < 15 * 60000)) return { ok: false, why: "prix des cartes tirées en cours" };
  // 0.75.0 : vente à prix fixe d'une L+ à remettre en vente (ou enchère terminée pas encore traitée), hors pause de nuit
  // (attente seulement si une place est libre et l'essai dû : sinon la session pourrait ne jamais s'éteindre)
  const auc = await get("auctions", null), slot = !auc || (auc.count || 0) < (auc.max || 5);
  if ((await get("fixedSales", [])).some((e) => (e.state === "waiting" && slot && !(e.retryAt > now)) || (e.state === "on" && e.endAt && e.endAt < now))
      && !(await nightPauseNow())) return { ok: false, why: "remise en vente à prix fixe (L+) à faire" };
  return { ok: true, why: "" };
}
/** Requêtes au site de la dernière minute (envoyé au hub : santé et futur budget partagé). */
async function siteRpm() {
  const { priceTimes = [] } = await chrome.storage.session.get("priceTimes");
  return priceTimes.filter((t) => Date.now() - t < 60000).length;
}
/** Attente longue sans laisser le service worker s'endormir (> 30 s d'inactivité) : petit appel d'API toutes les 10 s. */
async function wakeSleep(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { await sleep(Math.min(10000, end - Date.now())); await chrome.storage.session.get("priceTimes").catch(() => {}); }
}
let priceBumpTimer = null;
function schedulePriceBump() {
  if (!priceBumpTimer) priceBumpTimer = setTimeout(() => { priceBumpTimer = null; bump("prices"); }, 5000);
}
/** Prix de plusieurs cartes : une requête par carte générique au plus, cartes à jour ignorées. */
async function fetchPrices(tabId, cards, { force = false, onProgress, cancelled } = {}) {
  const st = await settings();
  const byCard = new Map();
  for (const c of cards) if (c.cardId && !byCard.has(c.cardId)) byCard.set(c.cardId, c.rarity);
  let todo = [...byCard.entries()];
  if (!force) {
    const known = await db.getMany("prices", todo.map(([id, r]) => priceKey(id, r)));
    todo = todo.filter(([id, r]) => !isFresh(known[priceKey(id, r)], st.priceMaxAgeHours));
  }
  // Arrêt (0.29.0, revue de charge du 16/12) : limite du site atteinte malgré la pause, ou 3 échecs de suite. Avant, la
  // boucle passait à la carte suivante et continuait de solliciter le site pendant des heures.
  let fails = 0;
  for (let i = 0; i < todo.length; i++) {
    if (cancelled && (await cancelled())) break;
    try { await fetchPrice(tabId, todo[i][0], todo[i][1], true); fails = 0; } catch (e) {
      fails += 1;
      await log("warn", String((e && e.message) || e));
      if (e && e.limit) throw new Error(`Prix arrêtés après ${i} carte(s) : limite de requêtes du site atteinte`);
      if (fails >= 3) throw new Error(`Prix arrêtés après ${i + 1} carte(s) : 3 échecs de suite`);
    }
    if (onProgress) await onProgress(i + 1, todo.length);
    await sleep(PRICE_SPACING_MS);
  }
  return todo.length;
}

// ----------------------------------------------------------------------------- étiquettes (base du site)
async function supa(tabId, op, args) {
  const msg = { type: "wma-supa", op, args };
  let res;
  try { res = await chrome.tabs.sendMessage(await realTab(tabId), msg); }
  catch (_e) {
    await chrome.scripting.executeScript({ target: { tabId: await realTab(tabId) }, files: ["content.js"] });
    res = await chrome.tabs.sendMessage(await realTab(tabId), msg);
  }
  if (res && res.error === "SESSION_EXPIRED") {
    // Le site renouvelle sa session au chargement d'une page : on recharge l'onglet puis on réessaie une fois.
    await chrome.tabs.reload(await realTab(tabId));
    await sleep(1500);
    await waitComplete(await realTab(tabId));
    await sleep(2000);
    res = await chrome.tabs.sendMessage(await realTab(tabId), msg);
  }
  if (!res) throw new Error("Pas de réponse du site (étiquettes)");
  if (res.error) throw new Error(res.error === "SESSION_EXPIRED" ? "Session WikiMasters expirée : rechargez le site" : res.error);
  if (res.status >= 400) throw new Error(`Étiquettes : erreur HTTP ${res.status}`);
  return res.json;
}

/**
 * Pose les étiquettes d'un plan [{userCardId, title, tag, keyword}] : crée les étiquettes manquantes,
 * puis une seule requête groupée. Renvoie { applied, created:[noms] }.
 */
async function applyTagPlan(tabId, plan) {
  if (!plan.length) return { applied: 0, created: [] };
  const existing = await supa(tabId, "listTags", {});
  const byName = new Map((existing || []).map((t) => [t.name.toLowerCase(), t]));
  const created = [];
  for (const name of [...new Set(plan.map((p) => p.tag))]) {
    if (byName.has(name.toLowerCase())) continue;
    const r = await supa(tabId, "createTag", { name });
    const t = Array.isArray(r) ? r[0] : r;
    if (!t || !t.id) throw new Error(`Création de l'étiquette « ${name} » impossible`);
    byName.set(name.toLowerCase(), t);
    created.push(name);
    await sleep(800);
  }
  let applied = 0;
  for (const lot of chunks(plan, 100)) {
    await supa(tabId, "addTags", { rows: lot.map((p) => ({ user_card_id: p.userCardId, tag_id: byName.get(p.tag.toLowerCase()).id })) });
    applied += lot.length;
    await sleep(800);
  }
  await mutate("tagLog", [], (tl) => [...tl, ...plan.map((p) => ({ at: nowIso(), title: p.title, tag: p.tag, keyword: p.keyword }))].slice(-3000));
  // Collection locale tenue à jour (pas besoin de la recharger pour voir les étiquettes posées).
  // 0.77.0 (revue 23/12) : étiquettes déjà présentes (paquet : posées d'avance par recordPackNow) → collection non réécrite.
  const byCard = new Map();
  for (const p of plan) byCard.set(p.userCardId, [...(byCard.get(p.userCardId) || []), p.tag]);
  await mutate("collection", null, (col) => {
    if (!col || !col.items) return col;
    let hit = false;
    const items = col.items.map((c) => {
      const add = byCard.get(c.id);
      if (!add || add.every((t) => (c.tags || []).includes(t))) return c;
      hit = true;
      return { ...c, tags: [...new Set([...(c.tags || []), ...add])] };
    });
    return hit ? { ...col, items } : col;
  });
  await mutate("tagOptions", [], (t) => (plan.every((p) => t.includes(p.tag)) ? t : [...new Set([...t, ...plan.map((p) => p.tag)])].sort()));
  await log("info", `Étiquetage : ${applied} étiquette(s) posée(s)${created.length ? `, créée(s) : ${created.join(", ")}` : ""}`);
  return { applied, created };
}

// ----------------------------------------------------------------------------- ouverture des paquets
/** Pastille sur l'icône : progression pendant l'ouverture (la popup peut être fermée). */
async function badge(text) {
  try {
    await chrome.action.setBadgeBackgroundColor({ color: text === "!" ? "#d9534f" : "#1f9d6b" });
    await chrome.action.setBadgeText({ text });
  } catch (_e) { /* sans importance */ }
}

// Aucune notification Chrome (demande de l'utilisateur, 30/11/2026) : les informations sont dans la popup,
// le tableau de bord et le Journal.

/**
 * 0.77.0 (revue 23/12) : une seule programmation à la fois (verrou). Deux appels simultanés (fin d'ouverture + réveil du
 * service worker, réglages…) pouvaient s'entrelacer : alarme de l'un, heure affichée (nextOpenAt) de l'autre.
 */
function schedule(opts = {}) { return withLock("schedule", () => scheduleNow(opts)); }
async function scheduleNow(opts = {}) {
  const st = await settings();
  const s = await state();
  await chrome.alarms.clear(ALARM);
  if (!st.autoOpen || s.paused) {
    await patchState({ nextOpenAt: null });
    return;
  }
  const smart = st.openTiming === "smart" ? smartDelayMinutes(s.packsRemaining, s.packsLastRegenAt) : null;
  let minutes = s.failures > 0 ? backoffMinutes(s.failures) : smart != null ? smart : nextDelayMinutes(st.minMinutes, st.maxMinutes);
  let mode = smart != null && !(s.failures > 0) ? "smart" : "random";
  // 0.57.0 ( : sessions à la demande) : au démarrage de Chrome, l'ouverture déjà prévue est gardée (passée :
  // dans 30 s). Avant, chaque démarrage tirait une nouvelle attente : une session éteinte puis rallumée n'ouvrait jamais.
  if (opts.keepPlanned && s.nextOpenAt && s.nextOpenAt > Date.now() - 12 * 3600000) {
    minutes = Math.min(minutes, Math.max(0.5, (s.nextOpenAt - Date.now()) / 60000));
    mode = s.nextOpenMode || mode;
  }
  // Limite quotidienne du site (120 / 24 h, demande du 01/12) : pause de nuit d'un seul tenant + garde-fou 24 h glissantes.
  const now = Date.now();
  const lim = await dailyLimitInfo(st, s, now);
  const adj = adjustForLimits(minutes, { now, plan: lim.plan, times: lim.times, windowEnd: lim.end });
  // Rechargement quotidien de la collection (0.50.0 : plus rien pendant la pause de nuit, sauf alertes et achats) :
  // 10 à 40 min APRÈS la fin de la pause. Chaque compte a sa propre pause tirée au hasard : les rechargements s'étalent.
  const due = lim.plan ? nextCollectionDue(s.dailyCollectionDue, s.nightCollectionAt, lim.plan.end, now) : null;
  if (due) {
    await patchState({ dailyCollectionDue: due });
    await chrome.alarms.create(NIGHT_COLLECTION_ALARM, { when: due });
  }
  if (adj.mode) { minutes = adj.minutes; mode = adj.mode; }
  // Refus « limite quotidienne » du site : on attend l'heure indiquée par le site (pas de recul exponentiel).
  if (s.dailyRetryAt && s.dailyRetryAt > now && (s.dailyRetryAt - now) / 60000 + 1 > minutes) { minutes = Math.round((s.dailyRetryAt - now) / 60000 + 1 + Math.random() * 4); mode = "limit"; }
  await chrome.alarms.create(ALARM, { delayInMinutes: minutes });
  await patchState({ nextOpenAt: now + minutes * 60000, nextOpenMode: mode });
}
/** Pause de nuit prévue (gardée jusqu'à sa fin, puis tirée pour la nuit suivante) et paquets ouverts sur 24 h. */
async function dailyLimitInfo(st, s, now = Date.now()) {
  let plan = null;
  if (st.nightPause !== false) {
    plan = s.nightPlan && s.nightPlan.end > now ? s.nightPlan : planNightPause(now);
    if (!s.nightPlan || s.nightPlan.start !== plan.start) await patchState({ nightPlan: plan });
  }
  // Fenêtre de 24 h du site : connue grâce au dernier refus « limite quotidienne » (retry_after = remise à zéro).
  let resetAt = s.dailyResetAt || null;
  if (!resetAt) {   // pas encore mémorisée : dernier refus « limite quotidienne » du Journal (retry_after)
    const line = [...(await get("log", []))].reverse().find((l) => /rate_limit_daily/.test(l.message || ""));
    const m = line && /"retry_after":"([^"]+)"/.exec(line.message);
    if (m && !Number.isNaN(Date.parse(m[1]))) { resetAt = Date.parse(m[1]); await patchState({ dailyResetAt: resetAt }); }
  }
  const recs = resetAt ? await db.pullsSince(new Date(Math.min(resetAt, now - 86400000)).toISOString()).catch(() => []) : [];
  const w = packsInWindow(recs.map((r) => r.at), now, resetAt);
  const p24 = w.start ? w.count : null;
  if (s.packs24h !== p24 || s.packsWindowEnd !== w.end) await patchState({ packs24h: p24, packsWindowEnd: w.end });   // 0.77.0 : seulement s'il change
  return { plan, times: w.times, count: w.count, end: w.end };
}

/**
 * Enregistre un paquet ouvert sur le site (par l'extension en direct OU à la main) : historique, état,
 * étiquettes automatiques, prix moyens. Les paquets sont traités l'un après l'autre (file).
 */
let recordChain = Promise.resolve();
function recordPack(tabId, d) {
  recordChain = recordChain.then(() => recordPackNow(tabId, d)).catch((e) => log("warn", `Enregistrement du paquet : ${e.message || e}`));
  return recordChain;
}
async function recordPackNow(tabId, d) {
  const kind = classifyOpenResponse(d.status, d.json);
  if (kind === "verification") {
    // Pas de notification Chrome ni de pause ici (demande de l'utilisateur, 30/11) : l'ouverture en direct attend 6 s
    // puis reprend si possible (content.js), sinon s'arrête (openPacks).
    await log("info", "Vérification humaine demandée par le site : attente de 6 s puis reprise");
    return;
  }
  if (kind !== "ok") {
    // Refus « limite quotidienne » (aussi à la main) : retry_after = remise à zéro de la fenêtre de 24 h du site.
    const t = d.json && d.json.rate_limit_daily ? Date.parse(d.json.retry_after || "") : NaN;
    if (!Number.isNaN(t)) await patchState({ dailyRetryAt: t, dailyResetAt: t });
    await log("info", `Ouverture refusée par le site : ${d.status} ${JSON.stringify(d.json).slice(0, 200)}`);
    return;
  }
  const st = await settings();
  const at = nowIso();
  const pack = d.path.split("/").pop();
  const recs = d.json.cards.map((c) => pullRecord(c, at, pack));
  await db.addPulls(recs);
  await mutate("pullAgg", null, (agg) => addToPullAgg(agg, recs));
  // Descriptions longues : une entrée par carte générique.
  await db.putMany("summaries", d.json.cards.filter((c) => c.id).map((c) => [c.id, String(c.summary || "").slice(0, 400)]));
  await bump("pulls");
  // Étiquettes prévues AVANT l'ajout à la collection locale : la carte y entre déjà étiquetée, si bien que la vente auto
  // en boucle (cartes sans étiquette) ne peut pas la choisir pendant que l'étiquette est posée sur le site (01/12).
  const rules = effectiveTagRules(st);
  // 0.47.0 : titres déjà gardés (HubMasters « Cartes gardées ») : pas d'étiquette de mots-clés, sauf L / L+.
  const kept = await keptSet();
  const pulled = d.json.cards.map((c) => ({ userCardId: c.user_card_id, cardId: c.id, title: c.wikipedia_title, category: c.category, summary: c.summary, rarity: c.rarity, tags: [] }));
  const wish = await wishSpec(st);   // 0.49.0 : liste de souhaits de référence (HubMasters)
  const plan = rules.length || wish ? planTagging(pulled, rules, kept, wish) : [];
  if (kept.size && rules.length) {
    const plain = planTagging(pulled, rules, null, wish);
    const skipped = plain.filter((p) => !plan.some((q) => q.userCardId === p.userCardId && q.tag === p.tag));
    if (skipped.length) await log("info", `Étiquette auto non posée (titre déjà gardé, carte laissée vendable) : ${[...new Set(skipped.map((p) => `« ${p.title} »`))].slice(0, 10).join(", ")}`);
  }
  // Par carte|rareté (un doublon s'ajoute à l'entrée existante : l'étiquette protège alors tout le groupe — prudent).
  const keyOfCard = new Map(d.json.cards.map((c) => [c.user_card_id, `${c.id}|${c.rarity}`]));
  const planned = new Map();
  for (const p of plan) { const k = keyOfCard.get(p.userCardId); if (k) planned.set(k, [...(planned.get(k) || []), p.tag]); }
  // Collection locale mise à jour avec les cartes tirées : pas besoin de recharger la collection depuis le site.
  await mutate("collection", null, (col) => (col && col.items ? { ...col, items: addPackToCollection(col.items, d.json.cards, at)
    .map((c) => { const k = `${c.cardId}|${c.rarity}`; return planned.has(k) ? { ...c, tags: [...new Set([...(c.tags || []), ...planned.get(k)])] } : c; }) } : col));
  await patchState({ packsRemaining: d.json.packs_remaining ?? null, packsLastRegenAt: d.json.packs_last_regen_at ?? null, failures: 0 });
  {
    // Étiquettes qui n'avaient pas pu être posées sur le site : nouvel essai avec celles de ce paquet (la collection
    // locale les montre déjà ; sans ce rattrapage, une L pourrait redevenir vendable après rechargement — revue du 02/12).
    // Paquet du jour : requête à part (une ancienne ligne impossible ne bloque jamais les nouvelles — revue du 02/12).
    let failed = [];
    if (plan.length) {
      try {
        const r = await applyTagPlan(tabId, plan);
        const s = await state();
        await patchState({ runTagged: (s.runTagged || 0) + r.applied });
      } catch (e) { failed = plan.map((p) => ({ ...p, tries: 0 })); await log("warn", `Étiquetage automatique : ${e.message || e} — nouvel essai à la prochaine ouverture`); }
    }
    // Rattrapage : chaque ancienne ligne seule, 3 essais au plus (exemplaire vendu, défaussé ou déjà étiqueté → abandon).
    const pending = await get("tagRetry", []);
    const keep = pending.slice(10);   // 10 lignes au plus par ouverture (R5), les autres attendent
    for (const p of pending.slice(0, 10)) {
      await sleep(800);
      try { await applyTagPlan(tabId, [p]); }
      catch (_e) { if ((p.tries || 0) + 1 < 3) keep.push({ ...p, tries: (p.tries || 0) + 1 }); else await log("warn", `Étiquetage automatique abandonné : « ${p.title} » (${p.tag})`); }
    }
    if (failed.length || keep.length || (await get("tagRetry", [])).length) await set({ tagRetry: [...keep, ...failed].slice(-300) });
  }
  queuePrices(recs);   // prix des cartes tirées (cache respecté) : en file, sans retarder l'ouverture (limite 25 / min)
}
/**
 * File des prix des cartes tirées : traitée à part (priceSlot), pour ne pas bloquer l'enregistrement des paquets.
 * 0.67.2 (22/12) : file GARDÉE dans le stockage (avant : en mémoire). Une session à la demande éteinte juste après une
 * ouverture, ou un redémarrage de l'extension, perdait ces prix : 52 cartes sans prix le 22/12 (dont une L
 * tirée le 20/12, « prix : aucun » dans À surveiller). Reprise au démarrage et toutes les 30 min ; au démarrage,
 * les cartes obtenues ces 3 derniers jours sans prix sont ajoutées (rattrapage des pertes passées).
 */
const PULL_PRICE_MAX = 500, PULL_PRICE_DAYS = 3;
let pullPriceBusy = false;
function queuePrices(cards) {
  addPullPrices(cards).then(() => drainPullPrices()).catch(() => {});
}
function addPullPrices(cards) {
  return mutate("pullPriceTodo", [], (t) => {
    const seen = new Set(t.map((x) => x.k)), now = Date.now();
    for (const c of cards) {
      if (!c || !c.cardId || !c.rarity) continue;
      const k = priceKey(c.cardId, c.rarity);
      if (!seen.has(k)) { seen.add(k); t.push({ k, cardId: c.cardId, rarity: c.rarity, at: now }); }
    }
    return t.filter((x) => now - x.at < PULL_PRICE_DAYS * 864e5).slice(-PULL_PRICE_MAX);
  });
}
async function seedPullPrices() {
  const col = await get("collection", null);
  if (!col || !Array.isArray(col.items)) return;
  const since = Date.now() - PULL_PRICE_DAYS * 864e5, st = await settings();
  const recent = col.items.filter((c) => c.cardId && c.rarity && Date.parse(c.obtainedAt || "") >= since);
  if (!recent.length) return;
  const known = await db.getMany("prices", recent.map((c) => priceKey(c.cardId, c.rarity)));
  const miss = recent.filter((c) => !isFresh(known[priceKey(c.cardId, c.rarity)], st.priceMaxAgeHours));
  if (miss.length) { await addPullPrices(miss); await log("info", `Prix des cartes tirées : ${miss.length} carte(s) récente(s) sans prix remise(s) en file`); }
}
async function drainPullPrices() {
  if (pullPriceBusy || await nightPauseNow()) return;
  pullPriceBusy = true;
  try {
    for (let round = 0; round < 40; round++) {
      const lot = (await get("pullPriceTodo", [])).slice(0, 25);
      if (!lot.length) break;
      await withSiteTab((tabId) => fetchPrices(tabId, lot));   // cache respecté ; limite du site / 3 échecs : lot gardé, repris plus tard
      const done = new Set(lot.map((x) => x.k));
      await mutate("pullPriceTodo", [], (t) => t.filter((x) => !done.has(x.k)));
    }
  } catch (e) { await log("warn", `Prix des cartes tirées : ${(e && e.message) || e}`); }
  finally { pullPriceBusy = false; }
}

/**
 * Onglet /pulls (créé s'il n'existe pas). show = true (ouverture à la main) : mis au premier plan, fenêtre comprise.
 * show = false (ouverture automatique, demande du 11/12) : l'onglet n'est PAS affiché, l'utilisateur reste où il est.
 */
async function livePullsTab(show) {
  const tabs = await chrome.tabs.query({ url: `${SITE}/*` });
  let tab = tabs.find((t) => /\/pulls(\?|#|$)/.test(t.url || ""));
  // Jamais un onglet utilisé par une autre opération (défausse, prix…) : il changerait de page en pleine requête.
  if (!tab) tab = tabs.find((t) => !busyTabs.has(t.id) && !/\/(messages|guilds?|settings|parametres)/.test(t.url || ""));
  if (tab) {
    if (!/\/pulls(\?|#|$)/.test(tab.url || "")) await chrome.tabs.update(tab.id, { url: `${SITE}/pulls` });
    if (show) await chrome.tabs.update(tab.id, { active: true });
  } else {
    tab = await chrome.tabs.create({ url: `${SITE}/pulls`, active: !!show });
  }
  if (show) { try { await chrome.windows.update(tab.windowId, { focused: true }); } catch (_e) { /* sans importance */ } }
  await chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});   // onglet caché : jamais mis en veille par Chrome
  await sleep(800);
  await waitComplete(tab.id);
  return tab;
}

/**
 * Garde-fou (04/12) : une ouverture marquée « en cours » mais abandonnée (service worker arrêté par Chrome pendant
 * l'ouverture, page bloquée) laissait la popup figée sur « Ouverture… » et plus aucune ouverture n'était programmée.
 * Libère l'état et reprogramme. Appelé au réveil du service worker, toutes les 30 min et avant chaque ouverture.
 */
let releasing = null;
function releaseStaleRun() { return (releasing ||= releaseStaleRunNow().finally(() => { releasing = null; })); }
async function releaseStaleRunNow() {
  const s = await state(), now = Date.now();
  // Tâche longue orpheline (05/12 : navigateur fermé pendant « Compléter les prix ») : boutons grisés et « Annuler » sans effet.
  // Sous le verrou de l'état, avec nouvelle vérification : une tâche lancée entre-temps n'est jamais écrasée.
  const freed = s.job && s.job.running && !jobActive && await withLock("state", async () => {
    const cur = await state();
    if (jobActive || !cur.job || !cur.job.running || cur.job.startedAt !== s.job.startedAt) return false;
    await set({ state: { ...cur, job: { ...cur.job, running: false, interrupted: true, finishedAt: now } } });
    return true;
  });
  if (freed) {
    await log("warn", `Tâche « ${s.job.kind} » interrompue (navigateur fermé ou extension rechargée) à ${s.job.done || 0}${s.job.total ? " / " + s.job.total : ""} : relancez-la${s.job.kind === "prices" ? " (les prix déjà chargés ne sont pas redemandés)" : ""}`);
  }
  if (s.claiming && !claimActive) await patchState({ claiming: null });
  if (s.discarding && !discardActive) {   // service worker redémarré pendant une défausse (revue du 16/12) : état libéré
    await patchState({ discarding: null });
    await log("warn", "Défausse interrompue (extension redémarrée) : le Journal des défausses contient ce qui a été fait ; rechargez la collection avant d'en relancer une");
  }
  if (runIsStale(s.running, liveRunActive, now, 60000, RUN_MAX_MS)) {   // service worker redémarré = ouverture perdue : 1 min suffit (04/12)
    liveRunActive = false;
    await patchState({ running: null, runningOpened: null, runningWait: null,
      lastRun: { ...(s.lastRun || {}), at: new Date(s.running).toISOString(), opened: s.runningOpened || 0, status: "error", message: "ouverture interrompue (bloquée), état libéré" } });
    await badge("!");
    await log("warn", `Ouverture commencée à ${new Date(s.running).toLocaleTimeString("fr-FR")} restée bloquée (${s.runningOpened || 0} paquet(s) comptés) : état libéré, prochaine ouverture reprogrammée`);
    await schedule();
    return true;
  }
  // Ouverture auto active mais aucune alarme (perdue avec le service worker) : on reprogramme.
  // 0.77.0 (revue 23/12) : ouverture déjà prévue gardée (alarme effacée par un rechargement de l'extension : avant, une nouvelle
  // attente de 15 à 40 min était tirée à chaque mise à jour, et l'ouverture prévue reculait).
  if (!s.running && !s.paused && (await settings()).autoOpen && !(await chrome.alarms.get(ALARM))) { await schedule({ keepPlanned: true }); return true; }
  return false;
}

/** Ouverture EN DIRECT : l'extension affiche /pulls et appuie sur Espace comme vous (voir content.js). */
const SITE_TAB_CMDS = new Set(["claimAchievements", "collectionLite", "openDashboard", "openNow", "priceLabels", "priceOf", "pricesFor", "refreshAuctions", "resume", "snipeAdd", "snipeBudget", "snipeCancel"]);
let openPacksBusy = false;     // garde synchrone (revue tierce du 13/12) : alarme et clic « Ouvrir » au même instant
async function openPacks(trigger) {
  if (openPacksBusy) return { status: "busy" };
  openPacksBusy = true;
  try { return await openPacksRun(trigger); } finally { openPacksBusy = false; }
}
async function openPacksRun(trigger) {
  await releaseStaleRun();
  const s0 = await state();
  if (s0.running) return { status: "busy" };
  if (trigger === "alarm" && s0.paused) return { status: "paused" };
  // Pause de nuit en cours : pas d'ouverture automatique (alarme d'avant la pause) ; on replanifie à la fin de la pause.
  const np = s0.nightPlan;
  if (trigger === "alarm" && (await settings()).nightPause !== false && np && Date.now() >= np.start && Date.now() < np.end) { await schedule(); return { status: "night" }; }
  // 0.77.0 (revue 23/12) : enchère auto qui mise dans les 3 min → ouverture AUTOMATIQUE reportée de 5 min. Les requêtes de
  // la page des paquets ne passent pas par le compteur du compte et chaque paquet réécrit la collection : rien ne doit
  // s'ajouter à la surveillance de l'enchère (même principe que la réserve de siteReserve).
  if (trigger === "alarm" && await snipeBidSoon()) {
    await chrome.alarms.create(ALARM, { delayInMinutes: 5 });
    await patchState({ nextOpenAt: Date.now() + 5 * 60000 });
    await log("info", "Ouverture automatique reportée de 5 min : une enchère auto va miser");
    return { status: "snipe" };
  }
  const startedAt = Date.now();
  await patchState({ running: startedAt, runningOpened: 0, runTagged: 0 });
  liveRunActive = true; runningOpenedNow = 0;
  await badge("…");
  const summary = { at: new Date(startedAt).toISOString(), trigger, opened: 0, cards: [], status: "ok", message: "", tagged: 0, mode: "direct" };
  try {
    // Ouverture à la main : la page des paquets s'affiche (demande du 01/12). Automatique : elle reste en arrière-plan,
    // sans changer d'onglet (demande du 11/12).
    let tab = await livePullsTab(trigger === "manual");
    // Garde-fou (ouverture AUTOMATIQUE seulement ; à la main, le site décide) : au plus 119 dans la fenêtre du site.
    const lim = await dailyLimitInfo(await settings(), await state());
    const maxPacks = trigger === "alarm" && lim.end ? Math.min(12, PACKS_DAILY_SAFE - lim.count) : 12;
    if (maxPacks <= 0) { summary.status = "limit"; summary.message = `${lim.count} paquets ouverts depuis la remise à zéro du site (limite : 120)`; return summary; }
    // Page chargée AVANT le dernier rechargement de l'extension : elle contient encore l'ancienne copie des scripts
    // (barre en double, écouteurs périmés). On la recharge : le manifeste y injecte alors hook.js et content.js à jour (0.8.5).
    try { await chrome.tabs.sendMessage(tab.id, { type: "wma-ping" }); }
    catch (_e) { await chrome.tabs.reload(tab.id); await sleep(800); await waitComplete(tab.id); await sleep(1500); }
    // Sécurité : hook.js ne s'installe qu'une fois par page.
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["hook.js"], world: "MAIN" });
    try { await chrome.tabs.sendMessage(tab.id, { type: "wma-ping" }); }
    catch (_e) { await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] }); }
    // Délai maximal (04/12) : une page ralentie (fenêtre cachée) ou bloquée ne doit jamais figer l'ouverture.
    const left = () => Math.max(1000, startedAt + RUN_MAX_MS - 60000 - Date.now());
    // Page rechargée, quittée ou fermée pendant l'ouverture (04/12 : actualisation à la main) : l'ouverture s'arrête
    // proprement (le script de la page a disparu), sans relancer une 2e copie dans la nouvelle page.
    let unwatch = () => {};
    const pageGone = new Promise((resolve) => {
      const done = (why) => { unwatch(); resolve({ opened: runningOpenedNow, stopped: "error", message: why }); };
      const onUpd = (id, info) => { if (id === tab.id && (info.status === "loading" || (info.url && !/\/pulls/.test(info.url)))) done("page des paquets rechargée ou quittée pendant l'ouverture : arrêt"); };
      const onRem = (id) => { if (id === tab.id) done("onglet des paquets fermé pendant l'ouverture : arrêt"); };
      chrome.tabs.onUpdated.addListener(onUpd); chrome.tabs.onRemoved.addListener(onRem);
      unwatch = () => { chrome.tabs.onUpdated.removeListener(onUpd); chrome.tabs.onRemoved.removeListener(onRem); };
    });
    const capped = (p) => Promise.race([p, pageGone, sleep(left()).then(() => {
      chrome.tabs.sendMessage(tab.id, { type: "wma-live-stop" }).catch(() => {});
      return { opened: runningOpenedNow, stopped: "error", message: "pas de fin d'ouverture après 14 min (page ralentie ou bloquée) : abandon" };
    })]);
    let res;
    try {
      try { res = await capped(chrome.tabs.sendMessage(tab.id, { type: "wma-live-open", max: maxPacks })); }
      catch (e) {
        // Nouvel essai seulement si le script n'était pas joignable ; une réponse perdue en cours de route = page rechargée.
        if (!/Receiving end does not exist|Could not establish connection/i.test(String(e && e.message || e))) throw e;
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
        res = await capped(chrome.tabs.sendMessage(tab.id, { type: "wma-live-open", max: maxPacks }));
      }
    } catch (e) {
      res = { opened: runningOpenedNow, stopped: "error", message: `ouverture interrompue (${String(e && e.message || e).slice(0, 120)})` };
    } finally { unwatch(); }
    res = res || { opened: 0, stopped: "error", message: "Pas de réponse de la page" };
    // Secours (11/12) : ouverture automatique en arrière-plan qui n'a rien pu faire (page jamais prête, sans fenêtre ni
    // vérification) → un seul nouvel essai avec l'onglet affiché, noté au Journal pour savoir si ça arrive.
    if (trigger !== "manual" && !res.opened && res.stopped === "notready") {
      await log("warn", `Ouverture automatique en arrière-plan : page des paquets pas prête (${res.message || "notready"}) → nouvel essai avec l'onglet affiché`);
      tab = await livePullsTab(true);
      try { res = await Promise.race([chrome.tabs.sendMessage(tab.id, { type: "wma-live-open", max: maxPacks }), sleep(left()).then(() => ({ opened: runningOpenedNow, stopped: "error", message: "pas de fin d'ouverture (2e essai)" }))]); }
      catch (e) { res = { opened: runningOpenedNow, stopped: "error", message: `2e essai interrompu (${String(e && e.message || e).slice(0, 120)})` }; }
      res = res || { opened: 0, stopped: "error", message: "Pas de réponse de la page (2e essai)" };
    }
    summary.opened = res.opened || 0;
    if (res.unrecorded) await log("warn", `${res.unrecorded} paquet(s) ouvert(s) dont la réponse n'a pas été captée : cartes absentes de l'historique (elles sont bien dans la collection)`);
    await recordChain;                              // attendre l'enregistrement des derniers paquets
    await flushCollection().catch(() => {});        // 0.77.0 : collection écrite une fois à la fin de l'ouverture
    if (res.stopped === "response") {
      const kind = classifyOpenResponse(res.status, res.json);
      summary.status = kind === "verification" ? "verification" : kind === "auth" ? "auth" : kind === "empty" ? "ok" : kind;
      if (kind === "auth") { await patchState({ paused: true, pauseReason: "Vous n'êtes pas connecté à WikiMasters." }); }
      // Vérification toujours là après 6 s : arrêt (pause silencieuse, motif visible dans la popup).
      if (kind === "verification") { await patchState({ paused: true, pauseReason: "Vérification du site toujours présente après 6 s : ouverture arrêtée. Faites-la si besoin, puis « Reprendre »." }); }
      const daily = kind === "rate_limited" && res.json && res.json.rate_limit_daily && Date.parse(res.json.retry_after || "") > Date.now();
      if (daily) { const t = Date.parse(res.json.retry_after); await patchState({ dailyRetryAt: t, dailyResetAt: t, failures: 0 }); summary.status = "limit"; }   // limite quotidienne : on attend l'heure du site
      else if (kind === "rate_limited" || kind === "server_error") { const s = await state(); await patchState({ failures: (s.failures || 0) + 1 }); }
      if (kind !== "verification" && kind !== "empty") summary.message = `Réponse du site ${res.status}`;
    } else if (res.stopped === "modal") {
      summary.status = "verification"; summary.message = res.message;
      await patchState({ paused: true, pauseReason: "Une fenêtre du site bloquait encore l'ouverture après 6 s : ouverture arrêtée. « Reprendre » pour relancer." });
    } else if (res.stopped === "notready" || res.stopped === "error") {
      summary.status = "error"; summary.message = res.message || res.stopped;
    }
  } catch (e) {
    summary.status = "error";
    summary.message = String(e && e.message || e);
  } finally {
    const mine = await db.pullsSince(new Date(startedAt - 1000).toISOString()).catch(() => []);
    summary.cards = mine.map((x) => `${x.title} [${x.rarity}]`);
    summary.rarities = mine.reduce((m, x) => ({ ...m, [x.rarity]: (m[x.rarity] || 0) + 1 }), {});
    summary.tagged = (await state()).runTagged || 0;
    clearInterval(waitBadgeTimer);
    liveRunActive = false;
    await patchState({ running: null, runningOpened: null, runningWait: null, lastRun: summary });
    // 0.61.0 : plus de rechargement des autres onglets après une ouverture (collection tenue à jour en local).
    if (summary.opened > 0) afterOpening().catch((e) => log("warn", `Après ouverture : ${e.message || e}`));
    if (summary.opened > 0) resumeLoopAfterOpening().catch(() => {});
    const fine = summary.status === "ok" || summary.status === "limit";   // limite quotidienne atteinte : normal, pas d'alerte
    await badge(fine ? "" : "!");
    await log(fine ? "info" : "warn",
      `Ouverture en direct (${trigger}) : ${summary.opened} paquet(s), statut ${summary.status === "limit" ? "limite quotidienne" : summary.status}${summary.message ? " — " + summary.message : ""}`);
    await schedule();
  }
  return summary;
}

// ----------------------------------------------------------------------------- après une ouverture
/** Succès à réclamer (si l'option est active), instantané de valeur, liste de souhaits en vente. */
async function afterOpening() {
  const st = await settings();
  if (st.autoClaim) {
    // 1. synchronisation des succès, comme la page Succès du site ; 2. lecture de SES succès non réclamés.
    const pending = await withSiteTab(async (tabId) => {
      await api(tabId, "POST", "/api/achievements/check", { event: "achievements_sync" });
      await sleep(PAGE_SPACING_MS);
      const rows = await supa(tabId, "pendingAchievements", {});
      return Array.isArray(rows) ? rows.length : 0;
    }, { needsApp: true });
    if (pending > 0) { await log("info", `${pending} succès à réclamer : réclamation automatique`); await claimAchievements(); }
  }
  await dailySnapshot().catch((e) => log("warn", `Instantané : ${e.message || e}`));
  await refreshWishSales().catch((e) => log("warn", `Souhaits en vente : ${e.message || e}`));
}

// ----------------------------------------------------------------------------- liste de souhaits en vente
/**
 * Cartes de la liste de souhaits mises en vente : 1 requête aux notifications du site (type
 * marketplace_wishlist_listed, créées par le site lui-même), puis 1 requête par enchère encore ouverte (25 au plus,
 * détails gardés 5 min, enchères terminées jamais relues). Indépendant de la taille de la liste de souhaits.
 */
function refreshWishSales(force = false) {
  // Un passage à la fois (alarme + après ouverture en même temps : enchères auto programmées deux fois, l'une « remplacée »).
  return withLock("wishSales", () => refreshWishSalesNow(force));
}
async function refreshWishSalesNow(force) {
  if (!(await settings()).wishWatch) return { disabled: true };   // option désactivée : aucune requête
  const cur = await get("wishSales", null);
  if (!force && cur && Date.now() - cur.at < WISH_TTL_MS) return cur;
  return withSiteTab(async (tabId) => {
    const r = await api(tabId, "GET", "/api/notifications");
    if (r.status !== 200 || !r.json) throw new Error(`notifications : HTTP ${r.status}`);
    const notifs = (r.json.notifications || []).filter((n) => n.type === "marketplace_wishlist_listed"
      && Date.now() - Date.parse(n.created_at || 0) < 7 * 86400000);
    const details = await get("wishDetails", {});
    const todo = notifs.map((n) => n.data && n.data.auction_id).filter((id) => id && (!details[id]
      || (details[id].status === "active" && Date.parse(details[id].endAt) > Date.now() && Date.now() - details[id].checkedAt > WISH_TTL_MS)));
    for (const id of [...new Set(todo)].slice(0, 25)) {
      const d = await api(tabId, "GET", `/api/marketplace/${id}`);
      const a = d.json && d.json.auction;
      if (d.status === 200 && a) {
        details[id] = { status: a.status, endAt: a.end_at, base: a.listing_base_amount ?? a.base_amount ?? null, currentBid: a.current_bid ?? null,
          rarity: a.snapshot_rarity || (a.card && a.card.rarity) || null, cardId: (a.card && a.card.id) || a.card_id || null,
          title: (a.card && a.card.wikipedia_title) || "", sellerId: a.seller_id || null, checkedAt: Date.now() };
      } else if (d.status === 404) details[id] = { status: "gone", endAt: null, checkedAt: Date.now() };
      await sleep(PRICE_SPACING_MS);
    }
    for (const [id, d] of Object.entries(details)) if (Date.now() - d.checkedAt > 8 * 86400000) delete details[id];
    const items = wishlistOnSale(notifs, details);
    const out = { at: Date.now(), count: items.length, items };
    await set({ wishDetails: details, wishSales: out });
    if ((await settings()).wishSnipe) await wishAutoSnipe(tabId, items, details).catch((e) => log("warn", `Liste de souhaits → enchère auto : ${e.message || e}`));
    return out;
  });
}

/**
 * Liste de souhaits en vente → enchère auto (option wishSnipe, idée 3 du 01/12) : une enchère auto « cette enchère »,
 * sans onglet, max = wishSnipePct % du prix moyen et/ou wishSnipeMaxW W (le plus bas ; wishSnipeLimits), pour chaque enchère encore jamais programmée (même annulée : on ne la
 * reprogramme pas). Écartées : mes ventes, fin dans moins de 2 min, mise minimale déjà au-dessus du max, prix inconnu.
 */
async function wishAutoSnipe(tabId, items, details) {
  const st = await settings();
  const lim = wishSnipeLimits(st);
  if (!lim) return;                                   // ni % ni max en W : aucune enchère sans limite
  const snipes = await get("snipes", []);
  const known = new Set(snipes.map((x) => x.auctionId).concat(await get("wishSnipeSeen", [])));
  // Cartes déjà possédées (collection locale) ou déjà gagnées par une enchère auto : jamais rachetées (relecture du 01/12).
  const col = await get("collection", null);
  const owned = new Set(((col && col.items) || []).map((c) => `${c.cardId}|${c.rarity}`));
  for (const x of snipes) if ((x.wins || 0) > 0) owned.add(`${x.cardId}|${x.rarity}`);
  // Exceptions choisies par l'utilisateur (panneau 🎯) : cartes à racheter même si possédées.
  for (const w of await get("wishBuyAlways", [])) owned.delete(w && w.k);
  // Une seule enchère auto active à la fois par carte et rareté (revue tierce du 13/12 : deux ventes simultanées de la même
  // carte étaient toutes deux programmées). L'autre vente n'est pas marquée vue : elle pourra l'être si la 1re est perdue.
  const pending = new Set(snipes.filter((x) => x.status === "active" && x.source === "wish").map((x) => `${x.cardId}|${x.rarity}`));
  const seen = [];
  for (const it of items) {
    const d = details[it.auctionId];
    if (!d || !it.cardId || !d.rarity || known.has(it.auctionId) || Date.parse(d.endAt) < Date.now() + 120000) continue;
    if (owned.has(`${it.cardId}|${d.rarity}`)) { seen.push(it.auctionId); continue; }
    if (pending.has(`${it.cardId}|${d.rarity}`)) continue;
    seen.push(it.auctionId);
    const res = await createSnipe(tabId, { id: it.auctionId, cardId: it.cardId, title: it.title, rarity: d.rarity, endAt: d.endAt, sellerId: d.sellerId },
      { ...lim, leadMs: Math.max(5, Number(st.wishSnipeLeadSec) || 11) * 1000, mode: "single", direct: true, source: "wish" });
    if (!res.error) pending.add(`${it.cardId}|${d.rarity}`);
    if (res.error) await log("info", `Liste de souhaits → enchère auto « ${it.title} » non programmée : ${res.error}`);
    else if (minNextBid({ current_bid: d.currentBid, base_amount: d.base }) > res.max) await log("info", `Liste de souhaits : « ${it.title} » déjà au-dessus du max (${res.max} W), l'enchère auto abandonnera`);
    await sleep(PRICE_SPACING_MS);
  }
  if (seen.length) await mutate("wishSnipeSeen", [], (l) => [...l, ...seen].slice(-1000));
}

/** Ma liste de souhaits (progression) : /api/cards?wishlist=1 page par page (50 par page), sans jeton. */
async function readWishlist() {
  return withSiteTab(async (tabId) => {
    const items = [];
    for (let page = 0; page < 200; page++) {
      const r = await api(tabId, "GET", `/api/cards?page=${page}&sort=rarity&wishlist=1`);
      if (r.status !== 200 || !r.json) throw new Error(`Liste de souhaits : HTTP ${r.status}`);
      const list = r.json.cards || [];
      for (const c of list) if (c && c.id) items.push({ cardId: c.id, title: c.wikipedia_title || "", rarity: c.rarity || "?" });
      if (list.length < 50) break;
      await sleep(PAGE_SPACING_MS);
    }
    const out = { at: Date.now(), items };
    await set({ wishlistCards: out });
    return { ok: true, count: items.length };
  });
}

// ----------------------------------------------------------------------------- courbe de valeur (instantané quotidien)
/** Au plus toutes les 3 h : valeur estimée de la collection, solde de wikibidous (1 requête), tirages, ventes, succès. */
async function dailySnapshot(force = false) {
  const hist = await get("dailyStats", {});
  const day = localDay(new Date().toISOString());
  if (!force && hist[day] && Date.now() - hist[day].at < SNAPSHOT_TTL_MS) return hist[day];
  const col = (await get("collection", { items: [] })).items || [];
  const prices = await db.getMany("prices", [...new Set(col.map((c) => priceKey(c.cardId, c.rarity)))]);
  let value = 0, cards = 0;
  for (const c of col) { cards += c.count || 1; const p = prices[priceKey(c.cardId, c.rarity)]; if (p && p.avg != null) value += p.avg * (c.count || 1); }
  let balance = null;
  try {
    balance = await withSiteTab(async (tabId) => { const r = await api(tabId, "GET", "/api/wikibidous"); return r.status === 200 && r.json ? r.json.balance ?? null : null; });
  } catch (_e) { /* solde indisponible */ }
  const agg = await get("pullAgg", null);
  const sold = await soldTotalNow();   // 0.62.0 : total cumulé (soldLog n'est plus gardé que 30 jours)
  const ach = (await get("achievementsLog", [])).reduce((t, x) => t + (Number(x.amount) || 0), 0);
  const snap = { at: Date.now(), value: Math.round(value), cards, balance, pulls: (agg && agg.count) || 0, sold, achievements: ach };
  await mutate("dailyStats", {}, (h) => addDailySnapshot(h, day, snap));
  return snap;
}

/**
 * W encaissés par les ventes depuis le début (0.62.0, relecture neuve I3) : compteur cumulé, car soldLog est raccourci
 * à 30 jours par l'allègement. Au premier appel : le plus grand du total de soldLog et des instantanés quotidiens.
 */
async function soldTotalNow() {
  return withLock("soldTotal", async () => {
    const t = await get("soldTotal", null);
    if (typeof t === "number") return t;
    const fromLog = (await get("soldLog", [])).reduce((a, x) => a + (Number(x.price) || 0), 0);
    const fromDaily = Math.max(0, ...Object.values(await get("dailyStats", {})).map((d) => Number(d && d.sold) || 0));
    const v = Math.max(fromLog, fromDaily);
    await set({ soldTotal: v });
    return v;
  });
}
async function soldTotalAdd(amount) {
  await soldTotalNow();
  if (amount > 0) await withLock("soldTotal", async () => set({ soldTotal: (Number(await get("soldTotal", 0)) || 0) + amount }));
}

// ----------------------------------------------------------------------------- succès
/**
 * « Récupérer tous les succès » EN DIRECT : ouvre la page Succès du site dans un onglet visible, clique chaque bouton
 * « Réclamer » à un rythme humain (content.js), note les wikibidous reçus, puis referme l'onglet.
 */
async function claimAchievements() {
  if (claimActive) return { status: "busy" };
  claimActive = true;
  await patchState({ claiming: { claimed: 0, at: Date.now() } });
  let tab = null;
  let res = { claimed: [], stopped: "error", message: "" };
  try {
    tab = await chrome.tabs.create({ url: `${SITE}/achievements`, active: true });
    await sleep(800);
    await waitComplete(tab.id);
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["hook.js"], world: "MAIN" });
    try { await chrome.tabs.sendMessage(tab.id, { type: "wma-ping" }); }
    catch (_e) { await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] }); }
    res = (await chrome.tabs.sendMessage(tab.id, { type: "wma-claim-all", max: 80 })) || res;
  } catch (e) {
    res = { claimed: res.claimed || [], stopped: "error", message: String(e && e.message || e) };
  } finally {
    const total = (res.claimed || []).reduce((s, x) => s + x.amount, 0);
    if ((res.claimed || []).length) {
      await mutate("achievementsLog", [], (l) => [...l, ...res.claimed.map((x) => ({ at: nowIso(), title: x.title, amount: x.amount }))].slice(-2000));
    }
    const summary = { at: nowIso(), count: (res.claimed || []).length, total, titles: (res.claimed || []).map((x) => x.title), stopped: res.stopped, message: res.message || "" };
    claimActive = false;
    await patchState({ claiming: null, lastClaim: summary });
    await log(res.stopped === "done" ? "info" : "warn", `Succès : ${summary.count} réclamé(s), +${total} W${summary.count ? ` (${summary.titles.join(", ")})` : ""}${res.stopped !== "done" ? ` — arrêt : ${res.message || res.stopped}` : ""}`);
    if (tab) { await sleep(1500); chrome.tabs.remove(tab.id).catch(() => {}); }
  }
  return (await state()).lastClaim;
}

// ----------------------------------------------------------------------------- tâches longues
async function runJob(kind, opts = {}) {
  if (jobActive) return { status: "busy" };
  jobActive = true;
  let failure = null;
  await patchState({ job: { kind, running: true, done: 0, total: null, cancel: false, startedAt: Date.now(), updatedAt: Date.now() } });
  const cancelled = async () => (await state()).job?.cancel;
  const progress = async (done, total) => {
    const j = (await state()).job || {};
    await patchState({ job: { ...j, done, total, updatedAt: Date.now() } });
  };
  try {
    if (kind === "discard") {
      // Défausse demandée par le récap (0.30.0) : lignes revérifiées sur la collection LOCALE (R2) avant tout envoi.
      const { items, rejected } = await recapDiscardItems(opts.items);
      if (rejected) await log("info", `Récap du PC : défausse — ${rejected} carte(s) écartée(s) à la vérification (Légendaire L / L+, favori, étiquette exclue, en vente, identifiant périmé…)`);
      const r = items.length ? await discardConfirm(items, { cancelled, onProgress: progress, verifyFirst: true }) : { done: 0, total: 0, failed: [], stopped: null };
      if (r.stopped && r.stopped !== "arrêtée à la demande") failure = `Défausse arrêtée : ${r.stopped}`;
      opts.result = `${r.done}/${r.total} exemplaire(s) défaussé(s)${r.failed.length ? `, ${r.failed.length} refusé(s)` : ""}${rejected ? `, ${rejected} carte(s) écartée(s) à la vérification` : ""}${r.balance != null ? `, solde ${r.balance} W` : ""}`;
      if (failure) throw new Error(`${failure} (${opts.result})`);
    } else if (kind === "tags") {
      opts.result = await withSiteTab((tabId) => recapTags(tabId, opts, { cancelled, onProgress: progress }), { needsApp: true });
    } else await withSiteTab(async (tabId) => {
      if (kind === "collection" && opts.incremental && await collectionNews(tabId, opts, cancelled)) {
        // 0.73.0 : nouveautés seulement (fait par collectionNews)
      } else if (kind === "collection") {
        const items = [];
        const prev = await get("collection", null);
        const prevById = prev && prev.items ? new Map(prev.items.map((c) => [c.id, c])) : null;
        let retried = 0;
        const stats = await api(tabId, "GET", "/api/my-collection/stats?sort=rarity");
        const total = stats.json && stats.json.total ? Math.ceil(stats.json.total / 50) : null;
        for (let page = 0; page < 2000; page++) {
          if (await cancelled()) break;
          let r = await api(tabId, "GET", `/api/my-collection?sort=rarity&page=${page}&stats=0`);
          if (r.status !== 200) throw new Error(`Collection : erreur ${r.status} page ${page}`);
          // Page périmée (étiquettes disparues) : on la redemande jusqu'à 2 fois.
          for (let k = 0; k < 2 && r.status === 200 && pageLostTags(((r.json && r.json.collection) || []).map(collectionRecord), prevById); k++) {
            retried += 1;
            await sleep(2500);
            r = await api(tabId, "GET", `/api/my-collection?sort=rarity&page=${page}&stats=0`);
          }
          if (r.status !== 200) throw new Error(`Collection : erreur ${r.status} page ${page}`);
          const list = (r.json && r.json.collection) || [];
          if (!list.length) break;
          items.push(...list.map(collectionRecord));
          await progress(page + 1, total);
          await sleep(PAGE_SPACING_MS);
        }
        if (retried) await log("warn", `Collection : ${retried} page(s) redemandée(s) (étiquettes absentes, réponse du site périmée)`);
        const tags = new Set(items.flatMap((c) => c.tags));
        const complete = !(await cancelled());
        // Chargement annulé : une collection complète déjà connue est gardée (revue tierce du 13/12 : vente en boucle,
        // défausse et liste de souhaits travaillaient sinon sur une partie seulement).
        const prevCol = await get("collection", null);
        if (!complete && prevCol && prevCol.complete && (prevCol.items || []).length > items.length) await log("info", `Collection : chargement interrompu (${items.length} carte(s) lues), la collection complète précédente est gardée`);
        else {
          await withLock("collection", () => set({ collection: { items, loadedAt: Date.now(), complete }, tagOptions: [...tags].sort(), soldApplied: [] }));
          if (complete) await patchState({ fullCollectionAt: Date.now() });   // 0.73.0 : dernière lecture complète
        }
      } else if (kind === "summaries") {
        // Descriptions longues des cartes de la collection (pour l'étiquetage rétroactif), 100 par requête.
        const col = (await get("collection", { items: [] })).items;
        const ids = [...new Set(col.map((c) => c.cardId))].filter(Boolean);
        const have = await db.getMany("summaries", ids);
        const todo = ids.filter((id) => have[id] === undefined);
        const lots = chunks(todo, 100);
        for (let i = 0; i < lots.length; i++) {
          if (await cancelled()) break;
          const rows = await supa(tabId, "cardSummaries", { ids: lots[i] });
          const got = new Map((rows || []).map((r) => [r.id, String(r.summary || "").slice(0, 400)]));
          await db.putMany("summaries", lots[i].map((id) => [id, got.get(id) || ""]));
          await bump("summaries");
          await progress(i + 1, lots.length);
          await sleep(PAGE_SPACING_MS);
        }
      } else if (kind === "tradeSend") {
        // 0.65.0 (demande du 21/12) : échange automatique, côté DONNEUR. Cartes revérifiées sur la collection locale,
        // W tirés selon le solde du moment, puis création de l'échange (format relevé sur un échange fait à la main).
        const col = (await get("collection", { items: [] })).items || [];
        const mine = new Map(col.map((c) => [c.id, c]));
        const onSale = new Set((((await get("auctions", null)) || {}).items || []).map((a) => a.userCardId));
        const give = (opts.give || []).filter((g) => { const c = mine.get(g.userCardId); return c && c.cardId === g.cardId && !c.starred && !onSale.has(g.userCardId); });
        if ((opts.give || []).length && !give.length) throw new Error("Échange : aucune des cartes prévues n'est encore disponible (vendue, en vente, favorite ?)");
        const br = await api(tabId, "GET", "/api/wikibidous");   // 0.77.0 : créneau pris dans api() (avant : compté deux fois)
        const bal = br.status === 200 && br.json && typeof br.json.balance === "number" ? br.json.balance : null;
        if (bal == null) throw new Error(`Échange : solde illisible (${br.status})`);
        const w = tradeAmount(bal);
        if (!give.length && !w) { opts.result = "rien à envoyer (aucune carte, solde trop bas)"; }
        else {
          // 0.69.4 : limites du site (précisées le 22/12) — 100 cartes au total par échange, 10 000 W de chaque côté
          if (give.length + (opts.take || []).length > 100) throw new Error(`Échange : ${give.length + (opts.take || []).length} cartes, plus que la limite du site (100 au total)`);
          if (w > 10000) throw new Error(`Échange : ${w} W, plus que la limite du site (10 000 W)`);
          const body = { recipient_id: opts.recipientId, items: [...give.map((g) => ({ user_card_id: g.userCardId, card_id: g.cardId, offered_by: opts.myId })),
            ...(opts.take || []).map((t) => ({ user_card_id: t.userCardId, card_id: t.cardId, offered_by: opts.recipientId }))], initiator_wikibidous: w, recipient_wikibidous: 0 };
          const r = await api(tabId, "POST", "/api/trades", body, "high");
          const err = r.json && (r.json.error || r.json.code || r.json.message);
          if (r.status === 429 || r.status === 403 || /human_verification|automation|limit/i.test(String(err || ""))) throw new Error(`Échange : blocage du site (${r.status} ${String(err || "").slice(0, 80)})`);
          if (!(r.status === 200 || r.status === 201) || !r.json || !r.json.trade || !r.json.trade.id) throw new Error(`Échange refusé par le site (${r.status} ${String(err || "").slice(0, 120)})`);
          opts.result = `trade:${r.json.trade.id};w:${w};give:${give.length};take:${(opts.take || []).length};bal:${bal}`;   // 0.73.1 : solde lu avant l'envoi
          await set({ balanceNow: { w: Math.max(0, bal - w), at: Date.now() } });   // 0.74.0 : solde connu après l'envoi (jamais l'ancien renvoyé au hub)
          await log("info", `Échange automatique envoyé : ${give.length} carte(s) + ${w} W contre ${(opts.take || []).length} carte(s)`);
        }
      } else if (kind === "tradeAccept") {
        // 0.65.0 : côté RECEVEUR — n'accepte QUE l'échange annoncé par le hub, venant du donneur prévu, sans W demandés.
        const tr = await api(tabId, "GET", "/api/trades?active=1");
        const t = ((tr.json && tr.json.trades) || []).find((x) => x && x.id === opts.tradeId);
        if (!t) throw new Error("Échange introuvable parmi les échanges en attente");
        if (t.initiator_id !== opts.initiatorId || Number(t.recipient_wikibidous || 0) !== 0 || t.status !== "pending")
          throw new Error(`Échange non conforme (expéditeur, W demandés ou statut ${t.status}) : non accepté`);
        const r = await api(tabId, "PATCH", `/api/trades/${opts.tradeId}`, { action: "accept" }, "high");
        const err = r.json && (r.json.error || r.json.code || r.json.message);
        if (r.status === 429 || r.status === 403 || /human_verification|automation|limit/i.test(String(err || ""))) throw new Error(`Échange : blocage du site (${r.status} ${String(err || "").slice(0, 80)})`);
        if (r.status !== 200 || !r.json || r.json.status !== "accepted") throw new Error(`Acceptation refusée par le site (${r.status} ${String(err || "").slice(0, 120)})`);
        opts.result = `accepted:${opts.tradeId}`;
        await log("info", `Échange automatique accepté (${opts.tradeId.slice(0, 8)}…)`);
        // 0.69.2 : les cartes données par le receveur quittent sa collection locale (sinon reproposées en contrepartie)
        await removeFromCollection((t.items || []).filter((i) => i && i.offered_by && i.offered_by !== t.initiator_id).map((i) => i.user_card_id));
        // 0.68.0 (22/12) : une carte échangée change d'identifiant. Au lieu de relire TOUTE la collection du receveur (P garde
        // tout : des milliers de cartes à terme), chaque carte reçue est cherchée par son titre (1 requête par carte
        // différente) : exemplaires inconnus de la collection locale, les plus récents d'abord. Ajoutés à la collection
        // locale, puis étiquetés (règle du receveur) juste après, dans un onglet de l'application.
        const rec = Array.isArray(opts.receive) ? opts.receive : [];
        if (rec.length) {
          const fresh = await readReceivedCards(tabId, rec);
          opts.tradeFresh = fresh;
          opts.result += `;found:${fresh.length}/${rec.length}`;
        }
      } else if (kind === "tradeReceive") {
        // 0.69.0 (demande du 22/12) : côté DONNEUR, après l'acceptation — cartes reçues relues une par une et ajoutées à la
        // collection locale (vendables par la vente en boucle sans attendre le rechargement quotidien). Jamais étiquetées.
        await removeFromCollection(opts.gave || []);   // 0.69.2 : cartes données au receveur, retirées de la collection locale
        const rec = Array.isArray(opts.receive) ? opts.receive : [];
        const fresh = rec.length ? await readReceivedCards(tabId, rec) : [];
        opts.result = `received:${fresh.length}/${rec.length}`;
        await log("info", `Échange automatique : ${fresh.length}/${rec.length} carte(s) reçue(s) ajoutée(s) à la collection`);
      } else if (kind === "help") {
        // 0.56.0 : lot du pool partagé — prix de cartes souvent d'un AUTRE compte (lecture publique,
        // une requête par carte). Tout est envoyé au hub ; seuls les prix de nos cartes et souhaits sont gardés ici.
        const mine = new Set(((await get("collection", { items: [] })).items || []).filter((c) => c.cardId).map((c) => priceKey(c.cardId, c.rarity)));
        for (const k of ((await get("wishRef", null)) || {}).keys || []) mine.add(k);
        let fails = 0, done = 0;
        for (let i = 0; i < opts.items.length; i++) {
          if (await cancelled()) break;
          const [cardId, rarity] = opts.items[i];
          const r = await api(tabId, "GET", `/api/marketplace/cards/${cardId}/price-history`);
          if (r.status === 403 && r.json && r.json.code === "automation_limit") {
            await chrome.storage.session.set({ priceBlockedUntil: Date.now() + 65000 });
            throw new Error(`Pool de prix : limite de requêtes du site atteinte (${done} carte(s) relevée(s))`);
          }
          // 0.62.0 (relecture neuve I6) : une carte en erreur est sautée ; le lot n'échoue qu'après 10 erreurs (site en panne).
          if (r.status !== 200) { if (++fails >= 10) throw new Error(`Pool de prix : 10 échecs dans ce lot (${r.status})`); continue; }
          const entries = priceEntriesFromHistory(r.json, cardId, rarity || null);
          const own = entries.filter(([k]) => mine.has(k));
          if (own.length) { await db.putMany("prices", own); schedulePriceBump(); }
          await queuePricePush(entries);
          done += 1;
          await progress(i + 1, opts.items.length);
        }
        opts.result = `${done} carte(s) relevée(s) pour le pool partagé`;
      } else if (kind === "prices") {
        // Raretés choisies dans le tableau de bord (L, UR, SR par défaut) ; une requête par carte au plus.
        const rar = new Set(Array.isArray(opts.rarities) && opts.rarities.length ? opts.rarities : ["L", "UR", "SR"]);
        // Demande du récap (0.29.0) : seulement les cartes attribuées à CE compte (les autres comptes demandent les leurs).
        const only = Array.isArray(opts.cardIds) ? new Set(opts.cardIds) : null;
        const col = (await get("collection", { items: [] })).items.filter((c) => rar.has(c.rarity) && (!only || only.has(c.cardId)));
        await fetchPrices(tabId, col, { onProgress: progress, cancelled });
      }
    }, { needsApp: kind === "summaries" });
    if (kind === "tradeAccept" && opts.tag && opts.tradeFresh && opts.tradeFresh.length) {   // 0.68.0 : étiquette du receveur
      const kwOf = new Map((opts.receive || []).filter((g) => g.keyword).map((g) => [`${g.cardId}|${g.rarity}`, g.keyword]));   // 0.68.1 : mot-clé d'origine
      // 0.74.0 : cartes ajoutées au hasard (échange lancé par le solde de W) → jamais étiquetées chez le receveur
      const toTag = new Map();
      for (const g of opts.receive || []) if (!g.filler) toTag.set(`${g.cardId}|${g.rarity}`, (toTag.get(`${g.cardId}|${g.rarity}`) || 0) + 1);
      const tagged = opts.tradeFresh.filter((c) => { const k = `${c.cardId}|${c.rarity}`, n = toTag.get(k) || 0; if (n > 0) { toTag.set(k, n - 1); return true; } return false; });
      const m = !tagged.length ? "0/0 carte" : await withSiteTab((tabId) => recapTags(tabId, { items: tagged.map((c) => ({ id: c.id, title: c.title, cardId: c.cardId, rarity: c.rarity, keyword: kwOf.get(`${c.cardId}|${c.rarity}`) || null })),
        action: "add", tag: opts.tag, keyword: "échange auto" }, {}), { needsApp: true }).catch((e) => `échec : ${(e && e.message) || e}`);
      const n = /(\d+)\/\d+ carte/.exec(String(m));
      opts.result += `;tagged:${n ? n[1] : 0};tag:${opts.tag}`;
    }
    await log("info", `Tâche « ${kind} » terminée${opts.result ? ` : ${opts.result}` : ""}`);
  } catch (e) {
    await log("error", `Tâche « ${kind} » : ${e.message || e}`);
    failure = String(e.message || e);
  } finally {
    await flushCollection().catch(() => {});   // 0.77.0 : collection chargée / modifiée écrite avant d'annoncer la fin
    const j = (await state()).job || {};
    jobActive = false;
    await patchState({ job: { ...j, running: false, finishedAt: Date.now(), ...(failure ? { error: failure.slice(0, 200) } : {}) } });
  }
  // Statut réel (0.29.0) : le récap ne doit pas afficher « terminée » après un échec.
  return failure ? { status: "error", message: failure } : { status: "done", cancelled: !!((await state()).job || {}).cancel, result: opts.result || "" };
}

// ----------------------------------------------------------------------------- règles d'étiquetage depuis HubMasters (0.34.0)
/**
 * items = [{i, expectTag, expectKeywords, keywords, where, enabled}] : la règle n° i reçoit les nouveaux mots-clés,
 * « où chercher » et « active », SEULEMENT si elle a toujours l'étiquette et les mots-clés attendus (sinon modifiée
 * entre-temps : ignorée). Le nom de l'étiquette n'est jamais modifié. Rien n'est demandé au site.
 */
async function recapRules(items) {
  const list = Array.isArray(items) ? items.slice(0, 50) : [];
  let applied = 0, skipped = 0, same = 0;
  const changes = [];
  await mutate("settings", {}, (st) => {
    const rules = Array.isArray(st.tagRules) ? st.tagRules.map((r) => ({ ...r })) : [];
    for (const x of list) {
      const r = x && Number.isInteger(x.i) ? rules[x.i] : null;
      const kw = typeof x.keywords === "string" ? x.keywords.trim() : "";
      if (!r || r.tag !== x.expectTag || String(r.keywords || "") !== x.expectKeywords || !kw || kw.length > 2000
        || !["both", "title", "desc"].includes(x.where) || typeof x.enabled !== "boolean") { skipped += 1; continue; }
      if (r.keywords === kw && (r.where || "both") === x.where && (r.enabled !== false) === x.enabled) { same += 1; continue; }
      changes.push(`« ${r.tag} » : ${kw.slice(0, 80)}${kw.length > 80 ? "…" : ""} (${x.where}${x.enabled ? "" : ", désactivée"})`);
      rules[x.i] = { ...r, keywords: kw, where: x.where, enabled: x.enabled };
      applied += 1;
    }
    return { ...st, tagRules: rules };
  });
  const message = `${applied} règle(s) modifiée(s)${same ? `, ${same} déjà identique(s)` : ""}${skipped ? `, ${skipped} ignorée(s) (modifiée(s) entre-temps dans ce Chrome)` : ""}`;
  await log(skipped ? "warn" : "info", `HubMasters : règles d'étiquetage — ${message}${changes.length ? ` : ${changes.join(" ; ")}` : ""}`);
  return { applied: applied + same, message };
}

// ----------------------------------------------------------------------------- défausse et étiquettes du récap (0.30.0)
const UUID_RE = /^[0-9a-f-]{36}$/;
/**
 * Défausse du récap : chaque ligne {id, wanted, keep} est revérifiée sur la collection LOCALE (la plus récente) avec les
 * garde-fous de planDiscard : présente, pas favorite, sans étiquette exclue, identifiant non périmé, pas en vente ;
 * nombre ramené à (exemplaires − à garder). Renvoie { items, rejected }.
 */
async function recapDiscardItems(list) {
  const st = await settings();
  const col = (await get("collection", { items: [] })).items || [];
  const byId = new Map(col.map((c) => [c.id, c]));
  const excluded = new Set((st.excludedTags || []).map((t) => t.toLowerCase()));
  const onSale = new Set((((await get("auctions", null)) || {}).items || []).map((a) => a.userCardId).filter(Boolean));
  const items = [];
  let rejected = 0;
  const seen = new Set();
  for (const w of Array.isArray(list) ? list.slice(0, 3000) : []) {
    const c = w && typeof w.id === "string" && UUID_RE.test(w.id) ? byId.get(w.id) : null;
    const keep = Number.isInteger(w && w.keep) && w.keep >= 0 ? w.keep : null;
    const wanted = Number.isInteger(w && w.wanted) && w.wanted > 0 ? w.wanted : null;
    if (!c || keep == null || wanted == null || seen.has(c.id) || c.starred || c.stale || onSale.has(c.id) || neverDiscard(c)   // 0.75.0 : L / L+ jamais
      || (c.tags || []).some((t) => excluded.has(String(t).toLowerCase()))) { rejected += 1; continue; }
    seen.add(c.id);
    const n = Math.min(wanted, (c.count || 1) - keep);
    if (n < 1) { rejected += 1; continue; }
    items.push({ id: c.id, cardId: c.cardId, title: c.title, rarity: c.rarity, wanted: n, keep, count: c.count || 1 });
  }
  return { items, rejected };
}

/**
 * Étiquettes du récap : ajout (création de l'étiquette si besoin) ou retrait, par lots de 100, 0,8 s entre deux
 * requêtes. Une carte dont l'identifiant a changé (revenue d'enchère, défausse partielle…) est relue (1 requête) puis
 * réessayée une fois (50 relectures au plus). Collection locale et journal des étiquettes mis à jour.
 */
/**
 * 0.68.0 / 0.69.0 : cartes reçues par échange (elles changent d'identifiant) — chacune cherchée par son titre (1 requête par
 * carte différente) : exemplaires inconnus de la collection locale, les plus récents d'abord, autant que de cartes reçues.
 * Ajoutées à la collection locale. Renvoie les entrées trouvées.
 */
/** 0.69.2 : exemplaires partis par échange retirés de la collection locale (sans la recharger). */
async function removeFromCollection(ids) {
  const gone = new Set((ids || []).filter((x) => UUID_RE.test(String(x))));
  if (!gone.size) return 0;
  let n = 0;
  await mutate("collection", null, (cl) => { if (!cl || !cl.items) return cl; const items = cl.items.filter((c) => !gone.has(c.id)); n = cl.items.length - items.length; return n ? { ...cl, items } : cl; });
  if (n) await log("info", `Échange automatique : ${n} carte(s) donnée(s) retirée(s) de la collection`);
  return n;
}
async function readReceivedCards(tabId, rec) {
  await sleep(2000);
  const known = new Set(((await get("collection", { items: [] })).items || []).map((c) => c.id));
  const want = new Map();
  for (const g of rec) want.set(`${g.cardId}|${g.rarity}`, (want.get(`${g.cardId}|${g.rarity}`) || 0) + 1);
  const fresh = [], seenK = new Set();
  for (const g of rec) {
    const k = `${g.cardId}|${g.rarity}`;
    if (seenK.has(k)) continue;
    seenK.add(k);
    const q = encodeURIComponent(String(g.title || "").slice(0, 80));
    const rr = await api(tabId, "GET", `/api/my-collection?sort=rarity&page=0&stats=0&q=${q}`);
    if (rr.status === 200 && rr.json) {
      fresh.push(...(rr.json.collection || []).map(collectionRecord).filter((c) => c.cardId === g.cardId && c.rarity === g.rarity && !known.has(c.id))
        .sort((a, b) => (Date.parse(b.obtainedAt || "") || 0) - (Date.parse(a.obtainedAt || "") || 0)).slice(0, want.get(k)));
    }
    await sleep(PAGE_SPACING_MS);
  }
  if (fresh.length) await mutate("collection", null, (cl) => {   // mutate prend déjà le verrou « collection »
    if (!cl || !cl.items) return cl;
    const have = new Set(cl.items.map((x) => x.id));   // 0.77.0 : avant, un parcours de la collection par carte reçue
    const add = fresh.filter((c) => !have.has(c.id));
    return add.length ? { ...cl, items: [...cl.items, ...add] } : cl;
  });
  return fresh;
}

async function recapTags(tabId, opts, hooks = {}) {
  const action = opts.action === "remove" ? "remove" : "add";
  const tag = String(opts.tag || "").trim().slice(0, 40);
  if (!tag) throw new Error("Étiquette vide");
  const low = tag.toLowerCase();
  const col = (await get("collection", { items: [] })).items || [];
  const byId = new Map(col.map((c) => [c.id, c]));
  // Ligne inconnue localement : gardée avec les infos du récap (titre, carte, rareté) pour pouvoir la relire.
  const work = (Array.isArray(opts.items) ? opts.items.slice(0, 3000) : []).filter((x) => x && UUID_RE.test(String(x.id)))
    .map((x) => ({ ...(byId.get(x.id) || { tags: [] }), id: x.id, title: (byId.get(x.id) || x).title, cardId: (byId.get(x.id) || x).cardId, rarity: (byId.get(x.id) || x).rarity,
      kw: typeof x.keyword === "string" && x.keyword.trim() ? x.keyword.trim().slice(0, 80) : null }));   // 0.68.1 : mot-clé d'origine par carte (échange)
  const tags = await supa(tabId, "listTags", {});
  let t = (tags || []).find((x) => String(x.name).toLowerCase() === low);
  if (!t && action === "remove") return `étiquette « ${tag} » inexistante sur ce compte : rien à retirer`;
  let created = false;
  if (!t) {
    const r = await supa(tabId, "createTag", { name: tag });
    t = Array.isArray(r) ? r[0] : r;
    if (!t || !t.id) throw new Error(`Création de l'étiquette « ${tag} » impossible`);
    created = true;
    await sleep(800);
  }
  const ok = [];
  const missed = [];
  const lots = chunks(work, 100);
  for (let i = 0; i < lots.length; i++) {
    if (hooks.cancelled && await hooks.cancelled()) break;
    const lot = lots[i];
    if (action === "add") {
      try { await supa(tabId, "addTags", { rows: lot.map((c) => ({ user_card_id: c.id, tag_id: t.id })) }); ok.push(...lot); }
      catch (_e) {   // un identifiant périmé fait échouer tout le lot : on reprend carte par carte
        for (const c of lot) {
          try { await supa(tabId, "addTags", { rows: [{ user_card_id: c.id, tag_id: t.id }] }); ok.push(c); } catch (_e2) { missed.push(c); }
          await sleep(300);
        }
      }
    } else {
      let del = [];
      try { del = await supa(tabId, "removeTags", { tagId: t.id, ids: lot.map((c) => c.id) }); } catch (_e) { /* lot compté manqué, rattrapé plus bas */ }
      const gone = new Set((Array.isArray(del) ? del : []).map((r) => r.user_card_id));
      for (const c of lot) (gone.has(c.id) ? ok : missed).push(c);
    }
    if (hooks.onProgress) await hooks.onProgress(i + 1, lots.length);
    await sleep(800);
  }
  // Rattrapage : identifiant changé → relecture de la carte, puis un seul nouvel essai.
  let refreshed = 0;
  const still = [];
  for (const c of missed) {
    if (refreshed >= 50 || (hooks.cancelled && await hooks.cancelled()) || !c.cardId) { still.push(c); continue; }
    refreshed += 1;
    let hit = null;
    try { hit = await refreshCard(tabId, c); } catch (_e) { /* compté comme manquée */ }
    await sleep(PAGE_SPACING_MS);
    const has = hit && (hit.tags || []).some((x) => String(x).toLowerCase() === low);
    if (!hit) { still.push(c); continue; }
    if (action === "add" ? has : !has) { ok.push({ ...c, id: hit.id }); continue; }   // déjà dans l'état voulu
    try {
      if (action === "add") { await supa(tabId, "addTags", { rows: [{ user_card_id: hit.id, tag_id: t.id }] }); ok.push({ ...c, id: hit.id }); }
      else {
        const del = await supa(tabId, "removeTags", { tagId: t.id, ids: [hit.id] });
        (Array.isArray(del) && del.length ? ok : still).push({ ...c, id: hit.id });
      }
    } catch (_e) { still.push(c); }
    await sleep(800);
  }
  // Collection locale à jour (sans la recharger).
  const okIds = new Set(ok.map((c) => c.id));
  const name = String(t.name || tag);   // nom exact du site (majuscules), comme les autres étiquettes de la collection
  if (okIds.size) await mutate("collection", null, (cl) => (cl && cl.items ? { ...cl, items: cl.items.map((c) => (okIds.has(c.id)
    ? { ...c, tags: action === "add" ? [...new Set([...(c.tags || []), name])] : (c.tags || []).filter((x) => String(x).toLowerCase() !== low) } : c)) } : cl));
  if (action === "add") await mutate("tagOptions", [], (o) => [...new Set([...o, name])].sort());
  await mutate("tagLog", [], (tl) => [...tl, ...ok.map((c) => ({ at: nowIso(), title: c.title, tag: action === "add" ? tag : `− ${tag}`, keyword: (action === "add" && (c.kw || opts.keyword)) || "récap du PC" }))].slice(-3000));
  const msg = `${action === "add" ? "ajoutée à" : "retirée de"} ${ok.length}/${work.length} carte(s)${still.length ? `, ${still.length} manquée(s)` : ""}${created ? ` (étiquette « ${tag} » créée)` : ""}${refreshed ? `, ${refreshed} relecture(s)` : ""}`;
  await log(still.length ? "warn" : "info", `Récap du PC : étiquette « ${tag} » ${msg}`);
  if (!ok.length && work.length) throw new Error(`Étiquette « ${tag} » : aucune carte modifiée (${still.length} manquée(s))`);
  return `étiquette « ${tag} » ${msg}`;
}

async function priceForRows(rows) {
  // Lignes affichées : on ne redemande que les prix périmés (cache respecté), une requête par carte.
  return withSiteTab(async (tabId) => ({ status: "done", fetched: await fetchPrices(tabId, rows.slice(0, 25)) }));   // 25 = une minute de requêtes au plus
}

// ----------------------------------------------------------------------------- relecture ciblée de cartes
/**
 * Relit sur le site UNE carte (même carte générique, même rareté) par sa recherche « q=titre » : 1 requête au lieu de
 * recharger toute la collection. Sert quand l'identifiant d'exemplaire a changé (enchère invendue ou annulée : le site
 * rend la carte sous un NOUVEL identifiant ; défausse ; vente). Met à jour la collection locale.
 * @returns l'entrée à jour (collectionRecord) ou null si la carte n'est plus possédée
 */
async function refreshCard(tabId, card) {
  const q = encodeURIComponent(String(card.title || "").slice(0, 80));
  const r = await api(tabId, "GET", `/api/my-collection?sort=rarity&page=0&stats=0&q=${q}`);
  if (r.status !== 200 || !r.json) throw new Error(`Relecture de « ${card.title} » : erreur ${r.status}`);
  // 0.75.0 : version connue (L / L+ : shiny) → seulement les exemplaires de cette version (une L+ n'est jamais prise pour une L).
  const sh = typeof card.shiny === "boolean" ? card.shiny : null;
  const same = (c) => c.cardId === card.cardId && c.rarity === card.rarity && (sh == null || !!c.shiny === sh);
  const hits = (r.json.collection || []).map(collectionRecord).filter(same);
  // Plusieurs entrées pour la même carte et rareté (constaté : jusqu'à 115 sur un compte) : la même d'abord.
  const hit = hits.find((c) => c.id === card.id) || hits[0] || null;
  await mutate("collection", null, (col) => {
    if (!col || !col.items) return col;
    let i = col.items.findIndex((c) => c.id === card.id);
    if (i < 0) i = col.items.findIndex(same);
    // 0.77.0 (revue 23/12) : carte relue identique (cas courant de la 1re mise en vente) → collection non réécrite
    if (i >= 0 && hit && JSON.stringify(col.items[i]) === JSON.stringify(hit)) return col;
    if (i < 0 && !hit) return col;
    const items = col.items.slice();
    if (i >= 0 && hit) items[i] = hit;
    else if (i >= 0) items.splice(i, 1);
    else if (hit) items.push(hit);
    return { ...col, items };
  });
  return hit;
}

// 0.71.0 : remise en vente séparée des invendus « à la main » (réglage « remettre en vente », −10 %/tour, plancher)
// retirée. Une carte vendue à la main et revenue invendue retourne dans la collection (relue sous son nouvel identifiant)
// et la vente en boucle la reprend avec ses propres règles (tours par rareté) : une seule logique, 3 réglages en moins.

// ----------------------------------------------------------------------------- vente auto en boucle (demande du 01/12)
/**
 * « sellLoop » = { active, startedAt, until, startPct, stepPct, floorPct, duration, listed, chain:{carte|R: {last, n, sold}} }.
 * À chaque relecture des enchères (fin d'enchère, action…) : places libres remplies par les cartes SANS étiquette les plus
 * chères (sellLoopPlan) ; une carte revenue invendue repart moins cher (palier mini) ; arrêt à « until ».
 * @returns nombre d'enchères créées
 */
function sellLoopTick(tabId, a) {
  // Un seul passage à la fois (deux relectures simultanées mettaient deux fois la même carte en vente — constaté le 01/12).
  // Verrou propre au passage ; l'état « sellLoop » est, lui, modifié par petites écritures sous le verrou « sellLoop »
  // (mutate), si bien qu'Arrêter / Démarrer / changer un réglage pendant un passage n'est jamais écrasé (revue du 02/12).
  return withLock("sellLoopTick", () => sellLoopTickNow(tabId, a));
}
async function sellLoopTickNow(tabId, a) {
  const loop = await get("sellLoop", null);
  if (!loop || !loop.active) return 0;
  if (discardActive) return 0;   // pas de mise en vente pendant une défausse (même carte relue / vendue en parallèle)
  // 0.77.0 (validation 23/12) : jamais de mise en vente pendant la pause de nuit, même quand une enchère auto gagnée la nuit
  // fait relire les enchères (seules les alertes et les achats sont permis la nuit) ; reprise au 1er passage après la pause.
  if (await nightPauseNow()) return 0;
  const camp = loop.startedAt;
  // Enregistre les champs tenus par le passage, sur la campagne EN COURS seulement (actif, réglages : ceux du stockage).
  // « verify » n'est réécrit que si CE passage l'a changé (sinon une reprise faite entre-temps serait effacée).
  let verifyDirty = false;
  const setVerify = (v) => { loop.verify = v; verifyDirty = true; };
  const save = (extra = {}) => mutate("sellLoop", null, (l) => (l && l.startedAt === camp
    ? { ...l, chain: loop.chain, excluded: loop.excluded, skip: loop.skip, verify: verifyDirty ? loop.verify : l.verify, listed: loop.listed, soldN: loop.soldN, soldW: loop.soldW, ...extra } : l));
  const stillOn = async () => { const l = await get("sellLoop", null); return !!(l && l.active && l.startedAt === camp); };
  // Ventes ANNULÉES (par vous) : carte écartée de la campagne jusqu'à son prochain démarrage (accord du 01/12).
  for (const f of a.finished || []) {
    const k = `${f.cardId}|${f.rarity}`, ch = loop.chain && loop.chain[k];
    if (f.status === "cancelled" && Date.parse(f.endedAt || 0) >= (loop.startedAt || 0) && !(loop.excluded || {})[k]) {
      loop.excluded = { ...(loop.excluded || {}), [k]: f.title || true };
      await log("info", `Vente auto en boucle : « ${f.title} » annulée — écartée de la vente en boucle jusqu'au prochain démarrage`);
      if (ch) ch.sold = false;
    }
  }
  // Ventes conclues : la même mise resservira pour un autre exemplaire (pas de baisse) ; compteurs de tours remis à zéro
  // (« N tours sans acheteur » ne compte que les tours sans vente — revue du 02/12).
  for (const f of a.finished || []) {
    const ch = loop.chain && loop.chain[`${f.cardId}|${f.rarity}`];
    if (ch && f.status === "settled_sold" && Date.parse(f.endedAt || 0) > (ch.at || 0) && !ch.sold) {
      ch.sold = true; ch.n = 0; ch.floorN = 0;
      loop.soldW = (loop.soldW || 0) + (f.finalPrice || 0); loop.soldN = (loop.soldN || 0) + 1;
    }
  }
  // Invendues : « Non vendu » après N tours sans acheteur ou N tours au palier mini (réglables). L'étiquette la sort de
  // la boucle (une carte étiquetée n'est jamais vendue) ; la retirer sur le site la remet en jeu, à zéro.
  const toTag = [];
  for (const f of a.finished || []) {
    const k = `${f.cardId}|${f.rarity}`, ch = loop.chain && loop.chain[k];
    if (!ch || f.status !== "settled_unsold" || Date.parse(f.endedAt || 0) <= (ch.at || 0) || ch.unsoldAt) continue;
    ch.unsoldAt = Date.parse(f.endedAt || 0) || Date.now();
    if (ch.atFloor) ch.floorN = (ch.floorN || 0) + 1;
    const why = sellLoopUnsold(ch, loop, f.rarity);   // 0.44.0 : nombre de tours selon la rareté
    if (why) toTag.push({ k, f, why });
  }
  if (toTag.length) {
    const col0 = await get("collection", null);
    for (const t of toTag) {
      const c = ((col0 && col0.items) || []).find((x) => `${x.cardId}|${x.rarity}` === t.k);
      let tagged = false;
      if (c) {
        try { await applyTagPlan(tabId, [{ userCardId: c.id, title: c.title, tag: SELL_LOOP_UNSOLD_TAG, keyword: t.why }]); tagged = true; }
        catch (e) { await log("warn", `Vente auto en boucle : étiquette « ${SELL_LOOP_UNSOLD_TAG} » impossible sur « ${t.f.title} » (${e.message || e}) — carte écartée de la campagne`); }
      }
      if (!tagged) loop.excluded = { ...(loop.excluded || {}), [t.k]: t.f.title || true };
      delete loop.chain[t.k];   // si vous retirez l'étiquette, elle repart à zéro
      await log("info", `Vente auto en boucle : « ${t.f.title} » ${t.why} → étiquette « ${SELL_LOOP_UNSOLD_TAG} », sortie de la boucle`);
    }
  }
  if (loop.until && Date.now() >= loop.until) {   // until null = sans fin
    await save({ active: false });
    await chrome.alarms.clear(SELL_LOOP_ALARM);
    await log("info", `Vente auto en boucle : terminée (${loop.listed || 0} mise(s) en vente, ${loop.soldN || 0} vendue(s) pour ${loop.soldW || 0} W)`);
    return 0;
  }
  // Vérification anti-robot (aucune action sur la vérification) : attente de 6 s et un essai (plus bas), puis
  // pause de 10 min (verify.next), puis attente de la prochaine ouverture de paquets (verify.afterOpen) — au plus 2 h,
  // après quoi un essai est refait quand même (sinon la pause pourrait durer indéfiniment, ex. ouverture auto coupée).
  if (loop.verify && (loop.verify.afterOpen ? Date.now() < (loop.verify.at || 0) + 2 * 3600000 : Date.now() < loop.verify.next)) { await save(); return 0; }
  // Pause de nuit : dernières ventes AVANT la pause = enchères de 6 h ; rien pendant ; ensuite la durée choisie (≥ 1 h).
  const stx = await settings();
  const night = stx.autoOpen && stx.nightPause !== false ? (await state()).nightPlan : null;
  const duration = sellLoopDuration(Math.max(60, loop.duration || 60), night);
  if (duration == null) { await save(); return 0; }
  const col = await get("collection", null);
  if (!col || !col.items || !col.items.length) { await save(); return 0; }
  // Places libres = maximum du site − enchères relues − mises en vente de la campagne faites APRÈS cette relecture
  // (comptées par enchère, pas par carte — revue du 02/12).
  const onSale = new Set((a.items || []).map((x) => `${x.cardId}|${x.rarity}`));
  let after = 0;
  for (const [k, ch] of Object.entries(loop.chain || {})) if (ch.at && ch.at >= (a.at || 0)) { if (!onSale.has(k)) after += 1; onSale.add(k); }
  const slots = Math.max(0, (a.max || 5) - (a.count || 0) - after);
  if (!slots) { await save(); return 0; }   // aucune place : pas de requête en plus (R5)
  // Cartes engagées dans un échange en attente (409 du site), refusées récemment (30 min), ou écartées (annulées).
  let engaged = new Set();
  try { const t = await api(tabId, "GET", "/api/trades"); engaged = new Set(((t.json && t.json.trades) || []).filter((x) => x.status === "pending").flatMap((x) => (x.items || []).map((i) => i.user_card_id))); }
  catch (_e) { /* sans la liste : le refus du site (409) fera écarter la carte */ }
  loop.skip = Object.fromEntries(Object.entries(loop.skip || {}).filter(([, until]) => until > Date.now()));
  const items = col.items.filter((c) => !engaged.has(c.id) && !loop.skip[`${c.cardId}|${c.rarity}`] && !(loop.excluded || {})[`${c.cardId}|${c.rarity}`]);
  const prices = await db.getMany("prices", items.map((c) => priceKey(c.cardId, c.rarity)));
  const plan = sellLoopPlan(items, prices, onSale, { ...loop, suspect: await suspectRuleNow(), unsellable: ((await get("unsellable", null)) || {}).keys || [] }, slots + 5, loop.chain || {});   // quelques cartes de réserve si une est refusée
  let made = 0, tries = 0, waited = false;
  const maxTries = loop.verify ? 1 : slots;   // après une pause pour vérification : un seul essai
  const isVerif = (e) => /anti-?bot|vérification|humain|captcha/i.test(e || "");
  try {
    for (const p of plan) {
      if (made >= slots || tries >= maxTries + 5) break;
      if (!(await stillOn())) break;   // Arrêter pendant le passage : plus aucune mise en vente (R1)
      const key = `${p.row.cardId}|${p.row.rarity}`;
      // 1re mise en vente d'une carte : relue sur le site (1 requête) — un favori ou une étiquette posés depuis le
      // chargement de la collection la protègent (R2, « l'étiquette fait foi » — revue du 02/12).
      let row = p.row;
      if (!(loop.chain || {})[key]) {
        let fresh = null;
        try { fresh = await refreshCard(tabId, p.row); } catch (_e) { /* relecture impossible : carte laissée pour cette fois */ }
        await sleep(PAGE_SPACING_MS);   // relectures espacées (R5)
        if (!fresh || fresh.starred || (fresh.tags && fresh.tags.length) || isLPlus(fresh)) { loop.skip[key] = Date.now() + 30 * 60000; continue; }
        row = fresh;
      }
      if (isLPlus(row)) { loop.skip[key] = Date.now() + 30 * 60000; continue; }   // 0.75.0 : jamais une L+ (vente à prix fixe seulement)
      tries += 1;
      const body = { card_id: row.id, base_amount: p.base, duration_minutes: duration };
      let r, ok = false, err = null;
      try { r = await api(tabId, "POST", "/api/marketplace", body); ok = r.status === 200 || r.status === 201; err = ok ? null : String((r.json && (r.json.error || r.json.message)) || `HTTP ${r.status}`); }
      catch (e) { await log("warn", `Vente auto en boucle : envoi impossible (${e.message || e}), nouvel essai au prochain passage`); break; }
      if (!ok && isVerif(err) && !waited) {
        waited = true;
        await log("info", "Vente auto en boucle : vérification demandée par le site, attente de 6 s puis reprise");
        await wakeSleep(6000);
        if (!(await stillOn())) break;
        try { r = await api(tabId, "POST", "/api/marketplace", body); ok = r.status === 200 || r.status === 201; err = ok ? null : String((r.json && (r.json.error || r.json.message)) || `HTTP ${r.status}`); }
        catch (e) { await log("warn", `Vente auto en boucle : envoi impossible (${e.message || e})`); break; }
      }
      const { score, mkt } = await listingSnap(row.cardId, row.rarity, p.base, prices[priceKey(row.cardId, row.rarity)] || null);
      await mutate("salesLog", [], (l) => [...l, { at: nowIso(), title: row.title, rarity: row.rarity, ...body, ok, status: r.status, auctionId: r.json && r.json.auction_id, error: err, loop: true, score, mkt, round: p.round }].slice(-2000));
      if (ok) {
        made += 1;
        if (loop.verify) { await log("info", "Vente auto en boucle : la vérification du site est levée, reprise normale"); setVerify(null); }
        loop.listed = (loop.listed || 0) + 1;
        const prev = (loop.chain || {})[key];
        loop.chain = { ...(loop.chain || {}), [key]: { last: p.base, n: p.round, at: Date.now(), sold: false, floor: p.floor, atFloor: p.atFloor, floorN: (prev && prev.floorN) || 0 } };
        await save();   // enregistré aussitôt : une erreur plus loin ne fait pas perdre cette mise en vente
        await log("info", `Vente auto en boucle : « ${row.title} » [${row.rarity}] mise en vente ${p.base} W (${p.prudent ? `prix prudent ${p.avg} W : seulement ${p.sales} vente(s), moyenne ${p.realAvg} W` : `prix moyen ${p.avg} W`}, tour ${p.round}), ${duration === 360 && loop.duration !== 360 ? "6 h (avant la pause de nuit)" : duration >= 60 ? `${duration / 60} h` : `${duration} min`}`);
      } else {
        if (isVerif(err)) {
          setVerify(loop.verify ? { at: Date.now(), afterOpen: true } : { at: Date.now(), next: Date.now() + 10 * 60000 });
          await log("info", loop.verify.afterOpen ? "Vente auto en boucle : vérification toujours demandée — reprise après la prochaine ouverture de paquets (2 h au plus)"
            : "Vente auto en boucle : vérification toujours demandée après 6 s — pause de 10 min");
          break;
        }
        await log("warn", `Vente auto en boucle : « ${row.title} » refusée par le site (${err})${/échange/i.test(err) ? " — écartée 30 min" : ""}`);
        if (/limite|maximum|enchères actives/i.test(err)) break;
        if (!/possédez/i.test(err)) loop.skip[key] = Date.now() + 30 * 60000;   // la carte suivante prend la place
        try { await refreshCard(tabId, row); } catch (_e) { /* exemplaire périmé : relu, repris au prochain passage */ }
      }
      if (made < slots) await wakeSleep(25000 + Math.random() * 10000);   // ~30 s (25 à 35 s) entre deux mises en vente
    }
  } finally {
    await save();
  }
  return made;
}
/** Paramètres validés de la vente en boucle (dashboard). */
/** Tours avant « Non vendu » par rareté (0.44.0) : C/PC, R/SR, UR/L (0 = jamais). */
function toursByRarityOf(m) {
  const t = (v, d) => Math.max(0, Math.min(100, Math.round(Number(v ?? d))));
  const lo = t(m.toursLow, SELL_LOOP_TOURS_BY_RARITY.C), mid = t(m.toursMid, SELL_LOOP_TOURS_BY_RARITY.R), hi = t(m.toursHigh, SELL_LOOP_TOURS_BY_RARITY.UR);
  return { C: lo, PC: lo, R: mid, SR: mid, UR: hi, L: hi };
}
function sellLoopParams(m) {
  const h = Number(m.hours);
  return { hours: h > 0 ? Math.max(0.5, Math.min(8760, h)) : 0, startPct: Math.max(1, Math.min(1000, Math.round(Number(m.startPct) || 100))),
    stepPct: Math.max(0, Math.min(90, Math.round(Number(m.stepPct) || 0))), floorPct: Math.max(1, Math.min(1000, Math.round(Number(m.floorPct) || 50))),
    duration: DURATIONS.includes(Number(m.duration)) && Number(m.duration) >= 60 ? Number(m.duration) : 60,   // 1 h minimum
    unsoldTours: Math.max(0, Math.min(100, Math.round(Number(m.unsoldTours ?? 5)))), floorTours: Math.max(0, Math.min(100, Math.round(Number(m.floorTours ?? 1)))),
    toursByRarity: toursByRarityOf(m),
    minSales: Math.max(0, Math.min(100, Math.round(Number(m.minSales ?? 3)))), prudentMult: Math.max(1, Math.min(20, Number(m.prudentMult) || 2)) };
}
async function sellLoopPreview(m) {
  const p = sellLoopParams(m);
  const a = await refreshAuctions(true);
  const col = await get("collection", null);
  if (!col || !col.items || !col.items.length) return { error: "Chargez d'abord la collection (onglet Plus chères)." };
  const items = col.items;
  const prices = await db.getMany("prices", items.map((c) => priceKey(c.cardId, c.rarity)));
  const onSale = new Set((a.items || []).map((x) => `${x.cardId}|${x.rarity}`));
  const plan = sellLoopPlan(items, prices, onSale, { ...p, suspect: await suspectRuleNow(), unsellable: ((await get("unsellable", null)) || {}).keys || [] }, 5, {});
  return { params: p, free: Math.max(0, a.max - a.count), max: a.max, plan: plan.map((x) => ({ title: x.row.title, rarity: x.row.rarity, base: x.base, avg: x.avg, score: x.score, expected: x.expected })) };
}
async function sellLoopStart(m) {
  const p = sellLoopParams(m);
  const loop = { active: true, startedAt: Date.now(), until: p.hours ? Date.now() + p.hours * 3600000 : null, ...p, listed: 0, soldN: 0, soldW: 0, chain: {} };
  await mutate("sellLoop", null, () => loop);
  await chrome.alarms.create(SELL_LOOP_ALARM, { periodInMinutes: 15 });   // secours : relance même sans enchère en cours
  await log("info", `Vente auto en boucle démarrée : ${p.hours ? `${p.hours} h` : "sans fin"}, mise ${p.startPct} % du prix moyen, ${p.stepPct ? `−${p.stepPct} % par tour` : "mise fixe"}, palier ${p.floorPct} %, enchères de ${p.duration} min`);
  await refreshAuctions(true);
  return { ok: true };
}
/** 0.64.0 : politique de vente décidée dans le hub — vente en boucle en cours mise à jour (chaîne et compteurs gardés),
 * ou démarrée si le hub le demande. Appliquée une fois par révision. */
async function applySellPolicy(pol) {
  const p = sellLoopParams(pol.params);
  const cur = await get("sellLoop", null);
  if (cur && cur.active) {
    await mutate("sellLoop", null, (l) => ({ ...l, ...p, until: p.hours ? (l.startedAt || Date.now()) + p.hours * 3600000 : null }));
    await log("info", `Politique de vente du hub appliquée à la vente en boucle en cours : mise ${p.startPct} %, palier ${p.floorPct} %, durée ${p.duration} min, « Non vendu » après ${JSON.stringify(p.toursByRarity)} tours`);
  } else if (pol.start === true) {
    await sellLoopStart(pol.params);
  } else {
    await log("info", "Politique de vente du hub reçue : vente en boucle arrêtée sur ce compte, rien n'est démarré");
  }
  await set({ sellPolicyRev: String(pol.rev).slice(0, 40) });
}
async function sellLoopStop() {
  let loop = null;
  await mutate("sellLoop", null, (l) => { loop = l; return l && l.active ? { ...l, active: false } : l; });
  if (loop && loop.active) {
    await chrome.alarms.clear(SELL_LOOP_ALARM);
    await log("info", `Vente auto en boucle arrêtée (${loop.listed || 0} mise(s) en vente, ${loop.soldN || 0} vendue(s) pour ${loop.soldW || 0} W) ; les enchères en cours continuent`);
  }
  return { ok: true };
}

// ----------------------------------------------------------------------------- vente à prix fixe des L+ (0.75.0)
/**
 * Demande du 22/12 : une L+ n'est jamais vendue par la vente en boucle ; on la met en vente À LA MAIN (tableau de bord ou
 * HubMasters) à un prix fixe, remise en vente au même prix et pour la même durée à chaque retour invendu : N fois au plus
 * (0 = jamais) ou en boucle. Arrêt : vendue, bouton Arrêter (la vente en cours continue), vente annulée sur le site, carte
 * devenue favorite / avec une étiquette exclue / plus possédée, 3 refus du site. Rien pendant la pause de nuit.
 * Clé « fixedSales » : [{ key, cardId, rarity, shiny, title, price, duration, tours (null = en boucle), round (mises en
 * vente faites), userCardId, auctionId, endAt, state: waiting|on|sold|ended|stopped, why, startedAt, at, tries, retryAt,
 * source, soldPrice }] ; entrées terminées gardées 7 jours (affichage).
 */
const FIXED_SALE_ALARM = "wma-fixed-sale";   // nouvel essai (place libre, carte pas encore revenue, vérification du site)
const FIXED_KEEP_MS = 7 * 86400000;
let fixedSaleId = null;   // exemplaire en cours de mise en vente à prix fixe : seul cas où api() laisse vendre une L+
const durLabel = (m) => (m >= 60 ? `${m / 60} h` : `${m} min`);
const fixedLive = (e) => e.state === "on" || e.state === "waiting";
async function fixedSaleStart(m, source = "tableau de bord") {
  const p = fixedSaleParams(m || {});
  if (p.error) return { ok: false, error: p.error };
  const c = ((((await get("collection", null)) || {}).items) || []).find((x) => x.id === m.id);
  if (!c) return { ok: false, error: "carte absente de la collection (rechargez-la)" };
  if (!isLPlus(c)) return { ok: false, error: "prix fixe réservé aux L+ (Légendaires brillantes)" };
  if (c.starred) return { ok: false, error: "favori : jamais mis en vente" };
  if (c.stale) return { ok: false, error: "exemplaire à relire d'abord (« à recharger »)" };
  const excluded = new Set(((await settings()).excludedTags || []).map((t) => t.toLowerCase()));
  const bad = (c.tags || []).find((t) => excluded.has(String(t).toLowerCase()));
  if (bad) return { ok: false, error: `étiquette exclue « ${bad} »` };
  if ((((await get("auctions", null)) || {}).items || []).some((a) => a.userCardId === c.id)) return { ok: false, error: "déjà en vente" };
  let dup = null, entry = null;
  await mutate("fixedSales", [], (l) => {
    dup = l.find((e) => e.cardId === c.cardId && fixedLive(e)) || null;
    if (dup) return l;
    const now = Date.now();
    entry = { key: crypto.randomUUID(), cardId: c.cardId, rarity: c.rarity, shiny: true, title: c.title, price: p.price, duration: p.duration, tours: p.tours,
      round: 0, userCardId: c.id, auctionId: null, endAt: null, state: "waiting", why: "1re mise en vente", startedAt: now, at: now, tries: 0, retryAt: null, source };
    return [...l.filter((e) => fixedLive(e) || now - (e.at || 0) < FIXED_KEEP_MS), entry];
  });
  if (dup) return { ok: false, error: `déjà en vente à prix fixe (${dup.price} W)` };
  const how = p.tours == null ? "remise en vente en boucle" : p.tours ? `${p.tours} remise(s) en vente au plus` : "sans remise en vente";
  await log("info", `Prix fixe L+ : « ${c.title} » ${p.price} W, ${durLabel(p.duration)}, ${how} (${source})`);
  try { await refreshAuctions(true); } catch (e) { await log("warn", `Prix fixe L+ : ${e.message || e}`); }
  const now = (await get("fixedSales", [])).find((e) => e.key === entry.key) || entry;
  return { ok: true, entry: now, message: now.state === "on" ? `« ${c.title} » en vente à ${p.price} W (${durLabel(p.duration)}, ${how})`
    : `« ${c.title} » : prix fixe ${p.price} W enregistré (${how}) — ${now.state === "waiting" ? now.why : now.why || now.state}` };
}
async function fixedSaleStop(key, source = "tableau de bord") {
  let hit = null;
  await mutate("fixedSales", [], (l) => l.map((e) => {
    if (e.key !== key || !fixedLive(e)) return e;
    hit = e;
    return { ...e, state: "stopped", why: `arrêtée à la main (${source})${e.state === "on" ? " : la vente en cours continue, sans remise en vente" : ""}`, at: Date.now() };
  }));
  if (!hit) return { ok: false, error: "vente à prix fixe introuvable ou déjà terminée" };
  await log("info", `Prix fixe L+ : « ${hit.title} » arrêtée (${source})${hit.state === "on" ? " — la vente en cours continue" : ""}`);
  await fixedSaleSchedule();
  return { ok: true, message: `« ${hit.title} » : plus de remise en vente${hit.state === "on" ? " (la vente en cours continue)" : ""}` };
}
async function fixedSaleSchedule() {
  const w = (await get("fixedSales", [])).filter((e) => e.state === "waiting");
  if (!w.length) { await chrome.alarms.clear(FIXED_SALE_ALARM); return; }
  const when = Math.max(Date.now() + 60000, Math.min(...w.map((e) => e.retryAt || Date.now() + 10 * 60000)));
  await chrome.alarms.create(FIXED_SALE_ALARM, { when });
}
async function fixedSaleAlarm() {
  if (!(await get("fixedSales", [])).some((e) => e.state === "waiting")) return;
  if (await nightPauseNow()) { await chrome.alarms.create(FIXED_SALE_ALARM, { when: Date.now() + 10 * 60000 }); return; }   // nuit : aucune requête
  await refreshAuctions(true);   // fetchAuctions → fixedSaleTick
}
/** À chaque relecture des enchères (avant la vente en boucle : priorité sur les places libres). @returns enchères créées */
function fixedSaleTick(tabId, a) { return withLock("fixedSaleTick", () => fixedSaleTickNow(tabId, a)); }
async function fixedSaleTickNow(tabId, a) {
  const list = (await get("fixedSales", [])).map((e) => ({ ...e }));
  if (!list.some(fixedLive)) return 0;
  const t0 = Date.now();
  const upd = {};
  const patch = (e, p) => { upd[e.key] = { ...(upd[e.key] || {}), ...p }; Object.assign(e, p); };
  // Enregistrement : jamais par-dessus un « Arrêter » cliqué pendant ce passage.
  const save = () => mutate("fixedSales", [], (l) => l.map((x) => (upd[x.key] && !(x.state === "stopped" && (x.at || 0) >= t0) ? { ...x, ...upd[x.key] } : x)));
  const active = new Set((a.items || []).map((x) => x.auctionId).filter(Boolean));
  const fin = new Map((a.finished || []).map((f) => [f.auctionId, f]));
  let made = 0;
  try {
    // 1. Fins d'enchères : vendue, annulée, invendue (remise en vente ou fin selon le nombre de tours).
    for (const e of list.filter((x) => x.state === "on")) {
      if (e.auctionId && active.has(e.auctionId)) continue;
      const f = e.auctionId ? fin.get(e.auctionId) : null;
      if (f && f.status && f.status !== "active") {
        const n = fixedSaleAfter(e, f);
        patch(e, { ...n, at: Date.now(), ...(f.status === "settled_sold" ? { soldPrice: f.finalPrice ?? null } : {}) });
        await log("info", `Prix fixe L+ : « ${e.title} » ${n.why}${n.state === "waiting" ? ` (${fixedSaleRound({ ...e, round: e.round + 1 })} à venir)` : " — fin de la vente à prix fixe"}`);
      } else if (Date.now() - (e.endAt || e.at || 0) > 15 * 60000) {   // absente de l'historique : traitée comme invendue, carte relue
        const n = fixedSaleAfter(e, { status: "settled_unsold" });
        patch(e, n.state === "ended" ? { state: "ended", why: "terminée (résultat absent de l'historique du site)", at: Date.now() }
          : { state: "waiting", why: "enchère terminée (absente de l'historique) : carte relue avant remise en vente", at: Date.now() });
      }
    }
    // 2. Remises en vente (et 1res mises en vente) : place libre, hors pause de nuit, carte relue sur le site juste avant.
    const waiting = list.filter((x) => x.state === "waiting" && !(x.retryAt > Date.now()));
    if (!waiting.length || discardActive || await nightPauseNow()) return 0;
    let free = Math.max(0, (a.max || 5) - (a.count || 0));
    const excluded = new Set(((await settings()).excludedTags || []).map((t) => t.toLowerCase()));
    const onSaleIds = new Set((a.items || []).map((x) => x.userCardId).filter(Boolean));
    const isVerif = (err) => /anti-?bot|vérification|humain|captcha/i.test(err || "");
    for (const e of waiting) {
      if (free <= 0) { patch(e, { why: "limite d'enchères en cours atteinte : remise en vente dès qu'une place se libère" }); continue; }
      if (!(await get("fixedSales", [])).some((x) => x.key === e.key && fixedLive(x))) continue;   // arrêtée entre-temps
      const q = encodeURIComponent(String(e.title || "").slice(0, 80));
      const r = await api(tabId, "GET", `/api/my-collection?sort=rarity&page=0&stats=0&q=${q}`);
      await sleep(PAGE_SPACING_MS);
      if (r.status !== 200 || !r.json) { patch(e, { retryAt: Date.now() + 10 * 60000, why: `relecture impossible (HTTP ${r.status}) : nouvel essai dans 10 min` }); continue; }
      const hits = (r.json.collection || []).map(collectionRecord).filter((c) => c.cardId === e.cardId && isLPlus(c) && !onSaleIds.has(c.id));
      const hit = hits.find((c) => c.id === e.userCardId) || hits[0] || null;
      if (!hit) {
        const tries = (e.tries || 0) + 1;
        patch(e, tries >= 3 ? { state: "ended", why: "carte plus possédée (relue 3 fois sur le site)", at: Date.now(), tries }
          : { tries, retryAt: Date.now() + 10 * 60000, why: "carte pas encore revenue dans la collection : nouvel essai dans 10 min" });
        if (tries >= 3) await log("info", `Prix fixe L+ : « ${e.title} » plus possédée — fin de la vente à prix fixe`);
        continue;
      }
      // Collection locale : exemplaire relu (nouvel identifiant après une enchère invendue).
      await mutate("collection", null, (col) => {
        if (!col || !col.items) return col;
        const k = col.items.findIndex((x) => x.id === hit.id);   // 0.77.0 : déjà à jour → collection non réécrite
        if (k >= 0 && hit.id === e.userCardId && JSON.stringify(col.items[k]) === JSON.stringify(hit)) return col;
        const items = [];
        let put = false;
        for (const x of col.items) { if (x.id === hit.id || x.id === e.userCardId) { if (!put) { items.push(hit); put = true; } } else items.push(x); }
        if (!put) items.push(hit);
        return { ...col, items };
      });
      if (hit.starred) { patch(e, { state: "stopped", why: "devenue favorite : plus mise en vente", at: Date.now(), userCardId: hit.id }); await log("info", `Prix fixe L+ : « ${e.title} » devenue favorite — arrêt`); continue; }
      const bad = (hit.tags || []).find((t) => excluded.has(String(t).toLowerCase()));
      if (bad) { patch(e, { state: "stopped", why: `étiquette exclue « ${bad} » : plus mise en vente`, at: Date.now(), userCardId: hit.id }); await log("info", `Prix fixe L+ : « ${e.title} » porte l'étiquette exclue « ${bad} » — arrêt`); continue; }
      const body = { card_id: hit.id, base_amount: e.price, duration_minutes: e.duration };
      let res = null, ok = false, err = null;
      fixedSaleId = hit.id;
      try { res = await api(tabId, "POST", "/api/marketplace", body); ok = res.status === 200 || res.status === 201; err = ok ? null : String((res.json && (res.json.error || res.json.message)) || `HTTP ${res.status}`); }
      catch (x) { err = String((x && x.message) || x).slice(0, 160); }
      finally { fixedSaleId = null; }
      if (res) {
        const snap = await listingSnap(e.cardId, e.rarity || "L", e.price);
        await mutate("salesLog", [], (l) => [...l, { at: nowIso(), title: e.title, rarity: e.rarity || "L", ...body, ok, status: res.status, auctionId: res.json && res.json.auction_id, error: err, fixed: true, ...snap }].slice(-2000));
      }
      if (ok) {
        free -= 1; made += 1;
        patch(e, { state: "on", round: (e.round || 0) + 1, auctionId: (res.json && res.json.auction_id) || null, userCardId: hit.id, endAt: Date.now() + e.duration * 60000, tries: 0, retryAt: null, why: "", at: Date.now() });
        await log("info", `Prix fixe L+ : « ${e.title} » mise en vente ${e.price} W, ${durLabel(e.duration)} (${fixedSaleRound(e)})`);
      } else if (isVerif(err)) {
        patch(e, { retryAt: Date.now() + 10 * 60000, why: "vérification demandée par le site : nouvel essai dans 10 min" });
        await log("info", "Prix fixe L+ : vérification demandée par le site — nouvel essai dans 10 min (aucune action sur la vérification)");
        break;
      } else if (/limite|maximum|enchères actives/i.test(err)) {
        patch(e, { why: "limite d'enchères en cours atteinte : remise en vente dès qu'une place se libère" });
        break;
      } else if (/échange/i.test(err)) {
        patch(e, { retryAt: Date.now() + 30 * 60000, why: "engagée dans un échange : nouvel essai dans 30 min" });
      } else {
        const tries = (e.tries || 0) + 1;
        patch(e, tries >= 3 ? { state: "stopped", why: `refusée 3 fois par le site (${err})`, at: Date.now(), tries }
          : { tries, retryAt: Date.now() + 10 * 60000, why: `refusée par le site (${err}) : nouvel essai dans 10 min` });
        await log("warn", `Prix fixe L+ : « ${e.title} » refusée par le site (${err})${tries >= 3 ? " — arrêt après 3 refus" : ""}`);
      }
      if (free > 0) await sleep(SELL_SPACING_MS);
    }
  } finally {
    await save();
    await fixedSaleSchedule();
  }
  return made;
}

// ----------------------------------------------------------------------------- mise en vente
/**
 * 0.77.0 (revue 23/12) : historique des enchères terminées complété par une relecture. Rend la MÊME liste si rien n'est
 * nouveau ni changé (mutate n'écrit alors rien). Fonction pure (testée sur sa source).
 */
function mergeSalesHistory(h, finished) {
  const by = new Map(h.map((x) => [x.auctionId, x]));
  let changed = false;
  for (const f of finished || []) {
    if (!f || !f.auctionId || f.status === "active") continue;
    const prev = by.get(f.auctionId), next = { ...(prev || {}), ...f };
    if (prev && JSON.stringify(prev) === JSON.stringify(next)) continue;
    by.set(f.auctionId, next);
    changed = true;
  }
  return changed ? [...by.values()].sort((x, y) => String(y.endedAt).localeCompare(String(x.endedAt))).slice(0, 3000) : h;
}
/** Mes enchères en cours (lecture seule), mémorisées dans « auctions ». */
async function fetchAuctions(tabId) {
  const r = await api(tabId, "GET", "/api/marketplace?page=1&limit=1&sort=recent&mine=1");
  if (r.status !== 200) throw new Error(`Enchères : erreur ${r.status}`);
  const a = parseMyAuctions(r.json, await get("salesLog", []));
  await set({ auctions: a });
  // Cartes vendues depuis le chargement de la collection : on les retire (plus dans « Plus chères »).
  // 0.77.0 (revue 23/12) : rien de nouveau à retirer (cas de presque toutes les relectures) → la collection n'est pas
  // recopiée (removeSold copie chacune de ses cartes : des dizaines de milliers sur un gros compte).
  let removed = [];
  const col0 = await get("collection", null), applied0 = new Set(await get("soldApplied", []));
  const soldNew = col0 && col0.items ? (a.finished || []).filter((f) => f.status === "settled_sold" && !applied0.has(f.auctionId)
    && f.endedAt && Date.parse(f.endedAt) > (col0.loadedAt || 0)) : [];
  if (soldNew.length) await withLock("collection", async () => {
    const col = await get("collection", null);
    if (!col || !col.items || !a.finished.length) return;
    const prev = await get("soldApplied", []);
    const res = removeSold(col.items, a.finished, col.loadedAt, prev);
    if (!res.applied.length) return;
    await set({ collection: { ...col, items: res.items }, soldApplied: [...prev, ...res.applied].slice(-2000) });
    removed = res.removed;
  });
  if (removed.length) await log("info", `Vendue(s), retirée(s) de la collection : ${removed.join(", ")}`);
  // Enchères invendues ou annulées : la carte revient sous un NOUVEL identifiant → relecture ciblée (1 requête par carte).
  // Sous verrou, avec relecture de « returnedApplied » DANS le verrou : deux lectures d'enchères simultanées ne traitent
  // (et ne remettent en vente) jamais deux fois la même carte (relecture indépendante du 01/12).
  await withLock("returned", async () => {
    const col = await get("collection", null);
    const doneReturned = new Set(await get("returnedApplied", []));
    const returned = (a.finished || []).filter((f) => (f.status === "settled_unsold" || f.status === "cancelled") && !doneReturned.has(f.auctionId)
      && (col ? Date.parse(f.endedAt || 0) > (col.loadedAt || 0) - 3600000 : false));
    for (const f of returned.slice(0, 20)) {
      let fresh = null;
      try { fresh = await refreshCard(tabId, f); } catch (e) { await log("warn", String(e)); }
      doneReturned.add(f.auctionId);
      await set({ returnedApplied: [...doneReturned].slice(-3000) });   // avant toute remise en vente : jamais deux fois
      await sleep(PAGE_SPACING_MS);
    }
    if (returned.length) await log("info", `Carte(s) rendue(s) relue(s) (nouvel identifiant) : ${returned.slice(0, 20).map((f) => f.title).join(", ")}`);
    return 0;   // 0.71.0 : plus de remise en vente ici (la vente en boucle s'en charge)
  });
  await noteFinished(a.finished);
  await tagWonCards(tabId, a.won).catch((e) => log("warn", `Étiquette des cartes gagnées : ${e.message || e}`));
  // Historique durable des enchères terminées (résumé des ventes du tableau de bord), sans doublon.
  // 0.77.0 (revue 23/12) : réécrit (et renvoyé au hub) seulement si une enchère est nouvelle ou a changé ; avant, à chaque
  // relecture des enchères (jusqu'à 3 000 lignes).
  if ((a.finished || []).length) await mutate("salesHistory", [], (h) => mergeSalesHistory(h, a.finished));
  // 0.75.0 : ventes à prix fixe des L+ d'abord (priorité sur les places libres) ; si une enchère est créée, on relit.
  let fixedNow = 0;
  try { fixedNow = await fixedSaleTick(tabId, a); } catch (e) { await log("warn", `Prix fixe L+ : ${e.message || e}`); }
  if (fixedNow) return fetchAuctions(tabId);
  // Vente auto en boucle : places libres remplies ; si des enchères ont été créées, on relit (la 2e passe n'a plus de place).
  let listedNow = 0;
  try { listedNow = await sellLoopTick(tabId, a); } catch (e) { await log("warn", `Vente auto en boucle : ${e.message || e}`); }
  if (listedNow) return fetchAuctions(tabId);
  await scheduleAuctionCheck(a.items);
  return a;
}

/**
 * Cartes gagnées aux enchères (auto ou à la main) : étiquette automatique (réglage autoTagWon, « Achetée » par défaut ;
 * demande du 05/12). Détection sans requête en plus (champ « won » de la relecture des enchères) ; puis 1 requête
 * par carte gagnée (relecture « q=titre » pour trouver l'exemplaire reçu), 5 au plus par passage. Une carte n'est
 * traitée qu'une fois (wonTagged) ; carte plus possédée → ignorée.
 */
function tagWonCards(tabId, won) { return withLock("wonTag", () => tagWonCardsNow(tabId, won)); }
async function tagWonCardsNow(tabId, won) {
  const st = await settings();
  if (st.autoTagWon === false || !(won || []).length) return;
  const tag = String(st.autoTagWonName || "Achetée").trim().slice(0, 40) || "Achetée";
  const done = await get("wonTagged", {});           // auctionId → { at, result } ; tentatives comptées
  const todo = won.filter((w) => w.auctionId && w.cardId && !(done[w.auctionId] && done[w.auctionId].final));
  const mark = async (w, result, final = true) => {
    done[w.auctionId] = { at: Date.now(), result, final, tries: ((done[w.auctionId] && done[w.auctionId].tries) || 0) + 1 };
    if (!final && done[w.auctionId].tries >= 3) done[w.auctionId].final = true;   // 3 essais au plus
    await set({ wonTagged: done });
  };
  for (const w of todo.slice(0, 5)) {
    if (!w.owned) { await mark(w, "plus possédée"); continue; }
    const q = encodeURIComponent(String(w.title || "").slice(0, 80));
    const r = await api(tabId, "GET", `/api/my-collection?sort=rarity&page=0&stats=0&q=${q}`);
    await sleep(PAGE_SPACING_MS);
    if (r.status !== 200 || !r.json) { await mark(w, `erreur ${r.status}`, false); continue; }
    const pick = pickWonCopy((r.json.collection || []).map(collectionRecord), w);
    if (!pick) { await mark(w, "exemplaire introuvable", false); continue; }
    if ((pick.copy.tags || []).some((t) => t.toLowerCase() === tag.toLowerCase())) { await mark(w, "déjà étiquetée"); continue; }
    try {
      await applyTagPlan(tabId, [{ userCardId: pick.copy.id, title: w.title, tag, keyword: "enchère gagnée" }]);
      // Exemplaire absent de la collection locale (gagné après son chargement) : ajouté, déjà étiqueté.
      await mutate("collection", null, (col) => (col && col.items && !col.items.some((c) => c.id === pick.copy.id)
        ? { ...col, items: [...col.items, { ...pick.copy, tags: [...new Set([...(pick.copy.tags || []), tag])] }] } : col));
      await mark(w, "étiquetée");
      await log("info", `Carte gagnée aux enchères : « ${w.title} » [${w.rarity}]${w.price != null ? ` (${w.price} W)` : ""} → étiquette « ${tag} »${pick.fallback ? " (exemplaire regroupé avec un autre déjà possédé)" : ""}`);
    } catch (e) { await mark(w, String(e.message || e).slice(0, 120), false); }
  }
  // Ménage : on garde 2 000 entrées au plus.
  const keys = Object.keys(done);
  if (keys.length > 2000) { keys.sort((a, b) => done[a].at - done[b].at).slice(0, keys.length - 2000).forEach((k) => delete done[k]); await set({ wonTagged: done }); }
}

/** Ventes terminées pas encore vues : Journal + journal des ventes encaissées (rentabilité). Pas de notification. */
function noteFinished(finished) {
  // Sous verrou : deux relectures simultanées ne comptent jamais deux fois la même vente (revue du 02/12).
  return withLock("finishedSeen", () => noteFinishedNow(finished));
}
async function noteFinishedNow(finished) {
  const seen = new Set(await get("finishedSeen", []));
  const first = !(await get("finishedInit", false));
  const fresh = (finished || []).filter((f) => f.auctionId && !seen.has(f.auctionId));
  if (!fresh.length && !first) return;
  await set({ finishedSeen: [...seen, ...fresh.map((f) => f.auctionId)].slice(-3000), finishedInit: true });
  const sold = fresh.filter((f) => f.status === "settled_sold");
  if (sold.length) {
    await soldTotalNow();   // compteur initialisé AVANT l'ajout (sinon ces ventes seraient comptées deux fois)
    await mutate("soldLog", [], (l) => [...l, ...sold.map((f) => ({ at: f.endedAt || nowIso(), auctionId: f.auctionId, title: f.title, rarity: f.rarity, price: f.finalPrice || 0 }))].slice(-5000));
    await soldTotalAdd(sold.reduce((a, f) => a + (Number(f.finalPrice) || 0), 0));
  }
  if (first) return; // premier passage : on mémorise l'existant
  for (const f of fresh) {
    if (f.status === "settled_sold") await log("info", `Vente terminée : « ${f.title} » vendue ${f.finalPrice} W`);
    else if (f.status === "settled_unsold") await log("info", `Vente terminée sans acheteur : « ${f.title} » (carte rendue)`);
  }
}

/** Relecture des enchères juste après la prochaine fin prévue (1 requête par fin, groupée à la minute). */
async function scheduleAuctionCheck(items) {
  await chrome.alarms.clear(AUCTION_ALARM);
  const ends = (items || []).map((x) => Date.parse(x.endAt)).filter((t) => t > Date.now() - 60000);
  if (!ends.length) return;
  await chrome.alarms.create(AUCTION_ALARM, { when: Math.max(Date.now() + 30000, Math.min(...ends) + 10000) });
}

/** Lecture des enchères, au plus toutes les 2 min sauf si « force » (action de l'utilisateur, fin d'enchère). */
let auctionsBusy = 0;   // 0.61.0 : relecture des enchères / remise en vente en cours (jamais d'extinction de la session)
/**
 * 0.77.0 (revue 23/12) : relectures regroupées — une seule à la fois, plus au plus UNE en attente, partagée par tous ceux
 * qui la demandent pendant la relecture en cours (fin d'enchère, secours de la vente en boucle, prix fixe, tableau de bord) :
 * chacun reçoit le résultat d'une relecture commencée APRÈS sa demande. Avant, deux ou trois relectures complètes
 * (enchères, cartes rendues, passage de la vente en boucle) pouvaient tourner en même temps.
 */
let auctionsRun = null, auctionsNext = null;
async function refreshAuctions(force = false) {
  const cur = await get("auctions", null);
  if (!force && cur && Date.now() - cur.at < AUCTIONS_TTL_MS) return cur;
  if (auctionsNext) return auctionsNext;
  if (!auctionsRun) return refreshAuctionsNow();
  auctionsNext = auctionsRun.catch(() => {}).then(() => { auctionsNext = null; return refreshAuctionsNow(); });
  return auctionsNext;
}
function refreshAuctionsNow() {
  auctionsBusy += 1;
  const run = withSiteTab((tabId) => fetchAuctions(tabId)).finally(() => { auctionsBusy -= 1; if (auctionsRun === run) auctionsRun = null; });
  auctionsRun = run;
  return run;
}
/**
 * 0.77.0 (revue 23/12) : relecture des enchères DE FOND (fin d'enchère, secours 15 min de la vente en boucle, démarrage) :
 * jamais pendant la pause de nuit (règle : rien la nuit sauf alertes et achats ; avant, la vente en boucle relisait les
 * enchères et les cartes rendues toutes les 15 min) — reprise 2 à 8 min après la fin de la pause. Échec (site, onglet) :
 * nouvel essai dans 10 min (avant : plus aucune relecture jusqu'à la fin d'enchère suivante ou une action).
 */
async function bgRefreshAuctions() {
  const end = await nightPauseEnd();
  if (end) { await chrome.alarms.create(AUCTION_ALARM, { when: end + (2 + Math.random() * 6) * 60000 }); return null; }
  try { return await refreshAuctions(true); }
  catch (e) {
    await log("warn", `Relecture des enchères : ${e.message || e} — nouvel essai dans 10 min`);
    await chrome.alarms.create(AUCTION_ALARM, { delayInMinutes: 10 });
    return null;
  }
}

async function sellPreview(rows) {
  const st = await settings();
  const a = await withSiteTab((tabId) => fetchAuctions(tabId));
  return { active: a.count, max: a.max, plan: planSales(rows, st, a.count, a.max, a) };
}

async function sellConfirm(items) {
  const results = [];
  await withSiteTab(async (tabId) => {
    for (const it of items) {
      let body = it.body;
      let r = await api(tabId, "POST", "/api/marketplace", body);
      let ok = r.status === 200 || r.status === 201;
      let msg = ok ? "" : String((r.json && (r.json.error || r.json.message)) || "");
      // Identifiant d'exemplaire périmé (carte rendue après une enchère, défausse…) : on relit la carte et on réessaie
      // UNE fois avec le nouvel identifiant (même carte, même mise : couvert par la confirmation déjà donnée).
      if (!ok && r.status < 500 && r.status !== 429 && !/limite|maximum|max\b|enchères actives/i.test(msg)) {
        try {
          const fresh = await refreshCard(tabId, it.row);
          if (fresh && fresh.id !== body.card_id && !fresh.starred) {
            await sleep(PAGE_SPACING_MS);
            body = { ...body, card_id: fresh.id };
            r = await api(tabId, "POST", "/api/marketplace", body);
            ok = r.status === 200 || r.status === 201;
            msg = ok ? "" : String((r.json && (r.json.error || r.json.message)) || "");
          } else if (!fresh) msg = "carte plus possédée (vérifié sur le site)";
        } catch (e) { await log("warn", String(e)); }
      }
      results.push({ title: it.row.title, rarity: it.row.rarity, ...body, ok, status: r.status,
                     auctionId: r.json && r.json.auction_id, error: ok ? null : msg || `HTTP ${r.status}`,
                     ...(await listingSnap(it.row.cardId, it.row.rarity, body.base_amount)) });
      if (!ok && /limite|maximum|enchères actives/i.test(msg)) break; // limite atteinte : on n'insiste pas
      await sleep(SELL_SPACING_MS);
    }
  });
  await mutate("salesLog", [], (l) => [...l, ...results.map((x) => ({ at: nowIso(), ...x }))].slice(-2000));
  await log("info", `Mise en vente : ${results.filter((x) => x.ok).length}/${results.length} enchère(s) créée(s)`);
  try { await refreshAuctions(true); } catch (e) { await log("warn", String(e)); }
  return results;
}

// ----------------------------------------------------------------------------- annulation, défausse
async function cancelAuction(auctionId) {
  const r = await withSiteTab(async (tabId) => {
    const res = await api(tabId, "DELETE", `/api/marketplace/${auctionId}`, undefined, "high");
    try { await fetchAuctions(tabId); } catch (_e) { /* sans importance */ }
    return res;
  });
  const ok = r.status === 200 && r.json && r.json.status === "cancelled";
  await log(ok ? "info" : "warn", `Annulation d'enchère : ${ok ? "faite" : "échec HTTP " + r.status}`);
  return { ok, status: r.status, error: ok ? null : (r.json && (r.json.error || r.json.message)) || `HTTP ${r.status}` };
}

/**
 * Défausse définitive, en PLUSIEURS PASSES si besoin. items = [{id, cardId, rarity, title, wanted, keep}] déjà filtrés
 * et confirmés (wanted = exemplaires à défausser). Le site défausse un exemplaire par identifiant : après chaque passe,
 * seules les cartes qui doivent encore perdre des exemplaires sont relues (1 requête « q=titre » chacune, au lieu de
 * recharger toute la collection), puis la passe suivante part, par lots de 50, jusqu'au nombre voulu.
 * À chaque relecture, une carte devenue favorite ou portant une étiquette exclue est abandonnée.
 */
let discardActive = false;   // une seule défausse à la fois (tableau de bord OU récap), revue indépendante du 16/12
// 0.75.0 (demande du 22/12) : identifiants vérifiés « pas une Légendaire » (collection locale ou relecture du site) ; api()
// refuse tout envoi de défausse contenant un autre identifiant (dernier garde-fou, quel que soit l'appelant).
const discardVerified = new Set();
async function discardConfirm(items, hooks = {}) {
  if (discardActive) throw new Error("Une défausse tourne déjà (tableau de bord ou récap du PC) : réessayez à la fin");
  discardActive = true;
  discardVerified.clear();
  let work = [], legend = 0;
  try {
    const st = await settings();
    const excluded = new Set((st.excludedTags || []).map((t) => t.toLowerCase()));
    // L / L+ jamais défaussées : rareté lue sur la collection LOCALE (pas celle envoyée par l'appelant) ; carte absente de
    // la collection locale (rareté inconnue) : écartée aussi.
    const byId = new Map((((await get("collection", null)) || {}).items || []).map((c) => [c.id, c]));
    for (const x of items || []) {
      const c = byId.get(x && x.id);
      if (!c || neverDiscard(c) || neverDiscard(x)) { legend += 1; continue; }
      discardVerified.add(c.id);
      // count : exemplaires connus à la dernière lecture ; since : défaussés depuis cette lecture.
      work.push({ ...x, rarity: c.rarity, left: Math.max(0, Number(x.wanted) || 1), keep: Math.max(0, Number(x.keep) || 0),
        count: Math.max(1, Number(x.count) || 1), since: 0, origId: x.id });
    }
    if (legend) await log("warn", `Défausse : ${legend} carte(s) écartée(s) (Légendaire L / L+ jamais défaussée, ou carte absente de la collection locale)`);
    return await discardRun(work, excluded, hooks, legend);
  } finally {
    discardVerified.clear();
    discardActive = false;
  }
}
async function discardRun(work, excluded, hooks, legend) {
  const total = work.reduce((s, x) => s + x.left, 0);
  const done = [];
  const failed = [];
  let balance = null;
  let passes = 0;
  let stopped = null;
  let logged = 0;
  const progress = async () => {
    await patchState({ discarding: { done: done.length + failed.length, total, pass: passes } });
    if (hooks.onProgress) await hooks.onProgress(done.length + failed.length, total);
  };
  const cancelled = async () => !!(hooks.cancelled && await hooks.cancelled());
  // Journal écrit au fil de l'eau : même si la défausse s'arrête net, ce qui a été détruit est consigné.
  const flushLog = async () => {
    const add = [...done.slice(logged).map((x) => ({ at: nowIso(), title: x.title, rarity: x.rarity, id: x.id, ok: true }))];
    logged = done.length;
    if (add.length) await mutate("discardLog", [], (dl) => [...dl, ...add].slice(-5000));
  };
  /** Relecture d'une carte sur le site (1 requête) : nouvel identifiant, nombre réel, favori / étiquettes / en vente. */
  const reread = async (tabId, x) => {
    const q = encodeURIComponent(String(x.title || "").slice(0, 80));
    const r = await api(tabId, "GET", `/api/my-collection?sort=rarity&page=0&stats=0&q=${q}`);
    await sleep(PAGE_SPACING_MS);
    if (r.status !== 200 || !r.json) { x.gone = true; x.unknown = true; return; }   // lecture ratée : carte gardée
    const hits = (r.json.collection || []).map(collectionRecord).filter((c) => c.cardId === x.cardId && c.rarity === x.rarity);
    // Plusieurs entrées pour la même carte et rareté : la même que la nôtre d'abord, sinon une pas déjà prise.
    const taken = new Set(work.filter((w) => w !== x && !w.gone).map((w) => w.id));
    const hit = hits.find((c) => c.id === x.id) || hits.find((c) => !taken.has(c.id)) || null;
    if (!hit) { x.gone = true; x.notFound = true; return; }
    const onSale = new Set((((await get("auctions", null)) || {}).items || []).map((a) => a.userCardId).filter(Boolean));
    if (neverDiscard(hit)) { x.gone = true; return; }   // 0.75.0 : jamais une L / L+ (rareté relue sur le site)
    x.id = hit.id; x.count = hit.count; x.since = 0; x.starred = hit.starred; x.tags = hit.tags;
    discardVerified.add(hit.id);
    if (hit.starred || hit.tags.some((t) => excluded.has(t.toLowerCase())) || onSale.has(hit.id)) { x.gone = true; return; }
    x.left = Math.min(x.left, Math.max(0, hit.count - x.keep));
  };
  try {
    await progress();
    await withSiteTab(async (tabId) => {
      // Récap : cartes à garder en partie (keep > 0) relues AVANT la 1re passe (collection locale parfois ancienne).
      if (hooks.verifyFirst) {
        for (const x of work.filter((w) => w.keep > 0)) {
          if (await cancelled()) { stopped = "arrêtée à la demande"; return; }
          await reread(tabId, x);
        }
      }
      while (passes < 30) {
        const batch = [];
        const ids = new Set();   // jamais deux fois le même identifiant dans une passe
        for (const x of work) if (x.left > 0 && !x.gone && !ids.has(x.id)) { ids.add(x.id); batch.push(x); }
        if (!batch.length) break;
        passes += 1;
        for (const lot of chunks(batch, 50)) {
          if (await cancelled()) { stopped = "arrêtée à la demande"; return; }   // récap : « Arrêter »
          const r = await api(tabId, "POST", "/api/user-cards/bulk-discard", { card_ids: lot.map((x) => x.id) });
          if (r.status !== 200 || !r.json) { stopped = `HTTP ${r.status}`; failed.push(...lot.map((x) => ({ ...x, error: stopped }))); return; }
          const bad = new Set((r.json.failed || []).map((f) => (typeof f === "string" ? f : f && (f.id || f.card_id))));
          for (const x of lot) {
            if (bad.has(x.id)) { failed.push({ ...x, error: "refusée" }); x.gone = true; continue; }
            done.push({ id: x.id, title: x.title, rarity: x.rarity });
            x.left -= 1;
            x.since += 1;
          }
          balance = r.json.balance ?? balance;
          await flushLog();
          await progress();
          await sleep(SELL_SPACING_MS);
        }
        // Relecture ciblée des cartes qui doivent encore perdre des exemplaires.
        for (const x of work.filter((w) => w.left > 0 && !w.gone)) {
          if (await cancelled()) { stopped = "arrêtée à la demande"; return; }
          await reread(tabId, x);
        }
      }
    });
  } catch (e) {
    stopped = String((e && e.message) || e).slice(0, 160);
  } finally {
    // Toujours exécuté (erreur réseau, onglet fermé…) : journal, collection locale, état libéré.
    try {
      await flushLog();
      if (failed.length) await mutate("discardLog", [], (dl) => [...dl, ...failed.map((x) => ({ at: nowIso(), title: x.title, rarity: x.rarity, id: x.id, ok: false, error: x.error || "refusée" }))].slice(-5000));
      // Collection locale : exemplaires restants = dernière lecture − défaussés depuis. Si des exemplaires ont été défaussés
      // depuis la dernière lecture, l'identifiant n'est plus sûr → « à recharger » (stale). Carte introuvable à la relecture
      // (recherche du site incomplète) : gardée, marquée à recharger, jamais supprimée.
      await withLock("collection", async () => {
        const col = await get("collection", null);
        if (!col || !col.items) return;
        const byOrig = new Map(work.map((w) => [w.origId, w]));
        const byNew = new Map(work.filter((w) => w.id !== w.origId).map((w) => [w.id, w]));
        // 0.77.0 (revue 23/12) : nouvel objet (la collection lue est la copie en mémoire, jamais modifiée sur place)
        const items = col.items.flatMap((c) => {
          const w = byOrig.get(c.id) || byNew.get(c.id);   // entrée déjà remplacée entre-temps (relecture d'une autre tâche)
          if (!w) return [c];
          if (w.notFound || w.unknown) return [{ ...c, stale: true }];
          const left = w.count - w.since;
          if (left <= 0) return [];
          return [{ ...c, id: w.id, count: left, stale: w.since > 0, starred: w.starred ?? c.starred, tags: w.tags || c.tags }];
        });
        await set({ collection: { ...col, items } });
      });
    } finally {
      await patchState({ discarding: null });   // discardActive est libéré par discardConfirm
    }
  }
  await log(stopped && stopped !== "arrêtée à la demande" ? "warn" : "info", `Défausse : ${done.length}/${total} exemplaire(s) en ${passes} passe(s)${failed.length ? `, ${failed.length} refusé(s)` : ""}${stopped ? ` — arrêt : ${stopped}` : ""}${balance != null ? `, solde ${balance} W` : ""}`);
  return { done: done.length, total, passes, failed, balance, stopped, legend };
}

// ----------------------------------------------------------------------------- événements
// ----------------------------------------------------------------------------- enchères automatiques (demande du 01/12)
// Clé `snipes` : [{ id, mode: "single"|"loop", auctionId, cardId, title, rarity, max, leadMs, target, wins, tried[], endAt,
//   status: "active"|"done"|"stopped"|"error", result, lastBid, createdAt, until }]. Clé `myUserId` (mon identifiant sur le site,
//   lu dans MES ventes ou dans la réponse à MA mise : jamais dans le jeton).
// Exécution dans un onglet d'appui dédié (/robots.txt, en arrière-plan) : les onglets du site peuvent être rechargés après une
// ouverture de paquets, ce qui couperait le minutage. Réveil par alarme ~90 s avant l'heure de mise.
const SNIPE_PREFIX = "wma-snipe:";
const SNIPE_WAKE_MS = 90000;
const SNIPE_SEARCH_MIN = 10;                 // mode boucle sans enchère disponible : nouvelle recherche toutes les 10 min (30 avant le 01/12 : trop lent pour des enchères de 10 min)
const SNIPE_SEARCH_DAYS = 7;                 // … pendant 7 jours au plus
const SNIPE_WATCH = "wma-snipe-watch";        // chien de garde : relance la surveillance si elle ne donne plus signe de vie (0.9.1)
const SNIPE_BEAT_MAX_MS = 45000;
const SNIPE_LEAD_MAX_MS = 10 * 60000;         // mise au plus 10 min avant la fin (au-delà : surveillance trop longue, R5)
const SNIPE_LEAD_DEFAULT_MS = 11000;           // moment de la mise par défaut : 11 s avant la fin (demande du 19/12)

async function snipeTab() {
  const st = await state();
  if (st.snipeTabId) { const t = await chrome.tabs.get(st.snipeTabId).catch(() => null); if (t && /wiki-masters\.com/.test(t.url || t.pendingUrl || "")) return t.id; }
  const t = await chrome.tabs.create({ url: `${SITE}/robots.txt`, active: false });
  await patchState({ snipeTabId: t.id });
  await waitComplete(t.id);
  // Onglet jamais mis en veille par Chrome (économiseur de mémoire) : sinon la surveillance s'arrête sans bruit (constaté le 01/12).
  await chrome.tabs.update(t.id, { autoDiscardable: false }).catch(() => {});
  return t.id;
}
async function closeSnipeTabIfIdle() {
  const list = await get("snipes", []);
  const st = await state();
  const soon = list.some((x) => x.status === "active" && x.endAt && new Date(x.endAt).getTime() - x.leadMs - Date.now() < SNIPE_WAKE_MS * 2);
  if (!soon && st.snipeTabId) { chrome.tabs.remove(st.snipeTabId).catch(() => {}); await patchState({ snipeTabId: null }); }
}
/** Identifiant du compte connecté au site, lu dans la session par un onglet du site (null si aucun ne répond). */
async function whoAmI(preferTabId = null) {
  if (preferTabId && typeof preferTabId === "object") preferTabId = preferTabId.id || null;   // 0.72.0 : poignée paresseuse
  const tabs = await chrome.tabs.query({ url: `${SITE}/*` }).catch(() => []);
  const ids = [preferTabId, ...tabs.map((t) => t.id)].filter((x, i, a) => x != null && a.indexOf(x) === i);
  for (const id of ids) {
    try { const r = await chrome.tabs.sendMessage(id, { type: "wma-whoami" }); if (r && r.userId) return r.userId; } catch (_e) { /* pas de script dans cet onglet */ }
  }
  return null;
}
/** myUserId vérifié : remplacé (et noté) s'il ne correspond plus au compte connecté (autre compte, transfert). */
async function checkMyId(preferTabId = null) {
  const id = await whoAmI(preferTabId);
  const known = await get("myUserId", null);
  if (!id) return known;
  if (known !== id) {
    await set({ myUserId: id });
    if (known) await log("warn", "Identifiant du compte du site corrigé : il ne correspondait plus au compte connecté (changement de compte ou transfert)");
  }
  return id;
}
async function myUserId(tabId) {
  const checked = await checkMyId(tabId);
  if (checked) return checked;
  try {
    const r = await api(tabId, "GET", "/api/marketplace?page=1&limit=1&sort=recent&mine=1");
    const j = r.json || {};
    // Mes ventes uniquement : en cours, ou terminées ET créées par l'extension (salesLog) — l'historique pourrait contenir des achats.
    const mine = new Set((await get("salesLog", [])).filter((x) => x.ok && x.auctionId).map((x) => x.auctionId));
    const any = [...(j.selling || []), ...(j.history || []).filter((h) => mine.has(h.id))][0];
    if (any && any.seller_id) { await set({ myUserId: any.seller_id }); return any.seller_id; }
  } catch (_e) { /* inconnu : appris à la première mise */ }
  return null;
}
async function patchSnipe(id, fn) {
  let out = null;
  await mutate("snipes", [], (list) => list.map((x) => (x.id === id ? (out = { ...x, ...fn(x) }) : x)));
  return out;
}
async function scheduleSnipe(sn) {
  await chrome.alarms.clear(SNIPE_PREFIX + sn.id);
  if (sn.status !== "active") return;
  if (!sn.auctionId) { await chrome.alarms.create(SNIPE_PREFIX + sn.id, { delayInMinutes: SNIPE_SEARCH_MIN }); return; }
  const at = new Date(sn.endAt).getTime() - sn.leadMs - SNIPE_WAKE_MS;
  if (at - Date.now() < 35000) return runSnipe(sn.id);           // trop proche pour une alarme (minimum 30 s) : tout de suite
  await chrome.alarms.create(SNIPE_PREFIX + sn.id, { when: at });
}
async function runSnipe(id) {
  const sn = (await get("snipes", [])).find((x) => x.id === id);
  if (!sn || sn.status !== "active") return;
  if (!sn.auctionId) return snipeSearch(id);
  if (sn.direct || bidsByClick(sn, await settings())) return directStart(sn);
  try {
    const tabId = await snipeTab();
    try { await chrome.tabs.sendMessage(await realTab(tabId), { type: "wma-ping" }); }
    catch (_e) { await chrome.scripting.executeScript({ target: { tabId: await realTab(tabId) }, files: ["content.js"] }); }
    const myId = await myUserId(tabId);
    await chrome.storage.session.set({ [`beat:${sn.id}`]: Date.now() });
    await chrome.tabs.sendMessage(await realTab(tabId), { type: "wma-snipe-run", sid: sn.id, auctionId: sn.auctionId, max: sn.max, leadMs: sn.leadMs, myId });
    await chrome.alarms.create(SNIPE_WATCH, { periodInMinutes: 0.5 });
    await log("info", `Enchère auto « ${sn.title} » [${sn.rarity}] : surveillance démarrée (fin prévue ${new Date(sn.endAt).toLocaleTimeString("fr-FR")})`);
  } catch (e) {
    await log("warn", `Enchère auto « ${sn.title} » : démarrage impossible (${e.message || e}), nouvel essai dans 1 min`);
    await chrome.alarms.create(SNIPE_PREFIX + sn.id, { delayInMinutes: 1 });
  }
}
/** Mode boucle : cherche la prochaine enchère de la même carte (1 requête). */
async function snipeSearch(id) {
  const sn = (await get("snipes", [])).find((x) => x.id === id);
  if (!sn || sn.status !== "active") return;
  if (Date.now() > (sn.until || 0)) {
    await patchSnipe(id, () => ({ status: "stopped", result: `aucune enchère trouvée en ${SNIPE_SEARCH_DAYS} jours` }));
    await log("info", `Enchère auto « ${sn.title} » [${sn.rarity}] : arrêt, aucune nouvelle enchère ≤ ${sn.max} W en ${SNIPE_SEARCH_DAYS} jours`);
    return closeSnipeTabIfIdle();
  }
  try {
    let max = sn.max;
    const found = await withSiteTab(async (tabId) => {
      if (sn.maxPct) max = (await effectiveMax(tabId, sn)) || sn.max;      // max en % : recalculé sur le prix moyen du moment
      const r = await api(tabId, "GET", `/api/marketplace?page=1&limit=50&sort=recent&q=${encodeURIComponent(sn.title)}&rarity=${sn.rarity}`, undefined, "high");
      return pickNextAuction((r.json || {}).auctions || [], { ...sn, max }, await myUserId(tabId));
    });
    if (found) {
      // « until » repoussé : l'arrêt automatique vient après 7 jours SANS enchère trouvée (mode continu).
      const next = await patchSnipe(id, () => ({ auctionId: found.id, endAt: found.end_at, searching: false, max, until: Date.now() + SNIPE_SEARCH_DAYS * 86400000 }));
      await log("info", `Enchère auto « ${sn.title} » [${sn.rarity}] : enchère suivante trouvée (mise min. ${minNextBid(found)} W, fin ${new Date(found.end_at).toLocaleString("fr-FR")})`);
      return scheduleSnipe(next);
    }
  } catch (e) { await log("warn", `Enchère auto « ${sn.title} » : recherche impossible (${e.message || e})`); }
  // Une seule ligne de journal par période de recherche (pas une toutes les 30 min).
  if (!sn.searching) await log("info", `Enchère auto « ${sn.title} » [${sn.rarity}] : aucune autre enchère ≤ ${sn.max} W pour l'instant, recherche toutes les ${SNIPE_SEARCH_MIN} min`);
  await patchSnipe(id, () => ({ auctionId: null, endAt: null, searching: true }));
  await chrome.alarms.create(SNIPE_PREFIX + id, { delayInMinutes: SNIPE_SEARCH_MIN });
  closeSnipeTabIfIdle();
}
async function snipeAdd(msg) {
  const leadMs = Math.min(SNIPE_LEAD_MAX_MS, Math.max(3000, Math.round(Number(msg.leadMs) || SNIPE_LEAD_DEFAULT_MS)));
  const maxPct = msg.maxPct ? Math.max(1, Math.min(1000, Math.floor(Number(msg.maxPct)))) : null;
  const max = maxPct ? 0 : Math.floor(Number(msg.max));
  if (!/^[0-9a-f-]{36}$/.test(String(msg.auctionId)) || !(maxPct || max >= 1)) return { error: "Paramètres invalides" };
  return withSiteTab(async (tabId) => {
    const a = ((await api(tabId, "GET", `/api/marketplace/${msg.auctionId}`, undefined, "high")).json || {}).auction;
    if (!a || !a.card || a.status !== "active") return { error: "Enchère introuvable ou terminée" };
    return createSnipe(tabId, { id: a.id, cardId: a.card_id, title: a.card.wikipedia_title, rarity: a.snapshot_rarity || a.card.rarity, endAt: a.end_at, sellerId: a.seller_id },
      { max, maxPct, leadMs, mode: msg.mode === "loop" ? "loop" : "single", target: msg.target, direct: msg.direct === true,
        source: msg.source === "hub" || msg.source === "hub-auto" ? msg.source : "panel" });
  });
}
/** Max effectif d'une enchère auto (W, ou % du prix moyen relu au besoin : 1 requête au plus, cache 7 jours). */
async function effectiveMax(tabId, sn) {
  if (!sn.maxPct) return sn.max;
  const p = await fetchPrice(tabId, sn.cardId, sn.rarity).catch(() => null);
  return snipeMax(sn, p);
}
/** Création commune (panneau du site, liste de souhaits) : a = { id, cardId, title, rarity, endAt, sellerId }. */
async function createSnipe(tabId, a, o) {
  const me = await myUserId(tabId);
  if (me && a.sellerId === me) return { error: "C'est votre propre vente : enchère auto impossible" };
  const sn = { id: `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, mode: o.mode, auctionId: a.id, cardId: a.cardId,
    title: a.title || "?", rarity: a.rarity || "?", max: o.max || 0, maxPct: o.maxPct || null, maxCap: o.maxPct && o.maxCap > 0 ? Math.floor(o.maxCap) : null, leadMs: Math.min(SNIPE_LEAD_MAX_MS, Math.max(3000, o.leadMs)),
    // Mode boucle : target 0 = « en continu » (sans limite de cartes gagnées ; budget du jour toujours appliqué).
    target: o.mode === "loop" ? Math.max(0, Math.floor(Number(o.target) || 0)) : 1, wins: 0, direct: o.direct === true, source: o.source || "panel", tried: [], endAt: a.endAt,
    status: "active", result: "", lastBid: null, createdAt: new Date().toISOString(), until: Date.now() + SNIPE_SEARCH_DAYS * 86400000 };
  if (sn.maxPct) {
    sn.max = await effectiveMax(tabId, sn);
    if (!sn.max) return { error: "Prix moyen inconnu (aucune vente) : indiquez un max en W" };
  }
  // Une seule enchère auto par enchère du site : l'ancienne est remplacée (sinon deux surveillances misent en même temps — constaté le 01/12).
  const replaced = (await get("snipes", [])).filter((x) => x.status === "active" && x.auctionId === a.id);
  for (const x of replaced) { await chrome.alarms.clear(SNIPE_PREFIX + x.id); directRuns.delete(x.id); }
  const st0 = await state();
  if (replaced.length && st0.snipeTabId) for (const x of replaced) chrome.tabs.sendMessage(st0.snipeTabId, { type: "wma-snipe-stop", sid: x.id }).catch(() => {});
  await mutate("snipes", [], (list) => [...list.map((x) => (replaced.some((r) => r.id === x.id) ? { ...x, status: "stopped", result: "remplacée" } : x))
    .filter((x) => x.status === "active" || Date.now() - new Date(x.createdAt).getTime() < 30 * 86400000), sn]);
  const maxTxt = sn.maxPct ? `max ${sn.maxPct} % du prix moyen${sn.maxCap ? ` plafonné à ${sn.maxCap} W` : ""} (${sn.max} W)` : `max ${sn.max} W`;
  await log("info", `Enchère auto programmée${sn.source === "wish" ? " (liste de souhaits)" : ""} : « ${sn.title} » [${sn.rarity}], ${maxTxt}, ${Math.round(sn.leadMs / 1000)} s avant la fin, ${sn.mode === "loop" ? `en boucle (${sn.target > 0 ? `${sn.target} à gagner` : "en continu"})` : "cette enchère"}${sn.direct ? ", sans onglet" : ""}`);
  await scheduleSnipe(sn);
  return { ok: true, id: sn.id, max: sn.max };
}
/**
 * Budget quotidien des enchères auto (réglage snipeBudget). Vérification ET réservation sous un même verrou : la mise
 * à venir est inscrite tout de suite comme « lastBid » de l'enchère auto, si bien que deux mises simultanées ne peuvent
 * pas passer toutes les deux sous le budget (relecture indépendante du 01/12). Une mise refusée par le site reste
 * réservée jusqu'à la fin de l'enchère (prudent).
 */
function snipeBudgetOk(sid, amount) {
  return withLock("snipes", async () => {
    const [st, spend, list] = [await settings(), await get("snipeSpend", []), await get("snipes", [])];
    const sn = list.find((x) => x.id === sid);
    // 0.60.0 (décision du 20/12) : une enchère décidée dans HubMasters (maximum par carte + mot de passe du hub) ne compte
    // pas dans le budget quotidien ; celui-ci reste pour les achats décidés dans l'extension (liste de souhaits sans hub).
    const r = sn && /^hub/.test(sn.source || "") ? { ok: true, committed: 0 } : budgetAllows(Number(st.snipeBudget) || 0, spend, list, sid, amount);
    if (r.ok && sn) await set({ snipes: list.map((x) => (x.id === sid ? { ...x, lastBid: { amount, at: new Date().toISOString(), auctionId: x.auctionId } } : x)) });
    return r;
  });
}
async function snipeCancel(id) {
  const sn = await patchSnipe(String(id), (x) => (x.status === "active" ? { status: "stopped", result: "annulée" } : {}));
  await chrome.alarms.clear(SNIPE_PREFIX + id);
  directRuns.delete(String(id));
  chrome.storage.session.remove(`beat:${id}`).catch(() => {});   // 0.77.0 : signal de vie oublié (clés qui s'accumulaient)
  const st = await state();
  if (st.snipeTabId) chrome.tabs.sendMessage(st.snipeTabId, { type: "wma-snipe-stop", sid: id }).catch(() => {});
  if (sn) await log("info", `Enchère auto annulée : « ${sn.title} » [${sn.rarity}]`);
  await closeSnipeTabIfIdle();
  return { ok: true };
}
// --- Mode « sans onglet » (0.9.2, essai demandé le 01/12) : la surveillance et la mise partent du service worker,
// sans onglet d'appui. Mêmes requêtes que l'onglet (GET /api/marketplace/{id}, POST …/bid), cookies du site.
// Le service worker reste éveillé tant qu'il appelle les API de l'extension (signal de vie au moins toutes les 20 s).
const directRuns = new Map();
// --- Mise par clic sur « Miser » (11/12) : la surveillance reste par requête (lecture seule) ; seule la mise passe
// par la page de l'enchère, ouverte en arrière-plan ~30 s avant, comme une mise à la main. Choisie d'office et pour de bon
// à la 1re vérification demandée sur une mise par requête (pas de retour aux requêtes, sauf choix de l'utilisateur).
const bidTabs = new Map();   // sid → tabId de la page de l'enchère
const snipeEnding = new Set(); // « sid|auctionId » dont la fin est en cours de traitement
async function bidTab(o) {
  const url = `${SITE}/marketplace/${o.auctionId}`;
  const known = bidTabs.get(o.sid);
  if (known) { const t = await chrome.tabs.get(known).catch(() => null); if (t && (t.url || t.pendingUrl || "").startsWith(url)) return t.id; }
  const t = await chrome.tabs.create({ url, active: false });
  bidTabs.set(o.sid, t.id);
  await waitComplete(t.id);
  await chrome.tabs.update(t.id, { autoDiscardable: false }).catch(() => {});
  return t.id;
}
function closeBidTab(sid) { const id = bidTabs.get(sid); bidTabs.delete(sid); if (id) chrome.tabs.remove(id).catch(() => {}); }
async function bidByClick(o, amount, myId) {
  const tabId = await bidTab(o);
  try { await chrome.tabs.sendMessage(await realTab(tabId), { type: "wma-ping" }); }
  catch (_e) { await chrome.scripting.executeScript({ target: { tabId: await realTab(tabId) }, files: ["content.js"] }); }
  return Promise.race([chrome.tabs.sendMessage(await realTab(tabId), { type: "wma-bid-click", auctionId: o.auctionId, amount, myId }),
    sleep(60000).then(() => ({ ok: false, message: "pas de réponse de la page" }))]);
}
/** Vérification sur une mise par requête : CETTE enchère passe pour de bon au clic (clickAuction, gardé si l'extension
 *  redémarre) ; les autres enchères auto, simultanées ou suivantes (mode boucle), restent en requête. */
async function switchToClickBids(sid, auctionId) {
  const sn = await patchSnipe(sid, (x) => (x.clickAuction === auctionId ? {} : { clickAuction: auctionId }));
  if (sn) await log("warn", `Enchère auto « ${sn.title} » [${sn.rarity}] : mise par requête refusée (vérification du site) → mises de CETTE enchère par le bouton « Miser » du site ; les autres enchères auto restent par requête`);
}
// 0.77.0 (revue 23/12) : réglage « mise par clic » relu au plus toutes les 10 s par surveillance (avant : 2 lectures des
// réglages à chaque tour de la boucle, jusqu'à toutes les 1,5 s près de la fin).
const clickMode = async (o) => {
  if (o.click) return true;
  if (!o.clickAt || Date.now() - o.clickAt > 10000) { o.clickSet = bidsByClick({}, await settings()); o.clickAt = Date.now(); }
  return o.clickSet;
};
async function directStart(sn) {
  const o = { sid: sn.id, auctionId: sn.auctionId, max: sn.max, leadMs: sn.leadMs, myId: await checkMyId(), click: sn.clickAuction === sn.auctionId };
  directRuns.set(o.sid, o);
  await chrome.storage.session.set({ [`beat:${sn.id}`]: Date.now() });
  await chrome.alarms.create(SNIPE_WATCH, { periodInMinutes: 0.5 });
  await log("info", `Enchère auto « ${sn.title} » [${sn.rarity}] : surveillance démarrée sans onglet (fin prévue ${new Date(sn.endAt).toLocaleTimeString("fr-FR")})`);
  directRun(o);
}
async function directRun(o) {
  const ev = (kind, extra = {}) => onSnipeEvent({ sid: o.sid, auctionId: o.auctionId, kind, ...extra }).catch(() => {});
  const H = { Accept: "application/json" };
  let myId = o.myId, skew = 0, bids = 0, errors = 0;
  // 0.27.2 : échecs de lecture de l'enchère comptés à part (remis à 0 à chaque lecture réussie) et notés au Journal ;
  // près de la fin, délai de requête court et nouvel essai rapide (avant : 15 s + 3 s, sans trace → mise ratée).
  let pollErrors = 0, knownEnd = 0;
  // Attente longue (page de mise, clic) : signal de vie toutes les 15 s, sinon le chien de garde (45 s) lancerait une 2e surveillance.
  const alive = async (p) => { const t = setInterval(() => { ev("beat"); }, 15000); try { return await p; } finally { clearInterval(t); } };
  const nearEnd = () => knownEnd > 0 && knownEnd - (Date.now() + skew) < o.leadMs + 15000;
  const pollFail = async (why) => {
    pollErrors += 1;
    await ev("beat");                               // toujours vivante : pas de relance par le chien de garde pendant les essais
    if (pollErrors === 1 || pollErrors % 5 === 0) await ev("poll-error", { message: `${why}${pollErrors > 1 ? `, ${pollErrors} échecs de suite` : ""}` });
    if (pollErrors > (nearEnd() ? 40 : 8)) { await ev("error", { message: `lecture de l'enchère impossible (${why}, sans onglet)` }); return false; }
    await sleep(nearEnd() ? 700 : 3000);
    return true;
  };
  try {
    const stopAt = Date.now() + o.leadMs + SNIPE_WAKE_MS + 30 * 60000;   // fin prévue + 30 min de prolongations au plus
    while (Date.now() < stopAt) {
      if (directRuns.get(o.sid) !== o) return;
      const t0 = Date.now();
      let r;
      const tmo = nearEnd() ? 4000 : 15000;
      await siteSlot("critical");   // compté, jamais retardé (0.51.0)
      try { r = await fetch(`${SITE}/api/marketplace/${o.auctionId}`, { credentials: "include", headers: H, cache: "no-store", signal: AbortSignal.timeout(tmo) }); }
      catch (e) { if (!(await pollFail(e && e.name === "TimeoutError" ? `pas de réponse en ${tmo / 1000} s` : "site injoignable"))) return; continue; }
      const sd = Date.parse(r.headers.get("date") || "");
      if (!Number.isNaN(sd)) skew = sd + 500 - (t0 + Date.now()) / 2;
      if (!r.ok) { if (!(await pollFail(`HTTP ${r.status}`))) return; continue; }
      let a;
      try { a = ((await r.json()) || {}).auction; } catch (_e) { if (!(await pollFail("réponse illisible"))) return; continue; }
      if (!a) return ev("error", { message: "Enchère introuvable" });
      pollErrors = 0;
      knownEnd = new Date(a.end_at).getTime() || knownEnd;
      const now = Date.now() + skew;
      const d = snipeDecision(a, myId, o.max, o.leadMs, now);
      const left = new Date(a.end_at).getTime() - now;
      // 0.77.0 (revue 23/12) : signal de vie sans attente (il lit et écrit le stockage, qui peut être occupé par une grosse
      // écriture) : la décision et la mise ne l'attendent plus.
      ev("beat", { endAt: a.end_at });
      if (d.action === "ended") return ev("ended", { won: d.won, price: d.price, bids, myId });
      if (d.action === "own") return ev("error", { message: "C'est votre propre enchère" });
      if (d.action === "over-max") return ev("over-max", { needed: d.needed, bids });
      if (d.action !== "ended" && left < o.leadMs + 30000 && (await clickMode(o))) await alive(bidTab(o)).catch(() => {});   // page prête avant la mise
      if (d.action === "wait") { await sleep(Math.min(d.inMs, 20000)); continue; }
      if (d.action === "lead") { await sleep(left > 60000 ? 20000 : left > 15000 ? 5000 : Math.max(1500, Math.min(3000, left + 1500))); continue; }
      if (directRuns.get(o.sid) !== o) return;                       // remplacée ou annulée pendant la relecture : pas de mise
      const bud = await snipeBudgetOk(o.sid, d.amount);
      if (!bud.ok) return ev("budget", { needed: d.amount, committed: bud.committed });
      if (await clickMode(o)) {
        const c = await alive(bidByClick(o, d.amount, myId)).catch((e) => ({ ok: false, message: String(e && e.message || e) }));
        if (c && c.ok) {
          bids += 1; errors = 0;
          if (!myId) myId = await checkMyId();   // identifiant lu dans la session du site, jamais déduit d'un clic
          await ev("bid", { amount: d.amount, balance: null, myId, how: "clic" });
          await sleep(1500);
          continue;
        }
        if (c && c.verification) return ev("error", { message: "vérification du site non validée 6 s après le clic sur « Miser » : enchère abandonnée (à faire vous-même sur le site)" });
        await ev("bid-error", { amount: d.amount, message: `clic sur « Miser » : ${(c && c.message) || "échec"}` });
        if (++errors > 3) return ev("error", { message: `clic sur « Miser » impossible (${(c && c.message) || "échec"})` });
        await sleep(700);
        continue;
      }
      let b;
      await siteSlot("critical");
      try { b = await fetch(`${SITE}/api/marketplace/${o.auctionId}/bid`, { method: "POST", credentials: "include", headers: { ...H, "Content-Type": "application/json" }, body: JSON.stringify({ amount: d.amount }), signal: AbortSignal.timeout(15000) }); }
      catch (_e) { if (++errors > 4) return ev("error", { message: "site injoignable (sans onglet)" }); await sleep(1500); continue; }   // issue inconnue : on relit l'enchère (réservation gardée)
      let j = null; try { j = await b.json(); } catch (_e) { /* non JSON */ }
      if (b.ok) {
        bids += 1; errors = 0;
        if (!myId) {
          let chk = null;
          await siteSlot("critical");
          try { chk = ((await (await fetch(`${SITE}/api/marketplace/${o.auctionId}`, { credentials: "include", headers: H, cache: "no-store", signal: AbortSignal.timeout(15000) })).json()) || {}).auction; } catch (_e) { /* inconnu : arrêt ci-dessous */ }
          const me = await checkMyId();   // identifiant lu dans la session du site d'abord (revue tierce du 13/12)
          if (me) myId = me;
          else if (chk && Number(chk.current_bid) === d.amount && chk.current_bidder_id) myId = chk.current_bidder_id;
          else { await ev("bid", { amount: d.amount, balance: j && j.bidder_balance }); return ev("error", { message: "Identifiant du compte inconnu : surveillance arrêtée après la mise" }); }
        }
        await ev("bid", { amount: d.amount, balance: j && typeof j.bidder_balance === "number" ? j.bidder_balance : null, myId });
        await sleep(1500);
      } else {
        const msg = `${(j && (j.error || j.message)) || "réponse " + b.status} (HTTP ${b.status}, sans onglet)`;
        if (isVerificationResponse(j, msg)) {          // vérification : passage définitif à la mise par clic, puis même mise par la page
          o.click = true;
          await switchToClickBids(o.sid, o.auctionId);
          continue;                                    // relecture de l'enchère, puis mise par clic (réservation du budget gardée)
        }
        await ev("bid-error", { amount: d.amount, message: String(msg).slice(0, 200) });
        if (b.status === 401 || b.status === 403 || /solde|balance|insuffisant/i.test(msg) || ++errors > 3) return ev("error", { message: String(msg).slice(0, 200) });
        await sleep(700);
      }
    }
    ev("error", { message: "Surveillance trop longue, arrêt" });
  } catch (e) { ev("error", { message: `${String(e && e.message || e).slice(0, 160)} (sans onglet)` }); }
  finally {
    // Surveillance remplacée (chien de garde, nouvelle programmation) : la page de mise appartient à la nouvelle → laissée ouverte.
    const mine = directRuns.get(o.sid) === o;
    if (mine) directRuns.delete(o.sid);
    if (mine || !directRuns.has(o.sid)) closeBidTab(o.sid);
  }
}

/** Chien de garde (toutes les 30 s pendant une surveillance) : signal absent depuis 45 s → onglet relancé (recréé s'il a été fermé). */
async function snipeWatch() {
  const now = Date.now();
  const live = (await get("snipes", [])).filter((x) => x.status === "active" && x.auctionId && x.endAt
    && new Date(x.endAt).getTime() - x.leadMs - SNIPE_WAKE_MS <= now);
  if (!live.length) { await chrome.alarms.clear(SNIPE_WATCH); return; }
  const beats = await chrome.storage.session.get(live.map((x) => `beat:${x.id}`));
  for (const sn of live) {
    if (now - (beats[`beat:${sn.id}`] || 0) <= SNIPE_BEAT_MAX_MS) continue;
    await log("warn", `Enchère auto « ${sn.title} » [${sn.rarity}] : surveillance interrompue (onglet d'appui fermé ou en veille ?), relance`);
    await runSnipe(sn.id);
  }
}
async function onSnipeEvent(m) {
  if (m.kind === "beat") {                         // signal de vie (+ fin réelle, prolongations comprises)
    await chrome.storage.session.set({ [`beat:${m.sid}`]: Date.now() });
    if (typeof m.endAt === "string") {
      const sn0 = (await get("snipes", [])).find((x) => x.id === m.sid);
      // 0.77.0 (validation 23/12) : condition revérifiée sous le verrou — le signal de vie n'est plus attendu par la surveillance
      // (revue 23/12) : traité en parallèle de « ended », il ne doit jamais remettre l'heure de fin de l'enchère finie sur
      // l'enchère auto passée à la suivante (mode boucle : auctionId / endAt remis à null).
      if (sn0 && sn0.status === "active" && sn0.auctionId === m.auctionId && sn0.endAt !== m.endAt)
        await patchSnipe(sn0.id, (x) => (x.status === "active" && x.auctionId === m.auctionId ? { endAt: m.endAt } : {}));
    }
    return;
  }
  const sn = (await get("snipes", [])).find((x) => x.id === m.sid);
  if (!sn || sn.status !== "active" || sn.auctionId !== m.auctionId) return;
  if (m.myId && typeof m.myId === "string") { const k = await get("myUserId", null); if (!k) await set({ myUserId: m.myId }); }
  const name = `« ${sn.title} » [${sn.rarity}]`;
  if (m.kind === "bid") {
    await patchSnipe(sn.id, () => ({ lastBid: { amount: m.amount, at: new Date().toISOString(), auctionId: sn.auctionId } }));
    return log("info", `Enchère auto ${name} : mise de ${m.amount} W${m.how === "clic" ? " (clic sur « Miser »)" : ""}${m.balance != null ? ` (solde ${m.balance} W)` : ""}`);
  }
  // Mode onglet (ancien) déjà relayé par une surveillance sans onglet en mode clic : ses derniers messages sont ignorés.
  if (m.src === "tab" && directRuns.has(sn.id)) return;
  if (m.kind === "poll-error") return log("warn", `Enchère auto ${name} : lecture de l'enchère ratée (${m.message}), nouvel essai`);
  if (m.kind === "bid-error") {
    await log("warn", `Enchère auto ${name} : mise de ${m.amount} W refusée (${m.message})`);
    if (m.src === "tab" && isVerificationResponse(null, m.message)) {   // cette enchère continue sans onglet, par clic
      const st = await state();
      if (st.snipeTabId) chrome.tabs.sendMessage(st.snipeTabId, { type: "wma-snipe-stop", sid: sn.id }).catch(() => {});
      await switchToClickBids(sn.id, sn.auctionId);
      const next = (await get("snipes", [])).find((x) => x.id === sn.id);
      if (next && next.status === "active") await directStart(next);
    }
    return;
  }
  // Fin de cette enchère pour nous : gagnée, perdue, dépassement du max, ou erreur. Traitée UNE fois par enchère
  // (revue tierce du 13/12 : deux surveillances pouvaient compter deux fois le prix dans le budget et relancer deux recherches).
  const endKey = `${sn.id}|${sn.auctionId}`;
  if (snipeEnding.has(endKey)) return;
  snipeEnding.add(endKey);
  setTimeout(() => snipeEnding.delete(endKey), 120000);
  const won = m.kind === "ended" && m.won;
  if (m.kind === "ended") await log("info", won ? `Enchère auto ${name} : GAGNÉE pour ${m.price} W` : `Enchère auto ${name} : perdue${m.price != null ? ` (adjugée ${m.price} W)` : ""}`);
  if (m.kind === "over-max") await log("info", `Enchère auto ${name} : mise nécessaire ${m.needed} W > max ${sn.max} W, abandon de cette enchère`);
  if (m.kind === "budget") await log("warn", `Enchère auto ${name} : budget du jour atteint (${m.committed} W déjà engagés, mise de ${m.needed} W refusée), abandon de cette enchère`);
  if (won && m.price != null) await mutate("snipeSpend", [], (l) => [...l, { at: new Date().toISOString(), amount: Number(m.price) || 0, sid: sn.id, title: sn.title }].slice(-500));
  if (m.kind === "error") await log("warn", `Enchère auto ${name} : ${m.message}`);
  const wins = (sn.wins || 0) + (won ? 1 : 0);
  // Issue connue (fin, max dépassé = surenchéri, budget) : la dernière mise ne compte plus dans le budget du jour
  // (gagnée → comptée dans snipeSpend). Erreur : issue inconnue, la mise reste comptée.
  const settle = (x) => (m.kind !== "error" && x.lastBid ? { lastBid: { ...x.lastBid, settled: true } } : {});
  if (m.kind === "error" || sn.mode === "single" || (sn.target > 0 && wins >= sn.target)) {
    await patchSnipe(sn.id, (x) => ({ ...settle(x), wins, status: m.kind === "error" ? "error" : "done",
      result: m.kind === "error" ? m.message : won ? `gagnée ${m.price} W` : m.kind === "over-max" ? `max dépassé (${m.needed} W)` : m.kind === "budget" ? "budget du jour atteint" : `perdue${m.price != null ? ` (${m.price} W)` : ""}` }));
    if (won) refreshAuctions(true).catch(() => {});
    chrome.storage.session.remove(`beat:${sn.id}`).catch(() => {});   // 0.77.0 (revue 23/12) : signal de vie d'une enchère finie oublié
    return closeSnipeTabIfIdle();
  }
  await patchSnipe(sn.id, (x) => ({ ...settle(x), wins, tried: [...(x.tried || []), x.auctionId].slice(-200), auctionId: null, endAt: null }));
  return snipeSearch(sn.id);
}

/**
 * Mise à jour automatique (demande du 03/12) : l'extension est chargée depuis un dossier (mode développeur) ; si la
 * version du dossier (manifest.json sur le disque) diffère de la version chargée, elle se recharge d'elle-même, mais
 * seulement PENDANT la pause de nuit (ou, sans pause de nuit, entre 3 h et 5 h), et jamais en pleine action (ouverture
 * de paquets, réclamation, enchère auto proche de sa fin). Toutes les sessions Chrome qui utilisent ce dossier se
 * mettent ainsi à jour chacune pendant sa propre nuit.
 */
/** Version du dossier (manifest.json sur le disque) si elle diffère de la version chargée, sinon null. */
async function diskVersionIfNewer() {
  let disk = null;
  try { disk = await (await fetch(chrome.runtime.getURL("manifest.json"), { cache: "no-store" })).json(); } catch (_e) { return null; }
  return disk && disk.version && disk.version !== chrome.runtime.getManifest().version ? disk.version : null;
}
/**
 * 0.76.0 : thème des fêtes du site changé depuis HubMasters → onglets du site rechargés UNE fois (le site lit la valeur au
 * chargement), seulement si rien n'est en cours (ouverture, tâche, défausse, enchère auto proche, relecture des enchères) et
 * hors pause de nuit (un rechargement = des requêtes au site). Sinon : au contact suivant avec le hub (1 min).
 */
async function holidayReloadMaybe() {
  const s = await state(), due = s.holidayReload, day = localDay(new Date());
  if (!due || Date.now() < due) return;
  if (auctionsBusy || !(await idleForReload()) || await nightPauseNow()) return;
  const n = s.holidayReloads && s.holidayReloads.day === day ? s.holidayReloads.n : 0;
  if (n >= 3) { await patchState({ holidayReload: null }); await log("warn", "Thème des fêtes : déjà 3 rechargements aujourd'hui, plus de rechargement (le site a peut-être changé)"); return; }
  await patchState({ holidayReload: null, holidayReloads: { day, n: n + 1 } });
  await reloadSiteTabs();
  await log("info", `Thème des fêtes du site ${(await get("siteHoliday", null)) === "off" ? "désactivé" : "réactivé"} (HubMasters) : onglets du site rechargés`);
}
/** Rien en cours qui serait coupé par un rechargement (ouverture, réclamation, tâche, défausse, enchère auto proche). */
async function idleForReload() {
  const s = await state(), now = Date.now();
  if ((s.running && now - s.running < STALE_MS) || claimActive || directRuns.size) return false;   // action en cours : plus tard
  if (jobActive || discardActive || recapCurrent || importing) return false;   // tâche longue, défausse, demande du récap
  if (auctionsBusy) return false;   // 0.77.0 (revue 23/12) : relecture des enchères / mise en vente en cours (comme stopReadiness)
  const snipes = await get("snipes", []);
  return !snipes.some((x) => x.status === "active" && x.endAt && Math.abs(Date.parse(x.endAt) - now) < 20 * 60000);
}
async function selfReload(to, why) {
  const loaded = chrome.runtime.getManifest().version;
  await log("info", `${why} : ${loaded} → ${to}`);
  await patchState({ lastUpdate: { at: nowIso(), from: loaded, to } });
  await reloadExtension();   // journal (0.52.0), collection (0.77.0) et envois au hub en attente (0.78.0) gardés
}
async function nightUpdateCheck() {
  // 0.50.0 : avec HubMasters, la mise à jour est automatique et pilotée par le hub (session libre,
  // une à la fois). Cette mise à jour de nuit ne sert plus que de secours, quand le hub ne répond pas.
  const br = await get("recapBridge", null);
  if (br && br.ok) return;
  const to = await diskVersionIfNewer();
  if (!to) return;
  const st = await settings(), s = await state(), now = Date.now(), np = s.nightPlan;
  const inNight = st.nightPause !== false && st.autoOpen && np && now >= np.start + 10 * 60000 && now < np.end - 30 * 60000;
  const h = new Date().getHours();
  const fallback = !(st.nightPause !== false && st.autoOpen && np) && h >= 3 && h < 5;
  if (!inNight && !fallback) return;
  if (!(await idleForReload())) return;
  await selfReload(to, "Mise à jour automatique pendant la nuit");
}

// ----------------------------------------------------------------------------- pont « WikiMasters Récap » (0.29.0)
/** Prix partagés par le récap (relevés par un autre compte : le prix du marché est le même pour tous). Une entrée
 * n'est écrite que si elle est valide et plus récente que celle de ce compte. Renvoie le nombre d'entrées écrites. */
async function importSharedPrices(share) {
  const entries = Object.entries(share && typeof share === "object" ? share : {}).filter(([k, v]) => sharedPriceOk(k, v)).slice(0, 60000);
  if (!entries.length) return 0;
  const known = await db.getMany("prices", entries.map(([k]) => k));
  const newer = entries.filter(([k, v]) => !known[k] || !(known[k].fetchedAt >= v.fetchedAt))
    .map(([k, v]) => [k, { avg: v.avg, count: v.count, total: v.total, spanWeeks: v.spanWeeks, min: v.min, max: v.max, period: v.period, fetchedAt: v.fetchedAt }]);
  if (newer.length) { await db.putMany("prices", newer); await bump("prices"); }
  return newer.length;
}
/** État du pont (diagnostic, lu sur le disque par le récap) : écrit seulement quand il change. */
let recapLast = null;
async function recapStatus(ok, error) {
  const k = `${ok}|${error}`;
  if (k === recapLast) return;
  recapLast = k;
  await set({ recapBridge: { ok, error: error.slice(0, 200), at: Date.now() } });
}
let recapCurrent = null;   // demande du récap en cours dans CE service worker (pour l'annulation depuis le récap)
let recapWhoAt = 0;
// ------------------------------------------------------------------ alertes légendaires (0.38.0, demande du 18/12)
const ALERT_PERIOD_MIN = 0.75;   // 45 s : la liste du marché du site change au plus toutes les ~40 s (mesure du 18/12)
/**
 * Règle « prix suspect » de la vente en boucle : celle de HubMasters quand il répond, sinon (autre PC, hub arrêté)
 * celle calculée ici sur les prix de ce compte, refaite au plus une fois par jour. Jamais bloquant.
 */
async function suspectRuleNow() {
  const hub = await get("suspectRule", null), br = await get("recapBridge", null);
  if (hub && br && br.ok) return hub;
  const loc = await get("suspectRuleLocal", null);
  if (loc && Date.now() - loc.at < 86400000) return loc.rule;
  try {
    const rule = suspectRuleFrom(await db.getAll("prices"));
    await set({ suspectRuleLocal: { at: Date.now(), rule } });
    return rule;
  } catch (_e) { return hub || (loc && loc.rule) || null; }
}
async function syncAlertAlarm(cfg) {
  const has = await chrome.alarms.get(ALERT_ALARM);
  if (cfg && cfg.enabled && !has) await chrome.alarms.create(ALERT_ALARM, { periodInMinutes: ALERT_PERIOD_MIN, delayInMinutes: 0.1 });
  if (!(cfg && cfg.enabled) && has) await chrome.alarms.clear(ALERT_ALARM);
}
let alertBusy = false;
/**
 * Lecture des 50 dernières légendaires mises en vente (GET /api/marketplace?rarity=L, sans onglet, cookies du site),
 * 2 pages de plus seulement si les 50 sont toutes nouvelles. Ventes qui correspondent aux cartes suivies → HubMasters.
 * Vérification demandée par le site : arrêt 15 min (jamais de contournement), noté au Journal.
 */
async function alertTick() {
  if (alertBusy) return;
  const cfg = await get("alertCfg", null);
  if (!cfg || !cfg.enabled) { await syncAlertAlarm(cfg); return; }
  const until = (await get("alertPauseUntil", 0)) || 0;
  if (Date.now() < until) return;
  // 0.49.2 (demande du 19/12) : les alertes du marché continuent pendant la pause de nuit (comme les achats de la liste
  // de souhaits) ; seules les autres lectures de fond pour HubMasters s'arrêtent.
  // 0.43.0 (relecture du 19/12) : pas de lecture du marché pendant une pause pour vérification du site, ni quand
  // HubMasters ne répond plus depuis 10 min (les alertes ne s'affichent que dans le hub).
  const s0 = await state();
  if (s0.paused && /v[ée]rification|fenêtre du site/i.test(s0.pauseReason || "")) return;
  const br = await get("recapBridge", null);
  if (br && br.ok === false && Date.now() - (br.at || 0) > 10 * 60000) return;
  alertBusy = true;
  const st = { checks: 0, error: null, fresh: 0 };
  try {
    const seenL = await get("alertSeen", []);
    const seen = new Set(seenL);
    const first = !seenL.length;
    const fresh = [];
    for (let page = 1; page <= 3; page++) {
      await siteSlot("high");   // 0.51.0 : alertes = priorité haute (peuvent utiliser la réserve du compte)
      const r = await fetch(`${SITE}/api/marketplace?page=${page}&limit=50&sort=recent&rarity=L`, { credentials: "include", headers: { Accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(20000) });
      st.checks += 1;
      // Comptée dans le même compteur que les prix (limite du site ~30 requêtes/min) : une tâche de prix en tient compte.
      let j = null;
      try { j = await r.json(); } catch (_e) { /* réponse non JSON */ }
      await siteLimitSeen({ status: r.status, json: j });   // 0.77.0 : 429 / limite → tout le compte attend 65 s
      if (isVerificationResponse(j) || r.status === 403 || r.status === 429) {
        await set({ alertPauseUntil: Date.now() + 15 * 60000 });
        st.error = r.status === 429 ? "limite de requêtes du site : pause 15 min" : "vérification demandée par le site : pause 15 min";
        await log("warn", `Alertes légendaires : ${st.error}`);
        break;
      }
      if (!r.ok || !j) { st.error = `marché : HTTP ${r.status}`; break; }
      const list = Array.isArray(j.auctions) ? j.auctions : [];
      const news = list.filter((a) => a && a.id && !seen.has(a.id));
      fresh.push(...news);
      if (first || news.length < list.length || !j.hasMore) break;   // la suite est déjà connue
    }
    const hits = matchAlerts(fresh, cfg.rules, cfg.excludes || []).map(({ auction: a, rule }) => ({ auctionId: a.id, title: (a.card && a.card.wikipedia_title) || "", rarity: a.snapshot_rarity || "L",
      shiny: !!a.is_shiny, base: a.listing_base_amount ?? a.base_amount ?? null, currentBid: a.current_bid ?? null, endAt: a.end_at || "", createdAt: a.created_at || "",
      seller: (a.seller && a.seller.username) || "", rule }));
    st.fresh = fresh.length;
    // Liste des cartes suivies changée pendant la lecture (le hub a remis alertSeen à zéro) : rien n'est écrit, la
    // lecture suivante recompare tout avec la nouvelle liste.
    const cfgNow = await get("alertCfg", null);
    const changed = !cfgNow || cfgNow.rev !== cfg.rev;
    // 0.52.0 (écritures SSD) : 600 identifiants suffisent (~20 min de ventes de L ; seules les 3 premières pages, soit
    // 150 ventes, sont relues) ; avant 3 000 (114 Ko réécrits toutes les 45 s sur le compte qui surveille).
    if (fresh.length && !changed) await set({ alertSeen: [...seenL, ...fresh.map((a) => a.id)].slice(-600) });
    for (const h of hits.slice(0, 5)) await log("info", `Alerte : « ${h.title} » ${h.shiny ? "L+" : "L"} en vente (${h.rule})`);
    // 0.77.0 (revue 23/12) : diagnostic écrit seulement s'il change (vente trouvée, erreur) ou toutes les 10 min ; avant, à
    // chaque lecture (45 s), comme « alertPending » ci-dessous même vide.
    const last0 = await get("alertLast", null);
    if (hits.length || st.error || !last0 || last0.error || Date.now() - (last0.at || 0) > 10 * 60000)
      await set({ alertLast: { at: Date.now(), checks: st.checks, hits: hits.length, error: st.error } });
    // Ventes en attente d'envoi (hub injoignable au dernier passage) : renvoyées jusqu'à réception (0.43.0).
    const pending0 = await get("alertPending", []);
    const pending = [...pending0, ...hits].filter((h, i, a) => a.findIndex((x) => x.auctionId === h.auctionId) === i).slice(-200);
    const uid = await get("myUserId", null);
    let sent = false;
    if (uid) {
      try {
        const r = await fetch(`${RECAP_URL}/api/bridge/alerts`, { method: "POST", cache: "no-store", headers: { "Content-Type": "application/json", "X-WMR": "1" },
          body: JSON.stringify({ uid, hits: pending, status: { checks: st.checks, fresh: st.fresh, error: st.error, lastCheck: Date.now() } }), signal: AbortSignal.timeout(10000) });
        sent = r.ok && ((await r.json().catch(() => ({}))).ok === true);
      } catch (_e) { /* hub injoignable : gardées pour le passage suivant */ }
    }
    if (pending0.length || (!sent && pending.length)) await set({ alertPending: sent ? [] : pending });
    if (changed) setTimeout(() => alertTick().catch(() => {}), 1000);
  } catch (e) {
    await set({ alertLast: { at: Date.now(), checks: st.checks, hits: 0, error: String((e && e.message) || e).slice(0, 200) } });
  } finally { alertBusy = false; }
}

/**
 * Solde de W pour HubMasters (0.45.0, choix du compte qui achète une alerte) : relu au plus toutes les 10 min
 * (GET /api/wikibidous, sans onglet, compté avec les prix), jamais pendant une pause pour vérification du site.
 */
async function balanceForHub() {
  const cur = await get("balanceNow", null);
  // 0.61.0 : solde relu toutes les 10 min seulement sur un compte acheteur ; ailleurs au plus toutes les 6 h.
  // 0.74.0 (choix du 22/12) : compte donneur d'un échange automatique → toutes les 30 min (réglage envoyé par le hub)
  const donorMin = Number(await get("balEveryMin", 0)) || 0;
  const every = (await get("hubRole", "buyer")) === "numbered" ? (donorMin > 0 ? donorMin * 60000 : 6 * 3600000) : 10 * 60000;
  if (cur && Date.now() - cur.at < every) return cur;
  if (await nightPauseNow()) return cur;
  const s0 = await state();
  if (s0.paused && /v[ée]rification|fenêtre du site/i.test(s0.pauseReason || "")) return cur;
  await siteSlot("low");
  const r = await fetch(`${SITE}/api/wikibidous`, { credentials: "include", headers: { Accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => null);
  await siteLimitSeen({ status: r.status, json: j });   // 0.77.0
  if (!r.ok || !j || typeof j.balance !== "number") return cur;
  const v = { w: j.balance, at: Date.now() };
  await set({ balanceNow: v });
  return v;
}

/**
 * Pause de nuit en cours (0.49.1, demande du 19/12 : « pas de requête pendant la pause de la nuit ») : aucune lecture de
 * fond pour HubMasters (contacts, solde, contacts du compte, liste de souhaits) ; reprise à la fin. Exceptions voulues
 * (0.49.2) : alertes du marché et achats de la liste de souhaits (enchères auto) continuent.
 */
async function nightPauseNow() {
  return (await nightPauseEnd()) > 0;
}
/** Fin de la pause de nuit en cours (horodatage), 0 hors pause. */
async function nightPauseEnd() {
  const st = await settings();
  if (st.nightPause === false) return 0;
  const np = (await state()).nightPlan, now = Date.now();
  return np && now >= np.start && now < np.end ? np.end : 0;
}
/** Liste de souhaits de référence pour l'étiquetage (null si inactive ou sans étiquette de collection sur ce compte). */
async function wishSpec(st) {
  const w = await get("wishRef", null);
  const tag = ruleTagOf(st);
  return w && w.enabled && tag && (w.keys || []).length ? { keys: new Set(w.keys), tag, kw: w.kw || "souhait" } : null;
}
/** Ce compte est la source de la liste de souhaits de référence : relue sans onglet (50 par page) et envoyée au hub. */
let wishSending = false;
async function sendWishlistToHub() {
  if (wishSending || await nightPauseNow()) return;   // redemandée par le hub après la pause
  wishSending = true;
  try {
    const items = [];
    for (let page = 0; page < 200; page++) {
      await priceSlot();
      const r = await fetch(`${SITE}/api/cards?page=${page}&sort=rarity&wishlist=1`, { credentials: "include", headers: { Accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(30000) });
      const j = await r.json().catch(() => null);
      await siteLimitSeen({ status: r.status, json: j });   // 0.77.0
      if (isVerificationResponse(j) || !r.ok || !j) throw new Error(`HTTP ${r.status}`);
      const list = j.cards || [];
      for (const c of list) if (c && c.id) items.push({ cardId: c.id, title: c.wikipedia_title || "", rarity: c.rarity || "?" });
      if (list.length < 50) break;
      await sleep(PAGE_SPACING_MS);
    }
    await set({ wishlistCards: { at: Date.now(), items } });   // même liste que l'onglet Progression
    const uid = await get("myUserId", null);
    const r = await fetch(`${RECAP_URL}/api/bridge/wish`, { method: "POST", cache: "no-store", headers: { "Content-Type": "application/json", "X-WMR": "1" },
      body: JSON.stringify({ uid, items }), signal: AbortSignal.timeout(20000) });
    if (r.ok) await log("info", `Liste de souhaits envoyée à HubMasters : ${items.length} carte(s)`);
  } finally { wishSending = false; }
}
/** Titres déjà gardés (normalisés) si la règle est active dans HubMasters ; dernier état connu hors ligne. */
async function keptSet() {
  const k = await get("keptTitles", null);
  return new Set(k && k.enabled !== false ? k.titles || [] : []);
}
/** Pseudos des contacts de ce compte (GET /api/friends, 1 fois par jour) : HubMasters propose le compte qui peut lire un contact. */
async function friendsForHub() {
  const cur = await get("friendsNow", null);
  if (cur && Date.now() - cur.at < 86400000) return null;   // déjà envoyés aujourd'hui
  if (await nightPauseNow()) return null;
  const me = await get("myUserId", null);
  await siteSlot("low");
  const r = await fetch(`${SITE}/api/friends`, { credentials: "include", headers: { Accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => null);
  await siteLimitSeen({ status: r.status, json: j });   // 0.77.0
  if (!r.ok || !j || !Array.isArray(j.friendships)) return null;
  const names = j.friendships.filter((f) => f && f.status === "accepted").map((f) => (f.addressee_id === me ? f.requester : f.addressee)).map((u) => u && u.username).filter(Boolean).slice(0, 1000);
  await set({ friendsNow: { at: Date.now(), names } });
  return names;
}

// ------------------------------------------------------------------ cartes étiquetées des contacts (0.47.0 / 0.48.0)
// Collection d'un contact (GET /api/profile/{pseudo}/collection, 50 par page, triée par rareté puis plus récente d'abord ;
// le site ignore le filtre par étiquette). 0.48.0 (demande du 19/12) : HubMasters garde TOUT (cartes, repères, avancement)
// et envoie à chaque contact ce qu'il faut lire ; l'extension lit au plus 10 pages par minute, sans onglet, dans le même
// compteur que les prix, et renvoie aussitôt le résultat. 1re fois : tout ; ensuite seulement les nouvelles cartes
// (arrêt, rareté par rareté, dès qu'une carte déjà connue apparaît). Pause de 30 min si le site demande une vérification.
const CONTACT_PAGES_PER_TICK = 10;   // ≤ 10 requêtes / min
async function syncContactsAlarm(jobs) {
  const has = await chrome.alarms.get(CONTACTS_ALARM);
  if (jobs && jobs.length && !has) await chrome.alarms.create(CONTACTS_ALARM, { periodInMinutes: 1, delayInMinutes: 0.2 });
  if (!(jobs && jobs.length) && has) await chrome.alarms.clear(CONTACTS_ALARM);
}
let contactsBusy = false;
async function contactsTick() {
  if (contactsBusy) return;
  const cfg = await get("contactsCfg", null);
  const job = cfg && Array.isArray(cfg.jobs) ? cfg.jobs[0] : null;
  if (!job) { await syncContactsAlarm([]); return; }
  if (Date.now() < ((await get("contactsPauseUntil", 0)) || 0)) return;
  if (await nightPauseNow()) return;   // reprise où elle s'est arrêtée à la fin de la pause de nuit
  const s0 = await state();
  if (s0.paused && /v[ée]rification|fenêtre du site/i.test(s0.pauseReason || "")) return;
  contactsBusy = true;
  try {
    let { rIdx, page } = job;
    let extra = !!job.extra;   // 0.49.3 : page de sécurité en cours (lue sans repère)
    const items = [], newest = {};
    let pages = 0, stop = null, soft = false;
    while (pages < CONTACT_PAGES_PER_TICK && rIdx < SITE_RARITY_ORDER.length) {
      const r = SITE_RARITY_ORDER[rIdx];
      await priceSlot();
      // 0.48.2 : lecture complète SANS filtre (le site répond en ~0,2 s, déjà trié par rareté puis plus récente) ; le
      // filtre par rareté (~5 s pour une grande collection, d'où des 504) seulement pour les nouvelles cartes.
      const url = job.full ? `${SITE}/api/profile/${encodeURIComponent(job.u)}/collection?page=${page}`
        : `${SITE}/api/profile/${encodeURIComponent(job.u)}/collection?page=${page}&rarity=${r}`;
      const res = await fetch(url, { credentials: "include", headers: { Accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(30000) });
      pages += 1;
      const j = await res.json().catch(() => null);
      await siteLimitSeen({ status: res.status, json: j });   // 0.77.0 : 429 / limite → tout le compte attend 65 s
      // 0.72.1 (collection des comptes acheteurs par le pool) : noms des champs d'une page de profil, notés UNE fois (aucune donnée)
      if (j && Array.isArray(j.collection) && j.collection[0] && !(await get("profileFields", null))) {
        const x = j.collection[0];
        await set({ profileFields: { at: Date.now(), item: Object.keys(x).sort(), card: Object.keys(x.card || {}).sort(), page: Object.keys(j).sort() } });
      }
      if (isVerificationResponse(j) || res.status === 403 || res.status === 429) { stop = res.status === 429 ? "le site freine (429)" : "vérification demandée par le site"; break; }
      if (!res.ok || !j) { stop = `HTTP ${res.status}`; soft = res.status >= 500; break; }
      const pg = contactPage(j.collection, job.full || extra ? null : (job.marks || {})[r]);
      items.push(...pg.items);
      if (job.full) {   // plus récente de chaque rareté (la 1re vue : tri par rareté puis plus récente d'abord)
        for (const x of j.collection || []) { const rr = x && x.card && x.card.rarity; if (rr && x.obtained_at && !(newest[rr] >= x.obtained_at)) newest[rr] = String(x.obtained_at); }
        if (pg.end) rIdx = SITE_RARITY_ORDER.length; else page += 1;
      } else {
        if (page === 0 && pg.newest) newest[r] = pg.newest;
        // 0.49.3 (demande du 20/12) : une page de plus par rareté après la 1re carte connue (le hub ignore les doublons).
        const step = contactStep(pg, extra);
        extra = step.extra;
        if (step.next === "rarity") { rIdx += 1; page = 0; } else page += 1;
      }
      await sleep(PAGE_SPACING_MS);
    }
    const done = rIdx >= SITE_RARITY_ORDER.length;
    // Résultat envoyé même si la lecture s'est arrêtée (pages déjà lues gardées par le hub).
    const ok = pages > 0 && await postContact(job.u, { full: job.full, items, newest, cursor: { rIdx, page }, done: done && !stop });
    if (ok) {   // avancement local en attendant la prochaine consigne du hub (≤ 1 min)
      cfg.jobs = done && !stop ? cfg.jobs.slice(1) : [{ ...job, rIdx, page, extra }, ...cfg.jobs.slice(1)];
      await set({ contactsCfg: cfg });
      if (done && !stop) await log("info", `Cartes des contacts (${job.u}) : lecture ${job.full ? "complète" : "des nouvelles cartes"} terminée`);
    }
    if (stop) {
      // 0.48.1 : erreur passagère du site (5xx, ex. 504 trop lent) → nouvel essai dans 3 min, 30 min après 3 de suite ;
      // vérification ou 429 → 30 min.
      const n = soft ? ((await get("contactsSoftErrors", 0)) || 0) + 1 : 0;
      const wait = soft && n < 3 ? 3 : 30;
      await set({ contactsPauseUntil: Date.now() + wait * 60000, contactsSoftErrors: soft && n < 3 ? n : 0 });
      await log("warn", `Cartes des contacts (${job.u}) : ${stop} — pause de ${wait} min, la lecture reprendra où elle s'est arrêtée`);
    } else if (pages) await set({ contactsSoftErrors: 0 });
  } catch (e) {
    await log("warn", `Cartes des contacts : ${(e && e.message) || e}`);
  } finally { contactsBusy = false; }
}
async function postContact(username, payload) {
  const uid = await get("myUserId", null);
  if (!uid) return false;
  try {
    const r = await fetch(`${RECAP_URL}/api/bridge/contacts`, { method: "POST", cache: "no-store", headers: { "Content-Type": "application/json", "X-WMR": "1" },
      body: JSON.stringify({ uid, username, ...payload }), signal: AbortSignal.timeout(20000) });
    return r.ok && ((await r.json().catch(() => ({}))).ok === true);
  } catch (_e) { return false; }
}

async function recapPoll() {
  if (importing) return;
  let uid = await get("myUserId", null);
  // Identifiant pas encore appris (comptes sans enchère : 7 et 10, 16/12) : lu dans la session d'un onglet du site
  // (aucune requête au site), au plus toutes les 10 min ; script réinjecté si l'onglet date d'avant un rechargement.
  if (!uid && Date.now() - recapWhoAt > 10 * 60000) {
    recapWhoAt = Date.now();
    uid = await checkMyId().catch(() => null);
    if (!uid) {
      const tab = ((await chrome.tabs.query({ url: `${SITE}/*` }).catch(() => [])).find((t) => !/\/robots\.txt$/.test(t.url || "")));
      if (tab) {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] }).catch(() => {});
        uid = await checkMyId(tab.id).catch(() => null);
      }
    }
    if (uid) await log("info", "Récap du PC : identifiant du compte lu dans la session du site");
  }
  if (!uid) return;
  const postRaw = (path, raw, ms = 30000) => fetch(`${RECAP_URL}${path}`, { method: "POST", cache: "no-store", headers: { "Content-Type": "application/json", "X-WMR": "1" },
    body: raw, signal: AbortSignal.timeout(ms) });
  const post = (path, body, ms = 30000) => postRaw(path, JSON.stringify({ uid, ...body }), ms);
  post.raw = postRaw; post.uid = uid;   // 0.77.0 : envoi des clés déjà mises en texte (syncPush)
  let res, pPush = null;
  try {
    const kwRev = ((await get("sharedKw", null)) || {}).rev || "";
    const ps = (await get("priceSync", null)) || {};
    const pSync = { e: typeof ps.e === "string" ? ps.e : "", s: Number.isInteger(ps.s) ? ps.s : 0 };
    const aRev = ((await get("alertCfg", null)) || {}).rev || "";
    const bal = await balanceForHub().catch(() => null);
    const kRev = ((await get("keptTitles", null)) || {}).rev || "";
    const wRev = ((await get("wishRef", null)) || {}).rev || "";
    const cRev = ((await get("contactsCfg", null)) || {}).rev || "";
    const friends = await friendsForHub().catch(() => null);
    const susRev = ((await get("suspectRule", null)) || {}).rev || "";
    pPush = await pricePushBatch().catch(() => null);
    const r = await post("/api/bridge/poll", { v: chrome.runtime.getManifest().version, running: recapCurrent, kwRev, pSync, aRev, susRev, snipeOk: true, syncOk: true, ...(syncFresh ? { syncFresh: true } : {}), ...(!syncReady || syncFresh || syncDirty.size || syncRun ? {} : { syncUpto: Date.now() }), rpm: await siteRpm().catch(() => null), ...(pPush ? { pPush } : {}), ...(bal ? { bal } : {}), kRev, cRev, wRev, ...(friends ? { friends } : {}),
      sw: { ...(((await chrome.storage.session.get("swStats")).swStats) || { ok: 0, fallback: 0, last: "" }), on: await swReadsEnabled(), pausedUntil: swFailUntil || null } });   // 0.72.0 : lectures sans onglet
    if (!r.ok) { await recapStatus(false, `HTTP ${r.status}`); return; }
    res = (await r.json()) || {};
  } catch (e) { await recapStatus(false, String((e && e.message) || e)); return; }   // pas de récap sur ce PC (ou arrêté)
  await recapStatus(true, "");
  if (pPush && res.pPushOk === Object.keys(pPush).length) await pricePushDone(pPush).catch(() => {});
  if (res.syncFull === true) syncFresh = false;   // 0.79.1 : état complet demandé par le hub (toutes les clés marquées)
  hubColDiff = res.colDiff === true;   // 0.80.0 : le hub accepte la collection par différences
  const syncing = syncPush(post, res.syncFull === true).catch(() => {});
  if (res.trimOk === true) trimHistory().catch((e) => log("warn", `Allègement : ${(e && e.message) || e}`));
  if (res.offerStop === true) {   // 0.57.0 : session à la demande — réponse « prête à s'éteindre » ou la raison
    // 0.61.0 : enchère auto demandée par le hub dans cette même réponse → jamais d'extinction maintenant.
    if (Array.isArray(res.snipes) && res.snipes.length) { await post("/api/bridge/stopready", { ok: false, why: "enchère auto demandée par le hub" }, 8000).catch(() => {}); }
    else {
    await syncing;   // 0.57.1 : envois au hub finis AVANT de répondre (sinon toujours « envois en attente »)
    // 0.77.0 (revue 23/12) : journal en attente écrit AVANT le dernier envoi (stopReadiness l'écrivait après : la clé « log »
    // redevenait à envoyer et la session répondait « envois au hub en attente »).
    await flushLog();
    if (syncDirty.size) await syncPush(post, false).catch(() => {});
    const r = await stopReadiness().catch((e) => ({ ok: false, why: String((e && e.message) || e).slice(0, 100) }));
    await post("/api/bridge/stopready", r, 8000).catch(() => {});
    }
  }
  // 0.61.0 ; 0.77.0 (revue 23/12) : écrit seulement s'il change (avant : une écriture par minute et par compte)
  if ((res.role === "buyer" || res.role === "numbered") && (await get("hubRole", null)) !== res.role) set({ hubRole: res.role }).catch(() => {});
  if (Number.isInteger(res.balEvery) && res.balEvery >= 0 && res.balEvery <= 1440 && (await get("balEveryMin", 0)) !== res.balEvery) await set({ balEveryMin: res.balEvery });   // 0.74.0
  if (typeof res.swReads === "boolean" && (await get("swReads", false)) !== res.swReads) {   // 0.72.0 : essai décidé dans le hub
    await set({ swReads: res.swReads });
    await log("info", `Lectures du site sans onglet : ${res.swReads ? "activées (essai)" : "désactivées"} par HubMasters`);
  }
  {   // 0.66.0 : plafond de requêtes donné par le hub (compte récent) ; absent = plafond normal
    const rate = res.rate && Number(res.rate.limit) > 0 ? { limit: Math.max(4, Math.min(25, Math.round(Number(res.rate.limit)))), reserve: Math.max(0, Math.min(10, Math.round(Number(res.rate.reserve) || 0))) } : null;
    if (JSON.stringify(rate) !== JSON.stringify(await get("siteRate", null))) await set({ siteRate: rate });
  }
  // 0.64.0 (demandes du 21/12) : son du site, politique de vente, cartes suspectes — décidés dans HubMasters.
  if (res.siteSound === "on" || res.siteSound === "off") { if ((await get("siteSound", null)) !== res.siteSound) await set({ siteSound: res.siteSound }); }
  // 0.76.0 : thème des fêtes du site (HubMasters) ; onglets du site rechargés une fois, session libre (effet au chargement de la page).
  if (res.siteHoliday === "on" || res.siteHoliday === "off") {
    // 0.78.0 : désactivation appliquée sans rechargement (feuille de style posée par content.js) ; réactivation : le site
    // ne relit la valeur qu'au chargement → onglets rechargés une fois.
    if ((await get("siteHoliday", null)) !== res.siteHoliday) { await set({ siteHoliday: res.siteHoliday }); if (res.siteHoliday === "on") await patchState({ holidayReload: Date.now() + 5000 }); }
  }
  holidayReloadMaybe().catch((e) => log("warn", `Thème des fêtes : ${e.message || e}`));
  if (res.unsellable && typeof res.unsellable.rev === "string" && Array.isArray(res.unsellable.keys) && ((await get("unsellable", null)) || {}).rev !== res.unsellable.rev)
    await set({ unsellable: { rev: res.unsellable.rev.slice(0, 40), keys: res.unsellable.keys.filter((k) => typeof k === "string" && PRICE_KEY_RE.test(k)).slice(0, 20000) } });
  if (res.sellPolicy && typeof res.sellPolicy.rev === "string" && res.sellPolicy.params && (await get("sellPolicyRev", "")) !== res.sellPolicy.rev)
    await applySellPolicy(res.sellPolicy).catch((e) => log("warn", `Politique de vente du hub : ${(e && e.message) || e}`));
  // Mots-clés communs à tous les comptes (0.33.0, échanges entre comptes) : reçus seulement quand ils ont changé, vérifiés.
  if (res.keywords && typeof res.keywords.rev === "string" && res.keywords.map && typeof res.keywords.map === "object") {
    const map = {};
    for (const [k, v] of Object.entries(res.keywords.map).slice(0, 50000)) if (PRICE_KEY_RE.test(k) && typeof v === "string" && v.length <= 200) map[k] = v;
    const byTitle = {};   // « titre|R » → mot-clé (1.10.1 : fenêtre d'échange sans identifiant de carte)
    for (const [k, v] of Object.entries(res.keywords.titles && typeof res.keywords.titles === "object" ? res.keywords.titles : {}).slice(0, 50000)) {
      if (typeof k === "string" && k.length <= 400 && /\|(L|UR|SR|R|PC|C)$/.test(k) && typeof v === "string" && v.length <= 200) byTitle[k] = v;
    }
    await set({ sharedKw: { rev: res.keywords.rev.slice(0, 40), map, byTitle } });
  }
  // Pool de prix commun à tous les comptes (0.36.0, demande du 17/12) : HubMasters envoie, par lots de 5 000 au plus, les
  // prix relevés par les autres comptes ; une entrée n'est écrite que si elle est plus récente que celle de ce compte.
  if (res.prices && typeof res.prices.e === "string" && Number.isInteger(res.prices.s) && res.prices.s >= 0 && res.prices.map && typeof res.prices.map === "object") {
    try {
      const n = await importSharedPrices(res.prices.map);
      await set({ priceSync: { e: res.prices.e.slice(0, 40), s: res.prices.s, at: Date.now(), last: n } });
    } catch (_e) { /* réessayé au contact suivant (numéro non avancé) */ }
  }
  // Prix suspects (0.38.0) : règle du hub, utilisée par la vente en boucle (jamais mises en vente).
  if (res.suspect && typeof res.suspect.rev === "string" && res.suspect.over && typeof res.suspect.over === "object") {
    const over = {};
    for (const [r, v] of Object.entries(res.suspect.over)) if (/^(L|UR|SR|R|PC|C)$/.test(r) && Number(v) > 0) over[r] = Number(v);
    const n = (k, d) => (Number(res.suspect[k]) > 0 ? Number(res.suspect[k]) : d);
    await set({ suspectRule: { rev: res.suspect.rev.slice(0, 80), over, mult: n("mult", 3), maxTotal: n("maxTotal", 3), multRecent: n("multRecent", 10), maxRecent: n("maxRecent", 2) } });
  }
  // Alertes légendaires (0.38.0) : seul le compte choisi dans HubMasters lit le marché ; les autres reçoivent « off ».
  if (res.alerts && typeof res.alerts.rev === "string") {
    const rules = (Array.isArray(res.alerts.rules) ? res.alerts.rules : []).slice(0, 300)
      .filter((x) => x && typeof x.q === "string" && x.q.length <= 100 && ["plus", "leg", "both"].includes(x.mode)).map((x) => ({ q: x.q, mode: x.mode, exact: !!x.exact }));
    const excludes = (Array.isArray(res.alerts.excludes) ? res.alerts.excludes : []).filter((t) => typeof t === "string" && t.length <= 200).slice(0, 500);
    const cfg = { rev: res.alerts.rev.slice(0, 40), enabled: !!res.alerts.enabled && rules.length > 0, rules, excludes };
    // Liste changée : les ventes déjà en cours sont recomparées (une carte ajoutée peut déjà être en vente).
    await set({ alertCfg: cfg, alertSeen: [] });
    await syncAlertAlarm(cfg);
    if (cfg.enabled) alertTick().catch(() => {});
  }
  // Cartes gardées (0.47.0) : titres déjà gardés sur mes comptes ou chez mes contacts (normalisés), et contacts à lire
  // par CE compte (les autres comptes reçoivent une liste vide).
  if (res.kept && typeof res.kept.rev === "string" && Array.isArray(res.kept.titles)) {
    await set({ keptTitles: { rev: res.kept.rev.slice(0, 40), enabled: res.kept.enabled !== false, titles: res.kept.titles.filter((t) => typeof t === "string" && t.length <= 300).slice(0, 100000) } });
  }
  // Liste de souhaits de référence (0.49.0) : cartes « id|rareté » à étiqueter avec la collection auto de ce compte.
  if (res.wish && typeof res.wish.rev === "string" && Array.isArray(res.wish.keys)) {
    await set({ wishRef: { rev: res.wish.rev.slice(0, 40), enabled: !!res.wish.enabled, keys: res.wish.keys.filter((k) => typeof k === "string" && PRICE_KEY_RE.test(k)).slice(0, 20000),
      kw: typeof res.wish.kw === "string" ? res.wish.kw.slice(0, 40) : "souhait" } });
  }
  if (res.wishReq === true) sendWishlistToHub().catch((e) => log("warn", `Liste de souhaits pour HubMasters : ${(e && e.message) || e}`));
  if (res.contacts && typeof res.contacts.rev === "string" && Array.isArray(res.contacts.jobs)) {
    const R = SITE_RARITY_ORDER.length;
    const jobs = res.contacts.jobs.filter((x) => x && typeof x.u === "string" && /^[\w.\-]{1,40}$/.test(x.u) && Number.isInteger(x.rIdx) && x.rIdx >= 0 && x.rIdx <= R && Number.isInteger(x.page) && x.page >= 0 && x.page < 5000)
      .map((x) => ({ u: x.u, full: !!x.full, rIdx: x.rIdx, page: x.page, marks: x.marks && typeof x.marks === "object" ? x.marks : {} })).slice(0, 10);
    await set({ contactsCfg: { rev: res.contacts.rev.slice(0, 40), jobs } });
    await syncContactsAlarm(jobs);
  }
  // Enchères auto demandées depuis HubMasters (0.44.0, onglet Alertes, mot de passe du hub) : enchère unique, sans onglet,
  // mise 11 s avant la fin, au plus le maximum choisi. Réponse au hub (programmée ou raison du refus).
  if (Array.isArray(res.snipes)) {
    for (const x of res.snipes.slice(0, 10)) {
      if (!x || typeof x.id !== "string" || !/^[0-9a-f-]{36}$/.test(String(x.auctionId)) || !(Number(x.max) >= 1)) continue;
      let ok = false, message = "";
      try {
        const cur = (await get("snipes", [])).find((s) => s.status === "active" && s.auctionId === x.auctionId);
        if (cur) { ok = true; message = `déjà programmée (max ${cur.max || "?"} W)`; }
        else {
          const r = await snipeAdd({ auctionId: x.auctionId, max: Math.floor(Number(x.max)), mode: "single", direct: true, leadMs: SNIPE_LEAD_DEFAULT_MS,
            source: x.source === "hub-auto" ? "hub-auto" : "hub" });   // 0.60.0 : décidées dans le hub → hors budget quotidien
          ok = !!(r && !r.error); message = ok ? `programmée : max ${Math.floor(Number(x.max))} W, 11 s avant la fin` : String((r && r.error) || "échec");
        }
      } catch (e) { message = String((e && e.message) || e).slice(0, 200); }
      await log(ok ? "info" : "warn", `HubMasters : enchère auto demandée (${x.auctionId.slice(0, 8)}…) — ${message}`);
      await post("/api/bridge/snipe", { id: x.id, ok, message }, 8000).catch(() => {});
    }
  }
  // « Recharger l'extension » demandé dans le récap (0.32.0) : tout de suite si rien n'est en cours, sinon au contact
  // suivant (chaque minute, 30 min au plus). Pas de redémarrage de Chrome : toutes les sessions en même temps.
  if (res.reload === true) {
    const to = await diskVersionIfNewer();
    if (to && await idleForReload()) { await selfReload(to, "Rechargement demandé par le récap du PC"); return; }
  }
  // Annulation demandée dans le récap : même effet que « Arrêter » du tableau de bord.
  if (recapCurrent && Array.isArray(res.cancel) && res.cancel.includes(recapCurrent)) {
    const j = (await state()).job;
    if (j && j.running) await patchState({ job: { ...j, cancel: true } });
  }
  const cmd = res.cmd;
  if (!cmd || !RECAP_JOB_KINDS.has(cmd.kind) || typeof cmd.id !== "string") return;
  // 0.50.0 : accusé réessayé 3 fois (un accusé perdu faisait échouer la demande dans le hub).
  // 0.77.0 (revue 23/12) : chaque demande est notée (en cours / résultat) AVANT l'accusé, dans le stockage (gardé à un
  // redémarrage du service worker ou de l'extension) ; « occupé » efface la note (demande non faite, renvoyée plus tard).
  const ack = async (status, message = "") => {
    await recapDoneNote(cmd.id, cmd.kind, status, message).catch(() => {});
    for (let i = 0; i < 3; i++) {
      try { if ((await post("/api/bridge/ack", { id: cmd.id, status, message }, 8000)).ok) return; } catch (_e) { /* réessai */ }
      await sleep(2000);
    }
  };
  // Même demande renvoyée par le hub (son accusé de départ s'était perdu) : elle tourne déjà ici, on le redit.
  if (recapCurrent === cmd.id) { await ack("started"); return; }
  // 0.77.0 (revue 23/12) : demande déjà TERMINÉE ici, renvoyée parce que l'accusé final s'est perdu → rien n'est refait
  // (sinon échange, vente à prix fixe, défausse ou étiquettes faits deux fois), même résultat renvoyé. Demande d'action
  // commencée puis coupée (extension redémarrée) → jamais relancée d'office.
  const replay = recapReplay(await recapDoneGet(cmd.id), cmd.kind);
  if (replay) {
    await log(replay.status === "error" && /interrompue/.test(replay.message) ? "warn" : "info", `Récap du PC : demande « ${cmd.kind} » déjà traitée ici (${replay.status}) — rien n'est refait, même réponse renvoyée`);
    await ack(replay.status, replay.message);
    return;
  }
  // Règles d'étiquetage modifiées dans HubMasters (0.34.0) : réglage local seulement, aucune requête au site.
  if (cmd.kind === "rules") {
    try { const r = await recapRules(cmd.items); await ack(r.applied ? "done" : "error", r.message); }
    catch (e) { await ack("error", String((e && e.message) || e).slice(0, 200)); }
    return;
  }
  // Refus si l'extension travaille déjà, est en pause (vérification du site…) ou bloquée par la limite des prix.
  const st = await state();
  const blocked = (await chrome.storage.session.get("priceBlockedUntil")).priceBlockedUntil || 0;
  // 0.75.0 : vente à prix fixe d'une L+ demandée dans HubMasters (démarrer / arrêter) ; carte revérifiée ici.
  if (cmd.kind === "fixedSale") {
    const it = cmd.item && typeof cmd.item === "object" ? cmd.item : {};
    if (cmd.action !== "start" && cmd.action !== "stop") { await ack("error", "action invalide"); return; }
    if (cmd.action === "start" && st.paused) { await ack("busy", `extension en pause${st.pauseReason ? " : " + st.pauseReason : ""}`); return; }
    recapCurrent = cmd.id;   // 0.77.0 : avant l'accusé (un renvoi pendant l'accusé est reconnu comme « en cours »)
    await ack("started");
    try {
      const r = cmd.action === "stop" ? await fixedSaleStop(String(it.key || "").slice(0, 60), "HubMasters")
        : await fixedSaleStart({ id: String(it.id || "").slice(0, 60), price: it.price, duration: it.duration, tours: it.tours, loop: it.loop === true }, "HubMasters");
      await ack(r.ok ? "done" : "error", String((r.ok ? r.message : r.error) || "").slice(0, 200));
    } catch (e) {
      await ack("error", String((e && e.message) || e).slice(0, 200));
    } finally { recapCurrent = null; }
    return;
  }
  if (jobActive) { await ack("busy", "une tâche tourne déjà dans l'extension"); return; }
  if (cmd.kind === "discard" || cmd.kind === "tags") {   // actes d'écriture : jamais en même temps qu'une ouverture, une défausse, des succès
    if (st.running && Date.now() - st.running < 15 * 60000) { await ack("busy", "ouverture de paquet en cours"); return; }
    if (st.discarding || st.claiming) { await ack("busy", st.discarding ? "une défausse tourne déjà" : "réclamation des succès en cours"); return; }
  }
  if (st.paused) { await ack("busy", `extension en pause${st.pauseReason ? " : " + st.pauseReason : ""}`); return; }
  if ((cmd.kind === "prices" || cmd.kind === "help") && blocked > Date.now()) { await ack("busy", "limite de requêtes de prix du site atteinte il y a peu"); return; }
  const label = { collection: "chargement de la collection", prices: "complément des prix", discard: "défausse", tags: "étiquettes", help: "aide au pool de prix",
    tradeSend: "échange automatique (envoi)", tradeAccept: "échange automatique (acceptation)", tradeReceive: "échange automatique (cartes reçues)" }[cmd.kind];
  if (cmd.kind === "tradeSend" || cmd.kind === "tradeAccept" || cmd.kind === "tradeReceive") {   // 0.65.0 : échange automatique (paramètres vérifiés)
    const t = cmd.trade && typeof cmd.trade === "object" ? cmd.trade : {};
    const id = /^[0-9a-f-]{36}$/;
    // 0.69.3 : « toutes les cartes étiquetées » (hub 1.56.0) — 40 cartes données au plus, 3 contreparties chacune
    const lst = (a) => (Array.isArray(a) ? a : []).filter((x) => x && id.test(String(x.userCardId)) && id.test(String(x.cardId))).slice(0, 130);
    const recv = (Array.isArray(t.receive) ? t.receive : []).filter((x) => x && id.test(String(x.cardId)) && /^(C|PC|R|SR|UR|L)$/.test(String(x.rarity)) && typeof x.title === "string" && x.title.length <= 200)
      .slice(0, 130).map((x) => ({ cardId: x.cardId, rarity: x.rarity, title: x.title, keyword: typeof x.keyword === "string" ? x.keyword.slice(0, 80) : null, filler: x.filler === true }));
    const opts = cmd.kind === "tradeSend" ? { recipientId: t.recipientId, myId: await get("myUserId", null), give: lst(t.give), take: lst(t.take) }
      : cmd.kind === "tradeReceive" ? { receive: recv, gave: (Array.isArray(t.gave) ? t.gave : []).filter((x) => id.test(String(x))).slice(0, 130) }
      : { tradeId: t.tradeId, initiatorId: t.initiatorId,   // 0.68.0 : cartes à recevoir (relues une par une) et étiquette à poser
          receive: recv,
          tag: typeof t.tag === "string" && t.tag.trim() && t.tag.length <= 40 ? t.tag.trim() : null };
    if (cmd.kind === "tradeSend" && (!id.test(String(opts.recipientId)) || !opts.myId)) { await ack("error", "échange : paramètres invalides"); return; }
    if (cmd.kind === "tradeAccept" && (!id.test(String(opts.tradeId)) || !id.test(String(opts.initiatorId)))) { await ack("error", "échange : paramètres invalides"); return; }
    recapCurrent = cmd.id;   // 0.77.0 : avant l'accusé (un renvoi pendant l'accusé est reconnu comme « en cours »)
    await ack("started");
    try {
      await log("info", `Récap du PC : ${label} demandé`);
      const r = await runJob(cmd.kind, opts);
      if (r.status === "busy") await ack("busy", "une tâche tourne déjà dans l'extension");
      else if (r.status === "error") await ack("error", r.message);
      else await ack("done", r.result || "");
    } finally { recapCurrent = null; }
    return;
  }
  if (cmd.kind === "help") {   // 0.56.0 : lot du pool partagé (≤ 100 cartes : [identifiant, rareté])
    const items = (Array.isArray(cmd.items) ? cmd.items : []).filter((x) => Array.isArray(x) && typeof x[0] === "string" && /^[0-9a-f-]{8,80}$/.test(x[0])
      && (x[1] == null || RECAP_RARITIES.has(x[1]))).slice(0, 100);
    if (!items.length) { await ack("error", "lot invalide"); return; }
    recapCurrent = cmd.id;   // 0.77.0 : avant l'accusé (un renvoi pendant l'accusé est reconnu comme « en cours »)
    await ack("started");
    try {
      await log("info", `Récap du PC : ${label} — ${items.length} carte(s)${typeof cmd.origin === "string" ? ` pour le compte ${cmd.origin.slice(0, 20)}` : ""}`);
      const r = await runJob("help", { items });
      if (r.status === "busy") await ack("busy", "une tâche tourne déjà dans l'extension");
      else if (r.status === "error") await ack("error", r.message);
      else await ack(r.cancelled ? "cancelled" : "done", r.result || "");
    } finally { recapCurrent = null; }
    return;
  }
  recapCurrent = cmd.id;   // 0.77.0 : avant l'accusé
  await ack("started");
  try {
    let shared = 0, cardIds = [], rarities = [];
    if (cmd.kind === "prices") {
      rarities = (Array.isArray(cmd.rarities) ? cmd.rarities : []).filter((x) => RECAP_RARITIES.has(x));
      cardIds = (Array.isArray(cmd.cardIds) ? cmd.cardIds : []).filter((x) => typeof x === "string" && x.length < 80);
      // 0.50.0 : part des prix demandée à part (la réponse au contact reste légère) ; sans elle, les prix arrivent par le pool.
      let share = cmd.share;
      if (cmd.shareSep) {
        for (let i = 0; i < 2 && share === undefined; i++) {
          try { const r = await post("/api/bridge/share", { id: cmd.id }, 60000); if (r.ok) share = ((await r.json()) || {}).share; } catch (_e) { /* réessai */ }
        }
      }
      shared = await importSharedPrices(share || {});
      if (!cardIds.length || !rarities.length) {
        await log("info", `Récap du PC : ${label} — ${shared} prix repris des autres comptes, aucune requête au site`);
        await ack("done", `${shared} prix repris des autres comptes, aucune requête au site`);
        return;
      }
      await log("info", `Récap du PC : ${label} — ${shared} prix repris des autres comptes, ${cardIds.length} carte(s) à demander au site`);
    } else if (cmd.kind === "discard" || cmd.kind === "tags") {
      if (!Array.isArray(cmd.items) || !cmd.items.length || cmd.items.length > 3000) { await ack("error", "liste de cartes invalide"); return; }
      if (cmd.kind === "tags" && (!["add", "remove"].includes(cmd.action) || typeof cmd.tag !== "string" || !cmd.tag.trim() || cmd.tag.length > 40)) { await ack("error", "étiquette invalide"); return; }
      await log("info", `Récap du PC : ${label} demandée (${cmd.items.length} carte(s)${cmd.kind === "tags" ? `, ${cmd.action === "add" ? "ajout" : "retrait"} de « ${cmd.tag} »` : ""})`);
    } else await log("info", `Récap du PC : ${label} demandé`);
    const opts = cmd.kind === "prices" ? { rarities, cardIds } : cmd.kind === "discard" ? { items: cmd.items }
      : cmd.kind === "tags" ? { items: cmd.items, action: cmd.action, tag: cmd.tag, keyword: typeof cmd.keyword === "string" ? cmd.keyword.slice(0, 40) : null } : {};
    const r = await runJob(cmd.kind, opts);
    const j = (await state()).job || {};
    const what = cmd.kind === "collection" ? `${j.done || 0} page(s) lue(s)` : cmd.kind === "prices" ? `${shared} prix repris, ${j.done || 0} carte(s) demandée(s) au site`
      : r.result || "rien de fait";
    if (r.status === "busy") await ack("busy", "une tâche tourne déjà dans l'extension");
    else if (r.status === "error") await ack("error", `${r.message} (${what})`);
    else await ack(r.cancelled ? "cancelled" : "done", r.cancelled ? `arrêtée à la demande (${what})` : what);
  } catch (e) {
    await ack("error", String((e && e.message) || e).slice(0, 200));
  } finally {
    recapCurrent = null;
  }
}
/**
 * 0.77.0 (revue 23/12) : demandes du hub déjà vues ici (clé « recapDone », 50 dernières : identifiant, type, état, message,
 * heure). Rend l'accusé à renvoyer sans rien refaire, ou null pour exécuter la demande. Fonction pure (testée sur sa source).
 */
function recapReplay(prior, kind) {
  if (!prior) return null;
  if (prior.status === "done" || prior.status === "error" || prior.status === "cancelled") return { status: prior.status, message: prior.message || "" };
  // commencée, jamais finie (service worker ou extension redémarrés pendant la demande) : une action n'est pas relancée
  const acting = ["discard", "tags", "tradeSend", "tradeAccept", "fixedSale"];
  if (prior.status === "started" && acting.includes(kind)) return { status: "error", message: "interrompue (extension redémarrée pendant la demande) : non relancée, vérifiez sur le site avant de la refaire" };
  return null;   // lecture (collection, prix, pool, cartes reçues) : refaite sans risque
}
const RECAP_DONE_MAX = 50;
async function recapDoneGet(id) { return (await get("recapDone", [])).find((x) => x && x.id === id) || null; }
function recapDoneNote(id, kind, status, message) {
  if (!["started", "done", "error", "cancelled", "busy"].includes(status)) return Promise.resolve();
  return mutate("recapDone", [], (l) => {
    const rest = l.filter((x) => x && x.id !== id);
    if (status === "busy") return rest.length === l.length ? l : rest;   // pas faite : renvoyée plus tard, à exécuter
    return [...rest, { id, kind, status, message: String(message || "").slice(0, 300), at: Date.now() }].slice(-RECAP_DONE_MAX);
  });
}
// Lecture (collection, prix) et, depuis 0.30.0 (demande du 16/12), défausse et étiquettes : demandées
// À LA MAIN dans le récap (vérification du serveur, confirmation, code PIN pour la défausse), revérifiées ici avant tout envoi.
const RECAP_JOB_KINDS = new Set(["collection", "prices", "discard", "tags", "rules", "help", "tradeSend", "tradeAccept", "tradeReceive", "fixedSale"]);
const RECAP_RARITIES = new Set(["L", "UR", "SR", "R", "PC", "C"]);
const PRICE_KEY_RE = /^[0-9a-f-]{8,64}\|(L|UR|SR|R|PC|C)$/;
const PRICE_MAX_W = 1e9;
const posOrNull = (x) => x === null || (typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= PRICE_MAX_W);
function sharedPriceOk(k, v) {
  if (!PRICE_KEY_RE.test(k) || !v || typeof v !== "object") return false;
  if (typeof v.fetchedAt !== "number" || !Number.isFinite(v.fetchedAt) || v.fetchedAt > Date.now() + 60000 || v.fetchedAt < Date.now() - 30 * 86400000) return false;
  if (![v.avg, v.min, v.max, v.spanWeeks].every(posOrNull)) return false;
  if (v.avg != null && ((v.min != null && v.min > v.avg) || (v.max != null && v.max < v.avg))) return false;
  return Number.isInteger(v.count) && v.count >= 0 && Number.isInteger(v.total) && v.total >= 0
    && (v.period === null || (typeof v.period === "string" && v.period.length <= 20));
}

// Après un rechargement de l'extension (mise à jour, bouton du hub), les onglets du site déjà ouverts gardent l'ancienne
// copie de content.js, déconnectée (prix et mots-clés figés : constaté le 17/12). Le site ne recharge pas ses pages
// en navigation : on y réinjecte la nouvelle copie (aucune requête au site ; l'ancienne se retire d'elle-même).
async function reinjectSiteTabs() {
  const tabs = (await chrome.tabs.query({ url: `${SITE}/*` }).catch(() => [])).filter((t) => !/\/robots\.txt$/.test(t.url || "") && t.status === "complete");
  for (const t of tabs) {
    try { await chrome.tabs.sendMessage(t.id, { type: "wma-ping" }); continue; } catch (_e) { /* pas de copie à jour */ }
    await chrome.scripting.executeScript({ target: { tabId: t.id }, files: ["hook.js"], world: "MAIN" }).catch(() => {});
    await chrome.scripting.executeScript({ target: { tabId: t.id }, files: ["content.js"] }).catch(() => {});
  }
}
chrome.runtime.onInstalled.addListener((d) => { if (d.reason === "update" || d.reason === "install") reinjectSiteTabs().catch(() => {}); });

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === NIGHT_COLLECTION_ALARM) nightCollectionRefresh().catch(() => {});
  if (a.name === RECAP_ALARM) { recapPoll().catch(() => {}); nightCollectionRefresh().catch(() => {}); }   // 0.69.5 : rechargement du jour vérifié chaque minute
  if (a.name === ALERT_ALARM) alertTick().catch(() => {});
  if (a.name === CONTACTS_ALARM) contactsTick().catch(() => {});
  if (a.name === UPDATE_ALARM) releaseStaleRun().catch(() => {});
  if (a.name === UPDATE_ALARM) { nightCollectionRefresh().then(() => nightUpdateCheck()).catch(() => {}); drainPullPrices().catch(() => {}); }
  if (a.name === ALARM) openPacks("alarm").catch((e) => log("warn", `Ouverture automatique : ${e.message || e}`));
  if (a.name === SNIPE_WATCH) snipeWatch().catch(() => {});
  if (a.name.startsWith(SNIPE_PREFIX)) runSnipe(a.name.slice(SNIPE_PREFIX.length)).catch(() => {});
  if (a.name === FIXED_SALE_ALARM) fixedSaleAlarm().catch((e) => log("warn", `Prix fixe L+ : ${e.message || e}`));
  if (a.name === SELL_LOOP_ALARM) get("sellLoop", null).then((l) => (l && l.active ? bgRefreshAuctions() : chrome.alarms.clear(SELL_LOOP_ALARM))).catch(() => {});
  if (a.name === AUCTION_ALARM) bgRefreshAuctions().catch(() => {});   // 0.77.0 : rien pendant la pause de nuit, nouvel essai si échec
  if (a.name === WISH_ALARM) {
    // Seulement si un onglet du site est ouvert (aucun onglet n'est créé pour cela).
    chrome.tabs.query({ url: `${SITE}/*` }).then((t) => { if (t.some((x) => !/robots\.txt/.test(x.url || ""))) refreshWishSales().catch(() => {}); });
  }
});
/** Alarme « liste de souhaits en vente » seulement si l'option est active (sinon, aucun réveil inutile). */
async function syncWishAlarm() {
  const on = (await settings()).wishWatch;
  const has = await chrome.alarms.get(WISH_ALARM);
  if (on && !has) await chrome.alarms.create(WISH_ALARM, { periodInMinutes: 10 });
  if (!on && has) await chrome.alarms.clear(WISH_ALARM);
}
// 0.77.0 (revue 23/12) : à la mise à jour aussi, l'ouverture déjà prévue est gardée (keepPlanned), comme au démarrage de Chrome.
chrome.runtime.onInstalled.addListener(() => { schedule({ keepPlanned: true }); syncWishAlarm(); rescheduleSnipes(); resumeSellLoop(); seedPullPrices().then(() => drainPullPrices()).catch(() => {}); chrome.alarms.create(UPDATE_ALARM, { periodInMinutes: 30 }); chrome.alarms.create(RECAP_ALARM, { periodInMinutes: 1 }); });   // rechargement : alarmes d'enchères replanifiées (0.9.2)
chrome.runtime.onStartup.addListener(() => { schedule({ keepPlanned: true }); syncWishAlarm(); rescheduleSnipes(); resumeSellLoop(); seedPullPrices().then(() => drainPullPrices()).catch(() => {}); chrome.alarms.create(UPDATE_ALARM, { periodInMinutes: 30 }); chrome.alarms.create(RECAP_ALARM, { periodInMinutes: 1 }); });
releaseStaleRun().catch(() => {});   // à chaque réveil du service worker : ouverture orpheline libérée (04/12)
// 0.77.0 (revue 23/12) : service worker sur le point d'être arrêté → écritures en attente (collection, journal) faites.
if (chrome.runtime.onSuspend) chrome.runtime.onSuspend.addListener(() => { flushCollection().catch(() => {}); flushLog(); });
// 0.77.0 (revue 23/12) : suppression de « relistChain » (0.71.0) retirée : faite sur tous les comptes de l'époque (tous ≥ 0.72.1 le 23/12) ;
// elle coûtait une écriture dans le stockage à CHAQUE réveil du service worker (~1 / min par compte).
// 0.70.0 : migrations 0.58.0 (mode « Mise conseillée »), 0.60.0 (budget 100 W) et prix 24 h → 7 j retirées (faites partout).
// 0.29.1 : alarme du récap créée à chaque réveil si elle manque. Constaté le 16/12 : après un redémarrage de Chrome,
// onStartup n'avait pas été reçu, l'alarme n'existait pas et le récap ne voyait pas l'extension.
chrome.alarms.get(RECAP_ALARM).then((a) => { if (!a) chrome.alarms.create(RECAP_ALARM, { periodInMinutes: 1, delayInMinutes: 0.1 }); }).catch(() => {});
// 0.38.2 : alarme des alertes légendaires recréée à chaque réveil (un rechargement de l'extension efface les alarmes ;
// avant, elle ne revenait qu'au prochain changement de réglage dans le hub : plus aucune lecture du marché).
get("alertCfg", null).then((c) => syncAlertAlarm(c)).catch(() => {});
get("contactsCfg", null).then((c) => syncContactsAlarm(c && c.jobs)).catch(() => {});
   // pause de 30 min sur un 504 levée   // 0.48.0 : plus rien gardé ici (ancienne clé de la 0.47.0)   // 0.47.0 : alarme recréée après un rechargement
// 0.70.0 : migrations 0.44.0, 0.47.0 / 0.48.1 (contacts) retirées (faites sur tous les comptes de l'époque).
/** Au démarrage de Chrome : replanifie les enchères auto actives (alarmes perdues, onglet d'appui fermé). */
/** Après une ouverture de paquets : la vente en boucle en attente (vérification) refait UN essai. */
async function resumeLoopAfterOpening() {
  let go = false;
  await mutate("sellLoop", null, (l) => {
    if (l && l.active && l.verify && l.verify.afterOpen) { go = true; return { ...l, verify: { ...l.verify, afterOpen: false, next: Date.now() } }; }
    return l;
  });
  if (go) { await sleep(5000); await refreshAuctions(true); }
}
/**
 * Page de MA collection affichée par le site (relecture passive, aucune requête — 03/12) : étiquettes, favori, nombre et
 * identifiant d'exemplaire mis à jour dans la collection locale. Une étiquette retirée sur le site rend ainsi la carte
 * disponible pour la vente en boucle (qui relit de toute façon la carte avant sa 1re mise en vente).
 */
async function mergeSeenCollection(raw) {
  const seen = raw.map(collectionRecord).filter((c) => c.cardId && c.rarity);
  if (!seen.length) return;
  let changed = 0;
  await mutate("collection", null, (col) => {
    if (!col || !col.items) return col;
    const m = mergeSeenItems(col.items, seen);
    changed = m.changed;
    return changed ? { ...col, items: m.items } : col;
  });
  if (changed) await log("info", `Collection : ${changed} carte(s) mise(s) à jour d'après la page du site (étiquettes, favoris)`);
}
/**
 * 0.77.0 (revue 23/12) : rapprochement des cartes vues sur la page du site avec la collection locale. Avant : par
 * « carte|rareté » seulement — deux exemplaires de la même carte (166 et 37 cartes sur deux gros comptes) s'écrasaient l'un l'autre à chaque
 * page vue (identifiant en double, exemplaire perdu : 25 et 27 identifiants en double sur deux comptes le 23/12) et la
 * collection entière était réécrite (11 Mo sur un gros compte, à chaque page ou recherche dans la fenêtre d'échange). Maintenant : même
 * identifiant d'abord ; sinon seulement si UNE seule entrée locale a cette carte, cette rareté et cette version (L / L+)
 * et que l'identifiant vu est inconnu (exemplaire rendu sous un nouvel identifiant) ; une seule fois par entrée.
 * Rend { items (le même tableau si rien n'a changé), changed }. Fonction pure (testée sur sa source).
 */
function mergeSeenItems(items, seen) {
  const byId = new Map(), byKey = new Map();
  const keyOf = (c) => `${c.cardId}|${c.rarity}|${!!c.shiny}`;
  items.forEach((c, i) => { byId.set(c.id, i); const k = keyOf(c); byKey.set(k, byKey.has(k) ? -1 : i); });
  const sameTags = (a, b) => { const x = a || [], y = b || []; return x.length === y.length && x.every((t) => y.includes(t)); };
  // Entrées reconnues par leur identifiant : jamais reprises par un autre exemplaire de la même page.
  const used = new Set(seen.map((r) => byId.get(r.id)).filter((i) => i != null));
  let out = items, changed = 0;
  for (const r of seen) {
    let i = byId.get(r.id);
    if (i == null) {
      const k = keyOf(r), j = byKey.get(k);
      if (j == null || j < 0 || used.has(j)) continue;   // absente localement, plusieurs exemplaires, ou déjà reconnue
      byKey.set(k, -1);                   // une seule reprise d'identifiant par entrée
      used.add(j);
      i = j;
    }
    const c = out[i];
    if (c.id === r.id && !!c.starred === !!r.starred && (c.count || 1) === (r.count || 1) && sameTags(c.tags, r.tags)) continue;
    if (out === items) out = items.slice();
    out[i] = { ...c, id: r.id, tags: r.tags, starred: r.starred, count: r.count, local: false };
    if (c.id !== r.id) { byId.delete(c.id); byId.set(r.id, i); }
    changed += 1;
  }
  return { items: out, changed };
}
/**
 * Rechargement complet de la collection, une fois par jour, APRÈS la pause de nuit (0.50.0 ; avant :
 * au début de la pause, contraire à la règle « pendant la pause, seulement les alertes et les achats »). Réveil dédié
 * 10 à 40 min après la fin de la pause ; secours : contrôle toutes les 30 min. Sans pause de nuit : une fois par jour
 * après 7 h. Jamais pendant une tâche (réessayé au contrôle suivant).
 */
let nightColBusy = false;   // 0.77.0 (revue 23/12) : contrôle de chaque minute + réveil dédié au même instant → un seul passage
async function nightCollectionRefresh() {
  if (nightColBusy) return;
  nightColBusy = true;
  try { await nightCollectionRefreshNow(); } finally { nightColBusy = false; }
}
async function nightCollectionRefreshNow() {
  const st = await settings(), s = await state(), now = Date.now();
  if (!st.nightCollection) return;
  const withPause = st.autoOpen && st.nightPause !== false && s.nightPlan;
  const due = withPause ? (s.dailyCollectionDue || 0) : (new Date().getHours() >= 7 ? now - 1 : 0);
  if (!due || now < due) return;
  if ((s.nightCollectionAt || 0) >= (withPause ? due : now - 20 * 3600000)) return;   // déjà fait pour cette nuit / ce jour
  if (await nightPauseNow()) return;
  const col = await get("collection", null);
  if (!col) return;                                      // jamais chargée : c'est à vous de lancer le 1er chargement
  if (jobActive || importing) return;                    // une tâche tourne : réessayé au contrôle suivant
  await patchState({ nightCollectionAt: now });
  // 0.73.0 (choix du 22/12) : comptes acheteurs — nouveautés seulement chaque jour, lecture complète tous les 7 j
  const fullAt = s.fullCollectionAt || (col && col.complete ? col.loadedAt : 0);
  const full = fullCollectionDue(await get("hubRole", null), fullAt, now);
  await log("info", full ? "Collection : rechargement complet après la pause de nuit (étiquettes et favoris à jour)"
    : "Collection : lecture des nouveautés après la pause de nuit (lecture complète tous les 7 jours)");
  // 0.77.0 : une tâche lancée entre-temps (demande du hub) → rechargement du jour pas perdu, réessayé au contrôle suivant
  runJob("collection", full ? {} : { incremental: true }).then((r) => {
    if (r && r.status === "busy") return patchState({ nightCollectionAt: s.nightCollectionAt || 0 });
  }).catch(() => {});
}
/**
 * 0.73.0 : lecture des NOUVEAUTÉS de la collection (comptes acheteurs, choix du 22/12) — rareté par rareté (le site trie
 * par rareté puis plus récente), arrêt après la page où apparaît une carte déjà connue + une page de sécurité. Cartes
 * nouvelles ajoutées, cartes relues mises à jour (étiquettes, favoris, quantité). Renvoie false si le site ignore le
 * filtre par rareté (→ lecture complète).
 */
async function collectionNews(tabId, opts, cancelled) {
  const prev = await get("collection", null);
  if (!prev || !Array.isArray(prev.items) || !prev.complete) return false;
  const marks = collectionMarks(prev.items);
  const seen = new Map();
  let pages = 0;
  for (const r of SITE_RARITY_ORDER) {
    let extra = false;
    for (let page = 0; page < 300; page++) {
      if (await cancelled()) return true;   // arrêt demandé : rien d'écrit
      const rr = await api(tabId, "GET", `/api/my-collection?sort=rarity&page=${page}&stats=0&rarity=${r}`);
      pages += 1;
      if (rr.status !== 200) throw new Error(`Collection (nouveautés) : erreur ${rr.status} page ${page} (${r})`);
      const list = (rr.json && rr.json.collection) || [];
      if (list.some((x) => x && x.card && x.card.rarity && x.card.rarity !== r)) {
        await log("info", "Collection : le site ignore le filtre par rareté — lecture complète à la place");
        return false;
      }
      for (const c of list.map(collectionRecord)) seen.set(c.id, c);
      const step = contactStep(contactPage(list, extra ? null : marks[r]), extra);
      extra = step.extra;
      if (step.next === "rarity") break;
      await sleep(PAGE_SPACING_MS);
    }
  }
  let added = 0, updated = 0;
  await mutate("collection", null, (cl) => {
    if (!cl || !cl.items) return cl;
    const items = cl.items.map((c) => { const f = seen.get(c.id); if (f) { seen.delete(c.id); updated += 1; return f; } return c; });
    for (const f of seen.values()) { items.push(f); added += 1; }
    return { ...cl, items, loadedAt: Date.now() };
  });
  opts.result = `nouveautés : ${added} carte(s) ajoutée(s), ${updated} relue(s), ${pages} page(s)`;
  await log("info", `Collection : ${opts.result}`);
  return true;
}
/** Vente auto en boucle active au (re)chargement : réveil de secours recréé, et un passage tout de suite. */
async function resumeSellLoop() {
  const l = await get("sellLoop", null);
  if (!l || !l.active) return;
  await chrome.alarms.create(SELL_LOOP_ALARM, { periodInMinutes: 15 });
  bgRefreshAuctions().catch(() => {});   // 0.77.0 : pas pendant la pause de nuit
}
async function rescheduleSnipes() {
  const old = (await state()).snipeTabId;          // onglet d'appui d'avant le rechargement : son script est périmé
  if (old) await chrome.tabs.remove(old).catch(() => {});
  await patchState({ snipeTabId: null });
  for (const sn of await get("snipes", [])) {
    if (sn.status !== "active") continue;
    if (!sn.auctionId) snipeSearch(sn.id).catch(() => {});      // mode boucle en recherche : on cherche tout de suite
    else await scheduleSnipe(sn).catch(() => {});
  }
}

let waitBadgeTimer = null;
let runningOpenedNow = 0;
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || sender.id !== chrome.runtime.id || !sender.tab) return false;
  if (msg.type === "wma-pack-opened" && typeof msg.path === "string") { recordPack(sender.tab.id, msg); return false; }
  if (msg.type === "wma-snipe-event" && typeof msg.sid === "string") { onSnipeEvent(msg).catch(() => {}); return false; }
  if (msg.type === "wma-collection-seen" && Array.isArray(msg.items)) { mergeSeenCollection(msg.items).catch(() => {}); return false; }
  if (msg.type === "wma-site-call" && typeof msg.path === "string") {   // 0.63.0 : format appris (échanges, préférences)
    mutate("siteCalls", [], (l) => [...l, { at: nowIso(), method: msg.method, path: msg.path, body: msg.body, status: msg.status, response: msg.response }].slice(-30)).catch(() => {});
    log("info", `Appel du site relevé (format) : ${msg.method} ${msg.path} → ${msg.status}`).catch(() => {});
    return false;
  }
  if (msg.type === "wma-price-seen") {   // prix demandé par une page du site : compté dans la limite (sous le verrou des prix)
    const t0 = Date.now();
    withLock("priceRate", async () => { const { priceTimes = [] } = await chrome.storage.session.get("priceTimes"); await chrome.storage.session.set({ priceTimes: [...priceTimes.filter((t) => Date.now() - t < 60000), t0] }); }).catch(() => {});
    return false;
  }
  if (msg.type === "wma-wishlist-removed") { log("info", `Liste de souhaits : ${Number(msg.count) || 0} carte(s) possédée(s) retirée(s)${msg.kept ? `, ${Number(msg.kept)} gardée(s)` : ""}`); return false; }
  if (msg.type === "wma-wishlist-cleared") { log("info", `Liste de souhaits vidée (${Number(msg.count) || 0} carte(s)) ; sauvegarde téléchargée avant`); return false; }
  if (msg.type === "wma-wishlist-added") { log("info", `Liste de souhaits : ${Number(msg.count) || 0} carte(s) ajoutée(s) depuis ${String(msg.profile || "").slice(0, 60)}`); return false; }
  if (msg.type === "wma-claim-progress") { patchState({ claiming: { claimed: Number(msg.claimed) || 0, at: Date.now() } }); return false; }
  if (msg.type === "wma-live-progress") { runningOpenedNow = Number(msg.opened) || 0; patchState({ runningOpened: runningOpenedNow, runningWait: null }); badge(String(msg.opened)); return false; }
  if (msg.type === "wma-live-wait") {
    const until = Number(msg.until) || Date.now() + 6000;
    patchState({ runningWait: { reason: String(msg.reason || ""), until } });
    // Chrono sur l'icône (secondes restantes), visible même popup fermée.
    clearInterval(waitBadgeTimer);
    const tick = () => { const left = Math.max(0, Math.ceil((until - Date.now()) / 1000)); badge(`${left}s`); if (!left) clearInterval(waitBadgeTimer); };
    tick();
    waitBadgeTimer = setInterval(tick, 1000);
    log("info", `Ouverture en direct : ${msg.reason}, attente de 6 s`);
    return false;
  }
  if (msg.type === "wma-bid-wait") { log("info", "Enchère auto : fenêtre du site après le clic sur « Miser » (vérification ?), attente de 6 s au plus sans y toucher"); return false; }
  if (msg.type === "wma-live-wait-end") { clearInterval(waitBadgeTimer); patchState({ runningWait: null }); badge("…"); return false; }
  return false;
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.cmd || sender.id !== chrome.runtime.id || msg.type === "wma-api") return false;
  // R1 appliqué techniquement (revue tierce du 13/12) : depuis un onglet du site, seules les commandes de la barre de
  // raccourcis, du panneau 🎯 et des pastilles de prix ; ventes, défausse, étiquetage, transfert… seulement depuis les
  // pages de l'extension (popup, tableau de bord).
  if (sender.tab && !String(sender.url || "").startsWith(chrome.runtime.getURL("")) && !SITE_TAB_CMDS.has(msg.cmd)) return false;
  const handlers = {
    // 0.77.0 : écriture différée abandonnée ; 0.79.0 : écriture ou relecture de la table en cours attendue (le tableau de
    // bord vide puis remplit la table juste après)
    importBegin: async () => { importing = true; colStore.cancel(); await colStore.idle(); colStore.forget(); await chrome.alarms.clearAll(); return { ok: true }; },
    importAbort: async () => { importing = false; setTimeout(() => reloadExtension().catch(() => chrome.runtime.reload()), 300); return { ok: true }; },   // redémarrage : toutes les alarmes replanifiées
    // 0.77.0 (validation 23/12) : avant « Exporter tout » : collection en attente écrite (faite par la réponse, voir « done »)
    // 0.79.0 : et collection rangée dans la table (migration faite) : le tableau de bord la lit ensuite dans la table
    flushCollection: async () => { await readCollection(); return { ok: true }; },
    // 0.79.0 : copie réduite de la collection pour un onglet du site (content.js ne peut pas lire la base de
    // l'extension), demandée seulement quand « colRev » change. Remise à plus tard si une enchère auto mise dans la minute.
    collectionLite: async () => ((await snipeBidSoon(60000)) ? { later: true } : { items: await colStore.lite() }),
    saveSettings: async () => {
      const before = await settings();
      // 0.43.0 (relecture du 19/12) : écriture sous le verrou « settings » (une écriture du service worker au même moment
      // n'est plus écrasée).
      const after = await mutate("settings", {}, (cur) => {
        const a = { ...before, ...cur, ...msg.settings };
        if (a.wishWatch === false) a.wishSnipe = false;   // l'enchère auto « liste de souhaits » repose sur cette surveillance
        return a;
      });
      // Surveillance de la liste de souhaits coupée : on efface l'affichage (bouton de la barre, bloc du tableau de bord).
      if (msg.settings && msg.settings.wishWatch === false) await chrome.storage.local.remove(["wishSales"]);
      await syncWishAlarm();
      // L'ouverture automatique n'est replanifiée que si un de SES réglages change (sinon, cocher une case sans
      // rapport décalait la prochaine ouverture).
      if (["autoOpen", "minMinutes", "maxMinutes", "openTiming", "nightPause"].some((k) => before[k] !== after[k]) || msg.settings === undefined
        || Object.keys(msg.settings || {}).length === 0) await schedule();
      return { ok: true };
    },
    openNow: () => openPacks("manual"),
    releaseStaleRun: () => releaseStaleRun().then((done) => ({ ok: true, done })),
    claimAchievements: () => claimAchievements(),
    refreshWishSales: () => refreshWishSales(!!msg.force),
    snapshot: () => dailySnapshot(!!msg.force),
    openDashboard: async () => {
      const tab = /^[a-z]+$/.test(String(msg.tab || "")) ? msg.tab : "ranking";
      const url = chrome.runtime.getURL(`dashboard.html#${tab}`);
      // Filtre par préfixe plutôt qu'un motif d'URL : Firefox refuse les motifs « moz-extension:// » dans tabs.query.
      const base = chrome.runtime.getURL("dashboard.html");
      const open = ((await chrome.tabs.query({ url: `${base}*` }).catch(() => null))
        || (await chrome.tabs.query({}).catch(() => []))).find((t) => (t.url || "").startsWith(base));
      if (open) { await chrome.tabs.update(open.id, { url, active: true }); await chrome.windows.update(open.windowId, { focused: true }).catch(() => {}); }
      else await chrome.tabs.create({ url, active: true });
      return { ok: true };
    },
    resume: async () => { await patchState({ paused: false, pauseReason: null, failures: 0 }); await schedule(); return { ok: true }; },
    startJob: () => { runJob(msg.kind, msg.opts || {}); return { ok: true }; },  // en tâche de fond
    cancelJob: async () => {
      if (!jobActive) { await releaseStaleRun(); return { ok: true }; }   // plus aucune boucle : on libère directement
      const j = (await state()).job || {}; await patchState({ job: { ...j, cancel: true } }); return { ok: true };
    },
    priceRows: () => priceForRows(msg.rows || []),
    snipeAdd: () => snipeAdd(msg),
    snipeCancel: () => snipeCancel(msg.id),
    snipeBudget: () => snipeBudgetOk(String(msg.sid || ""), Number(msg.amount) || 0),
    priceOf: () => (/^[0-9a-f-]{36}$/.test(String(msg.cardId)) && /^(L|UR|SR|R|PC|C)$/.test(String(msg.rarity))
      ? withSiteTab((tabId) => fetchPrice(tabId, msg.cardId, msg.rarity)) : { error: "carte invalide" }),
    readWishlist: () => readWishlist(),
    sellLoopPreview: () => sellLoopPreview(msg),
    sellLoopStart: () => sellLoopStart(msg),
    sellLoopStop: () => sellLoopStop(),
    fixedSaleStart: () => fixedSaleStart(msg, "tableau de bord"),
    fixedSaleStop: () => fixedSaleStop(String(msg.key || ""), "tableau de bord"),
    // Réglages « Non vendu » modifiables pendant une campagne (sans la redémarrer).
    sellLoopSet: async () => {
      const p = sellLoopParams(msg);
      await mutate("sellLoop", null, (l) => (l ? { ...l, unsoldTours: p.unsoldTours, floorTours: p.floorTours, minSales: p.minSales, prudentMult: p.prudentMult, toursByRarity: p.toursByRarity, stepPct: p.stepPct } : l));
      return { ok: true };
    },
    // Échanges (demande du 01/12) : prix des cartes d'un échange ou d'une carte sélectionnée (1 requête par carte au plus, cache 7 jours).
    pricesFor: async () => {
      const cards = (msg.cards || []).filter((c) => c && /^[0-9a-f-]{36}$/.test(String(c.cardId)) && /^(L|UR|SR|R|PC|C)$/.test(String(c.rarity))).slice(0, 40);
      if (!cards.length) return {};
      await withSiteTab((tabId) => fetchPrices(tabId, cards));
      const keys = cards.map((c) => priceKey(c.cardId, c.rarity));
      const got = await db.getMany("prices", keys);
      return Object.fromEntries(keys.map((k) => [k, priceLabel(got[k])]));
    },
    // Prix moyen affiché sur les cartes du site : lecture du cache local uniquement, AUCUNE requête au site (R5).
    priceLabels: async () => {
      const keys = (msg.keys || []).filter((k) => typeof k === "string" && /^[0-9a-f-]{36}\|[A-Z]{1,3}$/.test(k)).slice(0, 500);
      const got = keys.length ? await db.getMany("prices", keys) : {};
      return Object.fromEntries(keys.map((k) => [k, priceLabel(got[k])]));
    },
    sellPreview: () => sellPreview(msg.rows || []),
    refreshAuctions: () => refreshAuctions(!!msg.force),
    cancelAuction: () => cancelAuction(msg.auctionId),
    refreshCard: () => withSiteTab((tabId) => refreshCard(tabId, msg.card || {})),
    tagCollection: () => withSiteTab((tabId) => applyTagPlan(tabId, msg.plan || []), { needsApp: true }),
    discardConfirm: () => discardConfirm(msg.items || []),
    sellConfirm: () => sellConfirm(msg.items || []),
    clearPulls: async () => { await db.clearPulls(); await set({ pullAgg: null }); await bump("pulls"); return { ok: true }; },
  };
  const h = handlers[msg.cmd];
  if (!h) return false;
  // 0.77.0 (revue 23/12) : action demandée par une page (vente, défausse, étiquettes…) → collection écrite tout de suite
  // (pas d'écriture différée de 20 s) : le tableau de bord, qui la relit dans chrome.storage, l'affiche aussitôt.
  // 0.77.0 (validation 23/12) : pas pour les demandes des onglets du site (pastilles de prix « priceLabels » / « pricesFor »,
  // jusqu'à toutes les 1,5 s pendant une ouverture de paquets ou sur la page Échanges) : chacune forçait l'écriture de toute
  // la collection (gros compte : 11 Mo) dès qu'elle avait changé, soit une écriture par paquet ouvert — l'écriture différée ne servait plus.
  const fromSite = !!sender.tab && !String(sender.url || "").startsWith(chrome.runtime.getURL(""));
  const done = (r) => (fromSite ? Promise.resolve() : flushCollection().catch(() => {})).then(() => sendResponse(r));
  Promise.resolve(h()).then(done, (e) => done({ error: String(e && e.message || e) }));
  return true;
});

// 0.69.1 (22/12) : le code du service worker correspond-il à la version du manifeste ? Chrome redémarré juste après une
// publication a gardé l'ANCIEN script (manifeste 0.69.0, code 0.68.1 : demandes « tradeReceive » ignorées sans réponse).
// Sinon : rechargement de l'extension (au plus une fois toutes les 10 min). BG_VERSION = version du manifeste (test).
const BG_VERSION = "0.80.0";
(async () => {
  const mv = chrome.runtime.getManifest().version;
  if (mv === BG_VERSION) return;
  const { codeFixAt = 0 } = await chrome.storage.local.get("codeFixAt");
  if (Date.now() - codeFixAt < 10 * 60000) return;
  await chrome.storage.local.set({ codeFixAt: Date.now() });
  await log("warn", `Code de l'extension (${BG_VERSION}) différent de sa version (${mv}) : rechargement`);
  await reloadExtension();
})().catch(() => {});
