// PDF text extraction via pdfjs-dist (Mozilla's pure-JS PDF engine — no native
// addon, so it runs inside the LM Studio plugin sandbox). Dive does not index
// PDFs, so there is nothing to port; this adds the capability.
import { promises as fs } from "node:fs";

interface PdfTextItem {
  str?: string;
}
interface PdfPage {
  getTextContent(): Promise<{ items: PdfTextItem[] }>;
}
interface PdfDocument {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfPage>;
  destroy(): Promise<void>;
}
interface PdfLib {
  getDocument(src: { data: Uint8Array; useSystemFonts?: boolean; isEvalSupported?: boolean }): {
    promise: Promise<PdfDocument>;
  };
}

// Loaded lazily on first use so pdfjs's optional-canvas polyfill warnings only
// surface if a PDF is actually processed — never at plugin startup.
let pdfjs: PdfLib | null = null;
function loadPdfjs(): PdfLib {
  if (!pdfjs) pdfjs = require("pdfjs-dist/legacy/build/pdf.js") as PdfLib;
  return pdfjs;
}

export async function extractPdfText(filePath: string): Promise<string> {
  const pdfjs = loadPdfjs();
  const buffer = await fs.readFile(filePath);
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: true,
    isEvalSupported: false,
  }).promise;
  const pages: string[] = [];
  try {
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
      const page = await doc.getPage(pageNumber);
      const content = await page.getTextContent();
      const pageText = content.items
        .map((item) => (typeof item.str === "string" ? item.str : ""))
        .join(" ")
        .replace(/[ \t]+/g, " ")
        .trim();
      if (pageText) pages.push(pageText);
    }
  } finally {
    await doc.destroy();
  }
  // pdfjs yields per-page text with no paragraph structure; separate pages with
  // blank lines so the chunker has paragraph boundaries to work with.
  return pages.join("\n\n");
}
