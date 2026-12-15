/**
 * Zero-dependency Cloudflare R2 / S3-compatible object store client.
 *
 * Implements AWS Signature Version 4 (`AWS4-HMAC-SHA256`, region `"auto"`,
 * service `"s3"`) using Node's built-in `node:crypto` and `fetch`. When the R2
 * credentials are unset, `blobConfigFromEnv()` returns `null` so self-hosted
 * deployments, local dev, and CI run with zero object-storage configuration.
 */

import { createHash, createHmac } from "node:crypto";

export type BlobStoreConfig = {
  bucket: string;
  /** Endpoint origin/base URL with no trailing slash (e.g. https://<account>.r2.cloudflarestorage.com). */
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
};

type BlobEnv = Partial<Record<
  | "RAW_BLOB_BUCKET"
  | "R2_ENDPOINT"
  | "R2_ACCESS_KEY_ID"
  | "R2_SECRET_ACCESS_KEY",
  string | undefined
>>;

// Each variable is read by its full property name so tests/env-surface.test.ts
// detects every variable this module consumes.
function blobEnvFromProcess(): BlobEnv {
  return {
    RAW_BLOB_BUCKET: process.env.RAW_BLOB_BUCKET,
    R2_ENDPOINT: process.env.R2_ENDPOINT,
    R2_ACCESS_KEY_ID: process.env.R2_ACCESS_KEY_ID,
    R2_SECRET_ACCESS_KEY: process.env.R2_SECRET_ACCESS_KEY,
  };
}

/**
 * Returns R2/S3 blob storage configuration when all four required variables are
 * set, or `null` otherwise. Never half-configured.
 */
export function blobConfigFromEnv(env: BlobEnv = blobEnvFromProcess()): BlobStoreConfig | null {
  const bucket = env.RAW_BLOB_BUCKET?.trim();
  const rawEndpoint = env.R2_ENDPOINT?.trim();
  const accessKeyId = env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY?.trim();
  if (!bucket || !rawEndpoint || !accessKeyId || !secretAccessKey) return null;

  let parsed: URL;
  try {
    parsed = new URL(rawEndpoint);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;

  return {
    bucket,
    endpoint: rawEndpoint.replace(/\/+$/, ""),
    accessKeyId,
    secretAccessKey,
    region: "auto",
  };
}

// ---- MIME allowlist ----------------------------------------------------------

export type MediaSourceKind = "image" | "pdf" | "audio" | "file";

export type AllowedMediaSpec = {
  kind: MediaSourceKind;
  defaultExt: string;
};

export const ALLOWED_MEDIA_MIME_TYPES: Record<string, AllowedMediaSpec> = {
  "image/png": { kind: "image", defaultExt: "png" },
  "image/jpeg": { kind: "image", defaultExt: "jpg" },
  "image/webp": { kind: "image", defaultExt: "webp" },
  "image/gif": { kind: "image", defaultExt: "gif" },
  "application/pdf": { kind: "pdf", defaultExt: "pdf" },
  "audio/mpeg": { kind: "audio", defaultExt: "mp3" },
  "audio/mp4": { kind: "audio", defaultExt: "m4a" },
  "audio/wav": { kind: "audio", defaultExt: "wav" },
  "audio/webm": { kind: "audio", defaultExt: "webm" },
  "audio/ogg": { kind: "audio", defaultExt: "ogg" },
  "text/plain": { kind: "file", defaultExt: "txt" },
  "text/markdown": { kind: "file", defaultExt: "md" },
  "text/csv": { kind: "file", defaultExt: "csv" },
  "application/json": { kind: "file", defaultExt: "json" },
};

/** Lowercase, trim, and drop optional `;charset=...` parameters. */
export function normalizeMimeType(mimeType: string): string {
  return mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

/** Return the Trove `source_kind` for an allowlisted MIME type, or `null` if refused. */
export function mediaKindForMimeType(mimeType: string): MediaSourceKind | null {
  const normalized = normalizeMimeType(mimeType);
  return ALLOWED_MEDIA_MIME_TYPES[normalized]?.kind ?? null;
}

// ---- Object keys & r2:// URIs ------------------------------------------------

const MAX_FILENAME_LENGTH = 80;
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

/**
 * Sanitize an untrusted filename into a safe single path segment:
 * alphanumeric plus `._-`, max 80 chars, never `..`, never leading dots/slashes.
 */
export function sanitizeFilename(filename: string): string {
  const base = filename.split(/[/\\]/).pop() ?? "";
  let clean = base
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[._-]+/, "")
    .replace(/-{2,}/g, "-");

  if (clean.length > MAX_FILENAME_LENGTH) {
    const dot = clean.lastIndexOf(".");
    if (dot > 0 && clean.length - dot <= 12) {
      const ext = clean.slice(dot);
      clean = `${clean.slice(0, MAX_FILENAME_LENGTH - ext.length)}${ext}`;
    } else {
      clean = clean.slice(0, MAX_FILENAME_LENGTH);
    }
  }
  clean = clean.replace(/\.+$/, "");
  return clean || "file";
}

function assertSafeKeySegment(label: string, value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\") || !SAFE_SEGMENT.test(trimmed)) {
    throw new Error(`Invalid ${label} for object key.`);
  }
  return trimmed;
}

