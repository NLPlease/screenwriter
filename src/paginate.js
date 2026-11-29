// paginate.js — page estimate from standard screenplay metrics.
// PURE: string and object in, string and object out.
//
// Metrics: US Letter, 12 pt Courier, 55 lines per page. Wrap widths in characters:
// action-width elements 60, dialogue 35, parenthetical 25 (caption, set like dialogue,
// 35). One blank line above each element, except none above a parenthetical or dialogue
// that follows a character, parenthetical, or dialogue; two above an act. The title page
// is not counted. An empty document is one page.

import { plainText } from "./model.js";

export const LINES_PER_PAGE = 55;

const WIDTH = {
  scene: 60,
  action: 60,
  character: 38, // 2.2 in indent to the right edge of a 6.0 in column, at 10 characters per inch
  dialogue: 35,
  parenthetical: 25,
  transition: 60,
  shot: 60,
  text: 60,
  act: 60,
  caption: 35,
};

const GROUP_TYPES = new Set(["character", "parenthetical", "dialogue"]);

// Number of printed lines a text takes when word-wrapped at `width` characters.
export function wrapLineCount(text, width) {
  let count = 0;
  for (const line of String(text).split("\n")) {
    if (line.length <= width) { count += 1; continue; }
    let n = 1;
    let col = 0;
    for (const word of line.split(/ +/)) {
      let w = word.length;
      if (col === 0) {
        // A word longer than the line breaks across lines.
        while (w > width) { n++; w -= width; }
        col = w;
      } else if (col + 1 + w <= width) {
        col += 1 + w;
      } else {
        n++;
        while (w > width) { n++; w -= width; }
        col = w;
      }
    }
    count += n;
  }
  return count;
}

export function estimateLines(doc) {
  let lines = 0;
  let prev = null;
  for (const b of doc.blocks || []) {
    const type = b.type;
    let text = plainText(b.text || "");
    if (type === "parenthetical" && !(text.startsWith("(") && text.endsWith(")"))) text = `(${text})`;
    const body = wrapLineCount(text, WIDTH[type] || 60);
    let above = 1;
    if ((type === "dialogue" || type === "parenthetical") && prev && GROUP_TYPES.has(prev)) above = 0;
    if (type === "act") above = 2;
    if (prev === null) above = 0; // top of the first page
    lines += above + body;
    prev = type;
  }
  return lines;
}

export function estimatePages(doc) {
  return Math.max(1, Math.ceil(estimateLines(doc) / LINES_PER_PAGE));
}
