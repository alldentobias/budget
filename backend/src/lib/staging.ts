import { and, eq, inArray } from "drizzle-orm";
import type { PgDatabase } from "drizzle-orm/pg-core";
import type { PostgresJsQueryResultHKT } from "drizzle-orm/postgres-js";
import { expenses, stagedExpenses } from "../db/index.ts";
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
