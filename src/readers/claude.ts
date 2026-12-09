/**
 * What a Claude Code session's transcript says that the hook's record
 * doesn't: its model, tokens, cost, context, sub-agents, permission mode,
 * effort, API errors and pull request.
 *
 * Where: Claude Code keeps each session's transcript in
 * `<config dir>/projects/<cwd with every non-alphanumeric character as "-">/<session id>.jsonl`
 * (the config dir is `$CLAUDE_CONFIG_DIR`, by default `~/.claude`), one JSON
 * object per line, and its sub-agents beside it in `<session id>/subagents/`
 * (`agent-<id>.jsonl` and a small `agent-<id>.meta.json`). Of each line only
 * these fields are kept, never what anyone wrote:
 *
 *   - an answer, `{ type: "assistant", requestId, message: { id, model,
 *     usage }, effort, perTurnEffort, requestedModel }`: the model of the
 *     last one, the tokens of each (one per `message.id`: Claude Code writes
 *     an answer as several lines with the same usage), the effort, and the
 *     last one's input for how full the context is (`requestedModel` ending
 *     in `[1m]`: a one-million window). Its own notices are `<synthetic>`;
 *   - an API error, an answer with `isApiErrorMessage` and `error`
 *     (`rate_limit`, `authentication_failed`…), or a `system` line of
 *     subtype `api_error` while it retries: the kind, until the next answer;
 *   - your messages' `permissionMode`;
 *   - `{ type: "pr-link", prNumber, prUrl, prRepository }`;
 *   - a call to the Agent (or Task) tool without its result yet: a
 *     sub-agent at work, when there is no `subagents` folder; with one, each
 *     `meta.json` without `finished: true` whose log was written in the last
 *     half hour is one at work (this also counts those sent to the
 *     background, whose tool result comes back at once).
 *
 * Background shell tasks are left out: their end is only told in a message.
 *
 * Reading: the whole file once, in 1 MiB pieces that yield to the event
 * loop, then only what was appended (by size, per inode; a file that shrank
 * or was replaced is read again). Sums and last values stay in memory.
 */
