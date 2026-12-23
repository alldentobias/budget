/**
 * Enable Banking client and mapping. All HTTP calls are stubbed; no bank is called.
 * Run with: deno task test
 */
import { assert, assertEquals, assertRejects } from "@std/assert/mod.ts";
import { afterEach, beforeAll, describe, it } from "@std/testing/bdd.ts";
import {
  consentValidUntil,
  createJwt,
  EbTransaction,
  EnableBankingConfig,
  EnableBankingError,
  fetchTransactions,
  findPendingConnection,
  importPrivateKey,
  isSupportedBank,
  mapTransactions,
  STATE_TTL_MS,
  syncDateFrom,
  toMinorUnits,
} from "../lib/enable-banking.ts";

const realFetch = globalThis.fetch;
let config: EnableBankingConfig;
let publicKey: CryptoKey;

function base64UrlDecode(part: string): Uint8Array<ArrayBuffer> {
  const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(b64 + "=".repeat((4 - b64.length % 4) % 4)), (c) => c.charCodeAt(0));
}

function decodeJson(part: string): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(base64UrlDecode(part)));
}

/** Replaces fetch. Each call gets the next response; the requests are recorded. */
function stubFetch(responses: Array<{ status?: number; body: unknown }>): Request[] {
  const requests: Request[] = [];
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    requests.push(new Request(input, init));
    const next = responses.shift();
    if (!next) throw new Error("unexpected fetch");
    return Promise.resolve(Response.json(next.body, { status: next.status ?? 200 }));
  };
  return requests;
}

function tx(overrides: Partial<EbTransaction> = {}): EbTransaction {
  return {
    entry_reference: "ref-1",
    transaction_amount: { amount: "123.45", currency: "NOK" },
    credit_debit_indicator: "DBIT",
    status: "BOOK",
    booking_date: "2026-12-10",
    remittance_information: ["REMA 1000", "OSLO"],
    ...overrides,
  };
}

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const pem = `-----BEGIN PRIVATE KEY-----\n${
    btoa(String.fromCharCode(...der)).replace(/(.{64})/g, "$1\n")
  }\n-----END PRIVATE KEY-----\n`;
  config = {
    appId: "app-123",
    privateKey: await importPrivateKey(pem),
    redirectUrl: "https://budget.example/api/bank/callback",
  };
  publicKey = pair.publicKey;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("JWT", () => {
  it("is RS256 with kid = app id and the Enable Banking claims", async () => {
    const now = Date.UTC(2026, 11, 17);
    const [header, payload, signature] = (await createJwt(config, now)).split(".");

    assertEquals(decodeJson(header), { alg: "RS256", typ: "JWT", kid: "app-123" });
    const claims = decodeJson(payload);
    assertEquals(claims.iss, "enablebanking.com");
    assertEquals(claims.aud, "api.enablebanking.com");
    assertEquals(claims.iat, now / 1000);
    assert((claims.exp as number) - (claims.iat as number) <= 86_400);
    assert(
      await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        publicKey,
        base64UrlDecode(signature),
        new TextEncoder().encode(`${header}.${payload}`),
      ),
    );
  });

  it("refuses a PKCS#1 key with a clear message", async () => {
    await assertRejects(
      () =>
        importPrivateKey("-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----"),
      Error,
      "openssl pkcs8",
    );
  });
});

describe("callback state", () => {
  const now = new Date("2026-12-17T12:00:00Z");
  const row = { id: "c1", authState: "a".repeat(64), createdAt: new Date(now.getTime() - 60_000) };

  it("accepts the stored state", () => {
    assertEquals(findPendingConnection([row], "a".repeat(64), now), row);
  });

  it("refuses a mismatch, a missing state and a used state", () => {
    assertEquals(findPendingConnection([row], "b".repeat(64), now), undefined);
    assertEquals(findPendingConnection([row], "a".repeat(63), now), undefined);
    assertEquals(findPendingConnection([row], undefined, now), undefined);
    assertEquals(findPendingConnection([{ ...row, authState: null }], "", now), undefined);
  });

  it("refuses an expired state", () => {
    const old = { ...row, createdAt: new Date(now.getTime() - STATE_TTL_MS - 1) };
    assertEquals(findPendingConnection([old], "a".repeat(64), now), undefined);
  });
});

describe("fetchTransactions", () => {
  it("follows continuation_key until it is empty, with a signed request", async () => {
    const requests = stubFetch([
      { body: { transactions: [tx({ entry_reference: "1" })], continuation_key: "page-2" } },
      { body: { transactions: [tx({ entry_reference: "2" })], continuation_key: null } },
    ]);

    const result = await fetchTransactions(config, "acc-uid", "2026-12-01");

    assertEquals(result.map((t) => t.entry_reference), ["1", "2"]);
    assertEquals(requests.length, 2);
    const first = new URL(requests[0].url);
    assertEquals(first.pathname, "/accounts/acc-uid/transactions");
    assertEquals(first.searchParams.get("date_from"), "2026-12-01");
    assertEquals(first.searchParams.get("continuation_key"), null);
    assertEquals(new URL(requests[1].url).searchParams.get("continuation_key"), "page-2");
    assert(requests[0].headers.get("Authorization")?.startsWith("Bearer ey"));
  });

  it("raises an error with the status and code, and no request values", async () => {
    stubFetch([{ status: 401, body: { error: "EXPIRED_SESSION", detail: "acc-uid" } }]);
    const error = await assertRejects(
      () => fetchTransactions(config, "acc-uid", "2026-12-01"),
      EnableBankingError,
    );
    assertEquals(error.status, 401);
    assertEquals(error.code, "EXPIRED_SESSION");
    assert(!error.message.includes("acc-uid"));
  });
});

