/**
 * Multimodal Layer 1 evidence: upload validation, searchable-text extraction
 * (caller text -> document extraction -> optional vision completion -> caption -> structured metadata),
 * and the Team Space secret-scan guard.
 */

import { z } from "zod";
import { ALLOWED_MEDIA_MIME_TYPES, normalizeMimeType } from "./blobStore.js";
import { SPACE_RULES, writeSpaceSchema, type SourceKind } from "./contracts.js";
import {
  DEFAULT_MAX_EXTRACTED_CHARS,
  DOCUMENT_MIME_BY_FORMAT,
  DOCUMENT_MIME_TYPES,
  detectDocumentFormat,
  extractDocumentText,
  type DocumentExtractionResult,
} from "./documentExtract.js";
import type { GraphOperationContext } from "./graphCore.js";
import { defaultUtilityModel, llmFetch, resolveLlmProvider, type LlmProvider } from "./llmProvider.js";
import { describeSecrets, findSecrets, TeamSpaceError, writableTeamId } from "./spaces.js";

const VISION_TIMEOUT_MS = 20_000;
const MAX_EXTRACTED_CHARS = 32_000;

export const ALLOWED_UPLOAD_MIMES: ReadonlySet<string> = new Set([
  ...Object.keys(ALLOWED_MEDIA_MIME_TYPES),
  ...DOCUMENT_MIME_TYPES,
]);

/**
 * Normalize an incoming upload MIME type, falling back to filename extension
 * detection via `detectDocumentFormat` when the MIME type is missing or generic
 * (e.g. `application/octet-stream`, `application/zip`).
 */
export function normalizeUploadMime(mimeType: string | undefined, filename?: string): string {
  const cleaned = mimeType ? normalizeMimeType(mimeType) : "";
  const detected = detectDocumentFormat({ filename, mimeType: cleaned || undefined });
  if (detected) {
    return detected.mimeType;
  }
  return cleaned;
}

/**
 * Resolve the Trove `SourceKind` for an allowlisted upload MIME type (and
 * optional filename for generic MIME fallback), or `null` if unsupported.
 */
export function sourceKindForMime(mimeType: string, filename?: string): SourceKind | null {
  const normalized = normalizeUploadMime(mimeType, filename);
  if (!normalized || !ALLOWED_UPLOAD_MIMES.has(normalized)) {
    return null;
  }
  if (normalized === DOCUMENT_MIME_BY_FORMAT.md || normalized === "text/x-markdown") {
    return "markdown_page";
  }
  if (normalized === DOCUMENT_MIME_BY_FORMAT.pdf) {
    return "pdf";
  }
  if (
    normalized === DOCUMENT_MIME_BY_FORMAT.docx
    || normalized === DOCUMENT_MIME_BY_FORMAT.pptx
    || normalized === DOCUMENT_MIME_BY_FORMAT.ppt
    || normalized === DOCUMENT_MIME_BY_FORMAT.xlsx
    || normalized === DOCUMENT_MIME_BY_FORMAT.txt
  ) {
    return "file";
  }
  return ALLOWED_MEDIA_MIME_TYPES[normalized]?.kind ?? null;
}

export const uploadUrlInputSchema = z.object({
  title: z.string().trim().min(1).max(300),
  filename: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().min(1).max(128),
  byteSize: z.number().int().positive(),
  space: writeSpaceSchema.optional(),
});

export const finalizeSourceInputSchema = z.object({
  objectKey: z.string().trim().min(1).max(512),
  title: z.string().trim().min(1).max(300),
  filename: z.string().trim().min(1).max(255).optional(),
  mimeType: z.string().trim().min(1).max(128),
  contentText: z.string().trim().min(1).optional(),
  caption: z.string().trim().min(1).max(4000).optional(),
  space: writeSpaceSchema.optional(),
  uri: z.string().trim().min(1).optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
});

