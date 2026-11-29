// Wiring: the banner, in-page dialogs, downloads, hash routing, GitHub sync, and
// service-worker registration.

import { createLocalStore, createMetaStore } from "./storage.js";
import { mountEditor } from "./editor.js";
import { mountLibrary } from "./library.js";
import { createGitHubRemote } from "./github-remote.js";
import { createSyncedStore } from "./sync.js";
import { createIndicator, openSyncDialog, loadSettings, saveSettings } from "./sync-ui.js";

window.__screenwriterBooted = true;

// ---------- banner ----------

const bannerEl = document.getElementById("banner");

// Banners are fixed to the top of the window. Publishing their height lets the page, the editor
// toolbar, and the scene navigator sit below them, so a banner never hides a control.
if (typeof ResizeObserver === "function") {
  new ResizeObserver(() => {
    document.documentElement.style.setProperty("--banner-h", `${bannerEl.offsetHeight}px`);
  }).observe(bannerEl);
}

function banner(message, level = "error") {
  const item = document.createElement("div");
  item.className = `banner-item ${level}`;
  item.setAttribute("role", level === "error" ? "alert" : "status");
  const text = document.createElement("span");
  text.className = "banner-text";
  text.textContent = message;
  const close = document.createElement("button");
  close.type = "button";
  close.className = "banner-close";
  close.setAttribute("aria-label", "Dismiss");
  close.textContent = "×";
  close.addEventListener("click", () => item.remove());
  item.append(text, close);
  bannerEl.appendChild(item);
  // Errors and warnings stay until dismissed; information fades after a few seconds.
  if (level === "info") setTimeout(() => item.remove(), 6000);
  if (level === "error") console.error(message);
}

window.addEventListener("error", (e) => {
  banner(`Unexpected error: ${e.message || e.error || "unknown"}`, "error");
});
window.addEventListener("unhandledrejection", (e) => {
  const r = e.reason;
  banner(`Unexpected error: ${r && r.message ? r.message : r}`, "error");
});

// ---------- dialogs (never window.alert, confirm, or prompt) ----------

function dialog({ title, body, buttons }) {
  return new Promise((resolve) => {
    const dlg = document.createElement("dialog");
    dlg.className = "dlg";
    const form = document.createElement("form");
    form.method = "dialog";
    const h = document.createElement("h2");
    h.textContent = title;
    const content = document.createElement("div");
    content.className = "dlg-body";
    let finished = false;
    const finish = (value) => {
      if (finished) return;
      finished = true;
      dlg.close();
      dlg.remove();
      resolve(value);
    };
    if (typeof body === "function") content.appendChild(body(finish));
    else if (typeof body === "string") content.textContent = body;
    else if (body) content.appendChild(body);
    const row = document.createElement("div");
    row.className = "dlg-buttons";
    let primary = null;
    for (const b of buttons) {
      const btn = document.createElement("button");
      btn.type = b.primary ? "submit" : "button";
      btn.className = `btn${b.primary ? " primary" : ""}${b.danger ? " danger" : ""}`;
      btn.textContent = b.label;
      const value = () => (typeof b.value === "function" ? b.value() : b.value);
      if (b.primary) primary = value;
      else btn.addEventListener("click", () => finish(value()));
      row.appendChild(btn);
    }
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      finish(primary ? primary() : null);
    });
    dlg.addEventListener("cancel", (e) => {
      e.preventDefault();
      finish(null);
    });
    form.append(h, content, row);
    dlg.appendChild(form);
    document.body.appendChild(dlg);
    dlg.showModal();
    const first = content.querySelector("input, textarea, select");
    if (first) {
      first.focus();
      if (first.select) first.select();
    } else {
      const p = row.querySelector(".primary") || row.lastElementChild;
      if (p) p.focus();
    }
  });
}

async function confirmDialog({ title, message, confirmLabel = "OK", danger = false }) {
  const v = await dialog({
    title,
    body: message,
    buttons: [
      { label: "Cancel", value: false },
      { label: confirmLabel, value: true, primary: true, danger },
    ],
  });
  return v === true;
}

function promptDialog({ title, label, value = "", confirmLabel = "OK" }) {
  const wrap = document.createElement("label");
  wrap.className = "form-grid";
  wrap.textContent = label;
  const input = document.createElement("input");
  input.type = "text";
  input.value = value;
  wrap.appendChild(input);
  return dialog({
    title,
    body: wrap,
    buttons: [
      { label: "Cancel", value: null },
      { label: confirmLabel, primary: true, value: () => input.value },
    ],
  });
}

