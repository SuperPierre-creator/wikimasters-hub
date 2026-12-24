// HubMasters (récap des sessions WikiMasters) — page. Ne parle qu'à ce serveur (la CSP interdit tout autre hôte).
// Classement « Plus chères » : mêmes calculs que l'extension (lib/logic.js servi tel quel par le serveur).
import { rankCards, startingBid, auctionForRow, planDiscard, saleScore, isSuspect, alertRuleLabel, explainHttp } from "./ext/logic.js";

const RAR = ["C", "PC", "R", "SR", "UR", "L"];
const RCOL = { C: "#9ca3af", PC: "#60a5fa", R: "#a78bfa", SR: "#f472b6", UR: "#fb923c", L: "#fcd34d" };
const PALETTE = ["#34d399", "#60a5fa", "#fbbf24", "#f472b6", "#a78bfa", "#fb923c", "#22d3ee", "#f87171", "#a3e635", "#e879f9", "#facc15", "#2dd4bf", "#c4b5fd", "#fda4af"];
const METRICS = {
  value: ["Valeur estimée de la collection", "W", false],
  balance: ["Solde (wikibidous)", "W", false],
  cards: ["Cartes (exemplaires)", "", false],
  pulls: ["Tirages cumulés", "", false],
  sold: ["Ventes cumulées", "W", false],
  pullsDay: ["Tirages par jour", "", true],
  soldDay: ["Ventes par jour", "W", true],
};
const TITLES = { ranking: "🗂 Collections", watch: "⭐ À surveiller", kept: "📚 Cartes gardées", alerts: "🔔 Alertes", overview: "📊 Vue d'ensemble", history: "📈 Évolution", pulls: "🎲 Tirages", sales: "💸 Ventes", tags: "🏷 Étiquettes", discard: "🗑 Défausses", journal: "📜 Journal", admin: "⚙ Administration" };
// Une ligne sous le titre : à quoi sert l'onglet (1.16.0, réorganisation du hub).
const DESCS = {
  overview: "État de chaque Chrome : extension, ouvertures, solde, alertes.",
  history: "Solde, valeur, cartes et ventes au fil des jours.",
  journal: "Messages des extensions (informations, avertissements, erreurs).",
  admin: "Sessions (allumées, éteintes, à la demande), santé du PC, pool partagé des prix, mises à jour.",
  ranking: "Charger les collections et les prix, trier, filtrer, puis défausser ou étiqueter.",
  watch: "Légendaires récentes et cartes de valeur faciles à vendre.",
  kept: "Cartes étiquetées de vos comptes et de vos contacts ; un titre déjà gardé n'est plus étiqueté ailleurs.",
  tags: "Étiquettes posées, règles d'étiquetage automatique de tous les comptes.",
  alerts: "Prévenir quand une carte légendaire suivie est mise en vente.",
  sales: "Ventes réalisées, mises en vente et statistiques par score vente.",
  pulls: "Cartes tirées par rareté, par compte et par jour.",
  discard: "Cartes défaussées par compte et par rareté.",
};
const NO_PICKER = new Set(["alerts", "admin"]);   // onglets qui ne dépendent pas des comptes choisis

let DATA = null;
let selected = new Set();
let tab = "overview";
const sortState = {};

const $ = (id) => document.getElementById(id);
const nf = new Intl.NumberFormat("fr-FR");
const fmt = (n) => (n == null || Number.isNaN(n) ? "—" : nf.format(Math.round(n)));
const fmtW = (n) => (n == null ? "—" : `${fmt(n)} W`);
const signed = (n, unit = "") => (n == null ? "—" : `${n > 0 ? "+" : ""}${fmt(n)}${unit ? " " + unit : ""}`);
function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") e.className = v; else if (k === "style") e.style.cssText = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) e.append(c instanceof Node ? c : String(c));
  return e;
}
const td = (v, cls) => el("td", { class: cls }, v);
// 1.64.0 (revue 23/12) : une liste déroulante de cette zone est en cours d'utilisation (focus) : le rafraîchissement
// périodique ne la remplace pas sous le doigt de l'utilisateur (Administration toutes les 15 s, Cartes gardées chaque minute).
const choosingIn = (box) => { const a = document.activeElement; return !!(a && box && a.tagName === "SELECT" && box.contains(a)); };
const num = (v) => el("td", { class: "num" }, v);
function when(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}
function ago(iso) {
  if (!iso) return "—";
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 1) return "à l'instant";
  if (m < 60) return `il y a ${m} min`;
  if (m < 48 * 60) return `il y a ${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}`;
  return `il y a ${Math.round(m / 1440)} j`;
}
const localDayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
// 1.64.0 (revue 23/12) : relectures périodiques (cartes gardées, étiquettes, statistiques de ventes) — une réponse identique à
// la précédente (même texte) garde l'objet déjà décodé : ni décodage, ni recalcul, ni tableau redessiné pour rien.
async function fetchText(url) {
  const r = await fetch(url, { cache: "no-store" });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}
const store = { get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (_e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_e) { /* stockage indisponible */ } } };

// ---------------------------------------------------------------- état d'une session
function status(s) {
  if (s.error) return ["bad", "illisible"];
  const a = s.auto || {};
  const now = Date.now();
  const night = a.nightStart && a.nightEnd && now >= Date.parse(a.nightStart) && now <= Date.parse(a.nightEnd);
  if (night) return ["night", "pause de nuit"];
  if (a.paused) return ["warn", `en pause${a.pauseReason ? " : " + a.pauseReason : ""}`];
  if (!a.autoOpen) return ["warn", "ouverture auto coupée"];
  const idle = s.lastActivity ? (now - Date.parse(s.lastActivity)) / 60000 : Infinity;
  if (idle > 180) return ["bad", `silencieux ${ago(s.lastActivity)}`];
  if (idle > 75) return ["warn", `calme ${ago(s.lastActivity)}`];
  return ["ok", "actif"];
}
function dayDelta(s, key) {
  const d = s.daily || {};
  const days = Object.keys(d).sort();
  if (!days.length) return null;
  const today = localDayKey(new Date());
  const last = days[days.length - 1];
  if (last !== today) return 0;
  const prev = days.length > 1 ? d[days[days.length - 2]] : null;
  const v = d[last][key];
  return v == null || !prev || prev[key] == null ? null : v - prev[key];
}
const sel = () => (DATA ? DATA.sessions.filter((s) => selected.has(s.id) && !s.error) : []);
const sum = (arr, f) => arr.reduce((t, x) => t + (Number(f(x)) || 0), 0);
// Prix suspect : isSuspect de l'extension (lib/logic.js), même règle que la vente en boucle.
const SUSPECT_TIP = "Prix suspect : plus de 3 fois le prix des 1 % les plus chères de sa rareté avec au plus 3 ventes au total (ou plus de 10 fois avec au plus 2 ventes récentes) — valeur probablement gonflée";

// ---------------------------------------------------------------- tableau triable
// 1.64.0 (revue 23/12) : « limit » = lignes affichées au plus, après le tri (les lignes affichées sont gardées dans
// sortState[id].shown : case d'en-tête d'« À surveiller »).
function table(id, cols, rows, foot, limit = 0) {
  const t = $(id);
  const st = sortState[id] || (sortState[id] = { col: null, dir: -1 });
  const thead = el("tr", {}, cols.map((c, i) => {
    const th = el("th", { class: `${c.num ? "num " : ""}sortable${st.col === i ? " sorted" : ""}` }, c.label);
    th.addEventListener("click", () => { st.dir = st.col === i ? -st.dir : (c.num ? -1 : 1); st.col = i; table(id, cols, rows, foot, limit); });
    return th;
  }));
  let r = rows.slice();
  if (st.col != null) {
    const k = cols[st.col].sort || ((x) => x[st.col]);
    r.sort((a, b) => { const va = k(a), vb = k(b); return (va > vb ? 1 : va < vb ? -1 : 0) * st.dir; });
  }
  if (limit && r.length > limit) r = r.slice(0, limit);
  st.shown = r;
  t.tHead.replaceChildren(thead);
  t.tBodies[0].replaceChildren(...r.map((row) => el("tr", {}, cols.map((c, i) => (c.render ? c.render(row) : (c.num ? num(fmt(row[i])) : td(row[i])))))));
  if (t.tFoot) t.tFoot.replaceChildren(...(foot ? [el("tr", {}, foot.map((f, i) => (cols[i] && cols[i].num ? num(f) : td(f))))] : []));
}

// ---------------------------------------------------------------- sélection
function renderChips() {
  const box = $("chips");
  box.replaceChildren(...DATA.sessions.map((s) => {
    const [cls, txt] = status(s);
    const c = el("span", { class: `chip${selected.has(s.id) ? " on" : ""}`, title: `Chrome ${s.label} : ${txt}`, role: "checkbox", "aria-checked": String(selected.has(s.id)), tabindex: "0" },
      el("span", { class: `dot ${cls}` }), s.label);
    const toggle = (ev) => {
      if (ev.altKey || ev.ctrlKey || ev.metaKey) selected = new Set([s.id]);
      else if (selected.has(s.id)) selected.delete(s.id); else selected.add(s.id);
      saveSel(); render();
    };
    c.addEventListener("click", toggle);
    c.addEventListener("keydown", (e) => { if (e.key === " " || e.key === "Enter") { e.preventDefault(); toggle(e); } });
    return c;
  }));
}
function saveSel() { store.set("wmr.sel", [...selected]); }

// ---------------------------------------------------------------- vue d'ensemble
function kpi(label, value, sub, delta) {
  return el("div", { class: "kpi" }, el("span", {}, label), el("b", {}, value),
    delta != null ? el("small", { class: `delta ${delta > 0 ? "pos" : delta < 0 ? "neg" : ""}` }, `${signed(delta)} aujourd'hui`) : "",
    sub ? el("small", {}, delta != null ? ` · ${sub}` : sub) : "");
}
function renderOverview() {
  const S = sel();
  const tot = (k) => sum(S, (s) => s.now && s.now[k]);
  const dlt = (k) => sum(S, (s) => dayDelta(s, k));
  $("kpis").replaceChildren(
    kpi("Solde", fmtW(tot("balance")), `${S.length} compte(s)`, dlt("balance")),
    kpi("Valeur estimée", fmtW(tot("value")), "prix moyens connus", dlt("value")),
    kpi("Cartes", fmt(tot("cards")), "exemplaires", dlt("cards")),
    kpi("Tirages", fmt(tot("pulls")), "depuis le début", dlt("pulls")),
    kpi("Ventes", fmtW(tot("sold")), "cumulées", dlt("sold")),
    kpi("Succès", fmtW(sum(S, (s) => s.achievements)), "récompenses"),
    kpi("Enchères en cours", fmt(sum(S, (s) => s.auctions && s.auctions.count)), `sur ${fmt(sum(S, (s) => s.auctions && s.auctions.max))} places`),
    kpi("Alertes 24 h", fmt(sum(S, (s) => s.warn24h)), "avertissements + erreurs"),
  );
  const rows = DATA.sessions.filter((s) => selected.has(s.id)).map((s) => {
    if (s.error) return [s.label, ["bad", "illisible"], null, null, null, null, null, null, null, null, null, s];
    const a = s.auto || {};
    return [s.label, status(s), s.lastActivity, a.nextOpenAt, s.now.balance, s.now.value, s.now.cards,
      dayDelta(s, "pulls"), dayDelta(s, "sold"), s.auctions ? s.auctions.count : null, s.warn24h, s];
  });
  const cols = [
    { label: "Compte", render: (r) => td(el("b", {}, r[0])), sort: (r) => sortKey(r[11]) },
    { label: "État", render: (r) => td(el("span", { class: `pill ${r[1][0] === "night" ? "" : r[1][0]}` }, r[1][1])), sort: (r) => r[1][1] },
    { label: "Dernière activité", render: (r) => td(ago(r[2]), "small"), sort: (r) => r[2] || "" },
    { label: "Prochaine ouverture", render: (r) => td(r[3] && Date.parse(r[3]) > Date.now() - 600000 ? when(r[3]) : "—", "small"), sort: (r) => r[3] || "" },
    { label: "Solde", num: true, render: (r) => num(fmtW(r[4])), sort: (r) => r[4] ?? -1 },
    { label: "Valeur", num: true, render: (r) => num(fmtW(r[5])), sort: (r) => r[5] ?? -1 },
    { label: "Cartes", num: true, sort: (r) => r[6] ?? -1 },
    { label: "Tirages auj.", num: true, sort: (r) => r[7] ?? -1 },
    { label: "Ventes auj.", num: true, render: (r) => num(r[8] == null ? "—" : fmtW(r[8])), sort: (r) => r[8] ?? -1 },
    { label: "Enchères", num: true, render: (r) => num(r[11].auctions ? `${fmt(r[9])} / ${fmt(r[11].auctions.max)}` : "—"), sort: (r) => r[9] ?? -1 },
    { label: "Alertes 24 h", num: true, render: (r) => num(r[10] ? el("span", { class: "pill warn" }, fmt(r[10])) : "0"), sort: (r) => r[10] ?? 0 },
  ];
  const ok = rows.filter((r) => !r[11].error);
  const foot = ok.length > 1 ? ["Total", "", "", "", fmtW(sum(ok, (r) => r[4])), fmtW(sum(ok, (r) => r[5])), fmt(sum(ok, (r) => r[6])),
    fmt(sum(ok, (r) => r[7])), fmtW(sum(ok, (r) => r[8])), fmt(sum(ok, (r) => r[9])), fmt(sum(ok, (r) => r[10]))] : null;
  table("sessTable", cols, rows, foot);
}
function sortKey(s) { return /^\d+$/.test(s.id) ? Number(s.id) : 1000 + s.id.charCodeAt(0); }

// ---------------------------------------------------------------- évolution
function seriesFor(s, metric, days) {
  const d = s.daily || {};
  if (metric === "pullsDay" || metric === "soldDay") {
    const k = metric === "pullsDay" ? "pulls" : "sold";
    const keys = Object.keys(d).sort();
    const out = {};
    keys.forEach((day, i) => { if (i > 0 && d[day][k] != null && d[keys[i - 1]][k] != null) out[day] = d[day][k] - d[keys[i - 1]][k]; });
    if (metric === "pullsDay") for (const [day, r] of Object.entries(s.pullsByDay || {})) out[day] = sum(Object.values(r), (x) => x);
    return days.map((day) => (out[day] == null ? null : out[day]));
  }
  return days.map((day) => (d[day] && d[day][metric] != null ? d[day][metric] : null));
}
function lastDays(n) {
  const out = [];
  const d = new Date();
  for (let i = n - 1; i >= 0; i--) { const x = new Date(d); x.setDate(d.getDate() - i); out.push(localDayKey(x)); }
  return out;
}
function renderHistory() {
  const metric = $("histMetric").value, mode = $("histMode").value, n = Number($("histDays").value);
  const S = sel();
  let days = lastDays(n);
  const per = S.map((s) => ({ s, v: seriesFor(s, metric, days) }));
  const first = days.findIndex((_d, i) => per.some((p) => p.v[i] != null));
  if (first > 0) { days = days.slice(first); per.forEach((p) => { p.v = p.v.slice(first); }); }
  const [mLabel, unit, isRate] = METRICS[metric];
  let lines;
  if (mode === "sum") {
    // Total : un jour sans relevé pour un compte reprend sa dernière valeur connue (cumuls), 0 pour un débit.
    const filled = per.map((p) => { let lastV = null; return p.v.map((v) => (v == null ? (isRate ? 0 : lastV) : (lastV = v))); });
    lines = [{ name: "Total", color: "#34d399", v: days.map((_d, i) => (per.length && filled.some((f) => f[i] != null) ? sum(filled, (f) => f[i]) : null)) }];
  } else {
    lines = per.map((p, i) => ({ name: p.s.label, color: PALETTE[i % PALETTE.length], v: p.v }));
  }
  drawChart($("histChart"), days, lines, unit);
  $("histLegend").replaceChildren(...lines.map((l) => el("span", {}, el("i", { style: `background:${l.color}` }), l.name)));
  const cols = [{ label: "Jour" }, ...lines.map((l) => ({ label: l.name, num: true }))];
  const rows = days.map((d, i) => [new Date(d + "T12:00").toLocaleDateString("fr-FR", { weekday: "short", day: "2-digit", month: "2-digit" }), ...lines.map((l) => l.v[i])]).reverse();
  sortState.histTable = { col: null, dir: -1 };
  table("histTable", cols, rows);
  $("histTable").tHead.rows[0].cells[0].textContent = `Jour (${mLabel}${unit ? ", " + unit : ""})`;
}
function drawChart(box, days, lines, unit) {
  const NS = "http://www.w3.org/2000/svg";
  const W = 900, H = 280, L = 92, R = 16, T = 14, B = 34;
  const vals = lines.flatMap((l) => l.v.filter((v) => v != null));
  box.replaceChildren();
  if (!vals.length || !days.length) { box.append(el("p", { class: "muted" }, "Pas de relevé pour ces comptes sur la période.")); return; }
  let min = Math.min(0, ...vals), max = Math.max(...vals);
  if (max === min) max = min + 1;
  const step = niceStep((max - min) / 5);
  max = Math.ceil(max / step) * step; min = Math.floor(min / step) * step;
  const x = (i) => L + (days.length === 1 ? (W - L - R) / 2 : (i * (W - L - R)) / (days.length - 1));
  const y = (v) => T + (H - T - B) * (1 - (v - min) / (max - min));
  const mk = (tag, a, txt) => { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(a)) e.setAttribute(k, v); if (txt != null) e.textContent = txt; return e; };
  const svg = mk("svg", { viewBox: `0 0 ${W} ${H}`, width: "100%", role: "img", "aria-label": "Graphique d'évolution" });
  for (let v = min; v <= max + step / 2; v += step) {
    svg.append(mk("line", { x1: L, x2: W - R, y1: y(v), y2: y(v), stroke: v === 0 ? "#3a4a6e" : "#222d45" }));
    svg.append(mk("text", { x: L - 8, y: y(v) + 4, "text-anchor": "end", fill: "#95a1ba", "font-size": 12 }, `${fmt(v)}${unit ? " " + unit : ""}`));
  }
  const every = Math.max(1, Math.ceil(days.length / 10));
  days.forEach((d, i) => { if (i % every === 0 || i === days.length - 1) svg.append(mk("text", { x: x(i), y: H - 10, "text-anchor": "middle", fill: "#95a1ba", "font-size": 12 }, d.slice(8, 10) + "/" + d.slice(5, 7))); });
  for (const l of lines) {
    let seg = [];
    const flush = () => { if (seg.length > 1) svg.append(mk("polyline", { points: seg.join(" "), fill: "none", stroke: l.color, "stroke-width": 2.2, "stroke-linejoin": "round" })); seg = []; };
    l.v.forEach((v, i) => { if (v == null) flush(); else seg.push(`${x(i).toFixed(1)},${y(v).toFixed(1)}`); });
    flush();
    l.v.forEach((v, i) => {
      if (v == null) return;
      const c = mk("circle", { cx: x(i), cy: y(v), r: 3.2, fill: l.color });
      c.append(mk("title", {}, `${l.name} — ${days[i].slice(8, 10)}/${days[i].slice(5, 7)} : ${fmt(v)}${unit ? " " + unit : ""}`));
      svg.append(c);
    });
  }
  box.append(svg);
}
function niceStep(raw) {
  const p = Math.pow(10, Math.floor(Math.log10(Math.max(raw, 1e-9))));
  const f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
}

// ---------------------------------------------------------------- tirages
function renderPulls() {
  const S = sel();
  const tot = {};
  for (const r of RAR) tot[r] = sum(S, (s) => (s.pullsTotal || {})[r]);
  const all = sum(RAR, (r) => tot[r]) || 1;
  const max = Math.max(1, ...RAR.map((r) => tot[r]));
  $("pullsInfo").textContent = `${fmt(sum(RAR, (r) => tot[r]))} cartes tirées`;
  $("pullBars").replaceChildren(...RAR.map((r) => el("div", { class: "rbar" }, el("b", { class: `r-${r}` }, r),
    el("div", { class: "track" }, el("div", { class: "fill", style: `width:${(100 * tot[r]) / max}%;background:${RCOL[r]}` })),
    el("span", { class: "n" }, `${fmt(tot[r])} · ${(100 * tot[r] / all).toLocaleString("fr-FR", { maximumFractionDigits: 2 })} %`))));
  const cols = [{ label: "Compte", sort: (r) => sortKey(r[r.length - 1]) }, ...RAR.map((r) => ({ label: r, num: true })), { label: "Total", num: true }];
  const rows = S.map((s) => [s.label, ...RAR.map((r) => (s.pullsTotal || {})[r] || 0), sum(RAR, (r) => (s.pullsTotal || {})[r]), s]);
  table("pullsTable", cols, rows, S.length > 1 ? ["Total", ...RAR.map((r) => fmt(tot[r])), fmt(sum(RAR, (r) => tot[r]))] : null);
  const days = lastDays(14).reverse();
  const dcols = [{ label: "Jour" }, ...RAR.map((r) => ({ label: r, num: true })), { label: "Total", num: true }];
  const drows = days.map((d) => {
    const v = RAR.map((r) => sum(S, (s) => ((s.pullsByDay || {})[d] || {})[r]));
    return [new Date(d + "T12:00").toLocaleDateString("fr-FR", { weekday: "short", day: "2-digit", month: "2-digit" }), ...v, sum(v, (x) => x)];
  });
  sortState.pullsDayTable = { col: null, dir: -1 };
  table("pullsDayTable", dcols, drows);
  const ccols = [{ label: "Compte", sort: (r) => sortKey(r[r.length - 1]) }, ...RAR.map((r) => ({ label: r, num: true })), { label: "Brillantes", num: true }, { label: "Exemplaires", num: true }, { label: "Cartes différentes", num: true }];
  const crows = S.map((s) => [s.label, ...RAR.map((r) => s.collection.byRarity[r] || 0), s.collection.shiny, s.collection.copies, s.collection.distinct, s]);
  table("colTable", ccols, crows, S.length > 1 ? ["Total", ...RAR.map((r) => fmt(sum(S, (s) => s.collection.byRarity[r]))), fmt(sum(S, (s) => s.collection.shiny)), fmt(sum(S, (s) => s.collection.copies)), fmt(sum(S, (s) => s.collection.distinct))] : null);
}

// ---------------------------------------------------------------- ventes
// ----------------------------------------------------------------------------- ce qui se vend (1.39.0 bis)
let ANALYSIS = null;
async function loadAnalysis() {
  $("anInfo").textContent = "lecture…";
  try { ANALYSIS = await (await fetch(`/api/sales-analysis?days=${$("anDays").value}`, { cache: "no-store" })).json(); } catch (_e) { $("anInfo").textContent = "lecture impossible"; return; }
  drawAnalysis();
}
function drawAnalysis() {
  const A = ANALYSIS;
  if (!A || A.error) { $("anInfo").textContent = A ? A.error : ""; return; }
  $("anInfo").textContent = `${fmt(A.listings)} enchère(s) terminée(s), ${fmt(A.sold)} vendue(s) (${A.listings ? Math.round((100 * A.sold) / A.listings) : 0} %), ${fmtW(A.w)}`;
  const names = { rarity: "Rareté", ratio: "Mise / prix moyen", duration: "Durée", tour: "Tour", hour: "Heure de fin", account: "Compte" };
  const box = $("anTables");
  box.replaceChildren();
  for (const k of ["rarity", "ratio", "duration", "tour", "account", "hour"]) {
    const t = el("table", {}, el("thead", {}, el("tr", {}, ...[names[k], "Enchères", "Vendues", "W / enchère", k === "account" ? "W / heure" : ""].map((h, i) => el("th", { class: i ? "num" : "" }, h)))),
      el("tbody", {}, ...(A[k] || []).map((r) => el("tr", {}, td(k === "account" && r.key), num(fmt(r.n)),
        el("td", { class: "num" }, el("span", { class: `pill ${r.rate >= 30 ? "ok" : r.rate >= 15 ? "warn" : "bad"}` }, `${r.rate} %`)), num(fmtW(r.wPerListing)),
        num(k === "account" ? fmtW(r.wPerHour) : "")))));
    box.append(el("div", {}, el("h3", {}, names[k]), el("div", { class: "tablewrap" }, t)));
  }
  const facts = [];
  const tours = A.tour || [];
  if (tours.length > 1 && tours[0].rate > 0) facts.push(`1er tour : ${tours[0].rate} % vendues ; ${tours[tours.length - 1].key} tours : ${tours[tours.length - 1].rate} %. Une carte qui ne part pas aux premiers tours part rarement ensuite : envisager de l'étiqueter « Non vendu » plus tôt.`);
  const rar = [...(A.rarity || [])].sort((a, b) => b.wPerListing - a.wPerListing);
  if (rar.length) facts.push(`Meilleur rapport par enchère : ${rar[0].key} (${fmtW(rar[0].wPerListing)} / enchère, ${rar[0].rate} % vendues) ; le moins bon : ${rar[rar.length - 1].key} (${fmtW(rar[rar.length - 1].wPerListing)}).`);
  const dur = (A.duration || []).filter((d) => d.key !== "?" && d.n >= 50).sort((a, b) => b.wPerListing - a.wPerListing);
  if (dur.length > 1) facts.push(`Durée la plus rentable : ${dur[0].key} (${fmtW(dur[0].wPerListing)} / enchère) contre ${dur[dur.length - 1].key} (${fmtW(dur[dur.length - 1].wPerListing)}).`);
  const acc = [...(A.account || [])].sort((a, b) => b.wPerHour - a.wPerHour);
  if (acc.length) facts.push(`W gagnés par heure : de ${fmtW(acc[acc.length - 1].wPerHour)} (compte ${acc[acc.length - 1].key}) à ${fmtW(acc[0].wPerHour)} (compte ${acc[0].key}).`);
  $("anFacts").replaceChildren(...facts.map((f) => el("div", { class: "alert info" }, f)));
  const lst = (id, rows) => table(id, [{ label: "Carte", render: (r) => td(r.title), sort: (r) => r.title }, { label: "Rareté", render: (r) => el("td", { class: `r-${r.rarity}` }, r.rarity) },
    { label: "Enchères", num: true, render: (r) => num(fmt(r.n)), sort: (r) => r.n }, { label: "Vendues", num: true, render: (r) => num(fmt(r.sold)), sort: (r) => r.sold },
    { label: "W", num: true, render: (r) => num(fmtW(r.w)), sort: (r) => r.w }], rows);
  lst("anTop", A.top || []);
  lst("anNever", A.never || []);
}

