// Storage layer: an adapter interface plus the IndexedDB implementation used in v1.
//
// Adapter interface (every method returns a Promise):
//   list()                      -> [{ id, title, kind, group, updated, trashed, pages }]  (no blocks)
//   load(id)                    -> doc | null
//   save(doc)                   -> void   (upsert; also appends a history snapshot when one is due)
//   remove(id)                  -> void   (permanent; also drops the script's history)
//   history(id)                 -> [{ at, doc }]  (newest first)
//   exportAll()                 -> { format: "scriptlibrary/1", exported, docs }
//   importAll(library, { overwrite: false }) -> { added, skipped, replaced, failed }
// Extension used by the editor (optional for other adapters; callers check for it):
//   snapshot(doc)               -> void   (takes a history snapshot now, used when a script is opened)
//
// The sync layer (sync.js) implements the same methods around this store. Its per-script sync
// records live in the "syncmeta" object store here (createMetaStore below), so nothing outside
// this file talks to IndexedDB.

import { validateDoc } from "./model.js";
import { estimatePages } from "./paginate.js";

const DB_NAME = "screenwriter";
const DB_VERSION = 2; // 2 added the syncmeta store; existing stores are kept as they are
const HISTORY_LIMIT = 30;
const SNAPSHOT_INTERVAL_MS = 5 * 60 * 1000;

function req(r) {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction was aborted"));
  });
}

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("This browser does not provide IndexedDB, so scripts cannot be stored."));
      return;
    }
    const r = indexedDB.open(DB_NAME, DB_VERSION);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains("docs")) db.createObjectStore("docs", { keyPath: "id" });
      if (!db.objectStoreNames.contains("index")) db.createObjectStore("index", { keyPath: "id" });
      if (!db.objectStoreNames.contains("history")) {
        const h = db.createObjectStore("history", { keyPath: "key", autoIncrement: true });
        h.createIndex("byDoc", "docId", { unique: false });
      }
      if (!db.objectStoreNames.contains("syncmeta")) db.createObjectStore("syncmeta", { keyPath: "id" });
    };
    r.onsuccess = () => {
      const db = r.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    r.onerror = () => reject(r.error || new Error("Could not open the script database."));
    r.onblocked = () => reject(new Error("The script database is blocked by another open tab. Close other Screenwriter tabs and reload."));
  });
}

function clone(obj) {
  return typeof structuredClone === "function" ? structuredClone(obj) : JSON.parse(JSON.stringify(obj));
}

function pagesOf(doc) {
  try {
    return estimatePages(doc);
  } catch (err) {
    console.error("estimatePages failed", err);
    return 0;
  }
}

function summarize(doc, snapAt) {
  return {
    id: doc.id,
    title: doc.title || "",
    kind: doc.kind || "screenplay",
    group: doc.group || "",
    updated: doc.updated || "",
    trashed: !!doc.trashed,
    pages: pagesOf(doc),
    snapAt: snapAt || 0,
  };
}

function publicSummary(s) {
  const { snapAt, ...rest } = s;
  return rest;
}

// Deletes the oldest snapshots of docId beyond HISTORY_LIMIT, inside an open transaction.
function pruneHistory(historyStore, docId) {
  const keysReq = historyStore.index("byDoc").getAllKeys(docId);
  keysReq.onsuccess = () => {
    const keys = keysReq.result.slice().sort((a, b) => a - b);
    const excess = keys.length - HISTORY_LIMIT;
    for (let i = 0; i < excess; i++) historyStore.delete(keys[i]);
  };
}

function sameContent(a, b) {
  if (!a || !b) return false;
  return (
    a.title === b.title &&
    JSON.stringify(a.titlePage || {}) === JSON.stringify(b.titlePage || {}) &&
    JSON.stringify(a.blocks || []) === JSON.stringify(b.blocks || [])
  );
}

