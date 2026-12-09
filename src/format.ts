import type { Formatters } from '@kiosko/sdk';

/**
 * Time spent in a state, in large type. Minute granularity on purpose: the
 * widget repaints once a minute, so seconds on screen would lie with false
 * precision; and "18 min" reads at a glance better than "18:07". Under a
 * minute it is `nowWord`, the localized "now".
 */
export function elapsed(fmt: Formatters, ms: number, nowWord: string): string {
  return ms < 60_000 ? nowWord : fmt.duration(ms);
}

/** Short, stable id to recognise the console on its tile. */
export function shortId(sessionId: string): string {
  return sessionId.replace(/-/g, '').slice(0, 6).toUpperCase();
}

/** Size in whole GB, the unit people think RAM and disks in. */
export function gigabytes(bytes: number): string {
  return `${Math.round(bytes / 1024 ** 3)}GB`;
}

/**
 * A model name short enough for a tile's corner: without the vendor prefix
 * the provider already says (`claude-`, `models/`) nor a release date
 * (`-20250929`, `@20250514`). `claude-opus-4-1-20250805` → `opus-4-1`.
 */
export function shortModel(model: string): string {
  return model
    .replace(/^models\//, '')
    .replace(/^claude-/, '')
    .replace(/[-@]\d{8}$/, '');
}

/** Dollars, short: `$0.42`, `$12.40`, `$318`. */
export function money(dollars: number): string {
  return dollars >= 100 ? `$${Math.round(dollars)}` : `$${dollars.toFixed(2)}`;
}

/** A token count, short: `830`, `12k`, `1.4M`. */
export function compactCount(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 1e6) return `${Math.round(n / 1000)}k`;
  const m = n / 1e6;
  return `${m < 10 ? m.toFixed(1) : Math.round(m)}M`;
}
