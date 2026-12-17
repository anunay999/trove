import { useRef, useState } from "react";
import { CheckCircle2, FileText, Plus, Tag, Trash2, Upload, X } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  formatUploadSummary,
  uploadSourceFile,
  type UploadSourceResult,
  type UploadSummary,
} from "@/lib/api";
import { buildMetadataFromPairs } from "@/lib/metadataFilter";
import { formatSpaceDisplay } from "@/lib/spaceState";

const UPLOAD_DOCUMENT_ACCEPT =
  ".pdf,.docx,.pptx,.ppt,.xlsx,.txt,.md,.csv,.json,image/*,audio/*";

type MetadataRow = {
  id: number;
  key: string;
  value: string;
};

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export type UploadDocumentModalProps = {
  open: boolean;
  onClose: () => void;
  /**
   * Explicit `X-Trove-Space` override (`<org>/<graph>`).
   * Pass `null` when authenticated with a pinned key or default space;
   * pass `undefined` to inherit the active space from `spaceState`.
   */
  targetSpace?: string | null;
  /** Optional display label for the target space (e.g. pinned `<org>/<graph>`). */
  targetLabel?: string | null;
  /** Called immediately after upload succeeds so callers can refresh stats/graph/org counts. */
  onUploaded?: (result: UploadSourceResult) => void;
};