function renderSales() {
  if (!ANALYSIS) loadAnalysis(); else drawAnalysis();
  const S = sel();
  const since = Date.now() - 864e5;
  const sold24 = S.flatMap((s) => (s.sold || []).filter((x) => Date.parse(x.at) >= since));
  $("salesKpis").replaceChildren(
    kpi("Ventes 24 h", fmtW(sum(sold24, (x) => x.price)), `${fmt(sold24.length)} carte(s) vendue(s)`),
    kpi("Mises en vente 24 h", fmt(sum(S, (s) => s.listings24h)), `${fmt(sum(S, (s) => s.listingErrors24h))} refus du site`),
    kpi("Ventes cumulées", fmtW(sum(S, (s) => s.now && s.now.sold)), `${fmt(sum(S, (s) => s.soldCount))} ventes`),
    kpi("Enchères en cours", fmt(sum(S, (s) => s.auctions && s.auctions.count)), `${fmt(sum(S, (s) => s.auctions && s.auctions.won))} gagnée(s) récemment (achats)`),
    kpi("Enchères auto actives", fmt(sum(S, (s) => s.snipesActive)), `${fmtW(sum(S, (s) => s.snipeSpent))} dépensés au total`),
  );
  const cols = [{ label: "Compte", sort: (r) => sortKey(r[8]) }, { label: "Vente auto", render: (r) => td(r[1] ? el("span", { class: "pill ok" }, "en boucle") : el("span", { class: "pill" }, "arrêtée")), sort: (r) => r[1] },
    { label: "Ventes 24 h", num: true, render: (r) => num(fmtW(r[2])) }, { label: "Nb 24 h", num: true }, { label: "Mises en vente 24 h", num: true },
    { label: "Refus 24 h", num: true }, { label: "Enchères", num: true, render: (r) => num(r[8].auctions ? `${fmt(r[6])} / ${fmt(r[8].auctions.max)}` : "—") },
    { label: "Cumul", num: true, render: (r) => num(fmtW(r[7])) }];
  const rows = S.map((s) => {
    const x = (s.sold || []).filter((v) => Date.parse(v.at) >= since);
    return [s.label, s.auto.sellLoop, sum(x, (v) => v.price), x.length, s.listings24h, s.listingErrors24h, s.auctions ? s.auctions.count : null, s.now.sold, s];
  });
  table("salesTable", cols, rows, S.length > 1 ? ["Total", "", fmtW(sum(rows, (r) => r[2])), fmt(sum(rows, (r) => r[3])), fmt(sum(rows, (r) => r[4])), fmt(sum(rows, (r) => r[5])), fmt(sum(rows, (r) => r[6])), fmtW(sum(rows, (r) => r[7]))] : null);
  const q = $("salesFilter").value.trim().toLowerCase();
  let list = S.flatMap((s) => (s.sold || []).map((x) => ({ ...x, who: s.label })));
  if (q) list = list.filter((x) => `${x.title} ${x.rarity} ${x.who}`.toLowerCase().includes(q));
  list.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  list = list.slice(0, 400);
  const lcols = [{ label: "Date", render: (r) => td(when(r[0]), "small"), sort: (r) => r[0] }, { label: "Compte" }, { label: "Carte" },
    { label: "Rareté", render: (r) => td(el("b", { class: `r-${r[3]}` }, r[3] || "")) }, { label: "Prix", num: true, render: (r) => num(fmtW(r[4])), sort: (r) => r[4] ?? -1 },
    { label: "Lien", render: (r) => linkCell(r[5]), sort: (r) => r[5] || "" }];
  table("soldTable", lcols, list.map((x) => [x.at, x.who, x.title, x.rarity, x.price, x.auctionId]));
  loadSalesStats().then(renderScoreStats).catch((e) => { $("scInfo").textContent = `Lecture impossible (${e.message})`; });
}

// Statistiques par tranche de 10 points de « Score vente » (demande du 18/12). Enchères terminées lues par le hub
// (salesHistory de chaque compte) ; score = celui noté à la mise en vente (0.37.0+), sinon saleScore(prix connu, mise).
let SALES = null, salesLoading = null;
async function loadSalesStats(force = false) {
  const key = selKey();
  if (!key) return;
  if (!force && SALES && SALES.key === key && Date.now() - SALES.at < 60000) return;
  if (salesLoading && salesLoading.key === key) return salesLoading.p;
  const p = (async () => {
    try {
      const txt = await fetchText(`/api/sales-stats?s=${encodeURIComponent(key)}`);
      if (SALES && SALES.key === key && SALES.txt === txt) { SALES.at = Date.now(); return; }   // 1.64.0 : inchangé → rien à recalculer
      const d = JSON.parse(txt);
      const prices = {};
      for (const [k, v] of Object.entries(d.prices || {})) { const o = {}; d.priceFields.forEach((f, i) => { o[f] = v[i]; }); prices[k] = o; }
      const rows = [];
      for (const [sid, list] of Object.entries(d.sessions || {})) {
        for (const v of list) { const o = { sid }; d.saleFields.forEach((f, i) => { o[f] = v[i]; }); rows.push(o); }
      }
      // Score de chaque enchère calculé une fois (pas à chaque changement de filtre).
      for (const o of rows) {
        if (o.score == null) { const sc = saleScore(prices[`${o.cardId}|${o.rarity}`], o.base); o.score = sc ? sc.score : null; o.recomputed = true; }
      }
      for (const o of rows) o.suspect = isSuspect(prices[`${o.cardId}|${o.rarity}`], o.rarity, d.suspect);
      SALES = { key, at: Date.now(), rows, txt };
    } finally { if (salesLoading && salesLoading.p === p) salesLoading = null; }
  })();
  salesLoading = { key, p };
  return p;
}
/** Tranches 0-9, 10-19 … 90-100 (+ « sans prix ») : nombre de mises en vente, ventes, % vendues, prix moyen, cumul. */
function scoreBuckets(rows) {
  const b = Array.from({ length: 10 }, (_, i) => ({ lo: i * 10, n: 0, sold: 0, priceSum: 0 }));
  const none = { lo: null, n: 0, sold: 0, priceSum: 0 };
  const sus = { lo: null, sus: true, n: 0, sold: 0, priceSum: 0 };
  for (const o of rows) {
    const x = o.suspect ? sus : o.score == null ? none : b[Math.min(9, Math.max(0, Math.floor(o.score / 10)))];
    x.n += 1;
    if (o.sold) { x.sold += 1; x.priceSum += Number(o.price) || 0; }
  }
  return [...b, sus, none].map((x) => ({ ...x, pct: x.n ? (100 * x.sold) / x.n : null, avgPrice: x.sold ? x.priceSum / x.sold : null }));
}
function renderScoreStats() {
  if (!SALES || tab !== "sales" || SALES.key !== selKey()) return;   // résultats d'une autre sélection : ignorés
  const days = Number($("scPeriod").value), rar = $("scRarity").value, dur = Number($("scDur").value) || 0;
  const since = days ? Date.now() - days * 864e5 : 0;
  const rows = SALES.rows.filter((o) => (!since || (o.end || 0) >= since) && (!rar || o.rarity === rar) && (!dur || Number(o.dur) === dur));
  const recorded = rows.filter((o) => !o.recomputed).length;
  $("scInfo").textContent = `${fmt(rows.length)} enchère(s) terminée(s)${rows.length ? ` · score noté à la mise en vente : ${fmt(recorded)}, recalculé : ${fmt(rows.length - recorded)}` : ""}`;
  const pct = (v) => (v == null ? "—" : `${v.toFixed(1).replace(".", ",")} %`);
  // Les 10 tranches sont toujours affichées (même vides) ; « sans prix connu » seulement s'il y en a.
  const B = scoreBuckets(rows).filter((x) => x.lo != null || x.n);
  const N = Math.min(50, Math.max(1, Math.round(Number($("scN").value) || 4)));
  const goal = Math.min(99, Math.max(1, Number($("scGoal").value) || 80)) / 100;
  const afterN = (p) => (p == null ? null : 100 * (1 - (1 - p / 100) ** N));
  const needed = (p) => (p == null ? null : p >= 100 ? 1 : p <= 0 ? Infinity : Math.ceil(Math.log(1 - goal) / Math.log(1 - p / 100)));
  const few = (n) => (n >= 30 ? null : el("span", { class: "small muted", title: n ? `Seulement ${n} enchère(s) : chiffres peu sûrs` : "Aucune enchère dans cette tranche pour ces filtres" }, n ? " · peu de données" : " · aucune"));
  const soldRows = rows.filter((o) => o.sold);
  const T = { n: rows.length, sold: soldRows.length, priceSum: sum(soldRows, (o) => o.price) };
  const share = (v, tot) => (tot ? (100 * v) / tot : null);
  const cols = [{ label: "Score vente", render: (r) => td(el("span", {}, r[0].sus ? el("span", { title: SUSPECT_TIP }, "⚠ prix suspect") : r[0].lo == null ? "sans prix connu" : `${r[0].lo}–${r[0].lo === 90 ? 100 : r[0].lo + 9}`, few(r[1]))), sort: (r) => r[0].lo ?? (r[0].sus ? -1 : -2) },
    { label: "Mises en vente", num: true }, { label: "Ventes", num: true },
    { label: "% vendues", num: true, render: (r) => num(pct(r[3])), sort: (r) => r[3] ?? -1 },
    { label: "% des ventes", num: true, render: (r) => num(pct(r[4])), sort: (r) => r[4] ?? -1 },
    { label: `Vendue après ${N} enchère${N > 1 ? "s" : ""}`, num: true, render: (r) => num(pct(r[5])), sort: (r) => r[5] ?? -1 },
    { label: `Enchères pour ${Math.round(goal * 100)} %`, num: true, render: (r) => num(r[6] == null ? "—" : r[6] === Infinity ? "jamais vendue" : fmt(r[6])), sort: (r) => r[6] ?? Infinity },
    { label: "Prix moyen de vente", num: true, render: (r) => num(fmtW(r[7])), sort: (r) => r[7] ?? -1 },
    { label: "Valeur cumulée", num: true, render: (r) => num(fmtW(r[8])), sort: (r) => r[8] },
    { label: "% des gains", num: true, render: (r) => num(pct(r[9])), sort: (r) => r[9] ?? -1 }];
  if (!sortState.scoreTable) sortState.scoreTable = { col: 0, dir: 1 };
  const tPct = T.n ? (100 * T.sold) / T.n : null, tNeed = needed(tPct);
  table("scoreTable", cols, B.map((x) => [x, x.n, x.sold, x.pct, share(x.sold, T.sold), afterN(x.pct), needed(x.pct), x.avgPrice, x.priceSum, share(x.priceSum, T.priceSum)]),
    B.length > 1 ? ["Total", fmt(T.n), fmt(T.sold), pct(tPct), pct(T.sold ? 100 : null), pct(afterN(tPct)), tNeed == null ? "—" : tNeed === Infinity ? "jamais vendue" : fmt(tNeed),
      fmtW(T.sold ? T.priceSum / T.sold : null), fmtW(T.priceSum), pct(T.priceSum ? 100 : null)] : null);
}

// ---------------------------------------------------------------- étiquettes
// Groupes de mots-clés (réglage du hub, data/hub-settings.json).
let KWG = [];
let KW_HIDDEN = new Set();   // "g:<groupe>" / "k:<mot-clé>" masqués de la liste déroulante
let KW_GROUP_OF = new Map();   // mot-clé → nom du groupe
async function loadHubSettings() {
  try { const r = await fetch("/api/hub-settings", { cache: "no-store" }); if (r.ok) { const j = await r.json(); setKwGroups(j.kwGroups || []); KW_HIDDEN = new Set(j.kwHidden || []); REMINDERS = j.reminders || []; renderReminders(); } } catch (_e) { /* plus tard */ }
}
function setKwGroups(g) { KWG = g; KW_GROUP_OF = new Map(KWG.flatMap((x) => x.keywords.map((k) => [k, x.name]))); }
/** ⚙ : éditer les groupes (brouillon local, « Enregistrer » envoie au hub). */
function openKwPanel() {
  const panel = $("kwPanel");
  if (!panel.hidden) { panel.hidden = true; return; }
  let draft = KWG.map((g) => ({ name: g.name, keywords: [...g.keywords] }));
  let hidden = new Set(KW_HIDDEN);
  const eye = (id) => el("button", { class: "ghost small-btn", title: hidden.has(id) ? "Masqué de la liste : cliquer pour l'afficher" : "Affiché dans la liste : cliquer pour le masquer",
    style: hidden.has(id) ? "opacity:.5" : "", onclick: () => { hidden.has(id) ? hidden.delete(id) : hidden.add(id); draw(); } }, hidden.has(id) ? "🚫" : "👁");
  // Tous les mots-clés connus (tous les comptes chargés), du plus fréquent au moins fréquent.
  const cnt = new Map();
  for (const l of Object.values(TAGS ? TAGS.sessions : {})) for (const e of l) if ((e.src === "rule" || e.src === "rarity") && e.keyword) cnt.set(e.keyword, (cnt.get(e.keyword) || 0) + 1);
  const all = [...cnt].sort((a, b) => b[1] - a[1] || COLL.compare(a[0], b[0])).map(([k]) => k);
  const msg = el("span", { class: "small muted" });
  const draw = () => {
    const used = new Set(draft.flatMap((g) => g.keywords));
    const free = all.filter((k) => !used.has(k));
    panel.replaceChildren(
      el("div", { class: "card-head" }, el("h2", {}, "⚙ Groupes de mots-clés"),
        el("p", { class: "hint" }, "Rassemblez des mots-clés qui ont le même sens (ex. *pirate*, *Corsaire*, *Flibustier* → « Pirates ») : ils forment une seule entrée dans la liste déroulante. Pour l'affichage du hub seulement : les règles de l'extension ne changent pas.")),
      ...draft.map((g, gi) => el("div", { class: "row", style: `align-items:center;margin:6px 0;flex-wrap:wrap;gap:6px${hidden.has(`g:${g.name}`) ? ";opacity:.55" : ""}` },
        eye(`g:${g.name}`),
        el("input", { value: g.name, placeholder: "nom du groupe", maxlength: "40", style: "width:12em", oninput: (e) => { const was = `g:${g.name}`; g.name = e.target.value; if (hidden.delete(was)) hidden.add(`g:${g.name}`); } }),
        ...g.keywords.map((k, ki) => el("span", { class: "tag" }, `${k} (${fmt(cnt.get(k) || 0)}) `,
          el("a", { href: "#", title: "Retirer du groupe", onclick: (e) => { e.preventDefault(); g.keywords.splice(ki, 1); draw(); } }, "×"))),
        el("select", { onchange: (e) => { if (e.target.value) { g.keywords.push(e.target.value); draw(); } } },
          el("option", { value: "" }, "+ ajouter un mot-clé…"), ...free.map((k) => el("option", { value: k }, `${k} (${fmt(cnt.get(k))})`))),
        el("button", { class: "ghost small-btn", title: "Supprimer ce groupe (les mots-clés redeviennent séparés)", onclick: () => { draft.splice(gi, 1); draw(); } }, "🗑"))),
      el("div", { style: "margin-top:12px" }, el("span", { class: "muted small" }, "Mots-clés seuls (👁 = affiché dans la liste, 🚫 = masqué) :"),
        el("div", { class: "row", style: "flex-wrap:wrap;gap:6px;margin-top:6px" },
          ...free.map((k) => el("span", { class: "tag", style: hidden.has(`k:${k}`) ? "opacity:.5;text-decoration:line-through" : "" }, eye(`k:${k}`), ` ${k} (${fmt(cnt.get(k))})`)))),
      el("div", { class: "row", style: "margin-top:10px;gap:8px" },
        el("button", { class: "ghost", onclick: () => { draft.push({ name: "", keywords: [] }); draw(); } }, "+ Nouveau groupe"),
        el("button", { onclick: async () => {
          const bad = draft.find((g) => g.keywords.length && !g.name.trim());
          if (bad) { msg.textContent = "Donnez un nom à chaque groupe."; return; }
          const names = new Set(draft.filter((g) => g.keywords.length).map((g) => `g:${g.name.trim()}`));
          const keepHidden = [...hidden].filter((h) => (h.startsWith("g:") ? names.has(h) : true));
          const r = await post("/api/hub-settings", { kwGroups: draft.filter((g) => g.keywords.length), kwHidden: keepHidden }).catch((e) => ({ error: e.message }));
          if (r.error) { msg.textContent = `Échec : ${r.error}`; return; }
          setKwGroups(r.kwGroups || []); KW_HIDDEN = new Set(r.kwHidden || []); hidden = new Set(KW_HIDDEN); draft = KWG.map((g) => ({ name: g.name, keywords: [...g.keywords] }));
          msg.textContent = "✓ Enregistré."; $("tagsKeyword").dataset.sig = ""; draw(); render();
        } }, "Enregistrer"),
        el("button", { class: "ghost", onclick: () => { panel.hidden = true; } }, "Fermer"), msg));
  };
  draw();
  panel.hidden = false;
}
const TAG_ROLE = { rule: "Règles d'étiquetage automatique", legend: "Légendaires", won: "Cartes gagnées aux enchères", unsold: "Invendus (vente en boucle)" };
const TAG_SRC = { rule: ["Règle", "ok"], rarity: ["Rareté", "ok"], unsold: ["Non vendu", "warn"], won: ["Enchère gagnée", ""], hub: ["HubMasters", ""], removed: ["Retirée", "bad"] };
let TAGS = null, tagsLoading = null, tagLogDrawn = null;
async function loadTags(force = false) {
  const key = selKey();
  if (!key) return;
  if (!force && TAGS && TAGS.key === key && Date.now() - TAGS.at < 60000) return;
  if (tagsLoading) return tagsLoading;
  // 1.64.0 (revue 23/12) : renvoie true seulement si le journal a changé (renderTags ne redessine que dans ce cas). Avant, une
  // réponse en erreur du hub relançait aussitôt renderTags → loadTags → … (relectures en boucle).
  tagsLoading = (async () => {
    try {
      const txt = await fetchText(`/api/tags?s=${encodeURIComponent(key)}`);
      if (TAGS && TAGS.key === key && TAGS.txt === txt) { TAGS.at = Date.now(); return false; }
      TAGS = { key, at: Date.now(), txt, ...JSON.parse(txt) };
      return true;
    } catch (_e) { return false; } finally { tagsLoading = null; }
  })();
  return tagsLoading;
}
// Règles d'étiquetage de tous les comptes, regroupées par contenu ; brouillons gardés entre deux rafraîchissements.
const ruleDrafts = new Map();   // clé du groupe → { keywords, where, enabled, extra: Set("compte|n°") }
let rulesSig = "";
const normKw = (k) => String(k || "").split(",").map((x) => x.trim()).filter(Boolean).join(",");
const WHERE_LABEL = { both: "titre + descriptions", title: "titre", desc: "descriptions" };
function renderRules(S, force = false) {
  const box = $("rulesBox");
  const all = S.flatMap((s) => ((s.tags && s.tags.ruleList) || []).map((r) => ({ ...r, sid: s.id, who: s.label })));
  const sig = JSON.stringify([all, [...ruleDrafts.keys()], JOBSV && JOBSV.jobs.filter((j) => j.kind === "rules").map((j) => j.status + j.id)]);
  if (!force && sig === rulesSig && box.childElementCount) return;   // rien de changé : on ne détruit pas une saisie en cours
  rulesSig = sig;
  if (!all.length) { box.replaceChildren(el("p", { class: "muted small" }, "Aucune règle (ou extension trop ancienne : 0.34.0 nécessaire pour les modifier).")); return; }
  const key = (r) => JSON.stringify([normKw(r.keywords), r.where || "both", r.rarity || null]);
  const groups = new Map();
  for (const r of all) { const k = key(r); if (!groups.has(k)) groups.set(k, { k, sample: r, members: [] }); groups.get(k).members.push(r); }
  const ordered = [...groups.values()].sort((a, b) => b.members.length - a.members.length);
  box.replaceChildren(...ordered.map((g, gi) => {
    const d = ruleDrafts.get(g.k) || { keywords: g.sample.keywords, where: g.sample.where || "both", enabled: g.sample.enabled, extra: new Set() };
    const save = () => ruleDrafts.set(g.k, d);
    const targets = () => [...g.members, ...all.filter((r) => d.extra.has(`${r.sid}|${r.i}`) && !g.members.includes(r))];
    const others = all.filter((r) => !g.members.includes(r) && !d.extra.has(`${r.sid}|${r.i}`));
    const msg = el("div", { class: "small" });
    const names = new Map();
    for (const r of targets()) names.set(r.tag, [...(names.get(r.tag) || []), r.who]);
    const lastJobs = (JOBSV ? JOBSV.jobs : []).filter((j) => j.kind === "rules" && targets().some((r) => r.sid === j.session));
    return el("div", { class: "card subtle", style: "margin:8px 0" },
      el("div", { class: "row", style: "gap:8px;align-items:center;flex-wrap:wrap" }, el("b", {}, `Règle ${gi + 1}`),
        el("span", { class: "muted small" }, `${targets().length} compte(s)${g.sample.rarity ? ` · rareté ${g.sample.rarity}` : ""}`),
        ...[...names].map(([nm, acc]) => el("span", { class: "tag", title: "nom de l'étiquette dans ce(s) compte(s) : inchangé" }, `${nm} (${acc.join(", ")})`))),
      el("label", { class: "field", style: "margin-top:6px" }, "Mots-clés (séparés par des virgules ; * = n'importe quelle suite de lettres)",
        el("textarea", { rows: "3", style: "width:100%", oninput: (e) => { d.keywords = e.target.value; save(); } }, d.keywords)),
      el("div", { class: "row", style: "gap:10px;align-items:center;flex-wrap:wrap;margin-top:6px" },
        el("label", { class: "field" }, "Chercher dans", el("select", { onchange: (e) => { d.where = e.target.value; save(); } },
          ...Object.entries(WHERE_LABEL).map(([v, t]) => el("option", { value: v, selected: d.where === v || null }, t)))),
        el("label", { class: "row small" }, el("input", { type: "checkbox", checked: d.enabled || null, onchange: (e) => { d.enabled = e.target.checked; save(); } }), " active"),
        others.length ? el("select", { title: "Ajouter à ce groupe la règle d'un autre compte (elle prendra ce contenu)", onchange: (e) => { if (e.target.value) { d.extra.add(e.target.value); save(); renderRules(sel(), true); } } },
          el("option", { value: "" }, "+ rattacher une règle…"), ...others.map((r) => el("option", { value: `${r.sid}|${r.i}` }, `${r.who} : « ${r.tag} » — ${normKw(r.keywords).slice(0, 50)}`))) : "",
        el("span", { class: "grow" }),
        el("button", { class: "ghost small-btn", title: "Collections : seulement les cartes qui portent l'étiquette de cette règle (tous les comptes de la règle)",
          onclick: () => { setOnlyTags([...names.keys()], `de la règle ${gi + 1} (« ${[...names.keys()].join(" », « ")} »)`); showTab("ranking"); } }, "👁 Voir ses cartes"),
        ruleDrafts.has(g.k) ? el("button", { class: "ghost small-btn", onclick: () => { ruleDrafts.delete(g.k); renderRules(sel(), true); } }, "Annuler les changements") : "",
        el("button", { onclick: async (ev) => {
          // 1.64.0 (revue 23/12) : bouton gardé avant l'attente (ev.currentTarget vaut null après un await : en cas d'échec,
          // la réactivation levait une erreur et le bouton restait désactivé).
          const btn = ev.currentTarget;
          const kw = normKw(d.keywords);
          if (!kw) { msg.textContent = "Au moins un mot-clé."; return; }
          const T = targets();
          if (!btn.dataset.armed) { btn.dataset.armed = "1"; btn.textContent = `Confirmer pour ${T.length} compte(s)`; return; }
          btn.disabled = true;
          const items = {};
          for (const r of T) (items[r.sid] = items[r.sid] || []).push({ i: r.i, expectTag: r.tag, expectKeywords: r.keywords, keywords: kw, where: d.where, enabled: !!d.enabled });
          const res = await post("/api/jobs", { kind: "rules", items }).catch((e) => ({ error: e.message }));
          if (res.error) { msg.textContent = `Échec : ${res.error}`; btn.disabled = false; return; }
          const ko = res.results.filter((x) => !x.ok);
          ruleDrafts.delete(g.k);
          msg.textContent = `${res.results.length - ko.length} compte(s) : demande envoyée, appliquée dans la minute.${ko.length ? ` Refusé : ${ko.map((x) => `${x.session} (${x.reason})`).join(", ")}` : ""}`;
          await loadJobs();
        } }, `Appliquer à ${targets().length} compte(s)…`)),
      msg,
      lastJobs.length ? el("div", { class: "small muted", style: "margin-top:4px" }, "Dernières modifications : " + lastJobs.slice(0, 13).map((j) => `${j.label} ${(JOB_STATUS[j.status] || [j.status])[0]}${j.message ? ` (${j.message})` : ""}`).join(" · ")) : "");
  }));
}
function renderTags() {
  const S = sel();
  if (!JOBSV) loadJobs().then(() => { if (tab === "tags") renderRules(sel(), true); });
  renderRules(S);
  const T = (s) => s.tags || { last24h: {}, byTag: {}, excluded: [] };
  const added24 = (s) => ["rule", "rarity", "unsold", "won", "hub"].reduce((n, k) => n + (T(s).last24h[k] || 0), 0);
  const allTags = new Set(S.flatMap((s) => Object.keys(T(s).byTag)));
  const excl = new Set(S.flatMap((s) => T(s).excluded.map((x) => x.toLowerCase())));
  const protectedCards = sum(S, (s) => Object.entries(T(s).byTag).filter(([t]) => T(s).excluded.some((x) => x.toLowerCase() === t.toLowerCase())).reduce((n, [, v]) => n + v, 0));
  $("tagsKpis").replaceChildren(
    kpi("Posées 24 h", fmt(sum(S, added24)), `${fmt(sum(S, (s) => (T(s).last24h.rule || 0) + (T(s).last24h.rarity || 0)))} par règle · ${fmt(sum(S, (s) => T(s).last24h.unsold))} « Non vendu »`),
    kpi("Retirées 24 h", fmt(sum(S, (s) => T(s).last24h.removed)), "depuis HubMasters"),
    kpi("Cartes étiquetées", fmt(sum(S, (s) => T(s).tagged)), `${fmt(allTags.size)} étiquette(s) différente(s)`),
    kpi("Cartes protégées", fmt(protectedCards), excl.size ? `étiquettes exclues : ${[...excl].join(", ")}` : "aucune étiquette exclue"),
    kpi("Mots-clés partagés", TAGS ? fmt(TAGS.sharedKeywords) : "…", "suivent les cartes échangées entre comptes"),
  );
  // 1.51.0 (demande du 21/12) : « Par compte » repliable (replié : le total seul) ; colonnes « Règles actives » et « HubMasters » retirées.
  const pill = (on) => el("span", { class: `pill ${on ? "ok" : ""}` }, on ? "oui" : "non");
  const cols = [{ label: "Compte", sort: (r) => sortKey(r[9]) },
    { label: "Légendaire auto", render: (r) => td(pill(r[1])), sort: (r) => r[1] }, { label: "Achetée auto", render: (r) => td(pill(r[2])), sort: (r) => r[2] },
    { label: "Posées 24 h", num: true }, { label: "dont règles", num: true }, { label: "Non vendu", num: true }, { label: "Enchères", num: true },
    { label: "Retirées", num: true }, { label: "Cartes étiquetées", num: true, render: (r) => num(fmt(r[8])) },
    { label: "Dernière", render: (r) => td(r[9].tags && r[9].tags.lastAt ? ago(r[9].tags.lastAt) : "—", "small muted"), sort: (r) => (r[9].tags && r[9].tags.lastAt) || "" }];
  const rows = S.map((s) => { const d = T(s).last24h; return [s.label, T(s).autoTagL, T(s).autoTagWon, added24(s), (d.rule || 0) + (d.rarity || 0), d.unsold || 0, d.won || 0, d.removed || 0, T(s).tagged || 0, s]; });
  // 1.60.2 (demande du 22/12) : replié = noms des colonnes + ligne Total (le détail par compte s'affiche au dépliage)
  const open = store.get("wmr.tagsPerOpen", false);
  $("tagsPerHint").hidden = !open;
  $("tagsPerToggle").textContent = open ? "Masquer le détail par compte ▴" : "Voir le détail par compte ▾";
  const tot = (i) => fmt(sum(rows, (r) => r[i]));
  table("tagsTable", cols, open ? rows : [], [`Total (${S.length} compte${S.length > 1 ? "s" : ""})`, "", "", ...[3, 4, 5, 6, 7, 8].map((i) => tot(i)), ""]);
  // Étiquettes les plus portées : regroupées par FONCTION (même utilité, nom propre à chaque compte), sinon par nom.
  const by = new Map();
  for (const s of S) for (const [t, n] of Object.entries(T(s).byTag)) {
    const role = (T(s).roles || {})[t.toLowerCase()];
    const k = role ? `@${role}` : t.toLowerCase();
    const v = by.get(k) || { tag: role ? TAG_ROLE[role] : t, role, n: 0, acc: [], names: new Map() };
    v.n += n; v.acc.push(s.label);
    v.names.set(t, [...(v.names.get(t) || []), s.label]);
    by.set(k, v);
  }
  table("tagsByName", [{ label: "Étiquette", render: (r) => td(r.role
      ? [el("b", {}, r.tag), r.names.size > 1 || [...r.names.keys()][0] !== r.tag ? el("div", { class: "tags", style: "margin-top:3px" }, [...r.names].map(([nm, acc]) => el("span", { class: "tag", title: `compte(s) ${acc.join(", ")}` }, `${nm} (${acc.join(", ")})`))) : ""]
      : [el("span", { class: "tag" }, r.tag), excl.has(r.tag.toLowerCase()) ? " 🛡" : ""]), sort: (r) => r.tag.toLowerCase() },
    { label: "Type", render: (r) => td(r.role ? el("span", { class: "pill ok" }, "automatique") : el("span", { class: "pill" }, "manuelle"), "small"), sort: (r) => (r.role ? 0 : 1) },
    { label: "Cartes", num: true, render: (r) => num(fmt(r.n)), sort: (r) => r.n }, { label: "Comptes", render: (r) => td(r.acc.join(", "), "small muted"), sort: (r) => r.acc.length }],
    [...by.values()].sort((a, b) => (a.role ? 0 : 1) - (b.role ? 0 : 1) || b.n - a.n).slice(0, 60));
  // Dernières étiquettes (détail chargé à part, seulement sur cet onglet).
  if (!TAGS || TAGS.key !== selKey() || Date.now() - TAGS.at > 60000) { loadTags().then((changed) => { if (changed && tab === "tags") renderTags(); }); if (!TAGS) { $("tagLogInfo").textContent = "Lecture des journaux…"; return; } }
  const src = $("tagsSource").value, q = $("tagsFilter").value.trim().toLowerCase();
  // 1.64.0 (revue 23/12) : journal, comptes, filtres et groupes de mots-clés inchangés → « Dernières étiquettes » n'est pas
  // recalculé (des dizaines de milliers de lignes triées) ni redessiné (400 lignes) au rafraîchissement de la minute.
  const logSig = [TAGS, selKey(), src, q, $("tagsKeyword").value, JSON.stringify(KWG), [...KW_HIDDEN].join("\u0001"), JSON.stringify(S.map((s) => T(s).roles || {}))];
  if (tagLogDrawn && logSig.every((v, i) => v === tagLogDrawn[i])) return;
  tagLogDrawn = logSig;
  let list = S.flatMap((s) => (TAGS.sessions[s.id] || []).map((e) => ({ ...e, who: s.label })));
  // Liste déroulante des mots-clés (règles et raretés), du plus fréquent au moins fréquent, sur les comptes choisis.
  // Groupes de mots-clés choisis dans ⚙ (ex. « Pirates » = *pirate*, *Corsaire*, *Flibustier*) : une seule entrée.
  const kwCount = new Map();
  for (const e of list) if ((e.src === "rule" || e.src === "rarity") && e.keyword) kwCount.set(e.keyword, (kwCount.get(e.keyword) || 0) + 1);
  const grpCount = KWG.map((g) => [g.name, sum(g.keywords, (k) => kwCount.get(k) || 0)]).filter(([g, n]) => n > 0 && !KW_HIDDEN.has(`g:${g}`));
  const kwOpts = [...kwCount].filter(([k]) => !KW_GROUP_OF.has(k) && !KW_HIDDEN.has(`k:${k}`)).sort((a, b) => b[1] - a[1] || COLL.compare(a[0], b[0]));
  const kwSel = $("tagsKeyword"), kwCur = kwSel.value;
  const nHidden = [...KW_HIDDEN].filter((h) => (h.startsWith("g:") ? KWG.some((g) => `g:${g.name}` === h) : kwCount.has(h.slice(2)) && !KW_GROUP_OF.has(h.slice(2)))).length;
  const sig = JSON.stringify([grpCount, kwOpts, nHidden]);
  if (kwSel.dataset.sig !== sig) {
    kwSel.replaceChildren(el("option", { value: "" }, `Tous les mots-clés (${fmt(grpCount.length + kwOpts.length)}${nHidden ? `, ${fmt(nHidden)} masqué(s)` : ""})`),
      ...(grpCount.length ? [el("optgroup", { label: "Groupes" }, ...grpCount.sort((a, b) => b[1] - a[1]).map(([g, n]) => el("option", { value: `g:${g}` }, `${g} (${fmt(n)})`)))] : []),
      el("optgroup", { label: "Mots-clés" }, ...kwOpts.map(([k, n]) => el("option", { value: `k:${k}` }, `${k} (${fmt(n)})`))));
    kwSel.value = [...kwSel.options].some((o) => o.value === kwCur) ? kwCur : "";
    kwSel.dataset.sig = sig;
  }
  const kwF = kwSel.value;
  if (kwF) {
    const want = kwF.startsWith("g:") ? new Set((KWG.find((g) => g.name === kwF.slice(2)) || { keywords: [] }).keywords) : new Set([kwF.slice(2)]);
    list = list.filter((e) => want.has(e.keyword) && (e.src === "rule" || e.src === "rarity"));
  }
  if (src) list = list.filter((e) => e.src === src || (src === "hub" && e.src === "hub"));
  if (q) list = list.filter((e) => `${e.title} ${e.tag} ${e.keyword} ${e.who}`.toLowerCase().includes(q));
  list.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const total = list.length;
  list = list.slice(0, 400);
  table("tagLogTable", [{ label: "Date", render: (r) => td(when(r.at), "small"), sort: (r) => r.at }, { label: "Compte", render: (r) => td(el("b", {}, r.who)), sort: (r) => r.who },
    { label: "Carte", render: (r) => td(el("a", { href: wikiUrl(r.title), target: "_blank", rel: "noopener noreferrer" }, r.title || "")), sort: (r) => r.title || "" },
    { label: "Étiquette", render: (r) => { const nm = String(r.tag || "").replace(/^− /, ""); const acc = S.find((s) => s.label === r.who); const role = acc && ((T(acc).roles || {})[nm.toLowerCase()]);
      return td([el("span", { class: "tag" }, nm), role ? el("div", { class: "small muted" }, TAG_ROLE[role]) : ""]); }, sort: (r) => r.tag || "" },
    { label: "Origine", render: (r) => { const [l, c] = TAG_SRC[r.src] || [r.src, ""]; return td(el("span", { class: `pill ${c}` }, l)); }, sort: (r) => r.src },
    { label: "Mot-clé / raison", render: (r) => td(r.src === "hub" || r.src === "removed" || r.src === "won" ? "—"
      : [r.keyword || "—", KW_GROUP_OF.has(r.keyword) && (r.src === "rule" || r.src === "rarity") ? el("span", { class: "muted" }, ` → ${KW_GROUP_OF.get(r.keyword)}`) : ""], "small"), sort: (r) => r.keyword || "" }], list);
  $("tagLogInfo").textContent = `${fmt(total)} ligne(s)${total > 400 ? " — 400 plus récentes affichées" : ""}. Journal de chaque extension : 1 000 dernières lignes par compte (l'extension en garde 3 000).`;
}

