// model.js — the scriptdoc/1 document model, key-behavior tables, and inline text helpers.
// PURE: no DOM, no window, no IndexedDB. Importable from the browser and from Node.

// ---------------------------------------------------------------------------
// Key behavior. These two tables are the place to tune what Tab and Enter do.
// ---------------------------------------------------------------------------

// The cycle Tab walks (Shift+Tab walks it backwards). Cmd/Ctrl+1…8 follow this order.
// A block whose type is not in the cycle (act, caption) moves to "scene" on Tab.
export const TAB_ORDER = ["scene", "action", "character", "dialogue", "parenthetical", "transition", "shot", "text"];

// The type of the new block that Enter creates after a block of the given type.
export const NEXT_ON_ENTER = {
  scene: "action",
  action: "action",
  character: "dialogue",
  dialogue: "character",
  parenthetical: "dialogue",
  transition: "scene",
  shot: "action",
  text: "text",
  act: "scene",
  caption: "caption",
};

// ---------------------------------------------------------------------------

export const BLOCK_TYPES = ["scene", "action", "character", "dialogue", "parenthetical", "transition", "shot", "text", "act", "caption"];

export const TYPE_LABELS = {
  scene: "Scene Heading",
  action: "Action",
  character: "Character",
  dialogue: "Dialogue",
  parenthetical: "Parenthetical",
  transition: "Transition",
  shot: "Shot",
  text: "Text",
  act: "Act",
  caption: "Caption",
};

// Types shown and exported in uppercase. Storage keeps the text as typed.
export const UPPERCASE_TYPES = ["scene", "character", "transition", "shot", "act"];

export const DOC_KINDS = ["screenplay", "theatre", "comic"];

export function cycleType(type, backwards = false) {
  const i = TAB_ORDER.indexOf(type);
  if (i < 0) return "scene";
  const n = TAB_ORDER.length;
  return TAB_ORDER[(i + (backwards ? n - 1 : 1)) % n];
}

export function nextTypeOnEnter(type) {
  return NEXT_ON_ENTER[type] || "action";
}

// ---------------------------------------------------------------------------
// Construction
// ---------------------------------------------------------------------------

let idCounter = 0;

// A short, unique-enough id: time, a counter, and randomness (no crypto dependency).
export function newId() {
  idCounter = (idCounter + 1) % 1679616; // 36^4
  const rand = Math.floor(Math.random() * 2176782336).toString(36).padStart(6, "0"); // 36^6
  return Date.now().toString(36) + idCounter.toString(36).padStart(4, "0") + rand;
}

export function newBlock(type = "action", text = "") {
  return { id: newId(), type, text, dual: false, sceneNumber: "" };
}

export function newDoc({ title = "Untitled", kind = "screenplay" } = {}) {
  const now = new Date().toISOString();
  return {
    format: "scriptdoc/1",
    id: newId(),
    title,
    kind,
    group: "",
    created: now,
    updated: now,
    trashed: false,
    titlePage: { title: "", author: "", contact: "", draft: "" },
    source: null,
    blocks: [newBlock("scene", "")],
  };
}

