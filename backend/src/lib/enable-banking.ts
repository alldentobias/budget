/**
 * Enable Banking API client and transaction mapping.
 *
 * This module does not import the database, so its tests run without Postgres.
 * Never log authorisation codes, session ids, account uids or JWTs: error
 * messages here name the operation only.
 */
import { create } from "djwt";
import type { ExtractedTransaction } from "./staging.ts";

export const API_BASE = "https://api.enablebanking.com";

/** Callback state is valid for this long after POST /api/bank/connect. */
export const STATE_TTL_MS = 30 * 60 * 1000;

/** A stalled Enable Banking call fails after this, so requests and the cron job end. */
export const REQUEST_TIMEOUT_MS = 20_000;

/**
 * Banks allow about 4 unattended fetches per account per day (PSD2). An account synced
 * more recently than this is skipped.
 */
export const MIN_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Days of overlap with the previous sync. Late-booked rows are caught; refs stop repeats. */
export const SYNC_OVERLAP_DAYS = 7;

/** The extractor source names, and whether the account is shared (common account). */
export const BANK_SOURCES: Record<string, boolean> = {
  "DNB Debit": false,
  "DNB Common": true,
  "DNB Credit": false,
  "SB1 Debit": false,
  "SB1 Common": true,
  "SB1 Credit": false,
  "Handelsbanken Account": false,
  "Handelsbanken Credit": false,
  "SAS Mastercard": false,
};

/**
 * Banks that the settings UI offers. SpareBank 1 has one ASPSP per region.
 * Only sandbox applications list "Mock ASPSP", so it is used for local tests.
 */
export function isSupportedBank(aspspName: string): boolean {
  return /^(dnb|handelsbanken|sparebank ?1|sas eurobonus|mock aspsp)\b/i.test(aspspName.trim());
}

export interface EnableBankingConfig {
  appId: string;
  privateKey: CryptoKey;
  redirectUrl: string;
}

export interface Aspsp {
  name: string;
  country: string;
  maximum_consent_validity: number; // seconds
}

export interface SessionAccount {
  uid?: string;
  identification_hash?: string;
  name?: string;
  currency?: string;
  account_id?: { iban?: string };
}

export interface SessionResponse {
  session_id: string;
  accounts: SessionAccount[];
  access?: { valid_until?: string };
}

export interface EbTransaction {
  entry_reference?: string | null;
  transaction_amount: { amount: string; currency: string };
  credit_debit_indicator: string;
  status: string;
  booking_date?: string | null;
  value_date?: string | null;
  transaction_date?: string | null;
  remittance_information?: string[] | null;
  creditor?: { name?: string | null } | null;
}

/** An API error. The message names the operation, not ids or codes. */
export class EnableBankingError extends Error {
  constructor(
    public status: number,
    public code: string | undefined,
    operation: string,
  ) {
    super(`Enable Banking ${operation} failed (HTTP ${status}${code ? ` ${code}` : ""})`);
    this.name = "EnableBankingError";
  }
}

