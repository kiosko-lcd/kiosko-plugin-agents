/**
 * The Antigravity CLI reader against databases built from agy 1.5.21's own
 * schema (src/fixtures/agy-*.sql, tables only) with synthetic rows: step
 * numbers, statuses, tool names and times, as agy writes them, and no text.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { AGY_GRACE_MS, AGY_UNKNOWN_FORMAT, createAgyReader, deriveAgy, firstFolder, heldInodes, STEP_STATUS as S, STEP_TYPE as T, stepMeta } from './readers/agy.ts';
import { loadSessions } from './source.ts';
import type { SessionView } from './types.ts';

const CONVERSATION_SQL = readFileSync(new URL('./fixtures/agy-conversation.sql', import.meta.url), 'utf8');
const SUMMARIES_SQL = readFileSync(new URL('./fixtures/agy-summaries.sql', import.meta.url), 'utf8');

// --- a tiny protobuf writer, for step metadata as agy lays it out ---------------

function varint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  do {
    let b = v % 128;
    v = Math.floor(v / 128);
    if (v > 0) b |= 0x80;
    out.push(b);
  } while (v > 0);
  return out;
}
const tag = (f: number, wt: number) => varint(f * 8 + wt);
const vField = (f: number, v: number) => [...tag(f, 0), ...varint(v)];
const bField = (f: number, b: number[] | Uint8Array) => [...tag(f, 2), ...varint(b.length), ...b];
const ts = (ms: number) => [...vField(1, Math.floor(ms / 1000)), ...vField(2, (ms % 1000) * 1e6)];

/**
 * `metadata` of a step: 1 created, 4 the tool call {1 id, 2 name, 3 arguments},
 * 8 last change, 26 status history {1 status, 2 time}, 20 and 12 left out.
 */
function meta(o: { created: number; tool?: string; updated?: number; history?: [number, number][] }): Uint8Array {
  const out: number[] = [...bField(1, ts(o.created))];
  if (o.tool) out.push(...bField(4, [...bField(1, [...Buffer.from('toolu_vrtx_0000000000000000')]), ...bField(2, [...Buffer.from(o.tool)]), ...bField(3, [...Buffer.from('{"synthetic":true}')])]));
  if (o.updated) out.push(...bField(8, ts(o.updated)));
  for (const [status, at] of o.history ?? []) out.push(...bField(26, [...vField(1, status), ...bField(2, ts(at))]));
  out.push(...vField(38, 1));
  return Uint8Array.from(out);
}

interface StepSpec {
  type: number;
  status: number;
  tool?: string;
  at: number;
  history?: [number, number][];
}

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'agents-agy-'));
}

const ID = (n: number) => `0000000${n}-aaaa-4bbb-8ccc-dddddddddddd`;

/** A conversation database in agy's shape, closed (WAL checkpointed away). */
function conversation(root: string, id: string, steps: StepSpec[], mtime?: number, sql = CONVERSATION_SQL): string {
  const path = join(root, 'conversations', `${id}.db`);
  mkdirSync(join(root, 'conversations'), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec(sql);
  addSteps(db, steps, 0);
  db.close();
  if (mtime !== undefined) utimesSync(path, mtime / 1000, mtime / 1000);
  return path;
}

function addSteps(db: DatabaseSync, steps: StepSpec[], from: number): void {
  const hasStatus = (db.prepare('PRAGMA table_info(steps)').all() as { name: string }[]).some((c) => c.name === 'status');
  steps.forEach((s, i) => {
    const m = meta({ created: s.at, tool: s.tool, updated: s.at, history: s.history ?? [[s.status, s.at]] });
    if (hasStatus) db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)').run(from + i, s.type, s.status, m, Buffer.from('synthetic payload'));
    else db.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)').run(from + i, s.type, m);
  });
}