export function createLocalStore() {
  let dbPromise = null;
  const db = () => {
    if (!dbPromise) {
      dbPromise = openDb().catch((err) => {
        dbPromise = null;
        throw err;
      });
    }
    return dbPromise;
  };

  async function list() {
    const d = await db();
    const tx = d.transaction("index", "readonly");
    const all = await req(tx.objectStore("index").getAll());
    return all.map(publicSummary);
  }

  async function load(id) {
    const d = await db();
    const tx = d.transaction("docs", "readonly");
    const doc = await req(tx.objectStore("docs").get(id));
    return doc || null;
  }

  async function save(doc) {
    if (!doc || !doc.id) throw new Error("Cannot save a script without an id.");
    const copy = clone(doc);
    const d = await db();
    const tx = d.transaction(["docs", "index", "history"], "readwrite");
    const done = txDone(tx);
    const docs = tx.objectStore("docs");
    const index = tx.objectStore("index");
    const history = tx.objectStore("history");
    const now = Date.now();
    const prevReq = index.get(copy.id);
    prevReq.onsuccess = () => {
      const prev = prevReq.result;
      const due = !prev || !prev.snapAt || now - prev.snapAt >= SNAPSHOT_INTERVAL_MS;
      docs.put(copy);
      index.put(summarize(copy, due ? now : prev.snapAt));
      if (due) {
        history.add({ docId: copy.id, at: new Date(now).toISOString(), doc: copy });
        pruneHistory(history, copy.id);
      }
    };
    try {
      await done;
    } catch (err) {
      throw new Error(`Could not save "${copy.title || copy.id}": ${err && err.message ? err.message : err}`);
    }
  }

  async function snapshot(doc) {
    if (!doc || !doc.id) return;
    const copy = clone(doc);
    const d = await db();
    const tx = d.transaction(["index", "history"], "readwrite");
    const done = txDone(tx);
    const index = tx.objectStore("index");
    const history = tx.objectStore("history");
    const now = Date.now();
    const keysReq = history.index("byDoc").getAllKeys(copy.id);
    keysReq.onsuccess = () => {
      const keys = keysReq.result.slice().sort((a, b) => a - b);
      const add = () => {
        history.add({ docId: copy.id, at: new Date(now).toISOString(), doc: copy });
        pruneHistory(history, copy.id);
        const sReq = index.get(copy.id);
        sReq.onsuccess = () => {
          const s = sReq.result || summarize(copy, 0);
          s.snapAt = now;
          index.put(s);
        };
      };
      if (!keys.length) return add();
      const lastReq = history.get(keys[keys.length - 1]);
      lastReq.onsuccess = () => {
        const last = lastReq.result;
        if (!last || !sameContent(last.doc, copy)) add();
      };
    };
    await done;
  }

  async function remove(id) {
    const d = await db();
    const tx = d.transaction(["docs", "index", "history"], "readwrite");
    const done = txDone(tx);
    tx.objectStore("docs").delete(id);
    tx.objectStore("index").delete(id);
    const history = tx.objectStore("history");
    const keysReq = history.index("byDoc").getAllKeys(id);
    keysReq.onsuccess = () => {
      for (const k of keysReq.result) history.delete(k);
    };
    await done;
  }

  async function historyOf(id) {
    const d = await db();
    const tx = d.transaction("history", "readonly");
    const rows = await req(tx.objectStore("history").index("byDoc").getAll(id));
    return rows
      .sort((a, b) => b.key - a.key)
      .map((r) => ({ at: r.at, doc: r.doc }));
  }

  async function exportAll() {
    const d = await db();
    const tx = d.transaction("docs", "readonly");
    const docs = await req(tx.objectStore("docs").getAll());
    return { format: "scriptlibrary/1", exported: new Date().toISOString(), docs };
  }

  async function importAll(library, { overwrite = false } = {}) {
    if (!library || library.format !== "scriptlibrary/1" || !Array.isArray(library.docs)) {
      throw new Error('This file is not a Screenwriter library (expected format "scriptlibrary/1" with a docs list).');
    }
    const failed = [];
    const valid = [];
    for (const doc of library.docs) {
      let result;
      try {
        result = validateDoc(doc);
      } catch (err) {
        result = { ok: false, errors: [String(err && err.message ? err.message : err)] };
      }
      if (result && result.ok) valid.push(clone(doc));
      else failed.push({ id: doc && doc.id, title: (doc && doc.title) || "(untitled)", reason: (result && result.errors || []).join("; ") || "invalid document" });
    }
    // Page estimates are computed before the transaction opens, because a transaction
    // closes as soon as it waits on anything that is not an IndexedDB request.
    const summaries = new Map(valid.map((doc) => [doc.id, summarize(doc, 0)]));
    const d = await db();
    const existing = new Set(await req(d.transaction("index", "readonly").objectStore("index").getAllKeys()));
    const counts = { added: 0, skipped: 0, replaced: 0, failed };
    const tx = d.transaction(["docs", "index", "history"], "readwrite");
    const done = txDone(tx);
    const docs = tx.objectStore("docs");
    const index = tx.objectStore("index");
    const history = tx.objectStore("history");
    const nowIso = new Date().toISOString();
    const seen = new Set();
    for (const doc of valid) {
      if (seen.has(doc.id)) {
        counts.skipped++;
        continue;
      }
      seen.add(doc.id);
      if (existing.has(doc.id)) {
        if (!overwrite) {
          counts.skipped++;
          continue;
        }
        // Keep the version being replaced in the script's history, so a replace can be undone.
        const oldReq = docs.get(doc.id);
        oldReq.onsuccess = () => {
          if (oldReq.result) {
            history.add({ docId: doc.id, at: nowIso, doc: oldReq.result });
            pruneHistory(history, doc.id);
          }
          docs.put(doc);
          index.put(summaries.get(doc.id));
        };
        counts.replaced++;
      } else {
        docs.put(doc);
        index.put(summaries.get(doc.id));
        counts.added++;
      }
    }
    await done;
    return counts;
  }

  return { list, load, save, remove, history: historyOf, exportAll, importAll, snapshot };
}

// Sync records, per script id: { id, sha, dirty, deleted } (see sync.js).
export function createMetaStore() {
  let dbPromise = null;
  const db = () => {
    if (!dbPromise) {
      dbPromise = openDb().catch((err) => {
        dbPromise = null;
        throw err;
      });
    }
    return dbPromise;
  };

  async function write(fn) {
    const d = await db();
    const tx = d.transaction("syncmeta", "readwrite");
    const done = txDone(tx);
    fn(tx.objectStore("syncmeta"));
    await done;
  }

  return {
    async all() {
      const d = await db();
      return req(d.transaction("syncmeta", "readonly").objectStore("syncmeta").getAll());
    },
    set: (id, entry) => write((s) => s.put({ id, sha: entry.sha || null, dirty: !!entry.dirty, deleted: !!entry.deleted })),
    delete: (id) => write((s) => s.delete(id)),
    clear: () => write((s) => s.clear()),
  };
}
