// Base locale simulée en mémoire, même interface que extension/lib/db.js (0.77.0, revue 23/12).
// Utilisée par tests/preview.html?memdb=1 dans tests.html : le temps virtuel de Chrome (--virtual-time-budget) n'attend
// pas IndexedDB, les minuteurs du tableau de bord passeraient avant la fin des lectures.
// 0.79.0 : table « collection » (lignes par exemplaire, clé 0 = ligne 0) ; ordre des clés d'IndexedDB (nombres puis chaînes).
const stores = { pulls: new Map(), prices: new Map(), summaries: new Map(), collection: new Map() };
const keyCmp = (a, b) => (typeof a === typeof b ? (a < b ? -1 : a > b ? 1 : 0) : typeof a === "number" ? -1 : 1);
let seq = 0;
const copy = (v) => (v === undefined ? undefined : structuredClone(v));
export function openDb() { return Promise.resolve(null); }
export const db = {
  addPulls: async (recs) => { for (const r of recs) { seq += 1; stores.pulls.set(seq, { ...copy(r), seq }); } },
  allPulls: async () => [...stores.pulls.values()].map(copy),
  pullsSince: async (iso) => [...stores.pulls.values()].filter((p) => p.at >= iso).map(copy),
  countPulls: async () => stores.pulls.size,
  deletePullsBefore: async (iso) => { let n = 0; for (const [k, p] of stores.pulls) if (p.at < iso) { stores.pulls.delete(k); n++; } return n; },
  prunePrices: async (keep) => { let n = 0; for (const k of [...stores.prices.keys()]) if (!keep.has(k)) { stores.prices.delete(k); n++; } return n; },
  clearPulls: async () => { stores.pulls.clear(); },
  putPulls: async (recs) => { for (const r of recs) { const k = r.seq ?? ++seq; seq = Math.max(seq, k); stores.pulls.set(k, copy(r)); } },
  putMany: async (store, entries) => { for (const [k, v] of entries) stores[store].set(k, copy(v)); },
  get: async (store, key) => copy(stores[store].get(key)),
  getMany: async (store, keys) => { const out = {}; for (const k of keys) if (stores[store].has(k)) out[k] = copy(stores[store].get(k)); return out; },
  getAll: async (store) => { const out = {}; for (const [k, v] of stores[store]) out[k] = copy(v); return out; },
  clear: async (store) => { stores[store].clear(); },
  colRows: async () => [...stores.collection.keys()].sort(keyCmp).map((k) => [k, copy(stores.collection.get(k))]),
  colApply: async (plan) => {
    if (plan.clear) stores.collection.clear();
    for (const k of plan.dels) stores.collection.delete(k);
    for (const [k, v] of plan.puts) stores.collection.set(k, copy(v));
    if (plan.meta) stores.collection.set(0, copy(plan.meta));
  },
};
