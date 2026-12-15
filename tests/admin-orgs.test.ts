import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import CFB from "cfb";
import { strToU8, zipSync } from "fflate";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  getObjectBytes,
  putObject,
  type BlobStoreConfig,
} from "../src/blobStore.js";
import { createApp } from "../src/server.js";
import { closeStore, isolateDatabase, suiteStore, withEnv } from "./helpers.js";

await isolateDatabase("admin-orgs");

const ADMIN_TOKEN = "adm_secret_token_001";
const WRITER_TOKEN = "wrt_secret_token_002";
const SERVICE_TOKENS = `${ADMIN_TOKEN}|ops-admin|graph:admin;${WRITER_TOKEN}|ci-writer|graph:read,graph:write`;

const BASE_ENV: Record<string, string | undefined> = {
  TROVE_SERVICE_TOKENS: SERVICE_TOKENS,
  CLERK_SECRET_KEY: undefined,
  CLERK_PUBLISHABLE_KEY: undefined,
  VITE_CLERK_PUBLISHABLE_KEY: undefined,
};

function authHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    ...extra,
  };
}

async function reqJson<T = Record<string, unknown>>(
  app: ReturnType<typeof createApp>,
  method: string,
  path: string,
  options: { token?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; json: T; headers: Headers }> {
  const headers: Record<string, string> = {
    ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
    ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
    ...options.headers,
  };
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) {
    init.body = JSON.stringify(options.body);
  }
  const response = await app.request(path, init);
  const text = await response.text();
  const json = (text ? JSON.parse(text) : {}) as T;
  return { status: response.status, json, headers: response.headers };
}

// ---- Programmatic in-memory document fixtures (all 7 formats) ----------------