function summaries(root: string, rows: { id: string; folder?: string; parent?: string }[]): void {
  const db = new DatabaseSync(join(root, 'conversation_summaries.db'));
  db.exec('PRAGMA journal_mode=WAL');
  db.exec(SUMMARIES_SQL);
  for (const r of rows) {
    db.prepare('INSERT INTO conversation_summaries (conversation_id, last_modified_time, workspace_uris, parent_conversation_id, last_user_input_time) VALUES (?, ?, ?, ?, ?)').run(
      r.id,
      '2026-12-01 10:00:00+00:00',
      JSON.stringify(r.folder ? [pathToFileURL(r.folder).href] : []),
      r.parent ?? '',
      '2026-12-01 10:00:00+00:00',
    );
  }
  db.close();
}

/** The presence lock of a conversation, and a `/proc/locks` line holding it. */
function presence(root: string, id: string): string {
  mkdirSync(join(root, 'presence'), { recursive: true });
  const path = join(root, 'presence', `${id}.lock`);
  writeFileSync(path, '');
  return `1: FLOCK  ADVISORY  WRITE 4242 00:31:${statSync(path).ino} 0 EOF`;
}

const show = (sessions: SessionView[]) => sessions.map((s) => `${s.session_id.slice(0, 8)}:${s.state}:${s.detail}:${s.project}${s.live ? ':live' : ''}`).sort();

// --- the pieces ---------------------------------------------------------------

test('agy: step metadata gives the tool, the last change and when each status began; junk gives nothing', () => {
  const m = stepMeta(meta({ created: 1_000, tool: 'run_command', updated: 9_500, history: [[S.PENDING, 2_000], [S.RUNNING, 3_000], [S.WAITING, 4_250]] }));
  assert.equal(m.tool, 'run_command');
  assert.equal(m.updated, 9_500);
  assert.equal(m.entered.get(S.WAITING), 4_250);
  assert.equal(m.entered.get(S.PENDING), 2_000);
  assert.equal(stepMeta(Uint8Array.from([0xff, 0xff, 0xff])).tool, undefined);
  assert.equal(stepMeta(null).entered.size, 0);
  // A name that isn't an identifier (free text) is not taken.
  const odd = Uint8Array.from(bField(4, bField(2, [...Buffer.from('rm -rf / please')])));
  assert.equal(stepMeta(odd).tool, undefined);
});

test('agy: the state of a conversation from its last steps', () => {
  const at = 1_790_000_000_000;
  const metaOf = (steps: StepSpec[]) => (idx: number) => {
    const s = steps[idx]!;
    return stepMeta(meta({ created: s.at, tool: s.tool, updated: s.at, history: s.history ?? [[s.status, s.at]] }));
  };
  const derive = (steps: StepSpec[]) => {
    const rows = steps.map((s, idx) => ({ idx, type: s.type, status: s.status })).reverse();
    const r = deriveAgy(rows, metaOf(steps));
    return `${r.state}:${r.detail}`;
  };
  const you = { type: T.USER_INPUT, status: S.DONE, at };
  assert.equal(derive([]), 'idle:');
  assert.equal(derive([you]), 'active:');
  assert.equal(derive([you, { type: T.PLANNER_RESPONSE, status: S.GENERATING, at: at + 1 }]), 'active:');
  assert.equal(derive([you, { type: T.GENERIC, status: S.RUNNING, tool: 'run_command', at: at + 1 }]), 'active:run_command');
  assert.equal(derive([you, { type: T.GENERIC, status: S.DONE, tool: 'read_file', at: at + 1 }]), 'active:read_file');
  assert.equal(derive([you, { type: T.GENERIC, status: S.WAITING, tool: 'run_command', at: at + 1 }, { type: T.SYSTEM_MESSAGE, status: S.DONE, at: at + 2 }]), 'permission:run_command');
  assert.equal(derive([you, { type: T.ASK_QUESTION, status: S.WAITING, at: at + 1 }]), 'waiting:Question');
  assert.equal(derive([you, { type: T.PLANNER_RESPONSE, status: S.DONE, at: at + 1 }]), 'ready:');
  assert.equal(derive([you, { type: T.PLANNER_RESPONSE, status: S.DONE, at: at + 1 }, { type: T.CHECKPOINT, status: S.DONE, at: at + 2 }]), 'ready:');
  assert.equal(derive([you, { type: T.ERROR_MESSAGE, status: S.DONE, at: at + 1 }]), 'ready:Error');
  assert.equal(derive([you, { type: T.GENERIC, status: S.ERROR, tool: 'run_command', at: at + 1 }]), 'ready:Error');
  assert.equal(derive([you, { type: T.GENERIC, status: S.CANCELED, tool: 'run_command', at: at + 1 }]), 'waiting:Interrupted');
  assert.equal(derive([you, { type: T.GENERIC, status: 99, at: at + 1 }]), `idle:${AGY_UNKNOWN_FORMAT}`);

  // `since`: when the deciding step entered its status, not when it was created.
  const steps: StepSpec[] = [you, { type: T.GENERIC, status: S.WAITING, tool: 'run_command', at: at + 1_000, history: [[S.PENDING, at + 1_000], [S.RUNNING, at + 2_000], [S.WAITING, at + 5_000]] }];
  const r = deriveAgy(steps.map((s, idx) => ({ idx, type: s.type, status: s.status })).reverse(), metaOf(steps));
  assert.equal(r.since, at + 5_000);
});