export function UploadDocumentModal({
  open,
  onClose,
  targetSpace,
  targetLabel,
  onUploaded,
}: UploadDocumentModalProps) {
  const displayTarget = targetLabel ?? targetSpace ?? null;

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto border border-border/80 bg-card p-6 text-foreground shadow-xl sm:max-w-lg">
        <DialogHeader className="gap-1.5 pr-6">
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle className="font-display text-[17px] font-medium tracking-[-0.02em]">
              Upload document
            </DialogTitle>
            {displayTarget ? (
              <span className="rounded-md border border-[var(--cta-bg)]/35 bg-[var(--cta-bg)]/10 px-2 py-0.5 font-mono text-[11px] text-[var(--cta-bg)]">
                {formatSpaceDisplay(displayTarget)}
              </span>
            ) : null}
          </div>
          <DialogDescription className="text-[12.5px] leading-relaxed text-muted-foreground">
            Extract text from PDF, DOCX, PPTX, PPT, XLSX, TXT, MD, images, or audio directly into
            your Trove memory with optional metadata tags.
          </DialogDescription>
        </DialogHeader>

        {open ? (
          <UploadDocumentForm
            targetSpace={targetSpace}
            onClose={onClose}
            onUploaded={onUploaded}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function UploadDocumentForm({
  targetSpace,
  onClose,
  onUploaded,
}: {
  targetSpace?: string | null;
  onClose: () => void;
  onUploaded?: (result: UploadSourceResult) => void;
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const nextRowIdRef = useRef(2);
  const [file, setFile] = useState<File | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [title, setTitle] = useState("");
  const [uri, setUri] = useState("");
  const [metadataRows, setMetadataRows] = useState<MetadataRow[]>([
    { id: 1, key: "", value: "" },
  ]);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState<UploadSummary | null>(null);

  const pickFile = (candidate: File | null) => {
    setFile(candidate);
    setError(null);
    if (candidate) setSummary(null);
  };

  const addMetadataRow = () => {
    const id = nextRowIdRef.current;
    nextRowIdRef.current += 1;
    setMetadataRows((current) => [...current, { id, key: "", value: "" }]);
  };

  const updateMetadataRow = (id: number, field: "key" | "value", value: string) => {
    setMetadataRows((current) =>
      current.map((row) => (row.id === id ? { ...row, [field]: value } : row)),
    );
  };

  const removeMetadataRow = (id: number) => {
    setMetadataRows((current) => {
      const next = current.filter((row) => row.id !== id);
      return next.length > 0 ? next : [{ id: nextRowIdRef.current++, key: "", value: "" }];
    });
  };

  const resetForAnother = () => {
    setFile(null);
    setTitle("");
    setUri("");
    setMetadataRows([{ id: nextRowIdRef.current++, key: "", value: "" }]);
    setError(null);
    setSummary(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!file || uploading) return;

    setUploading(true);
    setError(null);
    try {
      const metadata = buildMetadataFromPairs(metadataRows);
      const result = await uploadSourceFile(
        file,
        {
          ...(title.trim() ? { title: title.trim() } : {}),
          ...(uri.trim() ? { uri: uri.trim() } : {}),
          ...(metadata ? { metadata } : {}),
        },
        targetSpace,
      );
      setSummary(formatUploadSummary(result));
      onUploaded?.(result);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Upload failed.");
    } finally {
      setUploading(false);
    }
  };

  return (
    <form onSubmit={(event) => void handleSubmit(event)} className="flex flex-col gap-4">
      {summary ? (
        <div
          role="status"
          className="rounded-lg border border-[var(--cta-bg)]/40 bg-[var(--cta-bg)]/10 p-3.5 text-[13px] text-foreground"
        >
          <div className="flex items-start gap-2.5">
            <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-[var(--cta-bg)]" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="leading-snug">
                Uploaded <strong>{summary.title}</strong> — extracted{" "}
                <span className="font-mono tabular-nums">{summary.chars.toLocaleString()}</span>{" "}
                chars into <span className="font-mono tabular-nums">{summary.units}</span> text{" "}
                {summary.units === 1 ? "unit" : "units"}
                {summary.detail ? (
                  <span className="text-muted-foreground"> ({summary.detail})</span>
                ) : null}
                .
              </p>
            </div>
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              onClick={resetForAnother}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border bg-background px-3 text-[12px] font-medium text-foreground transition-colors hover:border-foreground/30"
            >
              <Upload className="size-3.5" aria-hidden />
              Upload another
            </button>
            <button
              type="button"
              onClick={onClose}
              className="inline-flex h-8 items-center rounded-md bg-[var(--cta-bg)] px-3.5 text-[12px] font-semibold text-[var(--cta-fg)] transition-opacity hover:opacity-90"
            >
              Done
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* File picker / dropzone */}
          <div>
            <input
              ref={fileInputRef}
              type="file"
              accept={UPLOAD_DOCUMENT_ACCEPT}
              className="hidden"
              onChange={(event) => {
                const chosen = event.target.files?.[0] ?? null;
                pickFile(chosen);
              }}
            />
            {file ? (
              <div className="flex items-center justify-between gap-3 rounded-lg border border-border/80 bg-background/70 px-3.5 py-2.5">
                <div className="flex min-w-0 items-center gap-2.5">
                  <FileText className="size-4 shrink-0 text-[var(--cta-bg)]" aria-hidden />
                  <div className="min-w-0">
                    <p className="truncate text-[13px] font-medium text-foreground">{file.name}</p>
                    <p className="font-mono text-[11px] text-muted-foreground">
                      {formatFileSize(file.size)}
                      {file.type ? ` · ${file.type}` : ""}
                    </p>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    disabled={uploading}
                    onClick={() => fileInputRef.current?.click()}
                    className="h-7 rounded-md border px-2 text-[11.5px] text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
                  >
                    Change
                  </button>
                  <button
                    type="button"
                    disabled={uploading}
                    aria-label="Remove selected file"
                    onClick={() => {
                      pickFile(null);
                      if (fileInputRef.current) fileInputRef.current.value = "";
                    }}
                    className="flex size-7 items-center justify-center rounded-md border text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
                  >
                    <X className="size-3.5" aria-hidden />
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                onDragOver={(event) => {
                  event.preventDefault();
                  setDragActive(true);
                }}
                onDragLeave={() => setDragActive(false)}
                onDrop={(event) => {
                  event.preventDefault();
                  setDragActive(false);
                  const dropped = event.dataTransfer.files?.[0] ?? null;
                  pickFile(dropped);
                }}
                className={`flex w-full flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed px-4 py-6 text-center transition-colors ${
                  dragActive
                    ? "border-[var(--cta-bg)] bg-[var(--cta-bg)]/10"
                    : "border-border/80 bg-background/50 hover:border-foreground/35 hover:bg-background/80"
                }`}
              >
                <Upload className="size-5 text-muted-foreground" aria-hidden />
                <span className="text-[13px] font-medium text-foreground">
                  Choose a file or drop it here
                </span>
                <span className="font-mono text-[11px] text-muted-foreground">
                  PDF, DOCX, PPTX, PPT, XLSX, TXT, MD, images, audio · max 15 MB
                </span>
              </button>
            )}
          </div>

          {/* Optional title & URI */}
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1">
              <span className="font-mono text-[10.5px] uppercase tracking-[0.06em] text-muted-foreground">
                Title (optional)
              </span>
              <input
                type="text"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder={file ? file.name : "Defaults to filename"}
                disabled={uploading}
                className="h-8 rounded-md border bg-background px-2.5 text-[12.5px] outline-none placeholder:text-muted-foreground focus:border-ring disabled:opacity-50"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="font-mono text-[10.5px] uppercase tracking-[0.06em] text-muted-foreground">
                URI (optional)
              </span>
              <input
                type="text"
                value={uri}
                onChange={(event) => setUri(event.target.value)}
                placeholder="https://… or doc://…"
                disabled={uploading}
                className="h-8 rounded-md border bg-background px-2.5 font-mono text-[12px] outline-none placeholder:text-muted-foreground focus:border-ring disabled:opacity-50"
              />
            </label>
          </div>

          {/* Optional Metadata tags */}
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-mono text-[10.5px] uppercase tracking-[0.06em] text-muted-foreground">
                <Tag className="size-3" aria-hidden />
                Metadata tags (optional)
              </span>
              <button
                type="button"
                disabled={uploading}
                onClick={addMetadataRow}
                className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11.5px] font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-50"
              >
                <Plus className="size-3" aria-hidden />
                Add tag
              </button>
            </div>
            <div className="flex flex-col gap-1.5">
              {metadataRows.map((row, index) => (
                <div key={row.id} className="flex items-center gap-2">
                  <input
                    type="text"
                    value={row.key}
                    onChange={(event) => updateMetadataRow(row.id, "key", event.target.value)}
                    placeholder={index === 0 ? "project" : "key"}
                    aria-label={`Metadata key ${index + 1}`}
                    disabled={uploading}
                    className="h-8 min-w-0 flex-1 rounded-md border bg-background px-2.5 font-mono text-[12px] outline-none placeholder:text-muted-foreground focus:border-ring disabled:opacity-50"
                  />
                  <span className="font-mono text-xs text-muted-foreground" aria-hidden>
                    =
                  </span>
                  <input
                    type="text"
                    value={row.value}
                    onChange={(event) => updateMetadataRow(row.id, "value", event.target.value)}
                    placeholder={index === 0 ? "billing" : "value"}
                    aria-label={`Metadata value ${index + 1}`}
                    disabled={uploading}
                    className="h-8 min-w-0 flex-1 rounded-md border bg-background px-2.5 font-mono text-[12px] outline-none placeholder:text-muted-foreground focus:border-ring disabled:opacity-50"
                  />
                  <button
                    type="button"
                    disabled={uploading}
                    onClick={() => removeMetadataRow(row.id)}
                    aria-label={`Remove metadata tag ${index + 1}`}
                    className="flex size-8 shrink-0 items-center justify-center rounded-md border text-muted-foreground transition-colors hover:border-destructive/50 hover:text-destructive disabled:opacity-50"
                  >
                    <Trash2 className="size-3.5" aria-hidden />
                  </button>
                </div>
              ))}
            </div>
            <p className="text-[11px] text-muted-foreground">
              Booleans, numbers, and JSON arrays/objects are auto-typed (e.g.{" "}
              <code className="font-mono">env=prod</code>,{" "}
              <code className="font-mono">priority=1</code>).
            </p>
          </div>

          {error ? (
            <p
              role="alert"
              className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-[12.5px] text-destructive"
            >
              {error}
            </p>
          ) : null}

          <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-3">
            <button
              type="button"
              disabled={uploading}
              onClick={onClose}
              className="h-8 rounded-md border px-3 text-[12.5px] text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!file || uploading}
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--cta-bg)] px-3.5 text-[12.5px] font-semibold text-[var(--cta-fg)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Upload className="size-3.5" aria-hidden />
              {uploading ? "Uploading…" : "Upload"}
            </button>
          </div>
        </>
      )}
    </form>
  );
}
