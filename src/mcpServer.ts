import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { AuthContext } from "./auth.js";
import { createGraphStore } from "./createStore.js";
import { createTroveMcpServerWithPrimer } from "./mcpTools.js";
import { PgGraphStore } from "./pgStore.js";
import { InMemoryReceiptStore, PgReceiptStore } from "./receipts.js";
import { loadMcpSkillCatalog } from "./skills.js";
import { InMemoryPolicyStore, PgPolicyStore } from "./workspacePolicy.js";

const STDIO_ACTOR_ID = "local-stdio-agent";
const STDIO_REQUEST_ID = "stdio-session";

const { store, driver } = createGraphStore();
const localStdioAuthContext: AuthContext = {
  actorId: STDIO_ACTOR_ID,
  scopes: [
    "graph:admin",
    "graph:read",
    "graph:write",
    "graph:write:capture",
    "graph:write:update",
    "graph:write:link",
    "graph:write:ingest",
    "graph:export",
  ],
  mode: "disabled",
  interfaceId: "stdio-mcp",
  requestId: STDIO_REQUEST_ID,
};

async function main(): Promise<void> {
  // serveStdio owns the era decision: the opening exchange (server/discover
  // probe vs initialize handshake) pins ONE instance from the factory to the
  // connection. The same factory serves both eras; the tasks extension is
  // not advertised here because its methods are dispatched at the HTTP seam
  // only (see src/mcpTasks.ts).
  const skills = await loadMcpSkillCatalog();
  const pgPool = store instanceof PgGraphStore ? store.getPool() : undefined;
  const policyStore = pgPool ? new PgPolicyStore(pgPool) : new InMemoryPolicyStore();
  const receiptStore = pgPool ? new PgReceiptStore(pgPool) : new InMemoryReceiptStore();
  const handle = serveStdio(
    () => createTroveMcpServerWithPrimer(store, localStdioAuthContext, { skills, policyStore, receiptStore }),
    { onerror: (error) => console.error("[mcp-stdio]", error) },
  );
  let closing: Promise<void> | null = null;
  const shutdown = (): void => {
    if (closing) return;
    closing = (async () => {
      await handle.close().catch(() => {});
      if (store instanceof PgGraphStore) {
        await store.close().catch(() => {});
      }
    })();
  };
  process.stdin.once("end", shutdown);
  process.stdin.once("close", shutdown);
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  if (process.stdin.readableEnded || process.stdin.destroyed) {
    shutdown();
  }
  console.error(`Trove MCP server running on stdio (${driver})`);
}

main().catch((error: unknown) => {
  console.error("Trove MCP server error:", error);
  process.exit(1);
});
