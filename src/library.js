// Library view: the script list (grouped, searchable), the Trash, and import and export.

import { newDoc, newId, validateDoc } from "./model.js";
import { toFountain, fromFountain } from "./fountain.js";
import { importCeltx } from "./celtx-import.js";

const KIND_LABELS = { screenplay: "Screenplay", theatre: "Stage play", comic: "Comic" };

const TEMPLATE = `
<header class="lib-header">
  <div class="lib-top">
    <h1>Screenwriter</h1>
    <nav class="lib-tabs" aria-label="Views">
      <a href="#/" class="lib-tab" data-mode="library">Scripts</a>
      <a href="#/trash" class="lib-tab" data-mode="trash">Trash</a>
    </nav>
  </div>
  <div class="lib-actions">
    <button type="button" class="btn primary lib-new">New</button>
    <label class="btn lib-import">Import<input type="file" class="lib-file" multiple accept=".fountain,.xhtml,.html,.htm,.json,text/plain,application/json,text/html,application/xhtml+xml" hidden></label>
    <button type="button" class="btn lib-backup">Back Up Everything</button>
    <button type="button" class="btn lib-celtx" hidden>Import my Celtx library</button>
  </div>
  <input type="search" class="lib-search" placeholder="Search titles" aria-label="Search titles">
</header>
<div class="lib-list"></div>
`;

