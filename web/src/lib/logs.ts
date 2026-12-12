import { posthog } from './posthog';

type LogAttributes = Record<string, string | number | boolean | null | undefined>;

function emit(level: 'info' | 'warn' | 'error', body: string, attributes?: LogAttributes): void {
  try {
    if (!posthog.__loaded) return;
    posthog.logger[level](body, attributes);
  } catch {
    // Logging must never affect the app.
  }
}

/**
 * Dedicated logger for PostHog Logs. Only lines emitted through this module are exported;
 * the app's existing console output is not captured. Never pass secrets, user content or PII.
 */
export const appLog = {
  info: (body: string, attributes?: LogAttributes) => emit('info', body, attributes),
  warn: (body: string, attributes?: LogAttributes) => emit('warn', body, attributes),
  error: (body: string, attributes?: LogAttributes) => emit('error', body, attributes),
};