/** Imports a PKCS#8 PEM RSA key for RS256 signing. */
export async function importPrivateKey(pem: string): Promise<CryptoKey> {
  if (pem.includes("BEGIN RSA PRIVATE KEY")) {
    throw new Error(
      "Enable Banking key is PKCS#1. Convert it: openssl pkcs8 -topk8 -nocrypt -in key.pem -out key.pkcs8.pem",
    );
  }
  const match = pem.match(/-----BEGIN PRIVATE KEY-----([\s\S]+?)-----END PRIVATE KEY-----/);
  if (!match) {
    throw new Error("Enable Banking key is not a PEM PKCS#8 private key");
  }
  const der = Uint8Array.from(atob(match[1].replace(/\s+/g, "")), (ch) => ch.charCodeAt(0));
  return await crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

let configPromise: Promise<EnableBankingConfig | null> | undefined;

/**
 * Reads ENABLE_BANKING_APP_ID, ENABLE_BANKING_PRIVATE_KEY_PATH and
 * ENABLE_BANKING_REDIRECT_URL. Returns null when the feature is not configured.
 */
export function getConfig(): Promise<EnableBankingConfig | null> {
  configPromise ??= (async () => {
    const appId = Deno.env.get("ENABLE_BANKING_APP_ID");
    const keyPath = Deno.env.get("ENABLE_BANKING_PRIVATE_KEY_PATH");
    const redirectUrl = Deno.env.get("ENABLE_BANKING_REDIRECT_URL");
    if (!appId || !keyPath || !redirectUrl) {
      if (appId || redirectUrl) {
        const missing = Object.entries({
          ENABLE_BANKING_APP_ID: appId,
          ENABLE_BANKING_PRIVATE_KEY_PATH: keyPath,
          ENABLE_BANKING_REDIRECT_URL: redirectUrl,
        }).filter(([, value]) => !value).map(([name]) => name);
        console.error(`Enable Banking disabled: ${missing.join(", ")} not set`);
      }
      return null;
    }
    try {
      const privateKey = await importPrivateKey(await Deno.readTextFile(keyPath));
      return { appId, privateKey, redirectUrl };
    } catch (error) {
      console.error(`Enable Banking disabled: ${(error as Error).message}`);
      return null;
    }
  })();
  return configPromise;
}

/** Creates the RS256 JWT that authenticates the application (1 h lifetime, max is 24 h). */
export async function createJwt(
  config: EnableBankingConfig,
  nowMs: number = Date.now(),
): Promise<string> {
  const iat = Math.floor(nowMs / 1000);
  return await create(
    { alg: "RS256", typ: "JWT", kid: config.appId },
    { iss: "enablebanking.com", aud: "api.enablebanking.com", iat, exp: iat + 3600 },
    config.privateKey,
  );
}

async function request<T>(
  config: EnableBankingConfig,
  operation: string,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${await createJwt(config)}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    // Keep only the error code. The body can echo request values.
    const errorBody = await response.json().catch(() => ({}));
    const code = typeof errorBody?.error === "string" ? errorBody.error : undefined;
    throw new EnableBankingError(response.status, code, operation);
  }
  return await response.json() as T;
}

export async function getAspsps(config: EnableBankingConfig, country = "NO"): Promise<Aspsp[]> {
  const result = await request<{ aspsps: Aspsp[] }>(
    config,
    "list banks",
    "GET",
    `/aspsps?country=${encodeURIComponent(country)}&psu_type=personal`,
  );
  return result.aspsps;
}

/** Starts consent. Returns the bank URL that the user must open. */
export async function startAuth(
  config: EnableBankingConfig,
  params: { aspsp: Aspsp; state: string; validUntil: Date },
): Promise<string> {
  const result = await request<{ url: string }>(config, "start authorisation", "POST", "/auth", {
    access: { valid_until: params.validUntil.toISOString() },
    aspsp: { name: params.aspsp.name, country: params.aspsp.country },
    state: params.state,
    redirect_url: config.redirectUrl,
    psu_type: "personal",
  });
  return result.url;
}

/** Valid-until for a new consent: the bank maximum minus 1 h for clock skew. */
export function consentValidUntil(aspsp: Aspsp, now: Date): Date {
  const seconds = Math.max(aspsp.maximum_consent_validity - 3600, 3600);
  return new Date(now.getTime() + seconds * 1000);
}

export async function createSession(
  config: EnableBankingConfig,
  code: string,
): Promise<SessionResponse> {
  return await request<SessionResponse>(config, "create session", "POST", "/sessions", { code });
}

export async function getSessionStatus(
  config: EnableBankingConfig,
  sessionId: string,
): Promise<string> {
  const result = await request<{ status: string }>(
    config,
    "get session",
    "GET",
    `/sessions/${encodeURIComponent(sessionId)}`,
  );
  return result.status;
}

