import { promises as fs, existsSync } from "node:fs";
import { join, extname } from "node:path";
import { buildChunks, ChunkingConfig } from "./chunk";
import { EmbeddingConfig, embedTexts, embeddingDimensionsFor } from "./embeddings";

export interface StoredChunk {
  id: string;
  docPath: string;
  heading: string;
  text: string;
  vector: number[];
}

export interface StoredDoc {
  path: string;
  mtimeMs: number;
}

export interface LibraryIndex {
  model: string;
  dimensions: number;
  docs: Record<string, StoredDoc>;
  chunks: StoredChunk[];
}

export function emptyIndex(model: string, dimensions: number): LibraryIndex {
  return { model, dimensions, docs: {}, chunks: [] };
}

export async function loadIndex(indexPath: string, model: string, dimensions: number): Promise<LibraryIndex> {
  if (!existsSync(indexPath)) return emptyIndex(model, dimensions);
  try {
    const raw = JSON.parse(await fs.readFile(indexPath, "utf8")) as LibraryIndex;
    // A change of model or dimensions invalidates every stored vector.
    if (raw.model !== model || raw.dimensions !== dimensions) return emptyIndex(model, dimensions);
    if (!Array.isArray(raw.chunks) || typeof raw.docs !== "object") return emptyIndex(model, dimensions);
    return raw;
  } catch {
    return emptyIndex(model, dimensions);
  }
}

export async function saveIndex(indexPath: string, index: LibraryIndex): Promise<void> {
  await fs.writeFile(indexPath, JSON.stringify(index), "utf8");
}

const SKIP_DIRS = new Set(["node_modules", ".git", ".obsidian", ".trash"]);

async function walk(dir: string, extensions: Set<string>, out: string[]): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name.toLowerCase())) await walk(full, extensions, out);
    } else if (entry.isFile() && extensions.has(extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
}

// Read a document as plain text. HTML is stripped to text; everything else is
// treated as UTF-8 text (txt/md/markdown).
async function extractText(filePath: string): Promise<string> {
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

export interface IndexResult {
  indexed: number;
  removed: number;
  skipped: number;
  totalChunks: number;
}

// Incrementally (re)index a folder: unchanged files (by mtime) are kept,
// changed/new files are re-chunked and re-embedded, deleted files are dropped.
export async function indexFolder(
  index: LibraryIndex,
  folder: string,
  extensions: string[],
  embeddingConfig: EmbeddingConfig,
  chunking: ChunkingConfig,
  onStatus?: (msg: string) => void,
): Promise<IndexResult> {
  const extSet = new Set(extensions.map((e) => e.trim().toLowerCase()).filter(Boolean));
  const files: string[] = [];
  await walk(folder, extSet, files);
  files.sort();

  const dims = embeddingDimensionsFor(embeddingConfig);
  const seen = new Set<string>();
  let indexed = 0;
  let skipped = 0;

  for (const filePath of files) {
    seen.add(filePath);
    const stat = await fs.stat(filePath);
    const prev = index.docs[filePath];
    if (prev && prev.mtimeMs === stat.mtimeMs) {
      skipped += 1;
      continue;
    }
    onStatus?.(`Indexing ${filePath}…`);
    // Drop any existing chunks for this file, then rebuild.
    index.chunks = index.chunks.filter((c) => c.docPath !== filePath);
    let text = "";
    try {
      text = await extractText(filePath);
    } catch {
      continue;
    }
    const chunks = buildChunks(text, chunking);
    if (chunks.length) {
      // Embed in batches so a large file does not send one giant request.
      const BATCH = 16;
      for (let i = 0; i < chunks.length; i += BATCH) {
        const slice = chunks.slice(i, i + BATCH);
        const vectors = await embedTexts(embeddingConfig, slice.map((c) => c.text), "document");
        slice.forEach((c, j) => {
          index.chunks.push({
            id: `${filePath}#${c.chunkIndex}`,
            docPath: filePath,
            heading: c.heading,
            text: c.text,
            vector: vectors[j],
          });
        });
      }
    }
    index.docs[filePath] = { path: filePath, mtimeMs: stat.mtimeMs };
    indexed += 1;
  }

  // Remove files that no longer exist on disk.
  let removed = 0;
  for (const docPath of Object.keys(index.docs)) {
    if (!seen.has(docPath)) {
      delete index.docs[docPath];
      index.chunks = index.chunks.filter((c) => c.docPath !== docPath);
      removed += 1;
    }
  }
  index.model = embeddingConfig.model;
  index.dimensions = dims;
  return { indexed, removed, skipped, totalChunks: index.chunks.length };
}