function pdfEscape(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function buildPdfFixture(pages: string[][]): Uint8Array {
  const objects: string[] = ["", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  const pageObjNums: number[] = [];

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

function buildDocxFixture(marker: string): Uint8Array {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>DOCX Spec ${marker}</w:t></w:r></w:p>
    <w:p><w:r><w:t>ZebraWordProtocol confirms direct multipart DOCX extraction for ${marker}.</w:t></w:r></w:p>
  </w:body>
</w:document>`;
  return zipSync({ "word/document.xml": strToU8(documentXml) });
}

function buildPptxFixture(marker: string): Uint8Array {
  const slide1 = `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree><p:sp><p:txBody>
    <a:p><a:r><a:t>PPTX Deck ${marker}</a:t></a:r></a:p>
    <a:p><a:r><a:t>QuartzSlideProtocol verifies PPTX slide extraction for ${marker}.</a:t></a:r></a:p>
  </p:txBody></p:sp></p:spTree></p:cSld>
</p:sld>`;
  return zipSync({ "ppt/slides/slide1.xml": strToU8(slide1) });
}

function makePptRecord(recVer: number, recInstance: number, recType: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  const verAndInst = ((recInstance & 0x0fff) << 4) | (recVer & 0x000f);
  header.writeUInt16LE(verAndInst, 0);
  header.writeUInt16LE(recType, 2);
  header.writeUInt32LE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

function buildPptFixture(marker: string): Uint8Array {
  const textAtom = makePptRecord(
    0x00,
    0,
    0x0fa0,
    Buffer.from(`LegacyPptProtocol verifies OLE2 slide text for ${marker}`, "utf16le"),
  );
  const slideContainer = makePptRecord(0x0f, 0, 0x03ee, textAtom);
  const cfb = CFB.utils.cfb_new();
  CFB.utils.cfb_add(cfb, "PowerPoint Document", slideContainer);
  return Uint8Array.from(CFB.write(cfb, { type: "buffer" }) as Buffer);
}

function buildXlsxFixture(marker: string): Uint8Array {
  const workbookXml = `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Metrics" sheetId="1" r:id="rId1"/></sheets>
</workbook>`;
  const relsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>`;
  const sheet1Xml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>Indicator</t></is></c>
      <c r="B1" t="inlineStr"><is><t>Value</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>ObsidianSheetProtocol ${marker}</t></is></c>
      <c r="B2"><v>9942</v></c>
    </row>
  </sheetData>
</worksheet>`;
  return zipSync({
    "xl/workbook.xml": strToU8(workbookXml),
    "xl/_rels/workbook.xml.rels": strToU8(relsXml),
    "xl/worksheets/sheet1.xml": strToU8(sheet1Xml),
  });
}

// ---- Suite 1: Admin Orgs / Graphs / Keys lifecycle & strict isolation --------

describe("admin orgs/graphs API, pinned space keys, and multi-space isolation", () => {
  const { store, driver, stamp } = suiteStore("admin-orgs-iso");
  const app = createApp({ store, driver });

  after(async () => {
    await closeStore(store);
  });

  it("enforces admin privileges without requiring Clerk and manages orgs/graphs/keys lifecycle", async () => {
    await withEnv(BASE_ENV, async () => {
      // Unauthenticated -> 401
      const unauth = await reqJson(app, "GET", "/v1/admin/orgs");
      assert.equal(unauth.status, 401);

      // Non-admin service token -> 403 admin_required (never clerk_required)
      const nonAdmin = await reqJson<{ error: string }>(app, "GET", "/v1/admin/orgs", { token: WRITER_TOKEN });
      assert.equal(nonAdmin.status, 403);
      assert.equal(nonAdmin.json.error, "admin_required");

      // POST /v1/admin/orgs -> 201
      const createdOrg = await reqJson<{ org: { id: string; slug: string; name: string; status: string; metadata: Record<string, unknown> } }>(
        app,
        "POST",
        "/v1/admin/orgs",
        {
          token: ADMIN_TOKEN,
          body: { slug: "acme", name: "Acme Corp", metadata: { tier: "enterprise" } },
        },
      );
      assert.equal(createdOrg.status, 201);
      assert.equal(createdOrg.json.org.slug, "acme");
      assert.equal(createdOrg.json.org.status, "active");
      assert.deepEqual(createdOrg.json.org.metadata, { tier: "enterprise" });

      // Duplicate org -> 409
      const dupOrg = await reqJson<{ error: string }>(app, "POST", "/v1/admin/orgs", {
        token: ADMIN_TOKEN,
        body: { slug: "acme", name: "Acme Again" },
      });
      assert.equal(dupOrg.status, 409);

      // Invalid/reserved slug -> 400
      const reservedOrg = await reqJson<{ error: string }>(app, "POST", "/v1/admin/orgs", {
        token: ADMIN_TOKEN,
        body: { slug: "admin", name: "Reserved" },
      });
      assert.equal(reservedOrg.status, 400);

      // PUT /v1/admin/orgs/:org -> 201 then 200
      const putNew = await reqJson<{ org: { slug: string; name: string }; created: boolean }>(
        app,
        "PUT",
        "/v1/admin/orgs/globex",
        { token: ADMIN_TOKEN, body: { name: "Globex Inc" } },
      );
      assert.equal(putNew.status, 201);
      assert.equal(putNew.json.created, true);

      const putExisting = await reqJson<{ org: { slug: string; name: string }; created: boolean }>(
        app,
        "PUT",
        "/v1/admin/orgs/globex",
        { token: ADMIN_TOKEN, body: { name: "Globex Corporation", metadata: { region: "eu" } } },
      );
      assert.equal(putExisting.status, 200);
      assert.equal(putExisting.json.created, false);
      assert.equal(putExisting.json.org.name, "Globex Corporation");

      // GET /v1/admin/orgs
      const listedOrgs = await reqJson<{ orgs: Array<{ slug: string }> }>(app, "GET", "/v1/admin/orgs", {
        token: ADMIN_TOKEN,
      });
      assert.equal(listedOrgs.status, 200);
      assert.ok(listedOrgs.json.orgs.some((o) => o.slug === "acme"));
      assert.ok(listedOrgs.json.orgs.some((o) => o.slug === "globex"));

      // PATCH /v1/admin/orgs/:org
      const patchedOrg = await reqJson<{ org: { name: string } }>(app, "PATCH", "/v1/admin/orgs/acme", {
        token: ADMIN_TOKEN,
        body: { name: "Acme Corporation" },
      });
      assert.equal(patchedOrg.status, 200);
      assert.equal(patchedOrg.json.org.name, "Acme Corporation");

      // Create & upsert graphs under acme
      const engGraph = await reqJson<{ graph: { id: string; slug: string; orgSlug: string } }>(
        app,
        "POST",
        "/v1/admin/orgs/acme/graphs",
        { token: ADMIN_TOKEN, body: { slug: "eng", name: "Engineering" } },
      );
      assert.equal(engGraph.status, 201);
      assert.equal(engGraph.json.graph.slug, "eng");
      assert.equal(engGraph.json.graph.orgSlug, "acme");

      const salesUpsert1 = await reqJson<{ graph: { id: string; slug: string; name: string }; created: boolean }>(
        app,
        "PUT",
        "/v1/admin/orgs/acme/graphs/sales",
        { token: ADMIN_TOKEN, body: { name: "Sales" } },
      );
      assert.equal(salesUpsert1.status, 201);
      assert.equal(salesUpsert1.json.created, true);

      const salesUpsert2 = await reqJson<{ graph: { id: string; slug: string; name: string }; created: boolean }>(
        app,
        "PUT",
        "/v1/admin/orgs/acme/graphs/sales",
        { token: ADMIN_TOKEN, body: { name: "Revenue & Sales" } },
      );
      assert.equal(salesUpsert2.status, 200);
      assert.equal(salesUpsert2.json.created, false);
      assert.equal(salesUpsert2.json.graph.name, "Revenue & Sales");

      // GET /v1/admin/orgs/acme returns org + graphs
      const orgDetail = await reqJson<{ org: { slug: string }; graphs: Array<{ slug: string }> }>(
        app,
        "GET",
        "/v1/admin/orgs/acme",
        { token: ADMIN_TOKEN },
      );
      assert.equal(orgDetail.status, 200);
      assert.equal(orgDetail.json.graphs.length, 2);

      // GET /v1/admin/orgs/acme/graphs & GET .../graphs/eng
      const listGraphs = await reqJson<{ graphs: Array<{ slug: string }> }>(
        app,
        "GET",
        "/v1/admin/orgs/acme/graphs",
        { token: ADMIN_TOKEN },
      );
      assert.equal(listGraphs.status, 200);
      assert.equal(listGraphs.json.graphs.length, 2);

      const getEng = await reqJson<{ graph: { slug: string; name: string } }>(
        app,
        "GET",
        "/v1/admin/orgs/acme/graphs/eng",
        { token: ADMIN_TOKEN },
      );
      assert.equal(getEng.status, 200);
      assert.equal(getEng.json.graph.name, "Engineering");

      // Mint space keys (reject graph:admin scope -> 400)
      const badScope = await reqJson<{ error: string }>(app, "POST", "/v1/admin/orgs/acme/graphs/eng/keys", {
        token: ADMIN_TOKEN,
        body: { name: "too-privileged", scopes: ["graph:admin"] },
      });
      assert.equal(badScope.status, 400);

      const tempKey = await reqJson<{ key: string; record: { id: string; keyPrefix: string; scopes: string[] } }>(
        app,
        "POST",
        "/v1/admin/orgs/acme/graphs/eng/keys",
        { token: ADMIN_TOKEN, body: { name: "temp-bot" } },
      );
      assert.equal(tempKey.status, 201);
      assert.ok(tempKey.json.key.startsWith("trove_"));
      assert.equal("secret" in tempKey.json.record, false);
      assert.deepEqual(tempKey.json.record.scopes, ["graph:read", "graph:write"]);

      const listedKeys = await reqJson<{ keys: Array<{ id: string }> }>(
        app,
        "GET",
        "/v1/admin/orgs/acme/graphs/eng/keys",
        { token: ADMIN_TOKEN },
      );
      assert.equal(listedKeys.status, 200);
      assert.equal(listedKeys.json.keys.length, 1);

      // Revoke temp key and verify it immediately stops working
      const revoke = await reqJson<{ revoked: boolean }>(
        app,
        "DELETE",
        `/v1/admin/orgs/acme/graphs/eng/keys/${tempKey.json.record.id}`,
        { token: ADMIN_TOKEN },
      );
      assert.equal(revoke.status, 200);
      assert.equal(revoke.json.revoked, true);

      const revokedMe = await reqJson(app, "GET", "/v1/me", { token: tempKey.json.key });
      assert.equal(revokedMe.status, 401);

      // Delete globex org cleanly
      const delGlobex = await reqJson<{ deleted: boolean; purgedSpaces: number; deletedBlobs: number }>(
        app,
        "DELETE",
        "/v1/admin/orgs/globex",
        { token: ADMIN_TOKEN },
      );
      assert.equal(delGlobex.status, 200);
      assert.equal(delGlobex.json.deleted, true);
      assert.equal(delGlobex.json.purgedSpaces, 0);
      assert.equal(delGlobex.json.deletedBlobs, 0);
    });
  });

  it("enforces strict isolation between acme/eng and acme/sales across headers, pinned keys, suspension, and Clerk mode", async () => {
    await withEnv(BASE_ENV, async () => {
      const engKeyRes = await reqJson<{ key: string; record: { id: string; spaceId: string } }>(
        app,
        "POST",
        "/v1/admin/orgs/acme/graphs/eng/keys",
        { token: ADMIN_TOKEN, body: { name: "eng-agent", scopes: ["graph:read", "graph:write"] } },
      );
      const salesKeyRes = await reqJson<{ key: string; record: { id: string; spaceId: string } }>(
        app,
        "POST",
        "/v1/admin/orgs/acme/graphs/sales/keys",
        { token: ADMIN_TOKEN, body: { name: "sales-agent", scopes: ["graph:read", "graph:write"] } },
      );
      const engReadKeyRes = await reqJson<{ key: string }>(
        app,
        "POST",
        "/v1/admin/orgs/acme/graphs/eng/keys",
        { token: ADMIN_TOKEN, body: { name: "eng-reader", scopes: ["graph:read"] } },
      );
      const engKey = engKeyRes.json.key;
      const salesKey = salesKeyRes.json.key;
      const engReadKey = engReadKeyRes.json.key;

      // Capture identical slug ("architecture") into BOTH acme/eng and acme/sales with disjoint secrets
      const engSecret = `EngOnlyCobaltSignal${stamp}`;
      const salesSecret = `SalesOnlyCrimsonSignal${stamp + 1}`;

      const capEng = await reqJson<{ node: { id: string; slug: string } }>(app, "POST", "/v1/capture", {
        token: ADMIN_TOKEN,
        headers: { "x-trove-space": "acme/eng" },
        body: {
          title: "Architecture",
          type: "infrastructure",
          summary: `Engineering services run on ${engSecret}.`,
          content: `Full eng details for ${engSecret}.`,
        },
      });
      assert.equal(capEng.status, 201);
      assert.equal(capEng.json.node.slug, "architecture");

      const capSales = await reqJson<{ node: { id: string; slug: string } }>(app, "POST", "/v1/capture", {
        token: ADMIN_TOKEN,
        headers: { "x-trove-org": "acme", "x-trove-space": "sales" },
        body: {
          title: "Architecture",
          type: "infrastructure",
          summary: `Sales CRM runs on ${salesSecret}.`,
          content: `Full sales details for ${salesSecret}.`,
        },
      });
      assert.equal(capSales.status, 201);
      assert.equal(capSales.json.node.slug, "architecture");
      assert.notEqual(capEng.json.node.id, capSales.json.node.id);

      // Pinned engKey reads slug "architecture" -> sees ONLY eng
      const readEng = await reqJson<{ node: { id: string; summary: string } }>(app, "POST", "/v1/read", {
        token: engKey,
        body: { slug: "architecture" },
      });
      assert.equal(readEng.status, 200);
      assert.equal(readEng.json.node.id, capEng.json.node.id);
      assert.ok(readEng.json.node.summary.includes(engSecret));

      // Pinned salesKey reads slug "architecture" -> sees ONLY sales
      const readSales = await reqJson<{ node: { id: string; summary: string } }>(app, "POST", "/v1/read", {
        token: salesKey,
        body: { slug: "architecture" },
      });
      assert.equal(readSales.status, 200);
      assert.equal(readSales.json.node.id, capSales.json.node.id);
      assert.ok(readSales.json.node.summary.includes(salesSecret));

      // Cross-space grep/search/recall isolation
      const engGrepSales = await reqJson<{ matches: unknown[] }>(app, "POST", "/v1/grep", {
        token: engKey,
        body: { pattern: salesSecret },
      });
      assert.equal(engGrepSales.status, 200);
      assert.equal(engGrepSales.json.matches.length, 0);

      const engSearchSales = await reqJson<{ nodes: unknown[] }>(app, "POST", "/v1/search", {
        token: ADMIN_TOKEN,
        headers: { "x-trove-space": "acme/eng" },
        body: { query: salesSecret },
      });
      assert.equal(engSearchSales.status, 200);
      assert.equal(engSearchSales.json.nodes.length, 0);

      const salesRecallEng = await reqJson<{ atoms: Array<{ node: { id: string } }> }>(app, "POST", "/v1/recall", {
        token: salesKey,
        body: { query: engSecret },
      });
      assert.equal(salesRecallEng.status, 200);
      assert.ok(!salesRecallEng.json.atoms.some((a) => a.node.id === capEng.json.node.id));

      // Pinned key /v1/me reports spaceSlug + pinnedSpaceId
      const engMe = await reqJson<{ spaceSlug: string; pinnedSpaceId: string; mode: string }>(app, "GET", "/v1/me", {
        token: engKey,
      });
      assert.equal(engMe.status, 200);
      assert.equal(engMe.json.spaceSlug, "acme/eng");
      assert.equal(engMe.json.pinnedSpaceId, engKeyRes.json.record.spaceId);
      assert.equal(engMe.json.mode, "api_key");

      // Pinned key CANNOT hop to another space via X-Trove-Space -> 403 space_forbidden
      const hopAttempt = await reqJson<{ error: string }>(app, "POST", "/v1/read", {
        token: engKey,
        headers: { "x-trove-space": "acme/sales" },
        body: { slug: "architecture" },
      });
      assert.equal(hopAttempt.status, 403);
      assert.equal(hopAttempt.json.error, "space_forbidden");

      // Pinned key targeting its own space redundantly succeeds
      const sameSpace = await reqJson<{ node: { id: string } }>(app, "POST", "/v1/read", {
        token: engKey,
        headers: { "x-trove-space": "acme/eng" },
        body: { slug: "architecture" },
      });
      assert.equal(sameSpace.status, 200);
      assert.equal(sameSpace.json.node.id, capEng.json.node.id);

      // Pinned key targeting unknown space -> 404 space_not_found
      const pinnedUnknown = await reqJson<{ error: string }>(app, "POST", "/v1/read", {
        token: engKey,
        headers: { "x-trove-space": "acme/ghost" },
        body: { slug: "architecture" },
      });
      assert.equal(pinnedUnknown.status, 404);
      assert.equal(pinnedUnknown.json.error, "space_not_found");

      // Pinned key cannot access admin APIs -> 403 admin_required
      const pinnedAdmin = await reqJson<{ error: string }>(app, "GET", "/v1/admin/orgs", { token: engKey });
      assert.equal(pinnedAdmin.status, 403);
      assert.equal(pinnedAdmin.json.error, "admin_required");

      // Read-only pinned key can read, cannot write
      const roRead = await reqJson(app, "POST", "/v1/read", { token: engReadKey, body: { slug: "architecture" } });
      assert.equal(roRead.status, 200);
      const roWrite = await reqJson<{ error: string }>(app, "POST", "/v1/capture", {
        token: engReadKey,
        body: { title: "Denied", type: "claim", summary: "No write scope" },
      });
      assert.equal(roWrite.status, 403);
      assert.equal(roWrite.json.error, "insufficient_scope");

      // Non-admin service token cannot use X-Trove-Space -> 403 space_forbidden
      const nonAdminSpace = await reqJson<{ error: string }>(app, "POST", "/v1/read", {
        token: WRITER_TOKEN,
        headers: { "x-trove-space": "acme/eng" },
        body: { slug: "architecture" },
      });
      assert.equal(nonAdminSpace.status, 403);
      assert.equal(nonAdminSpace.json.error, "space_forbidden");

      // Admin targeting unknown space -> 404 space_not_found
      const unknownSpace = await reqJson<{ error: string }>(app, "POST", "/v1/read", {
        token: ADMIN_TOKEN,
        headers: { "x-trove-space": "acme/missing" },
        body: { slug: "architecture" },
      });
      assert.equal(unknownSpace.status, 404);
      assert.equal(unknownSpace.json.error, "space_not_found");

      // Combining X-Trove-Impersonate + X-Trove-Space -> 400 invalid_header_combination
      const badCombo = await reqJson<{ error: string }>(app, "POST", "/v1/read", {
        token: ADMIN_TOKEN,
        headers: { "x-trove-impersonate": "user_123", "x-trove-space": "acme/eng" },
        body: { slug: "architecture" },
      });
      assert.equal(badCombo.status, 400);
      assert.equal(badCombo.json.error, "invalid_header_combination");

      // Suspend graph acme/sales -> 403 space_suspended for both header & pinned key
      const suspendSales = await reqJson<{ graph: { status: string } }>(
        app,
        "PATCH",
        "/v1/admin/orgs/acme/graphs/sales",
        { token: ADMIN_TOKEN, body: { status: "suspended" } },
      );
      assert.equal(suspendSales.status, 200);
      assert.equal(suspendSales.json.graph.status, "suspended");

      const salesKeySuspended = await reqJson<{ error: string }>(app, "POST", "/v1/read", {
        token: salesKey,
        body: { slug: "architecture" },
      });
      assert.equal(salesKeySuspended.status, 403);
      assert.equal(salesKeySuspended.json.error, "space_suspended");

      const headerSalesSuspended = await reqJson<{ error: string }>(app, "POST", "/v1/read", {
        token: ADMIN_TOKEN,
        headers: { "x-trove-space": "acme/sales" },
        body: { slug: "architecture" },
      });
      assert.equal(headerSalesSuspended.status, 403);
      assert.equal(headerSalesSuspended.json.error, "space_suspended");

      // Reactivate sales, then suspend entire org acme -> blocks engKey too
      await reqJson(app, "PATCH", "/v1/admin/orgs/acme/graphs/sales", {
        token: ADMIN_TOKEN,
        body: { status: "active" },
      });
      await reqJson(app, "PATCH", "/v1/admin/orgs/acme", {
        token: ADMIN_TOKEN,
        body: { status: "suspended" },
      });
      const orgSuspended = await reqJson<{ error: string }>(app, "POST", "/v1/read", {
        token: engKey,
        body: { slug: "architecture" },
      });
      assert.equal(orgSuspended.status, 403);
      assert.equal(orgSuspended.json.error, "space_suspended");

      // Reactivate org acme
      await reqJson(app, "PATCH", "/v1/admin/orgs/acme", {
        token: ADMIN_TOKEN,
        body: { status: "active" },
      });

      // Pinned trove_* key ALSO works in Clerk mode (no TROVE_SERVICE_TOKENS set)
      await withEnv(
        {
          TROVE_SERVICE_TOKENS: undefined,
          CLERK_SECRET_KEY: "sk_test_clerk_only_mode",
        },
        async () => {
          const clerkModeRead = await reqJson<{ node: { id: string } }>(app, "POST", "/v1/read", {
            token: engKey,
            body: { slug: "architecture" },
          });
          assert.equal(clerkModeRead.status, 200);
          assert.equal(clerkModeRead.json.node.id, capEng.json.node.id);
        },
      );

      // ---- MCP /mcp?space= + pinned key isolation & CORS ----
      const preflight = await app.request("/mcp", {
        method: "OPTIONS",
        headers: {
          origin: "https://example.com",
          "access-control-request-method": "POST",
          "access-control-request-headers": "Authorization, X-Trove-Space, X-Trove-Org",
        },
      });
      const allowHeaders = (preflight.headers.get("access-control-allow-headers") ?? "").toLowerCase();
      assert.ok(allowHeaders.includes("x-trove-space"), `expected x-trove-space in CORS allowHeaders: ${allowHeaders}`);
      assert.ok(allowHeaders.includes("x-trove-org"), `expected x-trove-org in CORS allowHeaders: ${allowHeaders}`);

      // MCP fail-closed error responses
      const mcpHop = await app.request("/mcp?space=acme/eng", {
        method: "POST",
        headers: authHeaders(salesKey, { "content-type": "application/json" }),
        body: "{}",
      });
      assert.equal(mcpHop.status, 403);
      assert.equal(((await mcpHop.json()) as { error: string }).error, "space_forbidden");

      const mcpMissing = await app.request("/mcp?space=acme/does-not-exist", {
        method: "POST",
        headers: authHeaders(ADMIN_TOKEN, { "content-type": "application/json" }),
        body: "{}",
      });
      assert.equal(mcpMissing.status, 404);
      assert.equal(((await mcpMissing.json()) as { error: string }).error, "space_not_found");

      const mcpBadCombo = await app.request("/mcp?space=acme/eng", {
        method: "POST",
        headers: authHeaders(ADMIN_TOKEN, {
          "content-type": "application/json",
          "x-trove-impersonate": "user_123",
        }),
        body: "{}",
      });
      assert.equal(mcpBadCombo.status, 400);
      assert.equal(((await mcpBadCombo.json()) as { error: string }).error, "invalid_header_combination");

      // Full MCP Client over StreamableHTTPClientTransport against app.fetch:
      // 1) Admin token + /mcp?space=acme/eng
      const mcpFetch = (input: string | URL | Request, init?: RequestInit) =>
        Promise.resolve(app.fetch(input instanceof Request ? input : new Request(input, init)));

      const engMcpClient = new Client({ name: "eng-mcp-test", version: "0.1.0" });
      const engTransport = new StreamableHTTPClientTransport(new URL("http://trove.local/mcp?space=acme/eng"), {
        fetch: mcpFetch,
        requestInit: { headers: authHeaders(ADMIN_TOKEN) },
      });
      await engMcpClient.connect(engTransport);
      try {
        const grepEng = await engMcpClient.request({
          method: "tools/call",
          params: { name: "grep", arguments: { pattern: engSecret } },
        });
        const grepEngText = (grepEng.content[0] as { text: string }).text;
        assert.ok(grepEngText.includes(engSecret), `expected engSecret in /mcp?space=acme/eng grep: ${grepEngText}`);

        const grepSalesFromEng = await engMcpClient.request({
          method: "tools/call",
          params: { name: "grep", arguments: { pattern: salesSecret } },
        });
        const grepSalesFromEngParsed = JSON.parse((grepSalesFromEng.content[0] as { text: string }).text) as { matches: unknown[] };
        assert.equal(grepSalesFromEngParsed.matches.length, 0);
      } finally {
        await engMcpClient.close();
      }

      // 2) Pinned salesKey over /mcp (no ?space= needed)
      const salesMcpClient = new Client({ name: "sales-mcp-test", version: "0.1.0" });
      const salesTransport = new StreamableHTTPClientTransport(new URL("http://trove.local/mcp"), {
        fetch: mcpFetch,
        requestInit: { headers: authHeaders(salesKey) },
      });
      await salesMcpClient.connect(salesTransport);
      try {
        const grepSales = await salesMcpClient.request({
          method: "tools/call",
          params: { name: "grep", arguments: { pattern: salesSecret } },
        });
        const grepSalesText = (grepSales.content[0] as { text: string }).text;
        assert.ok(grepSalesText.includes(salesSecret), `expected salesSecret in pinned salesKey /mcp grep: ${grepSalesText}`);

        const grepEngFromSales = await salesMcpClient.request({
          method: "tools/call",
          params: { name: "grep", arguments: { pattern: engSecret } },
        });
        const grepEngFromSalesParsed = JSON.parse((grepEngFromSales.content[0] as { text: string }).text) as { matches: unknown[] };
        assert.equal(grepEngFromSalesParsed.matches.length, 0);
      } finally {
        await salesMcpClient.close();
      }

      // ---- Wipe & Delete ----
      // Wipe acme/eng: data purged, graph & engKey remain active, acme/sales untouched
      const wipeRes = await reqJson<{ wiped: boolean; deletedBlobs: number }>(
        app,
        "POST",
        "/v1/admin/orgs/acme/graphs/eng/wipe",
        { token: ADMIN_TOKEN },
      );
      assert.equal(wipeRes.status, 200);
      assert.equal(wipeRes.json.wiped, true);
      assert.equal(wipeRes.json.deletedBlobs, 0);

      const readAfterWipe = await reqJson(app, "POST", "/v1/read", {
        token: engKey,
        body: { slug: "architecture" },
      });
      assert.equal(readAfterWipe.status, 404);

      // engKey still works to write fresh notes after wipe
      const postWipeWrite = await reqJson<{ node: { id: string } }>(app, "POST", "/v1/capture", {
        token: engKey,
        body: { slug: "fresh-note", title: "Post-Wipe Note", type: "claim", summary: "Still active after wipe." },
      });
      assert.equal(postWipeWrite.status, 201);

      // sales is completely untouched by eng wipe
      const salesStillThere = await reqJson<{ node: { id: string } }>(app, "POST", "/v1/read", {
        token: salesKey,
        body: { slug: "architecture" },
      });
      assert.equal(salesStillThere.status, 200);
      assert.equal(salesStillThere.json.node.id, capSales.json.node.id);

      // Delete acme/sales: purges rows with ZERO leaked unscoped NULL rows, invalidates salesKey
      const delSales = await reqJson<{ deleted: boolean; deletedBlobs: number }>(
        app,
        "DELETE",
        "/v1/admin/orgs/acme/graphs/sales",
        { token: ADMIN_TOKEN },
      );
      assert.equal(delSales.status, 200);
      assert.equal(delSales.json.deleted, true);

      const salesKeyAfterDel = await reqJson(app, "GET", "/v1/me", { token: salesKey });
      assert.equal(salesKeyAfterDel.status, 401);

      // Unscoped superuser export must contain ZERO rows from deleted acme/sales
      const unscopedSnapshot = await store.exportGraph({ superuser: true }, { includeContent: false });
      assert.ok(
        !unscopedSnapshot.nodes.some((n) => n.id === capSales.json.node.id),
        "deleted graph space must not leak unscoped rows",
      );

      // Delete entire acme org
      const delAcme = await reqJson<{ deleted: boolean; purgedSpaces: number; deletedBlobs: number }>(
        app,
        "DELETE",
        "/v1/admin/orgs/acme",
        { token: ADMIN_TOKEN },
      );
      assert.equal(delAcme.status, 200);
      assert.equal(delAcme.json.deleted, true);
      assert.equal(delAcme.json.purgedSpaces, 1);

      const unscopedAfterOrgDel = await store.exportGraph({ superuser: true }, { includeContent: false });
      assert.ok(!unscopedAfterOrgDel.nodes.some((n) => n.id === postWipeWrite.json.node.id));
    });
  });
});

// ---- Suite 2: Direct Multipart Document Upload (no R2) & Recall --------------

describe("POST /v1/sources/upload direct document extraction without R2", () => {
  const { store, driver, stamp } = suiteStore("admin-orgs-upload");
  // blobConfig explicitly null: zero R2 configuration required!
  const app = createApp({ store, driver, blobConfig: null });

  after(async () => {
    await closeStore(store);
  });

  it("extracts, ingests, and recalls all 7 formats (.pdf, .docx, .pptx, .ppt, .xlsx, .txt, .md) without R2", async () => {
    await withEnv(BASE_ENV, async () => {
      await reqJson(app, "POST", "/v1/admin/orgs", {
        token: ADMIN_TOKEN,
        body: { slug: "docs", name: "Docs Org" },
      });
      await reqJson(app, "POST", "/v1/admin/orgs/docs/graphs", {
        token: ADMIN_TOKEN,
        body: { slug: "library", name: "Document Library" },
      });
      const keyRes = await reqJson<{ key: string }>(app, "POST", "/v1/admin/orgs/docs/graphs/library/keys", {
        token: ADMIN_TOKEN,
        body: { name: "doc-uploader" },
      });
      const libraryKey = keyRes.json.key;

      const cases: Array<{
        filename: string;
        mimeType: string;
        expectedFormat: string;
        expectedKind: string;
        bytes: Uint8Array;
        token: string;
      }> = [
        {
          filename: "whitepaper.pdf",
          mimeType: "application/pdf",
          expectedFormat: "pdf",
          expectedKind: "pdf",
          bytes: buildPdfFixture([[`CobaltPdfProtocol_${stamp} architectural overview`]]),
          token: `CobaltPdfProtocol_${stamp}`,
        },
        {
          filename: "spec.docx",
          mimeType: "application/octet-stream",
          expectedFormat: "docx",
          expectedKind: "file",
          bytes: buildDocxFixture(`DocxMark_${stamp}`),
          token: `ZebraWordProtocol`,
        },
        {
          filename: "deck.pptx",
          mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
          expectedFormat: "pptx",
          expectedKind: "file",
          bytes: buildPptxFixture(`PptxMark_${stamp}`),
          token: `QuartzSlideProtocol`,
        },
        {
          filename: "legacy.ppt",
          mimeType: "application/octet-stream",
          expectedFormat: "ppt",
          expectedKind: "file",
          bytes: buildPptFixture(`PptMark_${stamp}`),
          token: `LegacyPptProtocol`,
        },
        {
          filename: "metrics.xlsx",
          mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          expectedFormat: "xlsx",
          expectedKind: "file",
          bytes: buildXlsxFixture(`XlsxMark_${stamp}`),
          token: `ObsidianSheetProtocol`,
        },
        {
          filename: "runbook.txt",
          mimeType: "text/plain",
          expectedFormat: "txt",
          expectedKind: "file",
          bytes: new TextEncoder().encode(`PlainTextRunbookProtocol_${stamp}: restart worker pool cleanly.`),
          token: `PlainTextRunbookProtocol_${stamp}`,
        },
        {
          filename: "guide.md",
          mimeType: "text/markdown",
          expectedFormat: "md",
          expectedKind: "markdown_page",
          bytes: new TextEncoder().encode(`# Deployment Guide\n\nMarkdownGuideProtocol_${stamp} explains zero-R2 uploads.`),
          token: `MarkdownGuideProtocol_${stamp}`,
        },
      ];

      for (const testCase of cases) {
        const form = new FormData();
        form.append("file", new File([Buffer.from(testCase.bytes)], testCase.filename, { type: testCase.mimeType }));
        form.append("title", `Uploaded ${testCase.filename}`);
        form.append("metadata", JSON.stringify({ origin: "direct-upload-test" }));

        const uploadRes = await app.request("/v1/sources/upload", {
          method: "POST",
          headers: authHeaders(libraryKey),
          body: form,
        });
        assert.equal(uploadRes.status, 201, `${testCase.filename} upload failed (${uploadRes.status})`);

        const body = (await uploadRes.json()) as {
          source: { id: string; kind: string; storageUri?: string | null; metadata: Record<string, unknown> };
          textUnits: Array<{ id: string; text: string }>;
          extraction: string;
          document: { format: string; mimeType: string; method: string } | null;
        };
        assert.equal(body.extraction, "document", `${testCase.filename} should use document extraction`);
        assert.equal(body.document?.format, testCase.expectedFormat);
        assert.equal(body.source.kind, testCase.expectedKind);
        assert.equal(body.source.storageUri ?? null, null, "no R2 configured -> storageUri must be unset");
        assert.ok(body.textUnits.length > 0, `${testCase.filename} must produce text units`);
        assert.equal(body.source.metadata.filename, testCase.filename);
        assert.equal(body.source.metadata.origin, "direct-upload-test");
        assert.equal(
          (body.source.metadata.documentExtraction as { format?: string } | undefined)?.format,
          testCase.expectedFormat,
        );

        // Verify recall finds extracted text AND includes metadata.filename + metadata.documentExtraction inline in sources!
        const recallRes = await reqJson<{
          context: string;
          evidence: Array<{ sourceId: string; text?: string }>;
          sources: Record<string, { id: string; metadata: Record<string, unknown> }>;
        }>(app, "POST", "/v1/recall", {
          token: libraryKey,
          body: { query: testCase.token, tokenBudget: 4000 },
        });
        assert.equal(recallRes.status, 200);
        assert.ok(
          recallRes.json.context.includes(testCase.token),
          `recall.context must contain extracted text for ${testCase.filename} (${testCase.token})`,
        );
        assert.ok(
          recallRes.json.evidence.some((ev) => ev.sourceId === body.source.id),
          `recall.evidence must cite uploaded source for ${testCase.filename}`,
        );
        const recalledSource = recallRes.json.sources[body.source.id];
        assert.ok(recalledSource, `recall.sources must include ${testCase.filename} source summary`);
        assert.equal(recalledSource.metadata.filename, testCase.filename);
        assert.equal(
          (recalledSource.metadata.documentExtraction as { format?: string } | undefined)?.format,
          testCase.expectedFormat,
        );
      }

      // Unsupported MIME -> 400 unsupported_media_type
      const badForm = new FormData();
      badForm.append("file", new File([Buffer.from("MZ...")], "malware.exe", { type: "application/x-executable" }));
      const badRes = await app.request("/v1/sources/upload", {
        method: "POST",
        headers: authHeaders(libraryKey),
        body: badForm,
      });
      assert.equal(badRes.status, 400);
      assert.equal(((await badRes.json()) as { error: string }).error, "unsupported_media_type");

      // Corrupt PDF -> 422 corrupt_file
      const corruptForm = new FormData();
      corruptForm.append("file", new File([Buffer.from("not actually a pdf")], "broken.pdf", { type: "application/pdf" }));
      const corruptRes = await app.request("/v1/sources/upload", {
        method: "POST",
        headers: authHeaders(libraryKey),
        body: corruptForm,
      });
      assert.equal(corruptRes.status, 422);
      assert.equal(((await corruptRes.json()) as { error: string }).error, "corrupt_file");
    });
  });
});

