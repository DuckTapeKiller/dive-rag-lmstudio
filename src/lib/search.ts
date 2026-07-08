import { LibraryIndex, StoredChunk } from "./store";
import { EmbeddingConfig, embedTexts } from "./embeddings";

// Dive's RRF constant and candidate budget (library/store.js).
const DEFAULT_RRF_K = 60;
const HYBRID_CANDIDATE_LIMIT = 80;

const STOP_WORDS = new Set([
  "the", "a", "an", "and", "or", "but", "of", "to", "in", "on", "for", "with", "as", "by", "at", "from",
  "is", "are", "was", "were", "be", "been", "being", "it", "its", "this", "that", "these", "those",
  "de", "la", "el", "los", "las", "un", "una", "y", "o", "en", "que", "del", "por", "con", "para",
]);

function tokenize(text: string): string[] {
  return String(text || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1 && !STOP_WORDS.has(t));
}

interface RankedChunk {
  chunk: StoredChunk;
  rank: number;
}

// BM25 keyword ranking over all chunks (computed per query — the pure-JS
// tradeoff chosen over SQLite FTS5).
function keywordRanking(index: LibraryIndex, queryTerms: string[]): RankedChunk[] {
  const N = index.chunks.length;
  if (!N || !queryTerms.length) return [];
  const k1 = 1.5;
  const b = 0.75;

  const docTokens: string[][] = index.chunks.map((c) => tokenize(`${c.heading} ${c.text}`));
  const docLengths = docTokens.map((t) => t.length);
  const avgLen = docLengths.reduce((s, l) => s + l, 0) / N || 1;

  const df = new Map<string, number>();
  const uniqueQueryTerms = [...new Set(queryTerms)];
  for (const term of uniqueQueryTerms) {
    let count = 0;
    for (const tokens of docTokens) if (tokens.includes(term)) count += 1;
    df.set(term, count);
  }

  const scored: Array<{ i: number; score: number }> = [];
  for (let i = 0; i < N; i += 1) {
    const tokens = docTokens[i];
    if (!tokens.length) continue;
    const tf = new Map<string, number>();
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    let score = 0;
    for (const term of uniqueQueryTerms) {
      const f = tf.get(term);
      if (!f) continue;
      const n = df.get(term) ?? 0;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (docLengths[i] / avgLen))));
    }
    if (score > 0) scored.push({ i, score });
  }
  scored.sort((a, b2) => b2.score - a.score);
  return scored
    .slice(0, HYBRID_CANDIDATE_LIMIT)
    .map((s, rank) => ({ chunk: index.chunks[s.i], rank }));
}

// Vector ranking: cosine similarity (dot product, vectors are unit-normalized).
function vectorRanking(index: LibraryIndex, queryVector: number[]): RankedChunk[] {
  if (!queryVector.length) return [];
  const scored: Array<{ i: number; score: number }> = [];
  for (let i = 0; i < index.chunks.length; i += 1) {
    const v = index.chunks[i].vector;
    if (!v || v.length !== queryVector.length) continue;
    let dot = 0;
    for (let d = 0; d < v.length; d += 1) dot += v[d] * queryVector[d];
    scored.push({ i, score: dot });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, HYBRID_CANDIDATE_LIMIT).map((s, rank) => ({ chunk: index.chunks[s.i], rank }));
}

export interface Passage {
  docPath: string;
  heading: string;
  text: string;
  channels: string[];
  score: number;
}

// Reciprocal Rank Fusion of the vector and keyword channels, using Dive's exact
// formula: score += weight / (k + rank + 1), k = 60.
function fuse(groups: Array<{ name: string; weight: number; results: RankedChunk[] }>): Passage[] {
  const k = DEFAULT_RRF_K;
  const candidates = new Map<string, { chunk: StoredChunk; score: number; channels: Set<string> }>();
  for (const group of groups) {
    group.results.forEach(({ chunk, rank }) => {
      const existing = candidates.get(chunk.id) ?? { chunk, score: 0, channels: new Set<string>() };
      existing.score += group.weight / (k + rank + 1);
      existing.channels.add(group.name);
      candidates.set(chunk.id, existing);
    });
  }
  return [...candidates.values()]
    .sort((a, b) => b.score - a.score)
    .map((c) => ({
      docPath: c.chunk.docPath,
      heading: c.chunk.heading,
      text: c.chunk.text,
      channels: [...c.channels],
      score: c.score,
    }));
}

// Hybrid retrieval: embed the query, rank by vector + keyword, fuse with RRF.
export async function searchLibrary(
  index: LibraryIndex,
  query: string,
  topK: number,
  embeddingConfig: EmbeddingConfig,
): Promise<Passage[]> {
  const queryTerms = tokenize(query);
  const keyword = keywordRanking(index, queryTerms);

  let vector: RankedChunk[] = [];
  try {
    const [queryVector] = await embedTexts(embeddingConfig, [query], "query");
    vector = vectorRanking(index, queryVector);
  } catch {
    // Vector channel unavailable (embedding server down): keyword-only.
  }

  const fused = fuse([
    { name: "vector", weight: 1, results: vector },
    { name: "keyword", weight: 1, results: keyword },
  ]);
  return fused.slice(0, Math.max(1, topK));
}
