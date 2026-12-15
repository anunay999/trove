import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { readFileSync } from "node:fs";

describe("mcp stdio server", () => {
  let client: Client;
  let transport: StdioClientTransport;

  before(async () => {
    const env = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    );
    client = new Client({ name: "trove-smoke-client", version: "0.1.0" });
    transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", "src/mcpServer.ts"],
      cwd: process.cwd(),
      env,
      stderr: "pipe",
    });
    transport.stderr?.on("data", (chunk) => process.stderr.write(chunk));
    await client.connect(transport);
  });

  after(async () => {
    await transport?.close();
  });

  it("lists the current agent toolset without legacy names", async () => {
    const tools = await client.request({ method: "tools/list", params: {} });
    const toolNames = tools.tools.map((tool) => tool.name);
    for (const required of ["remember", "recall", "grep", "read", "connect", "forget", "ingest", "jobs"]) {
      assert.ok(toolNames.includes(required), `tool ${required} missing from tools/list`);
    }
    assert.ok(
      !toolNames.some((name) => name.startsWith("scribe.") || name.startsWith("graph.")),
      "old scribe.*/graph.* tool names must not be listed",
    );
    // MCP tool descriptions must carry routing doctrine (not the short stubs).
    const byName = Object.fromEntries(tools.tools.map((tool) => [tool.name, tool.description ?? ""]));
    assert.match(byName.recall ?? "", /Open questions|exact/i, "recall description should steer tool choice");
    assert.match(byName.grep ?? "", /Prefer this over recall|exact string/i, "grep description should prefer exact lookup");
    assert.match(byName.read ?? "", /full|name|slug/i, "read description should mention full note by name");
    assert.match(byName.remember ?? "", /similar|linked|small/i, "remember description should discourage mega-dumps");
    assert.match(byName.ingest ?? "", /remember|evidence|Pipeline/i, "ingest description should point at remember pipeline");
  });

  it("exposes resources and prompts", async () => {
    const resources = await client.request({ method: "resources/list", params: {} });
    const prompts = await client.request({ method: "prompts/list", params: {} });
    assert.ok(resources.resources.length > 0, "expected at least one resource");
    assert.ok(prompts.prompts.length > 0, "expected at least one prompt");
    const uris = resources.resources.map((resource) => resource.uri);
    assert.ok(uris.includes("trove://doctrine"), "doctrine resource must be listed for MCP-only clients");
    const promptNames = prompts.prompts.map((prompt) => prompt.name);
    assert.ok(promptNames.includes("trove-session"), "trove-session prompt must be listed");
  });

  it("reads the doctrine, index, lint, jobs, views, and events resources", async () => {
    for (const uri of ["trove://doctrine", "trove://index", "trove://lint", "trove://jobs", "trove://views", "trove://events"]) {
      const resource = await client.request({ method: "resources/read", params: { uri } });
      assert.ok(resource.contents.length > 0, `resource ${uri} returned no contents`);
      if (uri === "trove://index") {
        const text = resource.contents.map((c) => ("text" in c ? c.text : "")).join("\n");
        assert.match(text, /# Trove memory index/);
      }
      if (uri === "trove://doctrine") {
        const text = resource.contents.map((c) => ("text" in c ? c.text : "")).join("\n");
        assert.match(text, /grep/i);
        assert.match(text, /remember/i);
        assert.match(text, /SESSION LOOP|session/i);
      }
    }
  });

  it("renders the recall prompt", async () => {
    const prompt = await client.request(
      { method: "prompts/get", params: { name: "trove-recall", arguments: { question: "Trove" } } },
    );
    assert.ok(prompt.messages.length > 0, "recall prompt returned no messages");
  });

  it("calls grep, jobs, views, and events tools", async () => {
    for (const [name, args] of [
      ["grep", { pattern: "Trove", limit: 2 }],
      ["jobs", { limit: 5 }],
      ["views", { limit: 5 }],
      ["events", { limit: 5 }],
    ] as const) {
      const result = await client.request({ method: "tools/call", params: { name, arguments: args } });
      assert.ok(result.content.length > 0, `tool ${name} returned no content`);
    }
  });

  it("keeps the recall tool result within tokenBudget as the client receives it", async () => {
    // Enough body text that even a 32k pack has to choose: 70 notes x ~2.4k chars.
    const marker = `wirebudget${Date.now()}`;
    for (let index = 0; index < 70; index += 1) {
      await client.request({
        method: "tools/call",
        params: {
          name: "remember",
          arguments: {
            title: `Wire budget note ${index} ${marker}`,
            type: "pattern",
            summary: `How ${marker} workflow ${index} hits its limits, in one line.`,
            content: `${marker} step ${index}: "check" the queue, then the dialer.\n`.repeat(40),
          },
        },
      });
    }
    for (const tokenBudget of [2000, 8000, 32000]) {
      const result = await client.request({
        method: "tools/call",
        params: { name: "recall", arguments: { query: `${marker} workflow limits`, tokenBudget } },
      });
      const text = result.content[0]?.type === "text" ? result.content[0].text : "";
      // Tokens estimated as chars/4 on the exact text the client is handed.
      const clientTokens = Math.ceil(text.length / 4);
      assert.ok(clientTokens <= tokenBudget, `budget ${tokenBudget}: client received ${clientTokens} tokens`);
      const pack = JSON.parse(text) as { spentTokens: number; atoms: Array<{ node: Record<string, unknown> }>; context: string };
      assert.equal(pack.spentTokens, clientTokens, `budget ${tokenBudget}: spentTokens must report what was sent`);
      assert.ok(pack.atoms.length > 0, `budget ${tokenBudget}: pack must not be empty`);
      // Bodies travel once: in context, not again in atoms[].node.
      for (const atom of pack.atoms) {
        assert.equal(atom.node.content, undefined, "lean atoms carry no content");
        assert.equal(atom.node.summary, undefined, "lean atoms carry no summary");
      }
      assert.ok(pack.context.includes(`${marker} step`), "bodies are in context");
    }
    const old = await client.request({
      method: "tools/call",
      params: { name: "recall", arguments: { query: `${marker} workflow limits`, tokenBudget: 8000, bodies: true } },
    });
    const oldText = old.content[0]?.type === "text" ? old.content[0].text : "";
    assert.ok(Math.ceil(oldText.length / 4) <= 8000, "bodies: true still fits the budget");
    const oldPack = JSON.parse(oldText) as { atoms: Array<{ node: { content?: string; summary?: string } }> };
    assert.ok(oldPack.atoms.some((atom) => (atom.node.content ?? "").includes(marker)), "bodies: true restores atom bodies");
  });

  it("serves every skills/*/SKILL.md through the MCP Skills extension", async () => {
    const skills = new SkillsClient(client);
    const { skills: entries } = await skills.list();
    const names = entries.map((entry) => entry.frontmatter.name).sort();
    for (const expected of ["trove", "trove-curate", "trove-ingest", "trove-lint", "trove-recall", "trove-remember"]) {
      assert.ok(names.includes(expected), `${expected} missing from skills/list (got ${names.join(", ")})`);
    }
    const curate = entries.find((entry) => entry.frontmatter.name === "trove-curate");
    assert.ok(curate, "trove-curate entry");
    // read() verifies size, digest and frontmatter against the listed entry.
    const file = await skills.read(curate);
    assert.equal("text" in file ? file.text : undefined, readFileSync("skills/trove-curate/SKILL.md", "utf8"));
  });
});
