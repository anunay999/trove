/**
 * Pure-JS document format detection and structured text extraction for
 * `.pdf`, `.docx`, `.pptx`, `.ppt`, `.xlsx`, `.txt`, and `.md`.
 *
 * Output uses clean Markdown headings (`#`/`##`, `## Page N`, `## Slide N`,
 * `## Sheet: <Name>`) and Markdown tables so Trove's section-aware chunker
 * (`splitTextUnits`) preserves document structure automatically.
 */

import CFB from "cfb";
import { unzipSync, type UnzipFileInfo } from "fflate";
import { extractText as extractPdfPages, getDocumentProxy } from "unpdf";

export type DocumentFormat = "pdf" | "docx" | "pptx" | "ppt" | "xlsx" | "txt" | "md";

export const DOCUMENT_MIME_BY_FORMAT: Readonly<Record<DocumentFormat, string>> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ppt: "application/vnd.ms-powerpoint",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  txt: "text/plain",
  md: "text/markdown",
};

export const DOCUMENT_MIME_TYPES: ReadonlySet<string> = new Set([
  ...Object.values(DOCUMENT_MIME_BY_FORMAT),
  "text/x-markdown",
]);

export const DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  ".pdf",
  ".docx",
  ".pptx",
  ".ppt",
  ".xlsx",
  ".txt",
  ".md",
]);

export const DEFAULT_MAX_EXTRACTED_CHARS = 500_000;
export const DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
const MAX_ZIP_SELECTED_ENTRIES = 2_000;
const MAX_PPT_RECORD_DEPTH = 64;
const MAX_XLSX_COLUMNS = 200;

export type DocumentExtractionErrorCode =
  | "unsupported_format"
  | "corrupt_file"
  | "zip_limit_exceeded"
  | "extraction_failed";

export class DocumentExtractionError extends Error {
  readonly code: DocumentExtractionErrorCode;

  constructor(code: DocumentExtractionErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DocumentExtractionError";
    this.code = code;
  }
}

export interface DocumentExtractionResult {
  text: string;
  format: DocumentFormat;
  mimeType: string;
  method: string;
  pageCount?: number;
  slideCount?: number;
  sheetCount?: number;
}

export interface DetectDocumentFormatOptions {
  filename?: string | null | undefined;
  mimeType?: string | null | undefined;
}

export interface ExtractDocumentOptions extends DetectDocumentFormatOptions {
  maxChars?: number | undefined;
  maxUncompressedBytes?: number | undefined;
}

const MIME_TO_FORMAT: Readonly<Record<string, DocumentFormat>> = {
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/x-markdown": "md",
};

const EXTENSION_TO_FORMAT: Readonly<Record<string, DocumentFormat>> = {
  ".pdf": "pdf",
  ".docx": "docx",
  ".pptx": "pptx",
  ".ppt": "ppt",
  ".xlsx": "xlsx",
  ".txt": "txt",
  ".md": "md",
  ".markdown": "md",
};

const GENERIC_MIMES = new Set([
  "",
  "application/octet-stream",
  "binary/octet-stream",
  "application/zip",
  "application/x-zip-compressed",
  "application/x-ole-storage",
  "application/cdfv2",
  "application/vnd.ms-office",
]);

function cleanMime(mimeType: string | null | undefined): string {
  if (!mimeType) return "";
  return mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function extractExtension(filename: string | null | undefined): string {
  if (!filename) return "";
  const base = filename.split(/[/\\]/).pop()?.trim() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot).toLowerCase();
}

/**
 * Detect a supported document format from MIME type and/or filename.
 * Exact MIME types take precedence, except `text/plain` with a `.md`/`.markdown`
 * filename resolves to `"md"`, and missing or generic MIME types
 * (`application/octet-stream`, `application/zip`, etc.) fall back to filename
 * extension.
 */
export function detectDocumentFormat(
  opts: DetectDocumentFormatOptions,
): { format: DocumentFormat; mimeType: string } | null {
  const mime = cleanMime(opts.mimeType);
  const ext = extractExtension(opts.filename);
  const extFormat = ext ? EXTENSION_TO_FORMAT[ext] : undefined;

  if (mime && !GENERIC_MIMES.has(mime)) {
    const mimeFormat = MIME_TO_FORMAT[mime];
    if (!mimeFormat) return null;
    if (mimeFormat === "txt" && extFormat === "md") {
      return { format: "md", mimeType: DOCUMENT_MIME_BY_FORMAT.md };
    }
    return { format: mimeFormat, mimeType: DOCUMENT_MIME_BY_FORMAT[mimeFormat] };
  }

  if (extFormat) {
    return { format: extFormat, mimeType: DOCUMENT_MIME_BY_FORMAT[extFormat] };
  }

  return null;
}

// ---- Text & XML helpers ------------------------------------------------------

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });

function truncateText(text: string, maxChars: number): string {
  if (maxChars > 0 && text.length > maxChars) {
    return text.slice(0, maxChars).trimEnd();
  }
  return text;
}

function normalizePlainText(raw: string): string {
  return raw
    .replace(/^\uFEFF/, "")
    .replace(/\0/g, "")
    .replace(/\r\n?/g, "\n")
    .trim();
}

