import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ALLOWED_MEDIA_MIME_TYPES,
  blobConfigFromEnv,
  buildObjectKey,
  deleteObject,
  formatStorageUri,
  headObject,
  isValidObjectKeyForOwner,
  mediaKindForMimeType,
  normalizeMimeType,
  parseStorageUri,
  presignGetUrl,
  presignPutUrl,
  sanitizeFilename,
  type BlobStoreConfig,
} from "../src/blobStore.js";

const CONFIG: BlobStoreConfig = {
  bucket: "trove-raw",
  endpoint: "https://acct123.r2.cloudflarestorage.com",
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  region: "auto",
};

const FIXED_NOW = new Date("2026-12-11T10:30:00.000Z");

describe("blobStore configuration", () => {
  it("returns null unless all four R2/S3 env vars are set and valid", () => {
    assert.equal(blobConfigFromEnv({}), null);
    assert.equal(blobConfigFromEnv({ RAW_BLOB_BUCKET: "b", R2_ENDPOINT: "https://r2.example.com", R2_ACCESS_KEY_ID: "k" }), null);
    assert.equal(blobConfigFromEnv({ RAW_BLOB_BUCKET: "b", R2_ENDPOINT: "not-a-url", R2_ACCESS_KEY_ID: "k", R2_SECRET_ACCESS_KEY: "s" }), null);
    assert.equal(blobConfigFromEnv({ RAW_BLOB_BUCKET: "b", R2_ENDPOINT: "ftp://r2.example.com", R2_ACCESS_KEY_ID: "k", R2_SECRET_ACCESS_KEY: "s" }), null);

    const cfg = blobConfigFromEnv({
      RAW_BLOB_BUCKET: " trove-raw ",
      R2_ENDPOINT: "https://acct123.r2.cloudflarestorage.com///",
      R2_ACCESS_KEY_ID: "key1",
      R2_SECRET_ACCESS_KEY: "sec1",
    });
    assert.deepEqual(cfg, {
      bucket: "trove-raw",
      endpoint: "https://acct123.r2.cloudflarestorage.com",
      accessKeyId: "key1",
      secretAccessKey: "sec1",
      region: "auto",
    });
  });
});

describe("MIME allowlist", () => {
  it("maps every allowlisted MIME type to its expected source_kind", () => {
    assert.equal(Object.keys(ALLOWED_MEDIA_MIME_TYPES).length, 14);
    assert.equal(mediaKindForMimeType("image/png"), "image");
    assert.equal(mediaKindForMimeType("IMAGE/JPEG; charset=binary"), "image");
    assert.equal(mediaKindForMimeType("image/webp"), "image");
    assert.equal(mediaKindForMimeType("image/gif"), "image");
    assert.equal(mediaKindForMimeType("application/pdf"), "pdf");
    assert.equal(mediaKindForMimeType("audio/mpeg"), "audio");
    assert.equal(mediaKindForMimeType("audio/mp4"), "audio");
    assert.equal(mediaKindForMimeType("audio/wav"), "audio");
    assert.equal(mediaKindForMimeType("audio/webm"), "audio");
    assert.equal(mediaKindForMimeType("audio/ogg"), "audio");
    assert.equal(mediaKindForMimeType("text/plain; charset=utf-8"), "file");
    assert.equal(mediaKindForMimeType("text/markdown"), "file");
    assert.equal(mediaKindForMimeType("text/csv"), "file");
    assert.equal(mediaKindForMimeType("application/json"), "file");
    assert.equal(normalizeMimeType(" Text/Markdown; charset=UTF-8 "), "text/markdown");
  });

  it("rejects executable, SVG, HTML, and unknown MIME types", () => {
    for (const bad of ["text/html", "image/svg+xml", "application/javascript", "application/x-executable", ""]) {
      assert.equal(mediaKindForMimeType(bad), null, `${bad} must be rejected`);
    }
  });
});

describe("object keys & storage URIs", () => {
  it("sanitizes filenames, strips path traversal, and caps length at 80 chars", () => {
    assert.equal(sanitizeFilename("../../etc/passwd"), "passwd");
    assert.equal(sanitizeFilename("C:\\Users\\alice\\my screenshot (final)!!.png"), "my-screenshot-final-.png");
    assert.equal(sanitizeFilename("...hidden..file.pdf"), "hidden.file.pdf");
    assert.equal(sanitizeFilename("..."), "file");

    const longName = `${"a".repeat(120)}.png`;
    const sanitized = sanitizeFilename(longName);
    assert.ok(sanitized.length <= 80, `expected <= 80 chars, got ${sanitized.length}`);
    assert.ok(sanitized.endsWith(".png"), "should preserve short file extension");
  });

  it("builds tenant-prefixed keys and rejects traversal in ownerId or uploadId", () => {
    const key = buildObjectKey("user-1", "upload-1", "../architecture diagram.png");
    assert.equal(key, "user-1/upload-1/architecture-diagram.png");
    assert.equal(isValidObjectKeyForOwner(key, "user-1"), true);
    assert.equal(isValidObjectKeyForOwner(key, "user-2"), false);
    assert.equal(isValidObjectKeyForOwner("user-1/../user-2/file.png", "user-1"), false);
    assert.equal(isValidObjectKeyForOwner("user-1//upload/file.png", "user-1"), false);

    assert.throws(() => buildObjectKey("../other", "up-1", "a.png"));
    assert.throws(() => buildObjectKey("user-1", "up/1", "a.png"));
  });

  it("formats and parses r2:// URIs safely", () => {
    const uri = formatStorageUri("trove-raw", "owner-1/up-1/diagram.png");
    assert.equal(uri, "r2://trove-raw/owner-1/up-1/diagram.png");
    assert.deepEqual(parseStorageUri(uri), {
      bucket: "trove-raw",
      key: "owner-1/up-1/diagram.png",
    });
    assert.equal(parseStorageUri("https://example.com/a/b"), null);
    assert.equal(parseStorageUri("r2://trove-raw/../secret"), null);
    assert.equal(parseStorageUri("r2://trove-raw/"), null);
  });
});

