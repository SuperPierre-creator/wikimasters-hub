// WikiMasters Assistant — collection rangée ligne par ligne dans la base locale (0.79.0).
//
// Avant : la clé « collection » de chrome.storage.local (grosse collection : ~13 Mo) était réécrite EN ENTIER à chaque
// écriture (au plus une fois par 20 s depuis 0.77.0), puis compactée par LevelDB : principale source d'écritures disque
// restante de l'extension. Maintenant : table IndexedDB « collection » (lib/db.js), une ligne par exemplaire ; seules
// les lignes changées ou supprimées sont écrites, en une transaction.
//
// Format de la table (lu aussi par HubMasters ≥ 1.66.0, idb_ro.py) :
//   - ligne d'exemplaire : clé « identifiant#n » (chaîne), valeur { o: rang, c: entrée de la collection }.
//     L'identifiant d'exemplaire n'est PAS unique dans la collection (sur une grosse collection, quelques dizaines
//     d'identifiants en double, 23/12) : n = rang de l'occurrence de cet identifiant dans le tableau (0 pour la 1re), aucun exemplaire écrasé.
//   - ligne 0 (clé NUMÉRIQUE : avant toutes les chaînes dans l'ordre d'IndexedDB) : { n: nombre de lignes d'exemplaire
//     (-1 si la collection n'a pas de tableau « items »), top: champs de la collection hors « items » (complete,
//     loadedAt…) }. Table vide = collection jamais chargée.
//   - rang « o » : garde l'ordre du tableau en mémoire (la relecture trie par rang). Les lignes déjà dans l'ordre
//     (plus longue suite croissante) gardent leur rang ; une carte ajoutée en fin reçoit max + 1, une carte insérée
//     un rang intermédiaire ; renumérotation complète seulement si les rangs à virgule sont épuisés (cas extrême).
//
// Sans dépendance à chrome.* ni à IndexedDB : testé dans tests/tests.js (table en mémoire) et tests/idb.html (vraie base).

export const COL_STORE = "collection";
export const COL_META = 0;
const UNREAD = Symbol("collection non lue");

/** Clés des lignes : « identifiant#n », n = rang de l'occurrence de cet identifiant (doublons d'identifiant gardés). */
export function rowKeys(items) {
  const seen = new Map();
  return items.map((c) => {
    const id = String(c && typeof c === "object" ? c.id : c);
    const n = seen.get(id) || 0;
    seen.set(id, n + 1);
    return `${id}#${n}`;
  });
}

/** Indices de la plus longue suite strictement croissante des rangs connus (undefined = ligne nouvelle). */
function longestIncreasing(vals) {
  const tails = [], tailIdx = [], prev = new Array(vals.length).fill(-1);
  for (let i = 0; i < vals.length; i++) {
    const v = vals[i];
    if (typeof v !== "number" || !Number.isFinite(v)) continue;
    let lo = 0, hi = tails.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (tails[m] < v) lo = m + 1; else hi = m; }
    tails[lo] = v; tailIdx[lo] = i; prev[i] = lo > 0 ? tailIdx[lo - 1] : -1;
  }
  const keep = new Array(vals.length).fill(false);
  for (let i = tails.length ? tailIdx[tails.length - 1] : -1; i >= 0; i = prev[i]) keep[i] = true;
  return keep;
}

