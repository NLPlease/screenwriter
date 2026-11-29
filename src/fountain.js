// fountain.js — Fountain (https://fountain.io) export and import for scriptdoc/1.
// PURE: string and object in, string and object out.
//
// Inline emphasis needs no translation: scriptdoc text already uses Fountain's *italic*,
// **bold**, _underline_, and backslash escapes.
//
// Type mapping (scriptdoc -> Fountain -> scriptdoc):
//   scene          scene heading ("." forced when it does not start with INT/EXT/EST/I/E);
//                  sceneNumber is written as a trailing "#12#" and read back
//   action         action ("!" forced when its first line would read as something else)
//   character      character ("@" forced when it would not read as one); dual: "^" on the
//                  second character of a dual pair
//   dialogue,      dialogue and parentheticals under the character. Two dialogue blocks in a
//   parenthetical  row are separated by a line of exactly two spaces, Fountain's in-dialogue
//                  blank line. A parenthetical is written wrapped in ( ), adding whichever
//                  parenthesis the text lacks, so it comes back with both.
//   transition     transition (">" forced unless it ends in "TO:")
//   act            centered text "> ACT ONE <"; centered text reads back as act
//   shot           action, written in uppercase (Fountain has no shot element)
//   text           action (Fountain has no generic text element)
//   caption        action (Fountain has no caption element)
// So shot, text, and caption come back as action; every other type survives.
//
// Empty blocks use bare forced markers: "." (scene), "!" (action), "@" (character),
// ">" (transition), "> <" (act), "()" (parenthetical). Dialogue or a parenthetical with no
// character before it is written under a bare "@" line, and a bare "@" followed by
// dialogue reads back as that dialogue with no character block.
//
// Known limits, none of which occur in the Celtx library:
//   - A line break inside a scene heading, character, transition, act, or parenthetical
//     becomes a space (those Fountain elements are one line).
//   - A blank line inside a dialogue block splits it into two dialogue blocks.
//   - A dialogue line that is entirely "(...)" reads back as a parenthetical.
//   - An empty character directly followed by dialogue reads back as dialogue without a
//     character block.
//   - Text containing "[[" or "/*" is read back with Fountain's note or boneyard removed.

import { newId, plainText } from "./model.js";

// Block types that Fountain cannot represent, and what they become.
export const FOUNTAIN_TYPE_MAP = { shot: "action", text: "action", caption: "action" };

const TITLE_KEYS = {
  title: "title",
  author: "author",
  authors: "author",
  contact: "contact",
  "draft date": "draft",
};
const TITLE_OUT = [["title", "Title"], ["author", "Author"], ["contact", "Contact"], ["draft", "Draft date"]];
const TITLE_KEY_RE = /^(title|credit|author|authors|source|draft date|date|contact|copyright|notes|revision)\s*:/i;

const SCENE_RE = /^(int|ext|est|int\.?\/ext|i\/e)[. ]/i;
const SCENE_NUMBER_RE = /\s*#([A-Za-z0-9.\-]+)#\s*$/;
const SEP = "  "; // Fountain's intentional blank line inside dialogue

const hasUpperLetter = (s) => /\p{Lu}/u.test(s);
const hasLowerLetter = (s) => /\p{Ll}/u.test(s);
const isAllCaps = (s) => hasUpperLetter(s) && !hasLowerLetter(s);
const isBlank = (line) => line.trim() === "" && line !== SEP;

// How the parser reads the first line of a paragraph. `hasRest` says whether more
// non-blank lines follow it in the same paragraph; `isFirst` whether it is the first
// paragraph of the file (where a title page may start).
// Forcing markers are read from the raw line; content tests use the plain text.
function classifyFirstLine(line, hasRest, isFirst) {
  const r = line.trimStart();
  const t = plainText(line).trim();
  if (isFirst && TITLE_KEY_RE.test(r)) return "titlepage";
  if (/^={3,}$/.test(r.trimEnd())) return "pagebreak";
  if (r.startsWith("!")) return "action!";
  if (r.startsWith("@")) return "character@";
  if (r.startsWith("~")) return "lyric";
  if (r.startsWith("#")) return "section";
  if (r.startsWith("=")) return "synopsis";
  if (r.startsWith(".") && r[1] !== ".") return "scene.";
  const rt = r.trimEnd();
  if (rt.startsWith(">") && rt.endsWith("<") && rt.length >= 2) return "act";
  if (rt.startsWith(">")) return "transition>";
  if (SCENE_RE.test(t)) return "scene";
  if (!hasRest && isAllCaps(t) && t.endsWith("TO:")) return "transition";
  const name = t.replace(/\s*\^$/, "");
  if (hasRest && isAllCaps(name)) return "character";
  return "action";
}

