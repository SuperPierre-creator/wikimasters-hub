// WikiMasters Assistant — transfert complet d'un compte d'un PC à l'autre (demande du 13/12).
// Fichier JSON local : TOUT chrome.storage.local (réglages, état, enchères auto, ventes, journaux, statistiques,
// caches) + les 3 tables IndexedDB (tirages, prix, descriptions). Seules les données d'exécution propres au
// navigateur d'origine (onglets ouverts, tâche en cours) sont neutralisées à l'import.

export const TRANSFER_APP = "WikiMasters Assistant";
export const TRANSFER_KIND = "transfert";
export const IDB_STORES = ["pulls", "prices", "summaries"];

/** Champs d'exécution de `state` : liés aux onglets / à la tâche en cours du navigateur d'origine. */
export function cleanState(st) {
  if (!st || typeof st !== "object") return st;
  const out = {};
  for (const [k, v] of Object.entries(st)) {
    if (/tab(id)?s?$/i.test(k) || /TabId/i.test(k)) continue;   // snipeTabId, pullsTab… : identifiants d'onglets locaux
    out[k] = v;
  }
  out.running = null;
  out.job = null;
  return out;
}

/** Construit l'objet exporté. storage : tout chrome.storage.local ; tables : { pulls: [...], prices: {...}, summaries: {...} }. */
export function buildTransfer(storage, tables, version, now = new Date()) {
  return { app: TRANSFER_APP, kind: TRANSFER_KIND, format: 1, version, at: now.toISOString(),
           storage: storage || {}, idb: { pulls: tables.pulls || [], prices: tables.prices || {}, summaries: tables.summaries || {} } };
}

/** Vérifie un fichier de transfert et renvoie { storage, idb, summary } prêt à écrire, ou { error }. */
export function readTransfer(obj) {
  // Ancienne « sauvegarde » (bouton retiré en 0.28.1) : sans `kind`, tirages à la racine. Restaurée à part, partiellement.
  if (obj && obj.app === TRANSFER_APP && !obj.kind && obj.storage && Array.isArray(obj.pulls))
    return { legacy: true, error: "Ancienne sauvegarde partielle (sans prix ni enchères auto)." };
  if (!obj || obj.app !== TRANSFER_APP || obj.kind !== TRANSFER_KIND || !obj.storage || typeof obj.storage !== "object" || !obj.idb)
    return { error: "Ce fichier n'est pas un transfert de compte WikiMasters Assistant." };
  if (obj.format !== 1) return { error: `Format de transfert inconnu (${obj.format}) : mettez l'extension à jour.` };
  // Tirages : objets datés, numéro entier positif s'il est présent (sinon la base refuserait l'écriture en cours d'import).
  const pulls = Array.isArray(obj.idb.pulls) ? obj.idb.pulls.filter((r) => r && typeof r === "object" && typeof r.at === "string"
    && (r.seq === undefined || (Number.isInteger(r.seq) && r.seq > 0))) : [];
  const prices = obj.idb.prices && typeof obj.idb.prices === "object" ? obj.idb.prices : {};
  const summaries = obj.idb.summaries && typeof obj.idb.summaries === "object" ? obj.idb.summaries : {};
  const storage = { ...obj.storage };
  if (storage.state) storage.state = cleanState(storage.state);
  const n = (k) => (Array.isArray(storage[k]) ? storage[k].length : 0);
  return { storage, idb: { pulls, prices, summaries },
           summary: { at: obj.at, version: obj.version, keys: Object.keys(storage).length, pulls: pulls.length,
                      prices: Object.keys(prices).length, snipes: n("snipes"), sales: n("salesLog"), log: n("log"), myUserId: storage.myUserId || null } };
}
