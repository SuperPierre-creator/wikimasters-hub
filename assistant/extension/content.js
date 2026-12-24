// WikiMasters Assistant — content script injecté sur https://www.wiki-masters.com/*
// Rôle : exécuter les appels API demandés par l'extension avec la session du site.
// Routes /api/* : cookies envoyés par le navigateur, rien n'est lu.
// Étiquettes (choix de l'utilisateur, 30/11/2026) : le site n'a pas de route /api pour les étiquettes ; il écrit
// directement dans sa base Supabase avec le jeton de session. Ce script lit alors le jeton du cookie du site,
// au moment de l'appel, et ne l'envoie QU'À la base Supabase du site. Le jeton n'est jamais stocké ni transmis
// au reste de l'extension. Seules 9 opérations fixes sont possibles : lister / créer des étiquettes, étiqueter, retirer une étiquette de SES cartes (16/12), lire des descriptions de cartes, ajouter des cartes à SA liste de souhaits, en retirer, la vider, compter SES succès à réclamer (demandes du 30/11).
(() => {
  "use strict";
  if (window.__wmaContent) return;   // déjà injecté dans cette page
  window.__wmaContent = true;
  // Après un rechargement de l'extension, l'ancienne copie de ce script reste active dans les pages déjà ouvertes
  // (copie « orpheline », ex. l'onglet /pulls jamais rechargé) : elle retire alors SES éléments et s'arrête (0.8.5).
  const INST = Math.random().toString(36).slice(2);
  const alive = () => { try { return !!chrome.runtime.id; } catch (_e) { return false; } };
  // Envoi au service worker : une copie orpheline (extension rechargée) ne lève plus « Extension context invalidated »
  // (erreur synchrone, non rattrapée par .catch) ; elle reçoit simplement null (0.28.1).
  const toBg = (m) => { if (!alive()) return Promise.resolve(null); try { return chrome.runtime.sendMessage(m); } catch (_e) { return Promise.resolve(null); } };
  const timers = [];
  const mark = (el) => { el.dataset.wmaUi = INST; return el; };
  const every = (fn, ms) => { timers.push(setInterval(() => {
    if (!alive()) { timers.forEach(clearInterval); document.querySelectorAll(`[data-wma-ui="${INST}"]`).forEach((el) => el.remove()); return; }
    fn();
  }, ms)); };
  // 0.77.0 (revue 23/12) : AUCUN écouteur chrome.storage.onChanged dans la page. Un tel écouteur reçoit TOUTES les écritures
  // de l'extension avec l'ancienne ET la nouvelle valeur, dont la collection entière (gros compte : 12,7 Mo). Mesuré sur un banc
  // (Chrome 159, collection de 12 Mo) : 150 à 390 ms de calcul par onglet du site et par écriture, +20 à 30 Mo de mémoire, et
  // l'écriture du service worker 2 à 3 fois plus lente avec 4 onglets à l'écoute (0,6 s → 1,2-1,7 s). Les petites clés sont
  // relues et comparées (toutes les 3 s ; 15 s pour les plus grosses) ; les traitants reçoivent la même forme qu'avant
  // ({ clé: { newValue } }, "local"). La collection n'est relue qu'à la demande (voir colRev dans le bloc des prix).
  const STORE_FAST = ["settings", "state", "wishSales", "dbRev", "siteSound", "siteHoliday", "colRev"];
  const STORE_SLOW = ["tagLog", "sharedKw", "pullAgg"];
  const storeFns = [];                 // [traitant, clés suivies]
  const storeSig = new Map();          // clé → dernière valeur vue (JSON) ; lecture de départ faite avant celles des blocs
  const onStore = (keys, fn) => { storeFns.push([fn, new Set(keys)]); };
  async function pollStore(keys, first = false) {
    let got;
    try { got = await chrome.storage.local.get(keys); } catch (_e) { return; }   // extension rechargée : la copie s'arrête
    const ch = {};
    for (const k of keys) {
      const sig = got[k] === undefined ? undefined : JSON.stringify(got[k]);
      if (!first && sig !== storeSig.get(k)) ch[k] = { newValue: got[k] };
      storeSig.set(k, sig);
    }
    const changed = Object.keys(ch);
    if (!changed.length || !alive()) return;
    for (const [fn, ks] of storeFns) if (changed.some((k) => ks.has(k))) { try { fn(ch, "local"); } catch (_e) { /* traitant suivant */ } }
  }
  // Lecture de départ AVANT celles des blocs ci-dessous (traitées dans l'ordre) : aucun changement ne peut passer entre les deux.
  pollStore([...STORE_FAST, ...STORE_SLOW], true);
  every(() => pollStore(STORE_FAST), 3000);
  every(() => pollStore(STORE_SLOW), 15000);
  // Liste blanche : seules ces routes peuvent être appelées par l'extension.
  const ALLOWED = [
    { method: "GET", re: /^\/api\/my-collection(\/stats)?(\?.*)?$/ },
    { method: "GET", re: /^\/api\/marketplace\/cards\/[0-9a-f-]{36}\/(price-history|sales)$/ },
    { method: "GET", re: /^\/api\/marketplace\/mine(\?.*)?$/ },
    { method: "GET", re: /^\/api\/marketplace\?page=1&limit=1&sort=recent&mine=1$/ },  // mes enchères en cours
    { method: "POST", re: /^\/api\/marketplace$/ },
    { method: "DELETE", re: /^\/api\/marketplace\/[0-9a-f-]{36}$/ },        // annuler une de mes enchères
    { method: "POST", re: /^\/api\/user-cards\/bulk-discard$/ },            // défausse (définitive)
    { method: "GET", re: /^\/api\/notifications$/ },                         // notifications du site (liste de souhaits en vente)
    { method: "GET", re: /^\/api\/marketplace\/[0-9a-f-]{36}$/ },           // détail d'une enchère
    { method: "GET", re: /^\/api\/wikibidous$/ },                            // solde (instantané quotidien)
    { method: "POST", re: /^\/api\/achievements\/check$/ },                 // synchronisation des succès (comme la page Succès)
    // Enchères automatiques (01/12) : recherche des enchères d'une même carte (mode « en boucle »)
    { method: "GET", re: /^\/api\/marketplace\?page=1&limit=50&sort=recent&q=[^&]+&rarity=(L|UR|SR|R|PC|C)$/ },
    // Vente en boucle (01/12) : échanges en attente (cartes engagées : le site refuse de les mettre en vente, 409)
    { method: "GET", re: /^\/api\/trades$/ },
    // Échange automatique (0.67.0 ; format relevé sur un échange fait à la main le 21/12) : créer, lire ceux en attente, accepter
    { method: "POST", re: /^\/api\/trades$/ },
    { method: "GET", re: /^\/api\/trades\?active=1$/ },
    { method: "PATCH", re: /^\/api\/trades\/[0-9a-f-]{36}$/ },
    // Progression (01/12) : lecture de MA liste de souhaits, page par page (comme la page Toutes les cartes)
    { method: "GET", re: /^\/api\/cards\?page=\d{1,3}&sort=rarity&wishlist=1$/ },
  ];

  // ------------------------------------------------------------------ Supabase du site (étiquettes)
  let supaCfg = null; // { url, key } : adresse et clé publique « anon » trouvées dans le code du site

  async function findSupabaseConfig() {
    if (supaCfg) return supaCfg;
    const saved = (await chrome.storage.local.get("supaCfg")).supaCfg;
    if (saved && saved.url && saved.key && Date.now() - saved.at < 7 * 86400000) return (supaCfg = saved);
    const srcs = [...document.querySelectorAll("script[src]")].map((x) => x.src).filter((u) => u.startsWith(location.origin + "/_next/"));
    for (const u of srcs) {
      const t = await fetch(u).then((r) => r.text()).catch(() => "");
      const m = t.match(/https:\/\/[a-z0-9]{20}\.supabase\.co/);
      if (!m) continue;
      for (const j of t.matchAll(/eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g)) {
        try {
          if (JSON.parse(b64(j[0].split(".")[1])).role === "anon") {
            supaCfg = { url: m[0], key: j[0], at: Date.now() };
            await chrome.storage.local.set({ supaCfg });
            return supaCfg;
          }
        } catch (_e) { /* autre jeton */ }
      }
    }
    throw new Error("Configuration de la base du site introuvable (le site a peut-être changé)");
  }

  function b64(s) {
    s = s.replace(/-/g, "+").replace(/_/g, "/");
    return decodeURIComponent(escape(atob(s + "===".slice((s.length + 3) % 4))));
  }

  /** Session du site, lue dans le cookie sb-<ref>-auth-token (éventuellement découpé en .0, .1…). */
  function session(ref) {
    const jar = Object.fromEntries(document.cookie.split(";").map((c) => c.trim()).filter(Boolean)
      .map((c) => { const i = c.indexOf("="); return [c.slice(0, i), decodeURIComponent(c.slice(i + 1))]; }));
    const base = `sb-${ref}-auth-token`;
    let raw = jar[base];
    if (!raw) { raw = ""; for (let i = 0; jar[`${base}.${i}`] !== undefined; i++) raw += jar[`${base}.${i}`]; }
    if (!raw) throw new Error("Session WikiMasters introuvable : connectez-vous au site");
    const json = JSON.parse(raw.startsWith("base64-") ? b64(raw.slice(7)) : raw);
    const token = json.access_token;
    const payload = JSON.parse(b64(token.split(".")[1]));
    if (payload.exp * 1000 < Date.now() + 30000) throw new Error("SESSION_EXPIRED");
    return { token, userId: payload.sub };
  }

  async function supa(op, args) {
    const cfg = await findSupabaseConfig();
    const ref = cfg.url.slice(8, 28);
    const { token, userId } = session(ref);
    const headers = { apikey: cfg.key, Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" };
    let url, init;
    if (op === "listTags") {
      url = `${cfg.url}/rest/v1/tags?select=id,name,color&user_id=eq.${userId}&order=name.asc`;
      init = { method: "GET", headers };
    } else if (op === "cardSummaries") {
      // Lecture seule : description longue (résumé Wikipédia) de cartes génériques, 100 au plus par appel.
      const ids = (args.ids || []).filter((x) => /^[0-9a-f-]{36}$/.test(x)).slice(0, 100);
      if (!ids.length) return { status: 200, json: [] };
      url = `${cfg.url}/rest/v1/cards?select=id,summary&id=in.(${ids.join(",")})`;
      init = { method: "GET", headers };
    } else if (op === "addWishlist") {
      // Ajout à la liste de souhaits de l'utilisateur (comme le bouton du site), 100 cartes génériques au plus par appel.
      const ids = [...new Set((args.cardIds || []).filter((x) => /^[0-9a-f-]{36}$/.test(x)))].slice(0, 100);
      if (!ids.length) return { status: 201, json: null };
      url = `${cfg.url}/rest/v1/wishlist_items`;
      init = { method: "POST", headers: { ...headers, Prefer: "return=minimal" }, body: JSON.stringify(ids.map((card_id) => ({ user_id: userId, card_id }))) };
    } else if (op === "pendingAchievements") {
      // Lecture seule : SES succès débloqués non encore réclamés (pour la réclamation automatique après ouverture).
      url = `${cfg.url}/rest/v1/user_achievements?select=achievement_id&user_id=eq.${userId}&claimed_at=is.null`;
      init = { method: "GET", headers };
    } else if (op === "removeWishlist") {
      // Retire des cartes de SA liste de souhaits (filtre user_id), 100 cartes génériques au plus par appel.
      const ids = [...new Set((args.cardIds || []).filter((x) => /^[0-9a-f-]{36}$/.test(x)))].slice(0, 100);
      if (!ids.length) return { status: 204, json: null };
      url = `${cfg.url}/rest/v1/wishlist_items?user_id=eq.${userId}&card_id=in.(${ids.join(",")})`;
      init = { method: "DELETE", headers: { ...headers, Prefer: "return=minimal" } };
    } else if (op === "clearWishlist") {
      // Vide la liste de souhaits de l'utilisateur (uniquement la sienne : filtre user_id).
      url = `${cfg.url}/rest/v1/wishlist_items?user_id=eq.${userId}`;
      init = { method: "DELETE", headers: { ...headers, Prefer: "return=minimal" } };
    } else if (op === "createTag") {
      const name = String(args.name || "").trim().slice(0, 40);
      if (!name) throw new Error("Nom d'étiquette vide");
      url = `${cfg.url}/rest/v1/tags?select=id,name,color`;
      init = { method: "POST", headers: { ...headers, Prefer: "return=representation" },
               body: JSON.stringify({ user_id: userId, name, color: /^#[0-9a-f]{6}$/i.test(args.color) ? args.color : "#c084fc" }) };
    } else if (op === "addTags") {
      const rows = (args.rows || []).filter((r) => /^[0-9a-f-]{36}$/.test(r.user_card_id) && /^[0-9a-f-]{36}$/.test(r.tag_id))
        .map((r) => ({ user_card_id: r.user_card_id, tag_id: r.tag_id }));
      if (!rows.length) return { status: 200, json: [] };
      url = `${cfg.url}/rest/v1/user_card_tags?on_conflict=user_card_id,tag_id`;
      init = { method: "POST", headers: { ...headers, Prefer: "resolution=ignore-duplicates" }, body: JSON.stringify(rows) };
    } else if (op === "removeTags") {
      // Retire UNE étiquette de cartes (demande du 16/12, récap du PC). 100 exemplaires au plus ; les lignes réellement
      // supprimées sont renvoyées (une ligne refusée par les droits du site n'est pas comptée comme retirée).
      const ids = [...new Set((args.ids || []).filter((x) => /^[0-9a-f-]{36}$/.test(x)))].slice(0, 100);
      if (!ids.length || !/^[0-9a-f-]{36}$/.test(String(args.tagId))) return { status: 200, json: [] };
      url = `${cfg.url}/rest/v1/user_card_tags?tag_id=eq.${args.tagId}&user_card_id=in.(${ids.join(",")})&select=user_card_id`;
      init = { method: "DELETE", headers: { ...headers, Prefer: "return=representation" } };
    } else {
      throw new Error(`Opération non autorisée : ${op}`);
    }
    const res = await fetch(url, { ...init, credentials: "omit" });
    let json = null;
    try { json = await res.json(); } catch (_e) { /* corps vide */ }
    return { status: res.status, json };
  }

  // ------------------------------------------------------------------ ouverture EN DIRECT (comme l'utilisateur)
  // Constaté le 30/11/2026 sur /pulls : Espace = ouvrir le paquet (carte 1/5) ; Espace ×4 = cartes 2 à 5 (« Continuer ») ;
  // Espace de plus = retour à l'écran du paquet. À 0 paquet, Espace ne fait rien (le bouton payant n'est jamais touché).
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rnd = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
  let pendingPack = null;

  window.addEventListener("message", (e) => {
    if (e.source !== window || e.origin !== location.origin || !e.data || e.data.__wma !== "pack" || !alive()) return;   // copie orpheline : rien
    const d = { path: String(e.data.path), status: Number(e.data.status), json: e.data.json };
    // Toute ouverture (par l'extension OU à la main sur le site) est transmise pour l'historique, les prix et les étiquettes.
    toBg({ type: "wma-pack-opened", ...d }).catch(() => {});
    if (pendingPack) { const f = pendingPack; pendingPack = null; f(d); }
  });

  const text = () => document.body ? document.body.innerText : "";
  const packCount = () => { const m = text().match(/(\d+)\s*\/\s*(\d+)\s*\n?\s*paquets? disponibles?/i); return m ? Number(m[1]) : null; };
  const revealing = () => /Carte\s*\d\s*\/\s*\d/.test(text());
  const onPackScreen = () => location.pathname === "/pulls" && /Ouvrir un paquet/.test(text()) && !revealing() && packCount() !== null;
  // Fenêtre bloquante visible (hors affichage des cartes du paquet, qui n'en est pas une).
  const modalOpen = () => !revealing() && [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')]
    .some((d) => d.offsetParent !== null || getComputedStyle(d).position === "fixed");
  const space = () => window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true, cancelable: true }));
  async function waitFor(pred, ms) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (pred()) return true; await sleep(250); } return pred(); }

  // Règle de l'utilisateur (30/11) : fenêtre ou vérification du site → attendre 6 s UNE fois, continuer si la page est
  // de nouveau utilisable (la vérification se valide souvent toute seule), sinon arrêter.
  const WAIT_MS = 6000;
  /** Attente unique de 6 s, annoncée avec l'heure de fin (chrono dans la popup). */
  async function pause20(reason) {
    toBg({ type: "wma-live-wait", reason, until: Date.now() + WAIT_MS }).catch(() => {});
    await sleep(WAIT_MS);
    toBg({ type: "wma-live-wait-end" }).catch(() => {});
  }
  async function waitModalGone() {
    if (modalOpen()) await pause20("fenêtre du site ouverte");
    return !modalOpen();
  }

  /** Révèle les cartes affichées (Espace à rythme humain) jusqu'au retour à l'écran du paquet. */
  async function revealCards() {
    await waitFor(revealing, 5000);
    for (let k = 0; k < 8 && !onPackScreen(); k++) {
      await sleep(rnd(900, 1700));
      if (modalOpen()) { await waitModalGone(); continue; }
      if (!onPackScreen()) space();
    }
    return waitFor(onPackScreen, 8000);
  }

  /**
   * Ouverture en direct. À chaque tour, on regarde ce que le site affiche :
   *  - cartes d'un paquet (« Carte k / 5 ») : on les révèle (cas constaté le 30/11 : après une vérification qui se
   *    valide seule, le SITE ouvre le paquet de lui-même, et l'extension doit simplement continuer) ;
   *  - fenêtre ou écran du paquet absent : UNE attente de 6 s, puis on continue si possible, sinon on arrête ;
   *  - écran du paquet : Espace (s'il reste des paquets).
   */
  // Durée maximale d'une ouverture (04/12) : en fenêtre cachée, Chrome ralentit fortement les minuteries de la page
  // (constaté : 1 tour toutes les 9 min pendant 1 h 30). Au-delà de 12 min, on arrête.
  const LIVE_MAX_MS = 12 * 60000;
  let liveStopAt = Infinity;
  let liveBusy = false;   // une seule boucle d'ouverture à la fois dans la page (revue tierce du 13/12)
  async function liveOpen(max) {
    if (liveBusy) return { opened: 0, unrecorded: 0, stopped: "busy" };
    liveBusy = true;
    liveStopAt = Date.now() + LIVE_MAX_MS;
    try { return await liveOpenLoop(max); } finally { liveStopAt = Infinity; liveBusy = false; }
  }
  async function liveOpenLoop(max) {
    let opened = 0;
    let unrecorded = 0;
    let waited = false;            // une seule attente de 6 s d'affilée ; remise à zéro dès que ça repart
    let lastResponse = null;
    for (let step = 0; step < max * 3 && opened < max; step++) {
      if (Date.now() > liveStopAt) return { opened, unrecorded, stopped: "error", message: "ouverture arrêtée après 12 min (page ralentie ou bloquée)" };
      if (revealing()) {
        if (await revealCards()) { waited = false; await sleep(rnd(2000, 4500)); continue; }
      }
      if (modalOpen() || !(await waitFor(() => onPackScreen() || revealing(), 15000))) {
        if (revealing()) continue;
        if (waited) {
          if (lastResponse) return { opened, unrecorded, stopped: "response", status: lastResponse.status, json: lastResponse.json };
          return { opened, unrecorded, stopped: modalOpen() ? "modal" : "notready", message: "Le site bloque toujours l'ouverture après 6 s" };
        }
        waited = true;
        await pause20("écran du paquet absent (vérification ou fenêtre du site ?)");
        continue;
      }
      if (revealing()) continue;
      if (packCount() === 0) return { opened, unrecorded, stopped: "empty" };
      const result = new Promise((res) => { pendingPack = res; setTimeout(() => { if (pendingPack === res) { pendingPack = null; res(null); } }, 12000); });
      space();
      const r = await result;
      if (r && r.status === 200 && r.json && Array.isArray(r.json.cards)) {
        opened += 1; waited = false; lastResponse = null;
        toBg({ type: "wma-live-progress", opened }).catch(() => {});
        if (await revealCards()) await sleep(rnd(2000, 4500));
        continue;
      }
      if (!r && revealing()) {          // paquet ouvert mais réponse non captée : on continue quand même
        opened += 1; unrecorded += 1; waited = false;
        toBg({ type: "wma-live-progress", opened }).catch(() => {});
        continue;
      }
      // Refus (vérification demandée…) ou pas de réponse : UNE attente de 6 s, puis on regarde de nouveau l'écran
      // (le site a souvent ouvert le paquet tout seul entre-temps).
      lastResponse = r && r.json && (r.json.code === "human_verification_required" || r.json.human_verification_required === true) ? r : null;
      if (r && !lastResponse && r.status !== 200) return { opened, unrecorded, stopped: "response", status: r.status, json: r.json };
      if (waited) return lastResponse ? { opened, unrecorded, stopped: "response", status: r.status, json: r.json }
        : { opened, unrecorded, stopped: "error", message: "Le site n'a pas répondu à l'ouverture" };
      waited = true;
      await pause20(lastResponse ? "vérification demandée par le site" : "pas de réponse du site");
      if (revealing()) {                // le site a ouvert le paquet de lui-même après la vérification
        opened += 1; waited = false; lastResponse = null;
        toBg({ type: "wma-live-progress", opened }).catch(() => {});
      }
    }
    return { opened, unrecorded, stopped: "max" };
  }

  // ------------------------------------------------------------------ profil d'un ami : liste de souhaits
  // Sur /profile/<pseudo>, un bouton ajoute à MA liste de souhaits toutes les cartes du filtre affiché (étiquette,
  // rareté, recherche) que je ne possède pas (champ owned_by_viewer de l'API), sauf celles déjà dans la liste.
  let profileQuery = null;   // { path, search } : dernière requête de collection du site sur cette page
  window.addEventListener("message", (e) => {
    if (e.source !== window || e.origin !== location.origin || !e.data || e.data.__wma !== "profileQuery") return;
    profileQuery = { path: String(e.data.path), search: String(e.data.search || "") };
    if (wishBtn) wishBtn.textContent = "★ Ajouter les cartes non possédées (filtre affiché) à ma liste de souhaits";
  });
  let wishBtn = null, wishPanel = null;
  // async + throw (0.27.1) : dans Firefox, renvoyer une promesse rejetée dans un .then() de fetch masque l'erreur
  // (« non-unwrappable cross-compartment wrapper »).
  // 0.77.0 (revue 23/12) : lectures de pages (profil d'un ami, liste de souhaits) espacées de 2,5 s au moins (≤ 24 / min ; avant :
  // 0,4 s, soit jusqu'à 150 / min sur une grosse liste, au-delà de la limite du site ~30 / min → refus « automation_limit ») et
  // comptées dans la limite du compte (service worker), comme les autres requêtes faites depuis la page.
  let pageReadAt = 0, pageGap = { at: 0, ms: 2500 };
  // 0.77.0 (validation 23/12) : écart réglé sur le plafond du compte donné par le hub (« siteRate ») : un compte récent
  // (12 / min) lit une page toutes les 5,5 s (2,5 s = 24 / min dépassait son plafond, le site le bloque vers 15 / min).
  const pageGapMs = async () => {
    if (Date.now() - pageGap.at < 60000) return pageGap.ms;
    let lim = 25;
    try { const rl = (await chrome.storage.local.get("siteRate")).siteRate; if (rl && Number(rl.limit) > 1) lim = Math.min(25, Number(rl.limit)); } catch (_e) { /* plafond normal */ }
    pageGap = { at: Date.now(), ms: Math.max(2500, Math.ceil(60000 / (lim - 1))) };
    return pageGap.ms;
  };
  const getJson = async (u) => {
    const gap = pageReadAt + await pageGapMs() - Date.now();
    if (gap > 0) await sleep(gap);
    pageReadAt = Date.now();
    toBg({ type: "wma-price-seen" }).catch(() => {});
    const r = await fetch(u, { credentials: "include", headers: { Accept: "application/json" } });
    if (!r.ok) throw new Error(r.status === 401 ? "HTTP 401 : connectez-vous au site dans ce navigateur" : `HTTP ${r.status}`);
    return r.json();
  };

  async function wishCandidates() {
    if (!profileQuery) throw new Error("Affichez d'abord l'onglet Collection du profil (avec le filtre voulu).");
    const params = new URLSearchParams(profileQuery.search);
    const notOwned = new Map();
    let total = 0;
    for (let page = 0; page < 400; page++) {
      params.set("page", String(page));
      const j = await getJson(`${profileQuery.path}?${params}`);
      const list = j.collection || [];
      if (!list.length) break;
      total += list.length;
      for (const x of list) if (!x.owned_by_viewer && x.card_id && !notOwned.has(x.card_id)) notOwned.set(x.card_id, x.card || {});
    }
    const already = new Set();
    for (let page = 0; page < 400; page++) {
      const j = await getJson(`/api/cards?page=${page}&sort=rarity&wishlist=1`);
      const list = j.cards || [];
      if (!list.length) break;
      list.forEach((c) => already.add(c.id));
      if (list.length < 50) break;
    }
    const toAdd = [...notOwned.entries()].filter(([id]) => !already.has(id));
    return { total, notOwned: notOwned.size, already: notOwned.size - toAdd.length, toAdd };
  }

  function closeWishPanel() { if (wishPanel) { wishPanel.remove(); wishPanel = null; } }
  function wishBox(html) {
    closeWishPanel();
    wishPanel = mark(document.createElement("div"));
    wishPanel.style.cssText = "position:fixed;right:18px;bottom:70px;z-index:2147483646;max-width:380px;background:#171e2d;color:#e5e9f2;border:1px solid #34d399;border-radius:12px;padding:12px 14px;font:13px system-ui,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.5)";
    wishPanel.innerHTML = html;
    document.body.appendChild(wishPanel);
    return wishPanel;
  }
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

  async function onWishClick() {
    wishBtn.disabled = true;
    wishBox("<b>WikiMasters Assistant</b><br>Lecture des cartes du filtre affiché…");
    try {
      const c = await wishCandidates();
      if (!c.toAdd.length) {
        wishBox(`<b>Liste de souhaits</b><br>${c.total} carte(s) dans le filtre, ${c.total - c.notOwned} déjà possédée(s), ${c.already} déjà dans la liste : rien à ajouter.<br><button data-x style="margin-top:8px">Fermer</button>`)
          .querySelector("[data-x]").onclick = closeWishPanel;
        return;
      }
      // Choix des raretés à ajouter (demande du 01/12) : sur le site, chaque carte a UNE rareté fixe, donc une entrée
      // de la liste de souhaits correspond à une seule rareté. Cases cochées par défaut = dernier choix (ou toutes).
      const ORDER = ["L", "UR", "SR", "R", "PC", "C"];
      const byR = c.toAdd.reduce((m, [, card]) => ((m[card.rarity || "?"] = (m[card.rarity || "?"] || 0) + 1), m), {});
      const rars = Object.keys(byR).sort((a, b) => (ORDER.indexOf(a) + 99) % 99 - (ORDER.indexOf(b) + 99) % 99);
      let saved = null;
      try { saved = (await chrome.storage.local.get("wishRarities")).wishRarities; } catch (_e) { /* sans importance */ }
      const box = wishBox(`<b data-head></b><br>
        <span style="opacity:.75">${c.total} carte(s) dans le filtre · ${c.total - c.notOwned} déjà possédée(s) · ${c.already} déjà dans la liste</span><br>
        <div style="margin:6px 0">Raretés : ${rars.map((r) => `<label style="margin-right:8px;white-space:nowrap"><input type="checkbox" data-r="${esc(r)}" ${!Array.isArray(saved) || saved.includes(r) ? "checked" : ""}> ${esc(r)} (${byR[r]})</label>`).join("")}</div>
        <div data-list style="max-height:120px;overflow:auto;margin:6px 0;opacity:.85"></div>
        <button data-ok style="background:#34d399;color:#06281c;border:0;border-radius:8px;padding:6px 12px;font-weight:700;cursor:pointer">Ajouter</button>
        <button data-x style="margin-left:6px;background:none;color:#e5e9f2;border:1px solid #8b96ad;border-radius:8px;padding:6px 12px;cursor:pointer">Annuler</button>`);
      const chosen = () => { const on = new Set([...box.querySelectorAll("[data-r]")].filter((x) => x.checked).map((x) => x.dataset.r));
        return c.toAdd.filter(([, card]) => on.has(card.rarity || "?")); };
      const refresh = () => { const sel = chosen();
        box.querySelector("[data-head]").textContent = `Ajouter ${sel.length} carte(s) à votre liste de souhaits ?`;
        box.querySelector("[data-list]").textContent = sel.slice(0, 200).map(([, card]) => card.wikipedia_title || "?").join(", ");
        box.querySelector("[data-ok]").disabled = !sel.length; };
      box.querySelectorAll("[data-r]").forEach((x) => { x.onchange = refresh; });
      refresh();
      box.querySelector("[data-x]").onclick = closeWishPanel;
      box.querySelector("[data-ok]").onclick = async () => {
        box.querySelector("[data-ok]").disabled = true;
        const sel = chosen();
        const keepR = [...box.querySelectorAll("[data-r]")].filter((x) => x.checked).map((x) => x.dataset.r);
        try { await chrome.storage.local.set({ wishRarities: [...new Set([...(Array.isArray(saved) ? saved.filter((r) => !rars.includes(r)) : ORDER.filter((r) => !rars.includes(r))), ...keepR])] }); } catch (_e) { /* sans importance */ }
        let added = 0;
        try {
          for (let i = 0; i < sel.length; i += 100) {
            const lot = sel.slice(i, i + 100).map(([id]) => id);
            const r = await supa("addWishlist", { cardIds: lot });
            if (r.status >= 300) throw new Error(`HTTP ${r.status}${r.json && r.json.message ? " : " + r.json.message : ""}`);
            added += lot.length;
            await sleep(800);
          }
          toBg({ type: "wma-wishlist-added", count: added, profile: location.pathname }).catch(() => {});
          wishBox(`<b>✓ ${added} carte(s) ajoutée(s) à votre liste de souhaits.</b><br><span style="opacity:.75">Le site vous alertera quand l'une d'elles sera mise en vente.</span><br><button data-x style="margin-top:8px">Fermer</button>`)
            .querySelector("[data-x]").onclick = closeWishPanel;
        } catch (err) {
          wishBox(`<b>Arrêt après ${added} ajout(s)</b><br>${esc(err.message || err)}<br><button data-x style="margin-top:8px">Fermer</button>`)
            .querySelector("[data-x]").onclick = closeWishPanel;
        }
      };
    } catch (err) {
      wishBox(`<b>Impossible</b><br>${esc(err.message || err)}<br><button data-x style="margin-top:8px">Fermer</button>`).querySelector("[data-x]").onclick = closeWishPanel;
    } finally { wishBtn.disabled = false; }
  }

  // Le site change de page sans recharger : on affiche le bouton seulement sur les pages de profil d'un autre joueur.
  every(() => {
    const onProfile = /^\/profile\/[^/]+$/.test(location.pathname);
    if (onProfile && !wishBtn) {
      wishBtn = document.createElement("button");
      wishBtn.textContent = profileQuery ? "★ Ajouter les cartes non possédées (filtre affiché) à ma liste de souhaits" : "★ Liste de souhaits : ouvrez l'onglet Collection du profil";
      wishBtn.style.cssText = "position:fixed;right:18px;bottom:18px;z-index:2147483646;background:#34d399;color:#06281c;border:0;border-radius:10px;padding:9px 14px;font:700 13px system-ui,sans-serif;cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.4)";
      wishBtn.onclick = onWishClick; mark(wishBtn);
      document.body.appendChild(wishBtn);
    } else if (!onProfile && wishBtn) {
      wishBtn.remove(); wishBtn = null; closeWishPanel(); profileQuery = null;
    }
  }, 1000);

  // ------------------------------------------------------------------ « Toutes les cartes » : liste de souhaits
  // Quand le filtre « Liste de souhaits » est actif (requête du site /api/cards?…&wishlist=1), un panneau propose :
  // Exporter (fichier JSON), Importer (fichier JSON, ajout des cartes absentes), Vider (si l'option est cochée dans
  // l'extension ; confirmation sur le bouton ; sauvegarde téléchargée automatiquement avant de vider).
  let wishFilterOn = false, wishTools = null, showClear = false;
  // Fonction annexe : une erreur ici ne doit jamais empêcher le reste du script (ouverture des paquets…).
  try {
    chrome.storage.local.get("settings").then((x) => { showClear = !!(x.settings && x.settings.showClearWishlist); }).catch(() => {});
    onStore(["settings"], (ch) => {
      if (ch.settings) { showClear = !!(ch.settings.newValue && ch.settings.newValue.showClearWishlist); if (wishTools) { wishTools.remove(); wishTools = null; } }
    });
  } catch (_e) { /* option « Vider » indisponible */ }
  window.addEventListener("message", (e) => {
    if (e.source !== window || e.origin !== location.origin || !e.data || e.data.__wma !== "cardsQuery") return;
    wishFilterOn = new URLSearchParams(String(e.data.search || "")).get("wishlist") === "1";
  });

  async function readWishlist() {
    const out = [];
    for (let page = 0; page < 400; page++) {
      const j = await getJson(`/api/cards?page=${page}&sort=rarity&wishlist=1`);
      const list = j.cards || [];
      if (!list.length) break;
      const owned = new Set(j.ownedCardIds || []);
      out.push(...list.map((c) => ({ id: c.id, title: c.wikipedia_title || "", rarity: c.rarity || "?", owned: owned.has(c.id) })));
      if (list.length < 50) break;
    }
    return out;
  }
  function downloadJson(name, obj) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 1)], { type: "application/json" }));
    a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }
  const wishFile = (cards) => ({ app: "WikiMasters Assistant", type: "wishlist", at: new Date().toISOString(), count: cards.length,
    cards: cards.map(({ id, title, rarity }) => ({ id, title, rarity })) });

  /**
   * Retire de la liste de souhaits les cartes déjà possédées (champ ownedCardIds du catalogue) ainsi que celles que
   * l'utilisateur a EN VENTE (elles ont quitté la collection le temps de l'enchère et lui reviennent si invendues).
   */
  async function wishRemoveOwned() {
    toolMsg("Lecture de la liste et de vos ventes en cours…");
    let cards, selling;
    try {
      cards = await readWishlist();
      const m = await getJson("/api/marketplace?page=1&limit=1&sort=recent&mine=1");
      selling = new Set((m.selling || []).map((a) => (a.card && a.card.id) || a.card_id));
    } catch (e) { toolMsg(`Échec : ${e.message || e}`); return; }
    const toRemove = cards.filter((c) => c.owned || selling.has(c.id));
    if (!toRemove.length) { toolMsg(`Aucune carte possédée parmi les ${cards.length} de la liste.`); return; }
    const onSale = toRemove.filter((c) => !c.owned).length;
    // Cartes à garder (choix mémorisé, demande du 01/12) : décochées d'office.
    let keep = new Set();
    try { keep = new Set((await chrome.storage.local.get("wishKeep")).wishKeep || []); } catch (_e) { /* aucune */ }
    const box = wishBox(`<b>Retirer de votre liste de souhaits les cartes possédées</b><br>
      <span style="opacity:.75">${cards.length} dans la liste · ${toRemove.length} possédée(s)${onSale ? `, dont ${onSale} en vente` : ""}. <b>Décochez celles à garder</b> (choix retenu pour la prochaine fois).</span>
      <div style="margin:6px 0"><button data-all style="background:none;color:#34d399;border:1px solid #34d399;border-radius:6px;padding:2px 8px;cursor:pointer">Tout cocher</button>
        <button data-none style="background:none;color:#34d399;border:1px solid #34d399;border-radius:6px;padding:2px 8px;cursor:pointer">Tout décocher</button>
        <input data-filter type="search" placeholder="Filtrer" style="margin-left:6px;background:#0f1522;color:#e5e9f2;border:1px solid #34405a;border-radius:6px;padding:2px 6px;width:120px"></div>
      <div data-list style="max-height:260px;overflow:auto;margin:6px 0;border:1px solid #263049;border-radius:8px;padding:4px 6px">${toRemove.map((c) =>
        `<label style="display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis"><input type="checkbox" data-id="${esc(c.id)}" ${keep.has(c.id) ? "" : "checked"}> ${esc(c.title)} [${esc(c.rarity)}]${c.owned ? "" : " <i style=\"opacity:.7\">(en vente)</i>"}${keep.has(c.id) ? " <i style=\"opacity:.7\">· gardée</i>" : ""}</label>`).join("")}</div>
      <button data-ok style="background:#34d399;color:#06281c;border:0;border-radius:8px;padding:6px 12px;font-weight:700;cursor:pointer"></button>
      <button data-x style="margin-left:6px;background:none;color:#e5e9f2;border:1px solid #8b96ad;border-radius:8px;padding:6px 12px;cursor:pointer">Annuler</button>`);
    const boxes = () => [...box.querySelectorAll("input[data-id]")];
    const okBtn = box.querySelector("[data-ok]");
    const count = () => { const n = boxes().filter((x) => x.checked).length; okBtn.textContent = `Retirer ${n} carte(s), garder ${toRemove.length - n}`; okBtn.disabled = !n; };
    box.querySelector("[data-list]").addEventListener("change", count);
    box.querySelector("[data-all]").onclick = () => { boxes().forEach((x) => { if (x.parentElement.style.display !== "none") x.checked = true; }); count(); };
    box.querySelector("[data-none]").onclick = () => { boxes().forEach((x) => { if (x.parentElement.style.display !== "none") x.checked = false; }); count(); };
    box.querySelector("[data-filter]").oninput = (e) => { const t = e.target.value.trim().toLowerCase(); boxes().forEach((x) => { x.parentElement.style.display = !t || x.parentElement.textContent.toLowerCase().includes(t) ? "" : "none"; }); };
    count();
    box.querySelector("[data-x]").onclick = closeWishPanel;
    okBtn.onclick = async () => {
      const chosen = new Set(boxes().filter((x) => x.checked).map((x) => x.dataset.id));
      const lotAll = toRemove.filter((c) => chosen.has(c.id));
      // Mémoire « à garder » : cartes décochées ajoutées ; cartes cochées (retirées) oubliées.
      const kept = toRemove.filter((c) => !chosen.has(c.id)).map((c) => c.id);
      const newKeep = [...new Set([...[...keep].filter((id) => !chosen.has(id)), ...kept])].slice(-5000);
      try { await chrome.storage.local.set({ wishKeep: newKeep }); } catch (_e) { /* sans importance */ }
      okBtn.disabled = true;
      let removed = 0;
      try {
        for (let i = 0; i < lotAll.length; i += 100) {
          const lot = lotAll.slice(i, i + 100).map((c) => c.id);
          const r = await supa("removeWishlist", { cardIds: lot });
          if (r.status >= 300) throw new Error(`HTTP ${r.status}`);
          removed += lot.length;
          await sleep(800);
        }
        toBg({ type: "wma-wishlist-removed", count: removed, kept: kept.length }).catch(() => {});
        closeWishPanel(); toolMsg(`${removed} carte(s) possédée(s) retirée(s), ${kept.length} gardée(s). Rechargez la page pour la voir à jour.`);
      } catch (e) { closeWishPanel(); toolMsg(`Arrêt après ${removed} retrait(s) : ${e.message || e}`); }
    };
  }
  const stamp = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
  function toolMsg(t) { const m = wishTools && wishTools.querySelector("[data-msg]"); if (m) m.textContent = t; }

  async function wishExport() {
    toolMsg("Lecture de la liste…");
    try {
      const cards = await readWishlist();
      downloadJson(`wikimasters_liste_souhaits_${stamp()}.json`, wishFile(cards));
      toolMsg(`${cards.length} carte(s) exportée(s).`);
    } catch (e) { toolMsg(`Échec : ${e.message || e}`); }
  }

  function wishImport() {
    const input = document.createElement("input");
    input.type = "file"; input.accept = "application/json,.json";
    input.onchange = async () => {
      const f = input.files && input.files[0];
      if (!f) return;
      let data;
      try { data = JSON.parse(await f.text()); } catch (_e) { toolMsg("Fichier illisible (JSON attendu)."); return; }
      const ids = [...new Set((Array.isArray(data) ? data : (data && data.cards) || [])
        .map((c) => (typeof c === "string" ? c : c && (c.id || c.card_id))).filter((x) => /^[0-9a-f-]{36}$/.test(String(x))))];
      if (!ids.length) { toolMsg("Aucune carte valable dans ce fichier."); return; }
      toolMsg("Comparaison avec la liste actuelle…");
      let current;
      try { current = new Set((await readWishlist()).map((c) => c.id)); } catch (e) { toolMsg(`Échec : ${e.message || e}`); return; }
      const toAdd = ids.filter((id) => !current.has(id));
      if (!toAdd.length) { toolMsg(`Les ${ids.length} carte(s) du fichier sont déjà dans la liste.`); return; }
      const box = wishBox(`<b>Importer ${toAdd.length} carte(s) dans votre liste de souhaits ?</b><br>
        <span style="opacity:.75">${ids.length} dans le fichier · ${ids.length - toAdd.length} déjà dans la liste</span><br>
        <button data-ok style="margin-top:8px;background:#34d399;color:#06281c;border:0;border-radius:8px;padding:6px 12px;font-weight:700;cursor:pointer">Importer</button>
        <button data-x style="margin-left:6px;background:none;color:#e5e9f2;border:1px solid #8b96ad;border-radius:8px;padding:6px 12px;cursor:pointer">Annuler</button>`);
      box.querySelector("[data-x]").onclick = closeWishPanel;
      box.querySelector("[data-ok]").onclick = async () => {
        box.querySelector("[data-ok]").disabled = true;
        let added = 0;
        try {
          for (let i = 0; i < toAdd.length; i += 100) {
            const lot = toAdd.slice(i, i + 100);
            const r = await supa("addWishlist", { cardIds: lot });
            if (r.status >= 300) throw new Error(`HTTP ${r.status}${r.json && r.json.message ? " : " + r.json.message : ""}`);
            added += lot.length;
            await sleep(800);
          }
          toBg({ type: "wma-wishlist-added", count: added, profile: "import d'un fichier" }).catch(() => {});
          closeWishPanel(); toolMsg(`${added} carte(s) importée(s). Rechargez la page pour les voir.`);
        } catch (e) { closeWishPanel(); toolMsg(`Arrêt après ${added} ajout(s) : ${e.message || e}`); }
      };
    };
    input.click();
  }

  async function wishClear(btn) {
    if (!btn.dataset.armed) {
      let n = "?";
      try { n = (await readWishlist()).length; } catch (_e) { /* compte indisponible */ }
      btn.dataset.armed = "1";
      btn.textContent = `Confirmer : vider ${n} carte(s) ?`;
      btn.style.background = "#f87171"; btn.style.color = "#2a0707";
      setTimeout(() => { if (btn.isConnected && btn.dataset.armed) { delete btn.dataset.armed; btn.textContent = "Vider la liste"; btn.style.background = "none"; btn.style.color = "#f87171"; } }, 6000);
      return;
    }
    btn.disabled = true; btn.textContent = "Sauvegarde puis vidage…";
    try {
      const cards = await readWishlist();
      if (!cards.length) {                       // liste déjà vide : ni sauvegarde vide, ni requête de vidage
        toolMsg("La liste de souhaits est déjà vide.");
        btn.disabled = false; delete btn.dataset.armed; btn.textContent = "Vider la liste"; btn.style.background = "none"; btn.style.color = "#f87171";
        return;
      }
      downloadJson(`wikimasters_liste_souhaits_avant_vidage_${stamp()}.json`, wishFile(cards));   // filet de sécurité
      const r = await supa("clearWishlist", {});
      if (r.status >= 300) throw new Error(`HTTP ${r.status}`);
      toBg({ type: "wma-wishlist-cleared", count: cards.length }).catch(() => {});
      toolMsg(`Liste vidée (${cards.length} carte(s)). Sauvegarde téléchargée. Rechargez la page.`);
    } catch (e) { toolMsg(`Échec : ${e.message || e}`); }
    btn.disabled = false; delete btn.dataset.armed; btn.textContent = "Vider la liste"; btn.style.background = "none"; btn.style.color = "#f87171";
  }

  every(() => {
    const show = location.pathname === "/global-collection" && wishFilterOn;
    if (show && !wishTools) {
      wishTools = mark(document.createElement("div"));
      wishTools.style.cssText = "position:fixed;right:18px;bottom:18px;z-index:2147483646;background:#171e2d;color:#e5e9f2;border:1px solid #34d399;border-radius:12px;padding:10px 12px;font:13px system-ui,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.4);max-width:420px";
      const b = "border-radius:8px;padding:6px 10px;font-weight:700;cursor:pointer;margin-right:6px";
      wishTools.innerHTML = `<b>★ Liste de souhaits</b><br>
        <button data-exp style="${b};background:#34d399;color:#06281c;border:0;margin-top:6px">Exporter</button>
        <button data-imp style="${b};background:none;color:#34d399;border:1px solid #34d399">Importer</button>
        <button data-own style="${b};background:none;color:#34d399;border:1px solid #34d399" title="Retire les cartes que vous possédez déjà (ou avez en vente)">Retirer les possédées</button>
        ${showClear ? `<button data-clr style="${b};background:none;color:#f87171;border:1px solid #f87171">Vider la liste</button>` : ""}
        <div data-msg style="opacity:.8;margin-top:6px"></div>`;
      wishTools.querySelector("[data-exp]").onclick = wishExport;
      wishTools.querySelector("[data-imp]").onclick = wishImport;
      wishTools.querySelector("[data-own]").onclick = wishRemoveOwned;
      const clr = wishTools.querySelector("[data-clr]");
      if (clr) clr.onclick = () => wishClear(clr);
      document.body.appendChild(wishTools);
    } else if (!show && wishTools) { wishTools.remove(); wishTools = null; }
  }, 1000);

  // ------------------------------------------------------------------ barre de raccourcis sur les pages du site
  // Petite barre (repliable) en haut, au centre (demande du 30/11) : actions générales + boutons selon la page affichée. Masquable par la
  // case « Barre de raccourcis » de la popup. Les actions passent par le service worker (mêmes règles que la popup).
  try {
    let showBar = true, collapsed = false, bar = null, barPath = "";
    chrome.storage.local.get(["settings", "toolbarCollapsed", "state"]).then((x) => {
      showBar = !(x.settings && x.settings.showToolbar === false); collapsed = !!x.toolbarCollapsed; paused = !!(x.state && x.state.paused);
    }).catch(() => {});
    let paused = false;
    onStore(["settings", "state"], (ch) => {
      if (ch.settings) showBar = !(ch.settings.newValue && ch.settings.newValue.showToolbar === false);
      if (ch.state) { const p = !!(ch.state.newValue && ch.state.newValue.paused); if (p !== paused) { paused = p; barPath = ""; } }
      if (bar && (ch.settings || ch.state)) { if (!showBar) { bar.remove(); bar = null; } }
    });
    const send = (m) => toBg(m).catch(() => {});
    let wishOnSale = 0;
    chrome.storage.local.get("wishSales").then((x) => { wishOnSale = (x.wishSales && x.wishSales.count) || 0; }).catch(() => {});
    onStore(["wishSales"], (ch) => { if (ch.wishSales) { const n = (ch.wishSales.newValue && ch.wishSales.newValue.count) || 0; if (n !== wishOnSale) { wishOnSale = n; barPath = ""; } } });
    const PAGE_ACTIONS = {
      "/collection": [["💰 Plus chères", "dash:ranking"], ["🗑 Défausse", "dash:discard"], ["🏷 Étiquettes auto", "dash:autotag"]],
      "/marketplace": [["🔨 Mes enchères", "dash:market"], ["↻ Actualiser les enchères", "auctions"]],
      "/pulls": [["📈 Tirages", "dash:pulls"]],
      "/achievements": [],
      "/global-collection": [["🧩 Progression", "dash:progress"], ["🏷 Étiquettes auto", "dash:autotag"]],
    };
    function run(act, btn) {
      if (act.startsWith("dash:")) return send({ cmd: "openDashboard", tab: act.slice(5) });
      btn.disabled = true;
      const done = () => { btn.disabled = false; };
      if (act === "open") send({ cmd: "openNow" }).then(done);
      else if (act === "claim") send({ cmd: "claimAchievements" }).then(done);
      else if (act === "resume") send({ cmd: "resume" }).then(done);
      else if (act === "auctions") send({ cmd: "refreshAuctions", force: true }).then(done);
      else done();
    }
    function build() {
      bar = mark(document.createElement("div"));
      bar.style.cssText = "position:fixed;top:8px;left:50%;transform:translateX(-50%);z-index:2147483645;display:flex;gap:6px;align-items:center;flex-wrap:wrap;justify-content:center;max-width:min(900px, calc(100vw - 40px));background:#171e2dee;color:#e5e9f2;border:1px solid #263049;border-radius:12px;padding:6px 8px;font:12px system-ui,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.35)";
      const page = Object.keys(PAGE_ACTIONS).find((p) => location.pathname === p || location.pathname.startsWith(p + "/"));
      const actions = [["📦 Ouvrir les paquets", "open"], ["🏆 Récupérer les succès", "claim"], ...(paused ? [["▶ Reprendre", "resume"]] : []),
        ...(wishOnSale ? [[`★ ${wishOnSale} souhait(s) en vente`, "dash:wishes"]] : []),
        ...(page ? PAGE_ACTIONS[page] : []), ["📊 Tableau de bord", "dash:ranking"]];
      const btnCss = "background:none;color:#34d399;border:1px solid #34d399;border-radius:8px;padding:4px 8px;font:600 12px system-ui,sans-serif;cursor:pointer";
      const toggle = document.createElement("button");
      toggle.textContent = collapsed ? "WMA ▸" : "WMA ◂";
      toggle.title = collapsed ? "Afficher les raccourcis de WikiMasters Assistant" : "Replier";
      toggle.style.cssText = btnCss + ";color:#e5e9f2;border-color:#8b96ad";
      toggle.onclick = () => { collapsed = !collapsed; chrome.storage.local.set({ toolbarCollapsed: collapsed }).catch(() => {}); barPath = ""; };
      bar.appendChild(toggle);
      if (!collapsed) for (const [label, act] of actions) {
        const b = document.createElement("button");
        b.textContent = label; b.style.cssText = btnCss;
        b.onclick = () => run(act, b);
        bar.appendChild(b);
      }
      document.body.appendChild(bar);
    }
    every(() => {
      if (!document.body) return;
      const key = `${location.pathname}|${collapsed}|${paused}`;
      if (!showBar) { if (bar) { bar.remove(); bar = null; } return; }
      if (!bar || barPath !== key) { if (bar) bar.remove(); barPath = key; build(); }
      // Barres laissées par une ancienne version (ex. 0.7.0 en bas à gauche) : on les retire.
      for (const b of document.querySelectorAll("body > div")) {
        if (b === bar || b.dataset.wmaUi === INST) continue;
        const t = b.querySelector("button");
        if (t && /^WMA [◂▸]$/.test(t.textContent.trim()) && getComputedStyle(b).position === "fixed") b.remove();
      }
    }, 1000);
  } catch (_e) { /* barre indisponible : sans effet sur le reste */ }

  // ------------------------------------------------------------------ enchères automatiques (demande du 01/12)
  // (1) Exécution : le service worker réveille cet onglet ~90 s avant l'heure prévue ; le minutage précis se fait ici.
  //     À « leadMs » avant la fin, si je ne suis pas le meneur et que la mise minimale ≤ max, on mise le minimum
  //     (POST /api/marketplace/{id}/bid, comme le bouton « Miser » du site), puis on surveille jusqu'à la fin réelle
  //     (une mise dans les 10 dernières secondes prolonge de 60 s). Décision = copie de snipeDecision (lib/logic.js, testée).
  // (2) Panneau « 🎯 Enchère auto » sur la page d'une enchère (/marketplace/<id>) pour la programmer.
  const snipeRuns = new Map();
  const minNextBid = (a) => (a.current_bid === null || a.current_bid === undefined ? Number(a.base_amount) || 1 : Math.max(Math.ceil(1.1 * Number(a.current_bid)), Number(a.current_bid) + 1));
  function snipeDecision(a, myId, max, leadMs, now) {
    const end = new Date(a.end_at).getTime();
    if (a.status !== "active" || end <= now - 2000) { const w = a.winner_id || a.current_bidder_id || null; return { action: "ended", won: !!myId && w === myId, price: a.final_price ?? a.current_bid ?? null }; }
    if (myId && a.seller_id === myId) return { action: "own" };
    if (myId && a.current_bidder_id === myId) return { action: "lead" };
    if (end - now > leadMs) return { action: "wait", inMs: end - now - leadMs };
    const need = minNextBid(a);
    return need > max ? { action: "over-max", needed: need } : { action: "bid", amount: need };
  }
  async function snipeRun(o) {
    const ev = (kind, extra = {}) => toBg({ type: "wma-snipe-event", src: "tab", sid: o.sid, auctionId: o.auctionId, kind, ...extra }).catch(() => {});
    let myId = o.myId || null, skew = 0, bids = 0, errors = 0;
    const H = { Accept: "application/json" };
    // Échecs de lecture : notés au Journal (1er puis tous les 5), compteur remis à 0 à chaque lecture réussie,
    // essais rapides près de la fin (comme la surveillance sans onglet, 0.27.2).
    let pollErrors = 0, knownEnd = 0;
    const nearEnd = () => knownEnd > 0 && knownEnd - (Date.now() + skew) < o.leadMs + 15000;
    const pollFail = async (why) => {
      pollErrors += 1;
      if (pollErrors === 1 || pollErrors % 5 === 0) ev("poll-error", { message: `${why}${pollErrors > 1 ? `, ${pollErrors} échecs de suite` : ""}` });
      if (pollErrors > (nearEnd() ? 40 : 8)) { ev("error", { message: `lecture de l'enchère impossible (${why})` }); return false; }
      await sleep(nearEnd() ? 700 : 3000);
      return true;
    };
    try {
      const stopAt = Date.now() + o.leadMs + 90000 + 30 * 60000;       // fin prévue + 30 min de prolongations au plus
      while (Date.now() < stopAt) {
        if (!alive() || snipeRuns.get(o.sid) !== o) return;            // annulée ou extension rechargée
        const t0 = Date.now();
        let r;
        const tmo = nearEnd() ? 4000 : 15000;
        toBg({ type: "wma-price-seen" }).catch(() => {});   // compté dans la limite du compte (0.51.0)
        try { r = await fetch(`/api/marketplace/${o.auctionId}`, { credentials: "include", headers: H, cache: "no-store", signal: AbortSignal.timeout(tmo) }); }
        catch (e) { if (!(await pollFail(e && e.name === "TimeoutError" ? `pas de réponse en ${tmo / 1000} s` : "site injoignable"))) return; continue; }
        const sd = Date.parse(r.headers.get("date") || "");
        if (!Number.isNaN(sd)) skew = sd + 500 - (t0 + Date.now()) / 2;  // horloge du site (en-tête Date, à la seconde)
        if (!r.ok) { if (!(await pollFail(`HTTP ${r.status}`))) return; continue; }
        let a;
        try { a = ((await r.json()) || {}).auction; } catch (_e) { if (!(await pollFail("réponse illisible"))) return; continue; }
        if (!a) return ev("error", { message: "Enchère introuvable" });
        pollErrors = 0;
        knownEnd = new Date(a.end_at).getTime() || knownEnd;
        const now = Date.now() + skew;
        const d = snipeDecision(a, myId, o.max, o.leadMs, now);
        const left = new Date(a.end_at).getTime() - now;
        ev("beat", { endAt: a.end_at });                                // signal de vie pour le chien de garde (0.9.1)
        if (d.action === "ended") return ev("ended", { won: d.won, price: d.price, bids, myId });
        if (d.action === "own") return ev("error", { message: "C'est votre propre enchère" });
        if (d.action === "over-max") return ev("over-max", { needed: d.needed, bids });
        if (d.action === "wait") { await sleep(Math.min(d.inMs, 20000)); continue; }
        if (d.action === "lead") { await sleep(left > 60000 ? Math.min(left - 30000, 20000) : left > 15000 ? 5000 : Math.max(1500, Math.min(3000, left + 1500))); continue; }
        // d.action === "bid" — budget du jour vérifié (et réservé) par le service worker avant chaque mise
        if (!alive() || snipeRuns.get(o.sid) !== o) return;            // remplacée ou annulée pendant la relecture : pas de mise
        const bud = await toBg({ cmd: "snipeBudget", sid: o.sid, amount: d.amount }).catch(() => null);
        if (!bud || !bud.ok) return ev("budget", { needed: d.amount, committed: bud ? bud.committed : null });
        let b;
        toBg({ type: "wma-price-seen" }).catch(() => {});
        try { b = await fetch(`/api/marketplace/${o.auctionId}/bid`, { method: "POST", credentials: "include", headers: { ...H, "Content-Type": "application/json" }, body: JSON.stringify({ amount: d.amount }), signal: AbortSignal.timeout(15000) }); }
        catch (_e) { if (++errors > 4) return ev("error", { message: "site injoignable" }); await sleep(1500); continue; }   // issue inconnue : on relit l'enchère
        let j = null; try { j = await b.json(); } catch (_e) { /* réponse non JSON */ }
        if (b.ok) {
          bids += 1; errors = 0;
          // La réponse ({auction_id, current_bid, bidder_balance}, constaté le 01/12) ne donne pas le miseur : si mon
          // identifiant est inconnu, on le lit sur l'enchère (meneur avec MA mise) ; sinon arrêt (jamais de surenchère sur soi-même).
          if (!myId) {
            let chk = null;
            try { chk = ((await (await fetch(`/api/marketplace/${o.auctionId}`, { credentials: "include", headers: H, signal: AbortSignal.timeout(15000) })).json()) || {}).auction; } catch (_e) { /* inconnu : arrêt ci-dessous */ }
            if (chk && Number(chk.current_bid) === d.amount && chk.current_bidder_id) myId = chk.current_bidder_id;
            else { ev("bid", { amount: d.amount, balance: j && j.bidder_balance, myId: null, leftMs: left }); return ev("error", { message: "Identifiant du compte inconnu : surveillance arrêtée après la mise" }); }
          }
          ev("bid", { amount: d.amount, balance: j && typeof j.bidder_balance === "number" ? j.bidder_balance : null, myId, leftMs: left });
          await sleep(1500);
        } else {
          const msg = (j && (j.error || j.message)) || `HTTP ${b.status}`;
          ev("bid-error", { amount: d.amount, status: b.status, message: String(msg).slice(0, 160) });
          if (b.status === 401 || b.status === 403 || /solde|balance|insuffisant/i.test(String(msg)) || ++errors > 3) return ev("error", { message: String(msg).slice(0, 160) });
          await sleep(700);                                              // quelqu'un a misé entre-temps : on relit
        }
      }
      ev("error", { message: "Surveillance trop longue, arrêt" });
    } catch (e) { ev("error", { message: String(e && e.message || e).slice(0, 160) }); }
    finally { if (snipeRuns.get(o.sid) === o) snipeRuns.delete(o.sid); }
  }
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || (msg.type !== "wma-snipe-run" && msg.type !== "wma-snipe-stop")) return false;
    if (msg.type === "wma-snipe-stop") { snipeRuns.delete(String(msg.sid)); sendResponse({ ok: true }); return false; }
    if (!/^[0-9a-f-]{36}$/.test(String(msg.auctionId)) || !(Number(msg.max) > 0)) { sendResponse({ ok: false }); return false; }
    const o = { sid: String(msg.sid), auctionId: String(msg.auctionId), max: Math.floor(Number(msg.max)), leadMs: Math.max(3000, Number(msg.leadMs) || 30000), myId: msg.myId || null };
    snipeRuns.set(o.sid, o);
    snipeRun(o);
    sendResponse({ ok: true });
    return false;
  });

  // Panneau sur la page d'une enchère du site.
  try {
    let snBtn = null, snPanel = null;
    const closeSn = () => { if (snPanel) { snPanel.remove(); snPanel = null; } };
    const PANEL = "position:fixed;right:18px;bottom:70px;z-index:2147483646;width:360px;background:#171e2d;color:#e5e9f2;border:1px solid #f59e0b;border-radius:12px;padding:12px 14px;font:13px system-ui,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.5)";
    const inp = "width:90px;background:#0f1522;color:#e5e9f2;border:1px solid #34405a;border-radius:6px;padding:3px 6px";
    async function openSnipePanel() {
      closeSn();
      const id = location.pathname.split("/")[2];
      snPanel = mark(document.createElement("div")); snPanel.style.cssText = PANEL; snPanel.textContent = "Lecture de l'enchère…"; document.body.appendChild(snPanel);
      let a = null, list = [];
      toBg({ type: "wma-price-seen" }).catch(() => {});   // 0.77.0 : compté dans la limite du compte
      try { a = ((await (await fetch(`/api/marketplace/${id}`, { credentials: "include", headers: { Accept: "application/json" } })).json()) || {}).auction; } catch (_e) { /* affiché plus bas */ }
      let always = new Set();
      try { const x = await chrome.storage.local.get(["snipes", "wishBuyAlways"]); list = x.snipes || []; always = new Set((x.wishBuyAlways || []).map((w) => w.k)); } catch (_e) { /* sans importance */ }
      if (!a || !a.card) { snPanel.textContent = "Enchère introuvable."; return; }
      const mine = list.filter((x) => x.status === "active" && (x.auctionId === id || (x.cardId === a.card_id && x.rarity === a.snapshot_rarity)));
      const title = a.card.wikipedia_title || "?", rar = a.snapshot_rarity || a.card.rarity || "?";
      snPanel.innerHTML = `<b>🎯 Enchère auto</b> · ${esc(title)} [${esc(rar)}]<br>
        <span style="opacity:.75">Mise minimale actuelle : ${minNextBid(a)} W · fin ${new Date(a.end_at).toLocaleString("fr-FR")}</span>
        ${mine.length ? `<div style="margin:8px 0;padding:6px;border:1px solid #34405a;border-radius:8px">Déjà programmée : ${mine.map((x) => `max ${x.max} W, ${x.mode === "loop" ? `en boucle (${x.wins || 0}${x.target > 0 ? `/${x.target}` : ", en continu"} gagnée(s))` : "cette enchère"} <button data-cancel="${esc(x.id)}" style="margin-left:6px;background:none;color:#f87171;border:1px solid #f87171;border-radius:6px;cursor:pointer">Annuler</button>`).join("<br>")}</div>` : ""}
        <div style="display:grid;grid-template-columns:auto 1fr;gap:6px 8px;align-items:center;margin-top:8px">
          <span>Mise max</span><span><input data-max type="number" min="1" step="1" style="${inp};width:90px" placeholder="ex. ${minNextBid(a) * 2}"> <select data-maxunit style="${inp};width:auto"><option value="w">W</option><option value="pct">% du prix moyen</option></select> <span data-avg style="opacity:.75"></span></span>
          <span>Miser</span><span><input data-lead type="number" min="3" value="11" style="${inp};width:60px"> <select data-unit style="${inp};width:auto"><option value="1000">secondes</option><option value="60000">minutes</option></select> avant la fin</span>
          <span>Mode</span><span><label><input type="radio" name="wmaSnMode" value="single" checked> cette enchère uniquement</label><br>
            <label><input type="radio" name="wmaSnMode" value="loop"> en boucle : enchères de la même carte (${esc(rar)})</label></span>
          <span>Onglet</span><label><input type="checkbox" data-direct checked> sans onglet d'appui (recommandé ; décochez pour l'ancien mode avec onglet)</label>
          <span data-tl style="display:none">À gagner</span><span data-tl2 style="display:none"><input data-target type="number" min="0" value="1" style="${inp};width:70px"> carte(s) <span style="opacity:.7">(0 = en continu)</span></span>
          <span>Souhaits</span><label><input type="checkbox" data-always ${always.has(`${a.card_id}|${rar}`) ? "checked" : ""}> liste de souhaits : racheter cette carte même si je la possède</label>
        </div>
        <div style="opacity:.7;font-size:12px;margin-top:6px">Mise automatique du <b>minimum</b> si vous n'êtes pas en tête, jamais au-delà du max. La mise est débitée tout de suite et remboursée si vous êtes surenchéri. Une mise dans les 10 dernières secondes prolonge l'enchère de 60 s. L'enchère gagnée est définitive.</div>
        <div data-msg style="color:#fbbf24;margin-top:6px"></div>
        <button data-ok style="margin-top:8px;background:#f59e0b;color:#1f1302;border:0;border-radius:8px;padding:6px 12px;font-weight:700;cursor:pointer">Programmer…</button>
        <button data-x style="margin-left:6px;background:none;color:#e5e9f2;border:1px solid #8b96ad;border-radius:8px;padding:6px 12px;cursor:pointer">Fermer</button>`;
      const q = (sel) => snPanel.querySelector(sel);
      snPanel.querySelectorAll("[data-cancel]").forEach((b) => { b.onclick = async () => { await toBg({ cmd: "snipeCancel", id: b.dataset.cancel }).catch(() => {}); openSnipePanel(); }; });
      snPanel.querySelectorAll('input[name="wmaSnMode"]').forEach((r) => { r.onchange = () => { const loop = snPanel.querySelector('input[name="wmaSnMode"]:checked').value === "loop"; q("[data-tl]").style.display = q("[data-tl2]").style.display = loop ? "" : "none"; delete q("[data-ok]").dataset.armed; q("[data-ok]").textContent = "Programmer…"; }; });
      q("[data-x]").onclick = closeSn;
      // Derniers réglages du panneau (moment, unités, mode, sans onglet, à gagner) repris d'une fois sur l'autre (02/12).
      const PREF = { lead: "[data-lead]", unit: "[data-unit]", maxunit: "[data-maxunit]", direct: "[data-direct]", target: "[data-target]" };
      try {
        const sp = (await chrome.storage.local.get("snipePrefs")).snipePrefs || {};
        for (const [k, sel] of Object.entries(PREF)) { const e = q(sel); if (e && k in sp) { if (e.type === "checkbox") e.checked = !!sp[k]; else e.value = sp[k]; } }
        if (sp.mode) { const rb = snPanel.querySelector(`input[name="wmaSnMode"][value="${sp.mode}"]`); if (rb) { rb.checked = true; rb.onchange && rb.onchange(); } }
      } catch (_e) { /* valeurs par défaut */ }
      const savePanelPrefs = () => {
        const sp = {};
        for (const [k, sel] of Object.entries(PREF)) { const e = q(sel); if (e) sp[k] = e.type === "checkbox" ? e.checked : e.value; }
        const m = snPanel.querySelector('input[name="wmaSnMode"]:checked'); if (m) sp.mode = m.value;
        chrome.storage.local.set({ snipePrefs: sp }).catch(() => {});
      };
      snPanel.addEventListener("change", savePanelPrefs);
      // Exception « liste de souhaits » : enregistrée tout de suite (aucune dépense par elle-même ; l'enchère auto de la
      // liste de souhaits doit être activée dans la popup, avec son budget).
      q("[data-always]").onchange = async (e) => {
        const k = `${a.card_id}|${rar}`;
        const cur = (((await chrome.storage.local.get("wishBuyAlways")).wishBuyAlways) || []).filter((w) => w && w.k !== k);
        if (e.target.checked) cur.push({ k, title, rarity: rar, at: new Date().toISOString() });
        await chrome.storage.local.set({ wishBuyAlways: cur.slice(-2000) });
        q("[data-msg]").style.color = "#34d399";
        q("[data-msg]").textContent = e.target.checked ? "✓ Liste de souhaits : cette carte sera rachetée même si vous la possédez." : "Exception retirée.";
      };
      // Prix moyen (cache de l'extension, ou 1 requête) : affiché, et sert au max en %.
      let avg = null;
      toBg({ cmd: "priceOf", cardId: a.card_id, rarity: rar }).then((p) => {
        avg = p && typeof p.avg === "number" ? p.avg : null;
        q("[data-avg]").textContent = p && !p.error ? `prix moyen : ${avg == null ? "aucune vente" : avg + " W"}` : "";
      }).catch(() => {});
      const resetOk = () => { delete q("[data-ok]").dataset.armed; q("[data-ok]").textContent = "Programmer…"; };
      q("[data-maxunit]").onchange = resetOk; q("[data-max]").oninput = resetOk;
      const ok = q("[data-ok]");
      ok.onclick = async () => {
        const pct = q("[data-maxunit]").value === "pct";
        const raw = Math.floor(Number(q("[data-max]").value));
        if (pct && !(avg > 0)) { q("[data-msg]").textContent = "Prix moyen inconnu : indiquez un max en W."; return; }
        const max = pct ? Math.max(1, Math.floor((avg * raw) / 100)) : raw;
        const leadMs = Math.round(Number(q("[data-lead]").value) * Number(q("[data-unit]").value));
        const mode = snPanel.querySelector('input[name="wmaSnMode"]:checked').value;
        const target = Math.max(0, Math.floor(Number(q("[data-target]").value) || 0));
        if (!(max >= 1)) { q("[data-msg]").textContent = "Indiquez une mise maximale."; return; }
        if (!(leadMs >= 3000)) { q("[data-msg]").textContent = "Au moins 3 secondes avant la fin."; return; }
        if (leadMs > 600000) { q("[data-msg]").textContent = "Au plus 10 minutes avant la fin."; return; }
        if (mode === "single" && minNextBid(a) > max) { q("[data-msg]").textContent = `La mise minimale (${minNextBid(a)} W) dépasse déjà votre max.`; return; }
        if (!ok.dataset.armed) {   // confirmation sur le bouton (R1)
          ok.dataset.armed = "1";
          ok.textContent = `Confirmer : jusqu'à ${max} W${pct ? ` (${raw} % du prix moyen${mode === "loop" ? ", recalculé à chaque enchère" : ""})` : ""}${mode === "loop" ? ` par carte, ${target > 0 ? `${target} carte(s)` : "EN CONTINU (budget du jour)"}` : ""}`;
          return;
        }
        ok.disabled = true;
        const direct = !!q("[data-direct]").checked;
        const res = await toBg({ cmd: "snipeAdd", auctionId: id, max: pct ? 0 : max, maxPct: pct ? raw : null, leadMs, mode, target, direct }).catch((e) => ({ error: String(e) }));
        if (res && res.ok) { q("[data-msg]").style.color = "#34d399"; q("[data-msg]").textContent = `✓ Programmée. Suivi : tableau de bord, onglet Journal.`; ok.remove(); }
        else { ok.disabled = false; q("[data-msg]").textContent = (res && res.error) || "Échec"; }
      };
    }
    every(() => {
      const onAuction = /^\/marketplace\/[0-9a-f-]{36}$/.test(location.pathname);
      if (onAuction && !snBtn) {
        snBtn = mark(document.createElement("button"));
        snBtn.textContent = "🎯 Enchère auto";
        snBtn.style.cssText = "position:fixed;right:18px;bottom:18px;z-index:2147483646;background:#f59e0b;color:#1f1302;border:0;border-radius:10px;padding:9px 14px;font:700 13px system-ui,sans-serif;cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.4)";
        snBtn.onclick = () => (snPanel ? closeSn() : openSnipePanel());
        document.body.appendChild(snBtn);
      } else if (!onAuction && snBtn) { snBtn.remove(); snBtn = null; closeSn(); }
    }, 1000);
  } catch (_e) { /* panneau indisponible */ }

  /**
   * Mots-clés de l'étiquetage auto par carte de la collection : { "titre|R" → "mot-clé · …" }. Seules les étiquettes
   * encore portées par la carte et posées par une RÈGLE comptent (pas le récap, les enchères gagnées ni « Non vendu »
   * de la vente en boucle). Pour une même carte et une même étiquette, le mot-clé le plus récent du journal.
   */
  function autoTagKeywords(tagLog, items) {
    const NOT_RULE = new Set(["récap du PC", "enchère gagnée"]);
    const last = new Map(), lastAny = new Map();   // lastAny : dernier mot-clé de règle de la carte, toutes étiquettes
    for (const e of Array.isArray(tagLog) ? tagLog : []) {
      if (!e || !e.title || !e.tag || !e.keyword || NOT_RULE.has(e.keyword) || e.tag === "Non vendu" || String(e.tag).startsWith("− ")) continue;
      last.set(`${String(e.title).trim()}|${String(e.tag).toLowerCase()}`, String(e.keyword));
      lastAny.set(String(e.title).trim(), String(e.keyword));
    }
    const out = new Map();
    const rarOf = new Map();   // titre → raretés : le journal n'a pas la rareté, repli seulement si elle est unique
    for (const c of Array.isArray(items) ? items : []) if (c && c.title) rarOf.set(String(c.title).trim(), (rarOf.get(String(c.title).trim()) || new Set()).add(c.rarity));
    for (const c of Array.isArray(items) ? items : []) {
      if (!c || !c.title || !Array.isArray(c.tags) || !c.tags.length) continue;
      const kws = [...new Set(c.tags.map((t) => last.get(`${String(c.title).trim()}|${String(t).toLowerCase()}`)).filter(Boolean))];
      // Étiquette de règle remplacée à la main (« random » → « trade » avant un échange, 17/12) : le mot-clé reste ;
      // oublié seulement s'il ne reste que « Non vendu » ou plus d'étiquette (faux positif trié).
      if (!kws.length && c.tags.some((t) => t !== "Non vendu") && lastAny.has(String(c.title).trim()) && rarOf.get(String(c.title).trim()).size === 1) kws.push(lastAny.get(String(c.title).trim()));
      if (kws.length) out.set(`${String(c.title).trim()}|${c.rarity}`, kws.join(" · "));
    }
    return out;
  }

  // ------------------------------------------------------------------ prix moyen sur les cartes du site (demande du 01/12)
  // Chaque carte du site est un bloc « glow-<rareté> » dont le texte commence par la rareté puis le titre. On retrouve
  // l'identifiant de la carte par (titre, rareté) : listes de cartes reçues par la page (hook.js) et collection locale.
  // Le prix vient UNIQUEMENT du cache local de l'extension (aucune requête au site) : « nc » = non chargé, « - » = aucune vente.
  try {
    const idx = new Map();      // "titre|R" → id de la carte
    const labels = new Map();   // "id|R" → { label, at }
    let showPrices = true, busy = false;
    const keyOf = (title, r) => `${title.trim()}|${r}`;
    // Mot-clé de l'étiquetage auto (demande du 16/12) : affiché en bas de la carte, entre ATK et DEF. Seulement pour les
    // cartes de SA collection qui portent ENCORE l'étiquette posée par une règle (journal des étiquettes, 3 000 dernières).
    let kwIdx = new Map();      // "titre|R" → "mot-clé · mot-clé"
    let tagLogCache = [], colCache = [];
    // Échanges entre comptes (0.33.0) : mots-clés de TOUS les comptes, tenus par HubMasters ({"cardId|R": mot-clé}).
    // Affichés pour une carte de SA collection, ou sur la page Collection (cartes reçues pas encore dans la collection locale).
    let sharedKw = {}, sharedByTitle = {}, ownKeys = new Set();
    let showKw = true;   // 0.39.0 (demande du 18/12) : option « Mot-clé d'origine sur les cartes » (Affichage sur le site)
    const rebuildKw = () => { kwIdx = autoTagKeywords(tagLogCache, colCache); ownKeys = new Set(colCache.filter((c) => c && c.title).map((c) => keyOf(c.title, c.rarity))); };
    // 0.77.0 (revue 23/12) : index borné (les listes vues par la page s'y ajoutaient sans fin dans un onglet ouvert des jours).
    const IDX_MAX = 60000, LABELS_MAX = 20000;
    window.addEventListener("message", (e) => {
      if (e.source !== window || e.origin !== location.origin || !e.data || e.data.__wma !== "cardList" || !Array.isArray(e.data.cards)) return;
      if (idx.size > IDX_MAX) { idx.clear(); for (const c of colCache) if (c.cardId) idx.set(keyOf(c.title, c.rarity), c.cardId); }
      if (!alive()) return;   // copie orpheline (extension rechargée) : plus rien à indexer
      for (const c of e.data.cards) if (Array.isArray(c) && c.length === 3) idx.set(keyOf(String(c[1]), String(c[2])), String(c[0]));
    });
    // 0.77.0 (revue 23/12) : collection relue seulement quand elle a changé ET qu'on en a besoin (cartes affichées, page de
    // collection captée), puis réduite aux champs utiles. Avant : lue en entier à chaque chargement de page (gros compte : 12,7 Mo) et
    // reçue à chaque écriture (ancienne + nouvelle valeur). Changement signalé par « colRev » (petite clé écrite par le
    // service worker avec chaque écriture de la collection) ; sans elle : par le journal des étiquettes, les tirages
    // (pullAgg) et au plus tard toutes les 10 min.
    let colDirty = true, colLoading = null, colByKey = new Map(), colById = new Map(), colAt = 0, colRetryAt = 0;
    function ensureCol() {
      if (!colDirty && (storeSig.get("colRev") !== undefined || Date.now() - colAt < 600000)) return Promise.resolve();
      if (Date.now() < colRetryAt) return Promise.resolve();   // 0.79.0 : réponse « later » / sans réponse → 5 s d'attente
      if (colLoading) return colLoading;
      colDirty = false; colAt = Date.now();
      // 0.79.0 : la collection est dans la base de l'extension (table « collection »), que cette page (origine
      // du site) ne peut pas lire : copie réduite demandée au service worker (sa copie en mémoire), toujours seulement
      // quand « colRev » a changé. Réponse « later » (enchère auto sur le point de miser) ou pas de réponse : redemandée
      // au passage suivant ; l'ancienne copie reste affichée en attendant.
      colLoading = toBg({ cmd: "collectionLite" }).then((x) => {
        if (!x || !Array.isArray(x.items)) { colDirty = true; colRetryAt = Date.now() + 5000; return; }
        colCache = x.items.filter((c) => Array.isArray(c) && c[2]).map((c) => ({ id: c[0], cardId: c[1], title: c[2], rarity: c[3],
          tags: Array.isArray(c[4]) ? c[4] : [], starred: !!c[5], count: c[6] || 1, shiny: !!c[7] }));
        // Clé carte|rareté|brillante : une L et sa L+ (lignes distinctes du site) ne se comparent jamais l'une à l'autre.
        // 0.77.0 (validation 23/12) : index par identifiant aussi, et clé partagée par plusieurs entrées marquée null (comme
        // mergeSeenItems du service worker) : deux exemplaires de la même carte étaient comparés à la même ligne locale,
        // donc renvoyés à chaque affichage (et la collection entière parcourue par le service worker pour rien).
        colById = new Map(); colByKey = new Map();
        for (const c of colCache) { colById.set(c.id, c); const k = `${c.cardId}|${c.rarity}|${c.shiny}`; colByKey.set(k, colByKey.has(k) ? null : c); }
        for (const c of colCache) if (c.cardId) idx.set(keyOf(c.title, c.rarity), c.cardId);
        rebuildKw();
      }).catch(() => { colDirty = true; }).finally(() => { colLoading = null; });
      return colLoading;
    }
    chrome.storage.local.get(["settings", "tagLog", "sharedKw"]).then((x) => {
      sharedKw = (x.sharedKw && x.sharedKw.map) || {};
      sharedByTitle = (x.sharedKw && x.sharedKw.byTitle) || {};
      showPrices = !(x.settings && x.settings.showSitePrices === false);
      showKw = !(x.settings && x.settings.showSiteKeywords === false);
      tagLogCache = x.tagLog || []; rebuildKw();
    }).catch(() => {});
    onStore(["settings", "dbRev", "sharedKw", "tagLog", "colRev", "pullAgg"], (ch) => {
      if (ch.settings) {
        showPrices = !(ch.settings.newValue && ch.settings.newValue.showSitePrices === false);
        showKw = !(ch.settings.newValue && ch.settings.newValue.showSiteKeywords === false);   // 0.39.0
      }
      if (ch.dbRev) labels.clear();   // prix rechargés : on relit le cache
      if (ch.sharedKw) { sharedKw = (ch.sharedKw.newValue && ch.sharedKw.newValue.map) || {}; sharedByTitle = (ch.sharedKw.newValue && ch.sharedKw.newValue.byTitle) || {}; }
      // Collection à relire : colRev si le service worker l'écrit, sinon étiquettes posées / retirées ou paquet ouvert.
      if (ch.colRev || (storeSig.get("colRev") === undefined && (ch.tagLog || ch.pullAgg))) colDirty = true;
      if (ch.tagLog) { tagLogCache = ch.tagLog.newValue || []; rebuildKw(); }
    });
    // Ma collection affichée par le site (hook.js) : étiquettes / favoris transmis à l'extension (aucune requête, 03/12).
    // 0.77.0 (revue 23/12) : seulement les cartes qui DIFFÈRENT de la collection locale (mêmes champs que mergeSeenCollection
    // du service worker : exemplaire, favori, nombre, étiquettes). Avant, chaque page de 50 cartes affichée (défilement de la
    // Collection, retour sur l'onglet) faisait relire puis réécrire au service worker toute la collection (gros compte : 12,7 Mo,
    // ~0,5 s + 0,35 s mesurés), même sans aucun changement.
    const tagNamesOf = (tags) => (Array.isArray(tags) ? tags : []).map((t) => (typeof t === "string" ? t : t && (t.name || t.label || (t.tag && (t.tag.name || t.tag.label))))).filter(Boolean).map(String);
    const sameTags = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
    /** Cartes de la page qui diffèrent de la copie locale (byKey : « cardId|R|brillante » → entrée réduite, mise à jour au passage). */
    function seenDiff(items, byKey, byId = null) {
      const diff = [];
      // 0.77.0 (validation 23/12) : même rapprochement que mergeSeenItems — identifiant d'abord ; sinon clé « carte|R|brillante »
      // d'une seule entrée locale (null : plusieurs), pas déjà reconnue par son identifiant dans ce lot.
      const used = new Set(byId ? items.map((x) => x && byId.get(x.id)).filter(Boolean) : []);
      for (const x of items) {
        let c = byId && x ? byId.get(x.id) : null;
        if (!c) {
          const cardId = x && (x.card_id || (x.card && x.card.id));
          c = cardId ? byKey.get(`${cardId}|${(x.card && x.card.rarity) || "?"}|${!!x.is_shiny}`) : null;
          if (!c || used.has(c)) continue;              // absente localement, plusieurs exemplaires ou déjà reconnue : ignorée aussi par le service worker
          used.add(c);
        }
        const tags = tagNamesOf(x.tags), count = x.count || 1;
        if (c.starred === !!x.starred && c.count === count && c.id === x.id && sameTags(c.tags, tags)) continue;
        diff.push(x);
        if (byId && c.id !== x.id) { byId.delete(c.id); byId.set(x.id, c); }
        Object.assign(c, { id: x.id, tags, starred: !!x.starred, count });   // copie locale à jour : page revue = rien à renvoyer
      }
      return diff;
    }
    window.addEventListener("message", (e) => {
      if (e.source !== window || e.origin !== location.origin || !e.data || e.data.__wma !== "myCollectionPage" || !Array.isArray(e.data.items) || !alive()) return;
      const items = e.data.items.slice(0, 200);
      ensureCol().then(() => {
        if (!colByKey.size || !alive()) return;          // collection locale jamais chargée : le service worker n'en ferait rien
        const diff = seenDiff(items, colByKey, colById);
        if (!diff.length) return;
        rebuildKw();
        toBg({ type: "wma-collection-seen", items: diff }).catch(() => {});
      });
    });
    // Collé au bas de la carte, centré, étroit pour tenir entre ATK et DEF (texte coupé « … » si trop long).
    const KW_BADGE = "position:absolute;bottom:0;left:50%;transform:translateX(-50%);z-index:30;pointer-events:none;white-space:nowrap;max-width:44%;overflow:hidden;text-overflow:ellipsis;background:rgba(10,14,24,.88);color:#c4b5fd;border:1px solid rgba(196,181,253,.6);border-bottom:0;border-radius:7px 7px 0 0;padding:1px 6px;font:700 10px/1.35 system-ui,sans-serif";
    const BADGE = "position:absolute;top:7px;left:50%;transform:translateX(-50%);z-index:30;pointer-events:none;white-space:nowrap;background:rgba(10,14,24,.85);color:#fde68a;border:1px solid rgba(253,230,138,.55);border-radius:7px;padding:1px 6px;font:700 11px system-ui,sans-serif";
    // 0.77.0 (revue 23/12) : seules les cartes visibles (ou à moins de 800 px de l'écran) sont lues et complétées ; une carte
    // qui apparaît (défilement, fenêtre) est traitée aussitôt. Avant, chaque passage (1,5 s) lisait le texte de TOUTES les
    // cartes : banc avec une Collection de plusieurs dizaines de milliers de cartes = 25 % d'un cœur en continu et des demandes de prix pour autant de clés
    // (le service worker n'en traite que 500 : demandes en boucle).
    const visible = new Set(), observed = new Set();
    let ioKick = null;
    const io = typeof IntersectionObserver === "function" ? new IntersectionObserver((entries) => {
      let shown = false;
      for (const en of entries) { if (en.isIntersecting) { visible.add(en.target); shown = true; } else visible.delete(en.target); }
      if (!alive()) { io.disconnect(); visible.clear(); observed.clear(); return; }
      if (shown && !ioKick) ioKick = setTimeout(() => { ioKick = null; if (alive()) tilePass(); }, 150);
    }, { rootMargin: "800px 0px" }) : null;
    const visibleTiles = (all) => {
      if (!io) return all;
      for (const t of all) if (!observed.has(t)) { observed.add(t); io.observe(t); }
      if (observed.size > all.length) {   // cartes retirées de la page : plus suivies (sinon gardées en mémoire)
        const live = new Set(all);
        for (const t of observed) if (!live.has(t)) { io.unobserve(t); observed.delete(t); visible.delete(t); }
      }
      return all.filter((t) => visible.has(t));
    };
    async function tilePass() {
      if (busy || document.hidden) return;   // 0.77.0 : onglet caché, rien à afficher (repris dès qu'il redevient visible)
      const all = [...document.querySelectorAll('[class*="glow-"]')];
      // Prix et mot-clé réglables séparément (0.39.0) : chacun retiré de la page quand son option est décochée.
      if (!showKw) document.querySelectorAll(`[data-wma-kw="${INST}"]`).forEach((b) => b.remove());
      if (!showPrices) document.querySelectorAll(`[data-wma-price="${INST}"]`).forEach((b) => b.remove());
      if (!showPrices && !showKw) return;
      if (all.length) ensureCol();   // en tâche de fond (rien si elle est à jour) : le passage suivant en profite
      const tiles = visibleTiles(all);
      if (!tiles.length) return;
      const todo = [];
      // 0.76.1 (demande du 22/12) : sur les échanges, mot-clé SEULEMENT dans la fenêtre de composition (offre / contre-offre),
      // reconnue à son contenu quelle que soit l'adresse (« Moi : N cartes », onglet « Mes cartes ») ; aucun sur la liste
      // (Reçues, Envoyées, Historique : ~1 800 lignes pour 100 échanges, constaté le 22/12) ni dans « Détail de l'échange ».
      // 0.77.0 (revue 23/12) : cherchée d'abord dans les fenêtres « .fixed.inset-0 » (relevé du 22/12), page entière seulement
      // sur /trades et /profile (avant : tous les span et boutons de la page à chaque passage, grosse Collection comprise).
      const composeMark = (() => {
        const is = (e) => /^(Moi : \d+ cartes?|Mes cartes\d*)$/.test((e.textContent || "").trim());
        for (const ov of document.querySelectorAll(".fixed.inset-0")) { const m = [...ov.querySelectorAll("span, button")].find(is); if (m) return m; }
        return /^\/(trades|profile\/)/.test(location.pathname) ? [...document.querySelectorAll("span, button")].find(is) || null : null;
      })();
      let compose = composeMark ? composeMark.parentElement : null;
      while (compose && compose !== document.documentElement && !compose.querySelector('[class*="glow-"]')) compose = compose.parentElement;
      const onTrades = /^\/trades/.test(location.pathname);
      const tradeView = (t) => { const ov = t.closest(".fixed.inset-0"); return onTrades || (!!ov && [...ov.querySelectorAll("h2, h3, p")].some((e) => /^(Détail de l'échange|Vous offrez|En échange de)$/i.test((e.textContent || "").trim()))); };
      document.querySelectorAll("span[data-wma-kw]").forEach((b) => b.remove());   // pastilles des lignes « R · Titre » (avant 0.76.1)
      const texts = tiles.map((t) => t.innerText);   // 0.76.2 : toutes les lectures avant les ajouts (pas de mise en page forcée par carte)
      const plan = tiles.map((t, ti) => {
        const lines = texts[ti].split("\n").map((l) => l.trim()).filter(Boolean);
        const r = (lines[0] || "").toUpperCase();
        if (!/^(L|UR|SR|R|PC|C)$/.test(r) || !lines[1]) return null;
        const inCompose = !!compose && compose.contains(t);
        const hideKw = !inCompose && tradeView(t);
        let kw = showKw && !hideKw ? kwIdx.get(keyOf(lines[1], r)) || "" : "";
        if (!kw && showKw && !hideKw) {   // carte reçue d'un autre de mes comptes : mot-clé de la mémoire commune
          const cid = idx.get(keyOf(lines[1], r));
          // Fenêtre de composition (demande du 17/12) : aussi les cartes de l'AUTRE partie (un autre de mes comptes).
          if (cid && sharedKw[`${cid}|${r}`] && (ownKeys.has(keyOf(lines[1], r)) || inCompose || /^\/collection/.test(location.pathname))) kw = sharedKw[`${cid}|${r}`];
          // Sans identifiant (liste de l'autre partie inconnue de l'extension) : par titre + rareté.
          else if (!kw && (inCompose || ownKeys.has(keyOf(lines[1], r)))) kw = sharedByTitle[keyOf(lines[1], r)] || "";
        }
        let kb = t.querySelector(`:scope > [data-wma-kw="${INST}"]`);
        if (kw && !kb) { kb = mark(document.createElement("div")); kb.dataset.wmaKw = INST; kb.style.cssText = KW_BADGE; t.appendChild(kb); }
        if (kb && !kw) kb.remove();
        else if (kb && kb.textContent !== kw) kb.textContent = kw;
        const id = idx.get(keyOf(lines[1], r));
        const pk = id ? `${id}|${r}` : null;
        const known = pk && labels.get(pk);
        if (showPrices && pk && (!known || Date.now() - known.at > 120000)) todo.push(pk);
        return [t, pk];
      });
      if (todo.length) {
        busy = true;
        if (labels.size > LABELS_MAX) labels.clear();   // 0.77.0 : cache borné
        try { const got = await toBg({ cmd: "priceLabels", keys: [...new Set(todo)].slice(0, 500) }) || {};   // 500 au plus par demande (service worker)
          for (const [k, v] of Object.entries(got)) labels.set(k, { label: v, at: Date.now() }); }
        catch (_e) { /* extension rechargée : la copie s'arrête au prochain tour */ }
        finally { busy = false; }
      }
      for (const p of plan) {
        if (!p || !showPrices) continue;
        const [t, pk] = p;
        const label = pk ? (labels.get(pk) || {}).label || "nc" : "nc";
        let b = t.querySelector(`:scope > [data-wma-price="${INST}"]`);
        if (!b) { b = mark(document.createElement("div")); b.dataset.wmaPrice = INST; b.style.cssText = BADGE; b.title = "Prix moyen (WikiMasters Assistant) : nc = non chargé, - = aucune vente"; t.appendChild(b); }
        const txt = label === "nc" || label === "-" ? label : `≈ ${label}`;
        if (b.textContent !== txt) { b.textContent = txt; b.style.opacity = label.endsWith("W") ? "1" : ".65"; }
      }
    }
    every(tilePass, 1500);

    // ---------------- Échanges (demande du 01/12) : total estimé de chaque partie (échanges reçus/envoyés et détail),
    // et total de la sélection pendant la composition d'une offre. Prix des cartes concernées chargés au besoin
    // (1 requête par carte au plus, cache 24 h) ; le site n'est relu (/api/trades) qu'une fois par minute sur la page Échanges.
    let trades = null, tradesAt = 0, tradesBusy = false, myId = null;
    const selection = new Map();      // composition d'une offre : cartes sélectionnées (« me » / « them »)
    // 0.77.0 (revue 23/12) : carte demandée → heure de la prochaine demande permise (Infinity si obtenue). Avant, une demande
    // en échec était refaite au passage suivant (toutes les 2 s pendant la composition d'une offre) : maintenant 1 min plus tard.
    const asked = new Map();
    chrome.storage.local.get("myUserId").then((x) => { myId = x.myUserId || null; }).catch(() => {});
    const valueOf = (id, r) => {
      const l = id ? (labels.get(`${id}|${r}`) || {}).label : null;
      return l && /W$/.test(l) ? Number(l.replace(/[^\d]/g, "")) : l === "-" ? 0 : null;
    };
    const fmt = (n) => `${Math.round(n).toLocaleString("fr-FR")} W`;
    async function loadPrices(cards) {
      const now = Date.now();
      const todo = cards.filter((c) => c.cardId && !((asked.get(`${c.cardId}|${c.rarity}`) || 0) > now) && valueOf(c.cardId, c.rarity) == null).slice(0, 40);
      if (!todo.length) return;
      todo.forEach((c) => asked.set(`${c.cardId}|${c.rarity}`, Infinity));   // seulement les cartes envoyées (les suivantes au tour d'après)
      const later = () => todo.forEach((c) => asked.set(`${c.cardId}|${c.rarity}`, Date.now() + 60000));
      try {
        const got = await toBg({ cmd: "pricesFor", cards: todo }) || {};
        for (const [k, v] of Object.entries(got)) labels.set(k, { label: v, at: Date.now() });
        if (got.error) later();
      } catch (_e) { later(); }   // échec : redemandées 1 min plus tard
    }
    const sum = (cards) => {
      let total = 0, nc = 0;
      for (const c of cards) { const v = valueOf(c.cardId, c.rarity); if (v == null) nc += 1; else total += v; }
      return { total, nc, n: cards.length };
    };
    const sideTxt = (s, wb) => `≈ ${fmt(s.total + (wb || 0))}${wb ? ` (dont ${wb} WB)` : ""}${s.nc ? ` · ${s.nc} prix inconnu(s)` : ""}`;
    const TAG = "margin-left:8px;padding:1px 8px;border-radius:7px;background:rgba(10,14,24,.85);color:#fde68a;border:1px solid rgba(253,230,138,.55);font:700 12px system-ui,sans-serif;white-space:nowrap";
    const putTag = (after, text, color) => {
      let t = after.querySelector(`:scope > [data-wma-trade="${INST}"]`);
      if (!t) { t = mark(document.createElement("span")); t.dataset.wmaTrade = INST; t.style.cssText = TAG; after.appendChild(t); }
      if (t.textContent !== text) t.textContent = text;
      if (color) t.style.color = color;
    };
    const titlesIn = (box) => {
      const out = [];
      for (const s of box.querySelectorAll("span")) { const m = /^(L|UR|SR|R|PC|C) · (.+)$/.exec((s.textContent || "").trim()); if (m && !s.children.length) out.push(m[2].replace(/…$/, "")); }
      for (const t of box.querySelectorAll('[class*="glow-"]')) { const l = t.innerText.split("\n").map((x) => x.trim()).filter(Boolean); if (l[1]) out.push(l[1]); }
      return out;
    };
    // 0.76.2 : échange d'un bloc cherché parmi les échanges EN ATTENTE seulement, résultat gardé tant que le bloc et la liste
    // relue n'ont pas changé (avant : jusqu'à 1 800 titres × 106 échanges par en-tête, ~16 s par passage → page figée, 23/12).
    const boxTrade = new WeakMap();
    // 0.77.0 (revue 23/12) : rareté et titre d'une carte, relus (innerText) seulement si son contenu a changé (textContent, sans
    // mise en page) ; la fenêtre de composition d'un gros compte peut afficher des milliers de cartes, relues toutes les 2 s avant.
    const tileParse = new WeakMap();
    const parseTile = (t) => {
      const sig = t.textContent, got = tileParse.get(t);
      if (got && got.sig === sig) return got;
      const l = t.innerText.split("\n").map((x) => x.trim()).filter(Boolean);
      const r = (l[0] || "").toUpperCase();
      const v = { sig, r: /^(L|UR|SR|R|PC|C)$/.test(r) && l[1] ? r : null, title: l[1] || null };
      tileParse.set(t, v);
      return v;
    };
    function tradeFor(box) {
      const ts = titlesIn(box);
      const sig = `${tradesAt}|${ts.join("|")}`;
      const got = boxTrade.get(box);
      if (got && got.sig === sig) return got.tr;
      let best = null, score = 0;
      for (const tr of trades || []) {
        if (tr.status !== "pending") continue;
        const names = (tr.items || []).map((i) => (i.card && i.card.wikipedia_title) || "");
        const sc = ts.filter((t) => names.some((n) => n === t || n.startsWith(t))).length;
        if (sc > score) { best = tr; score = sc; }
      }
      boxTrade.set(box, { sig, tr: best });
      return best;
    }
    const partyOf = (tr, name) => (/^vous$/i.test(name) ? myId : tr.initiator && tr.initiator.username === name ? tr.initiator_id : tr.recipient && tr.recipient.username === name ? tr.recipient_id : null);
    const cardsOf = (tr, uid) => (tr.items || []).filter((i) => i.offered_by === uid).map((i) => ({ cardId: (i.card && i.card.id) || i.card_id, rarity: i.snapshot_rarity || (i.card && i.card.rarity) }));
    const wbOf = (tr, uid) => (uid === tr.initiator_id ? tr.initiator_wikibidous : tr.recipient_wikibidous) || 0;

    // Mots-clés des lignes compactes « R · Titre » de la liste des échanges (17/12) : retirés en 0.76.1 (demande du 22/12 :
    // l'Historique en était surchargé) ; mot-clé seulement dans la fenêtre de composition (boucle des cartes ci-dessus).

    every(async () => {
      if (!showPrices || document.hidden) return;   // 0.77.0 : onglet caché, ni affichage ni relecture de /api/trades
      // Échanges : page /trades, ou fenêtre d'échange ouverte ailleurs (profil d'un joueur…), reconnue à son contenu.
      const onTrades = /^\/trades/.test(location.pathname);
      // 0.77.0 (revue 23/12) : hors /trades et /profile, une fenêtre d'échange est une fenêtre « .fixed.inset-0 » (relevé du
      // 22/12) : sans elle, rien à faire et aucun parcours de la page (avant : tous les span de la page toutes les 2 s, y
      // compris une grosse Collection).
      const onProfile = /^\/profile\//.test(location.pathname);
      const overlays = [...document.querySelectorAll(".fixed.inset-0")].filter((ov) => ov.querySelector("span, p, h3, h4"));
      if (!onTrades && !onProfile && !overlays.length) { selection.clear(); return; }
      const isMe = (e) => !e.children.length && /^Moi : \d+ cartes?$/.test((e.textContent || "").trim());
      const meSpan = overlays.reduce((f, ov) => f || [...ov.querySelectorAll("span")].find(isMe), null)
        || (onTrades || onProfile ? [...document.querySelectorAll("span")].find(isMe) || null : null);
      if (!onTrades && !meSpan && !onProfile && !overlays.some((ov) => /En échange de/i.test(ov.textContent || ""))) { selection.clear(); return; }
      if (!onTrades && !meSpan && ![...document.querySelectorAll("span, p, h3, h4")].some((e) => !e.children.length && /^En échange de$/i.test((e.textContent || "").trim()))) return;
      // 0.76.2 (demande du 23/12) : totaux des échanges seulement sur « Reçues » (et son détail) ; rien sur « Envoyées » ni
      // « Historique » (onglet actif souligné « border-b-2 », même adresse /trades) ; la composition garde sa barre.
      const tab = onTrades ? [...document.querySelectorAll("button")].find((x) => /border-b-2/.test(x.className) && /^(Reçues|Envoyées|Historique)/.test(x.textContent.trim())) : null;
      const listTotals = !(tab && /^(Envoyées|Historique)/.test(tab.textContent.trim()));
      if (!listTotals) document.querySelectorAll(`span[data-wma-trade="${INST}"]`).forEach((b) => b.remove());
      if (!listTotals && !meSpan) return;
      if (!tradesBusy && Date.now() - tradesAt > 60000) {
        tradesBusy = true;
        // 0.77.0 (revue 23/12) : 1 lecture par minute au plus, même en échec (avant : site injoignable ou erreur = nouvelle
        // requête toutes les 2 s, car « trades » restait vide) ; une réponse en erreur ne remplace plus la liste connue.
        tradesAt = Date.now();
        try {
          toBg({ type: "wma-price-seen" }).catch(() => {});   // compté dans la limite du compte (0.51.0)
          const res = await fetch("/api/trades", { credentials: "include", headers: { Accept: "application/json" } });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const j = await res.json();
          trades = (j && j.trades) || []; tradesAt = Date.now();
          for (const tr of trades) for (const i of tr.items || []) {
            const n = i.card && i.card.wikipedia_title, ir = i.snapshot_rarity || (i.card && i.card.rarity), cid = (i.card && i.card.id) || i.card_id;
            if (n && ir && cid && !idx.has(keyOf(n, ir))) idx.set(keyOf(n, ir), cid);
          }
          // 0.76.2 : prix chargés seulement pour les échanges REÇUS en attente (totaux affichés sur « Reçues » seulement).
          const cards = trades.filter((t) => t.status === "pending" && (!myId || t.recipient_id === myId)).flatMap((t) => cardsOf(t, t.initiator_id).concat(cardsOf(t, t.recipient_id)));
          await toBg({ cmd: "priceLabels", keys: [...new Set(cards.map((c) => `${c.cardId}|${c.rarity}`))].slice(0, 500) }).then((got) => {
            for (const [k, v] of Object.entries(got || {})) labels.set(k, { label: v, at: Date.now() });
          }).catch(() => {});
          await loadPrices(cards);
        } catch (_e) { /* page sans échange ou session expirée */ }
        finally { tradesBusy = false; }
      }
      // Échanges affichés (liste et détail) : « X offre » puis « En échange de » (reçu) ou « Vous offrez » puis « X offre ».
      // 0.76.2 : bloc d'un échange = premier parent qui porte exactement ses 2 en-têtes (avant : remontée jusqu'au 1er
      // « En échange de » de la page, souvent la liste entière, constaté le 23/12).
      // En-tête déjà complété par son total (pastille de l'extension) : toujours reconnu, pour suivre les prix chargés ensuite.
      const headText = (e) => (!e.children.length ? (e.textContent || "").trim()
        : e.children.length === 1 && e.lastElementChild.dataset.wmaTrade === INST && e.firstChild && e.firstChild.nodeType === 3 ? e.firstChild.nodeValue.trim() : "");
      const isHead = (e) => /^(.+ offre[sz]?|vous offrez|en échange de)$/i.test(headText(e));
      const heads = listTotals ? [...document.querySelectorAll("p, h3, h4, span")].filter(isHead) : [];
      for (const h of heads) {
        if (!/offre[sz]?$/i.test(headText(h))) continue;
        let box = h.parentElement, hs = [];
        for (let i = 0; box && box !== document.body && i < 10; i += 1, box = box.parentElement) { hs = [...box.querySelectorAll("p, h3, h4, span")].filter(isHead); if (hs.length >= 2) break; }
        if (!box || box === document.body || hs.length !== 2 || hs[0] !== h) continue;
        const tr = tradeFor(box);
        if (!tr) continue;
        const name = headText(h).replace(/\s+offre[sz]?$/i, "");
        const giver = partyOf(tr, name);
        if (!giver) continue;
        const other = giver === tr.initiator_id ? tr.recipient_id : tr.initiator_id;
        const h2 = hs[1];
        const a = sum(cardsOf(tr, giver)), b = sum(cardsOf(tr, other));
        const wa = wbOf(tr, giver), wb = wbOf(tr, other);
        putTag(h, sideTxt(a, wa));
        if (h2) {
          // Écart pour moi = ce que je reçois − ce que je donne.
          const gain = myId ? (giver === myId ? (b.total + wb) - (a.total + wa) : (a.total + wa) - (b.total + wb)) : null;
          putTag(h2, `${sideTxt(b, wb)}${gain != null ? ` · écart pour vous : ${gain >= 0 ? "+" : "−"}${fmt(Math.abs(gain))}` : ""}`, gain == null ? null : gain >= 0 ? "#34d399" : "#f87171");
        }
      }
      // Composition d'une offre : total de la sélection de chaque côté.
      if (!meSpan) { selection.clear(); return; }
      const row = meSpan.parentElement;
      const themSpan = [...row.querySelectorAll("span")].find((e) => e !== meSpan && !e.children.length && /^.+ : \d+ cartes?$/.test((e.textContent || "").trim()));
      // Onglets « Mes cartes » / « Cartes de X » ; le site leur ajoute le nombre de cartes choisies (« Mes cartes1 », constaté le 01/12).
      const croot = meSpan.closest(".fixed.inset-0") || document;   // 0.77.0 : fenêtre de composition seulement
      const tabs = [...croot.querySelectorAll("button")].filter((x) => /^(Mes cartes|Cartes de .+?)\d*$/.test(x.textContent.trim()));
      const active = tabs.find((x) => x.classList.contains("border-b-2"));
      if (!active) return;
      const side = /^Mes cartes/.test(active.textContent.trim()) ? "me" : "them";
      for (const t of croot.querySelectorAll('[class*="glow-"]')) {
        const btn = t.closest("button");
        if (!btn) continue;
        const { r, title } = parseTile(t);
        if (!r) continue;
        const k = `${side}|${title}|${r}`;
        if (btn.classList.contains("border-[var(--color-accent)]")) selection.set(k, { side, title, rarity: r, cardId: idx.get(keyOf(title, r)) || null });
        else selection.delete(k);
      }
      const n = (sp) => Number(((sp && sp.textContent) || "").replace(/^.*: (\d+) cartes?$/, "$1")) || 0;
      const want = { me: n(meSpan), them: n(themSpan) };
      for (const s of ["me", "them"]) if (!want[s]) for (const k of [...selection.keys()]) if (k.startsWith(s + "|")) selection.delete(k);
      const pick = (s) => [...selection.values()].filter((x) => x.side === s);
      await loadPrices([...selection.values()].filter((x) => x.cardId));
      const mine = sum(pick("me")), theirs = sum(pick("them"));
      const partial = (s, got) => (got.n < want[s] ? ` (${got.n}/${want[s]} vues)` : "");
      const gain = theirs.total - mine.total;
      let bar = row.parentElement.querySelector(`:scope > [data-wma-trade="${INST}"]`);
      if (!bar) { bar = mark(document.createElement("div")); bar.dataset.wmaTrade = INST; bar.style.cssText = "text-align:center;margin:4px 0;font:700 13px system-ui,sans-serif;color:#fde68a"; row.after(bar); }
      const txt = `Je donne ≈ ${fmt(mine.total)}${mine.nc ? ` (+${mine.nc} nc)` : ""}${partial("me", mine)} · je reçois ≈ ${fmt(theirs.total)}${theirs.nc ? ` (+${theirs.nc} nc)` : ""}${partial("them", theirs)} · écart : ${gain >= 0 ? "+" : "−"}${fmt(Math.abs(gain))}`;
      if (bar.textContent !== txt) bar.textContent = txt;
      bar.style.color = !want.me && !want.them ? "#fde68a" : gain >= 0 ? "#34d399" : "#f87171";
    }, 2000);
  } catch (_e) { /* affichage des prix indisponible : sans effet sur le reste */ }

  // ------------------------------------------------------------------ succès : réclamation EN DIRECT
  // Constaté le 30/11/2026 sur /achievements : chaque succès débloqué non réclamé a un bouton « Réclamer » ; le site
  // envoie alors POST /api/achievements/claim {achievement_id} → {ok, already_claimed, claimed_at, amount}.
  let pendingClaim = null;
  // Ma collection affichée par le site (hook.js) : transmise au service worker par le bloc des prix (seulement les différences, 0.77.0).
  // 0.64.0 (demande du 21/12) : son du site réglé depuis HubMasters (valeur « wiki-masters-sound » de la page : « off » = coupé,
  // absente = son actif ; c'est ce que fait le bouton « Sons » des préférences). Aucune requête au site.
  const applySound = (v) => { try { if (v === "off") localStorage.setItem("wiki-masters-sound", "off"); else if (v === "on") localStorage.removeItem("wiki-masters-sound"); } catch (_e) { /* page sans stockage */ } };
  chrome.storage.local.get("siteSound").then((x) => applySound(x.siteSound)).catch(() => {});
  onStore(["siteSound"], (ch, area) => { if (area === "local" && ch.siteSound && alive()) applySound(ch.siteSound.newValue); });
  // 0.76.0 (demande du 22/12) : thème des fêtes du site réglé depuis HubMasters (valeur « wiki-masters-holiday » : « off » = désactivé,
  // comme l'interrupteur « Thème des fêtes » des préférences ; guirlandes animées qui chargeaient la carte graphique en boucle). Le site
  // lit cette valeur au chargement de la page : thème encore affiché (classe « holiday » sur <html>, guirlandes « .holiday-only » ;
  // constaté le 22/12 : tout disparaît quand la valeur est « off » au chargement) → l'extension recharge l'onglet quand la session est
  // libre (3 fois par jour au plus : jamais de boucle si le site change). Aucune requête au site.
  // 0.78.0 (programme du 23/12) : un compte retrouvait le thème à chaque chargement malgré la valeur « off » (réécrite
  // 12 fois ; sans doute une préférence gardée par le site pour ce compte) → 3 rechargements par jour pour rien. Désormais
  // les décorations animées sont masquées par une feuille de style locale (guirlandes, neige, bas de page ; animations
  // arrêtées) : effet immédiat, sans rechargement ni requête au site. La valeur du site reste écrite comme avant.
  const HOLIDAY_OFF_CSS = ".holiday-only,.holiday-snow,.holiday-lights,.holiday-bank{display:none!important}" +
    ".holiday-flake,.holiday-flake__body,.holiday-lights__bulb{animation:none!important}";
  let holidayWant = null;
  const applyHoliday = (v) => {
    if (v !== "on" && v !== "off") return;
    holidayWant = v;
    try { if (localStorage.getItem("wiki-masters-holiday") !== v) localStorage.setItem("wiki-masters-holiday", v); } catch (_e) { /* page sans stockage : la feuille de style suffit */ }
    let st = document.getElementById("wma-holiday-off");
    if (v === "off" && !st) {
      st = document.createElement("style");
      st.id = "wma-holiday-off";
      st.textContent = HOLIDAY_OFF_CSS;
      document.documentElement.appendChild(st);
    } else if (v === "on" && st) st.remove();
  };
  chrome.storage.local.get("siteHoliday").then((x) => applyHoliday(x.siteHoliday)).catch(() => {});
  onStore(["siteHoliday"], (ch, area) => { if (area === "local" && ch.siteHoliday && alive()) applyHoliday(ch.siteHoliday.newValue); });
  // feuille de style retirée par un nouveau rendu de la page → reposée (simple recherche par identifiant toutes les 10 s)
  setInterval(() => { if (holidayWant === "off" && alive() && !document.getElementById("wma-holiday-off")) applyHoliday("off"); }, 10000);
  // 0.63.0 : appels d'écriture du site (échanges, préférences) relevés pour apprendre leur format (action faite à la main).
  window.addEventListener("message", (e) => {
    if (e.source !== window || e.origin !== location.origin || !e.data || e.data.__wma !== "siteCall" || !alive()) return;
    const d = e.data;
    toBg({ type: "wma-site-call", method: String(d.method).slice(0, 10), path: String(d.path).slice(0, 200), body: d.body == null ? null : String(d.body).slice(0, 3000),
      status: Number(d.status) || 0, response: String(d.response || "").slice(0, 2000) }).catch(() => {});
  });
  // Prix demandés par le site lui-même (hook.js) : comptés dans la limite de l'extension (25 / min glissante).
  window.addEventListener("message", (e) => {
    if (e.source !== window || e.origin !== location.origin || !e.data || e.data.__wma !== "priceSeen" || !alive()) return;
    toBg({ type: "wma-price-seen" }).catch(() => {});
  });
  window.addEventListener("message", (e) => {
    if (e.source !== window || e.origin !== location.origin || !e.data || e.data.__wma !== "claim") return;
    if (pendingClaim) { const f = pendingClaim; pendingClaim = null; f({ status: Number(e.data.status), json: e.data.json }); }
  });
  const claimButtons = () => [...document.querySelectorAll("button")]
    .filter((b) => b.textContent.trim() === "Réclamer" && !b.disabled && b.offsetParent !== null);
  function achievementTitle(btn) {
    let el = btn.parentElement;
    for (let k = 0; k < 6 && el; k++, el = el.parentElement) {
      const lines = el.innerText.split("\n").map((l) => l.trim()).filter((l) => l && !/^\p{Extended_Pictographic}+$/u.test(l) && l !== "✅" && l !== "Réclamer");
      if (lines.length >= 2) return lines[0].replace(/\s*✅\s*$/, "");
    }
    return "succès";
  }

  async function claimAll(max) {
    if (location.pathname !== "/achievements") return { claimed: [], stopped: "notready", message: "Page Succès introuvable" };
    await waitFor(() => /débloqués/.test(text()), 15000);
    await sleep(rnd(1200, 2000));                       // laisser le site finir sa synchronisation
    const claimed = [];
    for (let i = 0; i < max; i++) {
      const btn = claimButtons()[0];
      if (!btn) break;
      const title = achievementTitle(btn);
      btn.scrollIntoView({ block: "center" });
      await sleep(rnd(500, 900));
      const result = new Promise((res) => { pendingClaim = res; setTimeout(() => { if (pendingClaim === res) { pendingClaim = null; res(null); } }, 10000); });
      btn.click();
      const r = await result;
      if (!r) return { claimed, stopped: "error", message: `Pas de réponse du site pour « ${title} »` };
      if (r.status !== 200 || !r.json || !r.json.ok) return { claimed, stopped: "response", message: `« ${title} » : ${(r.json && r.json.error) || "HTTP " + r.status}` };
      claimed.push({ title, amount: Number(r.json.amount) || 0, already: !!r.json.already_claimed });
      toBg({ type: "wma-claim-progress", claimed: claimed.length }).catch(() => {});
      await sleep(rnd(1500, 3000));
      if (claimButtons()[0] === btn) await sleep(1500);  // le bouton met parfois un instant à disparaître
    }
    return { claimed, stopped: "done" };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== "wma-claim-all") return false;
    claimAll(Math.min(80, Number(msg.max) || 80)).then(sendResponse, (e) => sendResponse({ claimed: [], stopped: "error", message: String(e) }));
    return true;
  });

  /**
   * Mise par clic (11/12) : sur la page de l'enchère, tape le montant dans « Montant de la mise » et clique sur
   * « Miser », comme une mise à la main ; c'est le site qui envoie la mise. Résultat lu par GET /api/marketplace/{id}.
   * Fenêtre du site (vérification…) : même règle que l'ouverture des paquets, UNE attente courte (6 s) sans y toucher,
   * puis on regarde si la mise est passée ; sinon échec « verification ».
   */
  async function bidByClick(auctionId, amount, myId) {
    if (location.pathname !== `/marketplace/${auctionId}`) return { ok: false, message: "page de l'enchère non affichée" };
    const field = () => document.querySelector('input[aria-label="Montant de la mise"]');
    const button = () => [...document.querySelectorAll("button")].find((b) => /^\s*Miser\s*$/.test(b.textContent) && !b.disabled);
    if (!(await waitFor(() => field() && button(), 15000))) return { ok: false, message: "bouton « Miser » introuvable" };
    const input = field();
    // Champ contrôlé par React : valeur posée par le « setter » natif puis événement input, comme une saisie.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, String(amount));
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await sleep(rnd(250, 500));
    if (Number(field().value) !== amount) return { ok: false, message: `montant non accepté par la page (${field().value})` };
    button().click();
    const placed = async (ms, stopOnModal = true) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        await sleep(1000);
        try {
          toBg({ type: "wma-price-seen" }).catch(() => {});   // 0.77.0 : compté dans la limite du compte (comme snipeRun)
          const a = ((await (await fetch(`/api/marketplace/${auctionId}`, { credentials: "include", headers: { Accept: "application/json" }, cache: "no-store" })).json()) || {}).auction;
          // Sans identifiant connu, seul le montant exact compte, et aucun identifiant n'en est déduit (revue tierce du 13/12 :
          // une mise plus haute d'un concurrent était prise pour la nôtre et son identifiant enregistré comme le nôtre).
          if (a && (myId ? Number(a.current_bid) >= amount && a.current_bidder_id === myId : Number(a.current_bid) === amount)) return { ok: true };
          if (a && myId && a.current_bidder_id && a.current_bidder_id !== myId && Number(a.current_bid) >= amount) return { ok: false, message: "surenchéri entre-temps" };
        } catch (_e) { /* relu au tour suivant */ }
        if (stopOnModal && modalOpen()) return null;                   // fenêtre du site : traitée ci-dessous
      }
      return { ok: false, message: "mise non constatée" };
    };
    let r = await placed(8000);
    if (r) return r;
    // Fenêtre (vérification) : on n'y touche pas. Le site la valide seul en 3-4 s (constaté par l'utilisateur, 11/12) :
    // attente de 6 s au plus (1 lecture par seconde, sortie dès que la mise est passée), une seule fois.
    toBg({ type: "wma-bid-wait" }).catch(() => {});
    r = await placed(6000, false);
    if (r && r.ok) return r;
    return { ok: false, verification: modalOpen(), message: modalOpen() ? "vérification du site toujours affichée après 6 s" : (r && r.message) || "mise non constatée après la fenêtre du site" };
  }
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== "wma-bid-click") return false;
    bidByClick(String(msg.auctionId), Math.floor(Number(msg.amount)), msg.myId || null)
      .then(sendResponse, (e) => sendResponse({ ok: false, message: String(e && e.message || e) }));
    return true;
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === "wma-ping") { sendResponse({ ok: true }); return false; }
    if (msg && msg.type === "wma-live-stop") { liveStopAt = 0; return false; }   // arrêt demandé par l'extension (délai dépassé)
    return false;
  });

  // Identifiant du compte connecté (revue tierce du 13/12) : lu dans le cookie de session du site (champ « sub » du jeton,
  // identique au seller_id / bidder_id de l'API, vérifié le 13/12). Seul l'identifiant sort de cette page, jamais le jeton.
  function sessionUserId() {
    try {
      const jar = Object.fromEntries(document.cookie.split(";").map((c) => c.trim()).filter(Boolean)
        .map((c) => { const i = c.indexOf("="); return [c.slice(0, i), decodeURIComponent(c.slice(i + 1))]; }));
      const name = Object.keys(jar).find((k) => /^sb-[a-z0-9]+-auth-token(\.0)?$/.test(k));
      if (!name) return null;
      const base = name.replace(/\.0$/, "");
      let raw = jar[base];
      if (!raw) { raw = ""; for (let i = 0; jar[`${base}.${i}`] !== undefined; i++) raw += jar[`${base}.${i}`]; }
      const json = JSON.parse(raw.startsWith("base64-") ? b64(raw.slice(7)) : raw);
      const sub = JSON.parse(b64(String(json.access_token).split(".")[1])).sub;
      return /^[0-9a-f-]{36}$/.test(sub || "") ? sub : null;
    } catch (_e) { return null; }
  }
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === "wma-whoami") { sendResponse({ userId: sessionUserId() }); return false; }
    if (!msg || msg.type !== "wma-live-open") return false;
    liveOpen(Math.min(12, Number(msg.max) || 12)).then(sendResponse, (e) => sendResponse({ opened: 0, stopped: "error", message: String(e) }));
    return true;
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== "wma-supa") return false;
    supa(msg.op, msg.args || {}).then(sendResponse, (e) => sendResponse({ status: 0, error: String(e && e.message || e) }));
    return true;
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== "wma-api") return false;
    const { method, path, body } = msg;
    if (!ALLOWED.some((a) => a.method === method && a.re.test(path))) {
      sendResponse({ status: 0, error: `Route non autorisée : ${method} ${path}` });
      return false;
    }
    const init = { method, credentials: "include", headers: { Accept: "application/json" } };
    // 0.77.0 (revue 23/12) : lecture (GET) abandonnée après 90 s (réseau bloqué : le service worker attendait sans fin, tâche
    // de collection ou de prix figée). Les écritures gardent leur attente : leur issue doit rester connue.
    if (method === "GET") init.signal = AbortSignal.timeout(90000);
    if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    fetch(path, init)
      .then(async (res) => {
        let json = null;
        try { json = await res.json(); } catch (_e) { /* réponse non JSON */ }
        sendResponse({ status: res.status, json });
      })
      .catch((e) => sendResponse({ status: 0, error: String(e) }));
    return true; // réponse asynchrone
  });
})();
