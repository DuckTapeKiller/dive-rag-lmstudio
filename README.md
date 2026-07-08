# dive-rag

Dive's local RAG, ported to an **LM Studio plugin**. Index a folder of documents
and retrieve passages with **hybrid vector + keyword search fused by Reciprocal
Rank Fusion** — the same method as the Dive app.

## Two backends (auto-selected)

- **sqlite-vec + FTS5 (preferred — parity with Dive).** When a capable `sqlite3`
  binary and the `sqlite-vec` loadable extension are available, the plugin uses
  the exact engines Dive uses: `vec0` for vector KNN and FTS5 `bm25()` for
  keyword, fused with RRF. Like Dive, this runs the `sqlite3` CLI as a
  subprocess and `.load`s the extension — no native Node addon, so it works
  inside the LM Studio plugin runtime.
- **Pure-JS (automatic fallback).** If the sqlite pieces aren't present, it
  falls back to an in-process JSON store with cosine + BM25, so the plugin
  always works.

## Tools

| Tool | What it does |
| --- | --- |
| `index_library` | Chunks the documents folder, embeds each chunk with the LM Studio embedding model, and stores them. Incremental (skips unchanged files by mtime). Reports which backend was used. |
| `search_library` | Retrieves the top passages for a query via hybrid vector + keyword search (RRF), returning each passage with its source file. |

## What matches Dive

Ported from `library/store.js`:

- Chunking — paragraph-based with heading tracking; defaults target 2400 / min
  300 / max 3200 / overlap 0 chars.
- Embedding — per-model input prefixes (`search_query:` / `search_document:`
  for nomic), document compaction, Matryoshka dimension truncation, and
  L2-normalized unit vectors via `/v1/embeddings`.
- Retrieval — vec0 KNN + FTS5 BM25, fused with **RRF** (`score += weight /
  (k + rank + 1)`, k = 60).

- EPUB — a full port of Dive's EPUB parser (`library/epub.js`): reads the zip,
  follows the OPF spine, extracts headed paragraphs, and drops TOC / index /
  boilerplate back matter.
- PDF — text extracted with pdfjs (pure JS). Note: **scanned/image PDFs have no
  text layer and yield nothing** — those need OCR, which is not included.
- Also handles `.txt`, `.md`, `.markdown`, `.text`, `.html`.

Not ported: the finer re-ranking heuristics (facet/strict FTS, semantic-bridge
terms, cross-lingual weighting, metadata/heading bonuses).

## Configuration (plugin settings panel)

- **Documents folder** / **File extensions** — what to index.
- **Embedding server URL / model** — the LM Studio server and embedding model
  (blank model auto-detects one).
- **Vector dimensions** — Matryoshka truncation (nomic); 0 keeps native.
- **Passages to retrieve** — result count.
- **Chunk sizes** — target / overlap / min / max characters.
- **sqlite-vec extension path** — path to the sqlite-vec loadable extension
  (`vec0.dylib`/`.so`/`.dll`). Set this to enable the sqlite-vec backend. If you
  installed sqlite-vec via pip it is typically under the package's
  `site-packages/sqlite_vec/` directory.
- **sqlite3 binary path** — a sqlite3 that allows loadable extensions
  (Homebrew's does); blank auto-detects.

## Develop

```bash
npm install
npm run dev        # lms dev — builds, watches, registers with LM Studio
npm run typecheck
```

## Publish

```bash
npm run push       # lms push — the manifest "owner" must match your LM Studio Hub account
```