describe("AWS SigV4 presigning & signed requests", () => {
  it("produces deterministic, well-formed SigV4 presigned PUT and GET URLs", () => {
    const put1 = presignPutUrl(CONFIG, {
      key: "owner-1/up-1/screenshot.png",
      contentType: "image/png",
      contentLength: 42_000,
      expiresSeconds: 600,
      now: FIXED_NOW,
    });
    const put2 = presignPutUrl(CONFIG, {
      key: "owner-1/up-1/screenshot.png",
      contentType: "image/png",
      contentLength: 42_000,
      expiresSeconds: 600,
      now: FIXED_NOW,
    });
    assert.equal(put1, put2, "SigV4 signing must be deterministic for the same inputs and timestamp");

    const parsedPut = new URL(put1);
    assert.equal(parsedPut.origin, "https://acct123.r2.cloudflarestorage.com");
    assert.equal(parsedPut.pathname, "/trove-raw/owner-1/up-1/screenshot.png");
    assert.equal(parsedPut.searchParams.get("X-Amz-Algorithm"), "AWS4-HMAC-SHA256");
    assert.equal(parsedPut.searchParams.get("X-Amz-Credential"), "AKIAIOSFODNN7EXAMPLE/20261211/auto/s3/aws4_request");
    assert.equal(parsedPut.searchParams.get("X-Amz-Date"), "20261211T103000Z");
    assert.equal(parsedPut.searchParams.get("X-Amz-Expires"), "600");
    assert.equal(parsedPut.searchParams.get("X-Amz-SignedHeaders"), "content-length;content-type;host");
    const sig = parsedPut.searchParams.get("X-Amz-Signature");
    assert.ok(sig && /^[a-f0-9]{64}$/.test(sig), `expected 64-hex SigV4 signature, got ${sig}`);

    // Changing contentLength changes the signature (binds upload size to the quota-checked value).
    const putBigger = presignPutUrl(CONFIG, {
      key: "owner-1/up-1/screenshot.png",
      contentType: "image/png",
      contentLength: 42_001,
      expiresSeconds: 600,
      now: FIXED_NOW,
    });
    assert.notEqual(new URL(putBigger).searchParams.get("X-Amz-Signature"), sig);

    const getUrl = presignGetUrl(CONFIG, {
      key: "owner-1/up-1/screenshot.png",
      expiresSeconds: 300,
      now: FIXED_NOW,
    });
    const parsedGet = new URL(getUrl);
    assert.equal(parsedGet.searchParams.get("X-Amz-Expires"), "300");
    assert.equal(parsedGet.searchParams.get("X-Amz-SignedHeaders"), "host");
    assert.match(parsedGet.searchParams.get("X-Amz-Signature") ?? "", /^[a-f0-9]{64}$/);
    assert.notEqual(parsedGet.searchParams.get("X-Amz-Signature"), sig);
  });

  it("signs HEAD and DELETE requests and treats 404 cleanly", async () => {
    const capturedHeads: Array<{ url: string; method: string; auth: string | null }> = [];
    const headResult = await headObject(CONFIG, "owner-1/up-1/report.pdf", {
      now: FIXED_NOW,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        capturedHeads.push({ url: String(url), method: init?.method ?? "", auth: headers.get("authorization") });
        return new Response(null, {
          status: 200,
          headers: { "content-length": "12345", "content-type": "application/pdf" },
        });
      }) as typeof fetch,
    });
    assert.deepEqual(headResult, { exists: true, contentLength: 12345, contentType: "application/pdf" });
    const capturedHead = capturedHeads[0];
    assert.ok(capturedHead);
    assert.equal(capturedHead.method, "HEAD");
    assert.equal(capturedHead.url, "https://acct123.r2.cloudflarestorage.com/trove-raw/owner-1/up-1/report.pdf");
    assert.match(
      capturedHead.auth ?? "",
      /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20261211\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[a-f0-9]{64}$/,
    );

    const missing = await headObject(CONFIG, "owner-1/up-1/missing.pdf", {
      now: FIXED_NOW,
      fetchImpl: (async () => new Response(null, { status: 404 })) as typeof fetch,
    });
    assert.deepEqual(missing, { exists: false, contentLength: null, contentType: null });

    // DELETE is idempotent on 404.
    await assert.doesNotReject(() => deleteObject(CONFIG, "owner-1/up-1/missing.pdf", {
      now: FIXED_NOW,
      fetchImpl: (async () => new Response(null, { status: 404 })) as typeof fetch,
    }));
  });
});