const oneLine = (text) => text.replace(/\n/g, " ");
const upper = (text) => text.toUpperCase();

function wrapParen(text) {
  const t = oneLine(text);
  const p = plainText(t);
  return (p.startsWith("(") ? "" : "(") + t + (p.endsWith(")") ? "" : ")");
}

// Lines of a multi-line block; an empty line inside it is written as the two-space line.
const blockLines = (text) => text.split("\n").map((l) => (l === "" ? SEP : l));

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

export function toFountain(doc) {
  const out = []; // paragraphs, joined by blank lines
  const tp = doc.titlePage || {};
  const titleLines = [];
  for (const [key, label] of TITLE_OUT) {
    const v = (tp[key] || "").trim();
    if (!v) continue;
    const lines = v.split("\n");
    if (lines.length === 1) titleLines.push(`${label}: ${v}`);
    // Fountain title pages cannot hold blank lines, so empty lines inside a value are dropped.
    else titleLines.push(`${label}:`, ...lines.filter((l) => l.trim()).map((l) => `    ${l.trim()}`));
  }
  if (titleLines.length) out.push(titleLines.join("\n"));

  const blocks = doc.blocks || [];
  let lastCharDual = false; // the most recent character was dual and had no caret
  for (let k = 0; k < blocks.length; k++) {
    const b = blocks[k];
    const isFirst = out.length === 0;
    const type = b.type;
    const text = b.text || "";

    if (type === "character" || type === "dialogue" || type === "parenthetical") {
      // A dialogue group: the character (or a bare "@") and its dialogue and parentheticals.
      let head;
      let start = k;
      if (type === "character") {
        start = k + 1;
        const name = oneLine(upper(text));
        let caret = false;
        if (b.dual) {
          caret = lastCharDual;
          lastCharDual = !caret;
        } else {
          lastCharDual = false;
        }
        head = { name, caret };
      } else {
        head = null; // dialogue with no character before it
      }
      let end = start;
      while (end < blocks.length && (blocks[end].type === "dialogue" || blocks[end].type === "parenthetical")) end++;
      const body = [];
      for (let j = start; j < end; j++) {
        const bb = blocks[j];
        if (bb.type === "parenthetical") {
          body.push(wrapParen(bb.text || ""));
        } else {
          const t = bb.text || "";
          if (t !== "") body.push(...blockLines(t));
          const next = blocks[j + 1];
          if (t === "" || (j + 1 < end && next.type === "dialogue")) body.push(SEP);
        }
      }
      let headLine;
      if (head) {
        const plainLine = head.name + (head.caret ? " ^" : "");
        const forced = head.name === "" || body.length === 0 ||
          classifyFirstLine(plainLine, true, isFirst) !== "character";
        headLine = (forced ? "@" : "") + plainLine;
      } else {
        headLine = "@";
      }
      out.push([headLine, ...body].join("\n"));
      k = end - 1;
      continue;
    }
    lastCharDual = false;

    if (type === "scene") {
      const t = oneLine(upper(text));
      const num = b.sceneNumber ? ` #${b.sceneNumber}#` : "";
      const forced = t === "" || classifyFirstLine(t, false, isFirst) !== "scene";
      out.push((forced ? "." : "") + t + num);
    } else if (type === "transition") {
      const t = oneLine(upper(text));
      const forced = t === "" || classifyFirstLine(t, false, isFirst) !== "transition";
      out.push((forced ? ">" : "") + t);
    } else if (type === "act") {
      out.push(`> ${oneLine(upper(text))} <`);
    } else {
      // action, and the types Fountain lacks: shot, text, caption.
      const t = type === "shot" ? upper(text) : text;
      const lines = blockLines(t);
      const forced = t === "" || classifyFirstLine(lines[0], lines.length > 1, isFirst) !== "action";
      if (forced) lines[0] = "!" + (lines[0] === SEP ? "" : lines[0]);
      out.push(lines.join("\n"));
    }
  }
  return out.join("\n\n") + "\n";
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

function stripNotesAndBoneyard(src) {
  const NOTE = "\u0000";
  let s = src.replace(/\/\*[\s\S]*?\*\//g, NOTE).replace(/\[\[[\s\S]*?\]\]/g, NOTE);
  // A line that held only notes disappears entirely instead of becoming a blank line.
  s = s.split("\n").filter((l) => !(l.includes(NOTE) && l.replace(/\u0000/g, "").trim() === "")).join("\n");
  return s.replace(/\u0000/g, "");
}

// fromFountain(text, info) -> scriptdoc/1. info: { id, title, kind, group, created,
// updated, trashed } (all optional).
export function fromFountain(text, info = {}) {
  let src = String(text ?? "").replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  src = stripNotesAndBoneyard(src);
  const lines = src.split("\n").map((l) => (l === SEP ? l : l.replace(/\s+$/, "")));

  // Paragraphs: runs of non-blank lines.
  const paras = [];
  let cur = [];
  for (const l of lines) {
    if (isBlank(l)) { if (cur.length) paras.push(cur); cur = []; }
    else cur.push(l);
  }
  if (cur.length) paras.push(cur);

  const titlePage = { title: "", author: "", contact: "", draft: "" };
  const blocks = [];
  const add = (type, text, extra = {}) => {
    blocks.push({ id: `f${blocks.length + 1}`, type, text, dual: false, sceneNumber: "", ...extra });
  };
  let lastCharIndex = -1;

  const readTitlePage = (para) => {
    let key = null;
    for (const l of para) {
      const m = /^([A-Za-z][A-Za-z ]*?)\s*:\s*(.*)$/.exec(l);
      if (m && !/^\s/.test(l)) {
        key = TITLE_KEYS[m[1].toLowerCase()] || null;
        if (key) titlePage[key] = m[2].trim();
      } else if (key) {
        titlePage[key] = titlePage[key] ? `${titlePage[key]}\n${l.trim()}` : l.trim();
      }
    }
  };

  const readGroup = (name, bodyLines, forced) => {
    // A bare "@" followed by dialogue carries dialogue that has no character.
    if (!(forced && name === "" && bodyLines.length > 0)) {
      let n = name;
      let dual = false;
      if (/\s*\^$/.test(n)) {
        n = n.replace(/\s*\^$/, "");
        dual = true;
        if (lastCharIndex >= 0) blocks[lastCharIndex].dual = true;
      }
      add("character", n.trim(), { dual });
      lastCharIndex = blocks.length - 1;
    }
    let dlg = null; // lines of the open dialogue block
    const closeDialogue = () => { add("dialogue", (dlg || []).join("\n")); dlg = null; };
    for (const raw of bodyLines) {
      if (raw === SEP) { closeDialogue(); continue; }
      const l = raw.trim();
      const p = plainText(l);
      if (p.startsWith("(") && p.endsWith(")")) {
        if (dlg) closeDialogue();
        add("parenthetical", l);
      } else {
        (dlg ||= []).push(l);
      }
    }
    if (dlg) closeDialogue();
  };

  const readPara = (para, isFirst) => {
    const [first, ...rest] = para;
    const kind = classifyFirstLine(first, rest.length > 0, isFirst);
    const again = () => { if (rest.length) readPara(rest, false); };
    const actionText = (ls) => ls.map((l) => (l === SEP ? "" : l)).join("\n");
    switch (kind) {
      case "titlepage": readTitlePage(para); return;
      case "pagebreak": case "section": case "synopsis": again(); return;
      case "action!": add("action", actionText([first.trimStart().slice(1), ...rest])); return;
      case "lyric": add("action", actionText(para.map((l) => l.replace(/^~\s?/, "")))); return;
      case "character@": readGroup(first.trim().slice(1).trim(), rest, true); return;
      case "character": readGroup(first.trim(), rest, false); return;
      case "scene.": case "scene": {
        let t = first.trim();
        if (kind === "scene.") t = t.slice(1);
        let sceneNumber = "";
        const m = SCENE_NUMBER_RE.exec(t);
        if (m) { sceneNumber = m[1]; t = t.slice(0, m.index); }
        add("scene", t.trim(), { sceneNumber });
        again();
        return;
      }
      case "act": {
        const t = first.trim();
        add("act", t.slice(1, -1).trim());
        again();
        return;
      }
      case "transition>": add("transition", first.trim().slice(1).trim()); again(); return;
      case "transition": add("transition", first.trim()); return;
      default: add("action", actionText(para)); return;
    }
  };

  paras.forEach((para, i) => readPara(para, i === 0));

  const now = new Date().toISOString();
  return {
    format: "scriptdoc/1",
    id: info.id || newId(),
    title: info.title || titlePage.title.replace(/[*_\\]/g, "") || "Untitled",
    kind: info.kind || "screenplay",
    group: info.group || "",
    created: info.created || now,
    updated: info.updated || info.created || now,
    trashed: Boolean(info.trashed),
    titlePage,
    source: null,
    blocks: blocks.length ? blocks : [{ id: "f1", type: "scene", text: "", dual: false, sceneNumber: "" }],
  };
}
