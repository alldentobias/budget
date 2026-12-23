/**
 * Transaction categorisation: deterministic matching (rules, history) first, then an optional
 * LLM classifier for the rest. Pure module: no DB, no network. Callers pass data and the classifier.
 */

export type SuggestionSource = "rule" | "history" | "llm";

export interface CategoryInfo {
  id: string;
  name: string;
  description: string | null;
}

export interface Rule {
  id: string;
  pattern: string;
  categoryId: string;
}

export interface HistoryRow {
  title: string;
  amount: number; // minor units
  date: string;
  categoryId: string;
}

export interface TxToCategorize {
  id: string;
  title: string;
  amount: number; // minor units
  date: string;
}

export interface Suggestion {
  categoryId: string;
  confidence: number;
  reason: string;
  source: SuggestionSource;
}

/** What the model sees. Only sanitised merchant text, amount, date and category names. */
export interface LlmRequest {
  categories: { name: string; description: string | null }[];
  items: LlmItem[];
}

export interface LlmItem {
  i: number;
  text: string;
  amount: number; // major units
  date: string;
  hints: string[];
}

export interface LlmAnswer {
  i: number;
  category: string; // a category name, or "none"
  confidence: number;
  reason: string;
}

export type LlmClassifier = (req: LlmRequest) => Promise<LlmAnswer[]>;

export interface CategorizeResult {
  suggestions: Map<string, Suggestion>;
  byRule: number;
  byHistory: number;
  byLlm: number;
  skippedPrivate: number;
  llmFailedBatches: number;
}

// ponytail: fixed batch size; tune if a provider rejects long requests.
export const LLM_BATCH_SIZE = 40;
// Batches run on 3 workers. A batch still waiting at the deadline is dropped, and no batch
// starts after it, so one Analyze click answers inside a 60 s proxy timeout. Dropped and
// unstarted batches count as failed.
const LLM_CONCURRENCY = 3;
const LLM_DEADLINE_MS = 50_000;
const MAX_HINTS = 3;

const STOP_WORDS = new Set([
  "as",
  "asa",
  "ab",
  "ltd",
  "inc",
  "no",
  "com",
  "eu",
  "www",
  "nok",
  "sek",
  "eur",
  "usd",
  "varekjop",
  "varekjøp",
  "reservert",
  "transaksjon",
  "dato",
  "kurs",
  "visa",
  "betaling",
  "kjop",
  "kjøp",
]);

// First tokens too generic to identify a merchant alone ("restaurant abc" vs "restaurant xyz").
const GENERIC_FIRST = new Set([
  "restaurant",
  "cafe",
  "kafe",
  "bar",
  "butikk",
  "shop",
  "store",
  "hotel",
  "hotell",
  "the",
  "mr",
  "apotek",
  "parkering",
]);

// A payment-app token anywhere in the title ("Varekjøp Vipps*…", "Zettle_*…", "Ola Vipps"), or a
// short card-reader code before "*" ("IZ *…", "SQ *…", "PP*…"). `_` counts as a separator.
const PAYMENT_APP = new RegExp(
  "(?:^|[^a-z0-9])(?:(?:vipps|mobilepay|paypal|sumup|i?zettle|klarna|stripe|swish|revolut|twint)" +
    "(?![a-z0-9])|(?:iz|sq|pp)\\s*\\*)[\\s*_:\\-.]*",
  "gi",
);

/** Lower-cased merchant tokens without payment prefixes, numbers and filler words. */
export function merchantTokens(title: string): string[] {
  return title
    .trim()
    .replace(PAYMENT_APP, " ")
    .toLowerCase()
    .split(/[^a-zæøåäöü]+/)
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
}

/**
 * Key that groups the same merchant across branches and card-terminal noise:
 * "KIWI 505 BISLETT" and "Kiwi Majorstuen" both give "kiwi".
 * ponytail: first-token heuristic; collisions with mixed categories fall through to the LLM.
 */
