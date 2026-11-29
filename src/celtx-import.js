// celtx-import.js — convert a Celtx native script (.xhtml) into a scriptdoc/1 document.
// PURE: a small hand-written tokenizer (no DOMParser), so it runs in Node and the browser.
//
// Celtx format, as observed across the exported library: an XHTML document whose <head>
// has <title> and <meta name="..." content="..."> elements, and whose <body> is a flat
// list of <p class="...">inline</p> paragraphs (occasionally wrapped in a <div>).
// Markup outside <p> elements in the body (wrapper <div>s, stray <textarea>s) carries no
// script text and is ignored; if it ever does carry text, importCeltx throws, naming it.

import { decodeEntities, htmlToStyled, styledToInline, tokenizeHtml } from "./model.js";

// Celtx paragraph class -> block type. A missing or empty class is action.
const CLASS_TO_TYPE = {
  "": "action",
  sceneheading: "scene",
  action: "action",
  character: "character",
  dialog: "dialogue",
  parenthetical: "parenthetical",
  transition: "transition",
  shot: "shot",
  text: "text",
  act: "act",
  caption: "caption",
};

// Celtx stylesheet folder -> document kind, used only when `info.kind` is not given.
const STYLE_TO_KIND = { film: "screenplay", theatre: "theatre", comic: "comic" };

// Paragraph types around which an empty paragraph is kept (see keepEmpties below).
const EMPTY_KEEP_NEIGHBORS = new Set(["dialogue", "action"]);

// Trim spaces at both ends of every line and drop leading and trailing line breaks.
function trimRuns(runs) {
  const lines = [[]];
  for (const r of runs) {
    if (r.ch === "\n") lines.push([]);
    else lines[lines.length - 1].push(r);
  }
  const trimmed = lines.map((line) => {
    let a = 0;
    let b = line.length;
    while (a < b && /\s/.test(line[a].ch)) a++;
    while (b > a && /\s/.test(line[b - 1].ch)) b--;
    return line.slice(a, b);
  });
  while (trimmed.length && trimmed[0].length === 0) trimmed.shift();
  while (trimmed.length && trimmed[trimmed.length - 1].length === 0) trimmed.pop();
  const out = [];
  trimmed.forEach((line, i) => {
    if (i > 0) out.push({ ch: "\n", b: false, i: false, u: false });
    out.push(...line);
  });
  return out;
}

// Convert the inner HTML of one Celtx paragraph to stored inline text.
export function celtxInlineToText(innerHtml) {
  const { runs } = htmlToStyled(innerHtml);
  return styledToInline(trimRuns(runs));
}

function parseHead(headHtml) {
  const meta = {};
  let titleText = "";
  const tokens = tokenizeHtml(headHtml);
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.type !== "open") continue;
    if (t.name === "meta" && t.attrs.name !== undefined) {
      meta[t.attrs.name] = t.attrs.content ?? "";
    } else if (t.name === "title") {
      let text = "";
      for (let j = k + 1; j < tokens.length && !(tokens[j].type === "close" && tokens[j].name === "title"); j++) {
        if (tokens[j].type === "text") text += tokens[j].text;
      }
      titleText = decodeEntities(text).replace(/\s+/g, " ").trim();
    }
  }
  return { meta, titleText };
}

// Read the paragraphs of the body: [{ cls, attrs, inner }].
function parseBody(bodyHtml) {
  const tokens = tokenizeHtml(bodyHtml);
  const paras = [];
  const strayText = [];
  let open = null; // { cls, attrs, innerStart }
  let skip = null; // name of a tag whose content outside <p> is ignored (textarea, style)
  for (const t of tokens) {
    if (open) {
      if ((t.type === "close" && t.name === "p") || (t.type === "open" && t.name === "p")) {
        paras.push({ ...open, inner: bodyHtml.slice(open.innerStart, t.start) });
        open = null;
        if (t.type === "close") continue;
      } else {
        continue;
      }
    }
    if (skip) {
      if (t.type === "close" && t.name === skip) skip = null;
      continue;
    }
    if (t.type === "open" && t.name === "p") {
      if (t.selfClosing) {
        paras.push({ cls: (t.attrs.class ?? "").trim(), attrs: t.attrs, inner: "" });
      } else {
        open = { cls: (t.attrs.class ?? "").trim(), attrs: t.attrs, innerStart: t.end };
      }
    } else if (t.type === "open" && (t.name === "textarea" || t.name === "style" || t.name === "script") && !t.selfClosing) {
      skip = t.name;
    } else if (t.type === "text") {
      const text = decodeEntities(t.text).replace(/[\s ]+/g, " ").trim();
      if (text) strayText.push(text);
    }
  }
  if (open) paras.push({ ...open, inner: bodyHtml.slice(open.innerStart) });
  return { paras, strayText };
}