// ---------------------------------------------------------------- défausses
function renderDiscard() {
  const S = sel();
  const cols = [{ label: "Compte", sort: (r) => sortKey(r[r.length - 1]) }, { label: "24 h", num: true }, ...RAR.map((r) => ({ label: r, num: true })), { label: "Total", num: true }];
  const rows = S.map((s) => [s.label, s.discard.last24h, ...RAR.map((r) => s.discard.byRarity[r] || 0), s.discard.total, s]);
  table("discTable", cols, rows, S.length > 1 ? ["Total", fmt(sum(S, (s) => s.discard.last24h)), ...RAR.map((r) => fmt(sum(S, (s) => s.discard.byRarity[r]))), fmt(sum(S, (s) => s.discard.total))] : null);
}

// ---------------------------------------------------------------- journal
function renderJournal() {
  const lvl = $("logLevel").value, q = $("logFilter").value.trim().toLowerCase();
  let list = sel().flatMap((s) => (s.log || []).map((e) => ({ ...e, who: s.label })));
  if (lvl === "warn") list = list.filter((e) => e.level === "warn" || e.level === "error");
  if (lvl === "error") list = list.filter((e) => e.level === "error");
  if (q) list = list.filter((e) => `${e.message} ${e.who}`.toLowerCase().includes(q));
  list.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  list = list.slice(0, 1000);
  const cols = [{ label: "Date", render: (r) => td(when(r[0]), "small"), sort: (r) => r[0] }, { label: "Compte" },
    { label: "Niveau", render: (r) => td(el("span", { class: `pill ${r[2] === "error" ? "bad" : r[2] === "warn" ? "warn" : ""}` }, r[2] === "error" ? "erreur" : r[2] === "warn" ? "avert." : "info")) },
    { label: "Message", render: (r) => td(r[3], "msg") }];
  table("logTable", cols, list.map((e) => [e.at, e.who, e.level, explainHttp(e.message)]));   // codes d'erreur expliqués (1.21.0)
}

// ---------------------------------------------------------------- plus chères
let CARDS = null;          // { key, at, sessions: { sid: { items, prices, settings, auctions, … } } }
let cardsLoading = null;
let JOBSV = null;
let RANK_ALL = [];                 // toutes les lignes du filtre (pas seulement les 300 affichées)
const picked = new Map();          // "compte|identifiant d'exemplaire" → compte : lignes cochées
const pickKey = (r) => `${r.sid}|${r.id}`;
const MAX_ROWS = 300;
const RANK_DEFAULT = ["L", "UR", "SR", "R", "PC", "C"];
const KIND_LABEL = { collection: "collection", prices: "prix", discard: "défausse", tags: "étiquettes", rules: "règles", help: "aide au pool", fixedSale: "prix fixe L+",
  tradeSend: "échange (envoi)", tradeAccept: "échange (acceptation)", tradeReceive: "échange (cartes reçues)", snipe: "enchère auto", contacts: "contacts" };
const JOB_STATUS = { queued: ["en attente", "warn"], sent: ["envoyée", "warn"], started: ["en cours", "ok"], done: ["terminée", "ok"], busy: ["refusée (occupée)", "bad"],
  error: ["échec", "bad"], expired: ["expirée", "bad"], cancelled: ["annulée", ""] };
const wikiUrl = (t) => `https://fr.wikipedia.org/wiki/${encodeURIComponent(String(t || "").replace(/ /g, "_"))}`;

