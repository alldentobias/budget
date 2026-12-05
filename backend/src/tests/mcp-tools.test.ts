/**
 * MCP tool test: a real MCP client talks to the budget MCP server over an in-memory transport.
 * Data comes from an in-memory BudgetData fake; no DB.
 * Run with: deno test --allow-env --allow-read src/tests/
 */
import { assert, assertEquals } from "https://deno.land/std@0.210.0/assert/mod.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { BudgetData, RuleRecord } from "../lib/budget-data.ts";
import { buildMcpServer } from "../lib/mcp-tools.ts";

const USER = "user-1";
const GROCERIES = "11111111-1111-4111-8111-111111111111";

function fakeData(): BudgetData & { rules: RuleRecord[]; seenUsers: Set<string> } {
  const rules: RuleRecord[] = [];
  const seenUsers = new Set<string>();
  return {
    rules,
    seenUsers,
    listCategories: (userId) => {
      seenUsers.add(userId);
      return Promise.resolve([{ id: GROCERIES, name: "Groceries", description: "Supermarkets" }]);
    },
    listRules: (userId) => {
      seenUsers.add(userId);
      return Promise.resolve(rules);
    },
    listHistory: (userId) => {
      seenUsers.add(userId);
      return Promise.resolve([
        { title: "KIWI 505 BISLETT", amount: -24500, date: "2026-10-01", categoryId: GROCERIES },
        { title: "KIWI 100 GRUNERLOKKA", amount: -9000, date: "2026-10-15", categoryId: GROCERIES },
        {
          title: "Kiwi Hansen overføring",
          amount: -50000,
          date: "2026-10-20",
          categoryId: GROCERIES,
        },
      ]);
    },
    createRule: (userId, rule) => {
      seenUsers.add(userId);
      if (rule.categoryId !== GROCERIES) return Promise.resolve(null);
      const created = { id: `rule-${rules.length + 1}`, ...rule };
      rules.push(created);
      return Promise.resolve(created);
    },
  };
}

async function connect(data: BudgetData): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await buildMcpServer(data, USER).connect(serverTransport);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
}

function text(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as { type: string; text: string }[];
  return content[0].text;
}

Deno.test("MCP: lists the five tools", async () => {
  const client = await connect(fakeData());
  const { tools } = await client.listTools();
  assertEquals(tools.map((t: { name: string }) => t.name).sort(), [
    "find_similar_transactions",
    "get_merchant_history",
    "get_rules",
    "list_categories",
    "propose_rule",
  ]);
  await client.close();
});

Deno.test("MCP: find_similar_transactions returns major units and category names", async () => {
  const data = fakeData();
  const client = await connect(data);
  const result = await client.callTool({
    name: "find_similar_transactions",
    arguments: { text: "Kiwi Majorstuen", amount: -245 },
  });
  const matches = JSON.parse(text(result));
  assertEquals(matches[0], {
    title: "KIWI 505 BISLETT",
    amount: -245,
    date: "2026-10-01",
    category: "Groceries",
    score: 1.2,
  });
  assertEquals([...data.seenUsers], [USER]);
  // Transfers never leave the app, also not through MCP.
  assert(!text(result).includes("Hansen"));
  await client.close();
});

Deno.test("MCP: get_merchant_history summarises by category", async () => {
  const client = await connect(fakeData());
  const result = await client.callTool({
    name: "get_merchant_history",
    arguments: { merchant: "KIWI" },
  });
  const summary = JSON.parse(text(result));
  assertEquals(summary.merchantKey, "kiwi");
  assertEquals(summary.total, 2);
  assertEquals(summary.byCategory, [{ category: "Groceries", count: 2, lastDate: "2026-10-15" }]);
  await client.close();
});

Deno.test("MCP: propose_rule only creates a proposed rule; unknown category is an error", async () => {
  const data = fakeData();
  const client = await connect(data);
  const ok = await client.callTool({
    name: "propose_rule",
    arguments: { pattern: " kiwi ", categoryId: GROCERIES },
  });
  assert(!ok.isError);
  assertEquals(data.rules, [{
    id: "rule-1",
    pattern: "kiwi",
    categoryId: GROCERIES,
    status: "proposed",
  }]);

  const bad = await client.callTool({
    name: "propose_rule",
    arguments: { pattern: "kiwi", categoryId: "22222222-2222-4222-8222-222222222222" },
  });
  assert(bad.isError);

  const invalid = await client.callTool({
    name: "propose_rule",
    arguments: { pattern: "kiwi", categoryId: "not-a-uuid" },
  });
  assert(invalid.isError);
  assertEquals(data.rules.length, 1);
  await client.close();
});
