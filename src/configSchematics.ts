import { createConfigSchematics } from "@lmstudio/sdk";

// Configuration for the local RAG index, editable from the plugin's settings
// panel. Chunking defaults mirror Dive's library defaults.
export const configSchematics = createConfigSchematics()
  .field(
    "sourceFolder",
    "string",
    {
      displayName: "Documents folder",
      hint: "Absolute path to the folder of documents to index (searched recursively).",
    },
    "",
  )
  .field(
    "extensions",
    "string",
    {
      displayName: "File extensions",
      hint: "Comma-separated list of file extensions to index.",
    },
    ".epub,.pdf,.txt,.md,.markdown,.text,.html,.htm",
  )
  .field(
    "indexFolder",
    "string",
    {
      displayName: "Index storage folder",
      hint: "Where the index database is stored. Leave blank to use ~/.dive-rag.",
    },
    "",
  )
  .field(
    "embeddingBaseUrl",
    "string",
    {
      displayName: "Embedding server URL",
      hint: "LM Studio server base URL (OpenAI-compatible). Usually the same instance running this plugin.",
    },
    "http://localhost:1234",
  )
  .field(
    "embeddingModel",
    "string",
    {
      displayName: "Embedding model",
      hint: "Embedding model id (e.g. text-embedding-nomic-embed-text-v1.5). Leave blank to auto-detect one from the server.",
    },
    "",
  )
  .field(
    "vectorDimensions",
    "numeric",
    {
      displayName: "Vector dimensions (0 = native)",
      hint: "Truncate embeddings to this many dimensions (Matryoshka models like nomic only). 0 keeps native dimensions.",
      int: true,
      min: 0,
      max: 4096,
    },
    0,
  )
  .field(
    "topK",
    "numeric",
    {
      displayName: "Passages to retrieve",
      hint: "How many passages the search tool returns.",
      int: true,
      min: 1,
      max: 30,
    },
    6,
  )
  .field(
    "chunkTargetChars",
    "numeric",
    { displayName: "Chunk target size (chars)", hint: "Target chunk length.", int: true, min: 500, max: 10000 },
    2400,
  )
  .field(
    "chunkOverlapChars",
    "numeric",
    { displayName: "Chunk overlap (chars)", hint: "Overlap between consecutive chunks.", int: true, min: 0, max: 2000 },
    0,
  )
  .field(
    "chunkMinChars",
    "numeric",
    { displayName: "Chunk minimum size (chars)", hint: "Chunks shorter than this are merged.", int: true, min: 20, max: 2000 },
    300,
  )
  .field(
    "chunkMaxChars",
    "numeric",
    { displayName: "Chunk maximum size (chars)", hint: "Hard cap on chunk length.", int: true, min: 500, max: 20000 },
    3200,
  )
  .field(
    "vecExtensionPath",
    "string",
    {
      displayName: "sqlite-vec extension path (optional)",
      hint: "Path to the sqlite-vec loadable extension (vec0.dylib/.so/.dll). When set (with a capable sqlite3), retrieval uses sqlite-vec + FTS5 like Dive; otherwise it falls back to a pure-JS store.",
    },
    "",
  )
  .field(
    "sqlite3Path",
    "string",
    {
      displayName: "sqlite3 binary path (optional)",
      hint: "Path to a sqlite3 binary that allows loadable extensions (e.g. Homebrew's). Leave blank to auto-detect.",
    },
    "",
  )
  .build();