function selKey() { return sel().map((s) => s.id).join(","); }
// 1.64.0 (revue 23/12) : exemplaire par identifiant, index construit une fois par collection chargée (avant : un find() sur
// toute la collection — des dizaines de milliers de cartes pour un gros compte — pour chaque carte cochée). Premier exemplaire gardé, comme find().
function itemById(acc, id) {
  if (!acc) return null;
  if (!acc.byId) { acc.byId = new Map(); for (const x of acc.items) if (!acc.byId.has(x.id)) acc.byId.set(x.id, x); }
  return acc.byId.get(id) || null;
}
async function loadCards(force = false) {
  const key = selKey();
  if (!key) return;
  // Pas de relecture périodique des ~10 Mo : seulement au changement de comptes, sur « Actualiser », ou quand une
  // demande d'un compte choisi vient de se terminer (revue de charge du 16/12).
  if (!force && CARDS && CARDS.key === key) return;
  if (cardsLoading && cardsLoading.key === key) return cardsLoading.p;
  $("cardsInfo").textContent = "Lecture des collections et des prix…";
  const p = (async () => {
    const r = await fetch(`/api/cards?s=${encodeURIComponent(key)}`, { cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const d = await r.json();
    const cf = d.cardFields, pf = d.priceFields;
    const sessions = {};
    for (const [sid, x] of Object.entries(d.sessions)) {
      const prices = {};
      const items = x.items.map((row) => {
        const c = {};
        cf.forEach((f, i) => { c[f] = row[i]; });
        c.tags = c.tags || []; c.count = c.count || 1; c.url = wikiUrl(c.title);
        const pr = row[cf.length];
        if (pr) { const o = {}; pf.forEach((f, i) => { o[f] = pr[i]; }); prices[`${c.cardId}|${c.rarity}`] = o; }
        return c;
      });
      sessions[sid] = { ...x, items, prices };
    }
    // 1.64.0 (revue 23/12) : « unsellable » / « unsellableTours » gardés (ils étaient perdus ici : le badge « ⚠ invendue ×N »
    // et le filtre « suspectes » de Collections, 1.47.0, ne s'affichaient jamais).
    CARDS = { key, at: Date.now(), sessions, suspect: d.suspect || null, unsellable: d.unsellable || {}, unsellableTours: d.unsellableTours || null };
    rankDirty = true;
  })();
  cardsLoading = { key, p };
  try { await p; } catch (e) { $("cardsInfo").textContent = `Lecture impossible (${e.message})`; } finally { cardsLoading = null; }
}
let doneSeen = null;   // demandes terminées déjà vues (pour relire les collections une seule fois après)
// 1.64.0 (revue 23/12) : seules les fins qui changent ce que la page montre (collections, prix, étiquettes, règles, prix fixe,
// cartes reçues par échange) relisent le disque et les ~14 Mo de /api/cards ; plus pour chaque envoi d'échange automatique.
const RELOAD_KINDS = new Set(["collection", "prices", "discard", "tags", "rules", "fixedSale", "tradeAccept", "tradeReceive"]);
async function loadJobs() {
  try {
    const r = await fetch("/api/jobs", { cache: "no-store" });
    if (!r.ok) return;
    JOBSV = await r.json();
    const done = new Set(JOBSV.jobs.filter((j) => j.status === "done" && selected.has(j.session) && RELOAD_KINDS.has(j.kind)).map((j) => j.id));
    if (doneSeen && [...done].some((id) => !doneSeen.has(id))) { CARDS = null; load(true); }   // nouvelle fin : disque relu, collections et prix aussi
    doneSeen = done;
  } catch (_e) { /* réessai au prochain rafraîchissement */ }
}
// 1.40.0 : « voir seulement les cartes d'une étiquette ou d'une règle » (null = toutes). Les noms d'étiquettes
// diffèrent d'un compte à l'autre : une règle partagée en donne plusieurs.
let ONLY_TAGS = null, ONLY_LABEL = "";
function setOnlyTags(names, labelTxt) {
  ONLY_TAGS = names && names.length ? new Set(names.map((x) => String(x).toLowerCase())) : null;
  ONLY_LABEL = ONLY_TAGS ? labelTxt || [...ONLY_TAGS].join(", ") : "";
  const sel = $("onlyTag");
  if (sel) sel.value = ONLY_TAGS && ONLY_TAGS.size === 1 ? [...ONLY_TAGS][0] : "";
}
function rankFilters(acc) {
  const fav = $("favFilter").value;
  return {
    excludedTags: ONLY_TAGS ? [] : [...excludedTags()], rarities: checked("rank-r"), favoritesOnly: fav === "only", excludeFavorites: fav === "exclude",
    duplicatesOnly: $("dupOnly").checked, keep: Number($("keep").value) || 0, query: $("query").value, pricedOnly: $("pricedOnly").checked,
    sort: $("sortBy").value, untaggedOnly: $("untaggedOnly").checked, sellSettings: { ...acc.settings },
    // Filtre par valeur (comme la défausse de l'extension) : les cartes sans vente doivent pouvoir passer si demandées.
    ...(maxValueOn() && $("noSaleToo").checked ? { pricedOnly: false } : {}),
    // Cartes d'une étiquette ou d'une règle : TOUTES ses cartes (raretés, prix, « sans étiquette » ignorés ; la recherche
    // reste). En DERNIER : ces valeurs remplacent celles des cases ci-dessus.
    ...(ONLY_TAGS ? { rarities: [], pricedOnly: false, untaggedOnly: false } : {}),
  };
}
const checked = (name) => [...document.querySelectorAll(`input[name="${name}"]:checked`)].map((x) => x.value);
let tagChoice = null;   // étiquettes exclues choisies ici (null = celles des extensions)
function excludedTags() {
  if (tagChoice) return tagChoice;
  return new Set(Object.values(CARDS ? CARDS.sessions : {}).flatMap((x) => x.excludedTags || []));
}
function renderTagFilter() {
  const all = [...new Set(Object.values(CARDS.sessions).flatMap((x) => [...(x.tagOptions || []), ...(x.excludedTags || [])]))].sort((a, b) => a.localeCompare(b, "fr"));
  const ex = excludedTags();
  $("tagList").replaceChildren(...all.map((t) => el("option", { value: t })));
  const box = $("tagFilter");
  const only = $("onlyTag");
  if (only) {
    const cur = ONLY_TAGS && ONLY_TAGS.size === 1 ? [...ONLY_TAGS][0] : "";
    only.replaceChildren(el("option", { value: "" }, "(toutes les cartes)"), ...all.map((t) => el("option", { value: String(t).toLowerCase() }, t)));
    only.value = cur;
  }
  if (!all.length) { box.replaceChildren(el("span", { class: "muted" }, "Aucune étiquette dans les collections chargées.")); return; }
  box.replaceChildren(...all.map((t) => el("label", {}, el("input", { type: "checkbox", checked: ex.has(t) || null, onchange: (e) => {
    const set = new Set(excludedTags()); e.target.checked ? set.add(t) : set.delete(t); tagChoice = set; renderRankTable();
  } }), el("span", { class: "tag" }, t))));
}
const COLL = new Intl.Collator("fr");
const maxValueOn = () => Math.max(0, Number($("maxValue").value) || 0);
let rankDirty = true;
function renderRankTable() {
  if (!CARDS) return;
  rankDirty = false;
  const sortKey2 = { sales: (r) => r.sales, salesTotal: (r) => r.salesTotal, score: (r) => r.score }[$("sortBy").value] || ((r) => r.avg);
  let rows = [];
  for (const s of sel()) {
    const acc = CARDS.sessions[s.id];
    if (!acc) continue;
    const maxV = maxValueOn(), noSale = $("noSaleToo").checked;
    const susF = $("suspectFilter").value;
    for (const r of rankCards(acc.items, acc.prices, rankFilters(acc))) {
      if (maxV && !ONLY_TAGS) {   // même règle que planDiscard : nc écartée ; « - » seulement si demandé ; sinon prix moyen < valeur
        const p = acc.prices[`${r.cardId}|${r.rarity}`];
        if (!p || (p.avg == null ? !noSale : !(p.avg < maxV))) continue;
      }
      const unsold = ((CARDS.unsellable || {})[s.id] || {})[`${r.cardId}|${r.rarity}`] || 0;   // 1.47.0 : invendue N fois
      const sus = isSuspect(r.price, r.rarity, CARDS.suspect) || unsold > 0;
      if ((susF === "hide" && sus) || (susF === "only" && !sus)) continue;
      if (ONLY_TAGS && !(r.tags || []).some((x) => ONLY_TAGS.has(String(x).toLowerCase()))) continue;
      rows.push({ ...r, who: s.label, sid: s.id, acc, suspect: sus, unsold });   // copie : ajouter 6 champs sur place coûtait +22 Mo de tas (34 000 lignes, mesuré)
    }
  }
  rows.sort((a, b) => (sortKey2(b) ?? -1) - (sortKey2(a) ?? -1) || (b.avg ?? -1) - (a.avg ?? -1) || COLL.compare(a.title, b.title));
  const total = rows.length;
  RANK_ALL = rows;
  rows = rows.slice(0, MAX_ROWS);
  const t = $("rankTable");
  // 1.64.0 (revue 23/12) : la case d'en-tête coche les lignes affichées sans recalculer tout le classement (rankCards sur
  // toutes les collections à chaque clic).
  const allBox = el("input", { type: "checkbox", title: "Cocher / décocher les lignes affichées", checked: rows.length && rows.every((r) => picked.has(pickKey(r))) || null,
    onchange: (e) => {
      const on = e.target.checked;
      for (const r of rows) on ? picked.set(pickKey(r), r.sid) : picked.delete(pickKey(r));
      for (const c of t.tBodies[0].querySelectorAll("tr > td:first-child > input[type=checkbox]")) c.checked = on;
      updatePickInfo();
    } });
  t.tHead.replaceChildren(el("tr", {}, el("th", {}, allBox), ...["Compte", "#", "Carte", "Rareté", "Prix moyen", "Bas / haut", "Ventes réc. / tot.", "Score vente", "Prix du", "Étiquettes"]
    .map((h, i) => el("th", { class: i === 1 || (i >= 4 && i <= 7) ? "num" : "" }, h))));   // 1.37.0 : ventes fusionnées, « Mise conseillée » retirée
  updatePickInfo();
  t.tBodies[0].replaceChildren(...rows.map((r, i) => {
    const on = auctionForRow(r, r.acc.auctions);
    // 1.54.0 (demande du 22/12) : « En vente » = lien vers l'annonce sur le site (nouvel onglet)
    const badge = on ? (on.auction.auctionId
      ? el("a", { class: `pill ${on.exact ? "warn" : ""}`, style: "margin-left:6px;text-decoration:none", href: auctionUrl(on.auction), target: "_blank", rel: "noopener noreferrer",
          title: `Ouvrir l'annonce sur le site — mise ${fmtW(on.auction.base)}${on.auction.currentBid && on.auction.currentBid !== on.auction.base ? `, enchère actuelle ${fmtW(on.auction.currentBid)}` : ""}${on.auction.endAt ? `, fin ${when(on.auction.endAt)}` : ""}` },
          `${on.exact ? "En vente" : "1 ex. en vente"} ↗`)
      : el("span", { class: `pill ${on.exact ? "warn" : ""}`, style: "margin-left:6px", title: `mise ${fmtW(on.auction.base)}` }, on.exact ? "En vente" : "1 ex. en vente")) : null;
    return el("tr", { class: on && on.exact ? "muted" : "" },
      el("td", {}, el("input", { type: "checkbox", checked: picked.has(pickKey(r)) || null, onchange: (e) => { e.target.checked ? picked.set(pickKey(r), r.sid) : picked.delete(pickKey(r)); updatePickInfo(); } })),
      td(el("b", {}, r.who)), el("td", { class: "num muted" }, i + 1),
      el("td", {}, el("a", { href: r.url, target: "_blank", rel: "noopener noreferrer" }, r.title), r.starred ? " ★" : "", r.count > 1 ? el("span", { class: "muted small" }, ` ×${r.count}`) : "", badge,
        r.unsold ? el("span", { class: "pill bad", style: "margin-left:6px", title: `Non vendue ${r.unsold} fois depuis sa dernière vente (seuil : ${CARDS.unsellableTours || 5}) : suspecte, plus remise en vente par la vente en boucle` }, `⚠ invendue ×${r.unsold}`)
          : r.suspect ? el("span", { class: "pill bad", style: "margin-left:6px", title: SUSPECT_TIP }, "⚠ prix suspect") : null,
        fixedCell(r, !!(on && on.exact))),   // 1.62.0 : L+ → vente à prix fixe
      el("td", { class: `r-${r.rarity}` }, el("b", {}, isLPlus(r) ? "L+" : r.rarity)),
      el("td", { class: "num" }, el("b", {}, fmtW(r.avg))),
      el("td", { class: "num small muted" }, r.min != null || r.max != null ? `${fmtW(r.min)} / ${fmtW(r.max)}` : "—"),
      el("td", { class: "num", title: `${r.sales || 0} vente(s) sur la ${r.period || "période"} / ${r.salesTotal ?? "?"} au total` },
        r.sales || r.salesTotal != null ? [el("b", {}, String(r.sales || 0)), el("span", { class: "muted" }, ` / ${r.salesTotal ?? "—"}`)] : "—"),
      el("td", { class: "num", title: r.scoreInfo ? `≈ ${r.scoreInfo.buyers} acheteur(s)/semaine à la mise de ce compte (${fmtW(startingBid(r.avg, r.acc.settings, r.price))}) ; ${r.scoreInfo.accept} % des acheteurs l'acceptent` : "Pas assez de données de ventes" },
        r.score == null ? "—" : el("span", { class: `pill ${r.score >= 60 ? "ok" : r.score >= 30 ? "warn" : "bad"}` }, r.score)),
      el("td", { class: "muted small" }, r.priceAt ? ago(new Date(r.priceAt).toISOString()) : "—"),
      el("td", {}, el("div", { class: "tags" }, (r.tags || []).map((x) => el("span", { class: "tag" }, x)))));
  }));
  $("rankInfo").textContent = `${fmt(total)} carte(s) correspondent${total > MAX_ROWS ? ` — ${MAX_ROWS} premières affichées` : ""}. Prix : le plus récent connu, tous comptes confondus (le prix du marché est le même pour tous).`;
  let ban = $("onlyTagBanner");
  if (!ban) { ban = el("div", { id: "onlyTagBanner" }); t.closest(".card").before(ban); }
  ban.replaceChildren(...(ONLY_TAGS ? [el("div", { class: "alert info row" }, el("span", { class: "grow" }, `Seulement les cartes ${ONLY_LABEL} (${fmt(total)}).`),
    el("button", { class: "ghost small-btn", onclick: () => { setOnlyTags(null); renderRankTable(); } }, "Tout afficher"))] : []));
}
// ---------------------------------------------------------------- alertes légendaires (18/12, refaites en 1.16.0)
// Enregistrement immédiat de chaque changement ; son et bandeau quand une carte suivie est mise en vente (réglables ici,
// gardés dans ce navigateur) ; le signal marche depuis n'importe quel onglet du hub tant que la page est ouverte.
let ALERTS = null, alRules = null, alExcl = null, alSaveTmr = null;
const AL_COL = { plus: "L+ (brillante)", leg: "L (non brillante)", both: "L et L+" };
let alMode = store.get("wmr.alMode", "plus");
const normText = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
async function loadAlerts(full = false) {
  // Relecture légère : seulement les ventes nouvelles ou mises à jour depuis la dernière (horloge du hub).
  try {
    const since = !full && ALERTS && ALERTS.now ? ALERTS.now - 20000 : null;
    const r = await fetch(`/api/alerts${since ? `?since=${since}` : ""}`, { cache: "no-store" });
    if (r.ok) {
      const j = await r.json();
      if (j.partial && ALERTS) {
        const by = new Map(ALERTS.hits.map((h) => [h.auctionId, h]));
        for (const h of j.hits) by.set(h.auctionId, h);
        ALERTS = { ...j, hits: [...by.values()].sort((a, b) => b.foundAt - a.foundAt) };
        if (ALERTS.hits.length !== j.total) return loadAlerts(true);   // liste vidée ou réduite ailleurs : relue en entier
      } else ALERTS = j;
      alNowAt = performance.now();
    }
  } catch (_e) { /* plus tard */ }
  if (ALERTS && !alRules) alRules = ALERTS.config.rules.map((r) => ({ ...r }));
  if (ALERTS && !alExcl) alExcl = [...(ALERTS.config.excludes || [])];
  alertBadge(); alertSignal();
}
const hubNow = () => (ALERTS && ALERTS.now ? ALERTS.now + (performance.now() - alNowAt) : Date.now());
let alNowAt = performance.now();
const alLive = (h) => Date.parse(h.endAt || 0) > hubNow();
/** Carte exclue des alertes (1.17.0) : masquée de la liste, du compteur et du signal (l'extension ne la signale plus). */
// 1.64.0 (revue 23/12) : titres exclus normalisés une fois par liste (avant : chaque titre exclu renormalisé pour chaque vente,
// à chaque dessin — 2 000 ventes gardées). alExcl est toujours remplacé (jamais modifié sur place).
let alExclFor = null, alExclSet = new Set();
const alExcluded = (h) => {
  if (alExclFor !== alExcl) { alExclFor = alExcl; alExclSet = new Set((alExcl || []).map(normText)); }
  return alExclSet.size > 0 && alExclSet.has(normText(h.title));
};
/** Ventes encore en cours trouvées depuis la dernière visite de l'onglet : compteur du menu et du titre de la page. */
function alertBadge() {
  if (!ALERTS) return;
  const since = store.get("wmr.alSeenMax", 0);   // horloge du hub (foundAt), pas celle de ce PC
  const n = ALERTS.hits.filter((h) => h.foundAt > since && alLive(h) && !alExcluded(h)).length;
  $("navAlerts").textContent = n ? `🔔 Alertes (${n})` : "🔔 Alertes";
  if (!titleFlash) document.title = `${n ? `(${n}) ` : ""}HubMasters`;
}
// ---- signal sonore et visuel
let audioCtx = null, titleFlash = null;
const soundOn = () => store.get("wmr.alSound", true), visualOn = () => store.get("wmr.alVisual", true);
function unlockAudio() {   // le navigateur n'autorise le son qu'après un geste de l'utilisateur
  try { if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)(); if (audioCtx.state === "suspended") audioCtx.resume(); } catch (_e) { /* pas de son */ }
  if ($("alSoundHint")) $("alSoundHint").hidden = !!(audioCtx && audioCtx.state === "running") || !soundOn();
}
// 1.26.0 (demande du 19/12) : chaque alarme sonne pendant 1 minute. Toute la minute est programmée d'un coup dans
// l'horloge audio (un onglet en arrière-plan n'est réveillé par le navigateur qu'environ 1 fois par minute) ; arrêt par
// « OK » du bandeau, ou un clic n'importe où dans la page.
const ALARM_SEC = 60;
let alarmNow = null;   // { master, at }
function stopAlarm() {
  if (!alarmNow) return;
  try { alarmNow.master.gain.cancelScheduledValues(0); alarmNow.master.disconnect(); } catch (_e) { /* déjà arrêtée */ }
  alarmNow = null;
}
function playAlarm(notes, type, peak, len, period) {
  if (!audioCtx || audioCtx.state !== "running") return false;
  stopAlarm();
  const master = audioCtx.createGain();
  master.connect(audioCtx.destination);
  const t0 = audioCtx.currentTime + 0.05;
  for (let r = 0; r * period < ALARM_SEC; r++) {
    for (const [f, d] of notes) {
      const t = t0 + r * period + d;
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.type = type; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(peak, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + len);
      o.connect(g).connect(master); o.start(t); o.stop(t + len + 0.05);
    }
  }
  alarmNow = { master, at: Date.now() };
  setTimeout(() => { if (alarmNow && alarmNow.master === master) alarmNow = null; }, ALARM_SEC * 1000 + 1000);
  return true;
}
/** Signal « carte suivie en vente » : 3 notes aiguës, toutes les 2 s pendant 1 min. */
function chime() { return playAlarm([[880, 0], [1175, 0.18], [1568, 0.36]], "sine", 0.25, 0.5, 2); }
/** Rappel de fin (1.22.0) : deux notes graves répétées, toutes les 2,5 s pendant 1 min (bien distinct du signal « en vente »). */
function chimeEnd() { return playAlarm([[523, 0], [392, 0.22], [523, 0.6], [392, 0.82]], "triangle", 0.3, 0.35, 2.5); }
// Rappel 1 min avant la fin : activable en haut de l'onglet, coupé vente par vente (🔕 sur sa ligne) ; une seule fois par vente.
const endOn = () => store.get("wmr.alEndOn", true);
const endMuted = () => new Set(store.get("wmr.alEndMuted", []));
function toggleEndMute(h) {
  const m = endMuted(); m.has(h.auctionId) ? m.delete(h.auctionId) : m.add(h.auctionId);
  store.set("wmr.alEndMuted", [...m].slice(-500)); drawAlertHits();
}
function alEndTick() {
  if (!ALERTS || !endOn()) return;
  const now = hubNow(), muted = endMuted(), rung = new Set(store.get("wmr.alEndRung", []));
  // Fenêtre de 70 s : un onglet en arrière-plan n'est réveillé qu'environ une fois par minute par le navigateur.
  const due = ALERTS.hits.filter((h) => { const left = Date.parse(h.endAt || 0) - now; return left > 0 && left <= 70000 && !rung.has(h.auctionId) && !muted.has(h.auctionId) && !alExcluded(h); });
  if (!due.length) return;
  for (const h of due) rung.add(h.auctionId);
  store.set("wmr.alEndRung", [...rung].slice(-500));
  if (soundOn()) chimeEnd();
  if (visualOn()) showEndBanner(due);
}
function showEndBanner(list) {
  const h = list[0];
  const left = Math.max(0, Math.round((Date.parse(h.endAt) - hubNow()) / 1000));
  $("alertBanner").replaceChildren(el("div", { class: "alert bad" }, el("b", {}, "⏰ Fin dans ~1 min : "),
    el("a", { href: auctionUrl(h), target: "_blank", rel: "noopener noreferrer" }, `${h.title} (${h.shiny ? "L+" : "L"})`),
    el("span", { class: "small" }, ` · ${h.currentBid ? fmtW(h.currentBid) : `départ ${fmtW(h.base)}`} · ${left} s`),
    list.length > 1 ? el("span", { class: "small muted" }, ` · et ${list.length - 1} autre(s)`) : "", el("span", { class: "grow" }),
    el("button", { class: "ghost small-btn", title: "Copier le lien de l'offre", onclick: (e) => copyText(auctionUrl(h), e.currentTarget) }, "📋 Copier le lien"),
    el("button", { class: "ghost small-btn", onclick: () => { $("alertBanner").replaceChildren(); stopAlarm(); } }, "OK")));
}
function stopFlash() { if (titleFlash) { clearInterval(titleFlash); titleFlash = null; } alertBadge(); }
function showBanner(list) {
  const h = list[0], more = list.length - 1;
  stopFlash();
  let on = false;
  titleFlash = setInterval(() => { on = !on; document.title = on ? `🔔 ${h.shiny ? "L+" : "L"} : ${h.title}` : "HubMasters"; }, 1000);
  $("alertBanner").replaceChildren(el("div", { class: "alert warn" }, el("b", {}, "🔔 En vente : "),
    el("a", { href: auctionUrl(h), target: "_blank", rel: "noopener noreferrer" }, `${h.title} (${h.shiny ? "L+" : "L"})`),
    el("span", { class: "small" }, ` · ${h.currentBid ? fmtW(h.currentBid) : `départ ${fmtW(h.base)}`} · fin ${new Date(h.endAt).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}`),
    more > 0 ? el("span", { class: "small muted" }, ` · et ${more} autre(s)`) : "", el("span", { class: "grow" }),
    el("button", { class: "ghost small-btn", title: "Copier le lien de l'offre", onclick: (e) => copyText(auctionUrl(h), e.currentTarget) }, "📋 Copier le lien"),
    el("button", { class: "ghost small-btn", onclick: () => showTab("alerts") }, "Voir"),
    el("button", { class: "ghost small-btn", onclick: () => { $("alertBanner").replaceChildren(); stopFlash(); stopAlarm(); } }, "OK")));
}
/** Nouvelles ventes depuis le dernier signal : son + bandeau (selon les réglages). La 1re lecture ne sonne pas. */
function alertSignal(force = false) {
  if (!ALERTS) return;
  // Dernière vente déjà signalée, en horloge du hub (relecture du 19/12 : un PC en avance de 15 s ne sonnait plus).
  const last = store.get("wmr.alSignalMax", null);
  const fresh = ALERTS.hits.filter((h) => alLive(h) && !alExcluded(h) && (force || (last != null && h.foundAt > last)));
  if (last == null || fresh.length) store.set("wmr.alSignalMax", Math.max(last || 0, ALERTS.now || 0, ...ALERTS.hits.map((h) => h.foundAt)));
  if (!fresh.length) return;
  if (soundOn()) chime();
  if (visualOn()) showBanner(fresh);
}
// ---- réglages et liste
async function alSave(patch = {}) {
  $("alSaved").textContent = "enregistrement…";
  const c = ALERTS.config;
  // 1.41.0 : l'enregistrement automatique garde l'achat auto ENREGISTRÉ (le changer passe par « Enregistrer » et le mot de
  // passe) ; les changements d'achat auto pas encore enregistrés sont remis ensuite.
  const sameRule = (a, b) => a.q === b.q && a.mode === b.mode && !!a.exact === !!b.exact;
  const savedBuy = (r) => (c.rules || []).find((x) => sameRule(x, r) && x.buy);
  const pending = alRules.filter((r) => { const s = savedBuy(r); return !!r.buy !== !!s || (r.buy && s && r.max !== s.max); }).map((r) => ({ ...r }));
  const r = await post("/api/alerts", { account: c.account, enabled: c.enabled, ...patch, rules: alRules.map((x) => { const sb = savedBuy(x);
    return { q: x.q, mode: x.mode, exact: !!x.exact, ...(sb ? { buy: true, max: sb.max } : {}) }; }), excludes: alExcl });
  if (r.error) { $("alSaved").textContent = `⚠ ${r.error}`; return; }
  ALERTS = r; alNowAt = performance.now(); alRules = r.config.rules.map((x) => ({ ...x })); alExcl = [...(r.config.excludes || [])];
  for (const p of pending) { const x = alRules.find((y) => sameRule(y, p)); if (x) { if (p.buy) { x.buy = true; x.max = p.max; } else { delete x.buy; delete x.max; } } }
  $("alSaved").textContent = "✓ enregistré";
  drawAlertRules(); alertLive();
}
const alSaveSoon = () => { clearTimeout(alSaveTmr); $("alSaved").textContent = "…"; alSaveTmr = setTimeout(() => alSave(), 500); };
async function renderAlertsTab() {
  if (!ALERTS) await loadAlerts();
  if (!ALERTS || tab !== "alerts") return;
  const c = ALERTS.config;
  $("alAccount").replaceChildren(...(DATA ? DATA.sessions : []).map((x) => el("option", { value: x.id, selected: x.id === c.account || null }, x.label)));
  $("alEnabled").checked = c.enabled;
  $("alSound").checked = soundOn(); $("alVisual").checked = visualOn(); $("alEndOn").checked = endOn();
  for (const b of $("alMode").children) b.classList.toggle("on", b.dataset.mode === alMode);
  $("alExact").checked = store.get("wmr.alExact", true);
  unlockAudio();
  drawAlertRules();
  drawAutoBuy();
  alertLive();
}
// ---- achat automatique des L / L+ (1.41.0)
const AB_STATUS = { programmed: ["programmée", "warn"], won: ["gagnée", "ok"], lost: ["perdue", "bad"], skipped: ["ignorée", ""], error: ["erreur", "bad"], uncertain: ["à vérifier", "bad"] };
// 1.51.0 (demande du 21/12 : « plus simple ; je ne peux passer que 3 cartes en achat auto ») : seules les cartes suivies en
// TITRE EXACT étaient proposées (3 sur 36). Ajout direct : titre + version + maximum → règle exacte (créée si besoin, la règle
// « contient » éventuelle reste une simple alerte) ; chaque changement est enregistré aussitôt.
const AB_MODE = { plus: "L+", leg: "L", both: "L et L+" };
function drawAutoBuy() {
  if (!alRules) return;
  pwFill($("abPin"));
  $("abTitles").replaceChildren(...[...new Set([...alRules.map((r) => r.q), ...((ALERTS && ALERTS.hits) || []).map((h) => h.title)].filter((q) => q && q !== "*"))]
    .sort((a, b) => a.localeCompare(b, "fr")).map((q) => el("option", { value: q })));
  const last = (r) => ((ALERTS && ALERTS.autobuy) || []).find((x) => normText(x.title) === normText(r.q) && (r.mode === "both" || (r.mode === "plus") === !!x.shiny));
  table("abRules", [{ label: "Carte", render: (r) => td(el("b", {}, r.q)), sort: (r) => r.q },
    { label: "Version", render: (r) => td(AB_MODE[r.mode] || r.mode), sort: (r) => r.mode },
    { label: "Maximum (W)", num: true, render: (r) => el("td", { class: "num" }, el("input", { type: "number", min: "1", step: "1", value: r.max || "", style: "width:8em",
      onchange: (e) => { const v = Math.floor(Number(e.target.value) || 0); if (v > 0) { r.max = v; abSave(`maximum de « ${r.q} » : ${fmtW(v)}`); } } })), sort: (r) => r.max || 0 },
    { label: "Dernier achat", render: (r) => { const x = last(r); if (!x) return td("aucune vente vue", "small muted"); const [t, c] = AB_STATUS[x.status] || [x.status, ""];
      return td([el("span", { class: `pill ${c}` }, t), el("span", { class: "small muted" }, ` ${when(new Date(x.at).toISOString())}`)]); } },
    { label: "", render: (r) => td(el("button", { class: "ghost small-btn", title: "Arrêter l'achat auto (la carte reste suivie en alerte)", onclick: () => { delete r.buy; delete r.max; abSave(`achat auto arrêté pour « ${r.q} »`); } }, "Arrêter")) }],
    alRules.filter((r) => r.buy));
  const items = (ALERTS && ALERTS.autobuy) || [];
  table("abItems", [{ label: "Quand", render: (x) => td(when(new Date(x.at).toISOString()), "small"), sort: (x) => x.at },
    { label: "Carte", render: (x) => td(`${x.title} (${x.shiny ? "L+" : "L"})`) },
    { label: "Acheteur", render: (x) => td(x.buyer ? (x.buyer) : "—") },
    { label: "Max", num: true, render: (x) => num(fmtW(x.max)) },
    { label: "État", render: (x) => { const [t, c] = AB_STATUS[x.status] || [x.status, ""]; return td([el("span", { class: `pill ${c}` }, t), el("span", { class: "small muted" }, ` ${x.message || ""}`)]); } },
    { label: "Prix", num: true, render: (x) => num(x.price != null ? fmtW(x.price) : "—") },
    { label: "Lien", render: (x) => linkCell(x.auctionId) }], items);
}
function abAdd() {
  const q = $("abTitle").value.trim().replace(/\s+/g, " "), mode = $("abMode").value, max = Math.floor(Number($("abMax").value) || 0);
  if (!q || q === "*") { $("abSaved").textContent = "⚠ titre exact de la carte manquant"; $("abTitle").focus(); return; }
  if (!(max > 0)) { $("abSaved").textContent = "⚠ maximum en W manquant"; $("abMax").focus(); return; }
  let r = alRules.find((x) => x.exact && x.mode === mode && normText(x.q) === normText(q));
  if (!r) { r = { q, mode, exact: true }; alRules.push(r); }
  r.buy = true; r.max = max;
  abSave(`achat auto activé : « ${r.q} » (${AB_MODE[mode]}) jusqu'à ${fmtW(max)}`, () => { $("abTitle").value = ""; $("abMax").value = ""; });
}
async function abSave(what = "", onOk = null) {
  for (const r of alRules) if (r.buy && !(r.max > 0)) { $("abSaved").textContent = `⚠ maximum manquant pour « ${r.q} »`; return; }
  const pin = $("abPin");
  if (!pwOf(pin)) { $("abSaved").textContent = "⚠ mot de passe du hub demandé"; pin.focus(); return; }
  $("abSaved").textContent = "enregistrement…";
  const c = ALERTS.config;
  const r = await post("/api/alerts", { account: c.account, enabled: c.enabled, password: pwOf(pin),
    rules: alRules.map(({ q, mode, exact, buy, max }) => ({ q, mode, exact: !!exact, ...(buy ? { buy: true, max } : {}) })), excludes: alExcl });
  if (r.error) { $("abSaved").textContent = `⚠ ${r.error} (rien n'a changé)`; ALERTS && (alRules = ALERTS.config.rules.map((x) => ({ ...x }))); drawAutoBuy(); if (r.password) { pin.value = ""; pin.focus(); } return; }
  ALERTS = r; alRules = r.config.rules.map((x) => ({ ...x })); alExcl = [...(r.config.excludes || [])];
  $("abSaved").textContent = `✓ ${what || "enregistré"}`;
  if (onOk) onOk();
  drawAlertRules(); drawAutoBuy();
}
function alHitCount(r) {
  const label = alertRuleLabel(r);   // même libellé que l'extension (« = » si titre exact)
  return ALERTS.hits.filter((h) => h.rule === label).length;
}
function drawAlertRules() {
  if (!alRules) return;
  const q = normText($("alFilter").value || "");
  $("alCount").textContent = `(${alRules.length})`;
  $("alRules").replaceChildren(...Object.entries(AL_COL).map(([mode, lab]) => {
    const list = alRules.map((r, i) => ({ r, i })).filter(({ r }) => r.mode === mode && (!q || normText(r.q).includes(q)))
      .sort((a, b) => a.r.q.localeCompare(b.r.q, "fr"));
    return el("div", {}, el("h3", {}, `${lab} · ${alRules.filter((r) => r.mode === mode).length}`),
      list.length ? list.map(({ r, i }) => {
        const n = alHitCount(r);
        return el("span", { class: "rchip" },
          el("span", { class: "m", title: r.exact ? "Titre exact (cliquer : « contient »)" : "Contient ce texte (cliquer : titre exact)", onclick: () => { r.exact = !r.exact; drawAlertRules(); alSaveSoon(); } }, r.q ? (r.exact ? "=" : "≈") : "★"),
          r.q || "toutes", n ? el("span", { class: "n", title: `${n} vente(s) trouvée(s)` }, n) : "",
          el("button", { class: "x", title: "Retirer", onclick: () => { alRules.splice(i, 1); drawAlertRules(); alSaveSoon(); } }, "✕"));
      }) : el("span", { class: "small muted" }, "—"));
  }), el("div", {}, el("h3", {}, `🚫 Exclues · ${alExcl.length}`),
    alExcl.length ? [...alExcl].sort((a, b) => a.localeCompare(b, "fr")).filter((t) => !q || normText(t).includes(q)).map((t) => el("span", { class: "rchip", title: "Jamais signalée, même si une règle la vise" }, t,
      el("button", { class: "x", title: "Ne plus exclure", onclick: () => { alExcl = alExcl.filter((x) => x !== t); drawAlertRules(); alSaveSoon(); } }, "✕")))
      : el("span", { class: "small muted" }, "Aucune — bouton 🚫 d'une vente trouvée, ou champ ci-dessous."),
    el("div", { class: "row", style: "margin-top:6px" }, el("input", { id: "alExclNew", placeholder: "Titre exact à exclure", style: "flex:1;min-width:10em",
      onkeydown: (e) => { if (e.key === "Enter") { e.preventDefault(); alExclude(e.target.value); } } }),
      el("button", { class: "ghost small-btn", onclick: () => alExclude($("alExclNew").value) }, "Exclure"))));
}
function alExclude(title) {
  const t = String(title || "").trim().replace(/\s+/g, " ").slice(0, 200);
  if (!t || alExcl.some((x) => normText(x) === normText(t))) return;
  alExcl = [...alExcl, t]; drawAlertRules(); drawAlertHits(); alertBadge(); alSave();
}
function alAdd() {
  const parts = $("alNew").value.split(/[\n;]+/).map((x) => x.trim().replace(/\s+/g, " ")).filter(Boolean);
  if (!parts.length) { $("alNew").focus(); return; }
  const exact = $("alExact").checked;
  let added = 0;
  for (const p of parts) {
    const qv = p === "*" ? "" : p.slice(0, 100);
    if (alRules.some((r) => normText(r.q) === normText(qv) && r.mode === alMode && !!r.exact === (exact && !!qv))) continue;
    alRules.push({ q: qv, mode: alMode, exact: exact && !!qv }); added++;
  }
  $("alNew").value = "";
  $("alSaved").textContent = added ? "" : "déjà suivie(s)";
  if (added) { drawAlertRules(); alSave(); }
}
/** Partie mise à jour à chaque relecture (état de la lecture, ventes) : la saisie en cours n'est pas touchée. */
function alertLive() {
  if (!ALERTS || tab !== "alerts" || document.hidden) return;   // 1.64.0 : page cachée : rien à dessiner (redessiné au retour)
  const c = ALERTS.config, st = ALERTS.status || {};
  const lab = (DATA && (DATA.sessions.find((x) => x.id === c.account) || {}).label) || c.account;
  const ok = c.enabled && st.lastCheck && st.sid === c.account && hubNow() - st.lastCheck < 3 * 60000;
  $("alStatus").replaceChildren(!c.enabled ? el("span", { class: "pill" }, "arrêtée")
    : ok ? el("span", { class: `pill ${st.error ? "warn" : "ok"}` }, `● compte ${lab} : lu ${ago(new Date(st.lastCheck + Date.now() - hubNow()).toISOString())}${st.error ? ` — ${st.error}` : ""}`)
    : el("span", { class: "pill warn" }, st.lastCheck && st.sid === c.account ? `compte ${lab} : pas de lecture depuis ${ago(new Date(st.lastCheck + Date.now() - hubNow()).toISOString())} (Chrome ${lab} fermé ?)` : `compte ${lab} : en attente de la 1re lecture (≤ 1 min)`));
  drawAlertHits();
  store.set("wmr.alSeenMax", Math.max(store.get("wmr.alSeenMax", 0), ...ALERTS.hits.map((h) => h.foundAt))); alertBadge();
}
/** Copie du lien de l'offre : presse-papiers du navigateur, ou repli (page en http sur le réseau local). */
async function copyText(txt, btn) {
  let ok = false;
  try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(txt); ok = true; } } catch (_e) { /* repli */ }
  if (!ok) {
    const ta = el("textarea", { style: "position:fixed;left:-9999px;top:0" }); ta.value = txt; document.body.append(ta); ta.select();
    try { ok = document.execCommand("copy"); } catch (_e) { ok = false; }
    ta.remove();
  }
  if (btn && ok) { const t = btn.textContent; btn.textContent = "✓ copié"; setTimeout(() => { btn.textContent = t; }, 1500); }
  else if (btn) {   // copie refusée par le navigateur : lien affiché sélectionné, prêt pour Ctrl+C
    const inp = el("input", { readonly: "readonly", value: txt, style: "width:16em", title: "Ctrl+C pour copier", onblur: () => inp.replaceWith(btn) });
    btn.replaceWith(inp); inp.focus(); inp.select();
  }
}
const auctionUrl = (h) => `https://www.wiki-masters.com/marketplace/${h.auctionId}`;
// Cellule « Lien » : copier / ouvrir l'offre (Alertes 1.26.2, Ventes 1.26.3).
function linkCell(auctionId) {
  if (!auctionId) return td("—", "muted");
  const url = auctionUrl({ auctionId });
  return el("td", {}, el("button", { class: "ghost small-btn", title: "Copier le lien de l'offre", onclick: (e) => copyText(url, e.currentTarget) }, "📋 Copier"), " ",
    el("a", { class: "ghost small-btn", href: url, target: "_blank", rel: "noopener noreferrer", title: "Ouvrir l'offre sur le site (nouvel onglet)" }, "↗ Ouvrir"));
}
function drawAlertHits() {
  const now = hubNow(), per = $("alPeriod").value;
  const muted = endMuted();   // 1.64.0 (revue 23/12) : lu une fois par dessin (avant : 3 lectures du stockage par ligne)
  // Historique (demande du 18/12) : en cours, ou trouvées dans les dernières 24 h / 3 j / 7 j, ou tout.
  const since = { "24h": 864e5, "3j": 3 * 864e5, "7j": 7 * 864e5 }[per];
  const inPer = ALERTS.hits.filter((h) => (per === "live" ? alLive(h) : !since || h.foundAt >= now - since));
  const list = inPer.filter((h) => !alExcluded(h)), hidden = inPer.length - list.length;
  const act = per === "live";
  const left = (iso) => { const ms = Date.parse(iso || 0) - now; if (!(ms > 0)) return "terminée"; const m = Math.round(ms / 60000); return m < 60 ? `dans ${m} min` : `dans ${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}`; };
  if (!sortState.alHits) sortState.alHits = { col: 0, dir: -1 };
  table("alHits", [
    { label: "Trouvée", render: (h) => td(when(new Date(h.foundAt).toISOString()), "small"), sort: (h) => h.foundAt },
    { label: "Carte", render: (h) => td(el("a", { href: auctionUrl(h), target: "_blank", rel: "noopener noreferrer" }, h.title)), sort: (h) => h.title },
    { label: "Lien", render: (h) => linkCell(h.auctionId), sort: (h) => h.auctionId },
    { label: "Version", render: (h) => el("td", { class: "r-L" }, el("b", {}, h.shiny ? "L+" : "L")), sort: (h) => (h.shiny ? 1 : 0) },
    { label: "Mise", num: true, render: (h) => num(h.currentBid ? fmtW(h.currentBid) : el("span", { class: "muted" }, `départ ${fmtW(h.base)}`)), sort: (h) => h.currentBid || h.base || 0 },
    { label: "Fin", render: (h) => td(left(h.endAt), "small"), sort: (h) => h.endAt },
    { label: "Vendeur", render: (h) => td(h.seller || "—", "small muted"), sort: (h) => h.seller },
    { label: "Suivie par", render: (h) => td(h.rule, "small"), sort: (h) => h.rule },
    { label: "Enchère auto", render: (h) => td(alSnipeCell(h)), sort: (h) => (alSnipesOf(h).length ? 1 : 0) },
    { label: "⏰", render: (h) => td(alLive(h) ? el("button", { class: "ghost small-btn", title: muted.has(h.auctionId) ? "Rappel 1 min avant la fin coupé pour cette vente (cliquer : le remettre)" : "Rappel 1 min avant la fin actif (cliquer : le couper pour cette vente)",
      onclick: () => toggleEndMute(h) }, muted.has(h.auctionId) ? "🔕" : "🔔") : ""), sort: (h) => (muted.has(h.auctionId) ? 0 : 1) },
    { label: "", render: (h) => td(el("button", { class: "ghost small-btn", title: `Exclure « ${h.title} » des alertes`, onclick: () => alExclude(h.title) }, "🚫 Exclure")) }], list);
  $("alHitsInfo").textContent = `${fmt(list.length)} vente(s)${act ? " en cours" : ""}${hidden ? ` · ${fmt(hidden)} de cartes exclues masquée(s)` : ""} · ${fmt(ALERTS.hits.length)} gardée(s) (2 000 au plus)`;
}
// ---- enchère auto sur une vente trouvée (1.19.0) : l'extension du compte choisi mise 11 s avant la fin, au plus le max.
const SN_STATE = { queued: ["en attente", "warn"], sent: ["envoyée", "warn"], done: ["programmée", "ok"], error: ["refusée", "bad"] };
const alSnipesOf = (h) => ((ALERTS && ALERTS.snipes) || []).filter((x) => x.auctionId === h.auctionId);
function alSnipeCell(h) {
  const sn = alSnipesOf(h);
  return [...sn.map((x) => { const [lab, cls] = SN_STATE[x.status] || [x.status, ""]; const who = (DATA && (DATA.sessions.find((s) => s.id === x.sid) || {}).label) || x.sid;
      return el("div", { class: "small" }, el("span", { class: `pill ${cls}`, title: x.message || "" }, `${who} · max ${fmtW(x.max)} · ${lab}`)); }),
    alLive(h) ? el("button", { class: "ghost small-btn", onclick: () => alSnipeForm(h) }, "🎯 Enchère auto") : ""];
}
function alSnipeForm(h) {
  const box = $("alSnipeBox"); box.hidden = false; box.className = "alert info";
  // Comptes avec leur solde de W (1.20.0) : relu par l'extension au plus toutes les 10 min, sinon dernier relevé du jour.
  const bal = (s) => { const b = ALERTS.balances && ALERTS.balances[s.id]; return b ? { w: b.w, at: b.at } : s.now && s.now.balance != null ? { w: s.now.balance, at: Date.parse(s.nowAt) || null } : null; };
  const accs = (DATA ? DATA.sessions : []).filter((s) => !s.error).map((s) => ({ s, b: bal(s) })).sort((a, b) => (b.b ? b.b.w : -1) - (a.b ? a.b.w : -1));
  const acc = { value: store.get("wmr.alSnipeAcc", accs[0] ? accs[0].s.id : ""), label: "" };
  const grid = el("div", { class: "chips", style: "margin-top:4px" });
  const drawAccs = () => {
    const m = Math.floor(Number(max.value)) || 0;
    grid.replaceChildren(...accs.map(({ s, b }) => {
      const low = b && m && b.w < m;
      const c = el("span", { class: `chip${acc.value === s.id ? " on" : ""}`, role: "radio", tabindex: "0", "aria-checked": String(acc.value === s.id),
        title: b ? `Solde ${fmtW(b.w)}${b.at ? `, relu ${ago(new Date(b.at).toISOString())}` : ""}${low ? " : inférieur au prix maximum" : ""}` : "Solde inconnu",
        style: low ? "opacity:.6;border-color:#f87171" : "" },
        el("b", {}, s.label), el("span", { class: low ? "" : "muted" , style: low ? "color:#f87171" : "" }, b ? fmtW(b.w) : "?"),
        b && b.at ? el("span", { class: "small muted" }, ago(new Date(b.at).toISOString())) : "");
      const pick = () => { acc.value = s.id; acc.label = s.label; drawAccs(); };
      c.addEventListener("click", pick); c.addEventListener("keydown", (e) => { if (e.key === " " || e.key === "Enter") { e.preventDefault(); pick(); } });
      if (acc.value === s.id) acc.label = s.label;
      return c;
    }));
  };
  const max = el("input", { type: "number", min: "1", step: "1", style: "width:8em", placeholder: "W", value: String(Math.max(h.currentBid || 0, h.base || 0) || "") });
  const pin = el("input", { type: "password", autocomplete: "current-password", placeholder: "mot de passe du récap", style: "width:13em" });
  const msg = el("div", { class: "small" });
  const go = el("button", { onclick: async () => {
    const m = Math.floor(Number(max.value));
    if (!(m >= 1)) { msg.textContent = "Indiquez le prix maximum d'achat."; max.focus(); return; }
    if (!acc.value) { msg.textContent = "Choisissez le compte qui achète."; return; }
    const bb = (accs.find((x) => x.s.id === acc.value) || {}).b;
    if (bb && bb.w < m && !go.dataset.low) { msg.textContent = `Solde connu du compte ${acc.label} (${fmtW(bb.w)}) inférieur au maximum : cliquez de nouveau « Programmer » pour confirmer.`; go.dataset.low = "1"; return; }
    if (!pin.value) { pin.focus(); return; }
    go.disabled = true; store.set("wmr.alSnipeAcc", acc.value);
    const r = await post("/api/alerts/snipe", { session: acc.value, auctionId: h.auctionId, max: m, password: pin.value });
    go.disabled = false;
    if (r.error) { box.className = "alert bad"; msg.textContent = r.error; if (r.password) { pin.value = ""; pin.focus(); } return; }
    ALERTS = r; alNowAt = performance.now(); drawAlertHits();
    box.className = "alert info"; box.replaceChildren(el("div", {}, `Demande envoyée au compte ${acc.label} : son extension la programme dans la minute (mise 11 s avant la fin, au plus ${fmtW(m)}). Suivi sur la ligne de la vente.`),
      el("button", { class: "ghost small-btn", style: "margin-top:6px", onclick: () => { box.hidden = true; } }, "Fermer"));
  } }, "Programmer");
  box.replaceChildren(el("div", {}, el("b", {}, `🎯 Enchère auto : ${h.title} (${h.shiny ? "L+" : "L"})`),
    el("span", { class: "small muted" }, ` · ${h.currentBid ? `mise actuelle ${fmtW(h.currentBid)}` : `départ ${fmtW(h.base)}`} · fin ${new Date(h.endAt).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}`)),
    el("div", { class: "field", style: "margin-top:8px" }, el("span", { class: "small muted" }, "Compte qui achète (solde de W connu, du plus riche au moins riche)"), grid),
    el("div", { class: "row", style: "margin-top:8px;align-items:flex-end" }, el("label", { class: "field" }, "Prix maximum d'achat (W)", max), pin, go,
      el("button", { class: "ghost", onclick: () => { box.hidden = true; } }, "Annuler")),
    el("div", { class: "small muted", style: "margin-top:6px" }, "L'extension du compte mise le minimum nécessaire 11 s avant la fin, jamais au-dessus du maximum ; elle vérifie que ce n'est pas sa propre vente. Dépense de W : mot de passe du récap demandé."), msg);
  max.addEventListener("input", () => { delete go.dataset.low; drawAccs(); });
  drawAccs();
  max.focus();
}
function initAlerts() {
  document.addEventListener("pointerdown", unlockAudio, { capture: true });
  // Un clic dans la page arrête une alarme qui sonne depuis plus d'1 s (pas le clic qui vient de la lancer : « Tester »).
  document.addEventListener("pointerdown", () => { if (alarmNow && Date.now() - alarmNow.at > 1000) stopAlarm(); }, { capture: true });
  document.addEventListener("keydown", unlockAudio, { capture: true });
  window.addEventListener("focus", () => { if (titleFlash && !$("alertBanner").childElementCount) stopFlash(); });
  $("alEnabled").addEventListener("change", (e) => alSave({ enabled: e.target.checked }));
  $("alAccount").addEventListener("change", (e) => alSave({ account: e.target.value }));
  $("alSound").addEventListener("change", (e) => { store.set("wmr.alSound", e.target.checked); unlockAudio(); });
  $("alVisual").addEventListener("change", (e) => { store.set("wmr.alVisual", e.target.checked); if (!e.target.checked) { $("alertBanner").replaceChildren(); stopFlash(); } });
  $("alEndOn").addEventListener("change", (e) => store.set("wmr.alEndOn", e.target.checked));
  $("alEndTest").addEventListener("click", () => {
    unlockAudio();
    const demo = [{ auctionId: "00000000-0000-0000-0000-000000000000", title: "Exemple de carte", shiny: true, base: 1000, currentBid: 1200, endAt: new Date(hubNow() + 60000).toISOString() }];
    if (soundOn()) setTimeout(chimeEnd, 50);
    if (visualOn()) showEndBanner(demo);
  });
  setInterval(alEndTick, 5000);
  $("alTest").addEventListener("click", () => {
    unlockAudio();
    const demo = [{ auctionId: "00000000-0000-0000-0000-000000000000", title: "Exemple de carte", shiny: true, base: 1000, currentBid: null, endAt: new Date(Date.now() + 3600000).toISOString() }];
    if (soundOn()) setTimeout(chime, 50);
    if (visualOn()) showBanner(demo);
  });
  for (const b of $("alMode").children) b.addEventListener("click", () => { alMode = b.dataset.mode; store.set("wmr.alMode", alMode); for (const x of $("alMode").children) x.classList.toggle("on", x === b); });
  $("alExact").addEventListener("change", (e) => store.set("wmr.alExact", e.target.checked));
  $("alAdd").addEventListener("click", alAdd);
  $("alNew").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); alAdd(); } });
  $("alFilter").addEventListener("input", drawAlertRules);
  $("alPeriod").value = store.get("wmr.alPeriod", "live");
  $("alPeriod").addEventListener("change", (e) => { store.set("wmr.alPeriod", e.target.value); drawAlertHits(); });
  $("alClear").addEventListener("click", async () => { const r = await post("/api/alerts/clear", {}); if (!r.error) { ALERTS = r; alNowAt = performance.now(); alertLive(); } });
  loadAlerts();
  // Relue toutes les 15 s (léger) : signal même sur un autre onglet du hub ; rappels chaque minute.
  setInterval(() => { if (!document.hidden || soundOn()) loadAlerts().then(alertLive); }, 15000);
}

