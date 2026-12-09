/**
 * Antigravity CLI (`agy`, Google), read from its own state folder: no hook
 * needed.
 *
 * Where (agy 1.5): `~/.gemini/antigravity-cli/` holds
 *
 *   - `conversations/<id>.db`: one SQLite database per conversation, in WAL
 *     mode (`-wal`, `-shm` beside it). Its `steps` table has one row per step
 *     (`idx`, `step_type`, `status`, protobuf blobs); `step_type` and `status`
 *     are the `CORTEX_STEP_TYPE_*` and `CORTEX_STEP_STATUS_*` enums of agy's
 *     own protocol (the numbers below, read from the descriptors in the
 *     binary). A step's `metadata` blob carries the tool's name (field 4.2,
 *     the same name agy's hooks get: `run_command`, `edit_file`…), when it
 *     last changed (field 8) and its status history (field 26: status, time).
 *     Its `gen_metadata` table has one row per model call; field 1.19 of the
 *     blob is the name of the model that answered (`gemini-3-pro`…), and
 *     nothing else of it is decoded.
 *   - `conversation_summaries.db`: one row per conversation, with its
 *     `workspace_uris` (the folder it works in) and `parent_conversation_id`
 *     (sub-agents).
 *   - `presence/<id>.lock`: an empty file that agy locks while the
 *     conversation is open (`presence.tryLockExclusive`): a held lock is a
 *     live session, a free one a closed agy. Linux lists the locks held in
 *     `/proc/locks`; elsewhere a session is told alive by its last write.
 *
 * Nothing there is written, and SQLite is never asked for a lock that could
 * hold agy up: a database whose WAL is empty is opened `immutable` (no `-wal`
 * or `-shm` touched at all); one with a WAL, `mode=ro&readonly_shm=1`, which
 * reads the shared index without writing to it. Only step numbers, statuses,
 * tool names, times and model names are read: never what you or the agent
 * wrote.
 *
 * What it can tell: idle (opened, nothing asked yet), working (a step
 * pending, running or generating, or a tool just done), permission (a tool
 * step `WAITING`: agy asks before running it), waiting (a question for you,
 * or an interrupted turn), ready (the turn ended with the agent's answer or
 * an error) and closed (presence lock free). agy's hooks (`hooks.json`) have
 * no permission or notification event, so they could not tell more.
 */
