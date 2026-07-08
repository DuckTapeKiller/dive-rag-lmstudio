// Faithful port of Dive's EPUB extractor (library/epub.js): reads the zip with
// yauzl, resolves the OPF spine, extracts spine XHTML to headed paragraphs, and
// drops TOC/index/boilerplate back matter. No native addon — yauzl is pure JS.
import * as path from "node:path";
import yauzl from "yauzl";
import * as cheerio from "cheerio";
import type { Element } from "domhandler";

const MAX_ENTRY_BYTES = 50 * 1024 * 1024;
const XHTML_MEDIA_TYPES = new Set(["application/xhtml+xml", "text/html", "application/x-dtbook+xml"]);
const BLOCK_SELECTOR = ["h1", "h2", "h3", "h4", "h5", "h6", "p", "blockquote", "li", "pre"].join(",");

type CheerioApi = cheerio.CheerioAPI;

interface ManifestItem {
  id: string;
  href: string;
  path: string;
  mediaType: string;
  properties: string;
}

function openZip(filePath: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(
      filePath,
      { autoClose: false, decodeStrings: true, lazyEntries: true, strictFileNames: false, validateEntrySizes: true },
      (error, zipfile) => {
        if (error || !zipfile) reject(error ?? new Error("Could not open EPUB."));
        else resolve(zipfile);
      },
    );
  });
}

function collectEntries(zipfile: yauzl.ZipFile): Promise<Map<string, yauzl.Entry>> {
  return new Promise((resolve, reject) => {
    const entries = new Map<string, yauzl.Entry>();
    zipfile.once("error", reject);
    zipfile.on("entry", (entry: yauzl.Entry) => {
      const normalizedName = normalizeZipPath(entry.fileName);
      if (normalizedName && !normalizedName.endsWith("/")) entries.set(normalizedName, entry);
      zipfile.readEntry();
    });
    zipfile.once("end", () => resolve(entries));
    zipfile.readEntry();
  });
}

function readEntryBuffer(zipfile: yauzl.ZipFile, entry: yauzl.Entry): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zipfile.openReadStream(entry, (error, stream) => {
      if (error || !stream) {
        reject(error ?? new Error("Could not read EPUB entry."));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      stream.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_ENTRY_BYTES) {
          stream.destroy(new Error("EPUB entry exceeded the safety limit."));
          return;
        }
        chunks.push(chunk);
      });
      stream.on("error", reject);
      stream.on("end", () => resolve(Buffer.concat(chunks)));
    });
  });
}

async function readEntryText(zipfile: yauzl.ZipFile, entries: Map<string, yauzl.Entry>, entryPath: string): Promise<string> {
  const normalizedPath = normalizeZipPath(entryPath);
  const entry = entries.get(normalizedPath);
  if (!entry) throw new Error(`EPUB entry not found: ${normalizedPath}`);
  const buffer = await readEntryBuffer(zipfile, entry);
  return buffer.toString("utf8").replace(/^\uFEFF/, "");
}

function normalizeZipPath(value: string): string {
  const raw = String(value || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!raw) return "";
  const normalized = path.posix.normalize(raw);
  if (normalized === "." || normalized.startsWith("../")) return "";
  return normalized;
}

function decodeHref(href: string): string {
  const withoutFragment = String(href || "").split("#")[0];
  try {
    return decodeURIComponent(withoutFragment);
  } catch {
    return withoutFragment;
  }
}

function resolveZipPath(baseDir: string, href: string): string {
  return normalizeZipPath(path.posix.join(baseDir || "", decodeHref(href)));
}

function localName(element: Element): string {
  return String(element?.tagName || element?.name || "")
    .toLowerCase()
    .split(":")
    .pop() as string;
}

function getAttr(element: Element | undefined, names: string[]): string {
  const attrs = element?.attribs ?? {};
  const wanted = new Set(names.map((n) => n.toLowerCase()));
  for (const [key, value] of Object.entries(attrs)) {
    if (wanted.has(key.toLowerCase())) return value;
  }
  return "";
}

function findByLocalName($: CheerioApi, name: string): Element[] {
  const wanted = String(name || "").toLowerCase();
  const matches: Element[] = [];
  $("*").each((_i, element) => {
    if (localName(element as Element) === wanted) matches.push(element as Element);
  });
  return matches;
}