import { open } from 'node:fs/promises';
import { readFileSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { cleanModel } from './common.ts';
import { list, statOf } from './files.ts';
import { addUsage, contextWindow, costOf, DEFAULT_PRICES, NO_USAGE, totalOf, type Price, type Usage } from '../pricing.ts';
import type { SessionExtras, SessionView } from '../types.ts';

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const CHUNK = 1024 * 1024;
/** A transcript not found is looked for again after this long. */
const RETRY_MS = 60_000;
/** A sub-agent whose log hasn't moved for this long is not counted, finished or not. */
export const SUBAGENT_STALE_MS = 30 * 60_000;
const WORD = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const AGENT_TOOLS = new Set(['Agent', 'Task']);
/** Lines worth parsing: anything else is skipped without parsing it. */
const ASSISTANT = '"type":"assistant"';
const USER = '"type":"user"';
const WANTED = [ASSISTANT, USER, '"type":"pr-link"', '"subtype":"api_error"'];
const BIG_LINE = 64 * 1024;
const PERMISSION_MODE = /"permissionMode":"([A-Za-z][A-Za-z0-9_-]{0,39})"/;

/** `/home/u/web-app` → `-home-u-web-app`, as Claude Code names its project folders. */
export function projectSlug(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
const word = (v: unknown) => (typeof v === 'string' && WORD.test(v) ? v : undefined);

function usageOf(u: any): Usage | undefined {
  if (!u || typeof u !== 'object') return undefined;
  return { input: n(u.input_tokens), output: n(u.output_tokens), cacheRead: n(u.cache_read_input_tokens), cacheWrite: n(u.cache_creation_input_tokens) };
}

/** What a transcript says, folded line by line. */
export interface TranscriptState {
  ino: number;
  /** Bytes read, up to the end of the last complete line. */
  consumed: number;
  size: number;
  mtime: number;
  model?: string;
  requestedModel?: string;
  /** Usage per answer id, so an answer written as several lines counts once. */
  answers: Map<string, { model: string; usage: Usage }>;
  byModel: Map<string, Usage>;
  /** The last answer's input, all kinds: how full the context was. */
  lastInput?: number;
  effort?: string;
  permissionMode?: string;
  apiError?: string;
  pr?: { url: string; number: number; repo: string };
  /** Agent tool calls without their result yet. */
  pendingAgents: Set<string>;
}

export function emptyState(ino = 0): TranscriptState {
  return { ino, consumed: 0, size: 0, mtime: 0, answers: new Map(), byModel: new Map(), pendingAgents: new Set() };
}

/** Folds one transcript line into the state. Only the fields listed in the header are looked at. */
export function foldLine(s: TranscriptState, line: string): void {
  if (!WANTED.some((w) => line.includes(w))) return;
  // Your messages carrying tool results can be megabytes: parsed only when they may answer a pending Agent call.
  if (line.length > BIG_LINE && line.includes(USER) && !line.includes(ASSISTANT)) {
    const pm = PERMISSION_MODE.exec(line);
    if (pm) s.permissionMode = pm[1];
    if (![...s.pendingAgents].some((id) => line.includes(id))) return;
  }
  let o: any;
  try {
    o = JSON.parse(line);
  } catch {
    return;
  }
  if (!o || typeof o !== 'object' || o.isSidechain === true) return;
  if (o.type === 'assistant') {
    if (o.isApiErrorMessage === true) {
      s.apiError = word(o.error) ?? 'api_error';
      return;
    }
    const msg = o.message ?? {};
    const model = cleanModel(msg.model);
    if (!model) return; // `<synthetic>` and the like
    s.apiError = undefined;
    s.model = model;
    const requested = cleanModel(typeof o.requestedModel === 'string' ? o.requestedModel.replace(/\[1m\]$/i, '') : undefined);
    s.requestedModel = requested ? (/\[1m\]$/i.test(o.requestedModel) ? `${requested}[1m]` : requested) : undefined;
    const effort = word(o.effort) ?? word(o.perTurnEffort);
    if (effort) s.effort = effort;
    const u = usageOf(msg.usage);
    if (u) {
      s.lastInput = u.input + u.cacheRead + u.cacheWrite;
      const id = typeof msg.id === 'string' ? msg.id : typeof o.requestId === 'string' ? o.requestId : undefined;
      const prev = id ? s.answers.get(id) : undefined;
      if (prev) s.byModel.set(prev.model, addUsage(s.byModel.get(prev.model) ?? NO_USAGE, prev.usage, -1));
      s.byModel.set(model, addUsage(s.byModel.get(model) ?? NO_USAGE, u));
      if (id) s.answers.set(id, { model, usage: u });
    }
    if (Array.isArray(msg.content)) {
      for (const c of msg.content) if (c?.type === 'tool_use' && AGENT_TOOLS.has(c.name) && typeof c.id === 'string') s.pendingAgents.add(c.id);
    }
  } else if (o.type === 'user') {
    const pm = word(o.permissionMode);
    if (pm) s.permissionMode = pm;
    const content = o.message?.content;
    if (Array.isArray(content) && s.pendingAgents.size) {
      for (const c of content) if (c?.type === 'tool_result' && typeof c.tool_use_id === 'string') s.pendingAgents.delete(c.tool_use_id);
    }
  } else if (o.type === 'pr-link') {
    if (typeof o.prUrl === 'string' && /^https?:\/\/\S{1,300}$/.test(o.prUrl) && Number.isInteger(o.prNumber) && typeof o.prRepository === 'string' && /^[\w.-]+\/[\w.-]+$/.test(o.prRepository)) {
      s.pr = { url: o.prUrl, number: o.prNumber, repo: o.prRepository };
    }
  } else if (o.type === 'system' && o.subtype === 'api_error') {
    const e = o.error ?? {};
    s.apiError = e.rateLimits ? 'rate_limit' : e.isNetworkDown ? 'network' : e.connection ? 'connection' : 'api_error';
  }
}

const yieldNow = () => new Promise<void>((r) => setImmediate(r));

/**
 * Brings a transcript's state up to date: reads only what was appended since
 * `prev` (all of it the first time), a piece at a time.
 */
export async function readTranscript(path: string, st: Pick<Stats, 'size' | 'mtimeMs' | 'ino'>, prev?: TranscriptState): Promise<TranscriptState> {
  if (prev && prev.ino === st.ino && prev.size === st.size && prev.mtime === st.mtimeMs) return prev;
  const s = prev && prev.ino === st.ino && st.size >= prev.consumed ? prev : emptyState(st.ino);
  const fh = await open(path, 'r');
  try {
    let carry = Buffer.alloc(0);
    let pos = s.consumed;
    const buf = Buffer.alloc(CHUNK);
    while (pos < st.size) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(CHUNK, st.size - pos), pos);
      if (bytesRead <= 0) break;
      pos += bytesRead;
      const chunk = carry.length ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
      const end = chunk.lastIndexOf(0x0a);
      if (end < 0) {
        carry = Buffer.from(chunk);
        continue;
      }
      for (const line of chunk.subarray(0, end).toString('utf8').split('\n')) foldLine(s, line);
      s.consumed += end + 1;
      carry = Buffer.from(chunk.subarray(end + 1));
      await yieldNow();
    }
  } finally {
    await fh.close();
  }
  s.size = st.size;
  s.mtime = st.mtimeMs;
  return s;
}

