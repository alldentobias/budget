/**
 * Data access for categorisation, shared by the analyze route and the MCP tools.
 * Every function is scoped to one user.
 */
import { and, asc, eq, isNotNull } from "drizzle-orm";
import { categories, categoryRules, db, expenses } from "../db/index.ts";
import type { CategoryInfo, HistoryRow } from "./categorize.ts";

export type RuleStatus = "active" | "proposed";

export interface RuleRecord {
  id: string;
  pattern: string;
  categoryId: string;
  status: RuleStatus;
}

/** The queries the MCP tools need. A plain object so tests can pass an in-memory fake. */
export interface BudgetData {
  listCategories(userId: string): Promise<CategoryInfo[]>;
  listRules(userId: string): Promise<RuleRecord[]>;
  listHistory(userId: string): Promise<HistoryRow[]>;
  createRule(
    userId: string,
    rule: { pattern: string; categoryId: string; status: RuleStatus },
  ): Promise<RuleRecord | null>;
}

async function listCategories(userId: string): Promise<CategoryInfo[]> {
  return await db
    .select({ id: categories.id, name: categories.name, description: categories.description })
    .from(categories)
    .where(eq(categories.userId, userId))
    .orderBy(asc(categories.name));
}

async function listRules(userId: string): Promise<RuleRecord[]> {
  return await db
    .select({
      id: categoryRules.id,
      pattern: categoryRules.pattern,
      categoryId: categoryRules.categoryId,
      status: categoryRules.status,
    })
    .from(categoryRules)
    .where(eq(categoryRules.userId, userId))
    .orderBy(asc(categoryRules.createdAt));
}

async function listHistory(userId: string): Promise<HistoryRow[]> {
  const rows = await db
    .select({
      title: expenses.title,
      amount: expenses.amount,
      date: expenses.date,
      categoryId: expenses.categoryId,
    })
    .from(expenses)
    .where(and(eq(expenses.userId, userId), isNotNull(expenses.categoryId)));
  return rows.flatMap((r) =>
    r.categoryId ? [{ ...r, date: isoDate(r.date), categoryId: r.categoryId }] : []
  );
}

/**
 * postgres-js returns DATE columns as JS Date (UTC midnight) although Drizzle types them as string.
 * Normalise to "YYYY-MM-DD" before sorting or sending dates anywhere.
 */
export function isoDate(value: unknown): string {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value);
}

/** Returns null when the category does not belong to the user. */
async function createRule(
  userId: string,
  rule: { pattern: string; categoryId: string; status: RuleStatus },
): Promise<RuleRecord | null> {
  if (!(await categoryBelongsTo(userId, rule.categoryId))) return null;
  const [created] = await db
    .insert(categoryRules)
    .values({ userId, ...rule, pattern: rule.pattern.trim() })
    .returning({
      id: categoryRules.id,
      pattern: categoryRules.pattern,
      categoryId: categoryRules.categoryId,
      status: categoryRules.status,
    });
  return created;
}

export async function categoryBelongsTo(userId: string, categoryId: string): Promise<boolean> {
  const found = await db.query.categories.findFirst({
    where: and(eq(categories.id, categoryId), eq(categories.userId, userId)),
    columns: { id: true },
  });
  return !!found;
}

export const budgetData: BudgetData = { listCategories, listRules, listHistory, createRule };