// ---------------------------------------------------------------- cartes gardées (demande du 19/12)
let KEPT = null, keptLoading = null, kpSrcOff = new Set(store.get("wmr.kpSrcOff", []));
async function loadKept(force = false) {
  const key = selKey();
  if (!force && KEPT && KEPT.key === key && Date.now() - KEPT.at < 60000) return;
  if (keptLoading && keptLoading.key === key) return keptLoading.p;
  const p = (async () => {
    try {
      const txt = await fetchText(`/api/kept?s=${encodeURIComponent(key)}`);
      if (KEPT && KEPT.key === key && KEPT.txt === txt) KEPT.at = Date.now();   // inchangé : même objet (tableau non redessiné)
      else KEPT = { key, at: Date.now(), txt, ...JSON.parse(txt) };
    } catch (_e) { /* hub injoignable : nouvel essai au prochain affichage */ }
    finally { if (keptLoading && keptLoading.p === p) keptLoading = null; }
  })();
  keptLoading = { key, p };
  return p;
}
const srcLabel = (src) => { const s = DATA && DATA.sessions.find((x) => x.id === src); return s ? `Compte ${s.label}` : src; };
async function renderKept() {
  if (!KEPT || KEPT.key !== selKey()) $("kpCount").textContent = "Lecture…";
  await loadKept();
  if (tab !== "kept" || !KEPT) return;
  drawKeptCfg(); drawKeptTable(false);
}
async function saveKept(patch) {
  $("kpSaved").textContent = "enregistrement…";
  const c = KEPT.config;
  const r = await post("/api/kept", { enabled: c.enabled, contacts: c.contacts, ignore: c.ignore, refAccounts: c.refAccounts, wish: c.wish, ...patch });
  $("kpSaved").textContent = r.ok ? "✓ enregistré (les extensions le reçoivent dans la minute)" : `⚠ ${r.error || "échec"}`;
  await loadKept(true); renderKept();
}
function drawKeptCfg() {
  const c = KEPT.config;
  const accs0 = (DATA ? DATA.sessions : []).filter((s) => !s.error);
  // Comptes de référence (cliquer pour ajouter / retirer).
  const refs = new Set(c.refAccounts || []);
  $("kpRefs").replaceChildren(...accs0.map((s) => el("span", { class: `chip${refs.has(s.id) ? " on" : ""}`, title: refs.has(s.id) ? "Compte de référence : cliquer pour le retirer" : "Cliquer pour en faire un compte de référence",
    onclick: () => { refs.has(s.id) ? refs.delete(s.id) : refs.add(s.id); saveKept({ refAccounts: [...refs] }); } }, s.label)));
  // Liste de souhaits de référence.
  const w = c.wish || {}, wi = KEPT.wish || {};
  $("kpWishOn").checked = !!w.enabled;
  if (!choosingIn($("kpWishSrc").parentNode)) $("kpWishSrc").replaceChildren(...accs0.map((s) => el("option", { value: s.id, selected: s.id === w.src || null }, s.label)));
  $("kpWishInfo").textContent = wi.at && wi.src === w.src ? `${fmt(wi.count)} carte(s) dans la liste, lue ${ago(new Date(wi.at).toISOString())}` : "liste pas encore lue (le compte la lit dans la minute)";
  const tt = Object.entries(wi.toTag || {});
  const names = accs0.map((s) => `${s.label} : ${(wi.tags || {})[s.id] ? `« ${wi.tags[s.id]} »` : "aucune règle"}`).join(" · ");
  $("kpWishPlan").replaceChildren(el("div", { class: "muted" }, `Étiquette posée sur chaque compte — ${names}`),
    tt.length ? el("div", { style: "margin-top:6px" }, el("b", {}, `${fmt(tt.reduce((n, [, v]) => n + v.n, 0))} carte(s) déjà possédée(s) à étiqueter`),
      ` (${tt.map(([sid, v]) => `${srcLabel(sid).replace("Compte ", "")} : ${v.n}`).join(", ")}) `,
      el("button", { class: "ghost small-btn", onclick: async (e) => { e.target.disabled = true; const r = await post("/api/kept", { wishTagNow: true });
        $("kpSaved").textContent = r.results ? `${r.results.filter((x) => x.ok).length} demande(s) d'étiquetage envoyée(s) (suivi : Collections › Dernières demandes)` : (r.message || r.error || "");
        await loadKept(true); renderKept(); } }, "🏷 Étiqueter maintenant"),
      el("div", { class: "muted" }, tt.flatMap(([, v]) => v.sample).slice(0, 12).join(" · ")))
      : el("div", { class: "muted", style: "margin-top:6px" }, wi.count ? "Aucune carte déjà possédée à étiqueter." : ""));
  $("kpEnabled").checked = c.enabled;
  if (document.activeElement !== $("kpIgnore")) $("kpIgnore").value = (c.ignore || []).join(", ");
  $("kpInfo").textContent = `${fmt(KEPT.keptTitles)} titre(s) gardé(s) au total`;
  const accs = (DATA ? DATA.sessions : []).filter((s) => !s.error);
  const has = (sid, u) => ((KEPT.friends[sid] || {}).names || []).some((n) => n.toLowerCase() === u.toLowerCase());
  if (!choosingIn($("kpContacts"))) $("kpContacts").tBodies[0].replaceChildren(...(c.contacts.length ? c.contacts.map((ct, i) => {
    const st = KEPT.status[ct.username] || {};
    const sel = el("select", { onchange: (e) => { const list = c.contacts.map((x, j) => (j === i ? { ...x, via: e.target.value } : x)); saveKept({ contacts: list }); } },
      ...accs.slice().sort((a, b) => (has(b.id, ct.username) ? 1 : 0) - (has(a.id, ct.username) ? 1 : 0)).map((s) => el("option", { value: s.id, selected: s.id === ct.via || null }, `${s.label}${has(s.id, ct.username) ? " ✓" : ""}`)));
    const warn = !has(ct.via, ct.username) && Object.keys(KEPT.friends).length ? el("span", { class: "pill warn", style: "margin-left:6px", title: "Selon sa liste de contacts, ce compte n'a pas ce joueur en contact" }, "pas en contact ?") : "";
    return el("tr", {}, td(el("b", {}, ct.username)), td([sel, warn]),
      td([st.scan ? el("div", {}, el("span", { class: "pill warn" }, `${st.scan.full ? "lecture complète" : "nouvelles cartes"} en cours : ${st.scan.rarity ? `${st.scan.rarity}, ` : ""}page ${st.scan.page + 1}, ${fmt(st.scan.found)} étiquetée(s)`)) : "",
        st.fullAt ? `complète ${ago(new Date(st.fullAt).toISOString())}${st.incAt && st.incAt !== st.fullAt ? ` · nouvelles ${ago(new Date(st.incAt).toISOString())}` : ""}` : st.scan ? "" : "pas encore lue (commence dans la minute)"], "small"),
      num(st.count != null ? fmt(st.count) : "—"),
      td([el("button", { class: "ghost small-btn", title: "Relire toute la collection (cartes étiquetées depuis, cartes parties) ; sinon, seulement les nouvelles cartes toutes les 12 h",
          onclick: async (e) => { e.target.disabled = true; await post("/api/kept", { fullRead: ct.username }); await loadKept(true); renderKept(); } }, "⟳ Relire en entier"),
        el("button", { class: "ghost small-btn", title: "Ne plus lire ce joueur (ses cartes sont oubliées)", onclick: () => saveKept({ contacts: c.contacts.filter((_, j) => j !== i) }) }, "✕")]));
  }) : [el("tr", {}, el("td", { colspan: "5", class: "small muted" }, "Aucun contact lu."))]));
}
// 1.64.0 (revue 23/12) : le rafraîchissement de la minute ne redessine plus les 2 000 lignes si rien n'a changé (mêmes données,
// mêmes filtres) ; sources comptées en un seul passage (avant : un find() par comparaison du tri, un filter() par source).
let keptDrawn = null;
function drawKeptTable(force = true) {
  const sigK = [$("kpFilter").value, $("kpRar").value, [...kpSrcOff].join("\u0001")].join("\u0002");
  if (!force && keptDrawn && keptDrawn.kept === KEPT && keptDrawn.sig === sigK) return;
  keptDrawn = { kept: KEPT, sig: sigK };
  const q = normText($("kpFilter").value || ""), rar = $("kpRar").value;
  const nSrc = new Map(), ownSrc = new Map();
  for (const r of KEPT.rows) { nSrc.set(r.src, (nSrc.get(r.src) || 0) + 1); if (!ownSrc.has(r.src)) ownSrc.set(r.src, r.own); }
  const srcs = [...nSrc.keys()].sort((a, b) => { const oa = ownSrc.get(a), ob = ownSrc.get(b); return (oa === ob ? 0 : oa ? -1 : 1) || String(a).localeCompare(String(b), "fr", { numeric: true }); });
  $("kpSources").replaceChildren(...srcs.map((s) => { const n = nSrc.get(s);
    return el("span", { class: `chip${kpSrcOff.has(s) ? "" : " on"}`, onclick: () => { kpSrcOff.has(s) ? kpSrcOff.delete(s) : kpSrcOff.add(s); store.set("wmr.kpSrcOff", [...kpSrcOff]); drawKeptTable(); } }, srcLabel(s), el("span", { class: "small muted" }, fmt(n))); }));
  const rows = KEPT.rows.filter((r) => !kpSrcOff.has(r.src) && (!rar || r.r === rar) && (!q || normText(`${r.t} ${r.tags.join(" ")}`).includes(q)));
  if (!sortState.kpTable) sortState.kpTable = { col: 0, dir: 1 };
  const shown = rows.slice(0, 2000);
  table("kpTable", [{ label: "Carte", render: (r) => td(el("a", { href: wikiUrl(r.t), target: "_blank", rel: "noopener noreferrer" }, r.t)), sort: (r) => r.t },
    { label: "Rareté", render: (r) => el("td", { class: `r-${r.r}` }, el("b", {}, r.r === "L" && r.s ? "L+" : r.r)), sort: (r) => RAR.indexOf(r.r) },
    { label: "Où", render: (r) => td(srcLabel(r.src), r.own ? "" : "small"), sort: (r) => String(r.src) },
    { label: "Étiquettes", render: (r) => el("td", {}, el("div", { class: "tags" }, r.tags.map((x) => el("span", { class: "tag" }, x)))), sort: (r) => r.tags.join(",") }], shown);
  const titles = new Set(rows.map((r) => normText(r.t))).size;
  $("kpCount").textContent = `${fmt(rows.length)} carte(s), ${fmt(titles)} titre(s)${rows.length > shown.length ? ` — ${fmt(shown.length)} premières affichées` : ""}`;
}
function initKept() {
  $("kpEnabled").addEventListener("change", (e) => saveKept({ enabled: e.target.checked }));
  $("kpWishOn").addEventListener("change", (e) => saveKept({ wish: { ...(KEPT.config.wish || {}), enabled: e.target.checked } }));
  $("kpWishSrc").addEventListener("change", (e) => saveKept({ wish: { ...(KEPT.config.wish || {}), src: e.target.value } }));
  $("kpIgnore").addEventListener("change", (e) => saveKept({ ignore: e.target.value.split(",").map((x) => x.trim()).filter(Boolean) }));
  const add = () => {
    const u = $("kpNewUser").value.trim();
    if (!/^[\w.\-]{1,40}$/.test(u)) { $("kpSaved").textContent = "Pseudo invalide."; return; }
    if (KEPT.config.contacts.some((c) => c.username.toLowerCase() === u.toLowerCase())) { $("kpSaved").textContent = "Déjà dans la liste."; return; }
    // Compte qui lit : celui qui a ce joueur en contact (liste relue chaque jour), sinon le premier compte.
    const via = Object.entries(KEPT.friends).find(([, f]) => (f.names || []).some((n) => n.toLowerCase() === u.toLowerCase()));
    $("kpNewUser").value = "";
    saveKept({ contacts: [...KEPT.config.contacts, { username: u, via: via ? via[0] : (DATA.sessions[0] || {}).id }] });
  };
  $("kpAdd").addEventListener("click", add);
  $("kpNewUser").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); add(); } });
  let t;
  $("kpFilter").addEventListener("input", () => { clearTimeout(t); t = setTimeout(drawKeptTable, 200); });
  $("kpRar").addEventListener("change", drawKeptTable);
}