// ---- Suite 3: blobStore getObjectBytes / putObject unit checks ---------------

describe("blobStore getObjectBytes/putObject and R2 /finalize document extraction", () => {
  const cfg: BlobStoreConfig = {
    bucket: "trove-raw",
    endpoint: "https://acct123.r2.cloudflarestorage.com",
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    region: "auto",
  };
  const now = new Date("2026-12-15T10:00:00.000Z");

  it("signs GET and PUT requests, returns null on 404, and enforces maxBytes", async () => {
    const payload = new TextEncoder().encode("hello-r2-bytes");
    const capturedPuts: Array<{ method: string; contentType: string | null; auth: string | null }> = [];
    await putObject(
      cfg,
      { key: "space-1/up-1/doc.txt", bytes: payload, contentType: "text/plain" },
      {
        now,
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          const headers = new Headers(init?.headers);
          capturedPuts.push({
            method: init?.method ?? "",
            contentType: headers.get("content-type"),
            auth: headers.get("authorization"),
          });
          return new Response(null, { status: 200 });
        }) as typeof fetch,
      },
    );
    const put = capturedPuts[0];
    assert.ok(put);
    assert.equal(put.method, "PUT");
    assert.equal(put.contentType, "text/plain");
    assert.match(put.auth ?? "", /^AWS4-HMAC-SHA256 /);

    const bytes = await getObjectBytes(cfg, "space-1/up-1/doc.txt", {
      now,
      maxBytes: 1024,
      fetchImpl: (async () => new Response(payload, { status: 200, headers: { "content-length": String(payload.byteLength) } })) as typeof fetch,
    });
    assert.deepEqual(bytes, payload);

    const missing = await getObjectBytes(cfg, "space-1/up-1/missing.txt", {
      now,
      fetchImpl: (async () => new Response(null, { status: 404 })) as typeof fetch,
    });
    assert.equal(missing, null);

    await assert.rejects(
      () =>
        getObjectBytes(cfg, "space-1/up-1/huge.bin", {
          now,
          maxBytes: 4,
          fetchImpl: (async () => new Response(payload, { status: 200 })) as typeof fetch,
        }),
      /maxBytes/,
    );
  });

  it("normalizes generic MIME in /v1/sources/upload-url and extracts R2 DOCX bytes in /v1/sources/finalize", async () => {
    const { store, driver, stamp } = suiteStore("admin-orgs-r2-finalize");
    const app = createApp({ store, driver, blobConfig: cfg });
    const docxBytes = buildDocxFixture(`R2Finalize_${stamp}`);
    const savedFetch = globalThis.fetch;

    try {
      await withEnv(BASE_ENV, async () => {
        await reqJson(app, "POST", "/v1/admin/orgs", {
          token: ADMIN_TOKEN,
          body: { slug: "r2org", name: "R2 Org" },
        });
        await reqJson(app, "POST", "/v1/admin/orgs/r2org/graphs", {
          token: ADMIN_TOKEN,
          body: { slug: "vault", name: "Vault" },
        });
        const keyRes = await reqJson<{ key: string }>(app, "POST", "/v1/admin/orgs/r2org/graphs/vault/keys", {
          token: ADMIN_TOKEN,
          body: { name: "r2-uploader" },
        });
        const vaultKey = keyRes.json.key;

        // Step 1: upload-url accepts .docx even when client sends application/octet-stream
        const uploadUrlRes = await reqJson<{ objectKey: string; requiredHeaders: Record<string, string> }>(
          app,
          "POST",
          "/v1/sources/upload-url",
          {
            token: vaultKey,
            body: {
              title: "R2 Spec Doc",
              filename: "r2-spec.docx",
              mimeType: "application/octet-stream",
              byteSize: docxBytes.byteLength,
            },
          },
        );
        assert.equal(uploadUrlRes.status, 200);
        assert.equal(
          uploadUrlRes.json.requiredHeaders["Content-Type"],
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        );

        // Step 2: finalize fetches R2 HEAD + GET bytes and extracts structured DOCX text
        globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (method === "HEAD") {
            return new Response(null, {
              status: 200,
              headers: {
                "content-length": String(docxBytes.byteLength),
                "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
              },
            });
          }
          if (method === "GET") {
            return new Response(Buffer.from(docxBytes), {
              status: 200,
              headers: { "content-length": String(docxBytes.byteLength) },
            });
          }
          return new Response(null, { status: 200 });
        }) as typeof fetch;

        const finalizeRes = await reqJson<{
          source: { id: string; kind: string; storageUri: string; metadata: Record<string, unknown> };
          textUnits: Array<{ text: string }>;
        }>(app, "POST", "/v1/sources/finalize", {
          token: vaultKey,
          body: {
            objectKey: uploadUrlRes.json.objectKey,
            title: "R2 Spec Doc",
            filename: "r2-spec.docx",
            mimeType: "application/octet-stream",
          },
        });
        assert.equal(finalizeRes.status, 201);
        assert.equal(finalizeRes.json.source.kind, "file");
        assert.equal(finalizeRes.json.source.metadata.mediaExtraction, "document");
        assert.equal(
          (finalizeRes.json.source.metadata.documentExtraction as { format?: string } | undefined)?.format,
          "docx",
        );
        assert.ok(
          finalizeRes.json.textUnits.some((u) => u.text.includes(`R2Finalize_${stamp}`)),
          "R2 /finalize must extract DOCX text units from fetched object bytes",
        );
      });
    } finally {
      globalThis.fetch = savedFetch;
      await closeStore(store);
    }
  });
});
