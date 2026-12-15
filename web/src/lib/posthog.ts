import posthog from 'posthog-js'

const POSTHOG_API_HOST = '/pulse'

/** Initializes PostHog once; import `posthog` from this module everywhere else. */
export function initPostHog(runtimeToken?: string | null): void {
  const rawToken =
    runtimeToken ?? (import.meta.env.VITE_POSTHOG_PROJECT_TOKEN as string | undefined)
  const token = rawToken?.trim()
  if (!token) return
  if (posthog.__loaded) return
  posthog.init(token, {
    api_host: POSTHOG_API_HOST,
    ui_host: 'https://us.posthog.com',
    defaults: '2026-01-30',
    // Global handler: wraps window.onerror and unhandledrejection to send $exception events
    capture_exceptions: true,
    // Structured logs via posthog.logger only; console autocapture stays off so the app's own output is not exported
    logs: {
      serviceName: 'trove-web',
      environment: import.meta.env.MODE,
    },
  })
}

export { posthog }
