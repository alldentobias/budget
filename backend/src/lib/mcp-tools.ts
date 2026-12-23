/**
 * MCP server exposing one user's budget data to an agent. Read-mostly: the only write,
 * propose_rule, creates a rule in "proposed" status that has no effect until the user accepts it.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod/v4";
import type { BudgetData } from "./budget-data.ts";
import {
  findSimilar,
  type HistoryRow,
  isPrivateTitle,
  merchantKey,
  sanitizeForLlm,
} from "./categorize.ts";

function json(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function error(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

// Callback args are annotated by hand: Deno cannot resolve the SDK's internal zod type imports,
// so inference from inputSchema yields `any`. The SDK still validates input at runtime.

/**
 * History as an agent may see it: the same privacy policy as the LLM path. Transfer and
 * person-to-person rows are left out; card, account and reference numbers are removed.
 */
async function shareableHistory(data: BudgetData, userId: string): Promise<HistoryRow[]> {
  return (await data.listHistory(userId))
    .filter((r) => !isPrivateTitle(r.title))
    .map((r) => ({ ...r, title: sanitizeForLlm(r.title) }));
}

/** A fresh server per request, bound to one user, so every tool is user-scoped by construction. */
export function buildMcpServer(data: BudgetData, userId: string): McpServer {
  const server = new McpServer({ name: "budget", version: "0.1.0" });
  const readOnly = { readOnlyHint: true, openWorldHint: false };

  const categoryNames = async (): Promise<Map<string, string>> =>
    new Map((await data.listCategories(userId)).map((c) => [c.id, c.name]));

  server.registerTool(
    "list_categories",
    {
      description: "List the user's expense categories with their id, name and description " +
        "(the user's own criteria for what belongs in each category).",
      annotations: readOnly,
    },
    async () => json(await data.listCategories(userId)),
  );

  server.registerTool(
    "get_rules",
    {
      description: "List categorisation rules. A rule maps a case-insensitive substring of the " +
        "transaction text to a category. status 'active' rules apply; 'proposed' rules wait for " +
        "the user to accept them.",
      annotations: readOnly,
    },
    async () => {
      const names = await categoryNames();
      const rules = await data.listRules(userId);
      return json(rules.map((r) => ({ ...r, category: names.get(r.categoryId) ?? null })));
    },
  );

  server.registerTool(
    "find_similar_transactions",
    {
      description: "Find earlier categorised expenses similar to a transaction text, ranked by " +
        "merchant similarity and amount closeness. Amounts are in NOK (major units); " +
        "negative means money out.",
      inputSchema: {
        text: z.string().min(1).max(255).describe("Transaction text, e.g. 'KIWI 505 BISLETT'"),
        amount: z.number().optional().describe("Amount in NOK, e.g. -245.5"),
        limit: z.number().int().min(1).max(20).optional(),
      },
      annotations: readOnly,
    },
    async (
      { text, amount, limit }: { text: string; amount?: number; limit?: number },
    ) => {
      const names = await categoryNames();
      const history = await shareableHistory(data, userId);
      const minor = amount === undefined ? undefined : Math.round(amount * 100);
      return json(
        findSimilar(text, minor, history, limit ?? 10).map((m) => ({
          title: m.title,
          amount: m.amount / 100,
          date: m.date,
          category: names.get(m.categoryId) ?? null,
          score: m.score,
        })),
      );
    },
  );

  server.registerTool(
    "get_merchant_history",
    {
      description: "Summarise how the user categorised earlier purchases at a merchant: count " +
        "per category, last date, and the 5 most recent purchases.",
      inputSchema: { merchant: z.string().min(1).max(255).describe("Merchant name or text") },
      annotations: readOnly,
    },
    async ({ merchant }: { merchant: string }) => {
      const key = merchantKey(merchant);
      const names = await categoryNames();
      const rows = (await shareableHistory(data, userId))
        .filter((r) => merchantKey(r.title) === key)
        .sort((a, b) => b.date.localeCompare(a.date));
      const byCategory = new Map<
        string,
        { category: string | null; count: number; lastDate: string }
      >();
      for (const row of rows) {
        const entry = byCategory.get(row.categoryId) ??
          { category: names.get(row.categoryId) ?? null, count: 0, lastDate: row.date };
        entry.count++;
        byCategory.set(row.categoryId, entry);
      }
      return json({
        merchantKey: key,
        total: rows.length,
        byCategory: [...byCategory.values()].sort((a, b) => b.count - a.count),
        recent: rows.slice(0, 5).map((r) => ({
          title: r.title,
          amount: r.amount / 100,
          date: r.date,
          category: names.get(r.categoryId) ?? null,
        })),
      });
    },
  );

  server.registerTool(
    "propose_rule",
    {
      description: "Propose a categorisation rule (pattern → category). The rule is saved as " +
        "'proposed' and has no effect until the user accepts it in the app's Settings page.",
      inputSchema: {
        pattern: z.string().trim().min(2).max(100)
          .describe("Case-insensitive substring of the transaction text, e.g. 'kiwi'"),
        categoryId: z.string().uuid().describe("Category id from list_categories"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ pattern, categoryId }: { pattern: string; categoryId: string }) => {
      const rule = await data.createRule(userId, { pattern, categoryId, status: "proposed" });
      if (!rule) return error(`Unknown category id: ${categoryId}`);
      return json({ ...rule, note: "Proposed. The user must accept it in Settings." });
    },
  );

  return server;
}
