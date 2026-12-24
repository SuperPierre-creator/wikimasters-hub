// WikiMasters Assistant — base locale IndexedDB (propre à l'extension et au profil Chrome ; rien n'est envoyé ailleurs).
// Contient les données volumineuses, qui ne sont plus réécrites en entier à chaque modification :
//   pulls      : tirages (clé auto, index « at »)
//   prices     : prix par « carte|rareté »
//   summaries  : descriptions longues par carte générique
//   collection : 0.79.0 — la collection, une ligne par exemplaire (format : lib/colstore.js)
// Les petites données (réglages, état, journaux) restent dans chrome.storage.local.
// L'ordre de création fixe le numéro des tables lu par HubMasters (idb_ro.py) : pulls=1, prices=2, summaries=3,
// collection=4 (le hub retrouve aussi le numéro par le nom).

import { COL_META } from "./colstore.js";

const DB_NAME = "wma";
const DB_VERSION = 2;   // 0.79.0 : table « collection » créée à la mise à niveau (aucune autre table touchée)
let dbPromise = null;

export function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const r = indexedDB.open(DB_NAME, DB_VERSION);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains("pulls")) d.createObjectStore("pulls", { keyPath: "seq", autoIncrement: true }).createIndex("at", "at");
        if (!d.objectStoreNames.contains("prices")) d.createObjectStore("prices");
        if (!d.objectStoreNames.contains("summaries")) d.createObjectStore("summaries");
        if (!d.objectStoreNames.contains("collection")) d.createObjectStore("collection");   // 0.79.0 (clés hors ligne)
      };
      r.onsuccess = () => {
        const d = r.result;
        // Connexion fermée (nettoyage des données, Firefox) : la suivante est rouverte (revue tierce du 13/12).
        d.onclose = () => { dbPromise = null; };
        d.onversionchange = () => { d.close(); dbPromise = null; };
        resolve(d);
      };
      r.onerror = () => { dbPromise = null; reject(r.error); };
    });
  }
  return dbPromise;
}

const asPromise = (req) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });

/** Transaction : fn(store) lance les requêtes ; la promesse se résout quand la transaction est validée. */
async function tx(storeName, mode, fn, durability = "relaxed") {
  const d = await openDb();
  return new Promise((resolve, reject) => {
    // 0.52.0 (écritures SSD) : durabilité « relaxed » : pas de synchronisation forcée du disque à chaque transaction
    // (prix, descriptions, tirages) ; une coupure de courant peut perdre les dernières secondes, rien d'autre.
    // 0.79.0 : « strict » pour la migration de la collection (l'ancienne clé n'est retirée qu'après une écriture sûre).
    const t = d.transaction(storeName, mode, { durability });
    let out;
    // 0.79.0 : erreur pendant la préparation (valeur impossible à copier…) → transaction ANNULÉE : avant, les
    // requêtes déjà lancées étaient validées quand même (écriture à moitié faite).
    const fail = (e) => { try { t.abort(); } catch (_e) { /* déjà terminée */ } reject(e); };
    let r;
    try { r = fn(t.objectStore(storeName)); } catch (e) { fail(e); return; }
    Promise.resolve(r).then((v) => { out = v; }, fail);
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export const db = {
  addPulls: (recs) => tx("pulls", "readwrite", (s) => { for (const r of recs) s.add(r); }),
  allPulls: () => tx("pulls", "readonly", (s) => asPromise(s.getAll())),
  /** Tirages depuis une date ISO (index « at » : sans relire tout l'historique). */
  pullsSince: (iso) => tx("pulls", "readonly", (s) => asPromise(s.index("at").getAll(IDBKeyRange.lowerBound(iso)))),
  countPulls: () => tx("pulls", "readonly", (s) => asPromise(s.count())),
  /** 0.55.0 : tirages plus anciens que « iso » supprimés (l'agrégat pullAgg garde les totaux, le hub tout le détail). */
  deletePullsBefore: (iso) => tx("pulls", "readwrite", async (s) => {
    const keys = await asPromise(s.index("at").getAllKeys(IDBKeyRange.upperBound(iso, true)));
    for (const k of keys) s.delete(k);
    return keys.length;
  }),
  /** 0.55.0 : prix gardés = ceux des clés de « keep » (cartes du compte, souhaits…) ; les autres sont supprimés. */
  prunePrices: (keep) => tx("prices", "readwrite", async (s) => {
    const keys = await asPromise(s.getAllKeys());
    let n = 0;
    for (const k of keys) if (!keep.has(k)) { s.delete(k); n++; }
    return n;
  }),
  clearPulls: () => tx("pulls", "readwrite", (s) => s.clear()),
  /** Tirages avec leur numéro d'origine (transfert de compte : copie à l'identique). */
  putPulls: (recs) => tx("pulls", "readwrite", (s) => { for (const r of recs) s.put(r); }),
  /** entries : [[clé, valeur]] */
  putMany: (store, entries) => tx(store, "readwrite", (s) => { for (const [k, v] of entries) s.put(v, k); }),
  get: (store, key) => tx(store, "readonly", (s) => asPromise(s.get(key))),
  /** Plusieurs clés → { clé: valeur } (clés absentes omises). */
  getMany: (store, keys) => tx(store, "readonly", async (s) => {
    const vals = await Promise.all(keys.map((k) => asPromise(s.get(k))));
    const out = {};
    keys.forEach((k, i) => { if (vals[i] !== undefined) out[k] = vals[i]; });
    return out;
  }),
  /** Toute une table → { clé: valeur }. */
  getAll: (store) => tx(store, "readonly", async (s) => {
    const [keys, vals] = await Promise.all([asPromise(s.getAllKeys()), asPromise(s.getAll())]);
    const out = {};
    keys.forEach((k, i) => { out[k] = vals[i]; });
    return out;
  }),
  clear: (store) => tx(store, "readwrite", (s) => s.clear()),
  /** 0.79.0 : toutes les lignes de la table « collection », dans l'ordre des clés : [[clé, valeur]]. */
  colRows: () => tx("collection", "readonly", async (s) => {
    const [keys, vals] = await Promise.all([asPromise(s.getAllKeys()), asPromise(s.getAll())]);
    return keys.map((k, i) => [k, vals[i]]);
  }),
  /** 0.79.0 : écriture de la collection en UNE transaction (plan de lib/colstore.js : vidage, suppressions, lignes, ligne 0). */
  colApply: (plan, strict = false) => tx("collection", "readwrite", (s) => {
    if (plan.clear) s.clear();
    for (const k of plan.dels) s.delete(k);
    for (const [k, v] of plan.puts) s.put(v, k);
    if (plan.meta) s.put(plan.meta, COL_META);
  }, strict ? "strict" : "relaxed"),
};
