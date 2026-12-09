/**
 * What a session's tokens would cost at API list prices, and how big its
 * model's context window is. Equivalent to paying per token: with a
 * subscription it is not what you pay, just a sense of scale.
 *
 * The table is matched by pattern, first match wins (`*` matches anything,
 * case ignored), on the model name without a `[1m]` suffix. Prices are
 * dollars per million tokens. `cacheRead` and `cacheWrite`, when missing or
 * 0, are 10 % and 125 % of `input` (how Anthropic bills prompt caching);
 * `context` is the window in tokens (0: unknown).
 */

export interface Usage {
  /** Input tokens not read from nor written to the cache. */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface Price {
  pattern: string;
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** Context window, tokens. */
  context?: number;
}

const M = 1_000_000;

/**
 * List prices as of 2026-12. Anthropic's from its model table; OpenAI's and
 * Google's from their price pages (Gemini 2.5 Pro at its rate for prompts up
 * to 200k tokens). Edit them in the source's options when they change.
 */
const LIST: Price[] = [
  { pattern: 'claude-fable-5-2*', input: 8, output: 40, cacheRead: 0.2, context: M },
  { pattern: 'claude-mythos-5-2*', input: 8, output: 40, cacheRead: 0.2, context: M },
  { pattern: 'claude-fable-5*', input: 10, output: 50, context: M },
  { pattern: 'claude-mythos-5*', input: 10, output: 50, context: M },
  { pattern: 'claude-opus-5-5*', input: 4, output: 20, cacheRead: 0.2, context: M },
  { pattern: 'claude-opus-5*', input: 5, output: 25, context: M },
  { pattern: 'claude-opus-4-8*', input: 5, output: 25, context: M },
  { pattern: 'claude-opus-4-7*', input: 5, output: 25, context: M },
  { pattern: 'claude-opus-4-6*', input: 5, output: 25, context: M },
  { pattern: 'claude-sonnet-5-5*', input: 2, output: 10, cacheRead: 0.1, context: M },
  { pattern: 'claude-sonnet-5*', input: 2, output: 10, context: M },
  { pattern: 'claude-sonnet-4-6*', input: 3, output: 15, context: M },
  { pattern: 'claude-haiku-5-5*', input: 0.1, output: 0.5, context: M },
  { pattern: 'claude-haiku-4-5*', input: 1, output: 5, context: 200_000 },
  { pattern: 'gpt-5-mini*', input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0.25, context: 400_000 },
  { pattern: 'gpt-5*', input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25, context: 400_000 },
  { pattern: 'gemini-3-pro*', input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2, context: 1_048_576 },
  { pattern: 'gemini-2.5-pro*', input: 1.25, output: 10, cacheRead: 0.31, cacheWrite: 1.25, context: 1_048_576 },
  { pattern: 'gemini-2.5-flash*', input: 0.3, output: 2.5, cacheRead: 0.075, cacheWrite: 0.3, context: 1_048_576 },
];

/** The defaults with every field filled in, as the options editor shows them. */
export const DEFAULT_PRICES: Required<Price>[] = LIST.map((p) => ({
  pattern: p.pattern,
  input: p.input,
  output: p.output,
  cacheRead: p.cacheRead ?? round(p.input * 0.1),
  cacheWrite: p.cacheWrite ?? round(p.input * 1.25),
  context: p.context ?? 0,
}));

function round(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

const ONE_M = /\[1m\]$/i;

function glob(pattern: string): RegExp {
  const body = pattern
    .trim()
    .split('*')
    .map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${body}$`, 'i');
}

/** The table's entry for a model, or undefined. */
export function priceFor(model: string | undefined, table: readonly Price[] = DEFAULT_PRICES): Price | undefined {
  if (!model) return undefined;
  const m = model.replace(ONE_M, '').replace(/^models\//, '');
  return table.find((p) => p.pattern.trim() && glob(p.pattern).test(m));
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);

/** Dollars for some usage at a price. */
export function costAt(u: Usage, p: Price): number {
  const input = num(p.input) ?? 0;
  const cacheRead = num(p.cacheRead) ?? input * 0.1;
  const cacheWrite = num(p.cacheWrite) ?? input * 1.25;
  return (u.input * input + u.output * (num(p.output) ?? 0) + u.cacheRead * cacheRead + u.cacheWrite * cacheWrite) / M;
}

/**
 * Dollars for usage split by model, or undefined when one of the models
 * that used tokens has no price (a partial sum would look like the whole).
 */
export function costOf(byModel: ReadonlyMap<string, Usage> | Record<string, Usage>, table: readonly Price[] = DEFAULT_PRICES): number | undefined {
  const entries = byModel instanceof Map ? [...byModel] : Object.entries(byModel);
  let total = 0;
  for (const [model, u] of entries) {
    if (!totalOf(u)) continue;
    const p = priceFor(model, table);
    if (!p) return undefined;
    total += costAt(u, p);
  }
  return entries.length ? total : undefined;
}

/** The context window of a model, tokens: a `[1m]` suffix says one million. */
export function contextWindow(model: string | undefined, table: readonly Price[] = DEFAULT_PRICES): number | undefined {
  if (!model) return undefined;
  if (ONE_M.test(model)) return M;
  const c = num(priceFor(model, table)?.context);
  return c && c > 0 ? c : undefined;
}

export function addUsage(a: Usage, b: Usage, sign = 1): Usage {
  return { input: a.input + sign * b.input, output: a.output + sign * b.output, cacheRead: a.cacheRead + sign * b.cacheRead, cacheWrite: a.cacheWrite + sign * b.cacheWrite };
}

export function totalOf(u: Usage): number {
  return u.input + u.output + u.cacheRead + u.cacheWrite;
}

export const NO_USAGE: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