export function touch(doc) {
  doc.updated = new Date().toISOString();
  return doc;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const isStr = (v) => typeof v === "string";
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

export function validateDoc(obj) {
  const errors = [];
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { ok: false, errors: ["document is not an object"] };
  }
  if (obj.format !== "scriptdoc/1") errors.push(`format must be "scriptdoc/1", got ${JSON.stringify(obj.format)}`);
  if (!isStr(obj.id) || !obj.id) errors.push("id must be a non-empty string");
  if (!isStr(obj.title)) errors.push("title must be a string");
  if (!DOC_KINDS.includes(obj.kind)) errors.push(`kind must be one of ${DOC_KINDS.join(", ")}, got ${JSON.stringify(obj.kind)}`);
  if (!isStr(obj.group)) errors.push("group must be a string");
  for (const k of ["created", "updated"]) {
    if (!isStr(obj[k]) || !ISO_RE.test(obj[k])) errors.push(`${k} must be an ISO-8601 string`);
  }
  if (typeof obj.trashed !== "boolean") errors.push("trashed must be a boolean");
  const tp = obj.titlePage;
  if (!tp || typeof tp !== "object") {
    errors.push("titlePage must be an object");
  } else {
    for (const k of Object.keys(tp)) {
      if (!isStr(tp[k])) errors.push(`titlePage.${k} must be a string`);
    }
  }
  if (obj.source !== null) {
    const s = obj.source;
    if (!s || typeof s !== "object") errors.push("source must be an object or null");
    else {
      if (!isStr(s.from)) errors.push("source.from must be a string");
      if (s.meta !== undefined && (typeof s.meta !== "object" || s.meta === null)) errors.push("source.meta must be an object");
    }
  }
  if (!Array.isArray(obj.blocks)) {
    errors.push("blocks must be an array");
  } else {
    const seen = new Set();
    obj.blocks.forEach((b, i) => {
      if (!b || typeof b !== "object") { errors.push(`blocks[${i}] is not an object`); return; }
      if (!isStr(b.id) || !b.id) errors.push(`blocks[${i}].id must be a non-empty string`);
      else if (seen.has(b.id)) errors.push(`blocks[${i}].id ${JSON.stringify(b.id)} is duplicated`);
      else seen.add(b.id);
      if (!BLOCK_TYPES.includes(b.type)) errors.push(`blocks[${i}].type ${JSON.stringify(b.type)} is not a block type`);
      if (!isStr(b.text)) errors.push(`blocks[${i}].text must be a string`);
      if (typeof b.dual !== "boolean") errors.push(`blocks[${i}].dual must be a boolean`);
      if (!isStr(b.sceneNumber)) errors.push(`blocks[${i}].sceneNumber must be a string`);
    });
  }
  return { ok: errors.length === 0, errors };
}

// ---------------------------------------------------------------------------
// Inline text
//
// Stored text uses Fountain-style emphasis: *italic*, **bold**, _underline_, combinable
// (***bold italic***). A literal *, _, or \ is escaped as \*, \_, or \\. A line break
// is "\n". Markers toggle a style on and off; an opener that is never closed is read as
// a literal character.
//
// Normalized text is what styledToInline() produces: emphasis is closed before every line
// break and reopened after it (Fountain does not let emphasis span lines), adjacent runs
// of the same style are merged, and empty styled runs do not appear.
// ---------------------------------------------------------------------------

// Internal representation: an array of { ch, b, i, u } where ch is one character or "\n".

const STYLE_KEYS = ["b", "i", "u"];

// Parse stored inline text into styled characters.
export function inlineToStyled(text) {
  const s = String(text ?? "");
  // Pass 1: tokens. A toggle token flips some styles; a char token is a literal.
  const tokens = [];
  for (let k = 0; k < s.length; ) {
    const c = s[k];
    if (c === "\\" && k + 1 < s.length && (s[k + 1] === "*" || s[k + 1] === "_" || s[k + 1] === "\\")) {
      tokens.push({ ch: s[k + 1] });
      k += 2;
    } else if (c === "*") {
      let n = 1;
      while (s[k + n] === "*") n++;
      if (n <= 3) tokens.push({ toggle: { b: n >= 2, i: n !== 2, u: false }, raw: "*".repeat(n) });
      else for (let j = 0; j < n; j++) tokens.push({ ch: "*" });
      k += n;
    } else if (c === "_") {
      tokens.push({ toggle: { b: false, i: false, u: true }, raw: "_" });
      k += 1;
    } else {
      tokens.push({ ch: c });
      k += 1;
    }
  }
  // Pass 2: any style still open at the end has its last opener turned into a literal.
  const state = { b: false, i: false, u: false };
  const lastOpen = { b: -1, i: -1, u: -1 };
  tokens.forEach((t, idx) => {
    if (!t.toggle) return;
    for (const key of STYLE_KEYS) {
      if (t.toggle[key]) {
        state[key] = !state[key];
        if (state[key]) lastOpen[key] = idx;
      }
    }
  });
  for (const key of STYLE_KEYS) {
    if (state[key]) {
      const t = tokens[lastOpen[key]];
      t.toggle = { ...t.toggle, [key]: false };
      t.literal = (t.literal || "") + (key === "u" ? "_" : key === "b" ? "**" : "*");
    }
  }
  // Pass 3: apply.
  const out = [];
  const cur = { b: false, i: false, u: false };
  for (const t of tokens) {
    if (t.toggle) {
      if (t.literal) for (const ch of t.literal) out.push({ ch, ...cur });
      for (const key of STYLE_KEYS) if (t.toggle[key]) cur[key] = !cur[key];
    } else {
      out.push({ ch: t.ch, ...cur });
    }
  }
  return out;
}

