import type { ThreadEventInput, ThreadEventRole } from "./threadStore.js";

/**
 * Pure TypeScript receiver/parser for OpenTelemetry OTLP/HTTP JSON trace
 * payloads (`ExportTraceServiceRequest`) conforming to the OpenTelemetry
 * GenAI Semantic Conventions (`gen_ai.*`).
 *
 * Converts `resourceSpans[].scopeSpans[].spans[]` into owner/session-grouped
 * `ThreadEventInput[]` batches ready for `ThreadStore.appendEvents()` with
 * exact nanosecond-to-ISO `occurredAt` timestamps and zero loss of provenance.
 */

export type OtlpAnyValue = {
  stringValue?: string;
  intValue?: string | number;
  doubleValue?: number;
  boolValue?: boolean;
  bytesValue?: string;
  arrayValue?: { values?: OtlpAnyValue[] };
  kvlistValue?: { values?: OtlpKeyValue[] };
};

export type OtlpKeyValue = {
  key: string;
  value?: OtlpAnyValue;
};

export type OtlpSpanEvent = {
  timeUnixNano?: string | number;
  name?: string;
  attributes?: OtlpKeyValue[] | Record<string, unknown>;
};

export type OtlpSpan = {
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  name?: string;
  startTimeUnixNano?: string | number;
  endTimeUnixNano?: string | number;
  attributes?: OtlpKeyValue[] | Record<string, unknown>;
  events?: OtlpSpanEvent[];
};

export type OtlpScopeSpans = {
  scope?: { name?: string; version?: string };
  spans?: OtlpSpan[];
};

export type OtlpResourceSpans = {
  resource?: {
    attributes?: OtlpKeyValue[] | Record<string, unknown>;
  };
  scopeSpans?: OtlpScopeSpans[];
  /** Legacy OTLP v0.x field name tolerated fail-open. */
  instrumentationLibrarySpans?: OtlpScopeSpans[];
};

export type OtlpExportTraceServiceRequest = {
  resourceSpans?: OtlpResourceSpans[];
};

export type OtlpTraceBatch = {
  sessionId: string;
  namespace?: string;
  events: ThreadEventInput[];
};

export type OtlpParseResult = {
  batches: OtlpTraceBatch[];
  skippedSpans: number;
};

const EVENT_ROLE_BY_NAME: Record<string, ThreadEventRole> = {
  "gen_ai.user.message": "user",
  "gen_ai.assistant.message": "assistant",
  "gen_ai.system.message": "system",
  "gen_ai.tool.message": "tool",
  "gen_ai.content.prompt": "user",
  "gen_ai.content.completion": "assistant",
  "gen_ai.choice": "assistant",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Decode an OTLP `AnyValue` envelope (or plain JS fallback) into a JS value. */
export function decodeOtlpAnyValue(raw: unknown): unknown {
  if (raw === null || raw === undefined) return undefined;
  if (!isRecord(raw)) return raw;

  if (typeof raw.stringValue === "string") return raw.stringValue;
  if (typeof raw.boolValue === "boolean") return raw.boolValue;
  if (typeof raw.doubleValue === "number") return raw.doubleValue;
  if (raw.intValue !== undefined) {
    if (typeof raw.intValue === "number") return raw.intValue;
    if (typeof raw.intValue === "string") {
      const asNum = Number(raw.intValue);
      return Number.isSafeInteger(asNum) ? asNum : raw.intValue;
    }
  }
  if (typeof raw.bytesValue === "string") return raw.bytesValue;
  if (isRecord(raw.arrayValue) && Array.isArray(raw.arrayValue.values)) {
    return raw.arrayValue.values.map((entry) => decodeOtlpAnyValue(entry));
  }
  if (isRecord(raw.kvlistValue) && Array.isArray(raw.kvlistValue.values)) {
    const map: Record<string, unknown> = {};
    for (const item of raw.kvlistValue.values) {
      if (isRecord(item) && typeof item.key === "string") {
        map[item.key] = decodeOtlpAnyValue(item.value);
      }
    }
    return map;
  }
  return raw;
}

/** Decode OTLP `KeyValue[]` attributes (or plain object) into a flat map. */
export function decodeOtlpAttributes(raw: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!isRecord(entry) || typeof entry.key !== "string") continue;
      const decoded = decodeOtlpAnyValue(entry.value);
      if (decoded !== undefined) out[entry.key] = decoded;
    }
    return out;
  }
  if (isRecord(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (value !== undefined) out[key] = decodeOtlpAnyValue(value);
    }
  }
  return out;
}