// An empty paragraph (only whitespace or <br>) is kept as an empty block only when the
// nearest non-empty paragraphs before and after it are both dialogue or action; every
// other empty paragraph, including all leading and trailing ones, is dropped.
function keepEmpties(items) {
  const n = items.length;
  const prevType = new Array(n).fill(null);
  const nextType = new Array(n).fill(null);
  let last = null;
  for (let k = 0; k < n; k++) {
    prevType[k] = last;
    if (items[k].text !== "") last = items[k].type;
  }
  last = null;
  for (let k = n - 1; k >= 0; k--) {
    nextType[k] = last;
    if (items[k].text !== "") last = items[k].type;
  }
  return items.filter((it, k) =>
    it.text !== "" || (EMPTY_KEEP_NEIGHBORS.has(prevType[k]) && EMPTY_KEEP_NEIGHBORS.has(nextType[k])));
}

function sliceElement(src, name) {
  const re = new RegExp(`<${name}\\b[^>]*>`, "i");
  const m = re.exec(src);
  if (!m) return null;
  const start = m.index + m[0].length;
  const endRe = new RegExp(`</${name}\\s*>`, "ig");
  endRe.lastIndex = start;
  const e = endRe.exec(src);
  return src.slice(start, e ? e.index : src.length);
}

// importCeltx(xhtmlString, info) -> scriptdoc/1.
// info: { id, title, kind, group, created, updated, trashed, projectId } (all optional).
export function importCeltx(xhtmlString, info = {}) {
  const src = String(xhtmlString ?? "");
  const bodyHtml = sliceElement(src, "body");
  if (bodyHtml === null) throw new Error("not a Celtx script: no <body> element");
  const headHtml = sliceElement(src, "head") ?? "";
  const { meta, titleText } = parseHead(headHtml);
  const { paras, strayText } = parseBody(bodyHtml);
  if (strayText.length) {
    throw new Error(`text outside any paragraph, which would be lost: ${JSON.stringify(strayText[0].slice(0, 80))}`);
  }

  const items = paras.map((p, index) => {
    if (!Object.prototype.hasOwnProperty.call(CLASS_TO_TYPE, p.cls)) {
      throw new Error(`unknown Celtx paragraph class "${p.cls}" (paragraph ${index + 1})`);
    }
    return {
      type: CLASS_TO_TYPE[p.cls],
      text: celtxInlineToText(p.inner),
      celtxId: p.attrs.id || "",
      dual: Object.prototype.hasOwnProperty.call(p.attrs, "dual"),
      sceneNumber: (p.attrs.scenestr ?? "").trim(),
      index,
    };
  });

  // Block ids: the Celtx paragraph id when present and unique, otherwise a stable
  // positional id, so re-running the import gives the same ids.
  const used = new Set();
  const blocks = keepEmpties(items).map((it) => {
    let id = it.celtxId && !used.has(it.celtxId) ? it.celtxId : `p${it.index + 1}`;
    while (used.has(id)) id += "x";
    used.add(id);
    return { id, type: it.type, text: it.text, dual: it.dual, sceneNumber: it.sceneNumber };
  });

  let kind = info.kind;
  if (!kind) {
    const m = /content\/style\/([a-z]+)\//.exec(headHtml);
    kind = (m && STYLE_TO_KIND[m[1]]) || "screenplay";
  }
  const now = new Date().toISOString();
  const metaStr = (k) => (meta[k] ?? "").trim();
  const id = info.id || `celtx-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  return {
    format: "scriptdoc/1",
    id,
    title: info.title || metaStr("Title") || titleText || "Untitled",
    kind,
    group: info.group || "",
    created: info.created || now,
    updated: info.updated || info.created || now,
    trashed: Boolean(info.trashed),
    titlePage: {
      title: metaStr("Title"),
      author: metaStr("Author"),
      contact: metaStr("CX.contact"),
      draft: "",
    },
    source: { from: "celtx", scriptId: info.id || "", projectId: info.projectId || "", meta },
    blocks: blocks.length ? blocks : [{ id: "p1", type: "scene", text: "", dual: false, sceneNumber: "" }],
  };
}
