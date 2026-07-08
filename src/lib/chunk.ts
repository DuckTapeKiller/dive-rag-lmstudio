// Port of Dive's buildChunks (library/store.js): paragraph-based chunking with
// heading tracking and a character-budget overlap window. The reference-dense
// back-matter dropping heuristic is omitted (a refinement specific to Dive's
// book corpus); the core chunk boundaries match.

export interface ChunkingConfig {
  targetChars: number;
  overlapChars: number;
  minChars: number;
  maxChars: number;
}

export interface Chunk {
  chunkIndex: number;
  heading: string;
  text: string;
}

interface Paragraph {
  text: string;
}

function paragraphs(text: string): Paragraph[] {
  return String(text || "")
    .replace(/\r\n/g, "\n")
    .split(/\n\s*\n/)
    .map((t) => ({ text: t.replace(/[ \t]+\n/g, "\n").trim() }))
    .filter((p) => p.text.length > 0);
}

// A short, title-like line (markdown heading, or a brief line with no
// sentence-ending punctuation) is treated as the active section heading.
function detectHeading(paragraph: Paragraph): string {
  const t = paragraph.text.trim();
  const md = t.match(/^#{1,6}\s+(.+)$/);
  if (md) return md[1].trim();
  if (t.length <= 80 && !/[.!?;:]$/.test(t) && t.split(/\s+/).length <= 12 && !/\n/.test(t)) {
    return t;
  }
  return "";
}

export function buildChunks(text: string, chunking: ChunkingConfig): Chunk[] {
  const paras = paragraphs(text);
  const chunks: Chunk[] = [];
  let activeHeading = "";
  let current: Paragraph[] = [];
  let currentChars = 0;

  const overlapParagraphs = (items: Paragraph[]): Paragraph[] => {
    const overlap: Paragraph[] = [];
    let chars = 0;
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index];
      if (chars + item.text.length > chunking.overlapChars && overlap.length) break;
      overlap.unshift(item);
      chars += item.text.length;
    }
    return overlap;
  };

  const flush = () => {
    if (!current.length) return;
    const joined = current
      .map((item) => item.text)
      .join("\n\n")
      .trim();
    if (joined.length >= chunking.minChars || !chunks.length) {
      chunks.push({ chunkIndex: chunks.length, heading: activeHeading, text: joined.slice(0, chunking.maxChars) });
    }
    current = chunking.overlapChars > 0 ? overlapParagraphs(current) : [];
    currentChars = current.reduce((sum, item) => sum + item.text.length, 0);
  };

  for (const paragraph of paras) {
    const heading = detectHeading(paragraph);
    if (heading) activeHeading = heading;
    const nextSize = paragraph.text.length + (current.length ? 2 : 0);
    if (current.length && currentChars + nextSize > chunking.targetChars && currentChars >= chunking.minChars) {
      flush();
    }
    current.push(paragraph);
    currentChars += nextSize;
    if (currentChars >= chunking.maxChars) flush();
  }
  flush();
  return chunks;
}