/** Build a tenant-prefixed R2 object key: `<ownerId>/<uploadId>/<safeFilename>`. */
export function buildObjectKey(ownerId: string, uploadId: string, filename: string): string {
  const safeOwner = assertSafeKeySegment("ownerId", ownerId);
  const safeUpload = assertSafeKeySegment("uploadId", uploadId);
  const safeFile = sanitizeFilename(filename);
  return `${safeOwner}/${safeUpload}/${safeFile}`;
}

/** Verify that `objectKey` is well-formed, free of traversal, and scoped under `${ownerId}/`. */
export function isValidObjectKeyForOwner(objectKey: string, ownerId: string): boolean {
  if (!ownerId || !objectKey.startsWith(`${ownerId}/`)) return false;
  if (objectKey.includes("\\") || objectKey.includes("\0") || objectKey.includes("//")) return false;
  const segments = objectKey.split("/");
  if (segments.length < 3 || segments[0] !== ownerId) return false;
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== ".." && !segment.includes(".."));
}

/** Format a canonical storage URI: `r2://<bucket>/<key>`. */
export function formatStorageUri(bucket: string, key: string): string {
  const cleanBucket = assertSafeKeySegment("bucket", bucket);
  const cleanKey = key.replace(/^\/+/, "");
  if (!cleanKey || cleanKey.includes("..") || cleanKey.includes("\\")) {
    throw new Error("Invalid key for storage URI.");
  }
  return `r2://${cleanBucket}/${cleanKey}`;
}

/** Parse a `r2://<bucket>/<key>` URI, or return `null` if malformed/unsafe. */
export function parseStorageUri(uri: string): { bucket: string; key: string } | null {
  if (!uri.startsWith("r2://")) return null;
  const rest = uri.slice("r2://".length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  const bucket = rest.slice(0, slash);
  const key = rest.slice(slash + 1);
  if (!bucket || !key || !SAFE_SEGMENT.test(bucket)) return null;
  if (key.includes("\\") || key.includes("\0") || key.includes("//")) return null;
  const segments = key.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === ".." || segment.includes(".."))) {
    return null;
  }
  return { bucket, key };
}

// ---- AWS SigV4 (pure node:crypto) --------------------------------------------

const SERVICE = "s3";
const ALGORITHM = "AWS4-HMAC-SHA256";
const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";
const EMPTY_PAYLOAD_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const REQUEST_TIMEOUT_MS = 15_000;

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function hmac(key: string | Buffer, value: string): Buffer {
  return createHmac("sha256", key).update(value).digest();
}