export function mountLibrary(view, { store, ui }) {
  view.innerHTML = TEMPLATE;
  const $ = (s) => view.querySelector(s);
  const listEl = $(".lib-list");
  const search = $(".lib-search");
  const celtxBtn = $(".lib-celtx");
  const fileInput = $(".lib-file");
  let mode = "library";
  let items = [];

  $(".lib-new").addEventListener("click", () => createScript());
  $(".lib-backup").addEventListener("click", () => backup());
  celtxBtn.addEventListener("click", () => importCeltxLibrary());
  fileInput.addEventListener("change", async () => {
    const files = [...fileInput.files];
    fileInput.value = "";
    if (files.length) await importFiles(files);
  });
  search.addEventListener("input", () => renderList());

  listEl.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-act]");
    if (!b) return;
    const details = b.closest("details");
    if (details) details.open = false;
    runAction(b.dataset.act, b.dataset.id);
  });

  // The Celtx button is shown only when the converter has produced data/library.json.
  fetch("data/library.json", { method: "HEAD", cache: "no-store" })
    .then((r) => {
      celtxBtn.hidden = !r.ok;
    })
    .catch(() => {
      celtxBtn.hidden = true;
    });

  async function show(nextMode) {
    mode = nextMode === "trash" ? "trash" : "library";
    view.classList.toggle("trash-mode", mode === "trash");
    for (const a of view.querySelectorAll(".lib-tab")) a.classList.toggle("on", a.dataset.mode === mode);
    $(".lib-actions").hidden = mode === "trash";
    document.title = mode === "trash" ? "Trash – Screenwriter" : "Screenwriter";
    await refresh();
  }

  async function refresh() {
    try {
      items = await store.list();
    } catch (err) {
      items = [];
      ui.banner(`Could not read the script library: ${err.message}`, "error");
    }
    renderList();
  }

  function renderList() {
    const q = search.value.trim().toLowerCase();
    const shown = items.filter((it) => (mode === "trash" ? it.trashed : !it.trashed) && (!q || (it.title || "").toLowerCase().includes(q)));
    listEl.replaceChildren();
    if (!shown.length) {
      const p = document.createElement("p");
      p.className = "lib-empty";
      if (q) p.textContent = "No titles match the search.";
      else if (mode === "trash") p.textContent = "The Trash is empty.";
      else p.textContent = "No scripts yet. Click New to start one, or Import to bring scripts in.";
      listEl.appendChild(p);
      return;
    }
    const groups = new Map();
    for (const it of shown) {
      const g = it.group || "";
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(it);
    }
    const names = [...groups.keys()].sort((a, b) => {
      if (a === "") return -1;
      if (b === "") return 1;
      return a.localeCompare(b, undefined, { sensitivity: "base" });
    });
    const showHeaders = names.length > 1 || names[0] !== "";
    for (const name of names) {
      const section = document.createElement("section");
      section.className = "lib-group";
      if (showHeaders) {
        const h = document.createElement("h2");
        h.textContent = name || "Ungrouped";
        section.appendChild(h);
      }
      const ul = document.createElement("ul");
      const rows = groups.get(name).sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
      for (const it of rows) ul.appendChild(row(it));
      section.appendChild(ul);
      listEl.appendChild(section);
    }
  }

  function row(it) {
    const li = document.createElement("li");
    li.className = "lib-row";
    const a = document.createElement("a");
    a.className = "lib-title";
    a.href = `#/s/${encodeURIComponent(it.id)}`;
    a.textContent = it.title || "Untitled";
    const info = document.createElement("span");
    info.className = "lib-info";
    const badge = document.createElement("span");
    badge.className = `badge kind-${it.kind}`;
    badge.textContent = KIND_LABELS[it.kind] || it.kind;
    const pages = document.createElement("span");
    pages.textContent = `${it.pages} ${it.pages === 1 ? "page" : "pages"}`;
    const date = document.createElement("span");
    date.textContent = formatDate(it.updated);
    info.append(badge, pages, date);
    const actions = document.createElement("span");
    actions.className = "lib-row-actions";
    if (mode === "trash") {
      actions.append(actBtn("Restore", "restore", it.id), actBtn("Delete Forever", "delete", it.id, "danger"));
    } else {
      actions.append(actBtn("Open", "open", it.id));
      const more = document.createElement("details");
      more.className = "menu";
      const summary = document.createElement("summary");
      summary.className = "btn";
      summary.textContent = "More";
      summary.setAttribute("aria-label", `More actions for ${it.title || "Untitled"}`);
      const menu = document.createElement("div");
      menu.className = "menu-items";
      menu.append(
        actBtn("Rename", "rename", it.id),
        actBtn("Duplicate", "duplicate", it.id),
        actBtn("Export Fountain", "fountain", it.id),
        actBtn("Move to Trash", "trash", it.id)
      );
      more.append(summary, menu);
      actions.appendChild(more);
    }
    li.append(a, info, actions);
    return li;
  }

  function actBtn(label, act, id, cls) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `btn${cls ? " " + cls : ""}`;
    b.dataset.act = act;
    b.dataset.id = id;
    b.textContent = label;
    return b;
  }

  async function mustLoad(id) {
    const doc = await store.load(id);
    if (!doc) throw new Error(`No script with id "${id}" is stored.`);
    return doc;
  }

  async function runAction(act, id) {
    try {
      if (act === "open") {
        location.hash = `#/s/${encodeURIComponent(id)}`;
      } else if (act === "rename") {
        const doc = await mustLoad(id);
        const title = await ui.prompt({ title: "Rename script", label: "Title", value: doc.title || "", confirmLabel: "Rename" });
        if (title === null) return;
        doc.title = title.trim() || "Untitled";
        doc.updated = new Date().toISOString();
        await store.save(doc);
      } else if (act === "duplicate") {
        const doc = await mustLoad(id);
        const now = new Date().toISOString();
        const copy = JSON.parse(JSON.stringify(doc));
        copy.id = newId();
        copy.title = `${doc.title || "Untitled"} (copy)`;
        copy.created = now;
        copy.updated = now;
        copy.trashed = false;
        await store.save(copy);
        ui.banner(`Made "${copy.title}".`, "info");
      } else if (act === "fountain") {
        const doc = await mustLoad(id);
        ui.download(`${safeName(doc.title)}.fountain`, toFountain(doc), "text/plain;charset=utf-8");
      } else if (act === "trash") {
        const doc = await mustLoad(id);
        doc.trashed = true;
        await store.save(doc);
        ui.banner(`Moved "${doc.title || "Untitled"}" to the Trash.`, "info");
      } else if (act === "restore") {
        const doc = await mustLoad(id);
        doc.trashed = false;
        await store.save(doc);
        ui.banner(`Restored "${doc.title || "Untitled"}".`, "info");
      } else if (act === "delete") {
        const it = items.find((x) => x.id === id);
        const name = (it && it.title) || "Untitled";
        const ok = await ui.confirm({
          title: "Delete forever?",
          message: `"${name}" and all of its saved history will be permanently deleted from this browser. This cannot be undone.`,
          confirmLabel: "Delete Forever",
          danger: true,
        });
        if (!ok) return;
        await store.remove(id);
        ui.banner(`Deleted "${name}" permanently.`, "info");
      }
    } catch (err) {
      ui.banner(`${actionName(act)} failed: ${err && err.message ? err.message : err}`, "error");
    }
    await refresh();
  }

  async function createScript() {
    const body = document.createElement("div");
    body.className = "form-grid";
    const tl = document.createElement("label");
    tl.textContent = "Title";
    const title = document.createElement("input");
    title.type = "text";
    title.value = "Untitled";
    tl.appendChild(title);
    const kl = document.createElement("label");
    kl.textContent = "Kind";
    const kind = document.createElement("select");
    for (const [v, l] of Object.entries(KIND_LABELS)) {
      const o = document.createElement("option");
      o.value = v;
      o.textContent = l;
      kind.appendChild(o);
    }
    kl.appendChild(kind);
    body.append(tl, kl);
    const result = await ui.dialog({
      title: "New script",
      body,
      buttons: [
        { label: "Cancel", value: null },
        { label: "Create", primary: true, value: () => ({ title: title.value.trim() || "Untitled", kind: kind.value }) },
      ],
    });
    if (!result) return;
    try {
      const doc = newDoc(result);
      await store.save(doc);
      location.hash = `#/s/${encodeURIComponent(doc.id)}`;
    } catch (err) {
      ui.banner(`Could not create the script: ${err.message}`, "error");
    }
  }

  async function backup() {
    try {
      const lib = await store.exportAll();
      const stamp = new Date().toISOString().slice(0, 10);
      ui.download(`screenwriter-backup-${stamp}.json`, JSON.stringify(lib, null, 1), "application/json");
      ui.banner(`Backed up ${lib.docs.length} ${lib.docs.length === 1 ? "script" : "scripts"}.`, "info");
    } catch (err) {
      ui.banner(`Backup failed: ${err.message}`, "error");
    }
  }

  async function importLibrary(lib, label) {
    // Ask before replacing scripts that already exist; skipping is the default.
    let overwrite = false;
    const existing = new Set(items.map((i) => i.id));
    const clashes = (lib.docs || []).filter((d) => d && existing.has(d.id)).length;
    if (clashes) {
      const choice = await ui.dialog({
        title: "Some scripts already exist",
        body: `${clashes} of the ${lib.docs.length} scripts in ${label} are already in this browser. Replacing keeps each replaced version in that script's history.`,
        buttons: [
          { label: "Cancel", value: null },
          { label: `Replace ${clashes}`, value: "replace" },
          { label: `Skip ${clashes}`, primary: true, value: "skip" },
        ],
      });
      if (!choice) return null;
      overwrite = choice === "replace";
    }
    return store.importAll(lib, { overwrite });
  }

  function reportCounts(label, counts) {
    const parts = `added ${counts.added}, skipped ${counts.skipped}, and replaced ${counts.replaced}`;
    const failed = counts.failed || [];
    if (failed.length) {
      ui.banner(`${label}: ${parts}. ${failed.length} could not be imported:\n${failed.map((f) => `• ${f.title}: ${f.reason}`).join("\n")}`, "error");
    } else {
      ui.banner(`${label}: ${parts}.`, "info");
    }
  }

  async function importCeltxLibrary() {
    celtxBtn.disabled = true;
    try {
      const r = await fetch("data/library.json", { cache: "no-store" });
      if (!r.ok) throw new Error(`data/library.json could not be read (HTTP ${r.status}).`);
      const lib = await r.json();
      const counts = await store.importAll(lib, { overwrite: false });
      reportCounts("Celtx library", counts);
    } catch (err) {
      ui.banner(`Importing the Celtx library failed: ${err.message}`, "error");
    } finally {
      celtxBtn.disabled = false;
    }
    await refresh();
  }

  async function importFiles(files) {
    const failures = [];
    let added = 0;
    const notes = [];
    for (const file of files) {
      try {
        const text = await file.text();
        const name = file.name;
        const ext = (name.match(/\.([^.]+)$/) || [, ""])[1].toLowerCase();
        const base = name.replace(/\.[^.]+$/, "");
        const now = new Date().toISOString();
        const info = { id: newId(), title: base, kind: "screenplay", group: "", created: now, updated: now, trashed: false, projectId: "" };
        if (ext === "fountain") {
          await saveImported(fromFountain(text, info));
          added++;
        } else if (ext === "xhtml" || ext === "html" || ext === "htm") {
          const t = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text);
          if (t && t[1].trim()) info.title = decodeEntities(t[1].trim());
          await saveImported(importCeltx(text, info));
          added++;
        } else if (ext === "json") {
          let obj;
          try {
            obj = JSON.parse(text);
          } catch (err) {
            throw new Error(`not valid JSON (${err.message})`);
          }
          let lib;
          if (obj && obj.format === "scriptlibrary/1") lib = obj;
          else if (obj && obj.format === "scriptdoc/1") lib = { format: "scriptlibrary/1", exported: now, docs: [obj] };
          else throw new Error('not a Screenwriter file (expected format "scriptlibrary/1" or "scriptdoc/1")');
          const counts = await importLibrary(lib, `"${name}"`);
          if (!counts) continue;
          added += counts.added;
          notes.push(`${name}: added ${counts.added}, skipped ${counts.skipped}, and replaced ${counts.replaced}`);
          for (const f of counts.failed || []) failures.push({ name: `${name} → ${f.title}`, reason: f.reason });
          items = await store.list();
        } else {
          throw new Error("unsupported file type (use .fountain, .xhtml, .html, or .json)");
        }
      } catch (err) {
        failures.push({ name: file.name, reason: err && err.message ? err.message : String(err) });
      }
    }
    const summary = `Imported ${added} ${added === 1 ? "script" : "scripts"}.${notes.length ? "\n" + notes.join("\n") : ""}`;
    if (failures.length) {
      ui.banner(`${summary}\n${failures.length} could not be imported:\n${failures.map((f) => `• ${f.name}: ${f.reason}`).join("\n")}`, "error");
    } else {
      ui.banner(summary, "info");
    }
    await refresh();
  }

  async function saveImported(doc) {
    const v = validateDoc(doc);
    if (!v.ok) throw new Error(`the imported script is not valid (${v.errors.join("; ")})`);
    await store.save(doc);
  }

  return { show, refresh };
}

function actionName(act) {
  return (
    { open: "Open", rename: "Rename", duplicate: "Duplicate", fountain: "Fountain export", trash: "Move to Trash", restore: "Restore", delete: "Delete" }[act] || act
  );
}

function formatDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function decodeEntities(s) {
  const t = document.createElement("textarea");
  t.innerHTML = s;
  return t.value;
}

export function safeName(title) {
  return (
    (title || "Untitled")
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120) || "Untitled"
  );
}
