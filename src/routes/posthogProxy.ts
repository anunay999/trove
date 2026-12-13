import type { Context } from "hono";
import { clientIpFromHeaders } from "../rateLimit.js";

const POSTHOG_INGEST_ORIGIN = "https://us.i.posthog.com";
const POSTHOG_ASSETS_ORIGIN = "https://us-assets.i.posthog.com";
const PROXY_PREFIX = "/pulse";
const UPSTREAM_TIMEOUT_MS = 10_000;
const ALLOWED_METHODS = new Set(["GET", "POST", "HEAD", "OPTIONS"]);

const FORWARDED_REQUEST_HEADERS = [
  "content-type",
  "content-encoding",
  "accept",
  "user-agent",
] as const;

const STRIPPED_RESPONSE_HEADERS = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "keep-alive",
  "set-cookie",
  "strict-transport-security",
  "transfer-encoding",
]);

export function resolvePostHogUpstream(pathname: string, search: string): string | null {
  if (!pathname.startsWith(`${PROXY_PREFIX}/`) && pathname !== PROXY_PREFIX) return null;
  const rest = pathname.slice(PROXY_PREFIX.length) || "/";
  if (!rest.startsWith("/") || rest.includes("..") || rest.includes("\\")) return null;
  const origin = rest.startsWith("/static/") || rest.startsWith("/array/")
    ? POSTHOG_ASSETS_ORIGIN
    : POSTHOG_INGEST_ORIGIN;
  return `${origin}${rest}${search}`;
}

export function createPostHogProxyHandler(fetchImpl: typeof fetch = fetch) {
  return async (context: Context): Promise<Response> => {
    const method = context.req.method.toUpperCase();
    if (!ALLOWED_METHODS.has(method)) {
      return context.text("Method not allowed", 405);
    }

    const reqUrl = new URL(context.req.url);
    const upstreamUrl = resolvePostHogUpstream(reqUrl.pathname, reqUrl.search);
    if (!upstreamUrl) {
      return context.text("Invalid proxy path", 400);
    }

    const headers = new Headers();
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = context.req.raw.headers.get(name);
      if (value) headers.set(name, value);
    }
    const clientIp = clientIpFromHeaders(context.req.raw.headers);
    if (clientIp && clientIp !== "unknown") {
      headers.set("x-forwarded-for", clientIp);
    }

    const hasBody = method === "POST";
    const body = hasBody ? await context.req.raw.arrayBuffer() : undefined;

    try {
      const upstream = await fetchImpl(upstreamUrl, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      const responseHeaders = new Headers();
      upstream.headers.forEach((value, key) => {
        if (!STRIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) {
          responseHeaders.set(key, value);
        }
      });

      const responseBody = method === "HEAD" ? null : await upstream.arrayBuffer();
      return new Response(responseBody, {
        status: upstream.status,
        headers: responseHeaders,
      });
    } catch {
      return context.text("Upstream unavailable", 502);
    }
  };
}
