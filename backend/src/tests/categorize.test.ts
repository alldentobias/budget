/**
 * Tests for deterministic matching and the categorisation pipeline. No DB, no network:
 * the LLM is a fixture classifier.
 * Run with: deno test --allow-env --allow-read src/tests/
 */
import { assert, assertEquals } from "https://deno.land/std@0.210.0/assert/mod.ts";
import { FakeTime } from "https://deno.land/std@0.210.0/testing/time.ts";
import {
  buildHistoryIndex,
  categorize,
  type CategoryInfo,
  findSimilar,
  type HistoryRow,
  isPrivateTitle,
  type LlmAnswer,
  type LlmRequest,
  matchHistory,
  matchRule,
  merchantKey,
  sanitizeForLlm,
} from "../lib/categorize.ts";

const GROCERIES = "c-groceries";
const CAR = "c-car";
const DINING = "c-dining";
const categories: CategoryInfo[] = [
  { id: GROCERIES, name: "Groceries", description: "Supermarkets" },
  { id: CAR, name: "Car", description: "Anything car related" },
  { id: DINING, name: "Dining", description: null },
];
const catMap = new Map(categories.map((c) => [c.id, c]));

function hist(title: string, categoryId: string, amount = -10000, date = "2026-10-01"): HistoryRow {
  return { title, amount, date, categoryId };
}

const fixture: { results: LlmAnswer[] } = JSON.parse(
  await Deno.readTextFile(new URL("./fixtures/llm-answer.json", import.meta.url)),
);

Deno.test("merchantKey groups branches and strips payment prefixes and numbers", () => {
  assertEquals(merchantKey("KIWI 505 BISLETT"), "kiwi");
  assertEquals(merchantKey("Kiwi Majorstuen"), "kiwi");
  assertEquals(merchantKey("Vipps*FLYTOGET AS"), "flytoget");
  assertEquals(merchantKey("BOLT.EU/O/2606102152"), "bolt");
  assertEquals(merchantKey("Restaurant ABC"), "restaurant abc");
});

Deno.test("matchRule: case-insensitive substring, longest pattern wins", () => {
  const rules = [
    { id: "r1", pattern: "kiwi", categoryId: GROCERIES },
    { id: "r2", pattern: "kiwi bensin", categoryId: CAR },
  ];
  assertEquals(matchRule("KIWI 505 BISLETT", rules, catMap)?.categoryId, GROCERIES);
  const s = matchRule("Kiwi Bensin Ski", rules, catMap);
  assertEquals(s?.categoryId, CAR);
  assertEquals(s?.confidence, 1);
  assertEquals(s?.source, "rule");
  assertEquals(matchRule("Rema 1000", rules, catMap), null);
});

Deno.test("matchRule: a merchant-key rule matches the normalised text too", () => {
  const rules = [{ id: "r", pattern: "restaurant abc", categoryId: DINING }];
  assertEquals(matchRule("RESTAURANT 12 ABC", rules, catMap)?.categoryId, DINING);
});

Deno.test("matchRule: patterns match at a word start only", () => {
  const rules = [{ id: "r", pattern: "ica", categoryId: GROCERIES }];
  assertEquals(matchRule("ICA Maxi 123", rules, catMap)?.categoryId, GROCERIES);
  assertEquals(matchRule("Vipps*ICA Nær AS", rules, catMap)?.categoryId, GROCERIES);
  assertEquals(matchRule("PIZZERIA CAPRICA 55", rules, catMap), null);
  assertEquals(
    matchRule("c++ (books)", [{ id: "x", pattern: "c++", categoryId: DINING }], catMap)?.categoryId,
    DINING,
  );
});

Deno.test("matchRule ignores rules whose category is gone", () => {
  assertEquals(
    matchRule("kiwi", [{ id: "r", pattern: "kiwi", categoryId: "deleted" }], catMap),
    null,
  );
});

Deno.test("matchHistory: share ≥80 % wins, single purchase gives 0.7, mixed falls through", () => {
  const index = buildHistoryIndex([
    ...Array.from({ length: 14 }, () => hist("KIWI 505 BISLETT", GROCERIES)),
    hist("Polestar Oslo", CAR),
    hist("Circle K 123", CAR),
    hist("Circle K 456", DINING),
  ]);
  const kiwi = matchHistory("Kiwi Majorstuen", index, catMap);
  assertEquals(kiwi?.categoryId, GROCERIES);
  assertEquals(kiwi?.confidence, 0.95);
  assertEquals(kiwi?.reason, 'Matches 14 earlier "kiwi" purchases → Groceries');

  const polestar = matchHistory("POLESTAR SERVICE", index, catMap);
  assertEquals(polestar?.categoryId, CAR);
  assertEquals(polestar?.confidence, 0.7);

  assertEquals(matchHistory("Circle K 789", index, catMap), null);
  assertEquals(matchHistory("Unknown shop", index, catMap), null);
});