/** Sub-agents at work by their `meta.json` files, or undefined when the session has no such folder. */
export function runningSubagents(dir: string, now: number, cache?: Map<string, { mtime: number; finished: boolean }>): number | undefined {
  if (!statOf(dir)?.isDirectory()) return undefined;
  let running = 0;
  for (const name of list(dir)) {
    if (!name.endsWith('.meta.json')) continue;
    const meta = join(dir, name);
    const log = statOf(join(dir, `${name.slice(0, -'.meta.json'.length)}.jsonl`));
    const st = statOf(meta);
    if (!st?.isFile() || st.size > 64 * 1024) continue;
    const last = Math.max(st.mtimeMs, log?.mtimeMs ?? 0);
    if (now - last > SUBAGENT_STALE_MS) continue;
    let hit = cache?.get(meta);
    if (!hit || hit.mtime !== st.mtimeMs) {
      let finished = false;
      try {
        finished = JSON.parse(readFileSync(meta, 'utf8'))?.finished === true;
      } catch {
        // Being written: counted as running until it says otherwise.
      }
      hit = { mtime: st.mtimeMs, finished };
      cache?.set(meta, hit);
    }
    if (!hit.finished) running++;
  }
  return running;
}

/** A transcript's state as a session's extra fields. */
export function extrasOf(s: TranscriptState, subagents: number | undefined, prices: readonly Price[] = DEFAULT_PRICES): SessionExtras {
  const out: SessionExtras = {};
  if (s.model) out.model = s.model;
  let usage = NO_USAGE;
  for (const u of s.byModel.values()) usage = addUsage(usage, u);
  const tokens = totalOf(usage);
  if (tokens > 0) {
    out.tokens = tokens;
    out.usage = usage;
    const cost = costOf(s.byModel, prices);
    if (cost !== undefined) out.cost = cost;
  }
  const window = contextWindow(s.requestedModel && /\[1m\]$/i.test(s.requestedModel) ? s.requestedModel : s.model, prices);
  if (window && s.lastInput !== undefined) out.context = Math.min(1, s.lastInput / window);
  const sub = subagents ?? s.pendingAgents.size;
  if (sub > 0 || subagents !== undefined) out.subagents = sub;
  if (s.permissionMode) out.permissionMode = s.permissionMode;
  if (s.effort) out.effort = s.effort;
  if (s.apiError) out.apiError = s.apiError;
  if (s.pr) out.pr = s.pr;
  return out;
}

export interface ClaudeTranscripts {
  /** The extra fields of a Claude Code session, or undefined when its transcript isn't found. */
  extrasOf(rec: Pick<SessionView, 'session_id' | 'cwd'>, now?: number): Promise<SessionExtras | undefined>;
  /** Forget the sessions not asked about since the last sweep. */
  sweep(): void;
}

/** `dirs`: Claude Code's config folders (`~/.claude`…), already expanded. */
export function createClaudeTranscripts(dirs: readonly string[], prices: readonly Price[] = DEFAULT_PRICES): ClaudeTranscripts {
  const paths = new Map<string, string>();
  const misses = new Map<string, number>();
  const states = new Map<string, TranscriptState>();
  const inflight = new Map<string, Promise<TranscriptState>>();
  const metas = new Map<string, { mtime: number; finished: boolean }>();
  const asked = new Set<string>();

  const locate = (id: string, cwd: string | undefined, now: number): string | undefined => {
    const known = paths.get(id);
    if (known && statOf(known)?.isFile()) return known;
    paths.delete(id);
    const missed = misses.get(id);
    if (missed !== undefined && now - missed < RETRY_MS) return undefined;
    const name = `${id}.jsonl`;
    for (const dir of dirs) {
      const projects = join(dir, 'projects');
      // The session may have changed folder since it started, or have a long path Claude Code shortened.
      for (const p of [...(cwd ? [projectSlug(cwd)] : []), ...list(projects)]) {
        const path = join(projects, p, name);
        if (statOf(path)?.isFile()) {
          paths.set(id, path);
          misses.delete(id);
          return path;
        }
      }
    }
    misses.set(id, now);
    return undefined;
  };

  return {
    async extrasOf(rec, now = Date.now()) {
      if (!ID.test(rec.session_id)) return undefined;
      asked.add(rec.session_id);
      const path = locate(rec.session_id, rec.cwd, now);
      if (!path) return undefined;
      const st = statOf(path);
      if (!st?.isFile()) return undefined;
      let job = inflight.get(path);
      if (!job) {
        job = readTranscript(path, st, states.get(path)).finally(() => inflight.delete(path));
        inflight.set(path, job);
      }
      let state: TranscriptState;
      try {
        state = await job;
      } catch {
        return undefined;
      }
      states.set(path, state);
      const subDir = join(path.slice(0, -'.jsonl'.length), 'subagents');
      return extrasOf(state, runningSubagents(subDir, now, metas), prices);
    },
    sweep() {
      for (const [id, path] of paths) {
        if (asked.has(id)) continue;
        paths.delete(id);
        states.delete(path);
        const subDir = join(path.slice(0, -'.jsonl'.length), 'subagents');
        for (const k of metas.keys()) if (k.startsWith(subDir)) metas.delete(k);
      }
      for (const id of misses.keys()) if (!asked.has(id)) misses.delete(id);
      asked.clear();
    },
  };
}