// ---------------------------------------------------------------- rappels (demande du 18/12)
let REMINDERS = [];
function renderReminders() {
  const due = REMINDERS.filter((r) => !r.done && Date.parse(r.at) <= Date.now());
  $("reminders").replaceChildren(...due.map((r) => el("div", { class: "alert warn" }, el("b", {}, "⏰ Rappel : "), r.text, " ",
    // 1.64.0 (revue 23/12) : échec (hub injoignable) → les rappels restent affichés (avant : tous effacés jusqu'à la relecture)
    el("button", { class: "ghost small-btn", onclick: async () => { const j = await post("/api/hub-settings", { reminderDone: r.id }); if (j.error) return; REMINDERS = j.reminders || []; renderReminders(); } }, "Fait"))));
}

// ---------------------------------------------------------------- à surveiller (demande du 18/12)
// Légendaires obtenues ces N derniers jours ; cartes ≥ X W avec un score vente ≥ Y (prix suspects exclus par défaut).
async function renderWatch() {
  if (!CARDS || CARDS.key !== selKey()) { $("wLegInfo").textContent = "Lecture des collections et des prix…"; $("wValInfo").textContent = ""; }
  await Promise.all([loadCards(), loadJobs()]);
  if (tab !== "watch" || !CARDS) return;
  drawWatch();
}
const wPicked = new Map();   // onglet « À surveiller » : "compte|exemplaire" → compte (les deux tableaux)
let W_ROWS = { leg: [], val: [] };
function wTargets() {
  const out = {};
  for (const [k, sid] of wPicked) {
    const c = itemById(CARDS && CARDS.sessions[sid], k.slice(sid.length + 1));
    if (c && selected.has(sid)) (out[sid] = out[sid] || []).push(c);
  }
  return out;
}
/** 1.51.0 : retrait direct — une carte (✕ sur son étiquette) ou les cochées qui portent l'étiquette (boutons « − »). */
function wRemove(tag, rows) {
  const targets = () => { const out = {}; for (const r of rows) { const c = itemById(CARDS.sessions[r.sid], r.id); if (c) (out[r.sid] = out[r.sid] || []).push(c); } return out; };
  $("wActionBox").dataset.popup = "1";   // 1.56.2 : fenêtre au milieu de l'écran, près de là où l'on a cliqué
  askAction("tags", "remove", { box: $("wActionBox"), tagInput: { value: tag }, targets, done: () => { for (const r of rows) wPicked.delete(pickKey(r)); loadJobs().then(drawWatch); } });
}
function wPendingTags() {   // "compte|exemplaire|étiquette" dont le retrait est demandé (ou vient d'être fait)
  const out = new Set();
  for (const j of (JOBSV ? JOBSV.jobs : [])) if (j.kind === "tags" && j.action === "remove" && j.tagIds && !["error", "cancelled", "busy"].includes(j.status))
    for (const id of j.tagIds) out.add(`${j.session}|${id}|${String(j.tag).toLowerCase()}`);
  return out;
}
function wPickInfo() {
  $("wPickedCount").textContent = fmt(wPicked.size);
  // 1.64.0 (revue 23/12) : doublons (carte dans les deux tableaux) écartés par un Set (avant : findIndex par ligne cochée, O(n²))
  const seen = new Set();
  const pickedRows = [...W_ROWS.leg, ...W_ROWS.val].filter((r) => { const k = pickKey(r); if (!wPicked.has(k) || seen.has(k)) return false; seen.add(k); return true; });
  const byTag = new Map();
  for (const r of pickedRows) for (const t of r.tags || []) { if (!byTag.has(t)) byTag.set(t, []); byTag.get(t).push(r); }
  $("wQuick").replaceChildren(...[...byTag].sort((a, b) => b[1].length - a[1].length).slice(0, 8).map(([t, rs]) =>
    el("button", { class: "small-btn", title: `Retirer « ${t} » des ${rs.length} carte(s) cochée(s) qui la portent`, onclick: () => wRemove(t, rs) }, `− ${t} (${rs.length})`)));
  // Étiquettes portées par les cartes cochées (sinon par toutes celles affichées) : proposées dans le champ.
  const src = wPicked.size ? pickedRows : [...wShown("wLegTable"), ...wShown("wValTable")];   // 1.64.0 : lignes affichées
  const tags = [...new Set(src.flatMap((r) => r.tags || []))].sort((a, b) => a.localeCompare(b, "fr"));
  $("wTagList").replaceChildren(...tags.map((t) => el("option", { value: t })));
}
const wShown = (id) => (sortState[id] && sortState[id].shown) || [];   // lignes affichées (1 000 au plus par tableau)
function wSyncPicks() {
  for (const id of ["wLegTable", "wValTable"]) {
    const t = $(id), list = wShown(id);
    for (const c of t.tBodies[0].querySelectorAll("input[data-pk]")) c.checked = wPicked.has(c.dataset.pk);
    const h = t.tHead.querySelector("input[type=checkbox]");
    if (h) h.checked = list.length > 0 && list.every((r) => wPicked.has(pickKey(r)));
  }
  wPickInfo();
}
const W_CTX = { box: null, tagInput: null, targets: wTargets, done: () => { wPicked.clear(); drawWatch(); } };
function wAsk(action) { W_CTX.box = $("wActionBox"); W_CTX.box.dataset.popup = "1"; W_CTX.tagInput = $("wTagName"); askAction("tags", action, W_CTX); }
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && $("wActionBox") && !$("wActionBox").hidden && $("wActionBox").dataset.popup) $("wActionBox").hidden = true; });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && $("fixedBox") && !$("fixedBox").hidden) $("fixedBox").hidden = true; });
// ---- 1.62.0 : vente à prix fixe des L+ (demande du 22/12). Une L+ n'est jamais vendue par la vente en boucle : mise en
// vente à la main à un prix fixe, remise en vente au même prix N fois au plus (0 = aucune) ou en boucle, par l'extension.
const FIXED_STATE = { waiting: ["en attente", "warn"], on: ["en vente", "ok"], sold: ["vendue", "ok"], ended: ["terminée", ""], stopped: ["arrêtée", ""] };
const FIXED_DUR = [10, 30, 60, 180, 360, 720];
const durTxt = (m) => (m >= 60 ? `${m / 60} h` : `${m} min`);
const isLPlus = (r) => !!r && r.rarity === "L" && !!r.shiny;
const fixedRound = (e) => { const n = Math.max(1, e.round || 1); return e.tours == null ? `tour ${n}, en boucle` : `tour ${n}/${e.tours + 1}`; };
const fixedLive = (r) => ((r.acc && r.acc.fixedSales) || []).find((e) => e.cardId === r.cardId && (e.state === "on" || e.state === "waiting")) || null;
const fixedPending = (sid) => (JOBSV ? JOBSV.jobs : []).find((j) => j.kind === "fixedSale" && j.session === sid && ["queued", "sent", "started"].includes(j.status)) || null;
function fixedRedraw() { loadJobs().then(() => { if (tab === "watch") drawWatch(); else if (tab === "ranking") renderRankTable(); }); }
function fixedCell(r, onSale) {
  if (!isLPlus(r)) return null;
  const live = fixedLive(r);
  if (live) return el("span", { style: "margin-left:6px;white-space:nowrap" },
    el("span", { class: `pill ${FIXED_STATE[live.state][1]}`, title: `${FIXED_STATE[live.state][0]}${live.why ? " — " + live.why : ""}` }, `🔁 ${fmtW(live.price)} · ${live.round ? fixedRound(live) : "en attente"}`), " ",
    el("button", { class: "ghost small-btn", title: "Plus de remise en vente (la vente en cours continue)", onclick: (e) => fixedStop(r.sid, live, e.currentTarget) }, "Arrêter"));
  if (fixedPending(r.sid)) return el("span", { class: "pill", style: "margin-left:6px" }, "🔁 demande envoyée…");
  return el("button", { class: "ghost small-btn", style: "margin-left:6px", disabled: r.starred || onSale || r.stale || null,
    title: r.starred ? "Favori : jamais mis en vente" : onSale ? "Déjà en vente" : r.stale ? "Collection à recharger" : "L+ : vente à prix fixe, remise en vente au même prix",
    onclick: () => fixedOpen(r) }, "🔁 Prix fixe…");
}
function fixedOpen(r) {
  let b = $("fixedBox");
  if (!b) { b = el("div", { id: "fixedBox", class: "alert info" }); document.body.append(b); }
  b.hidden = false;
  const price = el("input", { type: "number", min: "1", max: "10000000", step: "1", value: r.avg ? String(Math.round(r.avg)) : "", style: "width:9em" });
  const dur = el("select", {}, FIXED_DUR.map((d) => el("option", { value: String(d), selected: d === 720 || null }, durTxt(d))));
  const tours = el("input", { type: "number", min: "0", max: "100", step: "1", value: "3", style: "width:5em" });
  const loop = el("input", { type: "checkbox", onchange: () => { tours.disabled = loop.checked; } });
  const pw = el("input", { type: "password", autocomplete: "current-password", placeholder: "mot de passe du hub", style: "width:13em" });
  pwFill(pw);
  const msg = el("div", { class: "small", style: "margin-top:6px" });
  const go = el("button", { onclick: async () => {
    const p = Math.round(Number(price.value)), t = Math.round(Number(tours.value));
    if (!(p >= 1 && p <= 10000000)) { msg.textContent = "Prix invalide."; return; }
    if (!loop.checked && !(t >= 0 && t <= 100)) { msg.textContent = "Remises en vente : de 0 à 100 (ou « en boucle »)."; return; }
    go.disabled = true; msg.textContent = "Envoi…";
    const res = await post("/api/jobs", { kind: "fixedSale", action: "start", password: pwOf(pw),
      items: { [r.sid]: [{ id: r.id, price: p, duration: Number(dur.value), tours: loop.checked ? null : t, loop: loop.checked }] } });
    const x = (res.results || [])[0];
    if (res.error || (x && !x.ok)) { msg.textContent = `Refusé : ${res.error || x.reason}`; go.disabled = false; if (res.password) { pw.value = ""; pw.focus(); } return; }   // 1.64.0 : mauvais mot de passe → champ vidé
    b.replaceChildren(el("div", {}, `✓ Demande envoyée au compte ${r.who} : son extension met « ${r.title} » en vente à ${fmtW(p)} (${durTxt(Number(dur.value))}) dans la minute.`),
      el("button", { class: "ghost small-btn", style: "margin-top:8px", onclick: () => { b.hidden = true; } }, "Fermer"));
    fixedRedraw();
  } }, "Mettre en vente à prix fixe");
  b.replaceChildren(el("div", {}, el("b", {}, `🔁 Prix fixe : ${r.title} (L+) — compte ${r.who}`)),
    el("div", { class: "small muted" }, `Prix moyen connu : ${fmtW(r.avg)}. Même prix et même durée à chaque remise en vente, jamais pendant la pause de nuit. Faite par l'extension du compte (0.75.0 ou plus), même hub coupé.`),
    el("div", { class: "row", style: "margin-top:8px;gap:12px;flex-wrap:wrap" }, el("label", {}, "Prix (W) ", price), el("label", {}, "Durée ", dur),
      el("label", {}, "Remises en vente au plus ", tours, el("span", { class: "muted small" }, " (0 = aucune)")), el("label", {}, loop, " en boucle")),
    el("div", { class: "row", style: "margin-top:8px;gap:8px" }, pw, go, el("button", { class: "ghost", onclick: () => { b.hidden = true; } }, "Annuler")), msg);
  price.focus();
}
async function fixedStop(sid, live, btn) {
  if (!btn.dataset.armed) {
    btn.dataset.armed = "1"; btn.textContent = "Confirmer l'arrêt";
    setTimeout(() => { if (btn.isConnected && btn.dataset.armed) { delete btn.dataset.armed; btn.textContent = "Arrêter"; } }, 5000);
    return;
  }
  btn.disabled = true;
  const res = await post("/api/jobs", { kind: "fixedSale", action: "stop", items: { [sid]: [live.key] } });
  const x = (res.results || [])[0];
  btn.textContent = res.error ? "échec" : x && !x.ok ? "refusé" : "demandé ✓";
  btn.title = res.error || (x && x.reason) || "L'extension arrête la remise en vente dans la minute (la vente en cours continue)";
}
function drawFixed() {
  const rows = [];
  for (const s of sel()) for (const e of ((CARDS.sessions[s.id] || {}).fixedSales || [])) rows.push({ ...e, who: s.label, sid: s.id });
  const live = (e) => e.state === "on" || e.state === "waiting";
  $("wFixedInfo").textContent = rows.length ? `${fmt(rows.filter(live).length)} en cours · ${fmt(rows.filter((e) => e.state === "sold").length)} vendue(s) (7 derniers jours)` : "aucune";
  if (!sortState.wFixedTable) sortState.wFixedTable = { col: 6, dir: -1 };
  table("wFixedTable", [{ label: "Compte", render: (e) => td(el("b", {}, e.who)), sort: (e) => sortKey({ id: e.sid }) },
    { label: "Carte", render: (e) => td(e.title), sort: (e) => e.title || "" },
    { label: "Prix", num: true, render: (e) => el("td", { class: "num" }, el("b", {}, fmtW(e.price))), sort: (e) => e.price || 0 },
    { label: "Durée · remises", render: (e) => td(`${durTxt(e.duration)} · ${e.tours == null ? "en boucle" : e.tours ? `${e.tours} au plus` : "aucune"}`, "small"), sort: (e) => e.duration || 0 },
    { label: "Avancement", render: (e) => td(e.round ? fixedRound(e) : "—", "small"), sort: (e) => e.round || 0 },
    { label: "État", render: (e) => td([el("span", { class: `pill ${(FIXED_STATE[e.state] || ["", ""])[1]}` }, e.state === "sold" && e.soldPrice ? `vendue ${fmtW(e.soldPrice)}` : (FIXED_STATE[e.state] || [e.state])[0]),
      e.why && e.state !== "sold" ? el("span", { class: "small muted" }, ` ${e.why}`) : null]), sort: (e) => e.state || "" },
    { label: "Depuis", render: (e) => td(e.at ? ago(new Date(e.at).toISOString()) : "—", "small muted"), sort: (e) => e.at || 0 },
    { label: "", render: (e) => td(live(e) ? el("button", { class: "ghost small-btn", onclick: (ev) => fixedStop(e.sid, e, ev.currentTarget) }, "Arrêter") : null) }], rows);
}
// 1.64.0 (revue 23/12) : lignes des deux tableaux calculées une fois par (collections chargées, comptes, filtres, minute) :
// cocher une case, trier ou le rafraîchissement de la minute ne relancent plus rankCards sur TOUTES les cartes des comptes
// (≈ 120 ms par clic mesurés avec une vingtaine de comptes, bien plus sur un téléphone). Avant rankCards, seules les cartes qui peuvent
// entrer dans un des tableaux sont gardées (L obtenues dans la période ; prix moyen ≥ seuil) : mêmes lignes qu'avant.
let wMemo = null;
// 1.64.0 (revue 23/12) : 1 000 lignes affichées au plus par tableau (comme les 300 de Collections) : seuils à 0 = 35 000 lignes
// (≈ 430 000 nœuds), plusieurs secondes de gel, bien plus sur un téléphone.
const W_MAX = 1000;
function watchRows() {
  const days = Math.max(1, Number($("wDays").value) || 3), since = Date.now() - days * 864e5;
  const minW = Math.max(0, Number($("wMinW").value) || 0), minS = Math.max(0, Number($("wMinScore").value) || 0), withSus = $("wSuspect").checked;
  const noTagged = $("wNoTagged").checked, noLeg = $("wNoLeg").checked;
  const sig = JSON.stringify([selKey(), days, minW, minS, withSus, noTagged, noLeg, Math.floor(Date.now() / 60000)]);
  if (wMemo && wMemo.cards === CARDS && wMemo.sig === sig) return wMemo;
  const leg = [], val = [];
  for (const s of sel()) {
    const acc = CARDS.sessions[s.id];
    if (!acc) continue;
    const maybe = acc.items.filter((c) => {
      if (c.rarity === "L" && (Date.parse(c.obtainedAt || "") || 0) >= since) return true;
      if ((noTagged && (c.tags || []).length) || (noLeg && c.rarity === "L")) return false;
      const p = acc.prices[`${c.cardId}|${c.rarity}`];
      return !!p && p.avg != null && p.avg >= minW;
    });
    for (const r of rankCards(maybe, acc.prices, { sellSettings: { ...acc.settings } })) {
      const sus = isSuspect(r.price, r.rarity, CARDS.suspect);
      const row = { ...r, who: s.label, sid: s.id, acc, suspect: sus };
      const at = Date.parse(r.obtainedAt || "") || 0;
      if (r.rarity === "L" && at >= since) leg.push(row);
      if (r.avg != null && r.avg >= minW && r.score != null && r.score >= minS && (withSus || !sus)
        && !(noTagged && (r.tags || []).length) && !(noLeg && r.rarity === "L")) val.push(row);
    }
  }
  wMemo = { cards: CARDS, sig, leg, val };
  return wMemo;
}
function drawWatch() {
  if (!CARDS || tab !== "watch") return;
  const { leg, val } = watchRows();
  const card = (r) => td([el("a", { href: r.url, target: "_blank", rel: "noopener noreferrer" }, r.title), r.starred ? " ★" : "", r.count > 1 ? el("span", { class: "muted small" }, ` ×${r.count}`) : "",
    r.suspect ? el("span", { class: "pill bad", style: "margin-left:6px", title: SUSPECT_TIP }, "⚠") : null,
    fixedCell(r, (r.acc.auctions.items || []).some((a) => a.userCardId === r.id))]);   // 1.62.0 : L+ → vente à prix fixe
  const rar = (r) => el("td", { class: `r-${r.rarity}` }, el("b", {}, r.rarity === "L" && r.shiny ? "L+" : r.rarity));
  const score = (r) => el("td", { class: "num" }, r.score == null ? "—" : el("span", { class: `pill ${r.score >= 60 ? "ok" : r.score >= 30 ? "warn" : "bad"}` }, r.score));
  const who = { label: "Compte", render: (r) => td(el("b", {}, r.who)), sort: (r) => sortKey({ id: r.sid }) };
  // Case à cocher : en-tête = toutes les lignes du tableau (le clic ne trie pas).
  // 1.64.0 (revue 23/12) : cocher ne redessine plus les deux tableaux (1 800 lignes : ≈ 90 ms par clic) — cases et compteur
  // mis à jour sur place (wSyncPicks), y compris la même carte dans l'autre tableau.
  // 1.64.0 : en-tête = lignes AFFICHÉES du tableau (1 000 au plus), comme Collections ; état posé par wSyncPicks en fin de dessin.
  const pick = (id) => ({ label: el("input", { type: "checkbox", title: "Cocher / décocher toutes les lignes affichées de ce tableau",
      onclick: (e) => e.stopPropagation(), onchange: (e) => { for (const r of wShown(id)) e.target.checked ? wPicked.set(pickKey(r), r.sid) : wPicked.delete(pickKey(r)); wSyncPicks(); } }),
    render: (r) => el("td", {}, el("input", { type: "checkbox", "data-pk": pickKey(r), checked: wPicked.has(pickKey(r)) || null, onchange: (e) => { e.target.checked ? wPicked.set(pickKey(r), r.sid) : wPicked.delete(pickKey(r)); wSyncPicks(); } })),
    sort: (r) => (wPicked.has(pickKey(r)) ? 1 : 0) });
  // Clic sur une étiquette d'une ligne : la met dans le champ « Étiquette » (retrait rapide).
  const pend = wPendingTags();
  // 1.56.2 (demande du 22/12) : un clic sur l'étiquette (ou son ✕) demande tout de suite de la retirer de CETTE carte, dans une
  // fenêtre au milieu de l'écran ; plus de recopie du nom dans le champ « Étiquette ».
  const tags = (r) => el("td", {}, el("div", { class: "tags" }, (r.tags || []).map((x) => pend.has(`${r.sid}|${r.id}|${x.toLowerCase()}`)
    ? el("span", { class: "tag", style: "text-decoration:line-through;opacity:.6", title: "Retrait demandé : fait par l'extension dans la minute" }, x)
    : el("span", { class: "tag tag-x", role: "button", tabindex: "0", title: `Retirer « ${x} » de cette carte`, onclick: () => wRemove(x, [r]),
        onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); wRemove(x, [r]); } } }, x, el("b", {}, " ✕")))));
  if (!sortState.wLegTable) sortState.wLegTable = { col: 4, dir: -1 };
  table("wLegTable", [pick("wLegTable"), who, { label: "Carte", render: card, sort: (r) => r.title }, { label: "Version", render: rar, sort: (r) => (r.shiny ? 1 : 0) },
    { label: "Obtenue", render: (r) => td(when(r.obtainedAt), "small"), sort: (r) => r.obtainedAt || "" },
    { label: "Prix moyen", num: true, render: (r) => num(fmtW(r.avg)), sort: (r) => r.avg ?? -1 },
    { label: "Ventes réc. / tot.", num: true, render: (r) => num(`${r.sales || "—"} / ${r.salesTotal ?? "—"}`), sort: (r) => r.sales || 0 },
    { label: "Score vente", num: true, render: score, sort: (r) => r.score ?? -1 },
    { label: "Étiquettes", render: tags, sort: (r) => (r.tags || []).join(",") }], leg, null, W_MAX);
  const plus = leg.filter((r) => r.shiny).length;
  const cut = (n) => (n > W_MAX ? ` — ${fmt(W_MAX)} premières affichées` : "");
  $("wLegInfo").textContent = `${fmt(leg.length)} légendaire(s)${plus ? ` dont ${plus} L+` : ""}${cut(leg.length)}`;
  if (!sortState.wValTable) sortState.wValTable = { col: 4, dir: -1 };
  table("wValTable", [pick("wValTable"), who, { label: "Carte", render: card, sort: (r) => r.title }, { label: "Rareté", render: rar, sort: (r) => RAR.indexOf(r.rarity) },
    { label: "Prix moyen", num: true, render: (r) => el("td", { class: "num" }, el("b", {}, fmtW(r.avg))), sort: (r) => r.avg ?? -1 },
    { label: "Bas / haut", num: true, render: (r) => el("td", { class: "num small muted" }, `${fmtW(r.min)} / ${fmtW(r.max)}`), sort: (r) => r.max ?? -1 },
    { label: "Ventes réc. / tot.", num: true, render: (r) => num(`${r.sales || "—"} / ${r.salesTotal ?? "—"}`), sort: (r) => r.sales || 0 },
    { label: "Score vente", num: true, render: score, sort: (r) => r.score ?? -1 },
    { label: "Étiquettes", render: tags, sort: (r) => (r.tags || []).join(",") }], val, null, W_MAX);
  $("wValInfo").textContent = `${fmt(val.length)} carte(s) · ${fmtW(sum(val, (r) => r.avg * (r.count || 1)))} au prix moyen${cut(val.length)}`;
  // Cochées qui ne sont plus affichées (filtre changé, carte vendue) : décochées.
  const shown = new Set([...wShown("wLegTable"), ...wShown("wValTable")].map(pickKey));
  for (const k of [...wPicked.keys()]) if (!shown.has(k)) wPicked.delete(k);
  W_ROWS = { leg, val };
  drawFixed();
  wSyncPicks();   // cases d'en-tête + compteur
}