function textsByLocalName($: CheerioApi, name: string): string[] {
  return findByLocalName($, name)
    .map((element) => normalizeInlineText($(element).text()))
    .filter(Boolean);
}

function firstTextByLocalName($: CheerioApi, name: string): string {
  return textsByLocalName($, name)[0] || "";
}

function loadXml(xml: string): CheerioApi {
  return cheerio.load(xml, { xml: { lowerCaseAttributeNames: false, lowerCaseTags: false } });
}

export function parseContainerXml(containerXml: string): string {
  const $ = loadXml(containerXml);
  const rootfile = findByLocalName($, "rootfile")[0];
  const fullPath = getAttr(rootfile, ["full-path"]);
  if (!fullPath) throw new Error("EPUB container.xml has no rootfile path.");
  return normalizeZipPath(fullPath);
}

function parseOpfMetadata(opfXml: string): { title: string; author: string } {
  const $ = loadXml(opfXml);
  const title = firstTextByLocalName($, "title");
  const authors = Array.from(new Set(textsByLocalName($, "creator")));
  return { title, author: authors.join(", ") };
}

function isReadableManifestItem(item: ManifestItem | undefined): boolean {
  if (!item?.path) return false;
  if (item.properties.split(/\s+/).includes("nav")) return false;
  const extension = path.posix.extname(item.path).toLowerCase();
  return (
    XHTML_MEDIA_TYPES.has(item.mediaType) || extension === ".xhtml" || extension === ".html" || extension === ".htm"
  );
}

function dedupeChapterItems(items: ManifestItem[]): ManifestItem[] {
  const seen = new Set<string>();
  const result: ManifestItem[] = [];
  for (const item of items) {
    if (seen.has(item.path)) continue;
    seen.add(item.path);
    result.push(item);
  }
  return result;
}

interface ParsedOpf {
  title: string;
  author: string;
  chapters: ManifestItem[];
  navPath: string;
  ncxPath: string;
}

function parseOpf(opfXml: string, opfPath: string): ParsedOpf {
  const $ = loadXml(opfXml);
  const baseDir = path.posix.dirname(opfPath);
  const { title, author } = parseOpfMetadata(opfXml);
  const manifest = new Map<string, ManifestItem>();

  for (const item of findByLocalName($, "item")) {
    const id = getAttr(item, ["id"]);
    const href = getAttr(item, ["href"]);
    if (!id || !href) continue;
    manifest.set(id, {
      id,
      href,
      path: resolveZipPath(baseDir === "." ? "" : baseDir, href),
      mediaType: getAttr(item, ["media-type"]).toLowerCase(),
      properties: getAttr(item, ["properties"]).toLowerCase(),
    });
  }

  const spine: ManifestItem[] = [];
  for (const itemref of findByLocalName($, "itemref")) {
    const idref = getAttr(itemref, ["idref"]);
    const linear = getAttr(itemref, ["linear"]).toLowerCase();
    const item = manifest.get(idref);
    if (!item || linear === "no") continue;
    if (isReadableManifestItem(item)) spine.push(item);
  }
  if (!spine.length) {
    for (const item of manifest.values()) if (isReadableManifestItem(item)) spine.push(item);
    spine.sort((a, b) => a.path.localeCompare(b.path));
  }

  let navPath = "";
  let ncxPath = "";
  for (const item of manifest.values()) {
    if (!navPath && item.properties.split(/\s+/).includes("nav")) navPath = item.path;
    if (!ncxPath && (item.mediaType === "application/x-dtbncx+xml" || path.posix.extname(item.path).toLowerCase() === ".ncx")) {
      ncxPath = item.path;
    }
  }
  return { title, author, chapters: dedupeChapterItems(spine), navPath, ncxPath };
}

function normalizeInlineText(text: string): string {
  return String(text || "").replace(/ /g, " ").replace(/[ \t\r\n]+/g, " ").trim();
}