function cleanPageWhitespace(raw: string): string {
  return raw
    .replace(/^\uFEFF/, "")
    .replace(/\0/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function escapeTableCell(value: string): string {
  return value.replace(/\r\n?|\n/g, " ").replace(/\s+/g, " ").trim().replace(/\|/g, "\\|");
}

function formatMarkdownTable(rows: string[][]): string {
  const nonEmptyRows = rows.filter((row) => row.some((cell) => cell.trim().length > 0));
  if (nonEmptyRows.length === 0) return "";
  const colCount = Math.min(
    MAX_XLSX_COLUMNS,
    Math.max(1, ...nonEmptyRows.map((row) => row.length)),
  );
  const normalizeRow = (row: string[]): string => {
    const cells: string[] = [];
    for (let i = 0; i < colCount; i += 1) {
      cells.push(escapeTableCell(row[i] ?? ""));
    }
    return `| ${cells.join(" | ")} |`;
  };

  const lines: string[] = [];
  lines.push(normalizeRow(nonEmptyRows[0] ?? []));
  lines.push(`| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`);
  for (let r = 1; r < nonEmptyRows.length; r += 1) {
    lines.push(normalizeRow(nonEmptyRows[r] ?? []));
  }
  return lines.join("\n");
}

const NAMED_XML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeXmlEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (match, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) {
        return String.fromCodePoint(code);
      }
      return "";
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) {
        return String.fromCodePoint(code);
      }
      return "";
    }
    return NAMED_XML_ENTITIES[entity] ?? match;
  });
}

type XmlToken =
  | { type: "open"; name: string; localName: string; attrs: Record<string, string>; selfClosing: boolean }
  | { type: "close"; name: string; localName: string }
  | { type: "text"; value: string };

function localTagName(name: string): string {
  const colon = name.indexOf(":");
  return colon >= 0 ? name.slice(colon + 1) : name;
}

function parseXmlAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(raw)) !== null) {
    const rawName = match[1];
    if (!rawName) continue;
    const rawVal = match[2] ?? match[3] ?? "";
    const decoded = decodeXmlEntities(rawVal);
    attrs[rawName] = decoded;
    const local = localTagName(rawName);
    if (!(local in attrs)) {
      attrs[local] = decoded;
    }
  }
  return attrs;
}

/**
 * Lightweight, linear-time XML tokenizer supporting namespaces, attributes,
 * CDATA sections, comments, and processing instructions.
 */
function* tokenizeXml(xml: string): Generator<XmlToken> {
  const len = xml.length;
  let i = 0;

  while (i < len) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) {
      const tail = xml.slice(i);
      if (tail) yield { type: "text", value: decodeXmlEntities(tail) };
      break;
    }
    if (lt > i) {
      yield { type: "text", value: decodeXmlEntities(xml.slice(i, lt)) };
    }

    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      i = end < 0 ? len : end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      const value = end < 0 ? xml.slice(lt + 9) : xml.slice(lt + 9, end);
      if (value) yield { type: "text", value };
      i = end < 0 ? len : end + 3;
      continue;
    }
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      i = end < 0 ? len : end + 2;
      continue;
    }
    if (xml.startsWith("<!", lt)) {
      const end = xml.indexOf(">", lt + 2);
      i = end < 0 ? len : end + 1;
      continue;
    }

    // Find closing `>` respecting quoted attribute values.
    let gt = -1;
    let quote: string | null = null;
    for (let j = lt + 1; j < len; j += 1) {
      const ch = xml[j];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        gt = j;
        break;
      }
    }
    if (gt < 0) break;

    const tagContent = xml.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!tagContent) continue;

    if (tagContent.startsWith("/")) {
      const name = tagContent.slice(1).trim();
      if (name) {
        yield { type: "close", name, localName: localTagName(name) };
      }
      continue;
    }

    const selfClosing = tagContent.endsWith("/");
    const inner = selfClosing ? tagContent.slice(0, -1).trim() : tagContent;
    const spaceIdx = inner.search(/\s/);
    const name = spaceIdx < 0 ? inner : inner.slice(0, spaceIdx);
    const attrSlice = spaceIdx < 0 ? "" : inner.slice(spaceIdx + 1);
    if (!name) continue;

    yield {
      type: "open",
      name,
      localName: localTagName(name),
      attrs: attrSlice ? parseXmlAttributes(attrSlice) : {},
      selfClosing,
    };
  }
}

// ---- Safe OOXML ZIP reader ---------------------------------------------------

function normalizeZipPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+/, "");
}

