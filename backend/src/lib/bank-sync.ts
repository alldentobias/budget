/**
 * Bank sync: stores consents and stages new bank transactions through the
 * same path as file uploads. Never log session ids, account uids or codes.
 */
import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import {
  bankAccounts,
  bankConnections,
  bankTransactionRefs,
  db,
  stagedExpenses,
} from "../db/index.ts";
import {
  EnableBankingConfig,
  EnableBankingError,
  fetchTransactions,
  getSessionStatus,
  mapTransactions,
  MIN_SYNC_INTERVAL_MS,
  SessionResponse,
  syncDateFrom,
} from "./enable-banking.ts";
import { stageTransactions, suggestCategories } from "./staging.ts";

type Connection = typeof bankConnections.$inferSelect;

/**
 * Marks the connection authorized and stores its accounts. The source, cutover date
 * and last sync of an account carry over from an older consent at the same bank
 * (matched on identification_hash). Older consents at that bank are then removed.
 */
export async function saveSession(connection: Connection, session: SessionResponse): Promise<void> {
  await db.transaction(async (tx) => {
    const older = await tx.query.bankConnections.findMany({
      where: and(
        eq(bankConnections.userId, connection.userId),
        eq(bankConnections.aspspName, connection.aspspName),
        ne(bankConnections.id, connection.id),
        // Only replace finished consents. Pending or just-claimed ones from another tab can
        // still finish; /connect removes stale ones.
        inArray(bankConnections.status, ["authorized", "expired"]),
      ),
      with: { accounts: true },
    });
    const previous = new Map(
      older.flatMap((c) => c.accounts)
        .filter((a) => a.identificationHash)
        .map((a) => [a.identificationHash, a]),
    );

    await tx.update(bankConnections).set({
      status: "authorized",
      authState: null,
      sessionId: session.session_id,
      validUntil: session.access?.valid_until ? new Date(session.access.valid_until) : null,
    }).where(eq(bankConnections.id, connection.id));

    const accounts = session.accounts.filter((a) => a.uid);
    if (accounts.length > 0) {
      await tx.insert(bankAccounts).values(accounts.map((a) => {
        const old = a.identification_hash ? previous.get(a.identification_hash) : undefined;
        const iban = a.account_id?.iban;
        return {
          connectionId: connection.id,
          userId: connection.userId,
          uid: a.uid!,
          identificationHash: a.identification_hash ?? null,
          // Show only the last 4 digits of the account number in the UI.
          name: [a.name, iban ? `…${iban.slice(-4)}` : null].filter(Boolean).join(" ")
            .slice(0, 255) || "Account",
          currency: a.currency?.slice(0, 3) ?? null,
          source: old?.source ?? null,
          syncFrom: old?.syncFrom ?? new Date().toISOString().slice(0, 10),
          lastSyncedAt: old?.lastSyncedAt ?? null,
        };
      }));
    }

    if (older.length > 0) {
      await tx.delete(bankConnections).where(inArray(bankConnections.id, older.map((c) => c.id)));
    }
  });
}

export interface SyncResult {
  staged: number;
  accounts: number;
  skipped: number; // synced too recently (bank limit on unattended fetches)
  suggested: number; // staged rows that got a category suggestion
  errors: string[];
}

/** Errors that can mean the consent is gone. Checked with GET /sessions before acting. */
function isAuthFailure(error: unknown): error is EnableBankingError {
  return error instanceof EnableBankingError && [401, 403].includes(error.status);
}

/** Syncs every mapped account of the user's authorized connections. */
export async function syncUser(
  config: EnableBankingConfig,
  userId: string,
  now: Date = new Date(),
): Promise<SyncResult> {
  const result: SyncResult = { staged: 0, accounts: 0, skipped: 0, suggested: 0, errors: [] };
  const connections = await db.query.bankConnections.findMany({
    where: and(eq(bankConnections.userId, userId), eq(bankConnections.status, "authorized")),
    with: { accounts: true },
  });

  for (const connection of connections) {
    if (!connection.sessionId || (connection.validUntil && connection.validUntil <= now)) {
      await markExpired(connection.id);
      result.errors.push(`${connection.aspspName}: consent expired, reconnect the bank`);
      continue;
    }

    for (const account of connection.accounts) {
      if (!account.source || !account.syncFrom) continue;
      if (
        account.lastSyncedAt &&
        now.getTime() - account.lastSyncedAt.getTime() < MIN_SYNC_INTERVAL_MS
      ) {
        result.skipped++;
        continue;
      }
      const { source, syncFrom } = account;
      try {
        const raw = await fetchTransactions(
          config,
          account.uid,
          syncDateFrom(syncFrom, account.lastSyncedAt),
        );
        // identification_hash survives a reconnect; the uid does not.
        const accountKey = account.identificationHash ?? account.uid;
        const mapped = mapTransactions(raw, { source, syncFrom, accountKey });

        // Ref insert, staging and the sync time commit together, so a failure loses no rows.
        result.staged += await db.transaction(async (tx) => {
          const inserted = mapped.length === 0 ? [] : await tx.insert(bankTransactionRefs)
            .values(mapped.map((m) => ({ userId, ref: m.bankRef })))
            .onConflictDoNothing()
            .returning({ ref: bankTransactionRefs.ref });
          const fresh = new Set(inserted.map((r) => r.ref));
          const toStage = mapped.filter((m) => fresh.has(m.bankRef));
          await stageTransactions(tx, userId, toStage);
          await tx.update(bankAccounts).set({ lastSyncedAt: now })
            .where(eq(bankAccounts.id, account.id));
          return toStage.length;
        });
        result.accounts++;
      } catch (error) {
        if (isAuthFailure(error) && await sessionIsGone(config, connection.sessionId)) {
          await markExpired(connection.id);
          result.errors.push(`${connection.aspspName}: consent expired, reconnect the bank`);
          break;
        }
        result.errors.push(`${account.name ?? source}: ${(error as Error).message}`);
        // Rate limited: the other accounts at this bank would fail too.
        if (error instanceof EnableBankingError && error.status === 429) break;
      }
    }
  }

  if (result.staged > 0) {
    // The rows are already staged; a failed suggestion run only means the user clicks Analyze.
    try {
      const rows = await db.query.stagedExpenses.findMany({
        where: and(
          eq(stagedExpenses.userId, userId),
          eq(stagedExpenses.isDuplicate, false),
          isNull(stagedExpenses.categoryId),
          isNull(stagedExpenses.suggestedCategoryId),
        ),
      });
      const suggestion = await suggestCategories(userId, rows);
      result.suggested = suggestion.analyzed - suggestion.unresolved;
    } catch (error) {
      result.errors.push(`Category suggestions: ${(error as Error).message}`);
    }
  }
  return result;
}

async function sessionIsGone(config: EnableBankingConfig, sessionId: string): Promise<boolean> {
  try {
    return await getSessionStatus(config, sessionId) !== "AUTHORIZED";
  } catch (error) {
    // A 4xx here also means the session is unusable. Other errors (key, network) do not.
    return error instanceof EnableBankingError && error.status >= 400 && error.status < 500 &&
      error.status !== 429 && error.status !== 401;
  }
}

async function markExpired(connectionId: string): Promise<void> {
  await db.update(bankConnections).set({ status: "expired" })
    .where(eq(bankConnections.id, connectionId));
}
