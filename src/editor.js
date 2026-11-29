// Editing surface: one contenteditable container of <p data-type data-id> blocks.
//
// Structural edits (Tab, Enter, Shift+Enter, Backspace and Delete across block edges,
// multi-block deletion, paste, and cut) are done here with Selection and Range, never with
// document.execCommand, so they behave the same in Chrome and iOS Safari. execCommand is
// used only for bold, italic, and underline. Undo and redo are handled here too, because
// the browser's own undo stack cannot follow edits made through the DOM.
//
// Placeholder convention: a block's last leaf, when it is a <br>, is an invisible
// placeholder (that is how browsers render it). A visible line break at the end of a
// block is therefore written as two <br>s. Character offsets count each text character
// and each visible <br> as one.

import {
  BLOCK_TYPES,
  TAB_ORDER,
  TYPE_LABELS,
  cycleType,
  nextTypeOnEnter,
  newId,
  touch,
  inlineToHtml,
  htmlToInline,
  plainText,
} from "./model.js";
import { estimatePages } from "./paginate.js";

const VALID_TYPES = new Set(BLOCK_TYPES);
const AUTOSAVE_MS = 800;
const UNDO_LIMIT = 200;
const TYPING_GAP_MS = 1000;
const TYPING_BURST_MS = 4000;
const BLOCKISH = new Set(["DIV", "P", "H1", "H2", "H3", "H4", "H5", "H6", "LI", "UL", "OL", "BLOCKQUOTE", "PRE", "SECTION", "ARTICLE", "TABLE", "TR", "TD"]);

const TEMPLATE = `
<div class="ed-toolbar" role="toolbar" aria-label="Editor">
  <a class="btn ed-back" href="#/" title="Back to the library">&#8249; Library</a>
  <span class="ed-title"></span>
  <select class="ed-type" aria-label="Element type" title="Element type (Tab cycles)"></select>
  <span class="ed-fmt">
    <button type="button" class="btn fmt" data-cmd="bold" title="Bold (Cmd/Ctrl+B)"><b>B</b></button>
    <button type="button" class="btn fmt" data-cmd="italic" title="Italic (Cmd/Ctrl+I)"><i>I</i></button>
    <button type="button" class="btn fmt" data-cmd="underline" title="Underline (Cmd/Ctrl+U)"><u>U</u></button>
  </span>
  <button type="button" class="btn ed-scenes" aria-expanded="false" title="Scene navigator">Scenes</button>
  <button type="button" class="btn ed-titlepage" title="Edit the title page">Title Page</button>
  <button type="button" class="btn ed-history" title="Earlier versions of this script">History</button>
  <button type="button" class="btn ed-print" title="Print or save as PDF (Cmd/Ctrl+P)">Print</button>
  <span class="ed-status" role="status" aria-live="polite"></span>
</div>
<nav class="ed-nav" hidden aria-label="Scenes">
  <div class="ed-nav-head"><span>Scenes</span><button type="button" class="btn ed-nav-close" aria-label="Close the scene list">&#215;</button></div>
  <ol class="ed-nav-list"></ol>
</nav>
<div class="ed-scroll">
  <section class="title-page" aria-hidden="true">
    <div class="tp-main"><div class="tp-title"></div><div class="tp-by"></div><div class="tp-author"></div></div>
    <div class="tp-foot"><div class="tp-contact"></div><div class="tp-draft"></div></div>
  </section>
  <div class="page">
    <div class="script" contenteditable="true" spellcheck="true" autocapitalize="sentences" role="textbox" aria-multiline="true" aria-label="Script"></div>
  </div>
</div>
<footer class="ed-footer"><span class="ed-pages"></span><span class="ed-sep"> &#183; </span><span class="ed-words"></span></footer>
<div class="typebar" role="toolbar" aria-label="Element type"></div>
`;