export type UploadUrlInput = z.infer<typeof uploadUrlInputSchema>;
export type FinalizeSourceInput = z.infer<typeof finalizeSourceInputSchema>;

/**
 * Resolve the effective filename to record on a finalized binary source:
 * explicit `metadata.filename` wins when already specified; otherwise falls back
 * to explicit `input.filename`, then the trailing segment of `objectKey`
 * (`<ownerId>/<uploadId>/<filename>`).
 */
export function resolveFinalizeFilename(input: {
  objectKey: string;
  filename?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
}): string | undefined {
  const existing = input.metadata?.filename;
  if (typeof existing === "string" && existing.trim().length > 0) {
    return existing;
  }
  const explicit = input.filename?.trim();
  if (explicit) return explicit;
  const trailing = input.objectKey.split("/").filter(Boolean).at(-1)?.trim();
  return trailing || undefined;
}

/**
 * Resolve which owner prefix a staged R2 upload belongs to, enforcing team-space
 * selection rules up front so a caller learns about `space_required` or `no_team`
 * before uploading bytes to R2.
 */
export function resolveUploadOwnerId(
  context: GraphOperationContext | undefined,
  space: "mine" | "team" | undefined,
): string {
  const team = writableTeamId(context);
  if (!space && team) {
    throw new TeamSpaceError("space_required", `Choose where this goes and call again with space. ${SPACE_RULES}`);
  }
  if (space === "team") {
    if (!team) {
      throw new TeamSpaceError(
        "no_team",
        'No team is active, so there is no team space to write to. Switch to a team in the dashboard, or write with space: "mine".',
      );
    }
    return team;
  }
  return context?.ownerId ?? "local";
}

/**
 * Team Safety Guard: refuse binary media targeted at a shared team space whenever
 * its extracted text (or title) contains a likely credential or secret. Callers
 * must delete the staged R2 object on rejection so leaked media never lingers.
 */
export function assertNoSecretsInTeamMedia(
  space: "mine" | "team" | undefined,
  title: string,
  searchableText: string,
): void {
  if (space !== "team") return;
  const secrets = findSecrets(`${title}\n${searchableText}`);
  if (secrets.length > 0) {
    throw new TeamSpaceError(
      "secret_in_media",
      `Not saved to team space: uploaded media appears to contain a secret (${describeSecrets(secrets)}). `
      + "Redact the credential before sharing, or keep it out of Trove.",
    );
  }
}

export type MediaExtractionSource = "caller" | "document" | "vision" | "caption" | "metadata";

export type ExtractedMediaText = {
  text: string;
  extraction: MediaExtractionSource;
  document?: Omit<DocumentExtractionResult, "text"> | undefined;
};

type VisionCompleter = (
  provider: LlmProvider,
  signedGetUrl: string,
  title: string,
) => Promise<string | null>;

async function defaultVisionComplete(
  provider: LlmProvider,
  signedGetUrl: string,
  title: string,
): Promise<string | null> {
  const model = defaultUtilityModel(provider);
  const response = await llmFetch(provider, {
    label: "media-vision",
    model,
    timeoutMs: VISION_TIMEOUT_MS,
    body: {
      temperature: 0,
      max_tokens: 1000,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text:
                `Transcribe any visible text, error messages, commands, numbers, labels, or diagram structure in this image `
                + `titled "${title}" so it can be indexed for search. Be factual and concise; do not invent details not shown.`,
            },
            {
              type: "image_url",
              image_url: { url: signedGetUrl },
            },
          ],
        },
      ],
    },
  });
  const body = (await response.json()) as {
    choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> } }>;
  };
  const content = body.choices?.[0]?.message?.content;
  if (typeof content === "string") {
    const trimmed = content.trim();
    return trimmed ? trimmed.slice(0, MAX_EXTRACTED_CHARS) : null;
  }
  if (Array.isArray(content)) {
    const joined = content
      .map((part) => (typeof part.text === "string" ? part.text : ""))
      .join("\n")
      .trim();
    return joined ? joined.slice(0, MAX_EXTRACTED_CHARS) : null;
  }
  return null;
}