describe("mapTransactions", () => {
  const account = { source: "DNB Debit", syncFrom: "2026-12-01", accountKey: "acc" };

  it("maps a booked debit to the extractor shape", () => {
    const [row] = mapTransactions([tx()], account);
    assertEquals(row.date, "2026-12-10");
    assertEquals(row.title, "REMA 1000 OSLO");
    assertEquals(row.amount, 12345);
    assertEquals(row.source, "DNB Debit");
    assertEquals(row.isShared, false);
    assertEquals(row.sortIndex, 0);
    assertEquals(row.bankRef, "DNB Debit:acc:ref-1");
    assertEquals(JSON.parse(row.raw_data!).entry_reference, "ref-1");
  });

  it("keeps only BOOK + DBIT on or after the cutover date", () => {
    const rows = mapTransactions([
      tx({ entry_reference: "credit", credit_debit_indicator: "CRDT" }),
      tx({ entry_reference: "pending", status: "PDNG" }),
      tx({ entry_reference: "before", booking_date: "2026-11-30" }),
      tx({ entry_reference: "kept" }),
    ], account);
    assertEquals(rows.map((r) => r.bankRef), ["DNB Debit:acc:kept"]);
  });

  it("uses fallback dates, title and refs", () => {
    const [row] = mapTransactions([
      tx({
        entry_reference: null,
        booking_date: null,
        transaction_date: "2026-12-05",
        remittance_information: [],
        creditor: { name: "Kiwi" },
      }),
    ], account);
    assertEquals(row.date, "2026-12-05");
    assertEquals(row.title, "Kiwi");
    assertEquals(row.bankRef, "DNB Debit:acc:2026-12-05:12345:Kiwi#0");
  });

  it("keeps two identical purchases without entry_reference, drops a repeated ref", () => {
    const same = tx({ entry_reference: null });
    const rows = mapTransactions([same, same, tx(), tx()], account);
    assertEquals(rows.map((r) => r.bankRef).sort(), [
      "DNB Debit:acc:2026-12-10:12345:REMA 1000 OSLO#0",
      "DNB Debit:acc:2026-12-10:12345:REMA 1000 OSLO#1",
      "DNB Debit:acc:ref-1",
    ]);
  });

  it("gives the same entry_reference on two accounts different refs", () => {
    const a = mapTransactions([tx()], account);
    const b = mapTransactions([tx()], { ...account, accountKey: "other" });
    assert(a[0].bankRef !== b[0].bankRef);
  });

  it("marks common accounts as shared, sorts by date and sets sortIndex", () => {
    const rows = mapTransactions([
      tx({ entry_reference: "late", booking_date: "2026-12-12" }),
      tx({ entry_reference: "early", booking_date: "2026-12-02" }),
    ], { source: "SB1 Common", syncFrom: "2026-12-01", accountKey: "acc" });
    assertEquals(rows.map((r) => [r.bankRef, r.sortIndex, r.isShared]), [
      ["SB1 Common:acc:early", 0, true],
      ["SB1 Common:acc:late", 1, true],
    ]);
  });

  it("skips rows with no date or a bad amount", () => {
    const rows = mapTransactions([
      tx({ booking_date: null, value_date: null, transaction_date: null }),
      tx({ transaction_amount: { amount: "abc", currency: "NOK" } }),
    ], account);
    assertEquals(rows, []);
  });
});

describe("helpers", () => {
  it("offers only the banks that have a source", () => {
    for (
      const name of ["DNB", "SpareBank 1 Østlandet", "Handelsbanken", "SAS EuroBonus Mastercard"]
    ) {
      assert(isSupportedBank(name), name);
    }
    for (const name of ["Nordea", "Coop Mastercard", "Sbanken"]) {
      assert(!isSupportedBank(name), name);
    }
  });

  it("converts decimal strings to positive minor units", () => {
    assertEquals(toMinorUnits("-123.45"), 12345);
    assertEquals(toMinorUnits("100"), 10000);
    assertEquals(toMinorUnits("0.5"), 50);
    assertEquals(toMinorUnits("1.005"), 101);
    assertEquals(toMinorUnits("12,50"), null);
  });

  it("starts the sync at the cutover, then a week before the last sync", () => {
    assertEquals(syncDateFrom("2026-12-01", null), "2026-12-01");
    assertEquals(syncDateFrom("2026-12-01", new Date("2026-12-20T03:00:00Z")), "2026-12-13");
    assertEquals(syncDateFrom("2026-12-10", new Date("2026-12-12T03:00:00Z")), "2026-12-10");
  });

  it("asks for a consent shorter than the bank maximum", () => {
    const now = new Date("2026-12-17T00:00:00Z");
    const until = consentValidUntil(
      { name: "DNB", country: "NO", maximum_consent_validity: 15_552_000 },
      now,
    );
    assertEquals(until.getTime() - now.getTime(), (15_552_000 - 3600) * 1000);
  });
});
