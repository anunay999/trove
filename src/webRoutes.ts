/**
 * The dashboard keeps its tab in the URL, so /graph and /keys are addresses
 * inside one bundle rather than files on disk. A hard refresh, a bookmark or a
 * shared link has to be handed web/dist/index.html for exactly those paths.
 *
 * It is a named list rather than a catch-all on purpose. Every API route,
 * /mcp, the skills feeds and the hashed assets are matched before it, and a
 * fallback that answered "anything I don't recognise" would be one typo away
 * from swallowing a new one of them and turning a 404 into a page of HTML that
 * no client asked for. Unknown paths stay 404s.
 *
 * Keep it in step with the tabs in web/src/App.tsx; tests/web-routes.test.ts
 * fails if the two drift, or if one of these paths ever collides with a route
 * the server registers itself.
 */
export const DASHBOARD_PATHS = ["/", "/overview", "/graph", "/agents", "/usage", "/keys", "/settings", "/admin"] as const;

const dashboardPaths = new Set<string>(DASHBOARD_PATHS);

/**
 * The legal pages are plain HTML files in web/public (copied to web/dist at
 * build), not tabs of the app, so a payment provider's reviewer or a crawler
 * reads them without running the bundle. Each clean path is handed its file;
 * the .html address keeps working through the static middleware.
 */
export const LEGAL_PAGES = {
  "/terms": "terms.html",
  "/privacy": "privacy.html",
  "/refund-policy": "refund-policy.html",
} as const;

/** Whether a request path is one of the dashboard's own client-side routes. */
export function isDashboardPath(pathname: string): boolean {
  return dashboardPaths.has(pathname);
}

/**
 * Cache-Control for a dashboard file. The page names its hashed bundles, so it
 * must be revalidated on every load: served without a header, browsers kept a
 * weeks-old page for days and never fetched a new build. Hashed bundles never
 * change, so they can be kept for good. Null leaves the response alone.
 */
export function dashboardCacheControl(pathname: string, contentType: string | null): string | null {
  if (pathname.startsWith("/assets/")) return "public, max-age=31536000, immutable";
  if (contentType?.startsWith("text/html")) return "no-cache";
  return null;
}