function readOfficeZipEntries(
  bytes: Uint8Array,
  shouldRead: (normalizedPath: string) => boolean,
  maxUncompressedBytes: number,
): Map<string, string> {
  if (bytes.byteLength < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new DocumentExtractionError("corrupt_file", "Invalid Office archive: missing ZIP header.");
  }

  let selectedEntries = 0;
  let declaredBytes = 0;

  let unzipped: Record<string, Uint8Array>;
  try {
    unzipped = unzipSync(bytes, {
      filter(info: UnzipFileInfo): boolean {
        const normalized = normalizeZipPath(info.name);
        if (!shouldRead(normalized)) return false;

        selectedEntries += 1;
        if (selectedEntries > MAX_ZIP_SELECTED_ENTRIES) {
          throw new DocumentExtractionError(
            "zip_limit_exceeded",
            `Office archive exceeds maximum allowed XML entry count (${MAX_ZIP_SELECTED_ENTRIES}).`,
          );
        }

        const size = Number.isFinite(info.originalSize) ? info.originalSize : 0;
        if (size > maxUncompressedBytes || declaredBytes + size > maxUncompressedBytes) {
          throw new DocumentExtractionError(
            "zip_limit_exceeded",
            `Office archive exceeds maximum uncompressed safety limit (${maxUncompressedBytes} bytes).`,
          );
        }
        declaredBytes += size;
        return true;
      },
    });
  } catch (error) {
    if (error instanceof DocumentExtractionError) throw error;
    throw new DocumentExtractionError(
      "corrupt_file",
      `Failed to decompress Office ZIP archive: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  let actualBytes = 0;
  const entries = new Map<string, string>();
  for (const [rawName, content] of Object.entries(unzipped)) {
    actualBytes += content.byteLength;
    if (actualBytes > maxUncompressedBytes) {
      throw new DocumentExtractionError(
        "zip_limit_exceeded",
        `Office archive exceeds maximum uncompressed safety limit (${maxUncompressedBytes} bytes).`,
      );
    }
    entries.set(normalizeZipPath(rawName), UTF8_DECODER.decode(content));
  }
  return entries;
}

function findEntryCaseInsensitive(entries: Map<string, string>, targetPath: string): string | undefined {
  const normalized = normalizeZipPath(targetPath);
  const direct = entries.get(normalized);
  if (direct !== undefined) return direct;
  const lower = normalized.toLowerCase();
  for (const [key, value] of entries) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

// ---- PDF extractor -----------------------------------------------------------

function hasPdfHeader(bytes: Uint8Array): boolean {
  const probeLen = Math.min(bytes.byteLength, 1024);
  for (let i = 0; i <= probeLen - 5; i += 1) {
    if (
      bytes[i] === 0x25 && // %
      bytes[i + 1] === 0x50 && // P
      bytes[i + 2] === 0x44 && // D
      bytes[i + 3] === 0x46 && // F
      bytes[i + 4] === 0x2d // -
    ) {
      return true;
    }
  }
  return false;
}

async function extractPdf(bytes: Uint8Array, maxChars: number): Promise<DocumentExtractionResult> {
  if (!hasPdfHeader(bytes)) {
    throw new DocumentExtractionError("corrupt_file", "Invalid PDF: missing %PDF- header.");
  }

  let totalPages: number;
  let pages: string[];
  try {
    const pdf = await getDocumentProxy(bytes.slice(), { verbosity: 0 });
    try {
      const result = await extractPdfPages(pdf, { mergePages: false });
      totalPages = result.totalPages;
      pages = result.text;
    } finally {
      await pdf.cleanup().catch(() => {});
    }
  } catch (error) {
    throw new DocumentExtractionError(
      "corrupt_file",
      `Failed to parse PDF document: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  const cleanedPages = pages.map((page) => cleanPageWhitespace(page));
  let output: string;
  if (totalPages <= 1) {
    output = cleanedPages[0] ?? "";
  } else {
    const sections: string[] = [];
    for (let i = 0; i < cleanedPages.length; i += 1) {
      const pageText = cleanedPages[i] ?? "";
      if (pageText.length > 0) {
        sections.push(`## Page ${i + 1}\n\n${pageText}`);
      }
    }
    output = sections.join("\n\n");
  }

  return {
    text: truncateText(output, maxChars),
    format: "pdf",
    mimeType: DOCUMENT_MIME_BY_FORMAT.pdf,
    method: "pdf",
    pageCount: totalPages,
  };
}

// ---- DOCX extractor ----------------------------------------------------------

function parseHeadingLevelFromStyleName(name: string): number | null {
  const trimmed = name.trim();
  const headingMatch = /^heading\s*([1-6])$/i.exec(trimmed);
  if (headingMatch?.[1]) return Number.parseInt(headingMatch[1], 10);
  if (/^title$/i.test(trimmed)) return 1;
  if (/^subtitle$/i.test(trimmed)) return 2;
  return null;
}

function parseDocxStyles(stylesXml: string | undefined): Map<string, number> {
  const map = new Map<string, number>();
  if (!stylesXml) return map;

  let currentStyleId: string | null = null;
  for (const token of tokenizeXml(stylesXml)) {
    if (token.type === "open") {
      if (token.localName === "style") {
        currentStyleId = token.attrs.styleId ?? null;
      } else if (currentStyleId && token.localName === "name") {
        const val = token.attrs.val;
        const level = val ? parseHeadingLevelFromStyleName(val) : null;
        if (level !== null) map.set(currentStyleId, level);
      } else if (currentStyleId && token.localName === "outlineLvl") {
        const raw = token.attrs.val;
        const parsed = raw !== undefined ? Number.parseInt(raw, 10) : NaN;
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 5 && !map.has(currentStyleId)) {
          map.set(currentStyleId, parsed + 1);
        }
      }
    } else if (token.type === "close" && token.localName === "style") {
      currentStyleId = null;
    }
  }
  return map;
}

type DocxBlock = { kind: "heading" | "list" | "paragraph" | "table"; text: string };

function extractDocx(
  bytes: Uint8Array,
  maxChars: number,
  maxUncompressedBytes: number,
): DocumentExtractionResult {
  const entries = readOfficeZipEntries(
    bytes,
    (path) => {
      const lower = path.toLowerCase();
      return lower === "word/document.xml" || lower === "word/styles.xml";
    },
    maxUncompressedBytes,
  );

  const documentXml = findEntryCaseInsensitive(entries, "word/document.xml");
  if (!documentXml) {
    throw new DocumentExtractionError("corrupt_file", "Invalid DOCX: missing word/document.xml.");
  }

  const styleHeadings = parseDocxStyles(findEntryCaseInsensitive(entries, "word/styles.xml"));
  const blocks: DocxBlock[] = [];

  let inBody = false;
  let inParagraph = false;
  let inText = false;
  let delDepth = 0;
  let tableDepth = 0;

  let paragraphParts: string[] = [];
  let paragraphStyle: string | null = null;
  let paragraphOutlineLvl: number | null = null;
  let paragraphIsList = false;

  let currentTableRows: string[][] = [];
  let currentRowCells: string[] = [];
  let currentCellParagraphs: string[] = [];

  for (const token of tokenizeXml(documentXml)) {
    if (token.type === "open") {
      const tag = token.localName;
      if (tag === "body") {
        inBody = true;
        continue;
      }
      if (!inBody) continue;

      if (tag === "del") {
        if (!token.selfClosing) delDepth += 1;
        continue;
      }
      if (delDepth > 0) continue;

      if (tag === "tbl") {
        if (!token.selfClosing) {
          tableDepth += 1;
          if (tableDepth === 1) {
            currentTableRows = [];
          }
        }
      } else if (tag === "tr" && tableDepth === 1) {
        if (!token.selfClosing) {
          currentRowCells = [];
        }
      } else if (tag === "tc" && tableDepth === 1) {
        if (!token.selfClosing) {
          currentCellParagraphs = [];
        }
      } else if (tag === "p") {
        if (!token.selfClosing) {
          inParagraph = true;
          paragraphParts = [];
          paragraphStyle = null;
          paragraphOutlineLvl = null;
          paragraphIsList = false;
        }
      } else if (inParagraph) {
        if (tag === "pStyle") {
          paragraphStyle = token.attrs.val ?? null;
        } else if (tag === "outlineLvl") {
          const parsed = token.attrs.val !== undefined ? Number.parseInt(token.attrs.val, 10) : NaN;
          if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 5) {
            paragraphOutlineLvl = parsed + 1;
          }
        } else if (tag === "numPr") {
          paragraphIsList = true;
        } else if (tag === "t") {
          if (!token.selfClosing) inText = true;
        } else if (tag === "tab") {
          paragraphParts.push("\t");
        } else if (tag === "br" || tag === "cr") {
          paragraphParts.push("\n");
        }
      }
    } else if (token.type === "text") {
      if (inBody && inParagraph && inText && delDepth === 0) {
        paragraphParts.push(token.value);
      }
    } else if (token.type === "close") {
      const tag = token.localName;
      if (tag === "body") {
        inBody = false;
        continue;
      }
      if (!inBody) continue;

      if (tag === "del" && delDepth > 0) {
        delDepth -= 1;
        continue;
      }
      if (delDepth > 0) continue;

      if (tag === "t") {
        inText = false;
      } else if (tag === "p" && inParagraph) {
        inParagraph = false;
        inText = false;
        const rawText = paragraphParts.join("").replace(/\r\n?/g, "\n").trim();
        if (rawText.length > 0) {
          if (tableDepth > 0) {
            currentCellParagraphs.push(rawText);
          } else {
            let headingLevel: number | null = paragraphOutlineLvl;
            if (paragraphStyle) {
              headingLevel =
                parseHeadingLevelFromStyleName(paragraphStyle)
                ?? styleHeadings.get(paragraphStyle)
                ?? paragraphOutlineLvl;
            }

            if (headingLevel !== null) {
              const singleLine = rawText.replace(/\s+/g, " ").trim();
              blocks.push({ kind: "heading", text: `${"#".repeat(headingLevel)} ${singleLine}` });
            } else if (paragraphIsList) {
              const singleLine = rawText.replace(/\s+/g, " ").trim();
              blocks.push({ kind: "list", text: `- ${singleLine}` });
            } else {
              blocks.push({ kind: "paragraph", text: rawText.replace(/[ \t]+/g, " ") });
            }
          }
        }
      } else if (tag === "tc" && tableDepth === 1) {
        currentRowCells.push(currentCellParagraphs.join(" "));
        currentCellParagraphs = [];
      } else if (tag === "tr" && tableDepth === 1) {
        if (currentRowCells.length > 0) {
          currentTableRows.push(currentRowCells);
        }
        currentRowCells = [];
      } else if (tag === "tbl" && tableDepth > 0) {
        if (tableDepth === 1) {
          const tableMd = formatMarkdownTable(currentTableRows);
          if (tableMd) {
            blocks.push({ kind: "table", text: tableMd });
          }
          currentTableRows = [];
        }
        tableDepth -= 1;
      }
    }
  }

  let output = "";
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    if (!block) continue;
    if (i > 0) {
      const prev = blocks[i - 1];
      output += prev?.kind === "list" && block.kind === "list" ? "\n" : "\n\n";
    }
    output += block.text;
  }

  return {
    text: truncateText(output.trim(), maxChars),
    format: "docx",
    mimeType: DOCUMENT_MIME_BY_FORMAT.docx,
    method: "docx_ooxml",
  };
}

