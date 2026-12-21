// Run after the web build with "node --test web/scripts/dashboard-regression.mjs".
// Uses an existing Playwright installation (or PLAYWRIGHT_MODULE pointing to its
// entry point) and an installed browser. All URLs are served in-process.
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright");
const dist = path.resolve(import.meta.dirname, "../dist");
const origin = "https://trove.test";
const counts = { thriving: 1, steady: 9, fading: 1, contested: 1, superseded: 0 };

function stats(scope) {
  const recentEvents = Array.from({ length: 12 }, (_, i) => ({
    id: `event-${i}`,
    entityId: `note-${i}`,
    entityTable: "node",
    action: i % 2 ? "update" : "capture",
    title: i === 4 ? null : `${scope} note ${i}`,
    actorHandle: i === 10 ? "claude-code" : "cursor",
    interfaceId: "mcp-http",
    createdAt: new Date(Date.now() - i * 60000).toISOString(),
  }));
  return {
    totals: { nodes: 12, edges: 0, ingests: 0, events: 12, totalRecalls: 0 },
    actions: [], eventsPerDay: [], topAccessed: [], nodeTypes: [], recentEvents,
    lint: { findings: [], summary: { findings: 0, nodes: 12 } },
    vitality: { counts, attention: recentEvents },
    leaderboard: [],
  };
}

async function dashboard(t, width = 776) {
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width, height: 850 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error));
  const reads = [];
  const team = Promise.withResolvers();
  const briefing = Promise.withResolvers();
  await page.route("**/*", async (route) => {
    const request = route.request();
    const { pathname, searchParams, origin: host } = new URL(request.url());
    if (host !== origin) return route.abort();
    if (["/", "/usage"].includes(pathname)) return route.fulfill({ path: path.join(dist, "index.html") });
    if (/^\/(assets\/[\w.-]+|favicon.svg)$/.test(pathname)) return route.fulfill({ path: path.join(dist, pathname) });
    const reply = (json) => route.fulfill({ json });
    switch (pathname) {
      case "/v1/config": return reply({ selfHosted: true, billingEnabled: false });
      case "/v1/me": return reply({ mode: "disabled", hasTeam: true, canManageOrgs: true, scopes: [] });
      case "/v1/admin/orgs": return reply({ orgs: [] });
      case "/v1/stats":
        if (searchParams.get("scope") !== "team") return reply(stats("Personal"));
        await team.promise;
        return reply(stats("Shared"));
      case "/v1/briefing":
        await briefing.promise;
        return reply({ activity: { newMemories: 1, updatedMemories: 0 }, windowHours: 24, attention: [], topics: [] });
      case "/v1/read": {
        const { nodeId } = request.postDataJSON();
        reads.push(nodeId);
        if (nodeId === "note-9") return route.fulfill({ status: 403 });
        if (nodeId === "note-8") return route.fulfill({ status: 404 });
        if (nodeId === "note-7") return reply({ node: { id: "note-0", title: "Wrong detail" } });
        const row = stats("Personal").recentEvents.find((event) => event.entityId === nodeId);
        if (!row?.title) return route.fulfill({ status: 404 });
        return reply({ node: { id: row.entityId, title: row.title, type: "project", summary: `Details of ${nodeId}` } });
      }
      default: return route.fulfill({ status: 404 });
    }
  });
  return { page, team, briefing, reads, errors };
}

test("Usage at 320px keeps every calendar label above its value without clipping", async (t) => {
  const { page, errors } = await dashboard(t, 320);
  await page.goto(origin + "/usage");
  const labels = page.locator(".scl-stats span");
  await labels.first().waitFor();
  await page.evaluate(() => document.fonts.ready);
  assert.deepEqual(await labels.allTextContents(), ["Active days", "Best day", "Current streak"]);
  for (const label of await labels.all()) {
    const fits = await label.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const card = el.parentElement.getBoundingClientRect();
      const value = el.nextElementSibling.getBoundingClientRect();
      return el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight &&
        card.left >= 0 && card.right <= innerWidth && [...range.getClientRects()].every((line) =>
          line.left >= card.left && line.right <= card.right && line.bottom < value.top);
    });
    assert.ok(fits, await label.textContent());
  }
  assert.deepEqual(errors, []);
});

