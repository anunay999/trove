import posthog from 'posthog-js'

const token = import.meta.env.VITE_POSTHOG_PROJECT_TOKEN as string | undefined
const host = import.meta.env.VITE_POSTHOG_HOST as string | undefined

function missing(name: string): void {
  if (import.meta.env.DEV) {
    throw new Error(
      `${name} variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once ${name} is configured`,
    )
  }
}

/** Initializes PostHog once; import `posthog` from this module everywhere else. */
export function initPostHog(): void {
  if (!token) return missing('VITE_POSTHOG_PROJECT_TOKEN')
  if (!host) return missing('VITE_POSTHOG_HOST')
  if (posthog.__loaded) return
  posthog.init(token, {
    api_host: host,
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