// ---- PPTX extractor ----------------------------------------------------------

function resolveRelativeZipPath(baseDir: string, target: string): string {
  const cleanTarget = target.replace(/\\/g, "/");
  if (cleanTarget.startsWith("/")) {
    return normalizeZipPath(cleanTarget);
  }
  const baseParts = normalizeZipPath(baseDir).split("/").filter(Boolean);
  for (const part of cleanTarget.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      baseParts.pop();
    } else {
      baseParts.push(part);
    }
  }
  return baseParts.join("/");
}

function parseNotesTargetFromSlideRels(relsXml: string | undefined): string | null {
  if (!relsXml) return null;
  for (const token of tokenizeXml(relsXml)) {
    if (token.type === "open" && token.localName === "Relationship") {
      const type = token.attrs.Type ?? "";
      const target = token.attrs.Target ?? "";
      if (type.toLowerCase().includes("notesslide") && target) {
        return resolveRelativeZipPath("ppt/slides", target);
      }
    }
  }
  return null;
}

function extractDrawingMlText(xml: string): string {
  const blocks: string[] = [];
  let inParagraph = false;
  let inText = false;
  let skipFieldDepth = 0;
  let tableDepth = 0;

  let paragraphParts: string[] = [];
  let currentTableRows: string[][] = [];
  let currentRowCells: string[] = [];
  let currentCellParagraphs: string[] = [];

  for (const token of tokenizeXml(xml)) {
    if (token.type === "open") {
      const tag = token.localName;
      if (tag === "fld") {
        const fldType = (token.attrs.type ?? "").toLowerCase();
        if (fldType === "slidenum" && !token.selfClosing) {
          skipFieldDepth += 1;
        }
        continue;
      }
      if (skipFieldDepth > 0) continue;

      if (tag === "tbl") {
        if (!token.selfClosing) {
          tableDepth += 1;
          if (tableDepth === 1) currentTableRows = [];
        }
      } else if (tag === "tr" && tableDepth === 1) {
        if (!token.selfClosing) currentRowCells = [];
      } else if (tag === "tc" && tableDepth === 1) {
        if (!token.selfClosing) currentCellParagraphs = [];
      } else if (tag === "p") {
        if (!token.selfClosing) {
          inParagraph = true;
          paragraphParts = [];
        }
      } else if (inParagraph) {
        if (tag === "t") {
          if (!token.selfClosing) inText = true;
        } else if (tag === "tab") {
          paragraphParts.push(" ");
        } else if (tag === "br") {
          paragraphParts.push("\n");
        }
      }
    } else if (token.type === "text") {
      if (inParagraph && inText && skipFieldDepth === 0) {
        paragraphParts.push(token.value);
      }
    } else if (token.type === "close") {
      const tag = token.localName;
      if (tag === "fld" && skipFieldDepth > 0) {
        skipFieldDepth -= 1;
        continue;
      }
      if (skipFieldDepth > 0) continue;

      if (tag === "t") {
        inText = false;
      } else if (tag === "p" && inParagraph) {
        inParagraph = false;
        inText = false;
        const text = paragraphParts.join("").replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ").trim();
        if (text.length > 0) {
          if (tableDepth > 0) {
            currentCellParagraphs.push(text);
          } else {
            blocks.push(text);
          }
        }
      } else if (tag === "tc" && tableDepth === 1) {
        currentRowCells.push(currentCellParagraphs.join(" "));
        currentCellParagraphs = [];
      } else if (tag === "tr" && tableDepth === 1) {
        if (currentRowCells.length > 0) currentTableRows.push(currentRowCells);
        currentRowCells = [];
      } else if (tag === "tbl" && tableDepth > 0) {
        if (tableDepth === 1) {
          const tableMd = formatMarkdownTable(currentTableRows);
          if (tableMd) blocks.push(tableMd);
          currentTableRows = [];
        }
        tableDepth -= 1;
      }
    }
  }

  return blocks.join("\n").trim();
}

