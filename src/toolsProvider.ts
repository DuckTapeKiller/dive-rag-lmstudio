import { text, tool, ToolsProviderController } from "@lmstudio/sdk";
import { z } from "zod";
import { join } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { configSchematics } from "./configSchematics";
import { EmbeddingConfig, detectEmbeddingModel, embeddingDimensionsFor } from "./lib/embeddings";
import { ChunkingConfig } from "./lib/chunk";
import { loadIndex, saveIndex, indexFolder } from "./lib/store";
import { searchLibrary, Passage } from "./lib/search";
import { resolveSqliteBinary, resolveVecExtension, SqliteRunner } from "./lib/sqlite";
import { indexFolderSqlite, searchSqlite } from "./lib/sqliteStore";

export async function toolsProvider(ctl: ToolsProviderController) {
  const config = ctl.getPluginConfig(configSchematics);

  // Where the index is stored: the configured "Index storage folder", else
  // ~/.dive-rag. Independent of any chat working directory (calling
  // ctl.getWorkingDirectory() throws when the chat has none attached).
  const dataDir = (): string => {
    const configured = config.get("indexFolder")?.trim();
    const dir = configured || join(homedir(), ".dive-rag");
    mkdirSync(dir, { recursive: true });
    return dir;
  };

  const resolveEmbeddingConfig = async (): Promise<EmbeddingConfig> => {
    const baseUrl = config.get("embeddingBaseUrl") || "http://localhost:1234";
    let model = config.get("embeddingModel")?.trim() || "";
    if (!model) {
      const detected = await detectEmbeddingModel(baseUrl);
      if (!detected) {
        throw new Error(
          "No embedding model configured or detected. Load an embedding model in LM Studio, or set one in the dive-rag plugin settings.",
        );
      }
      model = detected;
    }
    return { baseUrl, model, dimensions: Number(config.get("vectorDimensions")) || 0 };
  };

  const chunkingConfig = (): ChunkingConfig => ({
    targetChars: Number(config.get("chunkTargetChars")) || 2400,
    overlapChars: Number(config.get("chunkOverlapChars")) || 0,
    minChars: Number(config.get("chunkMinChars")) || 300,
    maxChars: Number(config.get("chunkMaxChars")) || 3200,
  });

  // Prefer the sqlite-vec + FTS5 backend (parity with Dive) when a capable
  // sqlite3 binary and the sqlite-vec extension are both available; otherwise
  // fall back to the pure-JS store so the plugin always works.
  const resolveSqliteRunner = (): SqliteRunner | null => {
    const extension = resolveVecExtension(config.get("vecExtensionPath"));
    if (!extension) return null;
    const binary = resolveSqliteBinary(config.get("sqlite3Path"));
    if (!binary) return null;
    return { binary, extension, dbPath: join(dataDir(), "dive-rag.db") };
  };

  const jsonIndexPath = (): string => join(dataDir(), "dive-rag-index.json");
  const extensionsList = (): string[] => (config.get("extensions") || "").split(",");

  const indexLibrary = tool({
    name: "index_library",
    description: text`
      Builds or updates the local document index from the configured documents folder. Chunks each
      file, embeds the chunks with the LM Studio embedding model, and stores them for retrieval.
      Incremental: unchanged files are skipped, changed files re-indexed, deleted files removed. Run
      this once before searching, and again after the documents change.
    `,
    parameters: {},
    implementation: async (_args, { status, warn }) => {
      const folder = config.get("sourceFolder")?.trim();
      if (!folder || !existsSync(folder)) {
        return "Error: Set a valid 'Documents folder' in the dive-rag plugin settings first.";
      }
      const embeddingConfig = await resolveEmbeddingConfig();
      const runner = resolveSqliteRunner();
      const backend = runner ? "sqlite-vec + FTS5" : "pure-JS";
      status(`Indexing ${folder} with ${embeddingConfig.model} (${backend})…`);
      try {
        if (runner) {
          const result = await indexFolderSqlite(
            runner,
            folder,
            extensionsList(),
            embeddingConfig,
            chunkingConfig(),
            status,
          );
          return text`
            Index updated (backend: sqlite-vec + FTS5). ${result.indexed} file(s) indexed,
            ${result.skipped} unchanged, ${result.removed} removed. The index now holds
            ${result.totalChunks} passages from folder: ${folder}.
          `;
        }
        const index = await loadIndex(jsonIndexPath(), embeddingConfig.model, embeddingDimensionsFor(embeddingConfig));
        const result = await indexFolder(index, folder, extensionsList(), embeddingConfig, chunkingConfig(), status);
        await saveIndex(jsonIndexPath(), index);
        return text`
          Index updated (backend: pure-JS — set the sqlite-vec extension path in settings for the
          sqlite-vec backend). ${result.indexed} file(s) indexed, ${result.skipped} unchanged,
          ${result.removed} removed. The index now holds ${result.totalChunks} passages from
          folder: ${folder}.
        `;
      } catch (e) {
        warn(`Indexing failed: ${e instanceof Error ? e.message : String(e)}`);
        return `Indexing error: ${e instanceof Error ? e.message : String(e)}`;
      }
    },
  });

  const searchLibraryTool = tool({
    name: "search_library",
    description: text`
      Searches the local document index for passages relevant to a query, using hybrid retrieval
      (vector similarity + keyword) fused with Reciprocal Rank Fusion — the same method as the Dive
      app. Returns the top passages with their source file. Use this to ground answers in the user's
      own documents. If it reports the index is empty, call index_library first.
    `,
    parameters: { query: z.string() },
    implementation: async ({ query }, { status }) => {
      const embeddingConfig = await resolveEmbeddingConfig();
      const topK = Number(config.get("topK")) || 6;
      const runner = resolveSqliteRunner();
      let passages: Passage[] = [];
      if (runner && existsSync(runner.dbPath)) {
        status(`Searching (sqlite-vec + FTS5)…`);
        passages = await searchSqlite(runner, query, topK, embeddingConfig);
      } else {
        const index = await loadIndex(jsonIndexPath(), embeddingConfig.model, embeddingDimensionsFor(embeddingConfig));
        if (!index.chunks.length) {
          return "The document index is empty. Run the index_library tool first (and set a documents folder in plugin settings).";
        }
        status(`Searching ${index.chunks.length} passages (pure-JS)…`);
        passages = await searchLibrary(index, query, topK, embeddingConfig);
      }
      if (!passages.length) return `No relevant passages found for "${query}". If you have not indexed yet, run index_library.`;
      return {
        query,
        passages: passages.map((p, i) => ({
          rank: i + 1,
          source: p.docPath,
          heading: p.heading || undefined,
          matched_by: p.channels.join("+"),
          text: p.text,
        })),
        hint: "Answer the user's question using these passages. Cite the source file(s) when relevant.",
      };
    },
  });

  return [indexLibrary, searchLibraryTool];
}