function foldText(text: string): string {
  return normalizeInlineText(text).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function normalizeMetadataComparable(text: string): string {
  return foldText(text).replace(/^#+\s*/, "").trim();
}

function isLikelyNavigationText(text: string): boolean {
  const n = foldText(text);
  return [
    "contents", "table of contents", "indice", "indice de contenido", "previous", "next", "back",
    "cover", "cubierta", "portada", "contraportada", "copyright", "title page",
  ].includes(n);
}

function isBoilerplateText(text: string): boolean {
  const normalized = foldText(text);
  if (!normalized) return true;
  if (isLikelyNavigationText(normalized)) return true;
  if (/^epub(?: base)?\s+r?\d+(?:\.\d+)*(?:\s+\S+)?$/.test(normalized)) return true;
  if (/^(titivillus|armandathos)\s+\d{1,2}\.\d{1,2}\.\d{2,4}$/.test(normalized)) return true;
  if (/^indice de contenido\b/.test(normalized)) return true;
  if (/^todos los derechos reservados\b/.test(normalized)) return true;
  if (/^copyright\b/.test(normalized)) return true;
  if (/^isbn(?:\s|:)/.test(normalized)) return true;
  if (/^deposito legal(?:\s|:)/.test(normalized)) return true;
  if (/\bdirector de la coleccion\b/.test(normalized)) return true;
  if (/^descubrir la filosofia\s*-\s*\d+$/.test(normalized)) return true;
  return /^(titulo original|traduccion|editor digital|diseno de cubierta|diseno de portada|diseno y maquetacion|ilustracion de portada|ilustraciones|imagen de cubierta|cubierta|maquetacion|correccion|editorial|coleccion):/.test(
    normalized,
  );
}

function escapeRegExp(text: string): string {
  return String(text || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function cleanEpubText(text: string, metadata: { title?: string; author?: string } = {}): string {
  const title = normalizeMetadataComparable(metadata.title || "");
  const author = normalizeMetadataComparable(metadata.author || "");
  const paragraphs = String(text || "").split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const cleaned: string[] = [];
  for (let index = 0; index < paragraphs.length; index += 1) {
    const paragraph = paragraphs[index];
    const comparable = normalizeMetadataComparable(paragraph);
    if (isBoilerplateText(paragraph)) continue;
    if (
      index < 80 &&
      comparable &&
      (comparable === title ||
        comparable === author ||
        (author && new RegExp(`^${escapeRegExp(author)},?\\s+\\d{4}$`).test(comparable)))
    ) {
      continue;
    }
    cleaned.push(paragraph);
  }
  return cleaned.join("\n\n");
}

function extractHtmlTextWithMode(html: string, xmlMode: boolean): string {
  const $ = xmlMode ? cheerio.load(html, { xml: true }) : cheerio.load(html);
  $("script, style, nav, head, svg, img, audio, video, object, iframe").remove();

  const blocks: string[] = [];
  $(BLOCK_SELECTOR).each((_i, element) => {
    const el = element as Element;
    const tag = localName(el);
    const $element = $(el);
    let text: string;
    if ($element.find(BLOCK_SELECTOR).length > 0) {
      const clone = $element.clone();
      clone.find(BLOCK_SELECTOR).remove();
      text = normalizeInlineText(clone.text());
    } else {
      text = normalizeInlineText($element.text());
    }
    if (!text || isBoilerplateText(text)) return;
    blocks.push(/^h[1-6]$/.test(tag) ? `# ${text}` : text);
  });

  if (!blocks.length) {
    const bodyText = normalizeInlineText($("body").text() || $.root().text());
    if (bodyText && !isBoilerplateText(bodyText)) blocks.push(bodyText);
  }
  return blocks.join("\n\n");
}

export function extractHtmlText(html: string): string {
  const source = String(html || "");
  const htmlText = extractHtmlTextWithMode(source, false);
  if (htmlText) return htmlText;
  return extractHtmlTextWithMode(source, true);
}

const BACK_MATTER_TITLES = new Set([
  "index", "bibliography", "references", "abbreviations", "linguistic abbreviations", "list of abbreviations",
  "contents", "table of contents", "detailed table of contents", "series contents", "copyright", "copyright page",
  "title page", "half title page", "indice", "indice analitico", "indice onomastico", "indice de materias",
  "indice de nombres", "indice tematico", "bibliografia", "referencias", "abreviaturas", "sumario", "contenido",
  "creditos", "derechos de autor", "portada", "pagina de titulo",
]);

function isBackMatterTitle(title: string): boolean {
  if (!title) return false;
  return BACK_MATTER_TITLES.has(foldText(title));
}

// Content-based detector for alphabetical INDEX pages (dominated by page/volume
// reference tokens), matching Dive's threshold of 0.30.
export function isIndexLikeSection(text: string): boolean {
  const tokens = String(text || "").match(/\S+/g) || [];
  if (tokens.length < 150) return false;
  let numericTokens = 0;
  for (const token of tokens) {
    if (/^[\d(]?\d[\d.,;:&nf()–-]*$/i.test(token)) numericTokens += 1;
  }
  return numericTokens / tokens.length >= 0.3;
}

function parseNavTitleMap(xml: string, docPath: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!xml) return map;
  let $: CheerioApi;
  try {
    $ = loadXml(xml);
  } catch {
    return map;
  }
  const baseDir = path.posix.dirname(docPath || "");
  for (const anchor of findByLocalName($, "a")) {
    const href = getAttr(anchor, ["href"]);
    if (!href || href.includes("#")) continue;
    const target = resolveZipPath(baseDir === "." ? "" : baseDir, href);
    const title = normalizeInlineText($(anchor).text());
    if (target && title && !map.has(target)) map.set(target, title);
  }
  return map;
}

function parseNcxTitleMap(xml: string, docPath: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!xml) return map;
  let $: CheerioApi;
  try {
    $ = loadXml(xml);
  } catch {
    return map;
  }
  const baseDir = path.posix.dirname(docPath || "");
  for (const navPoint of findByLocalName($, "navpoint")) {
    let src = "";
    let title = "";
    $(navPoint)
      .find("*")
      .each((_i, element) => {
        const ln = localName(element as Element);
        if (!src && ln === "content") src = getAttr(element as Element, ["src"]);
        if (!title && ln === "text") title = normalizeInlineText($(element).text());
      });
    if (!src || src.includes("#")) continue;
    const target = resolveZipPath(baseDir === "." ? "" : baseDir, src);
    if (target && title && !map.has(target)) map.set(target, title);
  }
  return map;
}

async function buildBackMatterPaths(
  zipfile: yauzl.ZipFile,
  entries: Map<string, yauzl.Entry>,
  opf: ParsedOpf,
): Promise<Set<string>> {
  let titleMap = new Map<string, string>();
  if (opf.navPath) {
    try {
      titleMap = parseNavTitleMap(await readEntryText(zipfile, entries, opf.navPath), opf.navPath);
    } catch {
      titleMap = new Map();
    }
  }
  if (!titleMap.size && opf.ncxPath) {
    try {
      titleMap = parseNcxTitleMap(await readEntryText(zipfile, entries, opf.ncxPath), opf.ncxPath);
    } catch {
      titleMap = new Map();
    }
  }
  const paths = new Set<string>();
  for (const [filePath, title] of titleMap) if (isBackMatterTitle(title)) paths.add(filePath);
  return paths;
}

export interface EpubResult {
  title: string;
  author: string;
  text: string;
  chapterCount: number;
}

// Extract an EPUB to cleaned, spine-ordered text with markdown headings.
export async function extractEpub(filePath: string): Promise<EpubResult> {
  const zipfile = await openZip(filePath);
  try {
    const entries = await collectEntries(zipfile);
    const containerXml = await readEntryText(zipfile, entries, "META-INF/container.xml");
    const opfPath = parseContainerXml(containerXml);
    const opf = parseOpf(await readEntryText(zipfile, entries, opfPath), opfPath);
    const backMatterPaths = await buildBackMatterPaths(zipfile, entries, opf);
    const chapterTexts: string[] = [];

    for (const chapter of opf.chapters) {
      if (backMatterPaths.has(chapter.path)) continue;
      try {
        const chapterText = extractHtmlText(await readEntryText(zipfile, entries, chapter.path));
        if (chapterText && isIndexLikeSection(chapterText)) continue;
        if (chapterText) chapterTexts.push(chapterText);
      } catch {
        /* skip unreadable chapter */
      }
    }

    if (!chapterTexts.length) throw new Error("EPUB did not contain extractable spine text.");
    return {
      title: opf.title,
      author: opf.author,
      text: cleanEpubText(chapterTexts.join("\n\n"), { title: opf.title, author: opf.author }),
      chapterCount: chapterTexts.length,
    };
  } finally {
    zipfile.close();
  }
}