/** Rangs strictement croissants pour les clés (dans l'ordre du tableau), en gardant le plus possible les anciens. */
export function planRanks(keys, prev) {
  const n = keys.length;
  const old = keys.map((k) => { const r = prev.get(k); return r ? r.o : undefined; });
  const keep = longestIncreasing(old);
  const ranks = new Array(n);
  for (let i = 0; i < n;) {
    if (keep[i]) { ranks[i] = old[i]; i++; continue; }
    let j = i;
    while (j < n && !keep[j]) j++;
    const lo = i > 0 ? ranks[i - 1] : null, hi = j < n ? old[j] : null, k = j - i;
    for (let t = 0; t < k; t++) {
      ranks[i + t] = lo == null && hi == null ? t : lo == null ? hi - (k - t) : hi == null ? lo + 1 + t : lo + ((hi - lo) * (t + 1)) / (k + 1);
    }
    i = j;
  }
  for (let t = 0; t < n; t++) if (!Number.isFinite(ranks[t]) || (t > 0 && !(ranks[t] > ranks[t - 1]))) return keys.map((_k, x) => x);   // rangs épuisés : renumérotation
  return ranks;
}

const sameJson = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);
/** Texte canonique d'une collection : champs du haut triés (la relecture les remet avant « items »), cartes dans l'ordre. */
export function colText(col) {
  if (col == null || typeof col !== "object") return JSON.stringify(col === undefined ? null : col);
  const top = Object.keys(col).filter((k) => k !== "items").sort().map((k) => [k, col[k]]);
  return JSON.stringify([top, "items" in col ? col.items : "-"]);
}
/** Même collection (relecture de la table comparée à l'original) ? */
export function sameCollection(a, b) { return colText(a) === colText(b); }

/**
 * Écriture à faire pour passer de la dernière version écrite (prev : Map clé → { o, c } ; prevMeta : texte JSON de la
 * ligne 0, null si absente) à la collection col. Les entrées ne sont jamais modifiées sur place (règle du service
 * worker) : même objet = ligne inchangée ; objet différent = comparé en texte (rechargement complet : nouveaux objets,
 * mêmes valeurs → rien d'écrit).
 * @returns { clear, puts: [[clé, ligne]], dels: [clé], meta (null = inchangée), metaJson, next (Map), empty }
 */
export function planColWrite(col, prev, prevMeta) {
  if (col == null) {
    const empty = !prev.size && prevMeta == null;
    return { clear: !empty, puts: [], dels: [], meta: null, metaJson: null, next: new Map(), empty };
  }
  const items = Array.isArray(col.items) ? col.items : null;
  const list = items || [];
  const top = { ...col };
  delete top.items;
  const keys = rowKeys(list);
  const ranks = planRanks(keys, prev);
  const next = new Map(), puts = [];
  for (let i = 0; i < list.length; i++) {
    const k = keys[i], c = list[i], o = ranks[i], p = prev.get(k);
    if (p && p.o === o && (p.c === c || sameJson(p.c, c))) { next.set(k, p.c === c ? p : { o, c }); continue; }
    const row = { o, c };
    puts.push([k, row]);
    next.set(k, row);
  }
  const dels = [];
  for (const k of prev.keys()) if (!next.has(k)) dels.push(k);
  const meta = { n: items ? list.length : -1, top };
  const metaJson = JSON.stringify(meta);
  const same = metaJson === prevMeta;
  return { clear: false, puts, dels, meta: same ? null : meta, metaJson, next, empty: same && !puts.length && !dels.length };
}

/** Empreinte (2 × 32 bits, FNV-1a et djb2) d'un texte : comparaison d'une carte avec la version déjà acceptée par le hub
 * quand seule cette empreinte est connue (après un réveil du service worker). */
export function textHash(s) {
  let a = 0x811c9dc5, b = 5381;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    a = Math.imul(a ^ ch, 0x01000193);
    b = (Math.imul(b, 33) + ch) | 0;
  }
  return (a >>> 0).toString(36) + "." + (b >>> 0).toString(36);
}

/**
 * 0.80.0 : collection envoyée au hub PAR DIFFÉRENCES (HubMasters ≥ 1.67.0) — mêmes lignes que la table (clé
 * « identifiant#n », { o: rang, c: carte }), comparées à la dernière version ACCEPTÉE par le hub (et non à la table).
 * sent = { rev, map: clé → { o, c?, h }, metaJson } ou null (tout envoyer : base null = remplacement complet). Une ligne
 * peut n'avoir que son empreinte h (version relue après un réveil du service worker, voir colSentText) : la carte est
 * alors comparée par empreinte de son texte JSON. Rend { body, commit } : body = { base, rev, puts, dels, meta } (meta
 * null = inchangée ; none = pas de collection), commit = version à garder si le hub accepte (sinon sent reste valable).
 */
