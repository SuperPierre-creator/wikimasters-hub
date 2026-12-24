import { DEFAULT_SETTINGS, MIN_INTERVAL_MINUTES, breakdownFromCounts, localDay } from "./lib/logic.js";

const $ = (id) => document.getElementById(id);
// 0.77.0 (revue 23/12) : un message refusé (service worker injoignable) donne { error } au lieu d'une exception non rattrapée.
const send = (msg) => chrome.runtime.sendMessage(msg).catch((e) => ({ error: String((e && e.message) || e) }));
$("ver").textContent = "v" + chrome.runtime.getManifest().version;   // version à côté du titre (17/12)
const fmtTime = (ms) => new Date(ms).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });

// Chrono : temps restant de l'attente de 6 s, mis à jour chaque seconde.
let waitInfo = null;
let runningOpened = 0;
function renderOpenMsg(running) {
  if (!running) { $("openMsg").textContent = ""; return; }
  const left = waitInfo ? Math.max(0, Math.ceil((waitInfo.until - Date.now()) / 1000)) : 0;
  $("openMsg").textContent = (waitInfo ? `⏸ ${waitInfo.reason} — reprise dans ${left} s · ` : "") +
    `Ouverture en cours : ${runningOpened} paquet(s) ouvert(s)… (en direct dans l’onglet « Paquets » du site)`;
}
setInterval(() => { if (waitInfo) renderOpenMsg(true); }, 1000);

/** Valeur d'un champ, sauf s'il est en cours de saisie (l'état change souvent pendant une ouverture). */
const setVal = (id, v) => { const e = $(id); if (e && document.activeElement !== e) e.value = v; };
// 0.77.0 (revue 23/12) : un seul rendu à la fois (les écritures rapprochées pendant une ouverture en lançaient plusieurs
// en parallèle) ; une seule lecture du stockage par rendu.
let rendering = null, renderAgain = false;
function render() {
  if (rendering) { renderAgain = true; return rendering; }
  rendering = (async () => { do { renderAgain = false; await renderNow(); } while (renderAgain); })().finally(() => { rendering = null; });
  return rendering;
}
let staleAskedFor = null;   // ouverture déjà signalée au service worker (une fois par ouverture, pas à chaque rendu)
async function renderNow() {
  const { settings = {}, state = {}, pullAgg = null, snipeSpend = [] } = await chrome.storage.local.get(["settings", "state", "pullAgg", "snipeSpend"]);
  renderRarities(pullAgg, state.lastRun);
  const st = { ...DEFAULT_SETTINGS, ...settings };
  $("autoOpen").checked = st.autoOpen;
  setVal("minMinutes", st.minMinutes);
  setVal("maxMinutes", st.maxMinutes);
  $("showClearWishlist").checked = !!st.showClearWishlist;
  $("showToolbar").checked = st.showToolbar !== false;
  $("showSitePrices").checked = st.showSitePrices !== false;
  $("showSiteKeywords").checked = st.showSiteKeywords !== false;
  $("openTiming").value = st.openTiming || "smart";
  $("randomBox").hidden = $("openTiming").value === "smart";
  $("autoClaim").checked = st.autoClaim !== false;
  $("nightPause").checked = st.nightPause !== false;
  $("nightCollection").checked = !!st.nightCollection;
  const np = state.nightPlan, hm = (t) => new Date(t).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
  const now = Date.now();
  $("nightInfo").textContent = (st.nightPause !== false && np && np.end > now ? (np.start > now ? `Prochaine pause : ${hm(np.start)} → ${hm(np.end)}` : `Pause en cours jusqu'à ${hm(np.end)}`) + ` (objectif ≈ ${np.target} / 24 h). ` : "")
    + (state.dailyRetryAt && state.dailyRetryAt > now ? `Limite du site atteinte : reprise à ${hm(state.dailyRetryAt)}.`
      : state.packs24h != null && state.packsWindowEnd ? `Ouverts depuis la remise à zéro du site : ${state.packs24h} / 120 (prochaine : ${hm(state.packsWindowEnd)}).` : "Compteur du site : connu après son premier refus « limite quotidienne ».");
  $("wishWatch").checked = !!st.wishWatch;
  setVal("snipeBudget", st.snipeBudget);
  $("wishSnipe").checked = !!st.wishSnipe;
  setVal("wishSnipePct", st.wishSnipePct);
  setVal("wishSnipeLeadSec", st.wishSnipeLeadSec);
  setVal("wishSnipeMaxW", st.wishSnipeMaxW || 0);
  $("snipeBidMode").value = st.snipeBidMode === "click" ? "click" : "request";
  const today = new Date().toDateString();
  const spent = snipeSpend.filter((x) => new Date(x.at).toDateString() === today).reduce((t, x) => t + (Number(x.amount) || 0), 0);
  $("budgetInfo").textContent = `Gagné aujourd'hui par les enchères auto : ${spent} W${st.snipeBudget > 0 ? ` / ${st.snipeBudget} W` : ""} (les mises en cours comptent aussi dans le budget).`;

  // Ouverture « en cours » depuis plus de 15 min = bloquée (le service worker la libère) : jamais d'affichage figé (04/12).
  const running = !!state.running && Date.now() - state.running < 15 * 60000;
  if (state.running && staleAskedFor !== state.running) { staleAskedFor = state.running; send({ cmd: "releaseStaleRun" }); }   // le service worker juge si elle est perdue
  const status = $("status");
  if (state.paused) { status.textContent = "En pause"; status.className = "pill warn"; }
  else if (running) { status.textContent = "Ouverture…"; status.className = "pill ok"; }
  else if (st.autoOpen) { status.textContent = "Actif"; status.className = "pill ok"; }
  else { status.textContent = "Arrêté"; status.className = "pill"; }
  waitInfo = running && state.runningWait && typeof state.runningWait === "object" && state.runningWait.until > Date.now() - 5000 ? state.runningWait : null;
  runningOpened = state.runningOpened || 0;
  renderOpenMsg(running);
  $("openNow").disabled = running;
  $("claimAll").disabled = !!state.claiming;
  const lc = state.lastClaim;
  $("claimMsg").textContent = state.claiming ? `En cours : ${state.claiming.claimed} réclamé(s)…`
    : lc ? `${new Date(lc.at).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })} : ${lc.count} succès, +${lc.total} W${lc.stopped !== "done" ? ` (arrêt : ${lc.message || lc.stopped})` : ""}` : "";

  $("pause").hidden = !state.paused;
  $("pause-reason").textContent = state.pauseReason || "";
  $("next").textContent = state.nextOpenAt ? `Prochaine ouverture vers ${fmtTime(state.nextOpenAt)}${({ smart: " (juste avant la réserve pleine)", night: " (fin de la pause de nuit)", prenight: " (juste avant la pause de nuit)", limit: " (limite de 120 paquets / 24 h)" })[state.nextOpenMode] || ""}` :
    (st.autoOpen ? "Aucune ouverture programmée." : "Ouverture automatique désactivée.");
  $("packs").textContent = state.packsRemaining != null ? `Paquets restants au dernier passage : ${state.packsRemaining}` : "";

  const last = state.lastRun;
  if (last) {
    const labels = { ok: "terminée", verification: "vérification anti-robot requise", auth: "non connecté",
                     rate_limited: "trop de requêtes", server_error: "erreur du site", error: "erreur", limit: "limite quotidienne atteinte" };
    const box = $("last");
    box.textContent = "";
    const p = document.createElement("div");
    p.textContent = `${new Date(last.at).toLocaleString("fr-FR")} — ${last.opened} paquet(s), ${labels[last.status] || last.status}${last.message ? " : " + last.message : ""}${last.tagged ? ` · ${last.tagged} étiquette(s) posée(s)` : ""}`;
    box.appendChild(p);
    if (last.cards && last.cards.length) {
      const ul = document.createElement("div");
      ul.style.marginTop = "4px";
      ul.textContent = last.cards.slice(-10).join(" · ");
      box.appendChild(ul);
    }
  }
}