function extractPptx(
  bytes: Uint8Array,
  maxChars: number,
  maxUncompressedBytes: number,
): DocumentExtractionResult {
  const slidePattern = /^ppt\/slides\/slide(\d+)\.xml$/i;
  const slideRelsPattern = /^ppt\/slides\/_rels\/slide(\d+)\.xml\.rels$/i;
  const notesPattern = /^ppt\/notesSlides\/[^/]+\.xml$/i;

  const entries = readOfficeZipEntries(
    bytes,
    (path) => slidePattern.test(path) || slideRelsPattern.test(path) || notesPattern.test(path),
    maxUncompressedBytes,
  );

  const slides: Array<{ num: number; path: string; xml: string }> = [];
  for (const [path, xml] of entries) {
    const match = slidePattern.exec(path);
    if (match?.[1]) {
      slides.push({ num: Number.parseInt(match[1], 10), path, xml });
    }
  }

  if (slides.length === 0) {
    throw new DocumentExtractionError("corrupt_file", "Invalid PPTX: no slides found in archive.");
  }

  slides.sort((a, b) => a.num - b.num);

  const sections: string[] = [];
  for (let i = 0; i < slides.length; i += 1) {
    const slide = slides[i];
    if (!slide) continue;
    const bodyText = extractDrawingMlText(slide.xml);

    const relsXml = findEntryCaseInsensitive(entries, `ppt/slides/_rels/slide${slide.num}.xml.rels`);
    const notesPath = parseNotesTargetFromSlideRels(relsXml) ?? `ppt/notesSlides/notesSlide${slide.num}.xml`;
    const notesXml = findEntryCaseInsensitive(entries, notesPath);
    const notesText = notesXml ? extractDrawingMlText(notesXml) : "";

    const parts: string[] = [];
    if (bodyText) parts.push(bodyText);
    if (notesText) parts.push(`Notes: ${notesText}`);

    if (parts.length > 0) {
      sections.push(`## Slide ${i + 1}\n\n${parts.join("\n\n")}`);
    }
  }

  return {
    text: truncateText(sections.join("\n\n").trim(), maxChars),
    format: "pptx",
    mimeType: DOCUMENT_MIME_BY_FORMAT.pptx,
    method: "pptx_ooxml",
    slideCount: slides.length,
  };
}