export function merchantKey(title: string): string {
  const tokens = merchantTokens(title);
  if (tokens.length === 0) return title.trim().toLowerCase();
  const first = tokens[0];
  if ((GENERIC_FIRST.has(first) || first.length < 3) && tokens.length > 1) {
    return `${first} ${tokens[1]}`;
  }
  return first;
}

/** Longest matching active rule wins. */
export function matchRule(
  title: string,
  rules: Rule[],
  categories: Map<string, CategoryInfo>,
): Suggestion | null {
  // Match the raw text and its normalised form, so a merchant-key rule ("restaurant abc")
  // also matches "RESTAURANT 12 ABC".
  // Patterns match at a word start: "ica" matches "ICA Maxi" but not "Pizzeria Caprica".
  const texts = [title.toLowerCase(), merchantTokens(title).join(" ")];
  let best: Rule | null = null;
  for (const rule of rules) {
    const pattern = rule.pattern.trim().toLowerCase();
    if (!pattern || !categories.has(rule.categoryId)) continue;
    const atWordStart = new RegExp(`(^|[^a-z0-9æøåäöü])${escapeRegExp(pattern)}`);
    if (!texts.some((t) => atWordStart.test(t))) continue;
    if (!best || pattern.length > best.pattern.trim().length) best = rule;
  }
  if (!best) return null;
  return {
    categoryId: best.categoryId,
    confidence: 1,
    reason: `Rule "${best.pattern.trim()}" → ${categories.get(best.categoryId)?.name}`,
    source: "rule",
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export type HistoryIndex = Map<string, Map<string, number>>;

export function buildHistoryIndex(rows: HistoryRow[]): HistoryIndex {
  const index: HistoryIndex = new Map();
  for (const row of rows) {
    const key = merchantKey(row.title);
    const counts = index.get(key) ?? new Map<string, number>();
    counts.set(row.categoryId, (counts.get(row.categoryId) ?? 0) + 1);
    index.set(key, counts);
  }
  return index;
}

/**
 * Strong history match: one category holds ≥80 % of earlier purchases at this merchant.
 * A single earlier purchase counts, at lower confidence, so a merchant reaches the LLM at most
 * until its first commit.
 */
export function matchHistory(
  title: string,
  index: HistoryIndex,
  categories: Map<string, CategoryInfo>,
): Suggestion | null {
  const key = merchantKey(title);
  const counts = index.get(key);
  if (!counts) return null;
  let total = 0;
  let topId = "";
  let topCount = 0;
  for (const [categoryId, count] of counts) {
    total += count;
    if (count > topCount && categories.has(categoryId)) {
      topId = categoryId;
      topCount = count;
    }
  }
  if (!topId) return null;
  const share = topCount / total;
  if (share < 0.8) return null;
  const name = categories.get(topId)?.name;
  const noun = topCount === 1 ? "purchase" : "purchases";
  return {
    categoryId: topId,
    confidence: total === 1 ? 0.7 : Math.min(0.95, Math.round(share * 100) / 100),
    reason: `Matches ${topCount} earlier "${key}" ${noun} → ${name}`,
    source: "history",
  };
}

export interface SimilarMatch {
  title: string;
  amount: number;
  date: string;
  categoryId: string;
  score: number;
}

function jaccard(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let inter = 0;
  for (const t of setA) if (setB.has(t)) inter++;
  return inter / (setA.size + setB.size - inter);
}

/**
 * Rank history rows by merchant similarity, then by amount closeness.
 * ponytail: linear scan over all categorised history; fine for one household (~10k rows).
 * Add a pg_trgm index if history grows past ~100k rows.
 */
export function findSimilar(
  text: string,
  amount: number | undefined,
  rows: HistoryRow[],
  limit: number,
): SimilarMatch[] {
  const key = merchantKey(text);
  const tokens = merchantTokens(text);
  const scored: SimilarMatch[] = [];
  for (const row of rows) {
    let score = merchantKey(row.title) === key ? 1 : jaccard(tokens, merchantTokens(row.title));
    if (score < 0.5) continue;
    if (amount !== undefined && amount !== 0) {
      const diff = Math.abs(Math.abs(row.amount) - Math.abs(amount)) / Math.abs(amount);
      score += diff <= 0.1 ? 0.2 : diff <= 0.5 ? 0.1 : 0;
    }
    scored.push({ ...row, score: Math.round(score * 100) / 100 });
  }
  scored.sort((a, b) => b.score - a.score || b.date.localeCompare(a.date));
  return scored.slice(0, limit);
}

// Transfers, giro payments and salary lines name people. Only rules apply to them: their
// merchant key ("overføring") would lump every transfer together, and they never leave the app.
const TRANSFER_TITLE = new RegExp(
  [
    "overf", // overføring, overført, overf.
    "transfer",
    "\\b(til|fra)\\b",
    "betal(t|ing)\\b",
    "sendt",
    "refusjon",
    "straks",
    "mobilbetaling",
    "l[øo]nn",
    "salary",
    "innskudd",
    "uttak",
    "kontoregulering",
    "nettbank",
    "giro", // avtalegiro, nettgiro, giro
    "e-?faktura",
  ].join("|"),
  "i",
);

export function isTransferTitle(title: string): boolean {
  return TRANSFER_TITLE.test(title);
}

// A payee counts as a business only if it ends in a company suffix or names a web domain.
const COMPANY_SUFFIX = /\b(as|asa|ab|aps|oy|ltd|llc|inc|gmbh|bv|plc|ans|nuf)$/i;
const WEB_DOMAIN = /\.(no|com|se|dk|eu|net|org|io)\b/i;

/**
 * Text that must never leave the app (LLM or MCP). Fails closed: besides transfers, every
 * payment-app line ("Vipps*…", "Vipps Ola", "PayPal *…") is treated as a person unless the payee
 * is clearly a business. Such rows still get rule and history suggestions.
 * Limit: a bare name with no prefix or transfer wording ("Ola Nordmann") cannot be detected.
 */
export function isPrivateTitle(title: string): boolean {
  if (isTransferTitle(title)) return true;
  const trimmed = title.trim();
  if (trimmed.search(PAYMENT_APP) < 0) return false; // search() ignores the g-flag lastIndex
  const payee = sanitizeForLlm(trimmed.replace(PAYMENT_APP, " "));
  return !COMPANY_SUFFIX.test(payee) && !WEB_DOMAIN.test(payee);
}

/** Drops card/account/reference numbers and e-mail addresses from text sent to the model. */
export function sanitizeForLlm(title: string): string {
  return title
    .replace(/\S+@\S+/g, " ")
    .replace(/\b[A-Z]{2}\d{2}[A-Z0-9]{10,30}\b/g, " ") // IBAN-like
    .replace(/[*#]?\d[\d .\-/]{2,}\d/g, " ") // ≥4 digits incl. separators: cards, accounts, dates
    .replace(/\s+/g, " ")
    .trim();
}

export interface CategorizeContext {
  categories: CategoryInfo[];
  rules: Rule[];
  history: HistoryRow[];
}

/**
 * Proposes a category per transaction: rule → (transfers stop) → history → (private stops) → LLM. (one call per batch of unique merchants).
 * A failed LLM batch leaves its rows without a suggestion; it never throws for model output problems.
 */
export async function categorize(
  txs: TxToCategorize[],
  ctx: CategorizeContext,
  llm: LlmClassifier | null,
): Promise<CategorizeResult> {
  const categories = new Map(ctx.categories.map((c) => [c.id, c]));
  const index = buildHistoryIndex(ctx.history);
  const result: CategorizeResult = {
    suggestions: new Map(),
    byRule: 0,
    byHistory: 0,
    byLlm: 0,
    skippedPrivate: 0,
    llmFailedBatches: 0,
  };

  // Unresolved rows grouped by merchant key: the model sees each merchant once per run.
  const pending = new Map<string, TxToCategorize[]>();
  for (const tx of txs) {
    const rule = matchRule(tx.title, ctx.rules, categories);
    if (rule) {
      result.suggestions.set(tx.id, rule);
      result.byRule++;
      continue;
    }
    if (isTransferTitle(tx.title)) {
      result.skippedPrivate++;
      continue;
    }
    const hist = matchHistory(tx.title, index, categories);
    if (hist) {
      result.suggestions.set(tx.id, hist);
      result.byHistory++;
      continue;
    }
    if (isPrivateTitle(tx.title)) {
      result.skippedPrivate++;
      continue;
    }
    const key = merchantKey(tx.title);
    pending.set(key, [...(pending.get(key) ?? []), tx]);
  }

  if (!llm || pending.size === 0 || ctx.categories.length === 0) return result;

  const nameToId = new Map(ctx.categories.map((c) => [c.name, c.id]));
  const requestCategories = ctx.categories.map((c) => ({
    name: c.name,
    description: c.description,
  }));
  const groups = [...pending.values()];

  const batches: TxToCategorize[][][] = [];
  for (let start = 0; start < groups.length; start += LLM_BATCH_SIZE) {
    batches.push(groups.slice(start, start + LLM_BATCH_SIZE));
  }

  const deadline = Date.now() + LLM_DEADLINE_MS;
  const runBatch = async (batch: TxToCategorize[][]): Promise<void> => {
    let answers: LlmAnswer[];
    let timer: number | undefined;
    try {
      const items = batch.map((group, i): LlmItem => {
        const tx = group[0];
        return {
          i,
          text: sanitizeForLlm(tx.title),
          amount: tx.amount / 100,
          date: tx.date,
          hints: buildHints(tx, ctx.history, categories),
        };
      });
      // ponytail: the dropped request runs on until its own timeout; its answer is ignored.
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("deadline reached")),
          Math.max(0, deadline - Date.now()),
        );
      });
      answers = await Promise.race([llm({ categories: requestCategories, items }), timeout]);
    } catch (error) {
      console.error(
        "LLM categorisation batch failed:",
        error instanceof Error ? error.message : error,
      );
      result.llmFailedBatches++;
      return;
    } finally {
      clearTimeout(timer);
    }
    for (const answer of answers) {
      const group = batch[answer.i];
      const categoryId = nameToId.get(answer.category);
      if (!group || !categoryId || group.some((tx) => result.suggestions.has(tx.id))) continue;
      for (const tx of group) {
        result.suggestions.set(tx.id, {
          categoryId,
          confidence: Math.max(0, Math.min(0.9, answer.confidence)), // AI never outranks a rule
          reason: answer.reason.slice(0, 200),
          source: "llm",
        });
        result.byLlm++;
      }
    }
  };

  const worker = async (): Promise<void> => {
    for (let batch = batches.shift(); batch; batch = batches.shift()) {
      if (Date.now() > deadline) {
        result.llmFailedBatches++;
        continue;
      }
      await runBatch(batch);
    }
  };
  await Promise.all(Array.from({ length: LLM_CONCURRENCY }, worker));
  return result;
}

function buildHints(
  tx: TxToCategorize,
  history: HistoryRow[],
  categories: Map<string, CategoryInfo>,
): string[] {
  const hints: string[] = [];
  for (const match of findSimilar(tx.title, tx.amount, history, 20)) {
    if (isPrivateTitle(match.title)) continue;
    const name = categories.get(match.categoryId)?.name;
    if (!name) continue;
    const hint = `${sanitizeForLlm(match.title)} → ${name}`;
    if (!hints.includes(hint)) hints.push(hint);
    if (hints.length === MAX_HINTS) break;
  }
  return hints;
}