/** Fetches all transactions from dateFrom, and follows continuation_key until it is empty. */
export async function fetchTransactions(
  config: EnableBankingConfig,
  accountUid: string,
  dateFrom: string,
): Promise<EbTransaction[]> {
  const all: EbTransaction[] = [];
  let continuationKey: string | undefined;
  // ponytail: page cap stops a bank that repeats its key; raise it if a real account hits it
  for (let page = 0; page < 200; page++) {
    const params = new URLSearchParams({ date_from: dateFrom });
    if (continuationKey) params.set("continuation_key", continuationKey);
    const result = await request<
      { transactions: EbTransaction[]; continuation_key?: string | null }
    >(
      config,
      "fetch transactions",
      "GET",
      `/accounts/${encodeURIComponent(accountUid)}/transactions?${params}`,
    );
    all.push(...result.transactions);
    continuationKey = result.continuation_key ?? undefined;
    if (!continuationKey) return all;
  }
  throw new Error("Enable Banking fetch transactions: too many pages");
}

/** Compares two strings in constant time for equal lengths. */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Finds the pending connection of the logged-in user that started this callback.
 * Refuses a missing, mismatched or expired state.
 */
export function findPendingConnection<T extends { authState: string | null; createdAt: Date }>(
  pending: T[],
  state: string | undefined,
  now: Date,
): T | undefined {
  if (!state) return undefined;
  return pending.find((row) =>
    row.authState !== null &&
    safeEqual(row.authState, state) &&
    now.getTime() - row.createdAt.getTime() <= STATE_TTL_MS
  );
}

/** Converts a decimal string ("-123.45") to positive minor units, half up. Null if invalid. */
export function toMinorUnits(amount: string): number | null {
  const match = amount.trim().match(/^[-+]?(\d+)(?:\.(\d+))?$/);
  if (!match) return null;
  const decimals = (match[2] ?? "").padEnd(3, "0");
  const value = Number(match[1]) * 100 + Number(decimals.slice(0, 2));
  return decimals[2] >= "5" ? value + 1 : value;
}

/** The first date to fetch: the cutover date, or the last sync minus the overlap. */
export function syncDateFrom(syncFrom: string, lastSyncedAt: Date | null): string {
  if (!lastSyncedAt) return syncFrom;
  const overlap = new Date(lastSyncedAt.getTime() - SYNC_OVERLAP_DAYS * 86_400_000)
    .toISOString().slice(0, 10);
  return overlap > syncFrom ? overlap : syncFrom;
}

export interface MappedTransaction extends ExtractedTransaction {
  bankRef: string;
}

/**
 * Maps Enable Banking transactions to the extractor output.
 * Keeps booked outgoing rows (BOOK + DBIT) on or after syncFrom, like the file
 * extractors, which keep only outgoing rows.
 */
export function mapTransactions(
  transactions: EbTransaction[],
  account: { source: string; syncFrom: string; accountKey: string },
): MappedTransaction[] {
  const isShared = BANK_SOURCES[account.source] ?? false;
  const seen = new Map<string, number>();
  const mapped: MappedTransaction[] = [];

  for (const tx of transactions) {
    if (tx.status !== "BOOK" || tx.credit_debit_indicator !== "DBIT") continue;
    const date = tx.booking_date ?? tx.transaction_date ?? tx.value_date;
    if (!date || date < account.syncFrom) continue;
    const amount = toMinorUnits(tx.transaction_amount?.amount ?? "");
    if (amount === null) continue;
    const title = ((tx.remittance_information ?? []).join(" ").trim() ||
      tx.creditor?.name?.trim() || "Unknown").slice(0, 255);

    // entry_reference is unique only per account, so the ref includes the account.
    // Without it, two identical purchases on one day differ only by their order.
    const prefix = `${account.source}:${account.accountKey}`;
    const key = tx.entry_reference
      ? `${prefix}:${tx.entry_reference}`
      : `${prefix}:${date}:${amount}:${title}`;
    const count = seen.get(key) ?? 0;
    seen.set(key, count + 1);
    if (tx.entry_reference && count > 0) continue; // the same row twice in one response
    const bankRef = (tx.entry_reference ? key : `${key}#${count}`).slice(0, 512);

    mapped.push({
      date,
      title,
      amount,
      source: account.source,
      isShared,
      raw_data: JSON.stringify(tx),
      bankRef,
    });
  }

  mapped.sort((a, b) => a.date.localeCompare(b.date));
  return mapped.map((tx, sortIndex) => ({ ...tx, sortIndex }));
}