function jobOf(sid) { return JOBSV ? JOBSV.jobs.find((j) => j.session === sid) : null; }
function renderColState() {
  const S = sel();
  $("maxPar").textContent = JOBSV ? `${JOBSV.limits.prices} compte pour les prix, ${JOBSV.limits.collection} pour les collections (${JOBSV.maxParallel} en tout)` : "…";
  // 1.39.0 : le temps de réponse du pont est affiché dans ⚙ Administration (santé du PC).
  const rows = S.map((s) => {
    const acc = CARDS && CARDS.sessions[s.id];
    // Même compte que l'extension : carte dont le prix a été relevé (même sans aucune vente) ; à part, celles avec moyenne.
    const priced = acc ? acc.items.filter((c) => acc.prices[`${c.cardId}|${c.rarity}`]).length : null;
    const withAvg = acc ? acc.items.filter((c) => (acc.prices[`${c.cardId}|${c.rarity}`] || {}).avg != null).length : null;
    const j = s.job;
    const task = j && j.running ? `${{ collection: "Collection : page", prices: "Prix :", discard: "Défausse :", tags: "Étiquettes : lot" }[j.kind] || j.kind} ${j.done || 0}${j.total ? " / " + j.total : ""}` : "—";
    const q = jobOf(s.id);
    const br = JOBSV && JOBSV.bridge[s.id];
    return [s.label, acc, priced, task, q, br, s, withAvg];
  });
  table("colStateTable", [
    { label: "Compte", render: (r) => td(el("b", {}, r[0])), sort: (r) => sortKey(r[6]) },
    { label: "Collection", render: (r) => td(r[1] ? `${fmt(r[1].distinct)} entrées${r[1].complete === false ? " (partielle)" : ""} · ${ago(r[1].loadedAt)}` : "—", "small"), sort: (r) => (r[1] && r[1].loadedAt) || "" },
    { label: "Prix relevés", num: true, render: (r) => {
      if (!r[1]) return num("—");
      const pct = r[1].distinct ? Math.round((100 * r[2]) / r[1].distinct) : 0;
      return el("td", { class: "num", title: "Cartes de la collection dont le prix a été demandé au site (comme le pourcentage de l'extension). Une carte jamais vendue a un prix relevé mais pas de moyenne." },
        `${fmt(r[2])} (${pct} %)`, el("div", { class: "small muted" }, `dont ${fmt(r[7])} avec ventes`));
    }, sort: (r) => r[2] ?? -1 },
    { label: "Tâche de l'extension", render: (r) => td(r[3], "small") },
    { label: "Dernière demande", render: (r) => {
      const q = r[4]; if (!q) return td("—", "small muted");
      const [lab, cls] = JOB_STATUS[q.status] || [q.status, ""];
      return td([el("span", { class: `pill ${cls}` }, `${KIND_LABEL[q.kind] || q.kindLabel || q.kind} : ${lab}`), q.message ? el("span", { class: "small muted" }, ` ${q.message}`) : ""]);
    }, sort: (r) => (r[4] && r[4].createdAt) || "" },
    { label: "Req./min", num: true, render: (r) => el("td", { class: "num", title: "Requêtes de ce compte au site sur la dernière minute (compteur unique de l'extension ≥ 0.51.0 ; plafond 25, lectures de fond ≤ 20)" },
      r[5] && r[5].rpm != null ? String(r[5].rpm) : "—"), sort: (r) => (r[5] && r[5].rpm) ?? -1 },
    { label: "Extension", render: (r) => td(r[5] ? `${r[5].version} · vue ${ago(r[5].at)}${JOBSV.reload && JOBSV.reload.pending.includes(r[6].id) ? ` · rechargement vers ${JOBSV.reload.version} demandé` : ""}`
      : r[6].bridge && !r[6].bridge.ok ? el("span", { class: "pill bad", title: r[6].bridge.error }, `serveur injoignable : ${r[6].bridge.error}`)
      : el("span", { class: "muted" }, "pas encore vue (0.29 ?)"), "small"), sort: (r) => (r[5] && r[5].at) || "" },
  ], rows);
  const jobs = JOBSV ? JOBSV.jobs.slice(0, 30) : [];
  table("jobsTable", [{ label: "Demandée", render: (r) => td(when(r.createdAt), "small"), sort: (r) => r.createdAt }, { label: "Compte", render: (r) => td(r.label) },
    { label: "Demande", render: (r) => td(r.kindLabel + (r.kind === "prices" ? ` (${(r.rarities || []).join(", ")})` : r.kind === "tags" ? ` (${r.action === "add" ? "+" : "−"} « ${r.tag} »)` : "") + (r.pendingCards ? ` · ${fmt(r.pendingCards)} carte(s) en file pour les lots suivants` : "") + (r.then && !r.thenAt ? ` → puis prix (${(r.then.rarities || []).join(", ")})` : "")) },
    { label: "Requêtes / cartes", num: true, render: (r) => num(r.kind === "discard" ? `${fmt(r.cards)} carte(s), ${fmt(r.copies)} ex.` : r.kind === "tags" ? `${fmt(r.cards)} carte(s)` : r.requests == null ? "—" : fmt(r.requests)) },
    { label: "État", render: (r) => { const [lab, cls] = JOB_STATUS[r.status] || [r.status, ""]; return td([el("span", { class: `pill ${cls}` }, lab), r.message ? el("span", { class: "small muted" }, ` ${r.message}`) : ""]); } },
    { label: "", render: (r) => td(r.status === "queued" ? el("button", { class: "ghost small-btn", onclick: () => cancelJob(r.id) }, "Annuler")
      : ["sent", "started"].includes(r.status) && !r.cancelRequested ? el("button", { class: "ghost small-btn", title: "L'extension s'arrête à sa prochaine visite (≤ 1 min)", onclick: () => cancelJob(r.id) }, "Arrêter") : "") }], jobs);
  const busy = S.some((s) => (s.job && s.job.running) || ["queued", "sent", "started"].includes((jobOf(s.id) || {}).status));
  $("cardsInfo").textContent = busy ? "Demande en cours : les chiffres se mettent à jour chaque minute." : "";
}
async function cancelJob(id) {
  await post("/api/jobs/cancel", { id });
  await loadJobs(); renderColState();
}
// ----------------------------------------------------------------------------- Administration (1.38.0)
let ADMIN = null, adminTimer = null;
async function loadAdmin() {
  try { ADMIN = await (await fetch("/api/admin", { cache: "no-store" })).json(); } catch (_e) { return; }
  if (tab === "admin") drawAdmin();
}
function renderAdmin() {
  loadAdmin();
  clearInterval(adminTimer);
  adminTimer = setInterval(() => { if (tab === "admin" && !document.hidden) loadAdmin(); else clearInterval(adminTimer); }, 15000);
}
// 1.64.0 (revue 23/12) : renvoie true si l'action est faite (« Ajouter le compte » n'efface plus le nom après un refus).
async function adminDo(body, btn) {
  const pin = $("adminPin");
  if (!pwOf(pin)) { $("adminMsg").replaceChildren(el("div", { class: "alert warn" }, "Mot de passe du hub demandé.")); pin.focus(); return false; }
  if (btn) btn.disabled = true;
  const r = await post("/api/admin", { ...body, password: pwOf(pin) });
  if (btn) btn.disabled = false;
  if (r.error) { $("adminMsg").replaceChildren(el("div", { class: "alert bad" }, r.error)); if (r.password) { pin.value = ""; pin.focus(); } return false; }
  $("adminMsg").replaceChildren(el("div", { class: "alert info" }, body.action === "stop" ? "Extinction demandée : faite dès que l'extension donne son accord (≤ 1 min)." : "Fait."));
  loadAdmin();
  return true;
}
// 1.51.0 (demande du 21/12 : « améliorer l'interface de gestion des sessions ») : mode en un menu, rôle de chaque compte,
// résumé, sélection par groupe et actions groupées ; un seul bouton Allumer / Éteindre par ligne.
const aPicked = new Set();
function adminRole(r, A) {
  const buyer = (A.buyers || []).includes(r.id), tr = A.trades && A.trades.config, lab = (x) => (x);
  const out = [];
  if (r.watcher) out.push(["surveille le marché", "Toujours allumé, jamais de grosse lecture"]);
  if (buyer) out.push(["acheteur", "Achat auto : reste toujours allumé"]);
  if (r.recent) out.push(["récent", "Compte de moins de 14 jours : 12 requêtes / min, n'aide pas au pool"]);
  if (tr && tr.assign[r.id]) out.push([`donne à ${lab(tr.assign[r.id])}`, "Échange automatique"]);
  if (tr && Object.values(tr.assign).includes(r.id)) out.push(["receveur", "Échange automatique"]);
  return out;
}
async function adminBulk() {
  const act = $("adminBulkAct").value, A = ADMIN;
  const ids = A.sessions.filter((s) => aPicked.has(s.id)).map((s) => s.id);
  if (!act || !ids.length) { $("adminMsg").replaceChildren(el("div", { class: "alert warn" }, !ids.length ? "Cochez au moins une session." : "Choisissez l'action.")); return; }
  if (!pwOf($("adminPin"))) { $("adminMsg").replaceChildren(el("div", { class: "alert warn" }, "Mot de passe du hub demandé.")); $("adminPin").focus(); return; }
  const btn = $("adminBulkGo"); btn.disabled = true;
  const ok = [], ko = [];
  for (const sid of ids) {
    const s = A.sessions.find((x) => x.id === sid);
    if ((act === "start" && s.running) || (act === "stop" && !s.running) || (act === "od1" && s.onDemand) || (act === "od0" && !s.onDemand)) { ok.push(s.label); continue; }
    const body = act === "od1" || act === "od0" ? { action: "ondemand", sid, value: act === "od1" } : { action: act, sid };
    const r = await post("/api/admin", { ...body, password: pwOf($("adminPin")) });
    if (r.error) { ko.push(`${s.label} : ${r.error}`); if (r.password) { $("adminPin").value = ""; break; } } else ok.push(s.label);   // 1.64.0 : mauvais mot de passe → champ vidé (comme adminDo)
  }
  btn.disabled = false;
  $("adminMsg").replaceChildren(el("div", { class: `alert ${ko.length ? "warn" : "info"}` }, `${ok.length ? `Fait pour ${ok.join(", ")}${act === "stop" ? " (extinction dès l'accord de l'extension, ≤ 1 min)" : ""}.` : ""}`,
    ...ko.map((x) => el("div", { class: "small" }, `Refusé — ${x}`))));
  aPicked.clear(); $("adminBulkAct").value = "";
  loadAdmin();
}
function drawAdmin() {
  const A = ADMIN;
  if (!A || !A.sessions) return;
  pwFill($("adminPin"));
  const S = A.sessions, on = S.filter((s) => s.running).length, od = S.filter((s) => s.onDemand);
  $("adminSum").replaceChildren(el("b", {}, `${S.length} sessions`), ` · ${on} allumée(s) · ${S.length - on} éteinte(s) · ${od.length} à la demande (${od.filter((s) => s.running).length} allumée(s) en ce moment)`);
  const pickAll = (list) => ({ label: el("input", { type: "checkbox", title: "Cocher / décocher toutes", checked: list.length && list.every((s) => aPicked.has(s.id)) || null,
      onclick: (e) => e.stopPropagation(), onchange: (e) => { for (const s of list) e.target.checked ? aPicked.add(s.id) : aPicked.delete(s.id); drawAdmin(); } }),
    render: (r) => el("td", {}, el("input", { type: "checkbox", checked: aPicked.has(r.id) || null, onchange: (e) => { e.target.checked ? aPicked.add(r.id) : aPicked.delete(r.id); drawAdmin(); } })) });
  const fixed = (r) => r.watcher || (A.buyers || []).includes(r.id);
  if (!choosingIn($("adminSessions"))) table("adminSessions", [pickAll(S),
    { label: "Compte", render: (r) => td([el("b", {}, r.label), ...adminRole(r, A).map(([t, tip]) => el("span", { class: "pill", style: "margin-left:6px", title: tip }, t))]), sort: (r) => sortKey(r) },
    { label: "Mode", render: (r) => td(el("select", { disabled: fixed(r) || null, title: fixed(r) ? "Ce compte reste toujours allumé (surveillance du marché ou achat auto)" : "",
        onchange: (e) => adminDo({ action: "ondemand", sid: r.id, value: e.target.value === "od" }, e.target) },
        el("option", { value: "on", selected: !r.onDemand || null }, "toujours allumée"), el("option", { value: "od", selected: r.onDemand || null }, "à la demande"))), sort: (r) => (r.onDemand ? 1 : 0) },
    { label: "État", render: (r) => {
      const tip = r.lastReady ? `Dernière réponse « prête à s'éteindre » : ${r.lastReady.ok ? "oui" : "non — " + r.lastReady.why} (${ago(new Date(r.lastReady.at * 1000).toISOString())})` : "";
      const st = r.running ? (r.stopRequested ? ["s'éteint…", "warn"] : ["allumée", "ok"]) : ["éteinte", "muted"];
      const next = r.onDemand ? (r.wakeAt ? `réveil ${when(r.wakeAt)} — ${r.wakeWhy}` : r.wakeWhy || "") : "";
      return td([el("span", { class: `pill ${st[1]}`, title: tip }, st[0]), next ? el("div", { class: "small muted" }, next) : ""]);
    }, sort: (r) => (r.running ? 1 : 0) },
    { label: "Extension", render: (r) => td(r.bridge ? `${r.bridge.version} · vue ${ago(r.bridge.at)}` : "—", "small"), sort: (r) => (r.bridge && r.bridge.at) || "" },
    { label: "Req./min", num: true, render: (r) => num(r.bridge && r.bridge.rpm != null ? String(r.bridge.rpm) : "—"), sort: (r) => (r.bridge && r.bridge.rpm) ?? -1 },
    { label: "", render: (r) => td(r.running
      ? el("button", { class: "ghost small-btn", disabled: r.stopRequested || r.watcher || null, title: r.watcher ? "Surveille le marché : reste allumée" : "", onclick: (e) => adminDo({ action: "stop", sid: r.id }, e.target) }, "Éteindre")
      : el("button", { class: "ghost small-btn", onclick: (e) => adminDo({ action: "start", sid: r.id }, e.target) }, "Allumer")) },
  ], S);
  const h = A.health, box = $("adminHealth");
  box.replaceChildren();
  const add = (v, lab, bad) => box.append(el("div", {}, el("b", { class: bad ? "bad" : "" }, v), el("span", { class: "muted small" }, lab)));
  add(`${h.memAvailGB} / ${h.memTotalGB} Gio`, "mémoire libre", h.memAvailGB < 4);
  add(h.load.map((x) => x.toFixed(2)).join(" · "), "charge (1, 5, 15 min)");
  add(`${fmt(h.hubMB)} Mo`, "mémoire du hub", h.hubMB > 1500);
  add(h.swapMB ? `${fmt(h.swapMB)} Mo` : "0", "échange (swap) utilisé");
  add(h.ssdGBperDay != null ? `${h.ssdGBperDay} Gio/jour` : "…", `écritures SSD (depuis ${h.ssdSinceMin} min)`);
  const b = h.bridge || {};
  add(b.n1h ? `${b.p50ms} / ${b.p95ms} ms` : "—", `pont : médiane / 95 %${b.slow24h ? ` — ${b.slow24h} réponse(s) > 5 s en 24 h` : ""}`, b.slow24h > 0);
  add(String((A.sync.lastingOpen || []).length), "écarts durables envois / disque", (A.sync.lastingOpen || []).length > 0);
  $("adminPoolX").textContent = A.pool.x;
  if (document.activeElement !== $("adminHelpers")) $("adminHelpers").value = A.pool.helpersMax;
  $("adminPoolInfo").textContent = `${fmt(A.pool.stats.prices)} prix dans le pool commun`;
  $("adminUpdate").textContent = `Extension sur le disque : ${A.update.disk || "?"} — mise à jour ${A.update.auto ? "automatique dès qu'une session est libre" : "manuelle"}.`;
  if (A.swReads) {   // 1.58.0 : essai des lectures sans onglet
    const on = new Set(A.swReads.sids), st = A.swReads.stats || {};
    // 1.60.2 : carte repliable (repliée par défaut), résumé visible une fois repliée
    if (!$("swBox").dataset.init) { $("swBox").dataset.init = "1"; $("swBox").open = store.get("wmr.swOpen", false); $("swBox").addEventListener("toggle", () => store.set("wmr.swOpen", $("swBox").open)); }
    const act = Object.entries(st).filter(([sid, v]) => on.has(sid) && v.on).length;
    $("swSum").textContent = `— ${act}/${on.size} compte(s) actif(s) · ${fmt(sum(Object.values(st), (v) => v.ok || 0))} lecture(s) sans onglet · ${fmt(sum(Object.values(st), (v) => v.fallback || 0))} repli(s)`;
    if ($("swSids").dataset.sig !== JSON.stringify(A.swReads.sids)) {
      $("swSids").dataset.sig = JSON.stringify(A.swReads.sids);
      $("swSids").replaceChildren(...A.sessions.map((s) => el("label", { class: "chip" }, el("input", { type: "checkbox", value: s.id, checked: on.has(s.id) || null }), ` ${s.label}`)));
    }
    table("swTable", [{ label: "Compte", render: (r) => td(el("b", {}, r[0])) }, { label: "Actif", render: (r) => td(r[1].on ? "oui" : r[1].pausedUntil ? `en pause jusqu'à ${new Date(r[1].pausedUntil).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}` : "non", "small") },
      { label: "Lectures sans onglet", num: true, render: (r) => num(fmt(r[1].ok || 0)) }, { label: "Replis sur l'onglet", num: true, render: (r) => num(fmt(r[1].fallback || 0)) },
      { label: "Dernier repli", render: (r) => td(r[1].last || "—", "small muted") }],
      Object.entries(st).filter(([sid, v]) => on.has(sid) || v.ok || v.fallback).map(([sid, v]) => [sid, v]));
  }
  const TR = A.trades;
  if (TR) {
    const c = TR.config, lab = (x) => (x);
    if (document.activeElement !== $("trMin")) $("trMin").value = c.triggerMin;
    if (document.activeElement !== $("trMax")) $("trMax").value = c.triggerMax;
    const nx = TR.next || {}, eg = TR.eligible || {};   // 1.56.0 : cartes étiquetées / seuil tiré de chaque donneur
    $("trGroups").replaceChildren(...(c.groups.length ? c.groups.map((g) => el("div", {}, el("b", {}, `Receveur ${lab(g.receiver)}`), " ← donneurs ",
      ...g.donors.map((d) => el("span", { class: `pill ${(eg[d] || 0) >= (nx[d] || 99) ? "warn" : ""}`, style: "margin-left:4px", title: "cartes étiquetées envoyables / seuil tiré pour le prochain envoi" }, `${lab(d)} : ${eg[d] ?? "?"}/${nx[d] ?? "?"}`))))
      : [el("span", { class: "muted" }, "Aucun groupe : affectez des donneurs à un receveur.")]));
    if (!$("trAssign").childElementCount || $("trAssign").dataset.sig !== JSON.stringify(c.assign)) {   // 1.49.0 : groupes distincts
      $("trAssign").dataset.sig = JSON.stringify(c.assign);
      $("trAssign").replaceChildren(...A.sessions.map((s) => el("label", { class: "chip" }, `${s.label} → `,
        el("select", { "data-donor": s.id }, el("option", { value: "" }, "—"), ...A.sessions.filter((x) => x.id !== s.id).map((x) =>
          el("option", { value: x.id, selected: c.assign[s.id] === x.id || null }, x.label))))));
    }
    $("trWho").replaceChildren(el("option", { value: "all" }, "tous les donneurs"), ...c.donors.map((d) => el("option", { value: d }, `donneur ${lab(d)} → ${lab(c.assign[d])}`)));
    if (document.activeElement !== $("trEnabled")) $("trEnabled").checked = !!c.enabled;
    if (document.activeElement !== $("trIncL")) $("trIncL").checked = !!c.includeL;
    const TS = { planned: ["prévu", "warn"], sent: ["envoyé", "warn"], accepted: ["accepté", "warn"], tagging: ["étiquetage", "warn"], receiving: ["relecture chez le donneur", "warn"], done: ["terminé", "ok"],
      blocked: ["bloqué (nouvel essai)", "bad"], alert: ["⚠ alerte", "bad"], error: ["erreur", "bad"], skipped: ["rien à envoyer", ""] };
    table("trTable", [{ label: "Quand", render: (t) => td(when(new Date(t.at * 1000).toISOString()), "small"), sort: (t) => t.at },
      { label: "Donneur → receveur", render: (t) => td(`${lab(t.donor)} → ${lab(t.receiver)}`) }, { label: "Pourquoi", render: (t) => td(t.why || "", "small muted") },
      { label: "Envoyé", render: (t) => td(`${t.give.length} carte(s)${t.w != null ? ` + ${fmtW(t.w)}` : ""}`, "small") },
      { label: "Reçu", render: (t) => td(`${t.take.length} carte(s)`, "small") },
      { label: "État", render: (t) => { const [x, k] = TS[t.status] || [t.status, ""]; return td([el("span", { class: `pill ${k}` }, x), el("span", { class: "small muted" }, ` ${t.message || ""}`)]); } }],
      TR.items);
  }
  $("soundState").textContent = A.siteSound ? `actuel : ${A.siteSound === "off" ? "coupé" : "actif"} partout` : "jamais réglé depuis le hub";
  $("holidayState").textContent = A.siteHoliday ? `actuel : ${A.siteHoliday === "off" ? "désactivé" : "actif"} partout` : "jamais réglé depuis le hub (actif par défaut du 1er décembre au 6 janvier)";
  $("unsTours").textContent = A.unsellableTours || 5;
  if (!$("polTargets").childElementCount) {   // 1re fois : comptes cochés = numérotés ; réglages = dernière politique envoyée
    const pol = A.sellPolicy || {}, prm = pol.params || {}, t = new Set(pol.targets || A.sessions.filter((s) => !(A.buyers || []).includes(s.id)).map((s) => s.id));
    $("polTargets").replaceChildren(...A.sessions.map((s) => el("label", { class: "chip" }, el("input", { type: "checkbox", value: s.id, checked: t.has(s.id) || null }), ` ${s.label}`)));
    const set = (id, v) => { if (v != null) $(id).value = v; };
    set("polStart", prm.startPct); set("polFloor", prm.floorPct); set("polStep", prm.stepPct); set("polDur", prm.duration); set("polFloorTours", prm.floorTours);
    set("polMinSales", prm.minSales); set("polMult", prm.prudentMult);
    const tb = prm.toursByRarity || {}; set("polTLow", tb.C); set("polTMid", tb.R); set("polTHigh", tb.UR);
    $("polState").textContent = pol.at ? `dernière politique envoyée ${ago(new Date(pol.at * 1000).toISOString())} à ${(pol.targets || []).length} compte(s)` : "";
  }
  const pend = A.pending || [];
  $("addPending").replaceChildren(...pend.map((p) => el("div", { class: "alert warn", style: "margin-top:8px" },
    el("b", {}, `Compte ${p.name} (${p.role === "buyer" ? "acheteur" : "numéroté"}) — en préparation`), el("br"),
    `Session ${p.running ? "ouverte" : "fermée (bouton Allumer quand il apparaîtra, ou raccourci « Chrome " + p.name + " »)"}. Dans sa fenêtre : `,
    el("br"), "1) se connecter au site du jeu ;", el("br"),
    `2) ouvrir chrome://extensions → activer « Mode développeur » → « Charger l'extension non empaquetée » → choisir le dossier ${A.extPath} ;`,
    el("br"), "3) ouvrir une fois l'extension (icône) : elle contacte le hub, le compte apparaît alors dans tous les onglets.")));
  table("adminEvents", [{ label: "Heure", render: (r) => td(when(new Date(r.at * 1000).toISOString()), "small"), sort: (r) => r.at },
    { label: "Compte", render: (r) => td(r.sid) }, { label: "Événement", render: (r) => td(r.what, "small") }], [...A.events].reverse());
}

