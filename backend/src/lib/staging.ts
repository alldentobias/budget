import { and, eq, inArray } from "drizzle-orm";
import type { PgDatabase } from "drizzle-orm/pg-core";
import type { PostgresJsQueryResultHKT } from "drizzle-orm/postgres-js";
import {
  bankAccounts,
  bankTransactionRefs,
  db as appDb,
  expenses,
  stagedExpenses,
} from "../db/index.ts";
import { budgetData, isoDate } from "./budget-data.ts";
import { categorize } from "./categorize.ts";
import { classifierFromEnv } from "./llm.ts";
import type * as schema from "../db/schema.ts";

/** Same shape as ExtractedTransaction in python-service/app/schemas.py. */
export interface ExtractedTransaction {
  date: string;
  title: string;
  amount: number; // minor units, positive
  sortIndex?: number;
  source?: string | null;
  isShared?: boolean | null;
  raw_data?: string | null;
  bankRef?: string;
}

/** The app database or a transaction on it. */
export type Db = PgDatabase<PostgresJsQueryResultHKT, typeof schema>;

/** "2026-12-01" -> 202612. Reads the string, so the server timezone does not matter. */
export function dateToYearMonth(dateStr: string): number {
  return Number(dateStr.slice(0, 4)) * 100 + Number(dateStr.slice(5, 7));
}

/**
 * Inserts transactions into staged_expenses. A row is marked as a duplicate when an
 * expense in the same month has the same amount, title and source.
 */
export async function stageTransactions(
  db: Db,
  userId: string,
  transactions: ExtractedTransaction[],
  targetYearMonth: number | null = null,
): Promise<{ staged: number; duplicates: number }> {
  if (transactions.length === 0) return { staged: 0, duplicates: 0 };

  const yearMonthOf = (tx: ExtractedTransaction): number =>
    targetYearMonth || dateToYearMonth(tx.date);
  const months = [...new Set(transactions.map(yearMonthOf))];
  const existingExpenses = await db.query.expenses.findMany({
    where: and(eq(expenses.userId, userId), inArray(expenses.yearMonth, months)),
  });

  let duplicates = 0;
  const rows = transactions.map((tx) => {
    const yearMonth = yearMonthOf(tx);
    const title = tx.title?.trim();
    const source = tx.source || null;
    const duplicate = existingExpenses.find(
      (e) =>
        e.yearMonth === yearMonth &&
        e.amount === tx.amount &&
        e.title?.trim() === title &&
        (e.source || null) === source,
    );
    if (duplicate) duplicates++;

    return {
      userId,
      date: tx.date,
      amount: tx.amount,
      title: tx.title,
      source,
      rawData: tx.raw_data || null,
      isShared: tx.isShared || false,
      isDuplicate: !!duplicate,
      duplicateOf: duplicate?.id || null,
      yearMonth,
      collectToMe: 0,
      collectFromMe: 0,
      notes: null,
      sortIndex: tx.sortIndex ?? 0, // Preserve original file order
      bankRef: tx.bankRef ?? null,
    };
  });

  // Chunks stay well under the Postgres limit of 65 535 bind parameters.
  for (let i = 0; i < rows.length; i += 500) {
    await db.insert(stagedExpenses).values(rows.slice(i, i + 500));
  }
  return { staged: rows.length, duplicates };
}

type StagedRow = Pick<typeof stagedExpenses.$inferSelect, "id" | "title" | "amount" | "date">;

export interface SuggestResult {
  analyzed: number;
  byRule: number;
  byHistory: number;
  byLlm: number;
  unresolved: number;
  skippedPrivate: number;
  llmFailedBatches: number;
  llmEnabled: boolean;
}

/**
 * Writes a category suggestion on each given staged row: rules first, then the user's
 * history, then the LLM (if configured) for the rest. Never sets categoryId; the user
 * accepts suggestions on the Import page.
 */
export async function suggestCategories(
  userId: string,
  rows: StagedRow[],
): Promise<SuggestResult> {
  const [categoryList, rules, history] = await Promise.all([
    budgetData.listCategories(userId),
    budgetData.listRules(userId),
    budgetData.listHistory(userId),
  ]);
  const llm = classifierFromEnv();
  const result = await categorize(
    rows.map((r) => ({ id: r.id, title: r.title, amount: r.amount, date: isoDate(r.date) })),
    { categories: categoryList, rules: rules.filter((r) => r.status === "active"), history },
    llm,
  );

  // Only write new suggestions: a failed LLM batch must not wipe earlier ones.
  for (const [id, s] of result.suggestions) {
    await appDb
      .update(stagedExpenses)
      .set({
        suggestedCategoryId: s.categoryId,
        suggestionConfidence: s.confidence,
        suggestionReason: s.reason,
        suggestionSource: s.source,
      })
      .where(and(eq(stagedExpenses.id, id), eq(stagedExpenses.userId, userId)));
  }

  return {
    analyzed: rows.length,
    byRule: result.byRule,
    byHistory: result.byHistory,
    byLlm: result.byLlm,
    unresolved: rows.length - result.suggestions.size,
    skippedPrivate: result.skippedPrivate,
    llmFailedBatches: result.llmFailedBatches,
    llmEnabled: llm !== null,
  };
}

/**
 * Removed (not skipped) bank rows must come back on the next sync. Forget their refs, and
 * reset the sync time of the accounts with their source, so the next sync fetches from the
 * import-from date again. Still-staged and committed rows keep their refs, so nothing doubles.
 */
export async function releaseBankRows(
  db: Db,
  userId: string,
  rows: { bankRef: string | null; source: string | null }[],
): Promise<void> {
  const bankRows = rows.filter((r) => r.bankRef);
  if (bankRows.length === 0) return;
  await db.delete(bankTransactionRefs).where(and(
    eq(bankTransactionRefs.userId, userId),
    inArray(bankTransactionRefs.ref, bankRows.map((r) => r.bankRef!)),
  ));
  const sources = [...new Set(bankRows.map((r) => r.source).filter((s): s is string => !!s))];
  if (sources.length === 0) return;
  // ponytail: resets every account with the source; match the account key in the ref if
  // one source ever spans several accounts with very different sync times.
  await db.update(bankAccounts).set({ lastSyncedAt: null }).where(and(
    eq(bankAccounts.userId, userId),
    inArray(bankAccounts.source, sources),
  ));
}