/**
 * Convert an OTLP Unix nanosecond timestamp (`string | number`) to an exact ISO
 * 8601 UTC string using `BigInt` arithmetic to avoid IEEE-754 precision loss.
 */
export function unixNanoToIso(raw: unknown): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (/^\d+$/.test(trimmed)) {
      try {
        const val = BigInt(trimmed);
        if (val <= 0n) return undefined;
        let ms: number;
        if (val >= 1_000_000_000_000_000n) {
          ms = Number(val / 1_000_000n);
        } else if (val >= 1_000_000_000_000n) {
          ms = Number(val);
        } else {
          ms = Number(val) * 1000;
        }
        const date = new Date(ms);
        return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
      } catch {
        return undefined;
      }
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
  }
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    let ms: number;
    if (raw >= 1e15) {
      ms = Math.floor(raw / 1e6);
    } else if (raw >= 1e12) {
      ms = Math.floor(raw);
    } else {
      ms = Math.floor(raw * 1000);
    }
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  return undefined;
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

function normalizeRole(raw: unknown, fallback: ThreadEventRole): ThreadEventRole {
  if (typeof raw !== "string") return fallback;
  const lower = raw.trim().toLowerCase();
  if (lower === "user" || lower === "human") return "user";
  if (lower === "assistant" || lower === "model" || lower === "ai") return "assistant";
  if (lower === "system" || lower === "developer") return "system";
  if (lower === "tool" || lower === "function") return "tool";
  return fallback;
}