// Serialize styled characters to normalized inline text.
export function styledToInline(runs) {
  let out = "";
  let cur = { b: false, i: false, u: false };
  const transition = (to) => {
    const close = { b: cur.b && !to.b, i: cur.i && !to.i, u: cur.u && !to.u };
    const open = { b: !cur.b && to.b, i: !cur.i && to.i, u: !cur.u && to.u };
    let m = "";
    // Closings first (underline is innermost), then openings (underline last).
    if (close.u) m += "_";
    m += "*".repeat((close.b ? 2 : 0) + (close.i ? 1 : 0));
    m += "*".repeat((open.b ? 2 : 0) + (open.i ? 1 : 0));
    if (open.u) m += "_";
    out += m;
    cur = { b: to.b, i: to.i, u: to.u };
  };
  const plain = { b: false, i: false, u: false };
  for (const r of runs) {
    if (r.ch === "\n") {
      transition(plain);
      out += "\n";
      continue;
    }
    transition(r);
    out += r.ch === "*" || r.ch === "_" || r.ch === "\\" ? "\\" + r.ch : r.ch;
  }
  transition(plain);
  return out;
}

// Re-serialize text into its normalized form.
export function normalizeInline(text) {
  return styledToInline(inlineToStyled(text));
}

// Text with emphasis markers and escapes removed.
export function plainText(text) {
  return inlineToStyled(text).map((r) => r.ch).join("");
}

function escapeHtmlChar(ch) {
  switch (ch) {
    case "&": return "&amp;";
    case "<": return "&lt;";
    case ">": return "&gt;";
    case '"': return "&quot;";
    case "'": return "&#39;";
    default: return ch;
  }
}

// Safe HTML for display in the editor: only <strong>, <em>, <u>, and <br>; every other
// character is escaped. Spaces that HTML would collapse (leading, trailing, or doubled)
// become &nbsp;. A text ending in "\n" gets one extra <br> so the empty last line renders
// (browsers ignore a single trailing <br>); htmlToInline drops that placeholder again.
export function inlineToHtml(text) {
  const runs = inlineToStyled(text);
  const ORDER = ["b", "i", "u"];
  const OPEN = { b: "<strong>", i: "<em>", u: "<u>" };
  const CLOSE = { b: "</strong>", i: "</em>", u: "</u>" };
  let out = "";
  const stack = []; // style keys currently open, outermost first
  const want = (r) => ORDER.filter((k) => r[k]);
  const sync = (keys) => {
    // Keep the longest common prefix of the stack, close the rest, open what is missing.
    let p = 0;
    while (p < stack.length && p < keys.length && stack[p] === keys[p]) p++;
    while (stack.length > p) out += CLOSE[stack.pop()];
    for (let q = p; q < keys.length; q++) { out += OPEN[keys[q]]; stack.push(keys[q]); }
  };
  for (let k = 0; k < runs.length; k++) {
    const r = runs[k];
    if (r.ch === "\n") {
      sync([]);
      out += "<br>";
      continue;
    }
    sync(want(r));
    if (r.ch === " ") {
      const prev = runs[k - 1];
      const next = runs[k + 1];
      const atStart = !prev || prev.ch === "\n";
      const atEnd = !next || next.ch === "\n";
      const afterSpace = prev && prev.ch === " " && out.endsWith(" ");
      out += atStart || atEnd || afterSpace ? "&nbsp;" : " ";
    } else if (r.ch === " ") {
      out += "&nbsp;";
    } else {
      out += escapeHtmlChar(r.ch);
    }
  }
  sync([]);
  if (runs.length && runs[runs.length - 1].ch === "\n") out += "<br>";
  return out;
}