import { list, statOf } from './files.ts';
import { passiveRecord, type PassiveReader, type ReaderOptions } from './common.ts';
import { readFileSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import type { SessionState, SessionView } from '../types.ts';

/** `CORTEX_STEP_STATUS_*` (agy 1.5.21). */
export const STEP_STATUS = {
  PENDING: 1,
  RUNNING: 2,
  DONE: 3,
  INVALID: 4,
  CLEARED: 5,
  CANCELED: 6,
  ERROR: 7,
  GENERATING: 8,
  WAITING: 9,
  QUEUED: 11,
  INTERRUPTED: 12,
} as const;

/** The `CORTEX_STEP_TYPE_*` this reader tells apart (agy 1.5.21). */
export const STEP_TYPE = {
  FINISH: 2,
  USER_INPUT: 14,
  PLANNER_RESPONSE: 15,
  ERROR_MESSAGE: 17,
  CHECKPOINT: 23,
  NOTIFY_USER: 82,
  SYSTEM_MESSAGE: 101,
  GENERIC: 132,
  ASK_QUESTION: 138,
} as const;

const WORKING = new Set<number>([STEP_STATUS.PENDING, STEP_STATUS.RUNNING, STEP_STATUS.GENERATING, STEP_STATUS.QUEUED]);
const STOPPED = new Set<number>([STEP_STATUS.CANCELED, STEP_STATUS.INTERRUPTED]);
const KNOWN_STATUS = new Set<number>(Object.values(STEP_STATUS));
/** Steps that end a turn when they are the last one. */
const TURN_END = new Set<number>([STEP_TYPE.PLANNER_RESPONSE, STEP_TYPE.FINISH, STEP_TYPE.ERROR_MESSAGE, STEP_TYPE.NOTIFY_USER]);
/** Steps that say nothing about the turn: decided by the one before. */
const TRANSPARENT = new Set<number>([STEP_TYPE.SYSTEM_MESSAGE, STEP_TYPE.CHECKPOINT]);
/** Steps that ask you something rather than ask for permission. */
const QUESTION = new Set<number>([STEP_TYPE.ASK_QUESTION, STEP_TYPE.NOTIFY_USER]);

/** How many of the last steps are looked at. */
const LAST_STEPS = 32;
/** A conversation written this recently is shown even with its lock free (see `lockState`). */
export const AGY_GRACE_MS = 2 * 60_000;
/** Shown on the tile when a database doesn't look like agy 1.5's. */
export const AGY_UNKNOWN_FORMAT = 'agy: unknown data format';

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOOL = /^[a-z][a-z0-9_]{0,63}$/;

// --- protobuf, just the fields used -----------------------------------------

interface StepMeta {
  tool?: string;
  /** Field 8: last change, ms epoch. */
  updated?: number;
  /** Field 26: status → when it was entered last, ms epoch. */
  entered: Map<number, number>;
}

function varint(b: Uint8Array, at: number): [number, number] {
  let v = 0;
  let mul = 1;
  let i = at;
  for (; i < b.length && i < at + 10; i++) {
    const x = b[i]!;
    v += (x & 0x7f) * mul;
    mul *= 128;
    if (!(x & 0x80)) return [v, i + 1];
  }
  throw new Error('bad varint');
}

/** Top-level fields of a message: number → [wire type, value or bytes]. Throws on anything malformed. */
function* fields(b: Uint8Array): Generator<[number, number, number | Uint8Array]> {
  let i = 0;
  while (i < b.length) {
    const [key, a] = varint(b, i);
    const f = Math.floor(key / 8);
    const wt = key % 8;
    if (f === 0) throw new Error('bad field');
    if (wt === 0) {
      const [v, n] = varint(b, a);
      i = n;
      yield [f, wt, v];
    } else if (wt === 2) {
      const [len, n] = varint(b, a);
      if (n + len > b.length) throw new Error('bad length');
      i = n + len;
      yield [f, wt, b.subarray(n, i)];
    } else if (wt === 1) {
      i = a + 8;
      yield [f, wt, 0];
    } else if (wt === 5) {
      i = a + 4;
      yield [f, wt, 0];
    } else throw new Error('bad wire type');
  }
}

/** A `google.protobuf.Timestamp` → ms epoch. */
function timestamp(b: Uint8Array): number | undefined {
  let s: number | undefined;
  let ns = 0;
  for (const [f, wt, v] of fields(b)) {
    if (f === 1 && wt === 0) s = v as number;
    else if (f === 2 && wt === 0) ns = v as number;
  }
  return s === undefined ? undefined : s * 1000 + Math.floor(ns / 1e6);
}

/**
 * The few things read from a step's `metadata`: the tool's name, when it
 * last changed and when it entered each status. The tool's arguments (field
 * 4.3) are skipped over, never decoded.
 */
export function stepMeta(blob: Uint8Array | null | undefined): StepMeta {
  const out: StepMeta = { entered: new Map() };
  if (!blob?.length) return out;
  try {
    for (const [f, wt, v] of fields(blob)) {
      if (wt !== 2) continue;
      const sub = v as Uint8Array;
      if (f === 4) {
        for (const [g, gt, w] of fields(sub)) {
          if (g !== 2 || gt !== 2) continue;
          const name = Buffer.from(w as Uint8Array).toString('utf8');
          if (TOOL.test(name)) out.tool = name;
        }
      } else if (f === 8) {
        out.updated = timestamp(sub);
      } else if (f === 26) {
        let status: number | undefined;
        let at: number | undefined;
        for (const [g, gt, w] of fields(sub)) {
          if (g === 1 && gt === 0) status = w as number;
          else if (g === 2 && gt === 2) at = timestamp(w as Uint8Array);
        }
        if (status !== undefined && at !== undefined) out.entered.set(status, at);
      }
    }
  } catch {
    // A blob this reader doesn't understand: the state still comes from the columns.
  }
  return out;
}

// --- SQLite, read only --------------------------------------------------------

type Sqlite = typeof import('node:sqlite');
let sqliteModule: Sqlite | null | undefined;

/** `node:sqlite`, loaded only when agy is read (Node ≥ 22.13), or null. */
function sqlite(): Sqlite | null {
  if (sqliteModule === undefined) {
    try {
      sqliteModule = (process.getBuiltinModule?.('node:sqlite') as Sqlite | undefined) ?? null;
    } catch {
      sqliteModule = null;
    }
  }
  return sqliteModule;
}

/**
 * Opens one of agy's databases without writing anything or holding agy up.
 * With an empty or missing WAL the main file is complete and is opened
 * `immutable`: no `-wal` or `-shm` is opened. With a WAL, its frames are
 * read through the shared index opened read only (`readonly_shm`); the WAL
 * itself is opened but only read.
 */
export function openReadOnly(path: string, walSize: number): DatabaseSync {
  const mod = sqlite();
  if (!mod) throw new Error('node:sqlite is not available');
  // Without its shared index a WAL can't be read without writing one: the main file is what there is.
  const withWal = walSize > 0 && !!statOf(`${path}-shm`)?.isFile();
  const url = `${pathToFileURL(path).href}?${withWal ? 'mode=ro&readonly_shm=1' : 'mode=ro&immutable=1'}`;
  return new mod.DatabaseSync(url, { readOnly: true });
}

function columns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name?: unknown }[];
  return new Set(rows.map((r) => String(r.name)));
}