// ---- Legacy OLE2 PPT extractor -----------------------------------------------

const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const;
const PPT_REC_SLIDE_CONTAINER = 0x03ee;
const PPT_REC_MAIN_MASTER_CONTAINER = 0x03f8;
const PPT_REC_TEXT_CHARS_ATOM = 0x0fa0;
const PPT_REC_TEXT_BYTES_ATOM = 0x0fa8;

function hasOle2Magic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < OLE2_MAGIC.length) return false;
  for (let i = 0; i < OLE2_MAGIC.length; i += 1) {
    if (bytes[i] !== OLE2_MAGIC[i]) return false;
  }
  return true;
}

function cleanPptAtomText(raw: string): string {
  let filtered = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x0d) {
      if (raw.charCodeAt(i + 1) === 0x0a) i += 1;
      filtered += "\n";
    } else if (code === 0x0b || code === 0x0a) {
      filtered += "\n";
    } else if (code === 0x09) {
      filtered += " ";
    } else if (code >= 0x20 && code !== 0x7f && code !== 0xfffd) {
      filtered += raw[i] ?? "";
    }
  }

  const normalized = filtered
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (!normalized) return "";
  // Filter out pure binary noise (strings without any letter or digit).
  if (!/[\p{L}\p{N}]/u.test(normalized)) return "";
  return normalized;
}

function walkPptRecords(
  data: Uint8Array,
  start: number,
  end: number,
  depth: number,
  state: {
    slideIndex: number;
    inMaster: boolean;
    sawSlideContainers: boolean;
    slideBuckets: Map<number, string[]>;
    globalTexts: string[];
  },
): void {
  if (depth > MAX_PPT_RECORD_DEPTH) return;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let offset = start;

  while (offset + 8 <= end) {
    const verAndInstance = view.getUint16(offset, true);
    const recVer = verAndInstance & 0x000f;
    const recType = view.getUint16(offset + 2, true);
    const recLen = view.getUint32(offset + 4, true);

    const bodyStart = offset + 8;
    const rawBodyEnd = bodyStart + recLen;
    if (rawBodyEnd < bodyStart || rawBodyEnd > end) {
      // Corrupt or truncated record length: clamp containers, stop on atoms.
      if (recVer === 0x0f && bodyStart < end) {
        walkPptRecords(data, bodyStart, end, depth + 1, state);
      }
      break;
    }

    if (recVer === 0x0f) {
      const enteringSlide = recType === PPT_REC_SLIDE_CONTAINER;
      const enteringMaster = recType === PPT_REC_MAIN_MASTER_CONTAINER;
      const prevSlide = state.slideIndex;
      const prevMaster = state.inMaster;

      if (enteringSlide) {
        state.sawSlideContainers = true;
        state.slideIndex = state.slideBuckets.size + 1;
        state.slideBuckets.set(state.slideIndex, []);
      }
      if (enteringMaster) {
        state.inMaster = true;
      }

      walkPptRecords(data, bodyStart, rawBodyEnd, depth + 1, state);

      if (enteringSlide) state.slideIndex = prevSlide;
      if (enteringMaster) state.inMaster = prevMaster;
    } else if (!state.inMaster && (recType === PPT_REC_TEXT_CHARS_ATOM || recType === PPT_REC_TEXT_BYTES_ATOM)) {
      let decoded = "";
      if (recType === PPT_REC_TEXT_CHARS_ATOM) {
        const evenLen = recLen - (recLen % 2);
        if (evenLen > 0) {
          decoded = Buffer.from(data.buffer, data.byteOffset + bodyStart, evenLen).toString("utf16le");
        }
      } else if (recLen > 0) {
        decoded = Buffer.from(data.buffer, data.byteOffset + bodyStart, recLen).toString("latin1");
      }

      const cleaned = cleanPptAtomText(decoded);
      if (cleaned) {
        if (state.slideIndex > 0) {
          state.slideBuckets.get(state.slideIndex)?.push(cleaned);
        } else {
          state.globalTexts.push(cleaned);
        }
      }
    }

    offset = rawBodyEnd;
  }
}

function dedupeStrings(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function extractPpt(bytes: Uint8Array, maxChars: number): DocumentExtractionResult {
  if (!hasOle2Magic(bytes)) {
    throw new DocumentExtractionError("corrupt_file", "Invalid PPT: missing OLE2 compound binary header.");
  }

  let container: ReturnType<typeof CFB.read>;
  try {
    container = CFB.read(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), { type: "buffer" });
  } catch (error) {
    throw new DocumentExtractionError(
      "corrupt_file",
      `Failed to parse OLE2 PPT container: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  const streamEntry = CFB.find(container, "/PowerPoint Document") ?? CFB.find(container, "PowerPoint Document");
  if (!streamEntry || !streamEntry.content || streamEntry.content.length === 0) {
    throw new DocumentExtractionError("corrupt_file", "Invalid PPT: missing PowerPoint Document stream.");
  }

  const streamBytes =
    streamEntry.content instanceof Uint8Array
      ? streamEntry.content
      : Uint8Array.from(streamEntry.content);

  const state = {
    slideIndex: 0,
    inMaster: false,
    sawSlideContainers: false,
    slideBuckets: new Map<number, string[]>(),
    globalTexts: [] as string[],
  };

  walkPptRecords(streamBytes, 0, streamBytes.byteLength, 0, state);

  let output: string;
  let slideCount: number | undefined;

  if (state.sawSlideContainers) {
    const sections: string[] = [];
    const seenAcrossSlides = new Set<string>();
    let emittedSlides = 0;

    for (const [, rawTexts] of state.slideBuckets) {
      const unique = dedupeStrings(rawTexts);
      if (unique.length === 0) continue;
      emittedSlides += 1;
      for (const t of unique) seenAcrossSlides.add(t);
      sections.push(`## Slide ${emittedSlides}\n\n${unique.join("\n")}`);
    }

    const extraGlobals = dedupeStrings(state.globalTexts).filter((t) => !seenAcrossSlides.has(t));
    if (extraGlobals.length > 0) {
      sections.push(extraGlobals.join("\n"));
    }

    output = sections.join("\n\n");
    slideCount = state.slideBuckets.size;
  } else {
    output = dedupeStrings(state.globalTexts).join("\n\n");
  }

  return {
    text: truncateText(output.trim(), maxChars),
    format: "ppt",
    mimeType: DOCUMENT_MIME_BY_FORMAT.ppt,
    method: "ppt_ole2",
    ...(slideCount !== undefined ? { slideCount } : {}),
  };
}