function bars(id, counts) {
  const box = $(id);
  box.textContent = "";
  const b = breakdownFromCounts(counts);
  if (!b.length) { box.textContent = "—"; return; }
  for (const x of b) {
    const sp = document.createElement("span");
    sp.className = `r-${x.r}`;
    sp.textContent = `${x.r} ${x.n} (${x.pct.toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} %)`;
    box.appendChild(sp);
  }
  const t = document.createElement("span");
  t.textContent = `total ${b.reduce((s, x) => s + x.n, 0)}`;
  box.appendChild(t);
}

/** Statistiques tenues à jour par l'extension (pullAgg) : rien à relire dans l'historique complet. */
function renderRarities(agg, last) {
  bars("rLast", (last && last.rarities) || {});
  bars("rToday", (agg && agg.byDay && agg.byDay[localDay(new Date().toISOString())]) || {});
  bars("rAll", (agg && agg.total) || {});
}

async function saveSettings() {
  let min = Math.max(MIN_INTERVAL_MINUTES, Number($("minMinutes").value) || DEFAULT_SETTINGS.minMinutes);
  let max = Math.max(min, Number($("maxMinutes").value) || DEFAULT_SETTINGS.maxMinutes);
  await send({ cmd: "saveSettings", settings: { autoOpen: $("autoOpen").checked, minMinutes: min, maxMinutes: max, showClearWishlist: $("showClearWishlist").checked, showToolbar: $("showToolbar").checked, showSitePrices: $("showSitePrices").checked, showSiteKeywords: $("showSiteKeywords").checked, openTiming: $("openTiming").value, autoClaim: $("autoClaim").checked, nightPause: $("nightPause").checked, nightCollection: $("nightCollection").checked, wishWatch: $("wishWatch").checked } });
  render();
}