function hmacHex(key: string | Buffer, value: string): string {
  return createHmac("sha256", key).update(value).digest("hex");
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function formatAmzDates(now: Date): { amzDate: string; dateStamp: string } {
  const iso = now.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  const dateStamp = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
  const timeStamp = `${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
  return { amzDate: `${dateStamp}T${timeStamp}Z`, dateStamp };
}

function signingKey(secretAccessKey: string, dateStamp: string, region: string): Buffer {
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, SERVICE);
  return hmac(kService, "aws4_request");
}

function buildCanonicalPath(endpointUrl: URL, bucket: string, key: string): string {
  const basePath = endpointUrl.pathname.replace(/\/+$/, "");
  const encodedKey = key
    .split("/")
    .map((segment) => encodeRfc3986(segment))
    .join("/");
  return `${basePath}/${encodeRfc3986(bucket)}/${encodedKey}`;
}

function canonicalQuery(params: Array<[string, string]>): string {
  return params
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
}

function canonicalHeaders(headers: Record<string, string>): { canonical: string; signed: string } {
  const entries = Object.entries(headers)
    .map(([k, v]) => [k.toLowerCase(), v.trim().replace(/\s+/g, " ")] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return {
    canonical: entries.map(([k, v]) => `${k}:${v}\n`).join(""),
    signed: entries.map(([k]) => k).join(";"),
  };
}

function presignUrl(
  config: BlobStoreConfig,
  options: {
    method: "PUT" | "GET";
    key: string;
    expiresSeconds: number;
    extraSignedHeaders?: Record<string, string>;
    now?: Date;
  },
): string {
  const endpointUrl = new URL(config.endpoint);
  const { amzDate, dateStamp } = formatAmzDates(options.now ?? new Date());
  const credentialScope = `${dateStamp}/${config.region}/${SERVICE}/aws4_request`;
  const canonicalUri = buildCanonicalPath(endpointUrl, config.bucket, options.key);

  const headersToSign: Record<string, string> = {
    host: endpointUrl.host,
    ...options.extraSignedHeaders,
  };
  const { canonical: canonHeaders, signed: signedHeaders } = canonicalHeaders(headersToSign);
  const expires = Math.max(1, Math.min(604_800, Math.floor(options.expiresSeconds)));

  const queryParams: Array<[string, string]> = [
    ["X-Amz-Algorithm", ALGORITHM],
    ["X-Amz-Credential", `${config.accessKeyId}/${credentialScope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(expires)],
    ["X-Amz-SignedHeaders", signedHeaders],
  ];
  const canonQuery = canonicalQuery(queryParams);

  const canonicalRequest = [
    options.method,
    canonicalUri,
    canonQuery,
    canonHeaders,
    signedHeaders,
    UNSIGNED_PAYLOAD,
  ].join("\n");

  const stringToSign = [
    ALGORITHM,
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const key = signingKey(config.secretAccessKey, dateStamp, config.region);
  const signature = hmacHex(key, stringToSign);
  return `${endpointUrl.origin}${canonicalUri}?${canonQuery}&X-Amz-Signature=${signature}`;
}

/** Generate a SigV4 presigned `PUT` URL binding `Content-Type` and `Content-Length`. */
export function presignPutUrl(
  config: BlobStoreConfig,
  input: {
    key: string;
    contentType: string;
    contentLength: number;
    expiresSeconds?: number;
    now?: Date;
  },
): string {
  return presignUrl(config, {
    method: "PUT",
    key: input.key,
    expiresSeconds: input.expiresSeconds ?? 600,
    extraSignedHeaders: {
      "content-type": input.contentType,
      "content-length": String(Math.max(0, Math.floor(input.contentLength))),
    },
    ...(input.now ? { now: input.now } : {}),
  });
}

/** Generate a short-lived SigV4 presigned `GET` URL for lazy asset delivery. */
export function presignGetUrl(
  config: BlobStoreConfig,
  input: {
    key: string;
    expiresSeconds?: number;
    now?: Date;
  },
): string {
  return presignUrl(config, {
    method: "GET",
    key: input.key,
    expiresSeconds: input.expiresSeconds ?? 300,
    ...(input.now ? { now: input.now } : {}),
  });
}

function signedRequestHeaders(
  config: BlobStoreConfig,
  method: "GET" | "HEAD" | "PUT" | "DELETE",
  key: string,
  now: Date = new Date(),
  options: { payloadSha256?: string; contentType?: string } = {},
): { url: string; headers: Record<string, string> } {
  const endpointUrl = new URL(config.endpoint);
  const { amzDate, dateStamp } = formatAmzDates(now);
  const credentialScope = `${dateStamp}/${config.region}/${SERVICE}/aws4_request`;
  const canonicalUri = buildCanonicalPath(endpointUrl, config.bucket, key);
  const payloadHash = options.payloadSha256 ?? EMPTY_PAYLOAD_SHA256;

  const headersToSign: Record<string, string> = {
    host: endpointUrl.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    ...(options.contentType ? { "content-type": options.contentType } : {}),
  };
  const { canonical: canonHeaders, signed: signedHeaders } = canonicalHeaders(headersToSign);

  const canonicalRequest = [
    method,
    canonicalUri,
    "",
    canonHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const stringToSign = [
    ALGORITHM,
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const signature = hmacHex(signingKey(config.secretAccessKey, dateStamp, config.region), stringToSign);
  const authorization = `${ALGORITHM} Credential=${config.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    url: `${endpointUrl.origin}${canonicalUri}`,
    headers: {
      "x-amz-date": amzDate,
      "x-amz-content-sha256": payloadHash,
      ...(options.contentType ? { "content-type": options.contentType } : {}),
      Authorization: authorization,
    },
  };
}

export type HeadObjectResult = {
  exists: boolean;
  contentLength: number | null;
  contentType: string | null;
};

/** Issue a SigV4-signed `HEAD` request to verify an uploaded object and inspect its real size. */
export async function headObject(
  config: BlobStoreConfig,
  key: string,
  options: { fetchImpl?: typeof fetch; now?: Date } = {},
): Promise<HeadObjectResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const { url, headers } = signedRequestHeaders(config, "HEAD", key, options.now);
  const response = await fetchImpl(url, {
    method: "HEAD",
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.status === 404) {
    return { exists: false, contentLength: null, contentType: null };
  }
  if (!response.ok) {
    throw new Error(`Object storage HEAD failed (${response.status})`);
  }
  const rawLength = response.headers.get("content-length");
  const parsedLength = rawLength !== null ? Number(rawLength) : NaN;
  return {
    exists: true,
    contentLength: Number.isFinite(parsedLength) && parsedLength >= 0 ? Math.floor(parsedLength) : null,
    contentType: response.headers.get("content-type"),
  };
}

/** Issue a SigV4-signed `GET` request and return raw object bytes (or `null` on 404). */
export async function getObjectBytes(
  config: BlobStoreConfig,
  key: string,
  options: { fetchImpl?: typeof fetch; now?: Date; maxBytes?: number } = {},
): Promise<Uint8Array | null> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const { url, headers } = signedRequestHeaders(config, "GET", key, options.now);
  const response = await fetchImpl(url, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`Object storage GET failed (${response.status})`);
  }
  if (options.maxBytes !== undefined) {
    const rawLength = response.headers.get("content-length");
    const parsedLength = rawLength !== null ? Number(rawLength) : NaN;
    if (Number.isFinite(parsedLength) && parsedLength > options.maxBytes) {
      throw new Error(`Object storage GET exceeds maxBytes (${options.maxBytes}).`);
    }
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (options.maxBytes !== undefined && bytes.byteLength > options.maxBytes) {
    throw new Error(`Object storage GET exceeds maxBytes (${options.maxBytes}).`);
  }
  return bytes;
}

/** Issue a SigV4-signed `PUT` request to upload raw bytes directly to object storage. */
export async function putObject(
  config: BlobStoreConfig,
  input: { key: string; bytes: Uint8Array; contentType: string },
  options: { fetchImpl?: typeof fetch; now?: Date } = {},
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const bodyBuf = Buffer.from(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength);
  const payloadSha256 = sha256Hex(bodyBuf);
  const { url, headers } = signedRequestHeaders(config, "PUT", input.key, options.now, {
    payloadSha256,
    contentType: input.contentType,
  });
  const response = await fetchImpl(url, {
    method: "PUT",
    headers,
    body: bodyBuf,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Object storage PUT failed (${response.status})`);
  }
}

/** Issue a SigV4-signed `DELETE` request (idempotent on 404). */
export async function deleteObject(
  config: BlobStoreConfig,
  key: string,
  options: { fetchImpl?: typeof fetch; now?: Date } = {},
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const { url, headers } = signedRequestHeaders(config, "DELETE", key, options.now);
  const response = await fetchImpl(url, {
    method: "DELETE",
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.ok || response.status === 404) return;
  throw new Error(`Object storage DELETE failed (${response.status})`);
}
