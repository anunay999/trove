export interface RuntimeConfig {
  clerkPublishableKey: string | null;
  billingEnabled: boolean;
  posthogToken: string | null;
  allowOrgCreation: boolean;
  selfHosted: boolean;
}

const HOSTED_MARKETING_HOSTS = new Set(["mytrove.in", "www.mytrove.in"]);
const CONFIG_TIMEOUT_MS = 3000;

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function currentHostname(): string {
  return typeof window !== "undefined" ? window.location.hostname : "";
}

export function isHostedMarketingHost(hostname = currentHostname()): boolean {
  return HOSTED_MARKETING_HOSTS.has(hostname);
}

/**
 * Fallback configuration used when `/v1/config` fails or is unavailable
 * (e.g. Vite dev/preview without a running backend, or unit tests).
 */
export function buildFallbackRuntimeConfig(hostname = currentHostname()): RuntimeConfig {
  const env: Record<string, unknown> = import.meta.env ?? {};
  const isHostedDomain = isHostedMarketingHost(hostname);
  return {
    clerkPublishableKey: nonEmptyString(env.VITE_CLERK_PUBLISHABLE_KEY),
    billingEnabled: false,
    posthogToken: nonEmptyString(env.VITE_POSTHOG_PROJECT_TOKEN),
    allowOrgCreation: !isHostedDomain,
    selfHosted: !isHostedDomain,
  };
}

/**
 * Whether the current host should render the hosted SaaS marketing landing page
 * instead of entering the Trove app directly.
 *
 * Self-hosted deployments always skip the landing page so users at localhost or
 * a custom company domain go straight into the product (or Clerk sign-in) with
 * no `app.*` subdomain redirect.
 */
export function isMarketingFrontDoor(config: RuntimeConfig, hostname = currentHostname()): boolean {
  if (!config.clerkPublishableKey) return false;
  if (hostname.startsWith("app.")) return false;
  if (isHostedMarketingHost(hostname)) return true;
  return !config.selfHosted;
}

let resolvedConfig: RuntimeConfig | null = null;
let inflightLoad: Promise<RuntimeConfig> | null = null;

/**
 * Fetches `/v1/config` once at app startup before mounting React so a single
 * prebuilt image can enable Clerk auth, PostHog, billing, and org creation at
 * runtime without rebuilding the frontend bundle.
 */
export async function loadRuntimeConfig(): Promise<RuntimeConfig> {
  if (resolvedConfig) return resolvedConfig;
  if (inflightLoad) return inflightLoad;

  inflightLoad = (async () => {
    const fallback = buildFallbackRuntimeConfig();
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer =
      controller && typeof globalThis.setTimeout === "function"
        ? globalThis.setTimeout(() => controller.abort(), CONFIG_TIMEOUT_MS)
        : null;

    try {
      const response = await fetch("/v1/config", {
        cache: "no-store",
        headers: { Accept: "application/json" },
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!response.ok) {
        resolvedConfig = fallback;
        return resolvedConfig;
      }

      const data = (await response.json()) as Partial<RuntimeConfig> | null;
      if (!data || typeof data !== "object") {
        resolvedConfig = fallback;
        return resolvedConfig;
      }

      const billingEnabled =
        typeof data.billingEnabled === "boolean" ? data.billingEnabled : fallback.billingEnabled;
      const selfHosted =
        typeof data.selfHosted === "boolean"
          ? data.selfHosted
          : !billingEnabled && !isHostedMarketingHost();
      const allowOrgCreation =
        typeof data.allowOrgCreation === "boolean" ? data.allowOrgCreation : selfHosted;

      resolvedConfig = {
        clerkPublishableKey: nonEmptyString(data.clerkPublishableKey) ?? fallback.clerkPublishableKey,
        billingEnabled,
        posthogToken: nonEmptyString(data.posthogToken) ?? fallback.posthogToken,
        allowOrgCreation,
        selfHosted,
      };
      return resolvedConfig;
    } catch {
      resolvedConfig = fallback;
      return resolvedConfig;
    } finally {
      if (timer !== null) globalThis.clearTimeout(timer);
      inflightLoad = null;
    }
  })();

  return inflightLoad;
}

/**
 * Returns the resolved runtime configuration synchronously.
 * Call `loadRuntimeConfig()` before mounting React so `/v1/config` is loaded.
 */
export function getRuntimeConfig(): RuntimeConfig {
  return resolvedConfig ?? buildFallbackRuntimeConfig();
}