Deno.test("findSimilar ranks same merchant first and boosts close amounts", () => {
  const rows = [
    hist("KIWI 505 BISLETT", GROCERIES, -24500, "2026-09-01"),
    hist("KIWI 100 GRUNERLOKKA", GROCERIES, -90000, "2026-10-01"),
    hist("Rema 1000", GROCERIES, -24500),
  ];
  const matches = findSimilar("Kiwi Majorstuen", -25000, rows, 10);
  assertEquals(matches.length, 2);
  assertEquals(matches[0].title, "KIWI 505 BISLETT");
  assertEquals(matches[0].score, 1.2);
});

Deno.test("privacy: transfer-like titles are flagged, numbers and e-mails are removed", () => {
  assert(isPrivateTitle("Overføring til Ola Nordmann"));
  assert(isPrivateTitle("Lønn fra Arbeidsgiver AS"));
  assert(isPrivateTitle("Vipps til Kari"));
  assert(isPrivateTitle("Vipps*Ola Nordmann"));
  assert(isPrivateTitle("Til Ola Nordmann"));
  assert(isPrivateTitle("AvtaleGiro Kari Hansen"));
  assert(isPrivateTitle("Betaling fra Ola"));
  for (
    const title of [
      "Vipps*Ola Nordmann 91234567", // digits are not a company hint
      "Vipps Ola Nordmann",
      "Vipps - Ola Nordmann",
      "Vipps*Ola",
      "PayPal *OLANORDMANN",
      "PAYPAL *SPOTIFY", // fails closed: no company suffix
      "Vipps*Maria da Silva",
      "Overf. til Ola Nordmann",
      "Overført fra Ola Nordmann",
      "Nettgiro Ola Nordmann",
      "Straksbetaling Ola",
      "Betalt til Ola",
      "Refusjon Kari",
      "Varekjøp Vipps*Ola Nordmann", // app token after a bank prefix
      "Reservert transaksjon Vipps*Ola Nordmann",
      "Ola Nordmann Vipps",
      "Zettle_*Kari Hansen", // "_" separator
      "iZettle_*Ola Nordmann",
      "Swish Ola Nordmann",
      "IZ *Ola Nordmann",
      "PP*Ola Nordmann",
    ]
  ) assert(isPrivateTitle(title), title);
  assert(!isPrivateTitle("Vipps*FLYTOGET AS"));
  assert(!isPrivateTitle("Vipps*ruter.no billett"));
  assert(!isPrivateTitle("KIWI 505 BISLETT"));
  assert(!isPrivateTitle("Varekjøp Vipps*Flytoget AS"));
  assert(!isPrivateTitle("Ppizza Oslo"));
  assertEquals(merchantKey("Varekjøp Vipps*Flytoget AS"), "flytoget");
  assert(!isPrivateTitle("BOLT.EU/O/2606102152"));
  assertEquals(sanitizeForLlm("*1234 15.01 NOK KIWI 505 BISLETT"), "NOK KIWI 505 BISLETT");
  assertEquals(sanitizeForLlm("Ref 1234-5678-9012 shop@example.com Polestar"), "Ref Polestar");
  assertEquals(sanitizeForLlm("NO9386011117947 Husleie"), "Husleie");
});