// 1.51.0 : mot de passe du hub retenu EN MÉMOIRE après une action réussie (jamais enregistré ; oublié au rechargement de la page) :
// les actions suivantes n'ont plus à le redemander.
let HUB_PW = "";
const pwOf = (input) => (input && input.value) || HUB_PW;
function pwFill(input) { if (input && HUB_PW && !input.value) input.value = HUB_PW; }
// 1.64.0 (revue 23/12) : ne rejette plus jamais — hub injoignable (redémarrage…) = { error, network: true } : avant, la
// promesse rejetée laissait des boutons désactivés pour de bon (« Envoi… », Programmer, Appliquer, actions d'Administration).
async function post(url, body) {
  let r;
  try { r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "X-WMR": "1" }, body: JSON.stringify(body) }); }
  catch (e) { return { error: `serveur injoignable (${e.message})`, network: true, detail: e.message }; }
  const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  if (body && body.password) { if (j && j.password) HUB_PW = ""; else if (j && !j.error) HUB_PW = body.password; }
  return j;
}
/** Étape 1 : estimation de la charge (rien n'est demandé). Étape 2 : « Confirmer » envoie la demande. */
async function askJob(kind, thenPrices = false) {
  const S = sel();
  const rar = checked("rank-r");
  const box = $("confirmBox");
  box.hidden = false;
  if ((kind === "prices" || thenPrices) && !rar.length) { box.replaceChildren("Cochez au moins une rareté dans les filtres."); return; }
  box.replaceChildren("Calcul de la charge…");
  for (const b of [$("loadCollection"), $("fillPrices"), $("loadThenPrices")]) b.disabled = true;
  try {
    const r = await fetch(`/api/estimate?kind=${kind}&s=${encodeURIComponent(S.map((s) => s.id).join(","))}&r=${rar.join(",")}`, { cache: "no-store" });
    const e = await r.json();
    if (e.error) { box.replaceChildren(e.error); return; }
    const per = Object.entries(e.perSession).filter(([, v]) => v.requests).map(([sid, v]) => `${sid} : ${fmt(v.requests)}`).join(" · ");
    const dur = (m) => (m < 1 ? "moins d'1 min" : m < 90 ? `≈ ${Math.round(m)} min` : `≈ ${Math.floor(m / 60)} h ${String(Math.round(m % 60)).padStart(2, "0")}`);
    const what = kind === "collection" ? `Charger la collection de ${S.length} compte(s)${thenPrices ? `, puis compléter les prix (${rar.join(", ")}) de chacun dès que sa collection est rechargée` : ""}` : `Compléter les prix (${rar.join(", ")}) de ${S.length} compte(s)`;
    const heavy = e.longestMinutes > 45;
    const nLots = Object.values(e.perSession).reduce((a, v) => a + (v.lots > 1 ? v.lots : 0), 0);
    const left = nLots ? el("div", { class: "small" }, `Grandes demandes découpées en lots de ${fmt(e.priceLot)} cartes, enchaînés automatiquement (aucun clic à refaire).`) : "";
    box.className = `alert ${heavy ? "warn" : "info"}`;
    box.replaceChildren(
      el("div", {}, el("b", {}, what)),
      el("div", { class: "small" }, `${fmt(e.total)} requête(s) au site${kind === "prices" && e.saved ? ` (${fmt(e.saved)} évitée(s) grâce aux prix des autres comptes)` : ""}, durée ${dur(e.overallMinutes)} (compte le plus long : ${dur(e.longestMinutes)}, ${e.parallel} compte(s) à la fois). Estimation sans les nouveaux essais en cas de réponse lente ou de blocage du site.`),
      left,
      per ? el("div", { class: "small muted" }, `Par compte : ${per}`) : el("div", { class: "small muted" }, kind === "prices" ? "Aucune requête au site : les prix connus seront seulement partagés aux comptes qui ne les ont pas." : ""),
      heavy ? el("div", { class: "small" }, "⚠ Demande longue : pensez à décocher les raretés communes (C, PC) si elles ne vous servent pas.") : "",
      el("div", { class: "row", style: "margin-top:8px" },
        el("button", { onclick: (ev) => { ev.currentTarget.disabled = true; sendJob(kind, S.map((s) => s.id), rar, thenPrices); } }, "Confirmer"),
        el("button", { class: "ghost", onclick: () => { box.hidden = true; } }, "Annuler")));
  } catch (err) {
    box.replaceChildren(`Estimation impossible (${err.message})`);
  } finally {
    for (const b of [$("loadCollection"), $("fillPrices"), $("loadThenPrices")]) b.disabled = false;
  }
}
async function sendJob(kind, sids, rar, thenPrices = false) {
  const box = $("confirmBox");
  box.replaceChildren("Envoi…");
  const r = await post("/api/jobs", { kind, sessions: sids, rarities: rar, ...(thenPrices ? { thenPrices: true } : {}) });
  if (r.error) { box.className = "alert bad"; box.replaceChildren(r.error); return; }
  const ok = r.results.filter((x) => x.ok), ko = r.results.filter((x) => !x.ok);
  box.className = `alert ${ko.length ? "warn" : "info"}`;
  box.replaceChildren(
    el("div", {}, `${ok.length} demande(s) enregistrée(s) : chaque extension la prend dans la minute, à son tour.`),
    ...ok.filter((x) => x.message).map((x) => el("div", { class: "small" }, `Compte ${x.session} : ${x.message}`)),
    ...ko.map((x) => el("div", { class: "small" }, `Compte ${x.session} : refusée — ${x.reason}`)),
    el("button", { class: "ghost small-btn", style: "margin-top:6px", onclick: () => { box.hidden = true; } }, "Fermer"));
  await loadJobs(); renderColState();
}
// ---------------------------------------------------------------- actions sur les cartes (défausse, étiquettes)
function updatePickInfo() {
  $("pickedCount").textContent = fmt(picked.size);
  $("filterCount").textContent = fmt(RANK_ALL.length);
}
/** Cartes visées, par compte : {compte: [lignes de collection]} (cochées, ou toutes celles du filtre). */
function targets() {
  const out = {};
  const scope = document.querySelector('input[name="scope"]:checked').value;
  // 1.64.0 (revue 23/12) : comptes encore choisis seulement (comme les cartes cochées) : juste après un changement de comptes,
  // le classement affiché pouvait encore contenir ceux qu'on vient de retirer.
  if (scope === "filter") { for (const r of RANK_ALL) if (selected.has(r.sid)) (out[r.sid] = out[r.sid] || []).push(r); }
  else if (CARDS) {
    for (const [k, sid] of picked) {
      const c = itemById(CARDS.sessions[sid], k.slice(sid.length + 1));
      if (c && selected.has(sid)) (out[sid] = out[sid] || []).push(c);
    }
  }
  return out;
}
const lab = (sid) => (sid);
function rejText(rej) { return Object.entries(rej || {}).map(([k, n]) => `${fmt(n)} ${k}`).join(" · "); }
let actionBusy = false;
async function askAction(kind, action, ctx = null) {
  // ctx (onglet « À surveiller ») : sa propre zone de message, son champ d'étiquette et ses cartes cochées.
  const box = ctx ? ctx.box : $("actionBox");
  box.hidden = false; box.className = "alert info";
  const T = ctx ? ctx.targets() : targets();
  if (!Object.keys(T).length) { box.replaceChildren("Aucune carte visée : cochez des lignes du tableau, ou choisissez « toutes celles du filtre »."); return; }
  let items = {}, tag = null;
  if (kind === "discard") {
    const keep = Math.max(0, Math.floor(Number($("discKeep").value) || 0));
    // Mêmes garde-fous que la défausse de l'extension (planDiscard) avant même l'envoi au serveur.
    for (const [sid, rows] of Object.entries(T)) {
      const acc = CARDS.sessions[sid];
      const plan = planDiscard(rows.map((r) => ({ ...r, tags: r.tags || [] })), { rarities: RAR, excludedTags: acc.excludedTags || [], keep, duplicatesOnly: true, auctions: acc.auctions });
      if (plan.length) items[sid] = plan.map((c) => ({ id: c.id, wanted: c.discard, keep: c.keep }));
    }
    if (!Object.keys(items).length) { box.replaceChildren(`Rien à défausser : les cartes visées n'ont pas plus de ${keep} exemplaire(s), ou sont favorites, en vente, ou portent une étiquette exclue.`); return; }
  } else {
    tag = (ctx ? ctx.tagInput : $("tagName")).value.trim();
    if (!tag) { box.replaceChildren("Écrivez ou choisissez le nom de l'étiquette."); return; }
    for (const [sid, rows] of Object.entries(T)) items[sid] = rows.map((r) => r.id);
  }
  box.replaceChildren("Vérification par le serveur…");
  const body = { kind, items, action, tag };
  const v = await post("/api/jobs", { ...body, dryRun: true });
  if (v.error) { box.className = "alert bad"; box.replaceChildren(v.error); return; }
  const per = Object.entries(v.perSession);
  const lines = per.map(([sid, x]) => el("div", { class: "small" }, el("b", {}, `Compte ${lab(sid)} : `),
    kind === "discard" ? `${fmt(x.cards)} carte(s), ${fmt(x.copies)} exemplaire(s)` : `${fmt(x.cards)} carte(s)`,
    x.rejected && Object.keys(x.rejected).length ? el("span", { class: "muted" }, ` — écartées : ${rejText(x.rejected)}`) : "",
    x.excluded && action === "remove" ? el("span", { class: "pill warn", style: "margin-left:6px" }, "étiquette exclue : ces cartes redeviendront vendables et défaussables") : "",
    x.collectionAgeMin != null && x.collectionAgeMin > 120 ? el("div", { class: "pill warn", style: "margin:2px 0" },
      `⚠ collection chargée il y a ${x.collectionAgeMin >= 1440 ? Math.round(x.collectionAgeMin / 1440) + " j" : Math.round(x.collectionAgeMin / 60) + " h"} : cartes reçues (échanges, enchères) et étiquettes retirées sur le site depuis ne sont pas comptées — « Collection puis prix » d'abord`) : "",
    x.sample && x.sample.length ? el("div", { class: "muted" }, x.sample.join(" · ") + (x.cards > x.sample.length ? " …" : "")) : ""));
  const what = kind === "discard" ? `Défausser définitivement ${fmt(v.copies)} exemplaire(s) de ${fmt(v.total)} carte(s)`
    : `${action === "add" ? "Ajouter" : "Retirer"} l'étiquette « ${tag} » ${action === "add" ? "à" : "de"} ${fmt(v.total)} carte(s)`;
  if (!v.total) { box.className = "alert warn"; box.replaceChildren(el("div", {}, el("b", {}, what)), ...lines, el("div", { class: "small" }, "Rien à faire.")); return; }
  const pin = kind === "discard" || action === "remove" ? el("input", { type: "password", autocomplete: "current-password", placeholder: "mot de passe du hub", style: "width:13em" }) : null;
  pwFill(pin);
  const go = el("button", { onclick: async () => {
    if (actionBusy) return;
    if (pin && !pin.value.trim()) { pin.focus(); return; }
    actionBusy = true; go.disabled = true;
    try {
      const r = await post("/api/jobs", { ...body, password: pin ? pin.value : undefined });
      if (r.network) { box.className = "alert bad"; errLine.textContent = `Serveur injoignable (${r.detail}) : rien n'a été demandé, réessayez.`; go.disabled = false; return; }
      if (r.error) { box.className = "alert bad"; errLine.textContent = r.error; if (r.password) { go.disabled = false; pin.value = ""; pin.focus(); } return; }
      const okR = r.results.filter((x) => x.ok), ko = r.results.filter((x) => !x.ok);
      box.className = `alert ${ko.length ? "warn" : "info"}`;
      box.replaceChildren(el("div", {}, `${okR.length} demande(s) enregistrée(s) : chaque extension la prend dans la minute, à son tour. Suivi dans « Dernières demandes »${ctx ? " (onglet Collections)" : " ci-dessus"}.`),
        ...ko.map((x) => el("div", { class: "small" }, `Compte ${lab(x.session)} : refusée — ${x.reason}`)),
        el("button", { class: "ghost small-btn", style: "margin-top:6px", onclick: () => { box.hidden = true; } }, "Fermer"));
      if (ctx) box.prepend(el("div", { class: "small muted" }, "L'étiquette reste barrée jusqu'à ce que l'extension ait fini (≤ 2 min)."));
      if (kind === "discard") picked.clear();
      await loadJobs();
      if (ctx) ctx.done(); else { renderColState(); updatePickInfo(); }
    } finally { actionBusy = false; }
  } }, kind === "discard" ? "Confirmer la défausse" : "Confirmer");
  const errLine = el("div", { class: "small" });
  box.className = `alert ${kind === "discard" || (action === "remove" && per.some(([, x]) => x.excluded)) ? "warn" : "info"}`;
  box.replaceChildren(el("div", {}, el("b", {}, what)), ...lines,
    kind === "discard" ? el("div", { class: "small" }, "⚠ Irréversible. Chaque extension revérifie les cartes sur sa collection, puis relit sur le site celles dont des exemplaires sont gardés (favori, étiquette exclue ou carte en vente entre-temps : carte gardée). Une carte à défausser entièrement (0 gardé) n'est pas relue : rechargez la collection avant si vous avez modifié des étiquettes directement sur le site.") : "",
    el("div", { class: "row", style: "margin-top:8px" }, pin || "", go, el("button", { class: "ghost", onclick: () => { box.hidden = true; } }, "Annuler")), errLine);
  if (pin && !pin.value) pin.focus(); else go.focus();
}
/** « Recharger l'extension » : version du dossier ; chaque extension ≥ 0.32.0 se recharge seule à son prochain contact. */
async function askReload(all = false) {
  if (!JOBSV) await loadJobs();
  const S = all ? (DATA ? DATA.sessions.filter((s) => !s.error) : []) : sel();
  const box = $(all ? "topBox" : "confirmBox");
  box.hidden = false; box.className = "alert info";
  const disk = JOBSV && JOBSV.reload ? JOBSV.reload.version : "?";
  const old = S.filter((s) => { const b = JOBSV && JOBSV.bridge[s.id]; return b && b.version && b.version !== disk; });
  const tooOld = old.filter((s) => { const v = JOBSV.bridge[s.id].version.split(".").map(Number); return v[0] === 0 && v[1] < 32; });
  box.replaceChildren(
    el("div", {}, el("b", {}, `Recharger l'extension ${disk} dans ${S.length} compte(s) ?`)),
    el("div", { class: "small" }, `${old.length} compte(s) n'ont pas encore cette version. Chaque extension se recharge à son prochain contact (≤ 1 min), sans redémarrer Chrome, et attend d'abord la fin d'une ouverture de paquets, d'une tâche, d'une défausse ou d'une enchère auto proche (60 min au plus).`),
    tooOld.length ? el("div", { class: "small" }, `⚠ Extension trop ancienne pour ce bouton (< 0.32.0) : ${tooOld.map((s) => s.label).join(", ")}. Celles-ci doivent être rechargées une dernière fois à la main.`) : "",
    el("div", { class: "row", style: "margin-top:8px" },
      el("button", { onclick: async (ev) => {
        ev.currentTarget.disabled = true;
        const r = await post("/api/reload", { sessions: S.map((s) => s.id) }).catch((e) => ({ error: e.message }));
        const msg = el("span", {}, r.error ? `Échec : ${r.error}` : `Demandé pour ${r.sessions.length} compte(s) (version ${r.version})…`);
        // 1.64.0 (revue 23/12) : un seul suivi par zone (un 2e « Confirmer » empilait un 2e suivi toutes les 5 s pendant
        // 65 min) ; arrêté quand la zone affiche autre chose ; rien relu tant que la page est cachée.
        clearInterval(box.wmrFollow);
        let follow = null;
        box.replaceChildren(msg, el("button", { class: "ghost small-btn", style: "margin-left:8px", onclick: () => { box.hidden = true; clearInterval(follow); } }, "Fermer"));
        if (r.error) return;
        // Suivi toutes les 5 s : comptes passés à la nouvelle version (vus par le pont), 65 min au plus.
        const t0 = Date.now();
        const tickF = async () => {
          if (!msg.isConnected || Date.now() - t0 > 65 * 60000) { clearInterval(follow); return; }
          if (document.hidden) return;
          await loadJobs(); if (tab === "ranking") renderColState();
          if (!JOBSV) return;
          const done = r.sessions.filter((sid) => (JOBSV.bridge[sid] || {}).version === r.version);
          const wait = r.sessions.filter((sid) => !done.includes(sid)).map((sid) => (sid));
          msg.textContent = done.length === r.sessions.length ? `✓ ${done.length}/${r.sessions.length} extension(s) en version ${r.version} (${Math.round((Date.now() - t0) / 1000)} s).`
            : `${done.length}/${r.sessions.length} en version ${r.version} — en attente : ${wait.join(", ")} (une extension occupée attend d'avoir fini).`;
          if (done.length === r.sessions.length || Date.now() - t0 > 65 * 60000) clearInterval(follow);
        };
        follow = box.wmrFollow = setInterval(tickF, 5000); tickF();
      } }, "Confirmer"),
      el("button", { class: "ghost", onclick: () => { box.hidden = true; } }, "Annuler")));
}
async function renderRanking() {
  renderColState();
  if (!CARDS || CARDS.key !== selKey()) $("rankTable").tBodies[0].replaceChildren();
  await loadJobs();
  await loadCards();
  if (tab !== "ranking" || !CARDS) return;
  renderColState();
  if (rankDirty) { renderTagFilter(); renderRankTable(); }   // rien de recalculé si ni données ni filtres n'ont changé
}
function initRanking() {
  const saved = store.get("wmr.rankR", RANK_DEFAULT);
  $("rarityFilter").replaceChildren(...RAR.slice().reverse().map((r) => el("label", {}, el("input", { type: "checkbox", name: "rank-r", value: r, checked: saved.includes(r) || null,
    onchange: () => { store.set("wmr.rankR", checked("rank-r")); renderRankTable(); } }), el("b", { class: `r-${r}` }, r))));
  let tmr;
  for (const id of ["favFilter", "keep", "dupOnly", "pricedOnly", "untaggedOnly", "sortBy", "noSaleToo", "suspectFilter"]) $(id).addEventListener("change", renderRankTable);
  $("maxValue").addEventListener("input", () => { clearTimeout(tmr); tmr = setTimeout(renderRankTable, 300); });
  $("query").addEventListener("input", () => { clearTimeout(tmr); tmr = setTimeout(renderRankTable, 200); });
  $("loadCollection").addEventListener("click", () => askJob("collection"));
  $("loadThenPrices").addEventListener("click", () => askJob("collection", true));
  $("reloadExt").addEventListener("click", () => askReload(false));
  $("updateAll").addEventListener("click", () => askReload(true));
  $("discardGo").addEventListener("click", () => askAction("discard"));
  $("tagAdd").addEventListener("click", () => askAction("tags", "add"));
  $("tagRemove").addEventListener("click", () => askAction("tags", "remove"));
  $("unpick").addEventListener("click", () => { picked.clear(); renderRankTable(); });
  $("wTagRemove").addEventListener("click", () => wAsk("remove"));
  $("wTagAdd").addEventListener("click", () => wAsk("add"));
  $("tagsPerToggle").addEventListener("click", () => { store.set("wmr.tagsPerOpen", !store.get("wmr.tagsPerOpen", false)); renderTags(); });
  $("wUnpick").addEventListener("click", () => { wPicked.clear(); wSyncPicks(); });
  $("fillPrices").addEventListener("click", () => askJob("prices"));
}

// ---------------------------------------------------------------- rendu général
function renderAlerts() {
  const bad = DATA.sessions.filter((s) => selected.has(s.id) && (s.error || status(s)[0] === "bad"));
  $("alerts").replaceChildren(...bad.map((s) => el("div", { class: "alert bad" }, `Chrome ${s.label} : ${s.error ? "données illisibles (" + s.error + ")" : status(s)[1]}`)));
}
function render() {
  if (!DATA) return;
  renderChips(); renderAlerts();
  if (!selected.size && !NO_PICKER.has(tab)) {
    for (const s of document.querySelectorAll("main section")) s.hidden = true;
    $("alerts").replaceChildren(el("div", { class: "alert info" }, "Choisissez au moins un compte ci-dessus."));
    return;
  }
  for (const s of document.querySelectorAll("main section")) s.hidden = s.id !== `tab-${tab}`;
  // Onglet Alertes déjà affiché (relecture automatique chaque minute) : seulement la partie vivante, la saisie en cours
  // (titre à exclure, recherche) n'est pas effacée (relecture du 19/12).
  if (tab === "alerts" && lastRendered === "alerts") { alertLive(); return; }
  lastRendered = tab;
  ({ ranking: renderRanking, watch: renderWatch, kept: renderKept, alerts: renderAlertsTab, overview: renderOverview, history: renderHistory, pulls: renderPulls, sales: renderSales, tags: renderTags, discard: renderDiscard, journal: renderJournal, admin: renderAdmin })[tab]();
}
let lastRendered = null;
function showTab(t) {
  tab = TITLES[t] ? t : "overview";
  lastRendered = null;
  for (const b of document.querySelectorAll("nav button")) b.classList.toggle("on", b.dataset.tab === tab);
  $("title").textContent = TITLES[tab];
  $("tabDesc").textContent = DESCS[tab] || "";
  $("picker").hidden = NO_PICKER.has(tab);
  if (location.hash !== `#${tab}`) history.replaceState(null, "", `#${tab}`);
  render();
}
// 1.64.0 (revue 23/12) : une réponse plus ancienne qu'une autre déjà reçue (relecture de la minute partie avant
// « Actualiser » ou une fin de demande) n'écrase plus des données plus récentes ; une relecture forcée gagne toujours.
let loadSeq = 0, lastLoadAt = 0;
async function load(force = false) {
  const my = ++loadSeq;
  $("refresh").disabled = true;
  try {
    const r = await fetch(`/api/data${force ? "?refresh=1" : ""}`, { cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const d = await r.json();
    if (my !== loadSeq && !force) return;
    DATA = d; lastLoadAt = Date.now();
    const known = new Set(DATA.sessions.map((s) => s.id));
    const saved = store.get("wmr.sel", null);
    if (!selected.size) selected = new Set(Array.isArray(saved) ? saved.filter((x) => known.has(x)) : [...known]);
    if (saved === null && !selected.size) selected = new Set(known);
    $("version").textContent = DATA.version;
    $("readInfo").textContent = `Données lues à ${when(DATA.generatedAt)} · ${DATA.sessions.length} sessions`;
    render();
  } catch (e) {
    $("readInfo").textContent = `Lecture impossible (${e.message}) — nouvel essai dans 1 min`;
  } finally {
    $("refresh").disabled = false;
  }
}

function init() {
  initRanking();
  const m = $("histMetric");
  for (const [k, [lab]] of Object.entries(METRICS)) m.append(el("option", { value: k }, lab));
  m.value = store.get("wmr.metric", "value");
  $("histMode").value = store.get("wmr.mode", "sum");
  for (const id of ["histMetric", "histMode", "histDays"]) $(id).addEventListener("change", () => { store.set("wmr.metric", m.value); store.set("wmr.mode", $("histMode").value); render(); });
  for (const b of document.querySelectorAll("nav button")) b.addEventListener("click", () => showTab(b.dataset.tab));
  // 1.64.0 (revue 23/12) : téléphone — hauteur du menu collant, pour placer le choix des comptes (collant lui aussi) dessous
  // (suivie par un ResizeObserver : au tout premier rendu le menu n'a pas encore sa hauteur finale)
  const side = document.querySelector("aside.side");
  const navH = () => document.documentElement.style.setProperty("--navh", matchMedia("(max-width: 700px)").matches ? `${side.offsetHeight}px` : "0px");
  window.addEventListener("resize", navH);
  if (window.ResizeObserver) new ResizeObserver(navH).observe(side); else navH();
  $("anDays").addEventListener("change", loadAnalysis);
  $("abGo").addEventListener("click", abAdd);
  $("abMax").addEventListener("keydown", (e) => { if (e.key === "Enter") abAdd(); });
  $("onlyTag").addEventListener("change", (e) => { setOnlyTags(e.target.value ? [e.target.value] : null, e.target.value ? `de l'étiquette « ${e.target.selectedOptions[0].textContent} »` : ""); renderRankTable(); });
  $("adminBulkGo").addEventListener("click", adminBulk);
  $("swSave").addEventListener("click", (e) => adminDo({ action: "swReads", sids: [...document.querySelectorAll("#swSids input:checked")].map((x) => x.value) }, e.target));
  for (const b of document.querySelectorAll("[data-apick]")) b.addEventListener("click", () => {
    const A = ADMIN; if (!A) return;
    const k = b.dataset.apick, buyer = (s) => (A.buyers || []).includes(s.id);
    aPicked.clear();
    for (const s of A.sessions) if (k === "all" || (k === "num" && /^\d+$/.test(s.id)) || (k === "recent" && s.recent) || (k === "buy" && buyer(s)) || (k === "od" && s.onDemand)) aPicked.add(s.id);
    drawAdmin();
  });
  $("trSave").addEventListener("click", (e) => adminDo({ action: "trade", enabled: $("trEnabled").checked, includeL: $("trIncL").checked,
    triggerMin: Math.floor(Number($("trMin").value) || 10), triggerMax: Math.floor(Number($("trMax").value) || 20) }, e.target));
  $("trAssignSave").addEventListener("click", (e) => {
    const assign = {};
    for (const s of document.querySelectorAll("#trAssign select")) if (s.value) assign[s.dataset.donor] = s.value;
    adminDo({ action: "trade", assign }, e.target);
  });
  $("trNow").addEventListener("click", (e) => adminDo({ action: "tradeNow", sid: $("trWho").value }, e.target));
  $("soundOff").addEventListener("click", (e) => adminDo({ action: "siteSound", value: "off" }, e.target));
  $("soundOn").addEventListener("click", (e) => adminDo({ action: "siteSound", value: "on" }, e.target));
  $("holidayOff").addEventListener("click", (e) => adminDo({ action: "siteHoliday", value: "off" }, e.target));   // 1.63.0
  $("holidayOn").addEventListener("click", (e) => adminDo({ action: "siteHoliday", value: "on" }, e.target));
  $("polSend").addEventListener("click", (e) => {
    const v = (id) => Number($(id).value);
    const tl = v("polTLow"), tm = v("polTMid"), th = v("polTHigh");
    adminDo({ action: "sellPolicy", start: $("polStartLoop").checked, targets: [...document.querySelectorAll("#polTargets input:checked")].map((x) => x.value),
      params: { startPct: v("polStart"), floorPct: v("polFloor"), stepPct: v("polStep"), duration: v("polDur"), floorTours: v("polFloorTours"), minSales: v("polMinSales"),
        prudentMult: v("polMult"), toursByRarity: { C: tl, PC: tl, R: tm, SR: tm, UR: th, L: th } } }, e.target);
  });
  $("addBtn").addEventListener("click", (e) => adminDo({ action: "addAccount", name: $("addName").value.trim(), role: $("addRole").value }, e.target).then((ok) => { if (ok) $("addName").value = ""; }));
  $("adminHelpersSave").addEventListener("click", (e) => adminDo({ action: "poolHelpers", value: Number($("adminHelpers").value) }, e.target));
  $("selAll").addEventListener("click", () => { selected = new Set(DATA ? DATA.sessions.map((s) => s.id) : []); saveSel(); render(); });
  $("selNone").addEventListener("click", () => { selected = new Set(); saveSel(); render(); });
  $("refresh").addEventListener("click", () => { CARDS = null; TAGS = null; load(true); });
  let tmr;
  for (const id of ["salesFilter", "logFilter"]) $(id).addEventListener("input", () => { clearTimeout(tmr); tmr = setTimeout(render, 200); });
  for (const id of ["scPeriod", "scRarity", "scDur"]) $(id).addEventListener("change", renderScoreStats);
  // 1.64.0 (revue 23/12) : frappe dans les seuils d'« À surveiller » regroupée (200 ms), comme les autres champs de filtre
  let wTmr;
  for (const id of ["wDays", "wMinW", "wMinScore"]) $(id).addEventListener("input", () => { clearTimeout(wTmr); wTmr = setTimeout(drawWatch, 200); });
  $("wSuspect").addEventListener("change", drawWatch);
  // Masquer étiquetées / légendaires : choix gardé d'une visite à l'autre.
  for (const id of ["wNoTagged", "wNoLeg"]) {
    $(id).checked = !!store.get(`wmr.${id}`, false);
    $(id).addEventListener("change", () => { store.set(`wmr.${id}`, $(id).checked); drawWatch(); });
  }
  for (const id of ["scN", "scGoal"]) $(id).addEventListener("input", renderScoreStats);
  $("logLevel").addEventListener("change", render);
  $("tagsSource").addEventListener("change", render);
  $("tagsKeyword").addEventListener("change", render);
  $("tagsKwCfg").addEventListener("click", openKwPanel);
  loadHubSettings().then(() => { if (tab === "tags") render(); });
  $("tagsFilter").addEventListener("input", () => { clearTimeout(tmr); tmr = setTimeout(render, 200); });
  tab = location.hash.slice(1) || "overview";
  showTab(tab);
  load();
  setInterval(() => { if (!document.hidden) load(); }, 60000);
  // 1.64.0 (revue 23/12) : page revenue au premier plan → données de plus d'1 min relues tout de suite (les minuteries ne
  // relisent rien tant que la page est cachée : jusqu'à 1 min d'anciennes données au retour), suivi de l'Administration
  // relancé (il s'arrêtait page cachée jusqu'à la relecture suivante), ventes trouvées redessinées.
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    if (Date.now() - lastLoadAt > 60000) load();
    else if (tab === "admin") renderAdmin();
    if (tab === "alerts") alertLive();
  });
  initAlerts();
  initKept();
  setInterval(() => { if (!document.hidden) loadHubSettings(); }, 60000);
  // Demande en cours : suivi toutes les 10 s (léger : /api/jobs seulement).
  setInterval(async () => {
    if (document.hidden || !["ranking", "tags"].includes(tab) || !JOBSV || !(JOBSV.jobs.some((j) => ["queued", "sent", "started"].includes(j.status)) || (JOBSV.reload && JOBSV.reload.pending.length))) return;
    await loadJobs(); if (tab === "ranking") renderColState(); else renderRules(sel());
  }, 10000);
}
init();