// ---- XLSX extractor ----------------------------------------------------------

function parseSharedStrings(xml: string | undefined): string[] {
  if (!xml) return [];
  const strings: string[] = [];
  let inSi = false;
  let inT = false;
  let phoneticDepth = 0;
  let currentParts: string[] = [];

  for (const token of tokenizeXml(xml)) {
    if (token.type === "open") {
      if (token.localName === "si") {
        if (token.selfClosing) {
          strings.push("");
        } else {
          inSi = true;
          currentParts = [];
        }
      } else if (inSi && token.localName === "rPh") {
        if (!token.selfClosing) phoneticDepth += 1;
      } else if (inSi && phoneticDepth === 0 && token.localName === "t") {
        if (!token.selfClosing) inT = true;
      }
    } else if (token.type === "text") {
      if (inSi && inT && phoneticDepth === 0) {
        currentParts.push(token.value);
      }
    } else if (token.type === "close") {
      if (token.localName === "t") {
        inT = false;
      } else if (token.localName === "rPh" && phoneticDepth > 0) {
        phoneticDepth -= 1;
      } else if (token.localName === "si" && inSi) {
        inSi = false;
        inT = false;
        strings.push(currentParts.join(""));
      }
    }
  }
  return strings;
}

function parseWorkbookSheets(
  workbookXml: string | undefined,
  relsXml: string | undefined,
): Array<{ name: string; target: string }> {
  if (!workbookXml) return [];
  const relMap = new Map<string, string>();
  if (relsXml) {
    for (const token of tokenizeXml(relsXml)) {
      if (token.type === "open" && token.localName === "Relationship") {
        const id = token.attrs.Id;
        const target = token.attrs.Target;
        if (id && target) {
          relMap.set(id, resolveRelativeZipPath("xl", target));
        }
      }
    }
  }

  const sheets: Array<{ name: string; target: string }> = [];
  let fallbackIndex = 1;
  for (const token of tokenizeXml(workbookXml)) {
    if (token.type === "open" && token.localName === "sheet") {
      const name = token.attrs.name?.trim() || `Sheet${fallbackIndex}`;
      const relId = token.attrs["r:id"] ?? token.attrs.id;
      const target = (relId ? relMap.get(relId) : undefined) ?? `xl/worksheets/sheet${fallbackIndex}.xml`;
      sheets.push({ name, target });
      fallbackIndex += 1;
    }
  }
  return sheets;
}

function columnLettersToIndex(cellRef: string): number | null {
  const match = /^([A-Za-z]+)\d+$/.exec(cellRef.trim());
  if (!match?.[1]) return null;
  const letters = match[1].toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i += 1) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return col - 1;
}

function parseWorksheetRows(sheetXml: string, sharedStrings: string[]): string[][] {
  const rows: string[][] = [];
  let inRow = false;
  let currentRow: string[] = [];
  let nextColIndex = 0;

  let inCell = false;
  let cellColIndex = 0;
  let cellType = "";
  let inValue = false;
  let inInlineStr = false;
  let inInlineText = false;
  let cellValueParts: string[] = [];

  for (const token of tokenizeXml(sheetXml)) {
    if (token.type === "open") {
      const tag = token.localName;
      if (tag === "row") {
        if (!token.selfClosing) {
          inRow = true;
          currentRow = [];
          nextColIndex = 0;
        }
      } else if (inRow && tag === "c") {
        const ref = token.attrs.r;
        const parsedCol = ref ? columnLettersToIndex(ref) : null;
        cellColIndex = parsedCol !== null ? parsedCol : nextColIndex;
        nextColIndex = cellColIndex + 1;
        cellType = token.attrs.t ?? "";
        cellValueParts = [];
        inValue = false;
        inInlineStr = false;
        inInlineText = false;
        inCell = !token.selfClosing;
      } else if (inCell) {
        if (tag === "v") {
          if (!token.selfClosing) inValue = true;
        } else if (tag === "is") {
          if (!token.selfClosing) inInlineStr = true;
        } else if (inInlineStr && tag === "t") {
          if (!token.selfClosing) inInlineText = true;
        }
      }
    } else if (token.type === "text") {
      if (inCell && (inValue || inInlineText)) {
        cellValueParts.push(token.value);
      }
    } else if (token.type === "close") {
      const tag = token.localName;
      if (tag === "v") {
        inValue = false;
      } else if (tag === "t") {
        inInlineText = false;
      } else if (tag === "is") {
        inInlineStr = false;
      } else if (tag === "c" && inCell) {
        inCell = false;
        inValue = false;
        inInlineStr = false;
        inInlineText = false;

        if (cellColIndex >= 0 && cellColIndex < MAX_XLSX_COLUMNS) {
          const raw = cellValueParts.join("");
          let resolved = "";
          if (cellType === "s") {
            const idx = Number.parseInt(raw.trim(), 10);
            resolved = Number.isFinite(idx) && idx >= 0 ? (sharedStrings[idx] ?? "") : "";
          } else if (cellType === "b") {
            const trimmed = raw.trim();
            resolved = trimmed === "1" ? "TRUE" : trimmed === "0" ? "FALSE" : trimmed;
          } else {
            resolved = raw;
          }

          if (resolved.length > 0) {
            while (currentRow.length <= cellColIndex) {
              currentRow.push("");
            }
            currentRow[cellColIndex] = resolved;
          }
        }
      } else if (tag === "row" && inRow) {
        inRow = false;
        if (currentRow.some((cell) => cell.trim().length > 0)) {
          rows.push(currentRow);
        }
      }
    }
  }

  return rows;
}

