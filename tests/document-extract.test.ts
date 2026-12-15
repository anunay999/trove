import { describe, it } from "node:test";
import assert from "node:assert/strict";
import CFB from "cfb";
import { strToU8, zipSync } from "fflate";
import { splitTextUnits } from "../src/chunking.js";
import {
  DOCUMENT_EXTENSIONS,
  DOCUMENT_MIME_BY_FORMAT,
  DOCUMENT_MIME_TYPES,
  DocumentExtractionError,
  detectDocumentFormat,
  extractDocumentText,
} from "../src/documentExtract.js";
import {
  ALLOWED_UPLOAD_MIMES,
  extractMediaText,
  normalizeUploadMime,
  sourceKindForMime,
} from "../src/multimodal.js";

// ---- Programmatic in-memory fixture builders ---------------------------------

function pdfEscape(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

/** Build a valid minimal PDF 1.4 document with one or more text pages. */
function buildPdfFixture(pages: string[][]): Uint8Array {
  const objects: string[] = [];
  const pageObjNums: number[] = [];

  // Object 1: Catalog, Object 2: Pages, Object 3: Helvetica font
  objects.push(""); // 1: filled after pages are known
  objects.push(""); // 2: filled after pages are known
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"); // 3

  for (const lines of pages) {
    const contentStream = [
      "BT",
      "/F1 12 Tf",
      ...lines.map((line, idx) => `1 0 0 1 72 ${720 - idx * 18} Tm (${pdfEscape(line)}) Tj`),
      "ET",
    ].join("\n");
    const contentByteLen = Buffer.byteLength(contentStream, "latin1");
    const contentObjNum = objects.length + 1;
    objects.push(`<< /Length ${contentByteLen} >>\nstream\n${contentStream}\nendstream`);

    const pageObjNum = objects.length + 1;
    pageObjNums.push(pageObjNum);
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjNum} 0 R >>`,
    );
  }

  objects[0] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[1] = `<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(" ")}] /Count ${pageObjNums.length} >>`;

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }

  const xrefOffset = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += "0000000000 65535 f \n";
  for (let i = 1; i < offsets.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Uint8Array.from(Buffer.from(pdf, "latin1"));
}

function buildDocxFixture(options: { includeLargeMedia?: boolean } = {}): Uint8Array {
  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="CustomH2">
    <w:name w:val="heading 2"/>
  </w:style>
</w:styles>`;

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>Architecture &amp; Design</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>Trove extracts structured text cleanly</w:t></w:r>
      <w:del><w:r><w:delText>DELETED_SECRET</w:delText></w:r></w:del>
      <w:r><w:t> &#x2014; without native deps.</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="CustomH2"/></w:pPr>
      <w:r><w:t>Checklist</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
      <w:r><w:t>Pure JS &lt;ESM&gt; parsing</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
      <w:r><w:t>Zip-bomb safe decompression</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Service</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Status</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>API | Edge</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Healthy</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>`;

  const files: Record<string, Uint8Array> = {
    "word/document.xml": strToU8(documentXml),
    "word/styles.xml": strToU8(stylesXml),
  };
  if (options.includeLargeMedia) {
    files["word/media/huge-image.bin"] = new Uint8Array(256 * 1024);
  }
  return zipSync(files);
}

function buildPptxFixture(): Uint8Array {
  const slide1 = `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:txBody>
      <a:p><a:r><a:t>Q4 Roadmap</a:t></a:r></a:p>
      <a:p><a:r><a:t>Ship zero-native document extraction</a:t></a:r></a:p>
      <a:p><a:fld type="slidenum"><a:t>1</a:t></a:fld></a:p>
    </p:txBody></p:sp>
  </p:spTree></p:cSld>
</p:sld>`;

  const notes1 = `<?xml version="1.0" encoding="UTF-8"?>
<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:txBody>
      <a:p><a:r><a:t>Emphasize Node 22 slim Docker compatibility.</a:t></a:r></a:p>
      <a:p><a:fld type="slidenum"><a:t>1</a:t></a:fld></a:p>
    </p:txBody></p:sp>
  </p:spTree></p:cSld>
