import { promises as fs } from "node:fs";
import { SqliteRunner, runScript, runJson, sqlLiteral } from "./sqlite";
import { walkFiles, extractText } from "./files";
import { buildChunks, ChunkingConfig } from "./chunk";
import { EmbeddingConfig, embedTexts } from "./embeddings";
import { tokenize } from "./text";
import { Passage } from "./search";

const CANDIDATE_LIMIT = 80;
const RRF_K = 60;

function vectorLiteral(vector: number[]): string {
  return `'[${vector.join(",")}]'`;
}

// Create the schema for the given model + dimensions. If a previous index used a
// different model or dimension count, every stored vector is invalid, so the
// tables are dropped and rebuilt (matches Dive's behavior).
async function ensureSchema(runner: SqliteRunner, model: string, dims: number): Promise<void> {
  await runScript(runner, `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);`);
  const rows = await runJson<{ key: string; value: string }>(runner, `SELECT key, value FROM meta;`);
  const meta = new Map(rows.map((r) => [r.key, r.value]));
  const needsRebuild = meta.get("model") !== model || meta.get("dims") !== String(dims);
  if (needsRebuild) {
    await runScript(
      runner,
      `DROP TABLE IF EXISTS chunks;
       DROP TABLE IF EXISTS chunks_vec;
       DROP TABLE IF EXISTS chunks_fts;
       DROP TABLE IF EXISTS docs;`,
    );
  }
  await runScript(
    runner,
    `CREATE TABLE IF NOT EXISTS docs (path TEXT PRIMARY KEY, mtime_ms REAL);
     CREATE TABLE IF NOT EXISTS chunks (id INTEGER PRIMARY KEY, doc_path TEXT, heading TEXT, text TEXT);
     CREATE INDEX IF NOT EXISTS chunks_doc_idx ON chunks(doc_path);
     CREATE VIRTUAL TABLE IF NOT EXISTS chunks_vec USING vec0(embedding float[${dims}]);
     CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(heading, text);
     INSERT OR REPLACE INTO meta(key, value) VALUES ('model', ${sqlLiteral(model)}), ('dims', ${sqlLiteral(String(dims))});`,
  );
}

export interface IndexResult {
  indexed: number;
  removed: number;
  skipped: number;
  totalChunks: number;
}

export async function indexFolderSqlite(
  runner: SqliteRunner,
  folder: string,
  extensions: string[],
  embeddingConfig: EmbeddingConfig,
  chunking: ChunkingConfig,
  onStatus?: (msg: string) => void,
): Promise<IndexResult> {
  // Determine the true stored dimension from a probe embedding.
  const [probe] = await embedTexts(embeddingConfig, ["dive probe"], "query");
  const dims = probe.length;
  await ensureSchema(runner, embeddingConfig.model, dims);

  const extSet = new Set(extensions.map((e) => e.trim().toLowerCase()).filter(Boolean));
  const files = (await walkFiles(folder, extSet)).sort();

  const docRows = await runJson<{ path: string; mtime_ms: number }>(runner, `SELECT path, mtime_ms FROM docs;`);
  const known = new Map(docRows.map((r) => [r.path, r.mtime_ms]));
  const maxRow = await runJson<{ m: number }>(runner, `SELECT COALESCE(MAX(id), 0) AS m FROM chunks;`);
  let nextId = (maxRow[0]?.m ?? 0) + 1;

  const seen = new Set<string>();
  let indexed = 0;
  let skipped = 0;

  for (const filePath of files) {
    seen.add(filePath);
    const stat = await fs.stat(filePath);
    if (known.get(filePath) === stat.mtimeMs) {
      skipped += 1;
      continue;
    }
    onStatus?.(`Indexing ${filePath}…`);
    // Remove any existing chunks for this file (from all three tables).
    const oldIds = await runJson<{ id: number }>(
      runner,
      `SELECT id FROM chunks WHERE doc_path = ${sqlLiteral(filePath)};`,
    );
    if (oldIds.length) {
      const idList = oldIds.map((r) => r.id).join(",");
      await runScript(
        runner,
        `DELETE FROM chunks_vec WHERE rowid IN (${idList});
         DELETE FROM chunks_fts WHERE rowid IN (${idList});
         DELETE FROM chunks WHERE doc_path = ${sqlLiteral(filePath)};`,
      );
    }

    let text = "";
    try {
      text = await extractText(filePath);
    } catch {
      continue;
    }
    const chunks = buildChunks(text, chunking);
    const BATCH = 16;
    for (let i = 0; i < chunks.length; i += BATCH) {
      const slice = chunks.slice(i, i + BATCH);
      const vectors = await embedTexts(embeddingConfig, slice.map((c) => c.text), "document");
      const chunkInserts: string[] = [];
      const vecInserts: string[] = [];
      const ftsInserts: string[] = [];
      slice.forEach((c, j) => {
        const id = nextId++;
        chunkInserts.push(
          `INSERT INTO chunks(id, doc_path, heading, text) VALUES (${id}, ${sqlLiteral(filePath)}, ${sqlLiteral(c.heading)}, ${sqlLiteral(c.text)});`,
        );
        vecInserts.push(`INSERT INTO chunks_vec(rowid, embedding) VALUES (${id}, ${vectorLiteral(vectors[j])});`);
        ftsInserts.push(
          `INSERT INTO chunks_fts(rowid, heading, text) VALUES (${id}, ${sqlLiteral(c.heading)}, ${sqlLiteral(c.text)});`,
        );
      });
      await runScript(runner, `BEGIN;\n${[...chunkInserts, ...vecInserts, ...ftsInserts].join("\n")}\nCOMMIT;`);
    }
    await runScript(runner, `INSERT OR REPLACE INTO docs(path, mtime_ms) VALUES (${sqlLiteral(filePath)}, ${stat.mtimeMs});`);
    indexed += 1;
  }

  // Drop docs (and their chunks) that no longer exist on disk.
  let removed = 0;
  for (const [path] of known) {
    if (seen.has(path)) continue;
    const ids = await runJson<{ id: number }>(runner, `SELECT id FROM chunks WHERE doc_path = ${sqlLiteral(path)};`);
    const idList = ids.map((r) => r.id).join(",");
    await runScript(
      runner,
      `${idList ? `DELETE FROM chunks_vec WHERE rowid IN (${idList}); DELETE FROM chunks_fts WHERE rowid IN (${idList});` : ""}
       DELETE FROM chunks WHERE doc_path = ${sqlLiteral(path)};
       DELETE FROM docs WHERE path = ${sqlLiteral(path)};`,
    );
    removed += 1;
  }

  const total = await runJson<{ c: number }>(runner, `SELECT COUNT(*) AS c FROM chunks;`);
  return { indexed, removed, skipped, totalChunks: total[0]?.c ?? 0 };
}

