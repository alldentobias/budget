/**
 * Daily bank sync for all users with a bank connection. For a host crontab:
 *   docker compose -f docker-compose.hetzner.yml exec -T backend \
 *     deno run --allow-net --allow-env --allow-read src/scripts/bank-sync.ts
 */
import { eq } from "drizzle-orm";
import { bankConnections, db } from "../db/index.ts";
import { getConfig } from "../lib/enable-banking.ts";
import { syncUser } from "../lib/bank-sync.ts";

const config = await getConfig();
if (!config) {
  console.error("Enable Banking is not configured");
  Deno.exit(1);
}

const users = await db.selectDistinct({ userId: bankConnections.userId })
  .from(bankConnections)
  .where(eq(bankConnections.status, "authorized"));

let failed = false;
for (const { userId } of users) {
  const result = await syncUser(config, userId);
  console.log(
    `user ${userId}: ${result.staged} staged, ${result.suggested} suggested, ${result.accounts} synced, ${result.skipped} skipped`,
  );
  for (const error of result.errors) console.error(`user ${userId}: ${error}`);
  failed ||= result.errors.length > 0;
}

// The Postgres client keeps the process alive, so exit explicitly.
Deno.exit(failed ? 1 : 0);