function download(filename, data, mime) {
  const blob = new Blob([data], { type: mime || "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

const ui = { banner, dialog, confirm: confirmDialog, prompt: promptDialog, download };

// ---------- app ----------

// The app always receives this one store. It forwards to the synced store when a token is
// configured on this device, and to the plain local store otherwise.
const local = createLocalStore();
const syncMeta = createMetaStore();
let synced = null;
const active = () => synced || local;
const store = {
  list: () => active().list(),
  load: (id) => active().load(id),
  save: (doc) => active().save(doc),
  remove: (id) => active().remove(id),
  history: (id) => active().history(id),
  exportAll: () => active().exportAll(),
  importAll: (lib, opts) => active().importAll(lib, opts),
  snapshot: (doc) => active().snapshot(doc),
};

const libraryView = document.getElementById("view-library");
const editorView = document.getElementById("view-editor");
const library = mountLibrary(libraryView, { store, ui });
const editor = mountEditor(editorView, { store, ui });

// ---------- sync ----------

let settings = loadSettings();
const libIndicator = createIndicator({ onClick: () => showSyncDialog() });
const edIndicator = createIndicator();
libraryView.querySelector(".lib-top").appendChild(libIndicator.el);
editorView.querySelector(".ed-toolbar").insertBefore(edIndicator.el, editorView.querySelector(".ed-status"));
const shownErrors = new Set();
const statusListeners = new Set(); // the open Sync dialog, across connect and disconnect

function syncStatus() {
  return synced ? synced.status() : { state: "off", pending: 0, lastSync: null, error: null };
}

function updateIndicators() {
  const st = syncStatus();
  libIndicator.update(st);
  edIndicator.update(st);
  for (const fn of [...statusListeners]) fn(st);
}

function remoteKey(s) {
  return `${s.owner}/${s.repo}#${s.branch || "main"}`;
}

function startSync(s) {
  const remote = createGitHubRemote({ owner: s.owner, repo: s.repo, branch: s.branch, token: s.token });
  const next = createSyncedStore({ local, remote, meta: syncMeta, deviceName: s.deviceName, beforePull: () => editor.flush() });
  next.onChange(onSyncEvent);
  synced = next;
  updateIndicators();
  return next;
}

function stopSync() {
  if (synced) synced.stop();
  synced = null;
  updateIndicators();
}

async function onSyncEvent(e) {
  updateIndicators();
  const st = e.status;
  if (st.error && st.state === "error" && !shownErrors.has(st.error.message)) {
    shownErrors.add(st.error.message);
    if (st.error.kind === "auth") {
      ui.banner(`GitHub sync stopped: the token needs replacing. Open Sync in the library to paste a new one. Your scripts are still saved on this device.\n${st.error.message}`, "error");
    } else if (st.error.kind !== "rate") {
      ui.banner(`Sync problem: ${st.error.message} Your scripts are still saved on this device, and syncing will retry.`, "warn");
    }
  }
  if (!st.error) shownErrors.clear();
  for (const c of e.conflicts || []) {
    ui.banner(
      `"${c.title}" was changed on this device and on another device. Both versions are kept: the other device's version is "${c.title}", and this device's version is now "${c.copyTitle}".`,
      "warn"
    );
  }
  const changed = e.changedIds || [];
  const removed = e.removedIds || [];
  if (!changed.length && !removed.length) return;
  if (!libraryView.hidden) library.refresh();
  const open = editor.doc;
  if (!open) return;
  if (removed.includes(open.id)) {
    if (editor.dirty) {
      await editor.flush(); // edited here, deleted there: the edit is kept and uploaded as new
    } else {
      ui.banner(`"${open.title || "Untitled"}" was deleted on another device, so it was closed here.`, "warn");
      location.hash = "#/";
    }
  } else if (changed.includes(open.id)) {
    await editor.reload();
  }
}

async function connectSync(next) {
  const remote = createGitHubRemote({ owner: next.owner, repo: next.repo, branch: next.branch, token: next.token });
  await remote.check();
  stopSync();
  const key = remoteKey(next);
  // Sync records belong to one repository; connecting to a different one starts fresh, so
  // every local script is compared with (never overwritten by) what that repository holds.
  if (settings.boundTo !== key) await syncMeta.clear();
  settings = { ...next, boundTo: key };
  saveSettings(settings);
  await startSync(settings).syncNow();
}

async function disconnectSync() {
  const pending = synced ? synced.status().pending : 0;
  if (pending) {
    const ok = await ui.confirm({
      title: "Disconnect with changes waiting?",
      message: `${pending} ${pending === 1 ? "change has" : "changes have"} not reached GitHub yet. ${pending === 1 ? "It stays" : "They stay"} on this device, and will be compared with GitHub if you connect again.`,
      confirmLabel: "Disconnect",
      danger: true,
    });
    if (!ok) return;
  }
  stopSync();
  // Records are cleared so a later connection compares every script instead of trusting them.
  await syncMeta.clear();
  settings = { ...settings, token: "", boundTo: "" };
  saveSettings(settings);
}

function showSyncDialog() {
  return openSyncDialog({
    settings: () => settings,
    connected: () => !!synced,
    status: syncStatus,
    onChange: (fn) => {
      statusListeners.add(fn);
      return () => statusListeners.delete(fn);
    },
    connect: connectSync,
    syncNow: () => (synced ? synced.syncNow() : Promise.resolve()),
    disconnect: disconnectSync,
    saveDeviceName: (name) => {
      settings = { ...settings, deviceName: name };
      saveSettings(settings);
    },
  });
}

if (settings.token) {
  try {
    startSync(settings).syncNow();
  } catch (err) {
    ui.banner(`GitHub sync could not start: ${err.message}`, "error");
  }
}
updateIndicators();

let lastPullAt = Date.now();
function pullIfStale() {
  if (!synced || Date.now() - lastPullAt < 20000) return;
  lastPullAt = Date.now();
  synced.syncNow();
}

function pushBeforeLeaving() {
  // The local save is never delayed or put at risk for this: it is flushed first, and the
  // upload is a best effort that stays queued if the page goes away mid-request.
  editor.flush().then(() => {
    if (synced && synced.status().pending) synced.pushNow({ keepalive: true });
  });
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") pushBeforeLeaving();
  else pullIfStale();
});
window.addEventListener("focus", pullIfStale);
window.addEventListener("pagehide", pushBeforeLeaving);
window.addEventListener("online", () => {
  if (synced) synced.syncNow();
});

// Before a script opens, give a pull up to 4 seconds so it shows the newest version.
function pullBeforeOpen() {
  if (!synced) return Promise.resolve();
  lastPullAt = Date.now();
  return Promise.race([synced.syncNow(), new Promise((r) => setTimeout(r, 4000))]);
}

// Ask the browser not to evict stored scripts under storage pressure.
if (navigator.storage && navigator.storage.persist) {
  navigator.storage.persist().catch(() => {});
}

let routing = Promise.resolve();

function route() {
  routing = routing.then(doRoute, doRoute);
  return routing;
}

async function doRoute() {
  const hash = location.hash || "#/";
  const m = /^#\/s\/(.+)$/.exec(hash);
  if (m) {
    const id = decodeURIComponent(m[1]);
    if (editor.doc && editor.doc.id === id) return;
    await pullBeforeOpen();
    libraryView.hidden = true;
    editorView.hidden = false;
    document.body.dataset.view = "editor";
    const ok = await editor.open(id);
    if (!ok) location.hash = "#/";
    return;
  }
  const wasOpen = !!editor.doc;
  await editor.close();
  if (wasOpen && synced) synced.pushNow();
  editorView.hidden = true;
  libraryView.hidden = false;
  document.body.dataset.view = "library";
  await library.show(hash === "#/trash" ? "trash" : "library");
}

window.addEventListener("hashchange", route);
route();

// ---------- offline support ----------

if ("serviceWorker" in navigator && /^https?:$/.test(location.protocol)) {
  navigator.serviceWorker
    .register("sw.js")
    .then((reg) => {
      const watch = (w) => {
        if (!w) return;
        w.addEventListener("statechange", () => {
          if (w.state === "redundant" && !navigator.serviceWorker.controller) {
            banner("Offline mode could not be installed (a file failed to cache). The app still works while online.", "warn");
          }
        });
      };
      watch(reg.installing);
      reg.addEventListener("updatefound", () => watch(reg.installing));
    })
    .catch((err) => banner(`Offline mode is unavailable: ${err.message}`, "warn"));
}
