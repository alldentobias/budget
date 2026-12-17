import { Hono } from "hono";
import { z } from "zod";
import { and, eq, inArray, lt } from "drizzle-orm";
import { bankAccounts, bankConnections, db } from "../db/index.ts";
import { authMiddleware, getAuthUser } from "../middleware/auth.ts";
import {
  BANK_SOURCES,
  consentValidUntil,
  createSession,
  findPendingConnection,
  getAspsps,
  getConfig,
  isSupportedBank,
  startAuth,
  STATE_TTL_MS,
} from "../lib/enable-banking.ts";
import { saveSession, syncUser } from "../lib/bank-sync.ts";

const bankRoutes = new Hono();

// The callback lands on the API host. In dev that is :8000, so the UI base is configurable.
const FRONTEND_URL = Deno.env.get("FRONTEND_URL") ?? "";

/**
 * Bank redirect target. Trusted only through the state that was stored for the
 * logged-in user. Never log the code or the session.
 */
bankRoutes.get("/callback", async (c) => {
  const done = (result: "connected" | "error", reason?: string): Response => {
    if (reason) console.warn(`Bank callback refused: ${reason}`);
    return c.redirect(`${FRONTEND_URL}/settings?bank=${result}`);
  };

  const user = await getAuthUser(c);
  if (!user) return done("error", "not logged in");

  const pending = await db.query.bankConnections.findMany({
    where: and(eq(bankConnections.userId, user.id), eq(bankConnections.status, "pending")),
  });
  const connection = findPendingConnection(pending, c.req.query("state"), new Date());
  if (!connection) return done("error", "state missing, mismatched or expired");

  // The state is single use: claim it atomically before anything else can fail.
  const [claimed] = await db.update(bankConnections).set({ status: "failed", authState: null })
    .where(and(
      eq(bankConnections.id, connection.id),
      eq(bankConnections.status, "pending"),
      eq(bankConnections.authState, connection.authState!),
    ))
    .returning({ id: bankConnections.id });
  if (!claimed) return done("error", "state already used");

  const code = c.req.query("code");
  if (c.req.query("error") || !code) return done("error", "bank returned no code");

  const config = await getConfig();
  if (!config) return done("error", "Enable Banking is not configured");

  try {
    await saveSession(connection, await createSession(config, code));
    return done("connected");
  } catch (error) {
    return done("error", (error as Error).message);
  }
});

bankRoutes.use("*", authMiddleware);

/** Status of the feature and of the user's connections. No secrets in the response. */
bankRoutes.get("/", async (c) => {
  const user = c.get("user");
  const config = await getConfig();
  const connections = await db.query.bankConnections.findMany({
    where: and(
      eq(bankConnections.userId, user.id),
      inArray(bankConnections.status, ["authorized", "expired"]),
    ),
    with: { accounts: true },
  });

  return c.json({
    configured: config !== null,
    sources: Object.keys(BANK_SOURCES),
    connections: connections.map((conn) => ({
      id: conn.id,
      aspspName: conn.aspspName,
      status: conn.status,
      validUntil: conn.validUntil,
      accounts: conn.accounts.map((a) => ({
        id: a.id,
        name: a.name,
        currency: a.currency,
        source: a.source,
        syncFrom: a.syncFrom,
        lastSyncedAt: a.lastSyncedAt,
      })),
    })),
  });
});

/** Banks the user can connect (DNB, SpareBank 1 regions, Handelsbanken). */
bankRoutes.get("/aspsps", async (c) => {
  const config = await getConfig();
  if (!config) return c.json({ message: "Enable Banking is not configured" }, 503);
  try {
    const aspsps = await getAspsps(config);
    return c.json(aspsps.filter((a) => isSupportedBank(a.name)).map((a) => ({ name: a.name })));
  } catch (error) {
    console.error((error as Error).message);
    return c.json({ message: "Could not load the bank list" }, 502);
  }
});

/** Starts consent. Returns the bank URL; the browser goes there for BankID. */
bankRoutes.post("/connect", async (c) => {
  const user = c.get("user");
  const config = await getConfig();
  if (!config) return c.json({ message: "Enable Banking is not configured" }, 503);

  const parsed = z.object({ aspspName: z.string().min(1).max(255) }).safeParse(
    await c.req.json().catch(() => null),
  );
  if (!parsed.success) return c.json({ message: "Invalid input" }, 400);

  try {
    const aspsp = (await getAspsps(config)).find((a) =>
      a.name === parsed.data.aspspName && isSupportedBank(a.name)
    );
    if (!aspsp) return c.json({ message: "Unknown bank" }, 400);

    // Remove stale attempts. Recent ones stay, so two tabs do not cancel each other.
    await db.delete(bankConnections).where(and(
      eq(bankConnections.userId, user.id),
      inArray(bankConnections.status, ["pending", "failed"]),
      lt(bankConnections.createdAt, new Date(Date.now() - STATE_TTL_MS)),
    ));

    const now = new Date();
    const state = Array.from(
      crypto.getRandomValues(new Uint8Array(32)),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("");
    await db.insert(bankConnections).values({
      userId: user.id,
      aspspName: aspsp.name,
      aspspCountry: aspsp.country,
      status: "pending",
      authState: state,
      createdAt: now,
    });

    const url = await startAuth(config, {
      aspsp,
      state,
      validUntil: consentValidUntil(aspsp, now),
    });
    return c.json({ url });
  } catch (error) {
    console.error((error as Error).message);
    return c.json({ message: "Could not start the bank connection" }, 502);
  }
});

/** Maps an account to a source and sets its cutover date. */
bankRoutes.patch("/accounts/:id", async (c) => {
  const user = c.get("user");
  const parsed = z.object({
    source: z.enum(Object.keys(BANK_SOURCES) as [string, ...string[]]).nullable().optional(),
    syncFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
      .refine((d) => {
        const date = new Date(`${d}T00:00:00Z`);
        return !isNaN(date.getTime()) && date.toISOString().startsWith(d);
      }, "Invalid date")
      .nullable().optional(),
  }).safeParse(await c.req.json().catch(() => null));
  const id = c.req.param("id");
  if (!parsed.success || !z.string().uuid().safeParse(id).success) {
    return c.json({ message: "Invalid input" }, 400);
  }

  const { source, syncFrom } = parsed.data;
  const where = and(eq(bankAccounts.id, id), eq(bankAccounts.userId, user.id));
  const account = await db.query.bankAccounts.findFirst({ where });
  if (!account) return c.json({ message: "Account not found" }, 404);

  await db.update(bankAccounts).set({
    source,
    syncFrom,
    // A changed cutover date fetches again from that date. Refs stop duplicates.
    ...(syncFrom !== undefined && syncFrom !== account.syncFrom ? { lastSyncedAt: null } : {}),
  }).where(where);
  return c.json({ ok: true });
});

/** Fetches new transactions into the import staging area. */
bankRoutes.post("/sync", async (c) => {
  const config = await getConfig();
  if (!config) return c.json({ message: "Enable Banking is not configured" }, 503);
  return c.json(await syncUser(config, c.get("user").id));
});

export { bankRoutes };
