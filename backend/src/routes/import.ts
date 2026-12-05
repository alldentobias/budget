import { Hono } from "hono";
import { z } from "zod";
import { db, expenses, stagedExpenses } from "../db/index.ts";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { authMiddleware } from "../middleware/auth.ts";
import { budgetData, isoDate } from "../lib/budget-data.ts";
import { categorize } from "../lib/categorize.ts";
import { classifierFromEnv } from "../lib/llm.ts";

const importRoutes = new Hono();
importRoutes.use("*", authMiddleware);

const PYTHON_SERVICE_URL = Deno.env.get("PYTHON_SERVICE_URL") ||
  "http://localhost:8001";

// Helper to get yearMonth from a date string
function dateToYearMonth(dateStr: string): number {
  const date = new Date(dateStr);
  return date.getFullYear() * 100 + (date.getMonth() + 1);
}

// Get available extractors from Python service
importRoutes.get("/extractors", async (c) => {
  try {
    const response = await fetch(`${PYTHON_SERVICE_URL}/extractors`);
    if (!response.ok) {
      throw new Error("Failed to fetch extractors");
    }
    return c.json(await response.json());
  } catch (error) {
    console.error("Fetch extractors error:", error);
    return c.json({ extractors: [] });
  }
});

// Upload and extract transactions
importRoutes.post("/upload", async (c) => {
  try {
    const user = c.get("user");
    const formData = await c.req.formData();
    const file = formData.get("file") as File;
    const extractor = formData.get("extractor") as string;
    const yearMonthStr = formData.get("yearMonth") as string;
    const targetYearMonth = yearMonthStr ? parseInt(yearMonthStr) : null;

    if (!file || !extractor) {
      return c.json({ message: "File and extractor are required" }, 400);
    }

    // Forward to Python service
    const pythonFormData = new FormData();
    pythonFormData.append("file", file);
    pythonFormData.append("extractor", extractor);

    const response = await fetch(`${PYTHON_SERVICE_URL}/extract`, {
      method: "POST",
      body: pythonFormData,
    });

    if (!response.ok) {
      const error = await response.json();
      return c.json(
        { message: error.detail || "Extraction failed" },
        response.status as 400 | 500,
      );
    }

    const result = await response.json();
    let transactions = result.transactions;

    // Filter transactions by target month if specified
    if (targetYearMonth) {
      transactions = transactions.filter((tx: { date: string }) => {
        const txYearMonth = dateToYearMonth(tx.date);
        return txYearMonth === targetYearMonth;
      });
    }

    // Clear existing staged expenses for this month to avoid confusion
    if (targetYearMonth) {
      await db
        .delete(stagedExpenses)
        .where(and(
          eq(stagedExpenses.userId, user.id),
          eq(stagedExpenses.yearMonth, targetYearMonth),
        ));
    }

    // Get existing expenses for the target month to check for duplicates
    const yearMonthToCheck = targetYearMonth ||
      dateToYearMonth(transactions[0]?.date || new Date().toISOString());
    const existingExpenses = await db.query.expenses.findMany({
      where: and(
        eq(expenses.userId, user.id),
        eq(expenses.yearMonth, yearMonthToCheck),
      ),
    });

    let duplicateCount = 0;
    const filteredCount = result.transactions.length - transactions.length;
    const staged = [];

    for (let i = 0; i < transactions.length; i++) {
      const tx = transactions[i];
      // Use target yearMonth if provided, otherwise calculate from date
      const yearMonth = targetYearMonth || dateToYearMonth(tx.date);

      // Amount is now in minor units (integer) from Python service
      const amount = tx.amount;
      const title = tx.title?.trim();
      const source = tx.source || null;

      // Check for duplicates: same month, amount, title, and source
      const duplicate = existingExpenses.find(
        (e) =>
          e.yearMonth === yearMonth &&
          e.amount === amount &&
          e.title?.trim() === title &&
          (e.source || null) === source,
      );

      const isDuplicate = !!duplicate;
      if (isDuplicate) duplicateCount++;

      const [stagingEntry] = await db
        .insert(stagedExpenses)
        .values({
          userId: user.id,
          date: tx.date,
          amount: amount,
          title: tx.title,
          source: tx.source || null,
          rawData: tx.raw_data || null,
          isShared: tx.isShared || false,
          isDuplicate,
          duplicateOf: duplicate?.id || null,
          yearMonth,
          collectToMe: 0,
          collectFromMe: 0,
          notes: null,
          sortIndex: tx.sortIndex, // Preserve original file order
        })
        .returning();

      staged.push(stagingEntry);
    }

    return c.json({
      success: true,
      message: `Extracted ${transactions.length} transactions`,
      staged: staged.length,
      duplicates: duplicateCount,
      filteredByMonth: filteredCount,
    });
  } catch (error) {
    console.error("Upload error:", error);
    return c.json({ message: "Upload failed" }, 500);
  }
});