// Build an FTS5 MATCH expression: OR the query terms (each quoted).
function ftsQuery(query: string): string {
  const terms = [...new Set(tokenize(query))];
  if (!terms.length) return "";
  return terms.map((t) => `"${t}"`).join(" OR ");
}

// RRF fusion of the vector and keyword id-rankings (Dive's formula, k = 60).
function fuseIds(rankings: Array<{ name: string; ids: number[] }>): Map<number, { score: number; channels: Set<string> }> {
  const fused = new Map<number, { score: number; channels: Set<string> }>();
  for (const { name, ids } of rankings) {
    ids.forEach((id, rank) => {
      const existing = fused.get(id) ?? { score: 0, channels: new Set<string>() };
      existing.score += 1 / (RRF_K + rank + 1);
      existing.channels.add(name);
      fused.set(id, existing);
    });
  }
  return fused;
}

export async function searchSqlite(
  runner: SqliteRunner,
  query: string,
  topK: number,
  embeddingConfig: EmbeddingConfig,
): Promise<Passage[]> {
  // Vector channel: KNN over vec0 (skip gracefully if embedding fails).
  let vectorIds: number[] = [];
  try {
    const [qv] = await embedTexts(embeddingConfig, [query], "query");
    const rows = await runJson<{ id: number }>(
      runner,
      `SELECT rowid AS id FROM chunks_vec WHERE embedding MATCH ${vectorLiteral(qv)} ORDER BY distance LIMIT ${CANDIDATE_LIMIT};`,
    );
    vectorIds = rows.map((r) => r.id);
  } catch {
    /* keyword-only fallback */
  }

  // Keyword channel: FTS5 BM25.
  let keywordIds: number[] = [];
  const match = ftsQuery(query);
  if (match) {
    try {
      const rows = await runJson<{ id: number }>(
        runner,
        `SELECT rowid AS id FROM chunks_fts WHERE chunks_fts MATCH ${sqlLiteral(match)} ORDER BY bm25(chunks_fts) LIMIT ${CANDIDATE_LIMIT};`,
      );
      keywordIds = rows.map((r) => r.id);
    } catch {
      /* ignore malformed FTS query */
    }
  }

  const fused = fuseIds([
    { name: "vector", ids: vectorIds },
    { name: "keyword", ids: keywordIds },
  ]);
  if (!fused.size) return [];

  const topIds = [...fused.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, Math.max(1, topK));
  const idList = topIds.map(([id]) => id).join(",");
  const rows = await runJson<{ id: number; docPath: string; heading: string; text: string }>(
    runner,
    `SELECT id, doc_path AS docPath, heading, text FROM chunks WHERE id IN (${idList});`,
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  return topIds
    .map(([id, info]) => {
      const row = byId.get(id);
      if (!row) return null;
      return {
        docPath: row.docPath,
        heading: row.heading || "",
        text: row.text,
        channels: [...info.channels],
        score: info.score,
      } as Passage;
    })
    .filter((p): p is Passage => p !== null);
}
