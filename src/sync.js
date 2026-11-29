// Sync layer: wraps the local store (the store the UI reads and writes) and keeps it in step
// with a remote (github-remote.js). Local-first: a save is complete when the local write
// succeeds; pushing to the remote happens afterward and can fail and retry without losing work.
//
//   createSyncedStore({ local, remote, meta, now = Date.now, deviceName, ...options })
//     every storage adapter method (delegating to local), plus
//     .syncNow()   -> Promise<summary>   pull then push; passes never overlap
//     .pushNow()   -> Promise<summary>   push only (page hidden, editor closed, page unloading)
//     .status()    -> { state, pending, lastSync, error, progress }
//     .onChange(fn) -> unsubscribe       fn({ status, changedIds, removedIds, conflicts })
//     .stop()                             cancels timers; no further passes start
//
// meta is a small persistent key-value store, per script id: { sha, dirty, deleted }.
//   meta.all() -> [{ id, sha, dirty, deleted }], meta.set(id, entry), meta.delete(id), meta.clear()
// createMemoryMeta() below is the in-memory version; storage.js has the IndexedDB one.
//
// Conflicts are never resolved by overwriting: the remote version keeps the script's id and the
// local version is saved as a new script titled "<title> (conflict copy, <device>, <time>)".

import { newId, validateDoc } from "./model.js";
import { RemoteError } from "./github-remote.js";

const PUSH_INTERVAL_MS = 30 * 1000;
const WRITE_GAP_MS = 1000; // GitHub asks for at least a second between content writes
const MAX_BACKOFF_MS = 5 * 60 * 1000;
const MAX_PUSH_ROUNDS = 3;

function clone(obj) {
  return typeof structuredClone === "function" ? structuredClone(obj) : JSON.parse(JSON.stringify(obj));
}

export function createMemoryMeta() {
  const m = new Map();
  return {
    async all() {
      return [...m].map(([id, e]) => ({ id, ...clone(e) }));
    },
    async set(id, entry) {
      m.set(id, clone(entry));
    },
    async delete(id) {
      m.delete(id);
    },
    async clear() {
      m.clear();
    },
  };
}

