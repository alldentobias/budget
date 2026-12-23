import { Hono } from "hono";
import { z } from "zod";
import { and, eq, sql } from "drizzle-orm";
import { categoryRules, db, stagedExpenses } from "../db/index.ts";
import { authMiddleware } from "../middleware/auth.ts";
import { budgetData, categoryBelongsTo } from "../lib/budget-data.ts";
import { isPrivateTitle, merchantKey } from "../lib/categorize.ts";

const rulesRoutes = new Hono();
rulesRoutes.use("*", authMiddleware);

const ruleSchema = z.object({
  pattern: z.string().trim().min(2).max(100),
  categoryId: z.string().uuid(),
});

rulesRoutes.get("/", async (c) => {
  const user = c.get("user");
  const rules = await db.query.categoryRules.findMany({
    where: eq(categoryRules.userId, user.id),
    orderBy: (r, { asc }) => [asc(r.createdAt)],
  });
  return c.json(rules);
});

rulesRoutes.post("/", async (c) => {
  const parsed = ruleSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ message: "Invalid input", errors: parsed.error.errors }, 400);
  }
  const rule = await budgetData.createRule(c.get("user").id, { ...parsed.data, status: "active" });
  if (!rule) return c.json({ message: "Category not found" }, 404);
  return c.json(rule, 201);
});

// "Make rule" from a reviewed staged row: pattern = merchant key of its title.
rulesRoutes.post("/from-staged", async (c) => {
  const user = c.get("user");
  const parsed = z.object({ stagedId: z.string().uuid() }).safeParse(
    await c.req.json().catch(() => null),
  );
  if (!parsed.success) {
    return c.json({ message: "Invalid input", errors: parsed.error.errors }, 400);
  }
  const staged = await db.query.stagedExpenses.findFirst({
    where: and(eq(stagedExpenses.id, parsed.data.stagedId), eq(stagedExpenses.userId, user.id)),
  });
  if (!staged) return c.json({ message: "Staged expense not found" }, 404);
  if (!staged.categoryId) return c.json({ message: "Set a category first" }, 400);
  // Rules are visible to agents (MCP get_rules): no patterns from transfers or person payments.
  if (isPrivateTitle(staged.title)) {
    return c.json({ message: "Rules are not created from transfers or personal payments" }, 400);
  }

  if (!(await categoryBelongsTo(user.id, staged.categoryId))) {
    return c.json({ message: "Category not found" }, 404);
  }
  const pattern = merchantKey(staged.title);
  if (pattern.length < 3 || pattern.length > 100) {
    return c.json(
      { message: "No clear merchant name in this text; add the rule in Settings" },
      400,
    );
  }
  const existing = await db.query.categoryRules.findFirst({
    where: and(
      eq(categoryRules.userId, user.id),
      sql`lower(${categoryRules.pattern}) = ${pattern}`,
    ),
  });
  if (existing) {
    const [updated] = await db
      .update(categoryRules)
      .set({ categoryId: staged.categoryId, status: "active" })
      .where(eq(categoryRules.id, existing.id))
      .returning();
    return c.json(updated, 201);
  }
  const rule = await budgetData.createRule(user.id, {
    pattern,
    categoryId: staged.categoryId,
    status: "active",
  });
  return c.json(rule, 201);
});

rulesRoutes.put("/:id", async (c) => {
  const user = c.get("user");
  const parsed = ruleSchema.partial().extend({ status: z.literal("active").optional() })
    .safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ message: "Invalid input", errors: parsed.error.errors }, 400);
  }
  const data = parsed.data;
  if (Object.keys(data).length === 0) return c.json({ message: "Nothing to update" }, 400);
  if (data.categoryId && !(await categoryBelongsTo(user.id, data.categoryId))) {
    return c.json({ message: "Category not found" }, 404);
  }
  const [updated] = await db
    .update(categoryRules)
    .set(data)
    .where(and(eq(categoryRules.id, c.req.param("id")), eq(categoryRules.userId, user.id)))
    .returning();
  if (!updated) return c.json({ message: "Rule not found" }, 404);
  return c.json(updated);
});

rulesRoutes.delete("/:id", async (c) => {
  const user = c.get("user");
  const deleted = await db
    .delete(categoryRules)
    .where(and(eq(categoryRules.id, c.req.param("id")), eq(categoryRules.userId, user.id)))
    .returning();
  if (deleted.length === 0) return c.json({ message: "Rule not found" }, 404);
  return c.body(null, 204);
});

export { rulesRoutes };