// Get summary of staged expenses across all months
importRoutes.get("/staged/summary", async (c) => {
  const user = c.get("user");

  const staged = await db.query.stagedExpenses.findMany({
    where: eq(stagedExpenses.userId, user.id),
    columns: { yearMonth: true },
  });

  // Group by yearMonth and count
  const summary = staged.reduce(
    (acc, s) => {
      const existing = acc.find((x) => x.yearMonth === s.yearMonth);
      if (existing) {
        existing.count++;
      } else {
        acc.push({ yearMonth: s.yearMonth, count: 1 });
      }
      return acc;
    },
    [] as { yearMonth: number; count: number }[],
  );

  return c.json(summary);
});

// Get staged expenses by month
importRoutes.get("/staged", async (c) => {
  const user = c.get("user");
  const yearMonth = parseInt(c.req.query("yearMonth") || "0");

  const where = yearMonth
    ? and(
      eq(stagedExpenses.userId, user.id),
      eq(stagedExpenses.yearMonth, yearMonth),
    )
    : eq(stagedExpenses.userId, user.id);

  const staged = await db.query.stagedExpenses.findMany({
    where,
    with: {
      category: true,
    },
    // Sort by sortIndex to preserve original file order
    orderBy: (stagedExpenses, { asc }) => [asc(stagedExpenses.sortIndex)],
  });

  // With bigint mode: "number", amounts come back as actual numbers
  return c.json(staged);
});

// Update a staged expense
importRoutes.put("/staged/:id", async (c) => {
  try {
    const user = c.get("user");
    const stagedId = c.req.param("id");
    const body = await c.req.json();

    const data = z.object({
      categoryId: z.string().uuid().optional().nullable(),
      title: z.string().optional(),
      amount: z.number().int().optional(), // Integer in minor units
      date: z.string().optional(),
      notes: z.string().optional().nullable(),
      isShared: z.boolean().optional(),
      collectToMe: z.number().int().optional(), // Integer in minor units
      collectFromMe: z.number().int().optional(), // Integer in minor units
    }).parse(body);

    const [updated] = await db
      .update(stagedExpenses)
      .set({
        categoryId: data.categoryId !== undefined ? (data.categoryId || null) : undefined,
        title: data.title,
        amount: data.amount,
        date: data.date,
        notes: data.notes,
        isShared: data.isShared,
        collectToMe: data.collectToMe,
        collectFromMe: data.collectFromMe,
      })
      .where(
        and(
          eq(stagedExpenses.id, stagedId),
          eq(stagedExpenses.userId, user.id),
        ),
      )
      .returning();

    if (!updated) {
      return c.json({ message: "Staged expense not found" }, 404);
    }

    const result = await db.query.stagedExpenses.findFirst({
      where: eq(stagedExpenses.id, updated.id),
      with: { category: true },
    });

    return c.json(result);
  } catch (error) {
    if (error instanceof z.ZodError) {
      return c.json({ message: "Invalid input", errors: error.errors }, 400);
    }
    console.error("Update staged error:", error);
    return c.json({ message: "Failed to update staged expense" }, 500);
  }
});

// Delete a staged expense
importRoutes.delete("/staged/:id", async (c) => {
  const user = c.get("user");
  const stagedId = c.req.param("id");

  const deleted = await db
    .delete(stagedExpenses)
    .where(
      and(eq(stagedExpenses.id, stagedId), eq(stagedExpenses.userId, user.id)),
    )
    .returning();

  if (deleted.length === 0) {
    return c.json({ message: "Staged expense not found" }, 404);
  }

  return c.body(null, 204);
});

// Clear all staged expenses for a month
importRoutes.post("/staged/clear", async (c) => {
  const user = c.get("user");
  const body = await c.req.json();
  const { yearMonth } = z.object({
    yearMonth: z.number(),
  }).parse(body);

  const deleted = await db
    .delete(stagedExpenses)
    .where(
      and(
        eq(stagedExpenses.userId, user.id),
        eq(stagedExpenses.yearMonth, yearMonth),
      ),
    )
    .returning();

  return c.json({ deleted: deleted.length });
});

// One analyze run per user at a time: a double click must not pay for the LLM twice.
// ponytail: in-process set; move to the DB if the backend ever runs as several instances.
const analyzing = new Set<string>();