class FormatError extends Error {}

interface Step {
  idx: number;
  type: number;
  status: number;
}

/** What one conversation's database says, before liveness and names. */
export interface AgyRead {
  state: SessionState;
  /** ms epoch; undefined → the file's time. */
  since?: number;
  updated?: number;
  detail: string;
  event: string;
  /** The model of the last model call, from `gen_metadata`. */
  model?: string;
}

/** How many of the last model calls are looked at for a model name (the newest may be still running, without one). */
const LAST_GENERATIONS = 4;
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,79}$/;

/**
 * The model named in one `gen_metadata` blob: field 1 (the call's result),
 * its field 19. The other fields are skipped over, never decoded.
 */
export function genModel(blob: Uint8Array | null | undefined): string | undefined {
  if (!blob?.length) return undefined;
  try {
    for (const [f, wt, v] of fields(blob)) {
      if (f !== 1 || wt !== 2) continue;
      for (const [g, gt, w] of fields(v as Uint8Array)) {
        if (g !== 19 || gt !== 2) continue;
        const name = Buffer.from(w as Uint8Array).toString('utf8');
        if (MODEL_NAME.test(name)) return name;
      }
    }
  } catch {
    // Not understood: no model.
  }
  return undefined;
}

/** The model of the newest model call that names one, or undefined. */
export function readModel(db: DatabaseSync): string | undefined {
  const cols = columns(db, 'gen_metadata');
  if (!cols.has('idx') || !cols.has('data')) return undefined;
  for (const r of db.prepare(`SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT ${LAST_GENERATIONS}`).all() as Record<string, unknown>[]) {
    const m = genModel(r.data as Uint8Array | undefined);
    if (m) return m;
  }
  return undefined;
}