</p:notes>`;

  const slide2 = `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:txBody>
      <a:p><a:r><a:t>Architecture Overview</a:t></a:r></a:p>
    </p:txBody></p:sp>
  </p:spTree></p:cSld>
</p:sld>`;

  const slide2Rels = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide9.xml"/>
</Relationships>`;

  const notes9 = `<?xml version="1.0" encoding="UTF-8"?>
<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:txBody>
      <a:p><a:r><a:t>Linked via slide rels.</a:t></a:r></a:p>
    </p:txBody></p:sp>
  </p:spTree></p:cSld>
</p:notes>`;

  const slide10 = `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:txBody>
      <a:p><a:r><a:t>Appendix Slide Ten</a:t></a:r></a:p>
    </p:txBody></p:sp>
  </p:spTree></p:cSld>
</p:sld>`;

  return zipSync({
    "ppt/slides/slide10.xml": strToU8(slide10),
    "ppt/slides/slide1.xml": strToU8(slide1),
    "ppt/slides/slide2.xml": strToU8(slide2),
    "ppt/slides/_rels/slide2.xml.rels": strToU8(slide2Rels),
    "ppt/notesSlides/notesSlide1.xml": strToU8(notes1),
    "ppt/notesSlides/notesSlide9.xml": strToU8(notes9),
  });
}