function extractXlsx(
  bytes: Uint8Array,
  maxChars: number,
  maxUncompressedBytes: number,
): DocumentExtractionResult {
  const worksheetFilePattern = /^xl\/worksheets\/[^/]+\.xml$/i;
  const numberedWorksheetPattern = /^xl\/worksheets\/sheet(\d+)\.xml$/i;

  const entries = readOfficeZipEntries(
    bytes,
    (path) => {
      const lower = path.toLowerCase();
      return (
        lower === "xl/workbook.xml" ||
        lower === "xl/_rels/workbook.xml.rels" ||
        lower === "xl/sharedstrings.xml" ||
        worksheetFilePattern.test(path)
      );
    },
    maxUncompressedBytes,
  );

  const sharedStrings = parseSharedStrings(findEntryCaseInsensitive(entries, "xl/sharedStrings.xml"));
  let sheetDefs = parseWorkbookSheets(
    findEntryCaseInsensitive(entries, "xl/workbook.xml"),
    findEntryCaseInsensitive(entries, "xl/_rels/workbook.xml.rels"),
  );

  if (sheetDefs.length === 0) {
    const discovered: Array<{ num: number; name: string; target: string }> = [];
    for (const path of entries.keys()) {
      if (!worksheetFilePattern.test(path)) continue;
      const match = numberedWorksheetPattern.exec(path);
      const num = match?.[1] ? Number.parseInt(match[1], 10) : Number.MAX_SAFE_INTEGER;
      const fallbackName = match?.[1] ? `Sheet${num}` : (path.split("/").pop()?.replace(/\.xml$/i, "") ?? "Sheet");
      discovered.push({ num, name: fallbackName, target: path });
    }
    discovered.sort((a, b) => a.num - b.num || a.target.localeCompare(b.target));
    sheetDefs = discovered.map(({ name, target }) => ({ name, target }));
  }

  const sections: string[] = [];
  let matchedSheetCount = 0;

  for (const sheet of sheetDefs) {
    const sheetXml = findEntryCaseInsensitive(entries, sheet.target);
    if (!sheetXml) continue;
    matchedSheetCount += 1;
    const rows = parseWorksheetRows(sheetXml, sharedStrings);
    const tableMd = formatMarkdownTable(rows);
    if (tableMd) {
      sections.push(`## Sheet: ${sheet.name}\n\n${tableMd}`);
    }
  }

  if (matchedSheetCount === 0) {
    throw new DocumentExtractionError("corrupt_file", "Invalid XLSX: no readable worksheets found.");
  }

  return {
    text: truncateText(sections.join("\n\n").trim(), maxChars),
    format: "xlsx",
    mimeType: DOCUMENT_MIME_BY_FORMAT.xlsx,
    method: "xlsx_ooxml",
    sheetCount: matchedSheetCount,
  };
}

// ---- Main entrypoint ---------------------------------------------------------

/**
 * Extract structured text from a supported document buffer (`.pdf`, `.docx`,
 * `.pptx`, `.ppt`, `.xlsx`, `.txt`, `.md`).
 */
export async function extractDocumentText(
  bytes: Uint8Array,
  opts: ExtractDocumentOptions = {},
): Promise<DocumentExtractionResult> {
  const detected = detectDocumentFormat(opts);
  if (!detected) {
    throw new DocumentExtractionError(
      "unsupported_format",
      `Unsupported document format (mimeType=${opts.mimeType ?? "none"}, filename=${opts.filename ?? "none"}).`,
    );
  }

  const maxChars = opts.maxChars ?? DEFAULT_MAX_EXTRACTED_CHARS;
  const maxUncompressedBytes = opts.maxUncompressedBytes ?? DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES;

  switch (detected.format) {
    case "txt":
    case "md": {
      const decoded = normalizePlainText(UTF8_DECODER.decode(bytes));
      return {
        text: truncateText(decoded, maxChars),
        format: detected.format,
        mimeType: detected.mimeType,
        method: "utf8",
      };
    }
    case "pdf":
      return extractPdf(bytes, maxChars);
    case "docx":
      return extractDocx(bytes, maxChars, maxUncompressedBytes);
    case "pptx":
      return extractPptx(bytes, maxChars, maxUncompressedBytes);
    case "ppt":
      return extractPpt(bytes, maxChars);
    case "xlsx":
      return extractXlsx(bytes, maxChars, maxUncompressedBytes);
  }
}