// Propose a category for each uncategorised staged expense of the month.
// Rules and history first; the LLM (if configured) only for the rest.
importRoutes.post("/staged/analyze", async (c) => {
  const user = c.get("user");
  const parsed = z.object({ yearMonth: z.number().int() })
    .safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ message: "Invalid input", errors: parsed.error.errors }, 400);
  }
  const { yearMonth } = parsed.data;
  if (analyzing.has(user.id)) {
    return c.json({ message: "Analysis already running" }, 409);
  }
  analyzing.add(user.id);

  try {
    const rows = await db.query.stagedExpenses.findMany({
      where: and(
        eq(stagedExpenses.userId, user.id),
        eq(stagedExpenses.yearMonth, yearMonth),
        eq(stagedExpenses.isDuplicate, false),
      ),
    });
    // Every click re-evaluates the uncategorised rows, so new rules and descriptions take effect.
    // Rows the user already categorised are left alone.
    const targets = rows.filter((r) => !r.categoryId);

    const [categoryList, rules, history] = await Promise.all([
      budgetData.listCategories(user.id),
      budgetData.listRules(user.id),
      budgetData.listHistory(user.id),
    ]);
    const llm = classifierFromEnv();
    const result = await categorize(
      targets.map((r) => ({ id: r.id, title: r.title, amount: r.amount, date: isoDate(r.date) })),
      { categories: categoryList, rules: rules.filter((r) => r.status === "active"), history },
      llm,
    );

    // Only write new suggestions: a failed LLM batch must not wipe earlier ones.
    for (const [id, s] of result.suggestions) {
      await db
        .update(stagedExpenses)
        .set({
          suggestedCategoryId: s.categoryId,
          suggestionConfidence: s.confidence,
          suggestionReason: s.reason,
          suggestionSource: s.source,
        })
        .where(and(eq(stagedExpenses.id, id), eq(stagedExpenses.userId, user.id)));
    }

    return c.json({
      analyzed: targets.length,
      byRule: result.byRule,
      byHistory: result.byHistory,
      byLlm: result.byLlm,
      unresolved: targets.length - result.suggestions.size,
      skippedPrivate: result.skippedPrivate,
      llmFailedBatches: result.llmFailedBatches,
      llmEnabled: llm !== null,
    });
  } catch (error) {
    console.error("Analyze error:", error);
    return c.json({ message: "Failed to analyze transactions" }, 500);
  } finally {
    analyzing.delete(user.id);
  }
});

// Accept suggestions: copy suggested_category_id into category_id for the given rows.
importRoutes.post("/staged/accept", async (c) => {
  const user = c.get("user");
  const parsed = z.object({ ids: z.array(z.string().uuid()).min(1).max(2000) })
    .safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ message: "Invalid input", errors: parsed.error.errors }, 400);
  }
  const accepted = await db
    .update(stagedExpenses)
    .set({ categoryId: sql`${stagedExpenses.suggestedCategoryId}` })
    .where(and(
      eq(stagedExpenses.userId, user.id),
      inArray(stagedExpenses.id, parsed.data.ids),
      isNotNull(stagedExpenses.suggestedCategoryId),
    ))
    .returning({ id: stagedExpenses.id });
  return c.json({ accepted: accepted.length });
});

// Commit staged expenses to expenses table
importRoutes.post("/commit", async (c) => {
  try {
    const user = c.get("user");
    const body = await c.req.json();
    const { yearMonth } = z.object({
      yearMonth: z.number(),
    }).parse(body);

    // Get all non-duplicate staged expenses for this month
    const toCommit = await db.query.stagedExpenses.findMany({
      where: and(
        eq(stagedExpenses.userId, user.id),
        eq(stagedExpenses.yearMonth, yearMonth),
        eq(stagedExpenses.isDuplicate, false),
      ),
    });

    if (toCommit.length === 0) {
      return c.json({ committed: 0 });
    }

    // Insert into expenses
    for (const staged of toCommit) {
      await db.insert(expenses).values({
        userId: user.id,
        categoryId: staged.categoryId,
        date: staged.date,
        amount: staged.amount,
        title: staged.title,
        notes: staged.notes,
        source: staged.source,
        sourceFile: "import",
        isShared: staged.isShared,
        collectToMe: staged.collectToMe,
        collectFromMe: staged.collectFromMe,
        yearMonth: staged.yearMonth,
      });
    }

    // Delete all staged expenses for this month
    await db
      .delete(stagedExpenses)
      .where(and(
        eq(stagedExpenses.userId, user.id),
        eq(stagedExpenses.yearMonth, yearMonth),
      ));

    return c.json({ committed: toCommit.length });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return c.json({ message: "Invalid input", errors: error.errors }, 400);
    }
    console.error("Commit error:", error);
    return c.json({ message: "Failed to commit expenses" }, 500);
  }
});

export { importRoutes };