export function planColSync(col, sent, rev) {
  if (col == null) return { body: { base: null, rev, puts: [], dels: [], meta: null, none: true }, commit: { rev, map: new Map(), metaJson: null } };
  const prev = sent ? sent.map : new Map();
  const items = Array.isArray(col.items) ? col.items : null;
  const list = items || [];
  const top = { ...col };
  delete top.items;
  const keys = rowKeys(list);
  const ranks = planRanks(keys, prev);
  const next = new Map(), puts = [];
  for (let i = 0; i < list.length; i++) {
    const k = keys[i], c = list[i], o = ranks[i], p = prev.get(k);
    if (p && p.o === o) {
      if (p.c !== undefined && p.c === c) { next.set(k, p); continue; }   // même objet : inchangée (jamais modifiée sur place)
      const txt = JSON.stringify(c === undefined ? null : c), h = textHash(txt);
      if (p.h === h) { next.set(k, { o, c, h }); continue; }
      puts.push([k, { o, c }]);
      next.set(k, { o, c, h });
      continue;
    }
    puts.push([k, { o, c }]);
    next.set(k, { o, c, h: textHash(JSON.stringify(c === undefined ? null : c)) });
  }
  const dels = [];
  for (const k of prev.keys()) if (!next.has(k)) dels.push(k);
  const meta = { n: items ? list.length : -1, top };
  const metaJson = JSON.stringify(meta);
  return { body: { base: sent ? sent.rev : null, rev, puts, dels, meta: sent && metaJson === sent.metaJson ? null : meta }, commit: { rev, map: next, metaJson } };
}

/** 0.80.0 : version acceptée par le hub mise en texte compact (rev, méta, puis « clé\trang\tempreinte » par ligne) pour
 * chrome.storage.session (gros compte : ~1,7 Mo, en mémoire seulement), et relue au réveil du service worker (sans les cartes). */
export function colSentText(sent) {
  if (!sent) return null;
  const lines = [sent.rev, sent.metaJson == null ? "" : sent.metaJson];
  for (const [k, r] of sent.map) lines.push(`${k}\t${r.o}\t${r.h}`);
  return lines.join("\n");
}
export function colSentParse(text) {
  if (typeof text !== "string" || !text) return null;
  const lines = text.split("\n");
  const map = new Map();
  for (let i = 2; i < lines.length; i++) {
    const [k, o, h] = lines[i].split("\t");
    const n = Number(o);
    if (!k || !h || !Number.isFinite(n)) return null;   // texte abîmé : tout renvoyer
    map.set(k, { o: n, h });
  }
  return { rev: lines[0], metaJson: lines[1] === "" ? null : lines[1], map };
}

/** Écriture complète (migration, import) : table vidée puis toutes les lignes. */
export function planColFull(col) {
  const p = planColWrite(col, new Map(), null);
  return { ...p, clear: true, empty: false };
}

/**
 * Lignes lues (dans l'ordre des clés : [[clé, valeur]]) → { col, map, metaJson, bad }. col = undefined si la table
 * est vide (collection jamais chargée). map : clé → ligne (mêmes objets que col.items, pour la comparaison suivante).
 * bad : nombre de lignes différent de celui noté dans la ligne 0 (ne doit jamais arriver : écritures en une transaction).
 */
