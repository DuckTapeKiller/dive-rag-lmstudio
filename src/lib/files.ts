import { promises as fs } from "node:fs";
import { join, extname } from "node:path";
import { extractEpub } from "./epub";
import { extractPdfText } from "./pdf";

const SKIP_DIRS = new Set(["node_modules", ".git", ".obsidian", ".trash"]);

// Recursively collect files under `dir` whose extension is in the set.
export async function walkFiles(dir: string, extensions: Set<string>, out: string[] = []): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name.toLowerCase())) await walkFiles(full, extensions, out);
    } else if (entry.isFile() && extensions.has(extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

// Read a document as plain text. EPUBs are parsed via the spine extractor;
// HTML is stripped to text; everything else is treated as UTF-8 text.
export async function extractText(filePath: string): Promise<string> {
  if (/\.epub$/i.test(filePath)) {
    const { text } = await extractEpub(filePath);
    return text;
  }
  if (/\.pdf$/i.test(filePath)) {
    return extractPdfText(filePath);
  }
  const raw = await fs.readFile(filePath, "utf8");
  if (/\.(html?|xhtml)$/i.test(filePath)) {
    return raw
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/[ \t]+/g, " ");
  }
  return raw;
}