/** The state of a conversation from its last steps, newest first. */
export function deriveAgy(steps: Step[], meta: (idx: number) => StepMeta): AgyRead {
  if (!steps.length) return { state: 'idle', detail: '', event: 'empty' };
  const label = (s: Step) => `step ${s.type}/${s.status}`;
  const enteredAt = (s: Step) => {
    const m = meta(s.idx);
    return { m, since: m.entered.get(s.status) ?? m.updated };
  };
  // A tool waiting for you outranks everything after it.
  const waiting = steps.find((s) => s.status === STEP_STATUS.WAITING);
  if (waiting) {
    const { m, since } = enteredAt(waiting);
    return QUESTION.has(waiting.type)
      ? { state: 'waiting', since, updated: m.updated, detail: 'Question', event: label(waiting) }
      : { state: 'permission', since, updated: m.updated, detail: m.tool ?? '', event: label(waiting) };
  }
  const last = steps.find((s) => !TRANSPARENT.has(s.type)) ?? steps[0]!;
  if (!KNOWN_STATUS.has(last.status)) return { state: 'idle', detail: AGY_UNKNOWN_FORMAT, event: label(last) };
  const { m, since } = enteredAt(last);
  const base = { since, updated: m.updated, event: label(last) };
  if (WORKING.has(last.status)) return { ...base, state: 'active', detail: m.tool ?? '' };
  if (STOPPED.has(last.status)) return { ...base, state: 'waiting', detail: 'Interrupted' };
  if (last.status === STEP_STATUS.ERROR || last.type === STEP_TYPE.ERROR_MESSAGE) return { ...base, state: 'ready', detail: 'Error' };
  if (TURN_END.has(last.type)) return { ...base, state: 'ready', detail: '' };
  // A tool or your message just done: the model is on its next step.
  return { ...base, state: 'active', detail: m.tool ?? '' };
}

/** Reads the last steps of one conversation database. Throws FormatError if it isn't agy 1.5's shape. */
export function readConversation(path: string, walSize: number): AgyRead {
  const db = openReadOnly(path, walSize);
  try {
    const cols = columns(db, 'steps');
    if (!['idx', 'step_type', 'status'].every((c) => cols.has(c))) throw new FormatError('steps');
    const steps = (db.prepare(`SELECT idx, step_type, status FROM steps ORDER BY idx DESC LIMIT ${LAST_STEPS}`).all() as Record<string, unknown>[]).map((r) => ({
      idx: Number(r.idx),
      type: Number(r.step_type),
      status: Number(r.status),
    }));
    const hasMeta = cols.has('metadata');
    const one = hasMeta ? db.prepare('SELECT metadata FROM steps WHERE idx = ?') : undefined;
    const read = deriveAgy(steps, (idx) => stepMeta(one?.get(idx)?.metadata as Uint8Array | undefined));
    let model: string | undefined;
    try {
      model = readModel(db);
    } catch {
      // An older database without the table: no model.
    }
    return model ? { ...read, model } : read;
  } finally {
    db.close();
  }
}

/** Working folder and parent of each conversation, from `conversation_summaries.db`. */
export function readSummaries(path: string, walSize: number): Map<string, { cwd?: string; parent?: string }> {
  const out = new Map<string, { cwd?: string; parent?: string }>();
  const db = openReadOnly(path, walSize);
  try {
    const cols = columns(db, 'conversation_summaries');
    if (!cols.has('conversation_id')) return out;
    const want = ['conversation_id', 'workspace_uris', 'parent_conversation_id'].filter((c) => cols.has(c));
    for (const r of db.prepare(`SELECT ${want.join(', ')} FROM conversation_summaries`).all() as Record<string, unknown>[]) {
      out.set(String(r.conversation_id), { cwd: firstFolder(r.workspace_uris), parent: typeof r.parent_conversation_id === 'string' && r.parent_conversation_id ? r.parent_conversation_id : undefined });
    }
  } finally {
    db.close();
  }
  return out;
}

/** `["file:///home/u/app"]` → `/home/u/app`. */
export function firstFolder(uris: unknown): string | undefined {
  if (typeof uris !== 'string' || !uris) return undefined;
  try {
    const list = JSON.parse(uris) as unknown;
    const first = Array.isArray(list) ? list.find((u) => typeof u === 'string' && u.startsWith('file:')) : undefined;
    return typeof first === 'string' ? fileURLToPath(first) : undefined;
  } catch {
    return undefined;
  }
}

// --- liveness -----------------------------------------------------------------