Deno.test("categorize: rule → history → LLM, exact outbound payload, per-merchant dedupe", async () => {
  const requests: LlmRequest[] = [];
  const llm = (req: LlmRequest): Promise<LlmAnswer[]> => {
    requests.push(req);
    return Promise.resolve(fixture.results);
  };
  const txs = [
    { id: "t1", title: "KIWI 505 BISLETT", amount: -24500, date: "2026-11-02" }, // rule
    { id: "t2", title: "Circle K 4021 Ski", amount: -60000, date: "2026-11-03" }, // history
    { id: "t3", title: "*4321 POLESTAR OSLO 1234567", amount: -129900, date: "2026-11-04" }, // LLM
    { id: "t4", title: "Polestar Oslo", amount: -5000, date: "2026-11-05" }, // same merchant as t3
    { id: "t5", title: "Overføring til Ola Nordmann", amount: -100000, date: "2026-11-06" }, // private
    { id: "t6", title: "Mystery Shop", amount: -1000, date: "2026-11-07" }, // LLM says none
    { id: "t7", title: "Bad Answer AS", amount: -2000, date: "2026-11-08" }, // LLM invents a name
  ];
  const result = await categorize(txs, {
    categories,
    rules: [{ id: "r1", pattern: "kiwi", categoryId: GROCERIES }],
    history: [
      hist("Circle K 123", CAR),
      hist("Circle K 456", CAR),
      hist("Overføring til Kari Nordmann", DINING),
      hist("POLESTAR SERVICE 99887766", CAR), // single match is a history hit, see below
    ],
  }, llm);

  // Polestar has one committed purchase, so it resolves from history before the LLM.
  assertEquals(result.suggestions.get("t3")?.source, "history");
  assertEquals(result.byRule, 1);
  assertEquals(result.byHistory, 3); // t2, t3, t4
  assertEquals(result.skippedPrivate, 1);
  assertEquals(requests.length, 1);
  // Exact payload: sanitised text, major-unit amount, date, hints; no ids, sources or private rows.
  assertEquals(requests[0], {
    categories: [
      { name: "Groceries", description: "Supermarkets" },
      { name: "Car", description: "Anything car related" },
      { name: "Dining", description: null },
    ],
    items: [
      { i: 0, text: "Mystery Shop", amount: -10, date: "2026-11-07", hints: [] },
      { i: 1, text: "Bad Answer AS", amount: -20, date: "2026-11-08", hints: [] },
    ],
  });
  // Fixture: i=0 → "Car" (applied to Mystery Shop), i=1 → "none", i=2 → out of range.
  assertEquals(result.suggestions.get("t6")?.categoryId, CAR);
  assertEquals(result.suggestions.get("t6")?.source, "llm");
  assertEquals(result.suggestions.get("t6")?.confidence, 0.85);
  assertEquals(result.suggestions.has("t7"), false);
  assertEquals(result.byLlm, 1);
});

Deno.test("categorize: private payment-app rows still use history, never the LLM", async () => {
  const result = await categorize(
    [{ id: "p", title: "PAYPAL *SPOTIFY", amount: -12900, date: "2026-11-01" }],
    { categories, rules: [], history: [hist("PayPal *Spotify", DINING)] },
    () => Promise.reject(new Error("must not be called")),
  );
  assertEquals(result.suggestions.get("p")?.source, "history");
  assertEquals(result.llmFailedBatches, 0);
});

Deno.test("categorize: LLM dedupes merchants and fans answers out; caps confidence at 0.9", async () => {
  let calls = 0;
  const llm = (req: LlmRequest): Promise<LlmAnswer[]> => {
    calls++;
    assertEquals(req.items.length, 1);
    assertEquals(req.items[0].text, "POLESTAR OSLO");
    return Promise.resolve([{ i: 0, category: "Car", confidence: 0.99, reason: "Car brand" }]);
  };
  const result = await categorize(
    [
      { id: "a", title: "*4321 POLESTAR OSLO 1234567", amount: -129900, date: "2026-11-04" },
      { id: "b", title: "Polestar Oslo", amount: -5000, date: "2026-11-05" },
    ],
    { categories, rules: [], history: [] },
    llm,
  );
  assertEquals(calls, 1);
  assertEquals(result.byLlm, 2);
  assertEquals(result.suggestions.get("b")?.confidence, 0.9);
});

Deno.test("categorize: a failing LLM batch leaves rows unresolved; no LLM means deterministic only", async () => {
  const txs = [{ id: "x", title: "Mystery", amount: -100, date: "2026-11-01" }];
  const ctx = { categories, rules: [], history: [] };
  const failed = await categorize(txs, ctx, () => Promise.reject(new Error("max_tokens")));
  assertEquals(failed.suggestions.size, 0);
  assertEquals(failed.llmFailedBatches, 1);
  const off = await categorize(txs, ctx, null);
  assertEquals(off.suggestions.size, 0);
});

Deno.test("categorize: a batch still waiting at the deadline is dropped and counted as failed", async () => {
  const time = new FakeTime();
  try {
    const pending = categorize(
      [{ id: "x", title: "Mystery", amount: -100, date: "2026-11-01" }],
      { categories, rules: [], history: [] },
      () => new Promise(() => {}), // provider never answers
    );
    await time.tickAsync(50_000);
    const result = await pending;
    assertEquals(result.suggestions.size, 0);
    assertEquals(result.llmFailedBatches, 1);
  } finally {
    time.restore();
  }
});