/**
 * Produce searchable Layer 1 text for a multimodal attachment so `text_unit`s and
 * full-text search always work:
 *   1. Caller-supplied `contentText` wins verbatim;
 *   2. Else when `bytes` are provided for a supported document format
 *      (`.pdf`, `.docx`, `.pptx`, `.ppt`, `.xlsx`, `.txt`, `.md`), extracts
 *      structured document text via `extractDocumentText()`, failing open on
 *      corrupt/empty files;
 *   3. Else for `image/*`, attempts a vision completion against a short-lived signed GET URL
 *      when an LLM provider is configured, failing open on any provider/model error;
 *   4. Else uses `caption` if present;
 *   5. Else emits a structured filename/MIME/size summary.
 */
export async function extractMediaText(
  input: {
    title: string;
    mimeType: string;
    byteSize: number;
    objectKey: string;
    filename?: string | undefined;
    bytes?: Uint8Array | undefined;
    contentText?: string | undefined;
    caption?: string | undefined;
    signedGetUrl?: string | undefined;
  },
  options: {
    provider?: LlmProvider | null | undefined;
    visionComplete?: VisionCompleter | undefined;
    maxChars?: number | undefined;
  } = {},
): Promise<ExtractedMediaText> {
  const callerText = input.contentText?.trim();
  if (callerText) {
    return { text: callerText, extraction: "caller" };
  }

  const caption = input.caption?.trim();
  const filename = input.filename?.trim() || input.objectKey.split("/").pop() || input.objectKey;

  if (input.bytes && input.bytes.byteLength > 0) {
    const detected = detectDocumentFormat({ filename, mimeType: input.mimeType });
    if (detected) {
      try {
        const extracted = await extractDocumentText(input.bytes, {
          filename,
          mimeType: input.mimeType,
          maxChars: options.maxChars ?? DEFAULT_MAX_EXTRACTED_CHARS,
        });
        const trimmed = extracted.text.trim();
        if (trimmed.length > 0) {
          const combined = caption ? `${caption}\n\n${trimmed}` : trimmed;
          const documentMeta: Omit<DocumentExtractionResult, "text"> = {
            format: extracted.format,
            mimeType: extracted.mimeType,
            method: extracted.method,
            ...(extracted.pageCount !== undefined ? { pageCount: extracted.pageCount } : {}),
            ...(extracted.slideCount !== undefined ? { slideCount: extracted.slideCount } : {}),
            ...(extracted.sheetCount !== undefined ? { sheetCount: extracted.sheetCount } : {}),
          };
          return { text: combined, extraction: "document", document: documentMeta };
        }
      } catch {
        // Fail open: corrupt/password-protected documents fall back to caption/metadata.
      }
    }
  }

  const normalizedMime = normalizeUploadMime(input.mimeType, filename) || input.mimeType;
  const provider = options.provider === undefined ? resolveLlmProvider() : options.provider;
  if (normalizedMime.startsWith("image/") && input.signedGetUrl && provider) {
    try {
      const completer = options.visionComplete ?? defaultVisionComplete;
      const visionText = await completer(provider, input.signedGetUrl, input.title);
      if (visionText && visionText.trim().length > 0) {
        const combined = caption ? `${caption}\n\n${visionText.trim()}` : visionText.trim();
        return { text: combined, extraction: "vision" };
      }
    } catch {
      // Fail open: non-vision models, gateway blocks, or timeouts fall back to caption/metadata.
    }
  }

  if (caption) {
    return {
      text: `${input.title}\n\n${caption}\n\n[Attachment: ${filename}, ${input.mimeType}, ${input.byteSize} bytes]`,
      extraction: "caption",
    };
  }

  return {
    text: `${input.title}\n\nBinary attachment (${filename}, ${input.mimeType}, ${input.byteSize} bytes).`,
    extraction: "metadata",
  };
}