function stringifyPayload(value: unknown, maxLen = 4000): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen)}…` : trimmed;
  }
  try {
    const serialized = JSON.stringify(value);
    return serialized.length > maxLen ? `${serialized.slice(0, maxLen)}…` : serialized;
  } catch {
    return String(value).slice(0, maxLen);
  }
}

function extractNamespace(
  spanAttrs: Record<string, unknown>,
  resourceAttrs: Record<string, unknown>,
): string | undefined {
  const direct = firstNonEmptyString(
    spanAttrs["trove.space"],
    spanAttrs["trove.namespace"],
    resourceAttrs["trove.space"],
    resourceAttrs["trove.namespace"],
  );
  if (direct) return direct;

  const tenant = firstNonEmptyString(
    spanAttrs["trove.tenant"],
    spanAttrs["tenant.id"],
    spanAttrs.tenant,
    resourceAttrs["trove.tenant"],
    resourceAttrs["tenant.id"],
    resourceAttrs.tenant,
  );
  const product = firstNonEmptyString(
    spanAttrs["trove.product"],
    spanAttrs["product.id"],
    spanAttrs.product,
    resourceAttrs["trove.product"],
    resourceAttrs["product.id"],
    resourceAttrs.product,
  );
  const user = firstNonEmptyString(
    spanAttrs["trove.user"],
    spanAttrs["enduser.id"],
    spanAttrs["user.id"],
    spanAttrs.user,
    resourceAttrs["trove.user"],
    resourceAttrs["enduser.id"],
    resourceAttrs["user.id"],
    resourceAttrs.user,
  );

  const segments = [tenant, product, user].filter((seg): seg is string => Boolean(seg));
  if (segments.length >= 2) {
    return `/${segments.join("/")}/`;
  }
  return undefined;
}

function parseJsonMaybe(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function extractPartsFromMessage(
  entry: Record<string, unknown>,
  defaultRole: ThreadEventRole,
  occurredAt: string,
  baseMeta: Record<string, unknown>,
  actorId: string | undefined,
): ThreadEventInput[] {
  const role = normalizeRole(entry.role, defaultRole);
  const events: ThreadEventInput[] = [];
  const textFragments: string[] = [];

  // 1. Direct string content / text / body / message
  if (typeof entry.content === "string" && entry.content.trim()) {
    textFragments.push(entry.content.trim());
  } else if (Array.isArray(entry.content)) {
    for (const part of entry.content) {
      if (typeof part === "string" && part.trim()) {
        textFragments.push(part.trim());
      } else if (isRecord(part)) {
        const text = firstNonEmptyString(part.text, part.content);
        if (text) textFragments.push(text);
      }
    }
  } else if (isRecord(entry.message) && typeof entry.message.content === "string" && entry.message.content.trim()) {
    textFragments.push(entry.message.content.trim());
  } else {
    const fallbackText = firstNonEmptyString(entry.text, entry.body);
    if (fallbackText) textFragments.push(fallbackText);
  }

  // 2. OTel GenAI v0.1.0 `parts[]` array (`text`, `tool_call`, `tool_call_response`)
  if (Array.isArray(entry.parts)) {
    for (const part of entry.parts) {
      if (!isRecord(part)) continue;
      const partType = typeof part.type === "string" ? part.type.toLowerCase() : "";
      if (partType === "text" || (!partType && typeof part.content === "string")) {
        const text = firstNonEmptyString(part.content, part.text);
        if (text) textFragments.push(text);
      } else if (partType === "tool_call") {
        const toolName = firstNonEmptyString(part.name, part.tool_name);
        const args = stringifyPayload(part.arguments);
        const content = toolName
          ? `Tool call ${toolName}${args ? `(${args})` : "()"}`
          : args;
        if (content) {
          events.push({
            role: "tool",
            content,
            occurredAt,
            ...(actorId ? { actorId } : {}),
            ...(toolName ? { toolName } : {}),
            metadata: {
              ...baseMeta,
              otelPartType: "tool_call",
              ...(part.id !== undefined ? { toolCallId: String(part.id) } : {}),
            },
          });
        }
      } else if (partType === "tool_call_response" || partType === "tool_result") {
        const toolName = firstNonEmptyString(part.name, part.tool_name, entry.name);
        const resultStr = stringifyPayload(part.response ?? part.result ?? part.content);
        const content = toolName
          ? `Tool ${toolName} result: ${resultStr}`
          : resultStr;
        if (content) {
          events.push({
            role: "tool",
            content,
            occurredAt,
            ...(actorId ? { actorId } : {}),
            ...(toolName ? { toolName } : {}),
            metadata: {
              ...baseMeta,
              otelPartType: "tool_call_response",
              ...(part.id !== undefined ? { toolCallId: String(part.id) } : {}),
            },
          });
        }
      }
    }
  }

  // 3. OpenAI-style `tool_calls[]` on assistant messages
  if (Array.isArray(entry.tool_calls)) {
    for (const call of entry.tool_calls) {
      if (!isRecord(call)) continue;
      const fn = isRecord(call.function) ? call.function : call;
      const toolName = firstNonEmptyString(fn.name, call.name);
      const args = stringifyPayload(fn.arguments ?? call.arguments);
      const content = toolName ? `Tool call ${toolName}${args ? `(${args})` : "()"}` : args;
      if (content) {
        events.push({
          role: "tool",
          content,
          occurredAt,
          ...(actorId ? { actorId } : {}),
          ...(toolName ? { toolName } : {}),
          metadata: {
            ...baseMeta,
            otelPartType: "tool_call",
            ...(call.id !== undefined ? { toolCallId: String(call.id) } : {}),
          },
        });
      }
    }
  }

  const combinedText = textFragments.join("\n").trim();
  const explicitToolName = firstNonEmptyString(entry.tool_name, entry.toolName, role === "tool" ? entry.name : undefined);

  if (combinedText) {
    events.unshift({
      role,
      content: combinedText,
      occurredAt,
      ...(actorId ? { actorId } : {}),
      ...(explicitToolName ? { toolName: explicitToolName } : {}),
      metadata: {
        ...baseMeta,
        ...(entry.tool_call_id !== undefined ? { toolCallId: String(entry.tool_call_id) } : {}),
      },
    });
  }

  return events;
}

function extractMessagesFromAttribute(
  raw: unknown,
  defaultRole: ThreadEventRole,
  occurredAt: string,
  baseMeta: Record<string, unknown>,
  actorId: string | undefined,
): ThreadEventInput[] {
  const parsed = parseJsonMaybe(raw);
  if (typeof parsed === "string") {
    const trimmed = parsed.trim();
    if (!trimmed) return [];
    return [
      {
        role: defaultRole,
        content: trimmed,
        occurredAt,
        ...(actorId ? { actorId } : {}),
        metadata: { ...baseMeta },
      },
    ];
  }

  const list = Array.isArray(parsed) ? parsed : isRecord(parsed) ? [parsed] : [];
  const out: ThreadEventInput[] = [];
  for (const item of list) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed) {
        out.push({
          role: defaultRole,
          content: trimmed,
          occurredAt,
          ...(actorId ? { actorId } : {}),
          metadata: { ...baseMeta },
        });
      }
    } else if (isRecord(item)) {
      out.push(...extractPartsFromMessage(item, defaultRole, occurredAt, baseMeta, actorId));
    }
  }
  return out;
}

function extractToolExecutionFromSpan(
  spanAttrs: Record<string, unknown>,
  occurredAt: string,
  baseMeta: Record<string, unknown>,
  actorId: string | undefined,
): ThreadEventInput | null {
  const operationName = firstNonEmptyString(spanAttrs["gen_ai.operation.name"]);
  const toolName = firstNonEmptyString(spanAttrs["gen_ai.tool.name"]);
  const isExecuteTool = operationName === "execute_tool" || Boolean(toolName);
  if (!isExecuteTool || !toolName) return null;

  const argsRaw = spanAttrs["gen_ai.tool.call.arguments"] ?? spanAttrs["gen_ai.tool.arguments"];
  const resultRaw =
    spanAttrs["gen_ai.tool.call.result"] ??
    spanAttrs["gen_ai.tool.result"] ??
    spanAttrs["gen_ai.tool.output"];
  const callId = firstNonEmptyString(spanAttrs["gen_ai.tool.call.id"]);

  const argsStr = stringifyPayload(argsRaw, 2000);
  const resultStr = stringifyPayload(resultRaw, 2000);

  let content: string;
  if (argsStr && resultStr) {
    content = `Tool ${toolName}(${argsStr}) => ${resultStr}`;
  } else if (argsStr) {
    content = `Tool ${toolName}(${argsStr})`;
  } else if (resultStr) {
    content = `Tool ${toolName} => ${resultStr}`;
  } else if (operationName === "execute_tool") {
    content = `Executed tool ${toolName}`;
  } else {
    return null;
  }

  return {
    role: "tool",
    content,
    toolName,
    occurredAt,
    ...(actorId ? { actorId } : {}),
    metadata: {
      ...baseMeta,
      otelOperation: operationName ?? "execute_tool",
      ...(callId ? { toolCallId: callId } : {}),
      ...(argsRaw !== undefined ? { toolArguments: argsRaw } : {}),
      ...(resultRaw !== undefined ? { toolResult: resultRaw } : {}),
    },
  };
}

function extractFromSpanEvents(
  events: OtlpSpanEvent[] | undefined,
  fallbackOccurredAt: string,
  baseMeta: Record<string, unknown>,
  actorId: string | undefined,
): ThreadEventInput[] {
  if (!Array.isArray(events) || events.length === 0) return [];
  const out: ThreadEventInput[] = [];

  for (const ev of events) {
    if (!ev || typeof ev.name !== "string") continue;
    const role = EVENT_ROLE_BY_NAME[ev.name];
    if (!role) continue;

    const attrs = decodeOtlpAttributes(ev.attributes);
    const occurredAt = unixNanoToIso(ev.timeUnixNano) ?? fallbackOccurredAt;
    const eventMeta = { ...baseMeta, otelEventName: ev.name };

    // Prefer structured message/content extraction
    const candidatePayload =
      attrs.content ??
      attrs["gen_ai.prompt"] ??
      attrs["gen_ai.completion"] ??
      attrs.message ??
      attrs.body ??
      attrs.text;

    if (candidatePayload !== undefined) {
      const parsed = parseJsonMaybe(candidatePayload);
      if (isRecord(parsed) || Array.isArray(parsed)) {
        out.push(...extractMessagesFromAttribute(parsed, role, occurredAt, eventMeta, actorId));
        continue;
      }
      const text = stringifyPayload(parsed);
      if (text) {
        const toolName = firstNonEmptyString(attrs["gen_ai.tool.name"], attrs.tool_name, attrs.name);
        out.push({
          role,
          content: text,
          occurredAt,
          ...(actorId ? { actorId } : {}),
          ...(role === "tool" && toolName ? { toolName } : {}),
          metadata: eventMeta,
        });
        continue;
      }
    }

    // Also handle structured event attributes containing `parts` or `tool_calls`
    if (attrs.parts !== undefined || attrs.tool_calls !== undefined) {
      out.push(...extractPartsFromMessage(attrs, role, occurredAt, eventMeta, actorId));
    }
  }

  return out;
}

/**
 * Parse an OTLP/HTTP JSON `ExportTraceServiceRequest` into session-grouped
 * `ThreadEventInput` batches ready for `ThreadStore.appendEvents()`.
 *
 * Never throws on malformed or empty payloads: strips/ignores empty spans and
 * counts them in `skippedSpans`.
 */
export function parseOtlpTraceRequest(payload: unknown): OtlpParseResult {
  if (!isRecord(payload) || !Array.isArray(payload.resourceSpans)) {
    return { batches: [], skippedSpans: 0 };
  }

  type Bucket = {
    sessionId: string;
    namespace?: string;
    items: Array<{ index: number; event: ThreadEventInput }>;
  };

  const buckets = new Map<string, Bucket>();
  let skippedSpans = 0;
  let globalIndex = 0;
  const fallbackNow = new Date().toISOString();

  for (const resourceSpan of payload.resourceSpans) {
    if (!isRecord(resourceSpan)) continue;
    const resourceAttrs = decodeOtlpAttributes(
      isRecord(resourceSpan.resource) ? resourceSpan.resource.attributes : undefined,
    );
    const scopeList = Array.isArray(resourceSpan.scopeSpans)
      ? resourceSpan.scopeSpans
      : Array.isArray(resourceSpan.instrumentationLibrarySpans)
        ? resourceSpan.instrumentationLibrarySpans
        : [];

    for (const scopeSpan of scopeList) {
      if (!isRecord(scopeSpan) || !Array.isArray(scopeSpan.spans)) continue;
      const scopeName = isRecord(scopeSpan.scope) ? firstNonEmptyString(scopeSpan.scope.name) : undefined;

      for (const span of scopeSpan.spans) {
        if (!isRecord(span)) {
          skippedSpans += 1;
          continue;
        }
        const spanAttrs = decodeOtlpAttributes(span.attributes);
        const traceId = firstNonEmptyString(span.traceId);
        const spanId = firstNonEmptyString(span.spanId);
        const spanName = firstNonEmptyString(span.name);

        const sessionId = firstNonEmptyString(
          spanAttrs["gen_ai.conversation.id"],
          spanAttrs["session.id"],
          spanAttrs["thread.id"],
          resourceAttrs["gen_ai.conversation.id"],
          resourceAttrs["session.id"],
          resourceAttrs["thread.id"],
          traceId,
        );

        const actorId = firstNonEmptyString(
          spanAttrs["gen_ai.agent.name"],
          spanAttrs["gen_ai.agent.id"],
          resourceAttrs["gen_ai.agent.name"],
          resourceAttrs["gen_ai.agent.id"],
          resourceAttrs["service.name"],
          spanAttrs["service.name"],
        );

        const namespace = extractNamespace(spanAttrs, resourceAttrs);
        const startIso = unixNanoToIso(span.startTimeUnixNano) ?? fallbackNow;
        const endIso = unixNanoToIso(span.endTimeUnixNano) ?? startIso;

        const baseMeta: Record<string, unknown> = {
          source: "otel_genai",
          ...(traceId ? { traceId } : {}),
          ...(spanId ? { spanId } : {}),
          ...(spanName ? { spanName } : {}),
          ...(scopeName ? { otelScope: scopeName } : {}),
          ...(spanAttrs["gen_ai.request.model"] ? { model: spanAttrs["gen_ai.request.model"] } : {}),
          ...(spanAttrs["gen_ai.system"] ? { genAiSystem: spanAttrs["gen_ai.system"] } : {}),
        };

        const spanEvents: ThreadEventInput[] = [];
        const dedupeKeys = new Set<string>();
        const pushUnique = (event: ThreadEventInput): void => {
          const key = `${event.role}\0${event.toolName ?? ""}\0${event.content}`;
          if (dedupeKeys.has(key)) return;
          dedupeKeys.add(key);
          spanEvents.push(event);
        };

        // 1. gen_ai.input.messages & gen_ai.output.messages
        if (spanAttrs["gen_ai.input.messages"] !== undefined) {
          for (const ev of extractMessagesFromAttribute(
            spanAttrs["gen_ai.input.messages"],
            "user",
            startIso,
            baseMeta,
            actorId,
          )) {
            pushUnique(ev);
          }
        }
        if (spanAttrs["gen_ai.output.messages"] !== undefined) {
          for (const ev of extractMessagesFromAttribute(
            spanAttrs["gen_ai.output.messages"],
            "assistant",
            endIso,
            baseMeta,
            actorId,
          )) {
            pushUnique(ev);
          }
        }

        // 2. execute_tool spans (gen_ai.tool.name / arguments / result)
        const toolEvent = extractToolExecutionFromSpan(spanAttrs, endIso, baseMeta, actorId);
        if (toolEvent) {
          pushUnique(toolEvent);
        }

        // 3. Span events[] (gen_ai.user.message, gen_ai.assistant.message, gen_ai.tool.message,
        //    gen_ai.content.prompt, gen_ai.content.completion, gen_ai.system.message, gen_ai.choice)
        for (const ev of extractFromSpanEvents(span.events as OtlpSpanEvent[] | undefined, startIso, baseMeta, actorId)) {
          pushUnique(ev);
        }

        // 4. Legacy direct gen_ai.prompt / gen_ai.completion attributes (only if not already captured)
        if (spanEvents.length === 0) {
          if (spanAttrs["gen_ai.prompt"] !== undefined) {
            for (const ev of extractMessagesFromAttribute(
              spanAttrs["gen_ai.prompt"],
              "user",
              startIso,
              baseMeta,
              actorId,
            )) {
              pushUnique(ev);
            }
          }
          if (spanAttrs["gen_ai.completion"] !== undefined) {
            for (const ev of extractMessagesFromAttribute(
              spanAttrs["gen_ai.completion"],
              "assistant",
              endIso,
              baseMeta,
              actorId,
            )) {
              pushUnique(ev);
            }
          }
        }

        if (!sessionId || spanEvents.length === 0) {
          skippedSpans += 1;
          continue;
        }

        const bucketKey = `${sessionId}\0${namespace ?? ""}`;
        let bucket = buckets.get(bucketKey);
        if (!bucket) {
          bucket = {
            sessionId,
            ...(namespace ? { namespace } : {}),
            items: [],
          };
          buckets.set(bucketKey, bucket);
        }
        for (const ev of spanEvents) {
          bucket.items.push({ index: globalIndex, event: ev });
          globalIndex += 1;
        }
      }
    }
  }

  const batches: OtlpTraceBatch[] = [];
  for (const bucket of buckets.values()) {
    bucket.items.sort((a, b) => {
      const ta = Date.parse(a.event.occurredAt ?? "");
      const tb = Date.parse(b.event.occurredAt ?? "");
      if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
      return a.index - b.index;
    });
    batches.push({
      sessionId: bucket.sessionId,
      ...(bucket.namespace ? { namespace: bucket.namespace } : {}),
      events: bucket.items.map((item) => item.event),
    });
  }

  return { batches, skippedSpans };
}