export function collectionFromRows(entries) {
  let meta = null;
  const rows = [];
  for (const [k, v] of entries) {
    if (k === COL_META) meta = v;
    else if (typeof k === "string" && v && typeof v === "object" && typeof v.o === "number") rows.push([k, v]);
  }
  const map = new Map(rows);
  if (!meta && !rows.length) return { col: undefined, map, metaJson: null, bad: false };
  rows.sort((a, b) => a[1].o - b[1].o || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const top = meta && meta.top && typeof meta.top === "object" ? meta.top : {};
  const col = meta && meta.n === -1 && !rows.length ? { ...top } : { ...top, items: rows.map((r) => r[1].c) };
  const n = meta ? meta.n : null;
  return { col, map, metaJson: meta ? JSON.stringify(meta) : null, bad: !meta || (n !== -1 && n !== rows.length) || (n === -1 && rows.length > 0) };
}

/**
 * Collection du service worker : copie en mémoire (lue par tout le service worker), écriture différée (au plus une fois
 * par delayMs) des seules lignes changées, migration depuis chrome.storage.local.
 * deps :
 *   table    : { rows(): Promise<[clé, valeur][]>, apply(plan, strict): Promise } (une transaction par appel)
 *   storage  : { getOld(): Promise<valeur|undefined>, removeOld(): Promise, setRev(): Promise } (chrome.storage.local)
 *   importing: () => booléen (import d'un transfert en cours : plus aucune écriture)
 *   log      : (niveau, message) => void
 *   delayMs, setTimer, clearTimer
 */
export function createColStore(deps) {
  const { table, storage, importing = () => false, log = () => {}, delayMs = 20000 } = deps;
  const setTimer = deps.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer || ((t) => clearTimeout(t));
  let mem = UNREAD;               // copie en mémoire (dernière valeur, écrite ou non)
  let pending = false, timer = null, writing = null;
  let disk = null, diskMeta = null; // dernière version écrite dans la table (null : pas encore relue par ce service worker)
  let loading = null, revDue = false;
  let warned = false, migrateFailAt = -Infinity;
  const MIGRATE_RETRY_MS = 10 * 60000;

  /** Table relue (et migration faite si la collection est encore dans chrome.storage.local). Rend la collection écrite. */
  function load() {
    if (disk) return Promise.resolve(UNREAD);
    return loading || (loading = loadNow().finally(() => { loading = null; }));
  }
  async function loadNow() {
    const old = await storage.getOld();
    if (old !== undefined) {
      // Avant 0.79.0 (ou migration coupée) : la clé de chrome.storage.local fait foi. Table réécrite EN ENTIER (vidée puis
      // remplie, une transaction : jamais à moitié, jamais de doublon), relue et comparée, puis seulement la clé retirée.
      // Coupure à n'importe quel moment → la clé est toujours là → tout est refait au démarrage suivant.
      if (importing()) throw new Error("import en cours");
      // Échec récent : pas de nouvel essai avant 10 min (sinon toute la collection réécrite à chaque écriture différée)
      if (Date.now() - migrateFailAt < MIGRATE_RETRY_MS) throw new Error("migration de la collection remise à plus tard");
      const src = old === null ? undefined : old;
      let back;
      try {
        await table.apply(planColFull(src), true);
        back = collectionFromRows(await table.rows());
        if (!sameCollection(back.col, src) || (src !== undefined && back.bad))
          throw new Error("relecture différente de l'original");
        await storage.removeOld();   // 0.79.1 (relecture) : un échec ici aussi attend 10 min (avant : migration refaite toutes les 20 s)
      } catch (e) {
        migrateFailAt = Date.now();
        log("warn", `Collection : rangement dans la base locale impossible (${(e && e.message) || e}) — ancienne copie gardée, nouvel essai dans 10 min`);
        throw e;
      }
      disk = back.map; diskMeta = back.metaJson;
      const n = back.col && Array.isArray(back.col.items) ? back.col.items.length : 0;
      log("info", `Collection rangée dans la base locale (${n} carte(s), une ligne par carte) : seules les cartes changées seront réécrites`);
      return back.col;
    }
    const r = collectionFromRows(await table.rows());
    if (r.bad) log("warn", "Collection : base locale incohérente (nombre de lignes) — elle sera réécrite à la prochaine écriture");
    disk = r.map; diskMeta = r.bad ? "?" : r.metaJson;   // incohérente : ligne 0 réécrite à la prochaine écriture
    return r.col;
  }

  async function read() {
    if (mem !== UNREAD) return mem;
    try {
      const v = await load();   // UNREAD : table déjà relue par une écriture (mem est alors rempli)
      if (v !== UNREAD && mem === UNREAD) mem = v;   // une écriture faite pendant la lecture garde la priorité
      return mem === UNREAD ? undefined : mem;
    } catch (e) {
      // Base illisible ou migration impossible : ancienne clé de chrome.storage.local si elle existe encore (gardée en
      // mémoire ; la migration est retentée à la prochaine écriture) ; sinon rien n'est gardé (nouvel essai au prochain appel).
      if (!warned) { warned = true; log("warn", `Collection : lecture de la base locale impossible (${(e && e.message) || e})`); }
      if (mem !== UNREAD) return mem;
      const old = await storage.getOld().catch(() => undefined);
      if (old !== undefined && mem === UNREAD) mem = old;
      return mem === UNREAD ? old : mem;
    }
  }

  function schedule() { if (!timer) timer = setTimer(() => { timer = null; return flush().catch(() => {}); }, delayMs); }

  function set(v) {
    mem = v;
    pending = true;
    schedule();
  }

  async function writeNow() {
    await load();
    const snap = mem;   // valeur écrite (une écriture faite pendant celle-ci repart à la suivante : pending)
    const plan = planColWrite(snap, disk, diskMeta);
    if (!plan.empty) {
      await table.apply(plan, false);
      disk = plan.next; diskMeta = plan.metaJson;
      revDue = true;
    }
    // « colRev » (petite clé de chrome.storage.local) : signale le changement aux onglets du site et au tableau de bord,
    // qui relisent alors la collection (message au service worker / lecture de la table).
    if (revDue) { await storage.setRev(); revDue = false; }
    return plan;
  }

  /** Écrit tout de suite la collection en attente (sans effet s'il n'y en a pas, ou pendant un import). */
  async function flush() {
    if (timer) { clearTimer(timer); timer = null; }
    // Écriture déjà partie (minuteur, autre appelant) → attendue (stopReadiness ne répond « prête » qu'après l'écriture).
    while (writing) await writing.catch(() => {});
    if (!pending || importing() || mem === UNREAD) return;
    pending = false;
    const w = writeNow().finally(() => { if (writing === w) writing = null; });
    writing = w;
    try { await w; } catch (e) {   // nouvel essai plus tard ; la copie en mémoire reste la bonne
      pending = true;
      schedule();
      throw e;
    }
  }

  return {
    read, set, flush, load,
    /** Import : écriture différée abandonnée. */
    cancel() { pending = false; if (timer) { clearTimer(timer); timer = null; } },
    /** Attend la fin de l'écriture ou de la relecture en cours (import). */
    async idle() { while (writing || loading) { await (writing || loading).catch(() => {}); } },
    /** Import : la table va être remplacée par le tableau de bord → dernière version écrite oubliée (relue avant toute écriture). */
    forget() { disk = null; diskMeta = null; },
    isPending: () => pending,
    hasTimer: () => !!timer,
    isWriting: () => !!writing,
    /** Copie réduite pour les onglets du site (content.js) : [id, cardId, titre, rareté, étiquettes, favori, nombre, brillante]. */
    async lite() {
      const col = await read();
      return ((col && col.items) || []).filter((c) => c && c.title).map((c) => [c.id, c.cardId, c.title, c.rarity, Array.isArray(c.tags) ? c.tags : [], !!c.starred, c.count || 1, !!c.shiny]);
    },
  };
}