["autoOpen", "minMinutes", "maxMinutes", "showClearWishlist", "showToolbar", "showSitePrices", "showSiteKeywords", "openTiming", "autoClaim", "nightPause", "nightCollection", "wishWatch"].forEach((id) => $(id).addEventListener("change", saveSettings));
$("openNow").addEventListener("click", async () => {
  $("openNow").disabled = true;
  $("openMsg").textContent = "Ouverture en cours…";
  const r = await send({ cmd: "openNow" });
  await render();
  if (r && r.status === "busy") $("openMsg").textContent = "Une ouverture est déjà en cours.";
});
$("claimAll").addEventListener("click", () => { $("claimAll").disabled = true; $("claimMsg").textContent = "Ouverture de la page Succès…"; send({ cmd: "claimAchievements" }); });
$("resume").addEventListener("click", async () => { await send({ cmd: "resume" }); render(); });
// 0.28.2 : la popup attend la réponse avant de se fermer. Avant, si le service worker dormait, la fermeture immédiate
// coupait le message pendant son réveil : le 1er clic sur « Tableau » n'ouvrait rien. Repli après 3 s : ouverture directe.
document.querySelectorAll("button[data-tab]").forEach((b) => b.addEventListener("click", async () => {
  b.disabled = true;
  const r = await Promise.race([send({ cmd: "openDashboard", tab: b.dataset.tab }).catch(() => null), new Promise((ok) => setTimeout(ok, 3000, null))]);
  if (!r || !r.ok) await chrome.tabs.create({ url: chrome.runtime.getURL(`dashboard.html#${b.dataset.tab}`) }).catch(() => {});
  window.close();
}));
chrome.storage.onChanged.addListener((changes) => {
  // pas à chaque prix ou ligne de journal ; 0.77.0 : snipeSpend aussi (« Gagné aujourd'hui » restait sur l'ancienne valeur)
  if (changes.state || changes.settings || changes.pullAgg || changes.snipeSpend) render();
});
render();

// Enchères auto : budget et liste de souhaits (01/12). Activer « liste de souhaits » engage des dépenses futures :
// confirmation sur un bouton (R1), avec le max et le budget en clair.
const pctValue = () => { const v = Math.floor(Number($("wishSnipePct").value)); return Number.isFinite(v) && $("wishSnipePct").value !== "" ? Math.max(0, Math.min(1000, v)) : 80; };
const capValue = () => Math.max(0, Math.floor(Number($("wishSnipeMaxW").value) || 0));
async function saveSnipeSettings(extra = {}) {
  // Ni % ni max en W : l'enchère auto « liste de souhaits » est coupée (jamais de mise sans limite).
  if (!pctValue() && !capValue() && $("wishSnipe").checked) { $("wishSnipe").checked = false; extra = { ...extra, wishSnipe: false }; }
  await send({ cmd: "saveSettings", settings: { snipeBudget: Math.max(0, Math.floor(Number($("snipeBudget").value) || 0)),
    wishSnipePct: pctValue(),
    wishSnipeLeadSec: Math.max(5, Math.floor(Number($("wishSnipeLeadSec").value) || 20)),
    wishSnipeMaxW: Math.max(0, Math.floor(Number($("wishSnipeMaxW").value) || 0)), ...extra } });
  render();
}
$("snipeBidMode").addEventListener("change", () => send({ cmd: "saveSettings", settings: { snipeBidMode: $("snipeBidMode").value === "click" ? "click" : "request" } }));
["snipeBudget", "wishSnipePct", "wishSnipeLeadSec", "wishSnipeMaxW"].forEach((id) => $(id).addEventListener("change", () => saveSnipeSettings()));
$("wishSnipe").addEventListener("change", () => {
  if (!$("wishSnipe").checked) { $("wishSnipeConfirmBox").hidden = true; saveSnipeSettings({ wishSnipe: false }); return; }
  $("wishSnipe").checked = false;
  const b = Math.floor(Number($("snipeBudget").value) || 0);
  const pct = pctValue(), cap = capValue();
  if (!pct && !cap) { $("budgetInfo").textContent = "Indiquez un % du prix moyen ou un max en W (les deux à 0 : aucune limite, refusé)."; return; }
  const lim = pct ? `max ${pct} % du prix moyen${cap ? ` et ${cap} W au plus` : ""}` : `max ${cap} W (sans limite en %)`;
  $("wishSnipeConfirm").textContent = `Confirmer : ${lim}, budget ${b > 0 ? b + " W/jour" : "SANS LIMITE"}`;
  $("wishSnipeConfirmBox").hidden = false;
});
$("wishSnipeConfirm").addEventListener("click", () => { $("wishSnipeConfirmBox").hidden = true; saveSnipeSettings({ wishSnipe: true, wishWatch: true }); });
$("wishSnipeNo").addEventListener("click", () => { $("wishSnipeConfirmBox").hidden = true; });
