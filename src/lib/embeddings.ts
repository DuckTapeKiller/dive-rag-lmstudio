// Faithful port of Dive's embedding logic (library/store.js): per-model input
// prefixes and dimensions, document compaction, unit-vector normalization with
// optional Matryoshka truncation, and the OpenAI-compatible /v1/embeddings call.

const EMBEDDING_DOCUMENT_MAX_CHARS = 1200;

export interface EmbeddingConfig {
  baseUrl: string;
  model: string;
  dimensions: number; // 0 = native
}

interface ModelProfile {
  queryPrefix: string;
  documentPrefix: string;
  nativeDimensions: number;
  matryoshka: boolean;
  documentMaxChars: number;
}

export function embeddingModelProfile(model: string): ModelProfile {
  const normalized = String(model || "").toLowerCase();
  if (normalized.includes("nomic-embed-text")) {
    return {
      queryPrefix: "search_query: ",
      documentPrefix: "search_document: ",
      nativeDimensions: 768,
      matryoshka: true,
      documentMaxChars: EMBEDDING_DOCUMENT_MAX_CHARS,
    };
  }
  if (normalized.includes("mxbai")) {
    return {
      queryPrefix: "Represent this sentence for searching relevant passages: ",
      documentPrefix: "",
      nativeDimensions: 1024,
      matryoshka: false,
      documentMaxChars: EMBEDDING_DOCUMENT_MAX_CHARS,
    };
  }
  if (normalized.includes("bge-m3")) {
    return { queryPrefix: "", documentPrefix: "", nativeDimensions: 1024, matryoshka: false, documentMaxChars: 7000 };
  }
  return {
    queryPrefix: "",
    documentPrefix: "",
    nativeDimensions: 768,
    matryoshka: false,
    documentMaxChars: EMBEDDING_DOCUMENT_MAX_CHARS,
  };
}

// Matryoshka models truncate to the configured dims; others keep native dims.
export function embeddingDimensionsFor(config: EmbeddingConfig): number {
  const profile = embeddingModelProfile(config.model);
  if (!profile.matryoshka) return 0;
  return Math.max(0, Number(config.dimensions || 0));
}

function compactDocumentEmbeddingText(config: EmbeddingConfig, text: string): string {
  const cleanText = String(text || "");
  const profile = embeddingModelProfile(config.model);
  const maxChars = Math.max(100, Number(profile.documentMaxChars) || EMBEDDING_DOCUMENT_MAX_CHARS);
  if (cleanText.length <= maxChars) return cleanText;
  const separator = "\n\n...\n\n";
  const budget = Math.max(100, maxChars - separator.length);
  const headChars = Math.ceil(budget / 2);
  const tailChars = Math.floor(budget / 2);
  return `${cleanText.slice(0, headChars)}${separator}${cleanText.slice(-tailChars)}`;
}

export function formatEmbeddingInput(config: EmbeddingConfig, text: string, purpose: "document" | "query"): string {
  const cleanText = purpose === "document" ? compactDocumentEmbeddingText(config, text) : String(text || "");
  const profile = embeddingModelProfile(config.model);
  const prefix = purpose === "query" ? profile.queryPrefix : profile.documentPrefix;
  return `${prefix}${cleanText}`;
}

// Trim to the requested dims (Matryoshka) then L2-normalize to a unit vector,
// so cosine similarity reduces to a dot product.
export function normalizeVector(vector: number[], dimensions: number): number[] {
  if (!Array.isArray(vector)) return [];
  const numeric = vector.map((v) => Number(v)).filter((v) => Number.isFinite(v));
  const desired = Number(dimensions) || 0;
  const trimmed = desired > 0 && numeric.length > desired ? numeric.slice(0, desired) : numeric;
  const length = Math.sqrt(trimmed.reduce((sum, v) => sum + v * v, 0));
  if (!length) return trimmed;
  return trimmed.map((v) => v / length);
}

function baseRoot(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "").replace(/\/v\d+$/i, "");
}

// Auto-detect an embedding model from /v1/models when none is configured.
export async function detectEmbeddingModel(baseUrl: string): Promise<string | null> {
  try {
    const res = await fetch(`${baseRoot(baseUrl)}/v1/models`, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) return null;
    const data = await res.json();
    const ids: string[] = Array.isArray(data?.data) ? data.data.map((m: { id?: string }) => m?.id).filter(Boolean) : [];
    return ids.find((id) => /embed/i.test(id)) ?? null;
  } catch {
    return null;
  }
}

// Embed a batch of texts via the OpenAI-compatible /v1/embeddings endpoint,
// applying the model's input formatting and unit-normalizing each vector.
export async function embedTexts(
  config: EmbeddingConfig,
  texts: string[],
  purpose: "document" | "query",
): Promise<number[][]> {
  const inputs = texts.map((t) => formatEmbeddingInput(config, t, purpose));
  const requestedDimensions = embeddingDimensionsFor(config);
  const body: { model: string; input: string[]; dimensions?: number } = { model: config.model, input: inputs };
  if (requestedDimensions > 0) body.dimensions = requestedDimensions;

  const res = await fetch(`${baseRoot(config.baseUrl)}/v1/embeddings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Embedding request failed (${res.status}): ${detail.slice(0, 300)}`);
  }
  const payload = await res.json();
  if (!Array.isArray(payload?.data)) throw new Error("Embedding response had no data array.");
  const byIndex = [...payload.data].sort((a: { index?: number }, b: { index?: number }) => (a?.index ?? 0) - (b?.index ?? 0));
  const vectors = byIndex.map((item: { embedding?: number[] }) => normalizeVector(item?.embedding ?? [], requestedDimensions));
  if (vectors.length !== inputs.length || vectors.some((v) => v.length === 0)) {
    throw new Error("Embedding response shape did not match the inputs.");
  }
  return vectors;
}