export function mountEditor(view, { store, ui }) {
  view.innerHTML = TEMPLATE;
  const $ = (s) => view.querySelector(s);
  const root = $(".script");
  const toolbar = $(".ed-toolbar");
  const typeSelect = $(".ed-type");
  const statusEl = $(".ed-status");
  const titleEl = $(".ed-title");
  const navEl = $(".ed-nav");
  const navList = $(".ed-nav-list");
  const scenesBtn = $(".ed-scenes");
  const pagesEl = $(".ed-pages");
  const wordsEl = $(".ed-words");
  const typebar = $(".typebar");
  const titlePageEl = $(".title-page");

  let doc = null;
  let meta = new Map(); // block id -> { dual, sceneNumber }; carried through edits by id
  let active = false;
  let composing = false;
  let dirty = false;
  let saveTimer = 0;
  let saveChain = Promise.resolve();
  let lastSel = null;
  const undoStack = [];
  const redoStack = [];
  let lastKind = "";
  let lastPush = 0;
  let burstStart = 0;

  try {
    document.execCommand("styleWithCSS", false, false);
  } catch (err) {
    /* not supported everywhere; only affects how bold and italic are written */
  }

  // ---------- toolbar and type bar ----------

  for (const t of BLOCK_TYPES) {
    const o = document.createElement("option");
    o.value = t;
    o.textContent = TYPE_LABELS[t] || t;
    typeSelect.appendChild(o);
  }
  for (const t of TAB_ORDER) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "tb-btn";
    b.dataset.type = t;
    b.textContent = TYPE_LABELS[t] || t;
    typebar.appendChild(b);
  }

  // Buttons that act on the editor must not take focus from it (or close the phone keyboard).
  const keepFocus = (e) => {
    if (e.target.closest("button")) e.preventDefault();
  };
  for (const el of [typebar, $(".ed-fmt")]) {
    el.addEventListener("pointerdown", keepFocus);
    el.addEventListener("mousedown", keepFocus);
  }

  typebar.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-type]");
    if (!b) return;
    ensureEditorSelection();
    structural(() => setTypeOfSelection(b.dataset.type));
  });

  typeSelect.addEventListener("change", () => {
    const t = typeSelect.value;
    ensureEditorSelection();
    structural(() => setTypeOfSelection(t));
  });

  $(".ed-fmt").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-cmd]");
    if (!b) return;
    ensureEditorSelection();
    format(b.dataset.cmd);
  });

  scenesBtn.addEventListener("click", () => toggleNav());
  $(".ed-nav-close").addEventListener("click", () => toggleNav(false));
  navList.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-id]");
    if (!b) return;
    const p = [...root.children].find((x) => x.dataset.id === b.dataset.id);
    if (!p) return;
    p.scrollIntoView({ block: "center" });
    root.focus({ preventScroll: true });
    setCaret(p, 0);
    if (window.matchMedia("(max-width: 819px)").matches) toggleNav(false);
  });

  $(".ed-titlepage").addEventListener("click", () => editTitlePage());
  $(".ed-history").addEventListener("click", () => showHistory());
  $(".ed-print").addEventListener("click", () => printScript());

  function toggleNav(force) {
    const show = typeof force === "boolean" ? force : navEl.hidden;
    navEl.hidden = !show;
    scenesBtn.setAttribute("aria-expanded", String(show));
    view.classList.toggle("nav-open", show);
    if (show) refreshNav();
  }

  // ---------- leaves, offsets, and points ----------

  function isBr(n) {
    return n && n.nodeName === "BR";
  }

  function leaves(node, out = []) {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3) {
        if (c.data.length) out.push(c);
      } else if (isBr(c)) out.push(c);
      else if (c.nodeType === 1) leaves(c, out);
    }
    return out;
  }

  function leafLen(node) {
    let n = 0;
    for (const l of leaves(node)) n += l.nodeType === 3 ? l.data.length : 1;
    return n;
  }

  function blockLen(p) {
    const ls = leaves(p);
    let n = 0;
    for (const l of ls) n += l.nodeType === 3 ? l.data.length : 1;
    if (ls.length && isBr(ls[ls.length - 1])) n -= 1;
    return n;
  }

  function lastLeaf(p) {
    const ls = leaves(p);
    return ls.length ? ls[ls.length - 1] : null;
  }

  function indexOfNode(n) {
    return Array.prototype.indexOf.call(n.parentNode.childNodes, n);
  }

  function offsetIn(p, c, o) {
    const r = document.createRange();
    r.setStart(p, 0);
    try {
      r.setEnd(c, o);
    } catch (err) {
      return 0;
    }
    return Math.min(leafLen(r.cloneContents()), blockLen(p));
  }

  function pointAt(p, n) {
    for (const l of leaves(p)) {
      if (l.nodeType === 3) {
        if (n <= l.data.length) return { c: l, o: n };
        n -= l.data.length;
      } else {
        if (n === 0) return { c: l.parentNode, o: indexOfNode(l) };
        n -= 1;
      }
    }
    return { c: p, o: p.childNodes.length };
  }

  function blockOf(node) {
    if (!node || node === root) return null;
    while (node && node.parentNode !== root) node = node.parentNode;
    return node && node.nodeType === 1 ? node : null;
  }

  function blocks() {
    return [...root.children];
  }

  function newBr() {
    return document.createElement("br");
  }

  function removeLeaf(leaf, upTo) {
    let parent = leaf.parentNode;
    leaf.remove();
    while (parent && parent !== upTo && parent.nodeType === 1 && !leaves(parent).length) {
      const up = parent.parentNode;
      parent.remove();
      parent = up;
    }
  }

  function pruneEmptyInline(p) {
    for (const el of [...p.querySelectorAll("*")]) {
      if (!isBr(el) && el.isConnected && !leaves(el).length) el.remove();
    }
    for (let c = p.firstChild; c; ) {
      const nx = c.nextSibling;
      if (c.nodeType === 3 && !c.data.length) c.remove();
      c = nx;
    }
  }

  // ---------- selection ----------

  function sel() {
    return window.getSelection();
  }

  function selectionInEditor() {
    const s = sel();
    return !!(s && s.rangeCount && root.contains(s.anchorNode) && root.contains(s.focusNode));
  }

  function setCaret(p, n) {
    const pt = pointAt(p, Math.max(0, Math.min(n, blockLen(p))));
    sel().setBaseAndExtent(pt.c, pt.o, pt.c, pt.o);
  }

  function locate(node, off) {
    const kids = root.children;
    if (!kids.length) return null;
    if (node === root) {
      if (off < kids.length) return { i: off, o: 0 };
      return { i: kids.length - 1, o: blockLen(kids[kids.length - 1]) };
    }
    const p = blockOf(node);
    if (!p) return null;
    return { i: Array.prototype.indexOf.call(kids, p), o: offsetIn(p, node, off) };
  }

  function saveSel() {
    if (!selectionInEditor()) return null;
    const s = sel();
    const a = locate(s.anchorNode, s.anchorOffset);
    const f = locate(s.focusNode, s.focusOffset);
    return a && f ? { a, f } : null;
  }

  function restoreSel(saved) {
    if (!saved) return;
    const kids = root.children;
    if (!kids.length) return;
    const pa = kids[Math.min(saved.a.i, kids.length - 1)];
    const pf = kids[Math.min(saved.f.i, kids.length - 1)];
    const a = pointAt(pa, Math.min(saved.a.o, blockLen(pa)));
    const f = pointAt(pf, Math.min(saved.f.o, blockLen(pf)));
    sel().setBaseAndExtent(a.c, a.o, f.c, f.o);
  }

  // If focus left the editor (for example to the type picker), put the caret back.
  function ensureEditorSelection() {
    if (document.activeElement === root && selectionInEditor()) return;
    const saved = selectionInEditor() ? saveSel() : lastSel;
    root.focus({ preventScroll: true });
    if (saved) restoreSel(saved);
    else if (root.firstElementChild) setCaret(root.firstElementChild, 0);
  }

  // Returns the current range with both ends moved off the container itself into blocks.
  function currentRange() {
    if (!selectionInEditor()) return null;
    const r = sel().getRangeAt(0).cloneRange();
    const kids = root.children;
    if (!kids.length) return null;
    if (r.startContainer === root) {
      const p = kids[r.startOffset] || kids[kids.length - 1];
      const pt = kids[r.startOffset] ? pointAt(p, 0) : pointAt(p, blockLen(p));
      r.setStart(pt.c, pt.o);
    }
    if (r.endContainer === root) {
      const p = kids[r.endOffset - 1] || kids[0];
      const pt = kids[r.endOffset - 1] ? pointAt(p, blockLen(p)) : pointAt(p, 0);
      r.setEnd(pt.c, pt.o);
    }
    return r;
  }

  function caretBlock() {
    const r = currentRange();
    return r ? blockOf(r.startContainer) : null;
  }

  function selectedBlocks() {
    const r = currentRange();
    if (!r) return [];
    const sp = blockOf(r.startContainer);
    const ep = blockOf(r.endContainer);
    if (!sp || !ep) return [];
    const out = [];
    for (let p = sp; p; p = p.nextElementSibling) {
      out.push(p);
      if (p === ep) break;
    }
    return out;
  }

  // ---------- block primitives ----------

  function decorate(p) {
    if (p.dataset.type === "parenthetical") {
      const t = p.textContent.trim();
      p.classList.toggle("po", !t.startsWith("("));
      p.classList.toggle("pc", !t.endsWith(")"));
    } else if (p.classList.length) {
      p.classList.remove("po", "pc");
      if (!p.classList.length) p.removeAttribute("class");
    }
  }

  // inlineToHtml already appends the placeholder <br> after a trailing line break.
  function fillBlock(p, text) {
    p.innerHTML = inlineToHtml(text || "");
    if (!lastLeaf(p)) p.appendChild(newBr());
  }

  function makeBlock(type, id, text = "") {
    const p = document.createElement("p");
    p.dataset.type = VALID_TYPES.has(type) ? type : "action";
    p.dataset.id = id || newId();
    fillBlock(p, text);
    decorate(p);
    return p;
  }

  // htmlToInline itself drops the placeholder (one trailing <br>), so the HTML goes in whole.
  function blockText(p) {
    const c = p.cloneNode(true);
    pruneEmptyInline(c);
    return htmlToInline(c.innerHTML);
  }

  function setType(p, type) {
    if (!VALID_TYPES.has(type)) return;
    p.dataset.type = type;
    decorate(p);
  }

  // Splits p at character offset n; p keeps the text before, a new block (same type,
  // new id) gets the text after, and is inserted after p. Returns the new block.
  function split(p, n) {
    const pt = pointAt(p, Math.min(n, blockLen(p)));
    const r = document.createRange();
    r.setStart(pt.c, pt.o);
    r.setEnd(p, p.childNodes.length);
    const frag = r.extractContents();
    const np = document.createElement("p");
    np.dataset.type = p.dataset.type;
    np.dataset.id = newId();
    np.appendChild(frag);
    pruneEmptyInline(p);
    pruneEmptyInline(np);
    // A <br> left at the end of the first part is a visible line break; give it a placeholder.
    const l = lastLeaf(p);
    if (!l || isBr(l)) p.appendChild(newBr());
    if (!lastLeaf(np)) np.appendChild(newBr());
    p.after(np);
    decorate(p);
    decorate(np);
    return np;
  }

  // Appends next's content to prev and removes next; prev's type and id win.
  // Returns the character offset of the join.
  function merge(prev, next) {
    const at = blockLen(prev);
    const l = lastLeaf(prev);
    if (l && isBr(l)) removeLeaf(l, prev);
    while (next.firstChild) prev.appendChild(next.firstChild);
    next.remove();
    pruneEmptyInline(prev);
    if (!lastLeaf(prev)) prev.appendChild(newBr());
    decorate(prev);
    return at;
  }

  // Deletes the range's content, merging across blocks. Leaves the caret at the start.
  function deleteRange(r) {
    const sp = blockOf(r.startContainer);
    const ep = blockOf(r.endContainer);
    if (!sp || !ep) return null;
    const so = offsetIn(sp, r.startContainer, r.startOffset);
    const eo = offsetIn(ep, r.endContainer, r.endOffset);
    const tail = split(ep, eo);
    const spTail = split(sp, so);
    for (let x = spTail; x && x !== tail; ) {
      const nx = x.nextSibling;
      x.remove();
      x = nx;
    }
    merge(sp, tail);
    setCaret(sp, so);
    return sp;
  }

  function insertTextAt(p, n, text) {
    if (!text) return;
    const pt = pointAt(p, Math.min(n, blockLen(p)));
    const r = document.createRange();
    r.setStart(pt.c, pt.o);
    r.collapse(true);
    r.insertNode(document.createTextNode(text));
    pruneEmptyInline(p);
    p.normalize();
    decorate(p);
  }

  // ---------- normalization ----------

  function pinPoint(node, offset) {
    if (node.nodeType === 3) return { node, offset };
    const kids = node.childNodes;
    if (offset < kids.length) return { before: kids[offset] };
    if (kids.length) return { after: kids[kids.length - 1] };
    return { inside: node };
  }

  function unpin(pt) {
    let c;
    let o;
    if (pt.node) {
      if (!pt.node.isConnected) return null;
      c = pt.node;
      o = Math.min(pt.offset, pt.node.length);
    } else if (pt.before) {
      if (!pt.before.isConnected) return null;
      c = pt.before.parentNode;
      o = indexOfNode(pt.before);
    } else if (pt.after) {
      if (!pt.after.isConnected) return null;
      c = pt.after.parentNode;
      o = indexOfNode(pt.after) + 1;
    } else {
      if (!pt.inside.isConnected) return null;
      c = pt.inside;
      o = 0;
    }
    if (!root.contains(c)) return null;
    if (c === root) {
      const kids = root.children;
      if (!kids.length) return null;
      if (kids[o]) return pointAt(kids[o], 0);
      const last = kids[kids.length - 1];
      return pointAt(last, blockLen(last));
    }
    return { c, o };
  }

  function normalize() {
    const s = sel();
    let pins = null;
    if (selectionInEditor()) pins = [pinPoint(s.anchorNode, s.anchorOffset), pinPoint(s.focusNode, s.focusOffset)];
    let structuralChange = false;

    // Pass 1: only <p> children with a valid type and a unique id.
    const seen = new Set();
    let prevType = null;
    let child = root.firstChild;
    while (child) {
      let next = child.nextSibling;
      if (child.nodeType === 1 && child.tagName === "P") {
        fixBlockAttrs(child, prevType, seen);
        prevType = child.dataset.type;
      } else if (child.nodeType === 1 && BLOCKISH.has(child.tagName)) {
        const p = document.createElement("p");
        const t = child.getAttribute("data-type");
        if (t) p.dataset.type = t;
        while (child.firstChild) p.appendChild(child.firstChild);
        root.replaceChild(p, child);
        fixBlockAttrs(p, prevType, seen);
        prevType = p.dataset.type;
        structuralChange = true;
      } else if (child.nodeType === 3 && !child.data.trim()) {
        child.remove();
        structuralChange = true;
      } else if (child.nodeType === 8) {
        child.remove();
      } else {
        // Stray inline content: wrap it, with any inline siblings that follow, in a block.
        const p = document.createElement("p");
        root.insertBefore(p, child);
        let n = child;
        while (n && !(n.nodeType === 1 && (n.tagName === "P" || BLOCKISH.has(n.tagName)))) {
          const nx = n.nextSibling;
          p.appendChild(n);
          n = nx;
        }
        next = n;
        const after = n && n.nodeType === 1 && n.tagName === "P" ? n.dataset.type : null;
        fixBlockAttrs(p, prevType || after, seen);
        prevType = p.dataset.type;
        structuralChange = true;
      }
      child = next;
    }
    if (!root.firstElementChild) {
      root.appendChild(makeBlock("scene", newId(), ""));
      structuralChange = true;
    }
    for (const p of blocks()) {
      if (!lastLeaf(p)) {
        pruneEmptyInline(p);
        p.appendChild(newBr());
      }
    }

    if (pins && structuralChange) {
      const a = unpin(pins[0]);
      const f = unpin(pins[1]) || a;
      if (a) s.setBaseAndExtent(a.c, a.o, f.c, f.o);
      else if (root.firstElementChild) setCaret(root.firstElementChild, 0);
    }

    // Pass 2: blocks holding markup other than em, strong, u, and br are re-rendered
    // from their serialized text, so the DOM stays in the one canonical shape.
    const dirty = new Set();
    for (const el of root.querySelectorAll(":scope > p *")) {
      const tag = el.tagName;
      if (tag === "EM" || tag === "STRONG" || tag === "U") {
        if (el.attributes.length) dirty.add(blockOf(el));
      } else if (tag !== "BR") dirty.add(blockOf(el));
    }
    if (dirty.size && !composing) {
      const saved = saveSel();
      for (const p of dirty) {
        if (p) fillBlock(p, blockText(p));
      }
      restoreSel(saved);
    }
    for (const p of blocks()) decorate(p);
  }

  function fixBlockAttrs(p, fallbackType, seen) {
    if (!VALID_TYPES.has(p.dataset.type)) p.dataset.type = fallbackType && VALID_TYPES.has(fallbackType) ? fallbackType : "action";
    let id = p.dataset.id;
    if (!id || seen.has(id)) {
      id = newId();
      p.dataset.id = id;
    }
    seen.add(id);
    for (const a of [...p.attributes]) {
      if (a.name !== "data-type" && a.name !== "data-id" && a.name !== "class") p.removeAttribute(a.name);
    }
  }

  // ---------- undo ----------

  function snap() {
    return { html: root.innerHTML, sel: saveSel() };
  }

  function pushUndo(kind) {
    const now = Date.now();
    if (kind === "typing" && lastKind === "typing" && now - lastPush < TYPING_GAP_MS && now - burstStart < TYPING_BURST_MS) {
      lastPush = now;
      return;
    }
    undoStack.push(snap());
    if (undoStack.length > UNDO_LIMIT) undoStack.shift();
    redoStack.length = 0;
    if (kind !== lastKind || kind !== "typing") burstStart = now;
    lastKind = kind;
    lastPush = now;
  }

  function applySnap(s) {
    root.innerHTML = s.html;
    root.focus({ preventScroll: true });
    normalize();
    restoreSel(s.sel);
    afterChange();
    revealCaret();
  }

  function undo() {
    if (!undoStack.length) return;
    redoStack.push(snap());
    applySnap(undoStack.pop());
    lastKind = "";
  }

  function redo() {
    if (!redoStack.length) return;
    undoStack.push(snap());
    applySnap(redoStack.pop());
    lastKind = "";
  }

  // ---------- edits ----------

  function structural(fn) {
    pushUndo("struct");
    fn();
    normalize();
    afterChange();
    revealCaret();
  }

  function setTypeOfSelection(type) {
    for (const p of selectedBlocks()) setType(p, type);
  }

  function cycleSelection(backwards) {
    const bs = selectedBlocks();
    if (!bs.length) return;
    // All selected blocks move to the type that follows the first block's type.
    const t = cycleType(bs[0].dataset.type, backwards);
    for (const p of bs) setType(p, t);
  }

  function enter() {
    let r = currentRange();
    if (!r) return;
    if (!r.collapsed) {
      deleteRange(r);
      r = currentRange();
    }
    const p = blockOf(r.startContainer);
    if (!p) return;
    const n = offsetIn(p, r.startContainer, r.startOffset);
    const type = p.dataset.type;
    if (blockLen(p) === 0 && type !== "action") {
      setType(p, "action");
      setCaret(p, 0);
      return;
    }
    if (n === 0 && blockLen(p) > 0) {
      // Caret at the start of a filled block: open an empty line above, keeping this block's type.
      p.before(makeBlock(type, newId(), ""));
      setCaret(p, 0);
      return;
    }
    const np = split(p, n);
    setType(np, nextTypeOnEnter(type));
    setCaret(np, 0);
  }

  function lineBreak() {
    let r = currentRange();
    if (!r) return;
    if (!r.collapsed) {
      deleteRange(r);
      r = currentRange();
    }
    const p = blockOf(r.startContainer);
    if (!p) return;
    const n = offsetIn(p, r.startContainer, r.startOffset);
    const pt = pointAt(p, n);
    const rr = document.createRange();
    rr.setStart(pt.c, pt.o);
    rr.collapse(true);
    const br = newBr();
    rr.insertNode(br);
    if (lastLeaf(p) === br) p.appendChild(newBr());
    pruneEmptyInline(p);
    setCaret(p, n + 1);
  }

  function atBlockStart(r) {
    const p = blockOf(r.startContainer);
    return p && r.collapsed && offsetIn(p, r.startContainer, r.startOffset) === 0;
  }

  function atBlockEnd(r) {
    const p = blockOf(r.startContainer);
    return p && r.collapsed && offsetIn(p, r.startContainer, r.startOffset) >= blockLen(p);
  }

  function backspaceMerge() {
    const p = caretBlock();
    const prev = p && p.previousElementSibling;
    if (!prev) return;
    const at = merge(prev, p);
    setCaret(prev, at);
  }

  function forwardMerge() {
    const p = caretBlock();
    const next = p && p.nextElementSibling;
    if (!next) return;
    const at = merge(p, next);
    setCaret(p, at);
  }

  function insertPlainText(text) {
    const lines = text.replace(/\r\n?/g, "\n").replace(/\t/g, " ").split("\n");
    // Blank lines between pasted paragraphs are dropped: element spacing already supplies them.
    const ls = lines.length > 1 ? lines.filter((l) => l.trim() !== "") : lines;
    if (!ls.length || (ls.length === 1 && !ls[0])) return;
    let r = currentRange();
    if (!r) return;
    if (!r.collapsed) {
      deleteRange(r);
      r = currentRange();
    }
    const p = blockOf(r.startContainer);
    if (!p) return;
    const n = offsetIn(p, r.startContainer, r.startOffset);
    if (ls.length === 1) {
      insertTextAt(p, n, ls[0]);
      setCaret(p, n + ls[0].length);
      return;
    }
    const type = p.dataset.type;
    const tail = split(p, n);
    insertTextAt(p, n, ls[0]);
    let prev = p;
    for (const line of ls.slice(1, -1)) {
      const np = makeBlock(type, newId(), "");
      insertTextAt(np, 0, line);
      prev.after(np);
      prev = np;
    }
    const last = ls[ls.length - 1];
    insertTextAt(tail, 0, last);
    setCaret(tail, last.length);
  }

  function rangePlainText(r) {
    const frag = r.cloneContents();
    const text = (node) => {
      let s = "";
      for (const l of leaves(node)) s += l.nodeType === 3 ? l.data : "\n";
      return s;
    };
    const ps = [...frag.childNodes].filter((n) => n.nodeType === 1 && n.tagName === "P");
    if (!ps.length) return text(frag);
    return ps
      .map((p) => {
        const l = lastLeaf(p);
        if (l && isBr(l)) l.remove();
        return text(p);
      })
      .join("\n");
  }

  function format(cmd) {
    pushUndo("struct");
    try {
      document.execCommand(cmd, false, null);
    } catch (err) {
      ui.banner(`Could not apply ${cmd}: ${err.message}`, "error");
    }
    // execCommand fires an input event, which normalizes and schedules a save.
  }

  // ---------- events ----------

  root.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    const mod = (e.metaKey || e.ctrlKey) && !e.altKey;
    if (e.key === "Tab" && !mod) {
      e.preventDefault();
      structural(() => cycleSelection(e.shiftKey));
      return;
    }
    if (e.key === "Enter" && !mod && !e.altKey) {
      e.preventDefault();
      structural(() => (e.shiftKey ? lineBreak() : enter()));
      return;
    }
    if (e.key === "Backspace" || e.key === "Delete") {
      const r = currentRange();
      if (!r) return;
      const multi = blockOf(r.startContainer) !== blockOf(r.endContainer);
      if (multi) {
        e.preventDefault();
        structural(() => deleteRange(r));
      } else if (e.key === "Backspace" && atBlockStart(r)) {
        e.preventDefault();
        structural(() => backspaceMerge());
      } else if (e.key === "Delete" && atBlockEnd(r)) {
        e.preventDefault();
        structural(() => forwardMerge());
      }
      return;
    }
    if (mod) {
      const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      const digit = /^Digit([1-8])$/.exec(e.code || "");
      if (k === "b" || k === "i" || k === "u") {
        e.preventDefault();
        format({ b: "bold", i: "italic", u: "underline" }[k]);
      } else if (digit || /^[1-8]$/.test(k)) {
        e.preventDefault();
        const idx = Number(digit ? digit[1] : k) - 1;
        if (TAB_ORDER[idx]) structural(() => setTypeOfSelection(TAB_ORDER[idx]));
      } else if (k === "z") {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if (k === "y" && e.ctrlKey) {
        e.preventDefault();
        redo();
      }
    }
  });

  // Fallback for soft keyboards whose keydown events do not identify the key.
  root.addEventListener("beforeinput", (e) => {
    if (composing || e.isComposing) return;
    const t = e.inputType || "";
    if (t === "historyUndo") {
      e.preventDefault();
      undo();
      return;
    }
    if (t === "historyRedo") {
      e.preventDefault();
      redo();
      return;
    }
    if (t === "insertParagraph") {
      e.preventDefault();
      structural(() => enter());
      return;
    }
    if (t === "insertLineBreak") {
      e.preventDefault();
      structural(() => lineBreak());
      return;
    }
    const r = currentRange();
    if (!r) return;
    const multi = blockOf(r.startContainer) !== blockOf(r.endContainer);
    if (t.startsWith("delete") && t !== "deleteByDrag") {
      if (multi) {
        e.preventDefault();
        structural(() => deleteRange(r));
        return;
      }
      if (t.includes("Backward") && atBlockStart(r)) {
        e.preventDefault();
        structural(() => backspaceMerge());
        return;
      }
      if (t.includes("Forward") && atBlockEnd(r)) {
        e.preventDefault();
        structural(() => forwardMerge());
        return;
      }
    }
    if (t === "insertText" && multi && typeof e.data === "string") {
      e.preventDefault();
      structural(() => {
        deleteRange(r);
        const p = caretBlock();
        const rr = currentRange();
        const n = offsetIn(p, rr.startContainer, rr.startOffset);
        insertTextAt(p, n, e.data);
        setCaret(p, n + e.data.length);
      });
      return;
    }
    if (t === "insertFromPaste" || t === "insertFromPasteAsQuotation") {
      // The paste event handles pasting; this only fires if that handler did not.
      e.preventDefault();
      const text = e.dataTransfer ? e.dataTransfer.getData("text/plain") : e.data || "";
      structural(() => insertPlainText(text));
      return;
    }
    pushUndo("typing");
  });

  root.addEventListener("input", () => {
    if (composing) return;
    normalize();
    afterChange();
  });

  root.addEventListener("compositionstart", () => {
    composing = true;
    pushUndo("typing");
  });
  root.addEventListener("compositionend", () => {
    composing = false;
    normalize();
    afterChange();
  });

  root.addEventListener("paste", (e) => {
    e.preventDefault();
    const text = e.clipboardData ? e.clipboardData.getData("text/plain") : "";
    structural(() => insertPlainText(text));
  });

  root.addEventListener("copy", (e) => {
    const r = currentRange();
    if (!r || r.collapsed || !e.clipboardData) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", rangePlainText(r));
  });

  root.addEventListener("cut", (e) => {
    const r = currentRange();
    if (!r || r.collapsed || !e.clipboardData) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", rangePlainText(r));
    structural(() => deleteRange(r));
  });

  // A drag that starts inside the script is a native move (normalization tidies it);
  // anything dropped from outside is inserted as plain text, like paste.
  let internalDrag = false;
  root.addEventListener("dragstart", () => {
    internalDrag = true;
  });
  root.addEventListener("dragend", () => {
    internalDrag = false;
  });
  root.addEventListener("drop", (e) => {
    if (internalDrag || !e.dataTransfer) {
      pushUndo("struct");
      return;
    }
    const text = e.dataTransfer.getData("text/plain");
    e.preventDefault();
    let range = null;
    if (document.caretRangeFromPoint) range = document.caretRangeFromPoint(e.clientX, e.clientY);
    else if (document.caretPositionFromPoint) {
      const pos = document.caretPositionFromPoint(e.clientX, e.clientY);
      if (pos) {
        range = document.createRange();
        range.setStart(pos.offsetNode, pos.offset);
      }
    }
    if (range && root.contains(range.startContainer)) sel().setBaseAndExtent(range.startContainer, range.startOffset, range.startContainer, range.startOffset);
    structural(() => insertPlainText(text));
  });

  document.addEventListener("selectionchange", () => {
    if (!active || !selectionInEditor()) return;
    lastSel = saveSel();
    updateCurrentType();
  });

  document.addEventListener("keydown", (e) => {
    if (!active) return;
    const mod = (e.metaKey || e.ctrlKey) && !e.altKey;
    if (!mod) return;
    const k = e.key.toLowerCase();
    if (k === "s") {
      e.preventDefault();
      if (doc) dirty = true;
      flush();
    } else if (k === "p") {
      e.preventDefault();
      printScript();
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (active && document.visibilityState === "hidden") flush();
  });
  window.addEventListener("pagehide", () => {
    if (active) flush();
  });
  window.addEventListener("beforeprint", () => {
    if (active) preparePrint();
  });

  // Keep the phone type bar above the on-screen keyboard.
  function placeTypebar() {
    const vv = window.visualViewport;
    if (!vv) return;
    const hidden = Math.max(0, window.innerHeight - (vv.height + vv.offsetTop));
    typebar.style.transform = hidden ? `translateY(${-hidden}px)` : "";
  }
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", placeTypebar);
    window.visualViewport.addEventListener("scroll", placeTypebar);
  }

  function typebarShown() {
    return getComputedStyle(typebar).display !== "none";
  }

  function revealCaret() {
    const s = sel();
    if (!s.rangeCount || !selectionInEditor()) return;
    const r = s.getRangeAt(0).cloneRange();
    r.collapse(false);
    let rect = r.getClientRects()[0];
    if (!rect || (!rect.height && !rect.top)) {
      const p = blockOf(r.startContainer);
      if (!p) return;
      rect = p.getBoundingClientRect();
    }
    const vv = window.visualViewport;
    const top = vv ? vv.offsetTop : 0;
    const height = vv ? vv.height : window.innerHeight;
    const barH = typebarShown() ? typebar.offsetHeight : 0;
    const footer = $(".ed-footer");
    const footH = footer && getComputedStyle(footer).position === "fixed" ? footer.offsetHeight : 0;
    const minY = top + toolbar.offsetHeight + 8;
    const maxY = top + height - Math.max(barH, footH) - 12;
    if (rect.bottom > maxY) window.scrollBy(0, rect.bottom - maxY);
    else if (rect.top < minY) window.scrollBy(0, rect.top - minY);
  }

  // ---------- state, saving, and derived views ----------

  function afterChange() {
    updateCurrentType();
    scheduleSave();
  }

  function updateCurrentType() {
    const p = caretBlock();
    const t = p ? p.dataset.type : "";
    if (t && typeSelect.value !== t) typeSelect.value = t;
    for (const b of typebar.children) {
      const on = b.dataset.type === t;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", String(on));
      if (on && typebarShown() && (b.offsetLeft < typebar.scrollLeft || b.offsetLeft + b.offsetWidth > typebar.scrollLeft + typebar.clientWidth)) {
        typebar.scrollTo({ left: b.offsetLeft - 8, behavior: "smooth" });
      }
    }
  }

  function setStatus(kind, text) {
    statusEl.className = `ed-status ${kind}`;
    statusEl.textContent = text;
  }

  function scheduleSave() {
    if (!doc) return;
    dirty = true;
    setStatus("saving", "Saving…");
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => flush(), AUTOSAVE_MS);
  }

  function readBlocks() {
    return blocks().map((p) => {
      const m = meta.get(p.dataset.id) || {};
      return {
        id: p.dataset.id,
        type: p.dataset.type,
        text: blockText(p),
        dual: !!m.dual,
        sceneNumber: m.sceneNumber || "",
      };
    });
  }

  function flush() {
    clearTimeout(saveTimer);
    saveTimer = 0;
    if (!doc) return saveChain;
    if (!dirty) return saveChain;
    dirty = false;
    let blocksNow;
    try {
      blocksNow = readBlocks();
    } catch (err) {
      dirty = true;
      setStatus("error", "Not saved");
      ui.banner(`Could not read the script for saving: ${err.message}`, "error");
      return saveChain;
    }
    doc.blocks = blocksNow;
    touch(doc);
    refreshDerived();
    const target = doc;
    setStatus("saving", "Saving…");
    saveChain = saveChain
      .then(() => store.save(target))
      .then(
        () => {
          if (target === doc && !dirty) setStatus("saved", "Saved");
        },
        (err) => {
          if (target === doc) dirty = true;
          setStatus("error", "Not saved");
          ui.banner(`Saving failed: ${err && err.message ? err.message : err}`, "error");
        }
      );
    return saveChain;
  }

  function refreshDerived() {
    if (!doc) return;
    let pages = "?";
    try {
      pages = estimatePages(doc);
    } catch (err) {
      console.error(err);
    }
    let words = 0;
    for (const b of doc.blocks) {
      const t = plainText(b.text).trim();
      if (t) words += t.split(/\s+/).length;
    }
    pagesEl.textContent = `${pages} ${pages === 1 ? "page" : "pages"}`;
    wordsEl.textContent = `${words.toLocaleString()} ${words === 1 ? "word" : "words"}`;
    if (!navEl.hidden) refreshNav();
  }

  function refreshNav() {
    navList.replaceChildren();
    for (const p of blocks()) {
      if (p.dataset.type !== "scene") continue;
      const li = document.createElement("li");
      const b = document.createElement("button");
      b.type = "button";
      b.dataset.id = p.dataset.id;
      const m = meta.get(p.dataset.id);
      const num = m && m.sceneNumber ? `${m.sceneNumber}. ` : "";
      b.textContent = num + (plainText(blockText(p)).trim() || "(empty scene heading)");
      li.appendChild(b);
      navList.appendChild(li);
    }
    if (!navList.children.length) {
      const li = document.createElement("li");
      li.className = "empty";
      li.textContent = "No scene headings yet.";
      navList.appendChild(li);
    }
  }

  function render() {
    meta = new Map();
    const ps = [];
    for (const b of doc.blocks || []) {
      const id = b.id || newId();
      meta.set(id, { dual: !!b.dual, sceneNumber: b.sceneNumber || "" });
      ps.push(makeBlock(b.type, id, b.text || ""));
    }
    root.replaceChildren(...ps);
    normalize();
    titleEl.textContent = doc.title || "Untitled";
    document.title = `${doc.title || "Untitled"} – Screenwriter`;
    renderTitlePage();
  }

  function renderTitlePage() {
    const tp = doc.titlePage || {};
    const any = ["title", "author", "contact", "draft"].some((k) => (tp[k] || "").trim());
    titlePageEl.classList.toggle("has-content", any);
    titlePageEl.querySelector(".tp-title").textContent = tp.title || "";
    // An author field that already carries its own byline ("By A. Writer") gets no second one.
    titlePageEl.querySelector(".tp-by").textContent = tp.author && !/^\s*(written\s+)?by\b/i.test(tp.author) ? "Written by" : "";
    titlePageEl.querySelector(".tp-author").textContent = tp.author || "";
    titlePageEl.querySelector(".tp-contact").textContent = tp.contact || "";
    titlePageEl.querySelector(".tp-draft").textContent = tp.draft || "";
  }

  // ---------- dialogs and actions ----------

  async function editTitlePage() {
    if (!doc) return;
    const tp = Object.assign({ title: "", author: "", contact: "", draft: "" }, doc.titlePage || {});
    const form = document.createElement("div");
    form.className = "form-grid";
    const fields = {};
    for (const [key, label, multi] of [
      ["title", "Title", false],
      ["author", "Author", false],
      ["contact", "Contact", true],
      ["draft", "Draft", false],
    ]) {
      const l = document.createElement("label");
      l.textContent = label;
      const input = document.createElement(multi ? "textarea" : "input");
      if (!multi) input.type = "text";
      else input.rows = 3;
      input.value = tp[key] || "";
      input.name = key;
      l.appendChild(input);
      form.appendChild(l);
      fields[key] = input;
    }
    const result = await ui.dialog({
      title: "Title page",
      body: form,
      buttons: [
        { label: "Cancel", value: null },
        { label: "Save", primary: true, value: () => Object.fromEntries(Object.entries(fields).map(([k, el]) => [k, el.value])) },
      ],
    });
    if (!result) return;
    doc.titlePage = result;
    renderTitlePage();
    dirty = true;
    flush();
  }

  async function showHistory() {
    if (!doc || !store.history) return;
    await flush();
    let entries;
    try {
      entries = await store.history(doc.id);
    } catch (err) {
      ui.banner(`Could not read this script's history: ${err.message}`, "error");
      return;
    }
    const body = (finish) => {
      const wrap = document.createElement("div");
      if (!entries.length) {
        wrap.textContent = "No earlier versions are stored yet. One is kept when a script is opened and every five minutes while it is edited.";
        return wrap;
      }
      const intro = document.createElement("p");
      intro.textContent = "Restoring replaces the current text. The current version is kept in this list first, so a restore can be undone.";
      wrap.appendChild(intro);
      const ol = document.createElement("ol");
      ol.className = "history-list";
      entries.forEach((h, i) => {
        const li = document.createElement("li");
        const span = document.createElement("span");
        const when = new Date(h.at);
        const words = (h.doc.blocks || []).reduce((n, b) => n + (plainText(b.text || "").trim() ? plainText(b.text).trim().split(/\s+/).length : 0), 0);
        span.textContent = `${when.toLocaleString()} – ${words.toLocaleString()} words`;
        const b = document.createElement("button");
        b.type = "button";
        b.className = "btn";
        b.textContent = "Restore";
        b.addEventListener("click", () => finish(i));
        li.append(span, b);
        ol.appendChild(li);
      });
      wrap.appendChild(ol);
      return wrap;
    };
    const pick = await ui.dialog({ title: "History", body, buttons: [{ label: "Close", value: null }] });
    if (pick === null || pick === undefined) return;
    const chosen = entries[pick];
    if (!chosen) return;
    try {
      if (store.snapshot) await store.snapshot(doc);
    } catch (err) {
      ui.banner(`Could not keep the current version before restoring, so nothing was changed: ${err.message}`, "error");
      return;
    }
    pushUndo("struct");
    const keep = { id: doc.id, created: doc.created, trashed: doc.trashed, group: doc.group };
    doc.blocks = chosen.doc.blocks || [];
    doc.titlePage = chosen.doc.titlePage || doc.titlePage;
    Object.assign(doc, keep);
    render();
    root.focus({ preventScroll: true });
    if (root.firstElementChild) setCaret(root.firstElementChild, 0);
    dirty = true;
    flush();
    ui.banner(`Restored the version from ${new Date(chosen.at).toLocaleString()}.`, "info");
  }

  function preparePrint() {
    renderTitlePage();
    for (const p of blocks()) {
      if (p.dataset.type !== "dialogue") continue;
      const text = plainText(blockText(p));
      const lines = text.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 35)), 0);
      p.classList.toggle("keep", lines <= 4);
    }
  }

  async function printScript() {
    await flush();
    preparePrint();
    window.print();
  }

  // ---------- public interface ----------

  async function open(id) {
    await close();
    let loaded;
    try {
      loaded = await store.load(id);
    } catch (err) {
      ui.banner(`Could not open the script: ${err.message}`, "error");
      return false;
    }
    if (!loaded) {
      ui.banner(`No script with id "${id}" is stored in this browser.`, "error");
      return false;
    }
    doc = loaded;
    active = true;
    undoStack.length = 0;
    redoStack.length = 0;
    lastKind = "";
    lastSel = null;
    dirty = false;
    toggleNav(false);
    render();
    refreshDerived();
    setStatus("saved", "Saved");
    placeTypebar();
    if (doc.trashed) ui.banner(`"${doc.title || "Untitled"}" is in the Trash. Restore it from the Trash view to keep it.`, "warn");
    if (store.snapshot) {
      store.snapshot(doc).catch((err) => ui.banner(`Could not take the on-open history snapshot: ${err.message}`, "error"));
    }
    const fine = window.matchMedia("(pointer: fine)").matches;
    if (fine) {
      root.focus({ preventScroll: true });
      if (root.firstElementChild) setCaret(root.firstElementChild, 0);
    }
    window.scrollTo(0, 0);
    return true;
  }

  async function close() {
    if (!doc) return;
    await flush();
    active = false;
    doc = null;
    root.replaceChildren();
    document.title = "Screenwriter";
  }

  // Called when sync replaced the open script with a newer version from another device.
  // Unsaved edits are flushed first (the sync layer then keeps them as a conflict copy);
  // otherwise the new version is shown in place, keeping the scroll position and caret.
  // Returns "reloaded", "flushed", "missing", "busy", or "none".
  async function reload() {
    if (!doc) return "none";
    if (dirty) {
      await flush();
      return "flushed";
    }
    await saveChain;
    const id = doc.id;
    let fresh;
    try {
      fresh = await store.load(id);
    } catch (err) {
      ui.banner(`Could not load the newer version of the script: ${err.message}`, "error");
      return "busy";
    }
    if (!fresh) return "missing";
    if (!doc || doc.id !== id || dirty) return "busy";
    const y = window.scrollY;
    const caret = saveSel();
    doc = fresh;
    undoStack.length = 0;
    redoStack.length = 0;
    lastKind = "";
    lastSel = null;
    render();
    refreshDerived();
    setStatus("saved", "Saved");
    window.scrollTo(0, y);
    if (caret) {
      try {
        restoreSel(caret);
      } catch (err) {
        /* the caret could not be placed in the new text; scrolling is kept */
      }
    }
    return "reloaded";
  }

  return { open, close, flush, reload, get doc() { return doc; }, get dirty() { return dirty; } };
}