// ---------------------------------------------------------------------------
// HTML parsing helpers (hand-written, no DOMParser), shared with celtx-import.js.
// ---------------------------------------------------------------------------

const NAMED_ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  hellip: "…", mdash: "—", ndash: "–", lsquo: "‘", rsquo: "’",
  ldquo: "“", rdquo: "”", copy: "©", reg: "®", trade: "™",
  eacute: "é", egrave: "è", aacute: "á", agrave: "à", iacute: "í",
  oacute: "ó", uacute: "ú", ntilde: "ñ", ccedil: "ç", uuml: "ü",
  ouml: "ö", auml: "ä", bull: "•", middot: "·", deg: "°",
};

export function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/g, (m, body) => {
    if (body[0] === "#") {
      const cp = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
        try { return String.fromCodePoint(cp); } catch { return m; }
      }
      return m;
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body] : m;
  });
}

// Split HTML into tokens: { type: "text", text } (raw, not decoded), { type: "open", name,
// attrs, selfClosing }, { type: "close", name }; each also carries its source offsets
// { start, end }. Comments, CDATA, doctypes, and processing
// instructions are skipped.
export function tokenizeHtml(html) {
  const tokens = [];
  const s = String(html ?? "");
  let k = 0;
  while (k < s.length) {
    const lt = s.indexOf("<", k);
    if (lt < 0) { tokens.push({ type: "text", text: s.slice(k), start: k, end: s.length }); break; }
    if (lt > k) tokens.push({ type: "text", text: s.slice(k, lt), start: k, end: lt });
    if (s.startsWith("<!--", lt)) {
      const end = s.indexOf("-->", lt + 4);
      k = end < 0 ? s.length : end + 3;
      continue;
    }
    if (s.startsWith("<![CDATA[", lt)) {
      const end = s.indexOf("]]>", lt + 9);
      k = end < 0 ? s.length : end + 3;
      continue;
    }
    if (s[lt + 1] === "!" || s[lt + 1] === "?") {
      const end = s.indexOf(">", lt + 2);
      k = end < 0 ? s.length : end + 1;
      continue;
    }
    const m = /^<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)/.exec(s.slice(lt, lt + 64));
    if (!m) { tokens.push({ type: "text", text: "<", start: lt, end: lt + 1 }); k = lt + 1; continue; }
    // Find the end of the tag, honoring quoted attribute values (which may contain ">").
    let j = lt + m[0].length;
    let quote = null;
    for (; j < s.length; j++) {
      const c = s[j];
      if (quote) { if (c === quote) quote = null; }
      else if (c === '"' || c === "'") quote = c;
      else if (c === ">") break;
    }
    const inner = s.slice(lt + m[0].length, j);
    k = j + 1;
    const name = m[2].toLowerCase();
    if (m[1]) { tokens.push({ type: "close", name, start: lt, end: k }); continue; }
    const attrs = {};
    const attrRe = /([^\s=\/"'>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
    let am;
    while ((am = attrRe.exec(inner))) {
      const val = am[2] ?? am[3] ?? am[4] ?? "";
      attrs[am[1].toLowerCase()] = decodeEntities(val);
    }
    tokens.push({ type: "open", name, attrs, selfClosing: /\/\s*$/.test(inner), start: lt, end: k });
  }
  return tokens;
}

const VOID_TAGS = new Set(["br", "img", "hr", "meta", "link", "input", "wbr"]);

function styleFromTag(name, attrs) {
  const st = { b: false, i: false, u: false };
  if (name === "em" || name === "i") st.i = true;
  if (name === "strong" || name === "b") st.b = true;
  if (name === "u") st.u = true;
  const css = (attrs.style || "").toLowerCase().replace(/\s+/g, "");
  if (/font-style:(italic|oblique)/.test(css)) st.i = true;
  if (/font-weight:(bold|bolder|[6-9]00)/.test(css)) st.b = true;
  if (/text-decoration(-line)?:[^;]*underline/.test(css)) st.u = true;
  return st;
}

// Parse inline HTML into styled characters. Whitespace collapses as HTML renders it;
// &nbsp; becomes a plain space. <br> is a line break; <div> and <p> start a new line.
// Unknown tags are dropped and their text kept. Returns { runs, trailingBreak } where
// trailingBreak says whether the last run is a "\n" that came from a <br>.
export function htmlToStyled(html) {
  const tokens = tokenizeHtml(html);
  const runs = [];
  const stack = []; // { name, st }
  const cur = () => {
    const st = { b: false, i: false, u: false };
    for (const f of stack) for (const key of STYLE_KEYS) if (f.st[key]) st[key] = true;
    return st;
  };
  let lastWasBr = false;
  let pendingSpace = false; // a collapsible whitespace run is waiting to be emitted
  let lastCollapsible = false; // the last run pushed is a collapsed (not &nbsp;) space
  let needBreak = false; // a </div> or </p> was seen; the next content starts a new line
  let skipDepth = 0; // inside <script> or <style>
  const lastCh = () => (runs.length ? runs[runs.length - 1].ch : null);
  const pushChar = (ch, collapsible = false) => {
    runs.push({ ch, ...cur() });
    lastCollapsible = collapsible;
    lastWasBr = false;
  };
  const breakIfNeeded = () => {
    if (needBreak) {
      if (runs.length && lastCh() !== "\n") pushChar("\n");
      needBreak = false;
      pendingSpace = false;
    }
  };
  const flushSpace = () => {
    if (pendingSpace) {
      const prev = lastCh();
      if (prev !== null && prev !== "\n" && !(prev === " " && lastCollapsible)) pushChar(" ", true);
      pendingSpace = false;
    }
  };
  for (const t of tokens) {
    if (t.type === "text") {
      if (skipDepth) continue;
      const text = decodeEntities(t.text);
      for (const ch of text) {
        if (ch === " " || ch === "\n" || ch === "\t" || ch === "\r" || ch === "\f") {
          if (!needBreak) pendingSpace = true;
        } else {
          breakIfNeeded();
          flushSpace();
          pushChar(ch === "\u00a0" ? " " : ch);
        }
      }
    } else if (t.type === "open") {
      if (t.name === "script" || t.name === "style") {
        if (!t.selfClosing) skipDepth++;
        continue;
      }
      if (t.name === "br") {
        breakIfNeeded();
        pendingSpace = false;
        pushChar("\n");
        lastWasBr = true;
        continue;
      }
      if (t.name === "div" || t.name === "p") {
        pendingSpace = false;
        needBreak = false;
        if (runs.length && lastCh() !== "\n") pushChar("\n");
      }
      if (!VOID_TAGS.has(t.name) && !t.selfClosing) {
        flushSpace();
        stack.push({ name: t.name, st: styleFromTag(t.name, t.attrs) });
      }
    } else if (t.type === "close") {
      if (t.name === "script" || t.name === "style") {
        if (skipDepth) skipDepth--;
        continue;
      }
      // Pop back to the matching open tag, if there is one.
      for (let q = stack.length - 1; q >= 0; q--) {
        if (stack[q].name === t.name) {
          // A space before a closing tag stays inside the styled run.
          flushSpace();
          stack.length = q;
          break;
        }
      }
      if (t.name === "div" || t.name === "p") {
        pendingSpace = false;
        needBreak = true;
      }
    }
  }
  // A trailing collapsible space is not rendered by HTML; drop it.
  return { runs, trailingBreak: lastWasBr && lastCh() === "\n" };
}

// Inverse of inlineToHtml. Tolerant of <i>, <b>, styled <span>s, <div>, and &nbsp;.
// One trailing <br> is the browser's empty-line placeholder and is dropped.
export function htmlToInline(html) {
  const { runs, trailingBreak } = htmlToStyled(html);
  if (trailingBreak) runs.pop();
  return styledToInline(runs);
}
