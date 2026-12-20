// The G2 shows about 8 lines of 48 characters of plain text: no markdown,
// links or pictures. Everything said to the glasses goes through here.
export const GLASSES_MAX = 400;

export function plain(text) {
  return String(text ?? "")
    .replace(/```[\s\S]*?```/g, " ")                 // code blocks
    .replace(/`([^`]*)`/g, "$1")                      // inline code
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")             // images
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")          // links keep their words
    .replace(/https?:\/\/\S+/g, "")                   // bare links
    .replace(/^\s{0,3}#{1,6}\s*/gm, "")               // headings
    .replace(/^\s*>\s?/gm, "")                        // quotes
    .replace(/^\s*[*+]\s+/gm, "- ")                   // bullets
    .replace(/(\*\*|__)(.*?)\1/g, "$2")               // bold
    .replace(/(^|\W)[*_]([^*_\n]+)[*_](?=\W|$)/g, "$1$2") // italics
    .replace(/\|/g, " ")                              // table bars
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// The glasses have no room for lists: "1. a / 2. b" becomes "a; b", and the
// whole answer becomes one paragraph.
const ITEM = /^\s*(?:-|\d{1,2}[.)])\s+/;
export function oneLine(text) {
  let out = "";
  let prevItem = false;
  for (const raw of plain(text).split("\n")) {
    const isItem = ITEM.test(raw);
    const line = raw.replace(ITEM, "").trim();
    if (!line) continue;
    if (!out) out = line;
    else if (isItem && prevItem) out += `; ${line}`;
    else if (/[:;,]$/.test(out)) out += ` ${line}`;
    else if (isItem) out += `: ${line}`;
    else out += /[.!?…]$/.test(out) ? ` ${line}` : `. ${line}`;
    prevItem = isItem;
  }
  return out;
}

export function toGlasses(text, max = GLASSES_MAX) {
  const s = oneLine(text);
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}