test('agy: /proc/locks lines, waiters included; no such file is "unknown", not "none"', () => {
  const dir = tmp();
  try {
    const path = join(dir, 'locks');
    writeFileSync(path, ['1: POSIX  ADVISORY  WRITE 11713 103:07:2007807 1073741824 1073742335', '76: FLOCK  ADVISORY  WRITE 365367 00:31:15304939 0 EOF', '76: -> FLOCK  ADVISORY  WRITE 365368 00:31:15304940 0 EOF', 'garbage', ''].join('\n'));
    assert.deepEqual([...heldInodes(path)!].sort(), [15304939, 15304940, 2007807]);
    assert.equal(heldInodes(join(dir, 'missing')), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agy: workspace URIs → folder', () => {
  const folder = join(tmpdir(), 'web app');
  assert.equal(firstFolder(JSON.stringify([pathToFileURL(folder).href, 'file:///other'])), folder);
  assert.equal(firstFolder('[]'), undefined);
  assert.equal(firstFolder('not json'), undefined);
  assert.equal(firstFolder(undefined), undefined);
});

// --- the reader ---------------------------------------------------------------

// Lock lines name inodes; Windows has none to match, and there agy is read by its last write (next test).
test('agy reader: open sessions by their presence lock, closed ones gone, folders and sub-agents from the summaries', { skip: process.platform === 'win32' }, () => {
  const root = tmp();
  const now = Date.now();
  try {
    const old = now - 3 * 3_600_000;
    // 1: open, waiting for permission to run a command, idle for hours on the screen.
    conversation(root, ID(1), [{ type: T.USER_INPUT, status: S.DONE, at: old }, { type: T.GENERIC, status: S.WAITING, tool: 'run_command', at: old + 1000 }], old);
    // 2: open, its answer given.
    conversation(root, ID(2), [{ type: T.USER_INPUT, status: S.DONE, at: now - 5000 }, { type: T.PLANNER_RESPONSE, status: S.DONE, at: now - 4000 }]);
    // 3: closed long ago (lock free).
    conversation(root, ID(3), [{ type: T.USER_INPUT, status: S.DONE, at: old }, { type: T.PLANNER_RESPONSE, status: S.DONE, at: old }], old);
    // 4: a sub-agent of 2, open.
    conversation(root, ID(4), [{ type: T.GENERIC, status: S.RUNNING, tool: 'grep_search', at: now }]);
    // 5: lock free but written a moment ago (just closed, or a lock agy no longer takes): shown, not live.
    conversation(root, ID(5), [{ type: T.USER_INPUT, status: S.DONE, at: now - 1000 }, { type: T.PLANNER_RESPONSE, status: S.GENERATING, at: now - 500 }]);
    // 6: open, just started: no steps.
    conversation(root, ID(6), []);
    summaries(root, [
      { id: ID(1), folder: join(root, 'work', 'api') },
      { id: ID(2), folder: join(root, 'work', 'web') },
      { id: ID(4), folder: join(root, 'work', 'web'), parent: ID(2) },
    ]);
    const locks = join(root, 'proc-locks');
    writeFileSync(locks, [presence(root, ID(1)), presence(root, ID(2)), presence(root, ID(4)), presence(root, ID(6))].join('\n') + '\n');
    presence(root, ID(3));
    presence(root, ID(5));

    const read = createAgyReader({ locksPath: locks });
    const got = read({ root, now, maxAgeMs: 15 * 60_000 });
    assert.deepEqual(show(got), [
      `${ID(1).slice(0, 8)}:permission:run_command:api:live`,
      `${ID(2).slice(0, 8)}:ready::web:live`,
      `${ID(5).slice(0, 8)}:active::${ID(5).slice(0, 8)}`,
      `${ID(6).slice(0, 8)}:idle::${ID(6).slice(0, 8)}:live`,
    ]);
    const one = got.find((s) => s.session_id === ID(1))!;
    assert.equal(one.provider, 'agy');
    assert.equal(one.cwd, join(root, 'work', 'api'));
    assert.equal(one.since, old + 1000);

    // Closing agy frees the lock: the session goes away at once (its file is older than the grace time).
    writeFileSync(locks, presence(root, ID(2)) + '\n');
    const later = read({ root, now: now + AGY_GRACE_MS + 1000, maxAgeMs: 15 * 60_000 });
    assert.deepEqual(show(later), [`${ID(2).slice(0, 8)}:ready::web:live`]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('agy reader: where the system lists no locks, recent conversations by their last write', () => {
  const root = tmp();
  const now = Date.now();
  try {
    conversation(root, ID(1), [{ type: T.USER_INPUT, status: S.DONE, at: now }, { type: T.GENERIC, status: S.RUNNING, tool: 'edit_file', at: now }]);
    conversation(root, ID(2), [{ type: T.PLANNER_RESPONSE, status: S.DONE, at: now - 3_600_000 }], now - 3_600_000);
    const got = createAgyReader({ locksPath: join(root, 'no-such-file') })({ root, now, maxAgeMs: 15 * 60_000 });
    assert.deepEqual(show(got), [`${ID(1).slice(0, 8)}:active:edit_file:${ID(1).slice(0, 8)}`]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('agy reader: a database of another shape says so on its tile and the rest go on', () => {
  const root = tmp();
  const now = Date.now();
  try {
    const changed = CONVERSATION_SQL.replace('`status` integer NOT NULL DEFAULT 0,', '').replace(/^CREATE INDEX `idx_steps_status`.*$/m, '');
    conversation(root, ID(1), [{ type: T.USER_INPUT, status: S.DONE, at: now }], undefined, changed);
    conversation(root, ID(2), [{ type: T.PLANNER_RESPONSE, status: S.DONE, at: now }]);
    mkdirSync(join(root, 'conversations', 'not-a-uuid.db'), { recursive: true });
    writeFileSync(join(root, 'conversations', `${ID(3)}.db`), 'not a database');
    const got = createAgyReader({ locksPath: join(root, 'none') })({ root, now, maxAgeMs: 15 * 60_000 });
    assert.deepEqual(show(got), [
      `${ID(1).slice(0, 8)}:idle:${AGY_UNKNOWN_FORMAT}:${ID(1).slice(0, 8)}`,
      `${ID(2).slice(0, 8)}:ready::${ID(2).slice(0, 8)}`,
      `${ID(3).slice(0, 8)}:idle:agy: unreadable right now:${ID(3).slice(0, 8)}`,
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * agy's connection, in a process of its own as in real life (within one
 * process SQLite shares the WAL index between connections, which would hide
 * a write to it). Lines on stdin are SQL; it answers `ok` once each is done.
 */
function agyProcess(path: string) {
  const code = `
    import { DatabaseSync } from 'node:sqlite';
    import { createInterface } from 'node:readline';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
    process.stdout.write('ok\\n');
    for await (const line of createInterface({ input: process.stdin })) {
      if (line === 'close') { db.close(); process.stdout.write('ok\\n', () => process.exit(0)); break; }
      const { sql, args } = JSON.parse(line);
      db.prepare(sql).run(...args.map((a) => (a && a.blob ? Buffer.from(a.blob, 'base64') : a)));
      process.stdout.write('ok\\n');
    }
  `;
  const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', code, path], {
    stdio: ['pipe', 'pipe', 'inherit'],
    // Not a test process of node:test's own (that variable would make it report to the runner).
    env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'NODE_TEST_CONTEXT')),
  });
  const exited = new Promise((r) => child.once('exit', r));
  const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
  const ok = async () => assert.equal((await lines.next()).value, 'ok');
  return {
    ready: ok(),
    async run(sql: string, ...args: unknown[]) {
      child.stdin!.write(JSON.stringify({ sql, args: args.map((a) => (a instanceof Uint8Array ? { blob: Buffer.from(a).toString('base64') } : a)) }) + '\n');
      await ok();
    },
    async close() {
      child.stdin!.write('close\n');
      await ok();
      child.stdin!.end();
      await exited;
    },
  };
}

test('agy reader: reads a WAL that agy is still writing, and writes nothing to the database, WAL or index', async () => {
  const root = tmp();
  const now = Date.now();
  const hash = (p: string) => (existsSync(p) ? createHash('sha256').update(readFileSync(p)).digest('hex') : 'absent');
  const files = (p: string) => [p, `${p}-wal`, `${p}-shm`].map((f) => `${f.slice(-4)} ${hash(f)} ${existsSync(f) ? statSync(f).mtimeMs : 0}`);
  try {
    const path = join(root, 'conversations', `${ID(1)}.db`);
    mkdirSync(join(root, 'conversations'), { recursive: true });
    const agy = agyProcess(path);
    await agy.ready;
    try {
      for (const stmt of CONVERSATION_SQL.split(';').map((x) => x.replace(/^--.*$/gm, '').trim()).filter(Boolean)) await agy.run(stmt);
      const insert = 'INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)';
      await agy.run(insert, 0, T.USER_INPUT, S.DONE, meta({ created: now, updated: now }));
      await agy.run(insert, 1, T.GENERIC, S.RUNNING, meta({ created: now, tool: 'run_command', updated: now }));
      assert.ok(statSync(`${path}-wal`).size > 0);
      const read = createAgyReader({ locksPath: join(root, 'none') });
      const before = files(path);
      assert.deepEqual(show(read({ root, now, maxAgeMs: 60_000 })), [`${ID(1).slice(0, 8)}:active:run_command:${ID(1).slice(0, 8)}`]);
      assert.deepEqual(files(path), before);
      // The tool now waits for you: seen on the next change.
      await agy.run('UPDATE steps SET status = ? WHERE idx = 1', S.WAITING);
      const mid = files(path);
      assert.deepEqual(show(read({ root, now, maxAgeMs: 60_000 })), [`${ID(1).slice(0, 8)}:permission:run_command:${ID(1).slice(0, 8)}`]);
      assert.deepEqual(files(path), mid);
    } finally {
      await agy.close();
    }
    // Closed: no WAL or index left; reading must not create them.
    assert.equal(existsSync(`${path}-wal`), false);
    const again = createAgyReader({ locksPath: join(root, 'none') })({ root, now, maxAgeMs: 60_000 });
    assert.equal(again.length, 1);
    assert.equal(existsSync(`${path}-wal`), false);
    assert.equal(existsSync(`${path}-shm`), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('loadSessions: an agy session agy says is open stays past "forget a quiet log", like a hook’s', async () => {
  const dir = tmp();
  const now = Date.now();
  const rec = (id: string, live: boolean): SessionView => ({ schemaVersion: 1, session_id: id, provider: 'agy', state: 'ready', detail: '', project: id, since: now - 40 * 60_000, updated: now - 40 * 60_000, event: 'step', ...(live ? { live: true } : {}) });
  try {
    const got = await loadSessions({ dir, zombieMs: 15 * 60_000, staleMs: 2 * 3_600_000, fileStaleMs: 15 * 60_000, reap: false }, undefined, now, undefined, [rec('open', true), rec('closed', false)]);
    assert.deepEqual(got.map((s) => s.session_id), ['open']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