// Key-order-insensitive JSON, used to decide whether two versions have the same content.
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v)
      .filter((k) => v[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
}

// Two versions are the same script content when everything but the "updated" time matches.
export function sameDocContent(a, b) {
  if (!a || !b) return false;
  const strip = (d) => {
    const { updated, ...rest } = d;
    return rest;
  };
  return canonical(strip(a)) === canonical(strip(b));
}

function pad(n) {
  return String(n).padStart(2, "0");
}

export function conflictStamp(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function errorInfo(err) {
  if (!err) return null;
  return { kind: err.kind || "other", message: err.message || String(err) };
}

export function createSyncedStore({
  local,
  remote,
  meta,
  now = Date.now,
  deviceName = "this device",
  beforePull = null,
  pushIntervalMs = PUSH_INTERVAL_MS,
  writeGapMs = WRITE_GAP_MS,
  setTimer = (fn, ms) => {
    const t = setTimeout(fn, ms);
    if (t && typeof t.unref === "function") t.unref();
    return t;
  },
  clearTimer = (t) => clearTimeout(t),
} = {}) {
  if (!local || !remote || !meta) throw new Error("createSyncedStore needs local, remote, and meta.");

  const mirror = new Map(); // id -> { sha, dirty, deleted }; the in-memory copy of meta
  const revs = new Map(); // id -> count of completed local writes (this session)
  const replaced = new Map(); // id -> generation; a remote version replaced the local copy since it was last loaded
  const locks = new Map(); // id -> tail of that id's serialized local operations
  const listeners = new Set();
  let replaceGen = 0;
  let persistChain = Promise.resolve();
  let changeSeq = 0;
  let phase = "idle";
  let progress = null;
  let lastSync = null;
  let lastError = null;
  let offline = false;
  let stopped = false; // auth failure: no more passes until reconnected
  let disposed = false;
  let failures = 0;
  let pushTimer = null;
  let retryTimer = null;
  let lastPushAt = 0;
  let lastWriteAt = 0;
  let current = null; // { promise, pull, startSeq }
  let queued = null; // { promise, pull }

  const ready = Promise.resolve()
    .then(() => meta.all())
    .then((rows) => {
      for (const r of rows || []) {
        if (!r || !r.id) continue;
        mirror.set(r.id, { sha: r.sha || null, dirty: !!r.dirty, deleted: !!r.deleted });
      }
    })
    .catch((err) => {
      lastError = { kind: "other", message: `Could not read the sync records on this device: ${err && err.message ? err.message : err}` };
    });

  // ---------- bookkeeping ----------

  function setMeta(id, entry) {
    if (entry) mirror.set(id, { sha: entry.sha || null, dirty: !!entry.dirty, deleted: !!entry.deleted });
    else mirror.delete(id);
    const snapshot = entry ? { sha: entry.sha || null, dirty: !!entry.dirty, deleted: !!entry.deleted } : null;
    persistChain = persistChain
      .then(() => (snapshot ? meta.set(id, snapshot) : meta.delete(id)))
      .catch((err) => {
        lastError = { kind: "other", message: `Could not record sync state on this device: ${err && err.message ? err.message : err}` };
        emitStatus();
      });
    return persistChain;
  }

  function markDirty(id) {
    const e = mirror.get(id);
    return setMeta(id, { sha: e ? e.sha : null, dirty: true, deleted: false });
  }

  function bump(id) {
    revs.set(id, (revs.get(id) || 0) + 1);
  }

  function withLock(id, fn) {
    const prev = locks.get(id) || Promise.resolve();
    const run = prev.then(fn);
    const tail = run.catch(() => {});
    locks.set(id, tail);
    tail.then(() => {
      if (locks.get(id) === tail) locks.delete(id);
    });
    return run;
  }

  function markReplaced(id) {
    replaced.set(id, ++replaceGen);
  }

  function pendingCount() {
    let n = 0;
    for (const e of mirror.values()) if (e.dirty || e.deleted) n++;
    return n;
  }

  function status() {
    const pending = pendingCount();
    let state;
    if (phase === "syncing") state = "syncing";
    else if (stopped || (lastError && lastError.kind !== "network")) state = "error";
    else if (offline) state = "offline";
    else if (pending) state = "pending";
    else state = "synced";
    return { state, pending, lastSync, error: lastError ? { ...lastError } : null, progress: progress ? { ...progress } : null };
  }

  function emit(payload) {
    for (const fn of [...listeners]) {
      try {
        fn(payload);
      } catch (err) {
        console.error("A sync listener failed", err);
      }
    }
  }

  function emitStatus() {
    emit({ status: status(), changedIds: [], removedIds: [], conflicts: [] });
  }

  function makeConflictCopy(localDoc) {
    const copy = clone(localDoc);
    copy.id = newId();
    copy.title = `${localDoc.title || "Untitled"} (conflict copy, ${deviceName}, ${conflictStamp(now())})`;
    return copy;
  }

  // ---------- scheduling ----------

  function schedulePush() {
    if (stopped || disposed || pushTimer) return;
    const delay = Math.max(0, lastPushAt + pushIntervalMs - now());
    pushTimer = setTimer(() => {
      pushTimer = null;
      requestPass(false);
    }, delay);
  }

  function scheduleRetry(ms) {
    if (stopped || disposed) return;
    failures++;
    const delay = ms > 0 ? ms : Math.min(MAX_BACKOFF_MS, 5000 * 2 ** (failures - 1));
    if (retryTimer) clearTimer(retryTimer);
    retryTimer = setTimer(() => {
      retryTimer = null;
      requestPass(true);
    }, delay);
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimer(resolve, ms));
  }

  function startPass(pull, opts) {
    const startSeq = changeSeq;
    const p = ready.then(() => runPass({ pull, opts }));
    current = { promise: p, pull, startSeq };
    p.then(() => {
      if (current && current.promise === p && !queued) current = null;
    });
    return p;
  }

  // At most one pass runs at a time. A request during a pass waits for it and then runs one
  // more pass if anything changed meanwhile (or if it needs a pull the running pass skipped).
  function requestPass(pull, opts = {}) {
    if (disposed) return Promise.resolve(emptySummary({ skipped: "stopped" }));
    if (!current) return startPass(pull, opts);
    if (queued) {
      queued.pull = queued.pull || pull;
      queued.opts = { ...queued.opts, ...opts };
      return queued.promise;
    }
    const cur = current;
    const q = { pull, opts };
    q.promise = cur.promise.then((summary) => {
      queued = null;
      current = null;
      const changed = changeSeq !== cur.startSeq || (q.pull && !cur.pull) || summary.again;
      if (!changed || disposed) return summary;
      return startPass(q.pull, q.opts);
    });
    queued = q;
    return q.promise;
  }

  function emptySummary(extra = {}) {
    return { pulled: 0, pushed: 0, removed: 0, conflicts: [], changedIds: [], removedIds: [], errors: [], again: false, ...extra };
  }

  // ---------- a pass ----------

  async function runPass({ pull, opts }) {
    const summary = emptySummary();
    if (stopped) {
      summary.skipped = "stopped";
      return summary;
    }
    if (pushTimer) {
      clearTimer(pushTimer);
      pushTimer = null;
    }
    phase = "syncing";
    progress = null;
    emitStatus();
    let failure = null;
    try {
      if (pull) {
        if (beforePull) {
          try {
            await beforePull();
          } catch (err) {
            console.error("beforePull failed", err);
          }
        }
        await pullPass(summary);
      }
      for (let round = 0; ; round++) {
        lastPushAt = now();
        const again = await pushPass(summary, opts);
        if (!again) break;
        if (round + 1 >= MAX_PUSH_ROUNDS) {
          summary.again = true;
          break;
        }
        await pullPass(summary);
      }
    } catch (err) {
      failure = err;
    }
    phase = "idle";
    progress = null;
    if (failure) {
      const info = failure instanceof RemoteError ? failure : { kind: "other", message: `Sync failed on this device: ${failure && failure.message ? failure.message : failure}` };
      summary.errors.push({ id: null, error: errorInfo(info) });
      if (info.kind === "auth") {
        stopped = true;
        lastError = errorInfo(info);
        if (retryTimer) clearTimer(retryTimer);
        if (pushTimer) clearTimer(pushTimer);
        retryTimer = pushTimer = null;
      } else if (info.kind === "network") {
        offline = true;
        lastError = errorInfo(info);
        scheduleRetry(0);
      } else {
        offline = false;
        lastError = errorInfo(info);
        scheduleRetry(info.retryAfterMs || 0);
      }
    } else if (summary.errors.length) {
      offline = false;
      lastError = summary.errors[0].error;
      scheduleRetry(0);
    } else {
      offline = false;
      lastError = null;
      failures = 0;
      lastSync = now();
    }
    // A save that landed during the push is still dirty; make sure it goes out.
    if (pendingCount() && !failure && !summary.errors.length) schedulePush();
    emit({ status: status(), changedIds: [...new Set(summary.changedIds)], removedIds: summary.removedIds.slice(), conflicts: summary.conflicts.slice() });
    return summary;
  }

  async function pullPass(summary) {
    progress = { phase: "pull", done: 0, total: 0 };
    emitStatus();
    const files = await remote.listFiles();
    const remoteMap = new Map(files.map((f) => [f.id, f.sha]));
    const localIds = new Set((await local.list()).map((s) => s.id));

    // A missing tree (empty repository, or 404) after this device has synced files there means
    // the repository or the token's access changed, not that every script was deleted; never
    // delete on that basis. A tree that exists but holds no scripts is a real deletion.
    const known = [...mirror.values()].filter((e) => e.sha).length;
    if (files.noTree && known) {
      throw new RemoteError(
        "other",
        `GitHub shows no scripts in the repository, though this device synced ${known} there before. Nothing was deleted here. Check that the repository and token are right.`
      );
    }

    progress.total = files.length;
    for (const { id, sha } of files) {
      const e = mirror.get(id);
      const upToDate = e && e.sha === sha && (localIds.has(id) || e.deleted || e.dirty);
      if (!upToDate) await applyRemote(id, sha, summary);
      progress.done++;
      emitStatus();
    }

    // Files this device knew about that are gone from the remote.
    for (const [id, e] of [...mirror]) {
      if (remoteMap.has(id) || !e.sha) continue;
      await withLock(id, async () => {
        const cur = mirror.get(id);
        if (!cur || !cur.sha || remoteMap.has(id)) return;
        if (cur.deleted) {
          await setMeta(id, null);
          return;
        }
        if (cur.dirty) {
          // Edited here, deleted there: keep the local copy and push it as a new file.
          await setMeta(id, { sha: null, dirty: true, deleted: false });
          return;
        }
        const exists = await local.load(id);
        if (exists) {
          await local.remove(id);
          summary.removedIds.push(id);
          summary.removed++;
        }
        bump(id);
        replaced.delete(id);
        await setMeta(id, null);
      });
    }

    // Local scripts this device has never synced, absent from the remote: push them.
    for (const id of localIds) {
      if (!mirror.has(id) && !remoteMap.has(id)) await setMeta(id, { sha: null, dirty: true, deleted: false });
    }
  }

  async function applyRemote(id, sha, summary) {
    const remoteDoc = await remote.get(sha);
    const v = validateDoc(remoteDoc);
    if (!v.ok || remoteDoc.id !== id) {
      const why = !v.ok ? v.errors.join("; ") : `its id is "${remoteDoc.id}", not "${id}"`;
      summary.errors.push({ id, error: { kind: "other", message: `The GitHub copy of script "${id}" is not a valid script (${why}); it was left alone.` } });
      return;
    }
    await withLock(id, async () => {
      const e = mirror.get(id);
      const localDoc = await local.load(id);
      if (!localDoc) {
        // New on the remote, or changed there after this device deleted it: keep it.
        await local.save(remoteDoc);
        bump(id);
        await setMeta(id, { sha, dirty: false, deleted: false });
        summary.changedIds.push(id);
        summary.pulled++;
        return;
      }
      if (e && e.sha === sha) return;
      if (sameDocContent(localDoc, remoteDoc)) {
        await setMeta(id, { sha, dirty: false, deleted: false });
        return;
      }
      const dirty = !e || e.dirty; // no record yet (first connection) is treated as a local edit
      if (!dirty) {
        await local.save(remoteDoc);
        bump(id);
        markReplaced(id);
        await setMeta(id, { sha, dirty: false, deleted: false });
        summary.changedIds.push(id);
        summary.pulled++;
        return;
      }
      // Conflict: keep both. The local version is saved first, as a new script.
      const copy = makeConflictCopy(localDoc);
      await setMeta(copy.id, { sha: null, dirty: true, deleted: false });
      await local.save(copy);
      bump(copy.id);
      await local.save(remoteDoc);
      bump(id);
      markReplaced(id);
      await setMeta(id, { sha, dirty: false, deleted: false });
      summary.conflicts.push({ id, title: remoteDoc.title || "Untitled", copyId: copy.id, copyTitle: copy.title });
      summary.changedIds.push(id, copy.id);
      summary.pulled++;
    });
  }

  async function pushPass(summary, opts = {}) {
    const work = [...mirror].filter(([, e]) => e.dirty || e.deleted).map(([id]) => id);
    progress = { phase: "push", done: 0, total: work.length };
    emitStatus();
    let again = false;
    const remoteOpts = opts.keepalive ? { keepalive: true } : undefined;
    for (const id of work) {
      const e = mirror.get(id);
      if (!e || !(e.dirty || e.deleted)) {
        progress.done++;
        continue;
      }
      if (writeGapMs > 0 && lastWriteAt) {
        const wait = lastWriteAt + writeGapMs - now();
        if (wait > 0) await sleep(wait);
      }
      try {
        if (e.deleted) {
          if (e.sha) {
            lastWriteAt = now();
            try {
              await remote.del(id, e.sha, remoteOpts);
            } catch (err) {
              if (!(err instanceof RemoteError) || err.kind !== "missing") throw err;
            }
          }
          const cur = mirror.get(id);
          if (cur && cur.deleted) await setMeta(id, null);
          summary.pushed++;
        } else {
          const rev = revs.get(id) || 0;
          const doc = await local.load(id);
          if (!doc) {
            const cur = mirror.get(id);
            if (cur && !cur.deleted && (revs.get(id) || 0) === rev) await setMeta(id, cur.sha ? { ...cur, dirty: false } : null);
          } else {
            lastWriteAt = now();
            const { sha } = await remote.put(doc, e.sha || undefined, remoteOpts);
            const cur = mirror.get(id);
            if (!cur) {
              // Removed here while the upload was in flight: the new file must go too.
              await setMeta(id, { sha, dirty: false, deleted: true });
            } else if (cur.deleted) {
              await setMeta(id, { sha, dirty: false, deleted: true });
            } else {
              const savedMeanwhile = (revs.get(id) || 0) !== rev;
              await setMeta(id, { sha, dirty: savedMeanwhile, deleted: false });
            }
            summary.pushed++;
          }
        }
      } catch (err) {
        if (!(err instanceof RemoteError)) {
          summary.errors.push({ id, error: { kind: "other", message: `Could not prepare "${id}" for upload: ${err && err.message ? err.message : err}` } });
        } else if (err.kind === "conflict") {
          again = true; // stays dirty; the next pull compares the two versions
        } else if (err.kind === "other" || err.kind === "missing") {
          summary.errors.push({ id, error: errorInfo(err) });
        } else {
          throw err; // network, rate, and auth end the pass
        }
      }
      progress.done++;
      emitStatus();
    }
    return again;
  }

  // ---------- the storage adapter interface ----------

  async function list() {
    return local.list();
  }

  async function load(id) {
    const gen = replaced.get(id);
    const doc = await local.load(id);
    if (gen !== undefined && replaced.get(id) === gen) replaced.delete(id);
    return doc;
  }

  async function save(doc) {
    await ready;
    if (!doc || !doc.id) return local.save(doc);
    const id = doc.id;
    let conflict = null;
    await withLock(id, async () => {
      if (replaced.has(id)) {
        // This save comes from a copy loaded before a newer remote version replaced it.
        replaced.delete(id);
        const currentDoc = await local.load(id);
        if (currentDoc && !sameDocContent(currentDoc, doc)) {
          const copy = makeConflictCopy(doc);
          await markDirty(copy.id);
          await local.save(copy);
          bump(copy.id);
          await markDirty(copy.id);
          conflict = { id, title: currentDoc.title || "Untitled", copyId: copy.id, copyTitle: copy.title };
          return;
        }
      }
      // Marked dirty before and after the write: a crash between them leaves it dirty, and a
      // push that finishes in between cannot leave the new content marked clean.
      await markDirty(id);
      await local.save(doc);
      bump(id);
      await markDirty(id);
    });
    changeSeq++;
    if (conflict) {
      emit({ status: status(), changedIds: [conflict.id, conflict.copyId], removedIds: [], conflicts: [conflict] });
    }
    schedulePush();
  }

  async function remove(id) {
    await ready;
    await withLock(id, async () => {
      const e = mirror.get(id);
      if (e && e.sha) await setMeta(id, { sha: e.sha, dirty: false, deleted: true });
      else await setMeta(id, null);
      bump(id);
      replaced.delete(id);
      await local.remove(id);
    });
    changeSeq++;
    schedulePush();
  }

  async function importAll(library, options = {}) {
    await ready;
    const before = new Set((await local.list()).map((s) => s.id));
    const counts = await local.importAll(library, options);
    const after = new Set((await local.list()).map((s) => s.id));
    const ids = new Set();
    for (const d of (library && library.docs) || []) {
      if (!d || !d.id || !after.has(d.id)) continue;
      if (!before.has(d.id) || options.overwrite) ids.add(d.id);
    }
    for (const id of ids) {
      await withLock(id, async () => {
        bump(id);
        await markDirty(id);
      });
    }
    if (ids.size) {
      changeSeq++;
      schedulePush();
    }
    return counts;
  }

  const store = {
    list,
    load,
    save,
    remove,
    history: (id) => local.history(id),
    exportAll: () => local.exportAll(),
    importAll,
    syncNow: () => requestPass(true),
    pushNow: (opts = {}) => requestPass(false, opts),
    status,
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    stop() {
      disposed = true;
      if (pushTimer) clearTimer(pushTimer);
      if (retryTimer) clearTimer(retryTimer);
      pushTimer = retryTimer = null;
      listeners.clear();
    },
    whenIdle: () => (current ? current.promise.then(() => (queued ? queued.promise : null)) : Promise.resolve()),
  };
  if (typeof local.snapshot === "function") store.snapshot = (doc) => local.snapshot(doc);
  return store;
}