test("Overview waits for the briefing and limits only its own activity list", async (t) => {
  const { page, briefing, errors } = await dashboard(t);
  await page.goto(origin);
  const selector = page.getByRole("button", { name: "Switch graph space" });
  const overview = page.getByRole("navigation").getByRole("button", { name: "Overview" });
  await selector.waitFor();
  const [a, b] = await Promise.all([selector.boundingBox(), overview.boundingBox()]);
  assert.ok(a.x + a.width <= b.x || a.y + a.height <= b.y);
  await page.getByText(/Loading priority fixes/).waitFor();
  assert.equal(await page.getByText(/No topic digests yet/).count(), 0);
  assert.equal(await page.getByRole("button", { name: /Priority fixes.*12/ }).count(), 0);
  briefing.resolve();
  await page.getByText(/No topic digests yet/).waitFor();
  assert.equal(await page.locator('[aria-label="Recent activity"] li button').count(), 3);
  await page.getByRole("button", { name: "View activity in Usage" }).press("Enter");
  await page.locator("#activity li button").first().waitFor();
  assert.equal(await page.locator("#activity li button").count(), 12);
  assert.deepEqual(errors, []);
});

test("Usage searches all rows, opens the selected ID and drops titles during a scope change", async (t) => {
  const { page, team, reads, errors } = await dashboard(t);
  await page.goto(origin + "/usage");
  const log = page.locator("#activity");
  const rows = log.locator("li button");
  const search = log.getByRole("textbox");
  await search.fill("personal note 11");
  assert.equal(await rows.count(), 1);
  await log.getByRole("button", { name: "Saved", exact: true }).click();
  await log.getByRole("button", { name: "Reset filters" }).click();
  assert.equal(await rows.count(), 12);
  await search.fill("Claude Code");
  assert.equal(await rows.count(), 1);
  await search.fill("note-4");
  assert.match(await rows.innerText(), /Memory note-4/);
  await rows.press("Enter");
  const dialog = page.getByRole("dialog");
  await dialog.getByText(/No preview is available/).waitFor();
  await page.keyboard.press("Escape");
  assert.deepEqual(reads, []);
  await search.fill("");
  for (const index of [11, 0, 10]) {
    const row = rows.nth(index);
    await row.press("Enter");
    await dialog.getByRole("heading", { name: `Personal note ${index}`, exact: true }).waitFor();
    assert.equal(reads.at(-1), `note-${index}`);
    assert.equal(await dialog.locator("code").textContent(), `note-${index}`);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.activeElement.closest("#activity li button"));
    assert.ok(await row.evaluate((el) => document.activeElement === el));
  }
  for (const index of [9, 8, 7]) {
    await rows.nth(index).press("Enter");
    await dialog.getByText(index === 7 ? /Could not load this preview/ : /No preview is available/).waitFor();
    assert.doesNotMatch(await dialog.innerText(), /Wrong detail/);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    if (index !== 7) assert.match(await rows.nth(index).innerText(), new RegExp(`Memory note-${index}`));
  }
  await page.getByRole("button", { name: "Team", exact: true }).click();
  await page.getByRole("status", { name: "Loading usage" }).waitFor();
  assert.doesNotMatch(await page.locator("body").innerText(), /Personal note/);
  team.resolve();
  await log.getByText("Shared note 11", { exact: true }).waitFor();
  assert.doesNotMatch(await log.innerText(), /Personal note/);
  assert.equal(await rows.count(), 12);
  assert.match(await rows.nth(9).innerText(), /Shared note 9/);
  assert.deepEqual(errors, []);
});