function makePptRecord(recVer: number, recInstance: number, recType: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  const verAndInst = ((recInstance & 0x0fff) << 4) | (recVer & 0x000f);
  header.writeUInt16LE(verAndInst, 0);
  header.writeUInt16LE(recType, 2);
  header.writeUInt32LE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

function buildPptFixture(withSlideContainers = true): Uint8Array {
  const textChars1 = makePptRecord(0x00, 0, 0x0fa0, Buffer.from("Legacy Deck — €1.2M\rBudget Review", "utf16le"));
  const textBytes1 = makePptRecord(0x00, 0, 0x0fa8, Buffer.from("Latin-1 bullet item", "latin1"));
  const textBytesDup = makePptRecord(0x00, 0, 0x0fa8, Buffer.from("Latin-1 bullet item", "latin1"));
  const textNoise = makePptRecord(0x00, 0, 0x0fa8, Buffer.from("\x00\x01\x02***\x03", "latin1"));
  const textChars2 = makePptRecord(0x00, 0, 0x0fa0, Buffer.from("Slide Two Summary", "utf16le"));

  let streamPayload: Buffer;
  if (withSlideContainers) {
    const masterBoilerplate = makePptRecord(
      0x0f,
      0,
      0x03f8,
      makePptRecord(0x00, 0, 0x0fa0, Buffer.from("Click to edit Master title style", "utf16le")),
    );
    const innerContainer = makePptRecord(0x0f, 0, 0xf004, Buffer.concat([textChars1, textBytes1, textBytesDup, textNoise]));
    const slide1 = makePptRecord(0x0f, 0, 0x03ee, innerContainer);
    const slide2 = makePptRecord(0x0f, 0, 0x03ee, textChars2);
    streamPayload = Buffer.concat([masterBoilerplate, slide1, slide2]);
  } else {
    const outerContainer = makePptRecord(0x0f, 0, 0x03e8, Buffer.concat([textChars1, textBytes1]));
    streamPayload = outerContainer;
  }

  const cfb = CFB.utils.cfb_new();
  CFB.utils.cfb_add(cfb, "PowerPoint Document", streamPayload);
  const raw = CFB.write(cfb, { type: "buffer" }) as Buffer;
  return Uint8Array.from(raw);
}

function buildXlsxFixture(): Uint8Array {
  const workbookXml = `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Revenue" sheetId="1" r:id="rId2"/>
    <sheet name="Flags" sheetId="2" r:id="rId1"/>
  </sheets>
</workbook>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet1.xml"/>
</Relationships>`;

  const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="4" uniqueCount="4">
  <si><t>Quarter</t></si>
  <si><r><t>Total </t></r><r><t>USD</t></r><rPh sb="0" eb="1"><t>IGNORED</t></rPh></si>
  <si><t>Q1 | Actual</t></si>
  <si><t>Feature</t></si>
</sst>`;

  // Note sparse columns: A1 and C1 (B1 empty!)
  const sheet1Xml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="C1" t="s"><v>1</v></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>2</v></c>
      <c r="B2" t="inlineStr"><is><t>North</t></is></c>
      <c r="C2"><v>42500</v></c>
    </row>
    <row r="3">
      <c r="A3" t="str"><v>Q2 Forecast</v></c>
      <c r="C3"><v>51000</v></c>
    </row>
  </sheetData>
</worksheet>`;

  const sheet2Xml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>3</v></c>
      <c r="B1" t="inlineStr"><is><t>Enabled</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>doc_extract</t></is></c>
      <c r="B2" t="b"><v>1</v></c>
    </row>
    <row r="3">
      <c r="A3" t="inlineStr"><is><t>legacy_ocr</t></is></c>
      <c r="B3" t="b"><v>0</v></c>
    </row>
  </sheetData>
</worksheet>`;

  return zipSync({
    "xl/workbook.xml": strToU8(workbookXml),
    "xl/_rels/workbook.xml.rels": strToU8(relsXml),
    "xl/sharedStrings.xml": strToU8(sharedStringsXml),
    "xl/worksheets/sheet1.xml": strToU8(sheet1Xml),
    "xl/worksheets/sheet2.xml": strToU8(sheet2Xml),
  });
}

// ---- Tests -------------------------------------------------------------------

describe("document format detection", () => {
  it("exposes canonical MIME and extension constants for all 7 formats", () => {
    assert.equal(Object.keys(DOCUMENT_MIME_BY_FORMAT).length, 7);
    assert.equal(DOCUMENT_EXTENSIONS.size, 7);
    for (const mime of Object.values(DOCUMENT_MIME_BY_FORMAT)) {
      assert.ok(DOCUMENT_MIME_TYPES.has(mime));
    }
    assert.ok(DOCUMENT_MIME_TYPES.has("text/x-markdown"));
  });

  it("detects exact MIME types (including charset parameters and x-markdown)", () => {
    assert.deepEqual(detectDocumentFormat({ mimeType: "application/pdf; charset=binary" }), {
      format: "pdf",
      mimeType: DOCUMENT_MIME_BY_FORMAT.pdf,
    });
    assert.deepEqual(detectDocumentFormat({ mimeType: "text/x-markdown" }), {
      format: "md",
      mimeType: "text/markdown",
    });
    assert.deepEqual(detectDocumentFormat({ mimeType: "text/plain", filename: "README.md" }), {
      format: "md",
      mimeType: "text/markdown",
    });
    assert.deepEqual(detectDocumentFormat({ mimeType: "text/plain", filename: "notes.txt" }), {
      format: "txt",
      mimeType: "text/plain",
    });
  });

  it("falls back to filename extension when MIME is missing or generic", () => {
    const cases: Array<[string, string, keyof typeof DOCUMENT_MIME_BY_FORMAT]> = [
      ["report.pdf", "application/octet-stream", "pdf"],
      ["spec.docx", "application/octet-stream", "docx"],
      ["spec.DOCX", "application/zip", "docx"],
      ["deck.pptx", "application/octet-stream", "pptx"],
      ["legacy.ppt", "application/octet-stream", "ppt"],
      ["metrics.xlsx", "application/octet-stream", "xlsx"],
      ["readme.txt", "", "txt"],
      ["guide.md", "application/octet-stream", "md"],
    ];

    for (const [filename, mimeType, expectedFormat] of cases) {
      assert.deepEqual(
        detectDocumentFormat({ filename, mimeType }),
        { format: expectedFormat, mimeType: DOCUMENT_MIME_BY_FORMAT[expectedFormat] },
        `expected ${filename} (${mimeType}) -> ${expectedFormat}`,
      );
    }
  });

  it("does not misclassify non-document MIME types based on filename", () => {
    assert.equal(detectDocumentFormat({ mimeType: "image/png", filename: "disguised.pdf" }), null);
    assert.equal(detectDocumentFormat({ mimeType: "application/octet-stream", filename: "archive.tar.gz" }), null);
    assert.equal(detectDocumentFormat({}), null);
  });
});

describe("document text extraction across all 7 formats", () => {
  it("extracts .txt and .md stripping BOM and normalizing CRLF", async () => {
    const mdBytes = strToU8("\uFEFF# Release Notes\r\n\r\n- Added extraction\r\n- Pure JS\r\n");
    const mdRes = await extractDocumentText(mdBytes, { filename: "NOTES.md", mimeType: "application/octet-stream" });
    assert.equal(mdRes.format, "md");
    assert.equal(mdRes.mimeType, "text/markdown");
    assert.equal(mdRes.method, "utf8");
    assert.equal(mdRes.text, "# Release Notes\n\n- Added extraction\n- Pure JS");

    const txtBytes = strToU8("\uFEFFLine one\r\nLine two\rLine three");
    const txtRes = await extractDocumentText(txtBytes, { mimeType: "text/plain" });
    assert.equal(txtRes.format, "txt");
    assert.equal(txtRes.method, "utf8");
    assert.equal(txtRes.text, "Line one\nLine two\nLine three");
  });

  it("extracts single-page and multi-page .pdf documents with ## Page N headings", async () => {
    const singlePdf = buildPdfFixture([["Hello from page one", "Second line here"]]);
    const singleRes = await extractDocumentText(singlePdf, { filename: "one.pdf", mimeType: "application/pdf" });
    assert.equal(singleRes.format, "pdf");
    assert.equal(singleRes.method, "pdf");
    assert.equal(singleRes.pageCount, 1);
    assert.match(singleRes.text, /Hello from page one/);
    assert.match(singleRes.text, /Second line here/);
    assert.doesNotMatch(singleRes.text, /^## Page 1/m);

    const multiPdf = buildPdfFixture([
      ["Executive Summary", "Revenue grew 40 percent"],
      ["Technical Appendix", "Postgres pgvector index details"],
    ]);
    const multiRes = await extractDocumentText(multiPdf, { filename: "report.pdf" });
    assert.equal(multiRes.pageCount, 2);
    assert.match(multiRes.text, /## Page 1[\s\S]*Executive Summary/);
    assert.match(multiRes.text, /## Page 2[\s\S]*Technical Appendix/);

    const units = splitTextUnits("00000000-0000-0000-0000-000000000001", multiRes.text);
    assert.ok(units.some((u) => u.sectionPath.includes("Page 2") && u.text.includes("Technical Appendix")));
  });

  it("extracts .docx headings, lists, XML entities, and markdown tables while ignoring deletions", async () => {
    const docx = buildDocxFixture();
    const res = await extractDocumentText(docx, {
      filename: "design.docx",
      mimeType: "application/octet-stream",
    });

    assert.equal(res.format, "docx");
    assert.equal(res.mimeType, DOCUMENT_MIME_BY_FORMAT.docx);
    assert.equal(res.method, "docx_ooxml");
    assert.match(res.text, /^# Architecture & Design$/m);
    assert.match(res.text, /Trove extracts structured text cleanly — without native deps\./);
    assert.doesNotMatch(res.text, /DELETED_SECRET/);
    assert.match(res.text, /^## Checklist$/m);
    assert.match(res.text, /^- Pure JS <ESM> parsing$/m);
    assert.match(res.text, /^- Zip-bomb safe decompression$/m);
    assert.match(res.text, /\| Service \| Status \|/);
    assert.match(res.text, /\| API \\\| Edge \| Healthy \|/);
  });

  it("extracts .pptx slides in numeric order with speaker notes (direct and via rels)", async () => {
    const pptx = buildPptxFixture();
    const res = await extractDocumentText(pptx, {
      filename: "roadmap.pptx",
      mimeType: DOCUMENT_MIME_BY_FORMAT.pptx,
    });

    assert.equal(res.format, "pptx");
    assert.equal(res.method, "pptx_ooxml");
    assert.equal(res.slideCount, 3);

    const idx1 = res.text.indexOf("## Slide 1");
    const idx2 = res.text.indexOf("## Slide 2");
    const idx3 = res.text.indexOf("## Slide 3");
    assert.ok(idx1 >= 0 && idx2 > idx1 && idx3 > idx2, "slides must be ordered numerically (1, 2, 10)");

    assert.match(res.text, /Q4 Roadmap/);
    assert.match(res.text, /Notes: Emphasize Node 22 slim Docker compatibility\./);
    assert.match(res.text, /Architecture Overview/);
    assert.match(res.text, /Notes: Linked via slide rels\./);
    assert.match(res.text, /Appendix Slide Ten/);
  });

  it("extracts legacy OLE2 binary .ppt TextCharsAtom (UTF-16LE) and TextBytesAtom (Latin-1)", async () => {
    const ppt = buildPptFixture(true);
    const res = await extractDocumentText(ppt, {
      filename: "quarterly.ppt",
      mimeType: DOCUMENT_MIME_BY_FORMAT.ppt,
    });

    assert.equal(res.format, "ppt");
    assert.equal(res.method, "ppt_ole2");
    assert.equal(res.slideCount, 2);
    assert.match(res.text, /## Slide 1/);
    assert.match(res.text, /Legacy Deck — €1\.2M/);
    assert.match(res.text, /Budget Review/);
    assert.match(res.text, /Latin-1 bullet item/);
    assert.match(res.text, /## Slide 2[\s\S]*Slide Two Summary/);
    assert.doesNotMatch(res.text, /Click to edit Master title style/);
    assert.equal(res.text.match(/Latin-1 bullet item/g)?.length, 1, "duplicate atoms should be deduplicated");

    // Also verify container-only PPT stream without SlideContainer headers.
    const flatPpt = buildPptFixture(false);
    const flatRes = await extractDocumentText(flatPpt, { filename: "flat.ppt" });
    assert.equal(flatRes.format, "ppt");
    assert.match(flatRes.text, /Legacy Deck — €1\.2M/);
    assert.match(flatRes.text, /Latin-1 bullet item/);
  });

  it("extracts .xlsx sheets in workbook order with sparse columns, shared/inline/formula strings, booleans, and numbers", async () => {
    const xlsx = buildXlsxFixture();
    const res = await extractDocumentText(xlsx, {
      filename: "financials.xlsx",
      mimeType: DOCUMENT_MIME_BY_FORMAT.xlsx,
    });

    assert.equal(res.format, "xlsx");
    assert.equal(res.method, "xlsx_ooxml");
    assert.equal(res.sheetCount, 2);

    const revIdx = res.text.indexOf("## Sheet: Revenue");
    const flagsIdx = res.text.indexOf("## Sheet: Flags");
    assert.ok(revIdx >= 0 && flagsIdx > revIdx, "sheets must follow workbook.xml order");

    // Sparse header row: A1="Quarter", B1="", C1="Total USD" (phonetic ruby ignored)
    assert.match(res.text, /\| Quarter \|  \| Total USD \|/);
    assert.doesNotMatch(res.text, /IGNORED/);
    assert.match(res.text, /\| Q1 \\\| Actual \| North \| 42500 \|/);
    assert.match(res.text, /\| Q2 Forecast \|  \| 51000 \|/);

    // Boolean values on second sheet
    assert.match(res.text, /\| doc_extract \| TRUE \|/);
    assert.match(res.text, /\| legacy_ocr \| FALSE \|/);
  });

  it("enforces maxChars cap cleanly", async () => {
    const bytes = strToU8("A".repeat(1000));
    const res = await extractDocumentText(bytes, { filename: "long.txt", maxChars: 120 });
    assert.equal(res.text.length, 120);
  });
});

describe("error handling and zip decompression safety limits", () => {
  it("rejects malformed/corrupt files with DocumentExtractionError", async () => {
    const garbage = strToU8("not a valid binary file at all");

    await assert.rejects(
      () => extractDocumentText(garbage, { filename: "bad.pdf" }),
      (err: unknown) => err instanceof DocumentExtractionError && err.code === "corrupt_file",
    );
    await assert.rejects(
      () => extractDocumentText(strToU8("%PDF-1.4\ncorrupted xref"), { filename: "broken.pdf" }),
      (err: unknown) => err instanceof DocumentExtractionError && err.code === "corrupt_file",
    );
    await assert.rejects(
      () => extractDocumentText(garbage, { filename: "bad.docx" }),
      (err: unknown) => err instanceof DocumentExtractionError && err.code === "corrupt_file",
    );
    await assert.rejects(
      () => extractDocumentText(zipSync({ "other.xml": strToU8("<ok/>") }), { filename: "empty.docx" }),
      (err: unknown) => err instanceof DocumentExtractionError && err.code === "corrupt_file",
    );
    await assert.rejects(
      () => extractDocumentText(zipSync({ "other.xml": strToU8("<ok/>") }), { filename: "empty.pptx" }),
      (err: unknown) => err instanceof DocumentExtractionError && err.code === "corrupt_file",
    );
    await assert.rejects(
      () => extractDocumentText(zipSync({ "other.xml": strToU8("<ok/>") }), { filename: "empty.xlsx" }),
      (err: unknown) => err instanceof DocumentExtractionError && err.code === "corrupt_file",
    );
    await assert.rejects(
      () => extractDocumentText(garbage, { filename: "bad.ppt" }),
      (err: unknown) => err instanceof DocumentExtractionError && err.code === "corrupt_file",
    );

    // Valid OLE2 container without PowerPoint Document stream
    const emptyCfb = CFB.utils.cfb_new();
    CFB.utils.cfb_add(emptyCfb, "Workbook", Buffer.from([1, 2, 3]));
    const nonPptOle = Uint8Array.from(CFB.write(emptyCfb, { type: "buffer" }) as Buffer);
    await assert.rejects(
      () => extractDocumentText(nonPptOle, { filename: "wrong.ppt" }),
      (err: unknown) => err instanceof DocumentExtractionError && err.code === "corrupt_file",
    );

    await assert.rejects(
      () => extractDocumentText(garbage, { filename: "photo.png", mimeType: "image/png" }),
      (err: unknown) => err instanceof DocumentExtractionError && err.code === "unsupported_format",
    );
  });

  it("enforces zip decompression safety cap without decompressing skipped media entries", async () => {
    // Highly compressible XML bomb: 2 MB of spaces inside word/document.xml compresses to ~2 KB.
    const hugeXml = `<w:document><w:body><w:p><w:r><w:t>${" ".repeat(2 * 1024 * 1024)}</w:t></w:r></w:p></w:body></w:document>`;
    const bombZip = zipSync({ "word/document.xml": strToU8(hugeXml) }, { level: 9 });
    assert.ok(bombZip.byteLength < 10_000, "fixture should compress heavily");

    await assert.rejects(
      () => extractDocumentText(bombZip, { filename: "bomb.docx", maxUncompressedBytes: 64 * 1024 }),
      (err: unknown) => err instanceof DocumentExtractionError && err.code === "zip_limit_exceeded",
    );

    // A 256 KB non-XML image inside word/media/ must NOT trip a 64 KB XML safety cap.
    const docxWithMedia = buildDocxFixture({ includeLargeMedia: true });
    const okRes = await extractDocumentText(docxWithMedia, {
      filename: "with-media.docx",
      maxUncompressedBytes: 64 * 1024,
    });
    assert.match(okRes.text, /Architecture & Design/);
  });
});

describe("multimodal.ts integration", () => {
  it("allows all 7 document formats in ALLOWED_UPLOAD_MIMES, normalizeUploadMime, and sourceKindForMime", () => {
    for (const mime of Object.values(DOCUMENT_MIME_BY_FORMAT)) {
      assert.ok(ALLOWED_UPLOAD_MIMES.has(mime), `ALLOWED_UPLOAD_MIMES missing ${mime}`);
    }

    assert.equal(normalizeUploadMime("application/octet-stream", "spec.docx"), DOCUMENT_MIME_BY_FORMAT.docx);
    assert.equal(normalizeUploadMime("application/octet-stream", "deck.pptx"), DOCUMENT_MIME_BY_FORMAT.pptx);
    assert.equal(normalizeUploadMime("application/octet-stream", "old.ppt"), DOCUMENT_MIME_BY_FORMAT.ppt);
    assert.equal(normalizeUploadMime("application/octet-stream", "sheet.xlsx"), DOCUMENT_MIME_BY_FORMAT.xlsx);
    assert.equal(normalizeUploadMime("application/octet-stream", "notes.md"), "text/markdown");
    assert.equal(normalizeUploadMime(undefined, "readme.txt"), "text/plain");
    assert.equal(normalizeUploadMime("application/pdf; charset=utf-8"), "application/pdf");

    assert.equal(sourceKindForMime("text/markdown"), "markdown_page");
    assert.equal(sourceKindForMime("text/x-markdown"), "markdown_page");
    assert.equal(sourceKindForMime("application/octet-stream", "guide.md"), "markdown_page");
    assert.equal(sourceKindForMime("application/pdf"), "pdf");
    assert.equal(sourceKindForMime(DOCUMENT_MIME_BY_FORMAT.docx), "file");
    assert.equal(sourceKindForMime(DOCUMENT_MIME_BY_FORMAT.pptx), "file");
    assert.equal(sourceKindForMime(DOCUMENT_MIME_BY_FORMAT.ppt), "file");
    assert.equal(sourceKindForMime(DOCUMENT_MIME_BY_FORMAT.xlsx), "file");
    assert.equal(sourceKindForMime("text/plain"), "file");
    assert.equal(sourceKindForMime("image/png"), "image");
    assert.equal(sourceKindForMime("audio/mpeg"), "audio");
    assert.equal(sourceKindForMime("application/x-executable"), null);
  });

  it("extractMediaText extracts document text automatically when bytes are provided while keeping caller precedence", async () => {
    const pdfBytes = buildPdfFixture([["Invoice #4821 Total $9,200"]]);
    const fromPdf = await extractMediaText({
      title: "Q4 Invoice",
      mimeType: "application/pdf",
      byteSize: pdfBytes.byteLength,
      objectKey: "u1/up1/invoice.pdf",
      bytes: pdfBytes,
    }, { provider: null });
    assert.equal(fromPdf.extraction, "document");
    assert.equal(fromPdf.document?.format, "pdf");
    assert.equal(fromPdf.document?.pageCount, 1);
    assert.match(fromPdf.text, /Invoice #4821/);

    // Generic MIME + filename fallback with caption combined
    const docxBytes = buildDocxFixture();
    const fromDocx = await extractMediaText({
      title: "Architecture",
      mimeType: "application/octet-stream",
      filename: "architecture.docx",
      byteSize: docxBytes.byteLength,
      objectKey: "u1/up2/architecture.docx",
      caption: "Uploaded by engineering",
      bytes: docxBytes,
    }, { provider: null });
    assert.equal(fromDocx.extraction, "document");
    assert.equal(fromDocx.document?.format, "docx");
    assert.match(fromDocx.text, /^Uploaded by engineering/);
    assert.match(fromDocx.text, /# Architecture & Design/);

    // Caller contentText still takes highest precedence even when document bytes are supplied
    const callerWins = await extractMediaText({
      title: "Q4 Invoice",
      mimeType: "application/pdf",
      byteSize: pdfBytes.byteLength,
      objectKey: "u1/up3/invoice.pdf",
      bytes: pdfBytes,
      contentText: "Caller override text",
    }, { provider: null });
    assert.deepEqual(callerWins, { text: "Caller override text", extraction: "caller" });

    // Corrupt document bytes fail open cleanly to caption/metadata in extractMediaText
    const corruptFallback = await extractMediaText({
      title: "Corrupt PDF",
      mimeType: "application/pdf",
      byteSize: 16,
      objectKey: "u1/up4/broken.pdf",
      bytes: strToU8("not-a-pdf"),
      caption: "Manual summary fallback",
    }, { provider: null });
    assert.equal(corruptFallback.extraction, "caption");
    assert.match(corruptFallback.text, /Manual summary fallback/);
  });
});