/** Inodes with a lock held on them (`/proc/locks`), or undefined where the system doesn't list them. */
export function heldInodes(locksPath = '/proc/locks'): Set<number> | undefined {
  let text: string;
  try {
    text = readFileSync(locksPath, 'utf8');
  } catch {
    return undefined;
  }
  const out = new Set<number>();
  for (const line of text.split('\n')) {
    // `1: FLOCK  ADVISORY  WRITE 365367 00:31:15304939 0 EOF` (waiters have `->` before the type).
    const m = /^\d+:\s+(?:->\s+)?\S+\s+\S+\s+\S+\s+\d+\s+[0-9a-f]+:[0-9a-f]+:(\d+)\s/i.exec(line);
    if (m) out.add(Number(m[1]));
  }
  return out;
}

// --- the reader -----------------------------------------------------------------

function sizeAndTime(st: Stats | undefined): string {
  return st ? `${st.size}:${st.mtimeMs}` : '-';
}

export interface AgyReaderOptions {
  /** Where the system lists file locks. */
  locksPath?: string;
}

export function createAgyReader(opts: AgyReaderOptions = {}): PassiveReader {
  // Per conversation: the read, while its database and WAL don't change.
  let cache = new Map<string, { key: string; value: AgyRead }>();
  let summaries: { key: string; value: Map<string, { cwd?: string; parent?: string }> } | undefined;

  const summaryFor = (root: string, id: string) => {
    const path = join(root, 'conversation_summaries.db');
    const st = statOf(path);
    if (!st?.isFile()) return undefined;
    const wal = statOf(`${path}-wal`);
    const key = `${sizeAndTime(st)}|${sizeAndTime(wal)}`;
    if (summaries?.key !== key) {
      try {
        summaries = { key, value: readSummaries(path, wal?.isFile() ? wal.size : 0) };
      } catch {
        summaries = { key, value: new Map() };
      }
    }
    return summaries.value.get(id);
  };

  return ({ root, now, maxAgeMs }: ReaderOptions) => {
    const out: SessionView[] = [];
    const held = heldInodes(opts.locksPath);
    const conversations = join(root, 'conversations');
    const next = new Map<string, { key: string; value: AgyRead }>();
    for (const name of list(conversations)) {
      if (!name.endsWith('.db')) continue;
      const id = name.slice(0, -3);
      if (!ID.test(id)) continue;
      const path = join(conversations, name);
      const st = statOf(path);
      if (!st?.isFile()) continue;
      const wal = statOf(`${path}-wal`);
      const written = Math.max(st.mtimeMs, wal?.isFile() ? wal.mtimeMs : 0);
      // Open, closed, or unknown (no lock list here): see the header.
      let live = false;
      if (held) {
        const lock = statOf(join(root, 'presence', `${id}.lock`));
        live = !!lock?.isFile() && held.has(lock.ino);
        if (!live && now - written > AGY_GRACE_MS) continue;
      } else if (now - written > maxAgeMs) continue;

      const key = `${sizeAndTime(st)}|${sizeAndTime(wal)}`;
      let hit = cache.get(id);
      if (hit?.key !== key) {
        let value: AgyRead;
        try {
          value = readConversation(path, wal?.isFile() ? wal.size : 0);
        } catch (err) {
          // Mid-checkpoint, or another version's format: say so, try again on the next change.
          value = { state: 'idle', detail: err instanceof FormatError ? AGY_UNKNOWN_FORMAT : 'agy: unreadable right now', event: 'unreadable' };
        }
        hit = { key, value };
      }
      next.set(id, hit);

      const info = summaryFor(root, id);
      if (info?.parent) continue; // a sub-agent: its parent's tile already says it works
      const r = hit.value;
      const rec = passiveRecord('agy', id, {
        state: r.state,
        since: r.since ?? written,
        updated: Math.max(written, r.updated ?? 0),
        detail: r.detail,
        event: r.event,
        cwd: info?.cwd,
        model: r.model,
      });
      if (live) rec.live = true;
      out.push(rec);
    }
    cache = next;
    return out;
  };
}
