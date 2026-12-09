/**
 * The model of each session: from Claude Code's transcripts, from the passive
 * readers' logs (Codex, Qwen, agy, status files) and on the tile. Every
 * fixture is synthetic: no real conversation.
 */
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createClaudeTranscripts, emptyState, extrasOf, foldLine, projectSlug, readTranscript, runningSubagents, type TranscriptState } from './readers/claude.ts';
import { cleanModel, passiveRecord } from './readers/common.ts';
import { createAgyReader, genModel } from './readers/agy.ts';
import { parseRollout } from './readers/codex.ts';
import { parseQwenChat } from './readers/qwen.ts';
import { parseStatus } from './readers/status.ts';
import { claudeDirs, loadSessions, withExtras } from './source.ts';
import { contextWindow, costAt, costOf, priceFor } from './pricing.ts';
import { shortModel } from './format.ts';
import type { SessionView } from './types.ts';

const jsonl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const tmp = () => mkdtempSync(join(tmpdir(), 'agents-models-'));

const prompt = () => ({ type: 'user', message: { role: 'user', content: 'synthetic' }, uuid: 'u', timestamp: '2026-12-01T10:00:00.000Z' });

test('cleanModel: model names pass, placeholders, sentences and junk do not', () => {
  for (const m of ['claude-sonnet-4-5', 'gpt-5-codex', 'gemini-3-pro', 'qwen3-coder-plus', 'models/gemini-2.5-pro', 'claude-opus-4-1@20250805', 'llama3.1:8b']) assert.equal(cleanModel(m), m);
  assert.equal(cleanModel('  gpt-5 '), 'gpt-5');
  for (const m of ['<synthetic>', '', 'two words', 'x'.repeat(81), 42, undefined, null, 'a\nb']) assert.equal(cleanModel(m), undefined);
});

test('shortModel: no vendor prefix nor release date on the tile', () => {
  assert.equal(shortModel('claude-opus-4-1-20250805'), 'opus-4-1');
  assert.equal(shortModel('claude-sonnet-4-5@20250929'), 'sonnet-4-5');
  assert.equal(shortModel('models/gemini-2.5-pro'), 'gemini-2.5-pro');
  assert.equal(shortModel('gpt-5-codex'), 'gpt-5-codex');
});

const fstat = (p: string) => {
  const s = statSync(p);
  return { size: s.size, mtimeMs: s.mtimeMs, ino: s.ino };
};
const usage = (input: number, output: number, cacheRead = 0, cacheWrite = 0) => ({ input_tokens: input, output_tokens: output, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite, service_tier: 'standard' });
/** An answer written as Claude Code does: one line per content block, the same id and usage on each. */
const answerLines = (id: string, model: string, u: object, extra: object = {}, blocks: object[] = [{ type: 'text', text: 'synthetic' }]) =>
  blocks.map((b) => ({ parentUuid: null, isSidechain: false, type: 'assistant', requestId: `req_${id}`, message: { model, id: `msg_${id}`, type: 'message', role: 'assistant', content: [b], usage: u }, uuid: 'u', timestamp: '2026-12-01T10:00:00.000Z', ...extra }));

function fold(rows: object[]): TranscriptState {
  const s = emptyState();
  for (const r of rows) foldLine(s, JSON.stringify(r));
  return s;
}

test('Claude transcript: the last answer’s model; notices, sub-agents and tool inputs that say "model" do not count', () => {
  const rows = [
    ...answerLines('1', 'claude-sonnet-4-6', usage(10, 5)),
    prompt(),
    // A tool result whose text looks like an answer: not one.
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: '{"type":"assistant","message":{"model":"fake"}}' }] } },
    ...answerLines('2', 'claude-haiku-4-5', usage(1, 1), { isSidechain: true }),
    ...answerLines('3', '<synthetic>', usage(0, 0)),
  ];
  assert.equal(extrasOf(fold(rows), undefined).model, 'claude-sonnet-4-6');
  assert.equal(extrasOf(fold([...rows, ...answerLines('4', 'claude-opus-4-8', usage(1, 1))]), undefined).model, 'claude-opus-4-8', 'a switch or fallback shows');
  const none = emptyState();
  foldLine(none, 'not json {"type":"assistant"');
  assert.deepEqual(extrasOf(none, undefined), {});
});

test('Claude transcript: tokens once per answer, by model; cost at list prices; context of the last answer', () => {
  const s = fold([
    ...answerLines('1', 'claude-opus-5-5', usage(100, 200, 1_000_000, 10_000), {}, [{ type: 'thinking' }, { type: 'text', text: 'synthetic' }, { type: 'tool_use', id: 't1', name: 'Bash', input: {} }]),
    ...answerLines('2', 'claude-sonnet-5-5', usage(50, 50, 0, 0)),
  ]);
  const e = extrasOf(s, undefined);
  assert.equal(e.tokens, 100 + 200 + 1_000_000 + 10_000 + 100, 'three lines of answer 1 count once');
  assert.deepEqual(e.usage, { input: 150, output: 250, cacheRead: 1_000_000, cacheWrite: 10_000 });
  // Opus 5.5: $4 in, $20 out, $0.20 cache read, $5 cache write; Sonnet 5.5: $2, $10.
  const want = (100 * 4 + 200 * 20 + 1_000_000 * 0.2 + 10_000 * 5) / 1e6 + (50 * 2 + 50 * 10) / 1e6;
  assert.ok(Math.abs(e.cost! - want) < 1e-9, `${e.cost} vs ${want}`);
  assert.equal(e.context, 50 / 1_000_000, 'the last answer’s input over a 1M window');
  // A model with no price: no cost, tokens still.
  const odd = extrasOf(fold(answerLines('9', 'claude-unknown-1', usage(10, 10))), undefined);
  assert.equal(odd.cost, undefined);
  assert.equal(odd.tokens, 20);
  assert.equal(odd.context, undefined);
  // `[1m]` asked: a one-million window even for a model listed smaller.
  const big = extrasOf(fold(answerLines('8', 'claude-haiku-4-5', usage(500_000, 1), { requestedModel: 'claude-haiku-4-5[1m]' })), undefined);
  assert.equal(big.context, 0.5);
  const small = extrasOf(fold(answerLines('7', 'claude-haiku-4-5', usage(150_000, 1))), undefined);
  assert.equal(small.context, 0.75);
});

test('Claude transcript: permission mode, effort, pull request, API errors until the next answer', () => {
  const rows: object[] = [
    { ...prompt(), permissionMode: 'plan' },
    ...answerLines('1', 'claude-opus-5-5', usage(1, 1), { effort: 'high', perTurnEffort: 'high' }),
    { type: 'pr-link', sessionId: 's', prNumber: 131, prUrl: 'https://github.com/acme/web/pull/131', prRepository: 'acme/web', timestamp: 't' },
    { ...prompt(), permissionMode: 'acceptEdits' },
    { type: 'assistant', isApiErrorMessage: true, error: 'rate_limit', apiErrorStatus: 429, message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'synthetic' }] } },
  ];
  const e = extrasOf(fold(rows), undefined);
  assert.equal(e.permissionMode, 'acceptEdits');
  assert.equal(e.effort, 'high');
  assert.deepEqual(e.pr, { url: 'https://github.com/acme/web/pull/131', number: 131, repo: 'acme/web' });
  assert.equal(e.apiError, 'rate_limit');
  assert.equal(extrasOf(fold([...rows, ...answerLines('2', 'claude-opus-5-5', usage(1, 1))]), undefined).apiError, undefined);
  // Retrying: the kind only, from the flags.
  const retry = { type: 'system', subtype: 'api_error', level: 'error', error: { message: 'synthetic', connection: { code: 'ECONNRESET' }, isNetworkDown: true, rateLimits: null }, retryAttempt: 1 };
  assert.equal(extrasOf(fold([retry]), undefined).apiError, 'network');
  assert.equal(extrasOf(fold([{ ...retry, error: { rateLimits: { x: 1 } } }]), undefined).apiError, 'rate_limit');
  // Junk is not kept.
  const junk = extrasOf(fold([{ ...prompt(), permissionMode: 'rm -rf /' }, { type: 'pr-link', prNumber: 'x', prUrl: 'javascript:alert(1)', prRepository: 'a' }]), undefined);
  assert.equal(junk.permissionMode, undefined);
  assert.equal(junk.pr, undefined);
});

test('Claude transcript: Agent calls without their result are sub-agents at work; the subagents folder wins', () => {
  const call = (id: string) => answerLines(id, 'claude-opus-5-5', usage(1, 1), {}, [{ type: 'tool_use', id: `toolu_${id}`, name: 'Agent', input: { description: 'synthetic', prompt: 'synthetic' } }]);
  const result = (id: string) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${id}`, content: 'synthetic'.repeat(10_000) }] }, toolUseResult: { status: 'completed' } });
  const s = fold([...call('a'), ...call('b'), result('a')]);
  assert.equal(extrasOf(s, undefined).subagents, 1);
  assert.equal(extrasOf(s, 3).subagents, 3);
  assert.equal(extrasOf(fold([...call('c'), result('c')]), undefined).subagents, undefined);

  const dir = tmp();
  try {
    const now = Date.now();
    const meta = (id: string, o: object, at = now) => {
      writeFileSync(join(dir, `agent-${id}.jsonl`), jsonl([prompt()]));
      writeFileSync(join(dir, `agent-${id}.meta.json`), JSON.stringify({ agentType: 'general-purpose', description: 'synthetic', toolUseId: `toolu_${id}`, requestShape: 'background', ...o }));
      for (const f of [`agent-${id}.jsonl`, `agent-${id}.meta.json`]) utimesSync(join(dir, f), at / 1000, at / 1000);
    };
    meta('1', {});
    meta('2', { finished: true });
    meta('3', {}, now - 31 * 60_000); // silent too long: a leftover
    meta('4', { parentAgentId: '1' });
    assert.equal(runningSubagents(dir, now), 2);
    assert.equal(runningSubagents(join(dir, 'none'), now), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Claude transcript: read in pieces, then only what is appended; a half-written line waits; a new file starts over', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 't.jsonl');
    // Over a few pieces of 1 MiB, with big lines between answers.
    const filler = jsonl(Array.from({ length: 30 }, () => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'p'.repeat(100_000) }] } })));
    writeFileSync(path, jsonl(answerLines('1', 'claude-sonnet-5-5', usage(10, 10))) + filler + jsonl(answerLines('2', 'claude-sonnet-5-5', usage(10, 10))));
    const a = await readTranscript(path, fstat(path));
    assert.equal(extrasOf(a, undefined).tokens, 40);
    assert.equal(a.consumed, a.size);
    assert.equal(await readTranscript(path, fstat(path), a), a, 'unchanged: nothing read');
    // A fallback, and a line still being written.
    appendFileSync(path, jsonl(answerLines('3', 'claude-opus-5-5', usage(5, 5))) + '{"type":"assistant","requestId":"req_4","message":{"model":"claude-ha');
    const b = await readTranscript(path, fstat(path), a);
    const eb = extrasOf(b, undefined);
    assert.equal(eb.model, 'claude-opus-5-5');
    assert.equal(eb.tokens, 50);
    assert.ok(b.consumed < b.size);
    appendFileSync(path, 'iku-5-5","id":"msg_4","usage":{"input_tokens":1,"output_tokens":1}}}\n');
    const c = await readTranscript(path, fstat(path), b);
    assert.equal(extrasOf(c, undefined).model, 'claude-haiku-5-5');
    assert.equal(extrasOf(c, undefined).tokens, 52);
    // Replaced by a shorter file: read again from the start.
    writeFileSync(path, jsonl(answerLines('1', 'claude-sonnet-5-5', usage(1, 1))));
    assert.equal(extrasOf(await readTranscript(path, fstat(path), c), undefined).tokens, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Claude transcripts: found by the session’s folder, or in any project folder; ids that are paths are refused', async () => {
  const home = tmp();
  try {
    const conf = join(home, '.claude');
    const id1 = '11111111-2222-4333-8444-555555555555';
    const id2 = '66666666-2222-4333-8444-555555555555';
    const cwd = '/home/user/dev/web-app';
    mkdirSync(join(conf, 'projects', projectSlug(cwd)), { recursive: true });
    writeFileSync(join(conf, 'projects', projectSlug(cwd), `${id1}.jsonl`), jsonl([prompt(), ...answerLines('1', 'claude-sonnet-5-5', usage(1, 1))]));
    // Started elsewhere, then the session moved (its record's cwd is not the folder's).
    mkdirSync(join(conf, 'projects', '-home-user'), { recursive: true });
    writeFileSync(join(conf, 'projects', '-home-user', `${id2}.jsonl`), jsonl(answerLines('2', 'claude-opus-5-5', usage(1, 1))));

    const tx = createClaudeTranscripts([join(home, '.claude-work'), conf]);
    assert.equal(projectSlug(cwd), '-home-user-dev-web-app');
    assert.equal((await tx.extrasOf({ session_id: id1, cwd }))?.model, 'claude-sonnet-5-5');
    assert.equal((await tx.extrasOf({ session_id: id2, cwd }))?.model, 'claude-opus-5-5');
    assert.equal(await tx.extrasOf({ session_id: '../../etc/passwd', cwd }), undefined);
    // Not there yet: looked for again only after a while.
    const id3 = '77777777-2222-4333-8444-555555555555';
    const t0 = Date.now();
    assert.equal(await tx.extrasOf({ session_id: id3, cwd }, t0), undefined);
    writeFileSync(join(conf, 'projects', projectSlug(cwd), `${id3}.jsonl`), jsonl(answerLines('3', 'claude-haiku-5-5', usage(1, 1))));
    assert.equal(await tx.extrasOf({ session_id: id3, cwd }, t0 + 1000), undefined);
    assert.equal((await tx.extrasOf({ session_id: id3, cwd }, t0 + 61_000))?.model, 'claude-haiku-5-5');
    tx.sweep();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('claudeDirs: typed folders, else $CLAUDE_CONFIG_DIR and ~/.claude', () => {
  assert.deepEqual(claudeDirs([], {}, '/h'), [join('/h', '.claude')]);
  assert.deepEqual(claudeDirs([' '], { CLAUDE_CONFIG_DIR: '~/.claude-work' }, '/h'), [join('/h', '.claude-work'), join('/h', '.claude')]);
  assert.deepEqual(claudeDirs(['~/a', '/b', '~/a'], { CLAUDE_CONFIG_DIR: '/x' }, '/h'), [join('/h', 'a'), '/b']);
});

test('prices: first match, [1m] and models/ ignored for matching; cache defaults; a model without price has no cost', () => {
  assert.equal(priceFor('claude-opus-5-5')?.input, 4);
  assert.equal(priceFor('claude-opus-5-5[1m]')?.input, 4);
  assert.equal(priceFor('claude-opus-5')?.input, 5, 'opus-5-5 is listed before opus-5*');
  assert.equal(priceFor('models/gemini-2.5-pro')?.input, 1.25);
  assert.equal(priceFor('GPT-5-CODEX')?.output, 10);
  assert.equal(priceFor('mystery'), undefined);
  assert.equal(costAt({ input: 1e6, output: 0, cacheRead: 1e6, cacheWrite: 1e6 }, { pattern: 'x', input: 2, output: 0 }), 2 + 0.2 + 2.5);
  assert.equal(costOf({ 'claude-opus-5-5': { input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0 }, mystery: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 } }), undefined);
  assert.equal(contextWindow('claude-haiku-4-5'), 200_000);
  assert.equal(contextWindow('anything[1m]'), 1_000_000);
  assert.equal(contextWindow('mystery'), undefined);
  const mine = [{ pattern: 'my-*', input: 1, output: 1, cacheRead: 0, cacheWrite: 0, context: 0 }];
  assert.equal(priceFor('my-model', mine)?.input, 1);
  assert.equal(contextWindow('my-model', mine), undefined, '0: unknown');
});

const hookRec = (id: string, provider: string, extra: object = {}): SessionView => ({
  schemaVersion: 1,
  session_id: id,
  provider: provider as SessionView['provider'],
  state: 'active',
  detail: '',
  project: 'p',
  since: 1,
  updated: 1,
  event: 'PreToolUse',
  ...extra,
});

test('withExtras: the record’s own, else the log’s, else extrasOf’s; a failing lookup costs nothing', async () => {
  const extrasOf = (r: SessionView) => (r.provider === 'claude' ? { model: 'claude-sonnet-5-5', tokens: 9 } : undefined);
  const a = await withExtras(hookRec('a', 'claude'), undefined, extrasOf);
  assert.equal(a.model, 'claude-sonnet-5-5');
  assert.equal(a.tokens, 9);
  assert.equal((await withExtras(hookRec('a', 'claude', { model: 'claude-opus-5-5' }), undefined, extrasOf)).model, 'claude-opus-5-5');
  const fromLog = passiveRecord('qwen', 'a', { state: 'ready', since: 1, updated: 1, detail: '', event: 'x', model: 'qwen3-coder-plus' });
  assert.equal((await withExtras(hookRec('a', 'qwen'), fromLog, extrasOf)).model, 'qwen3-coder-plus');
  assert.equal('model' in (await withExtras(hookRec('a', 'gemini'), undefined, extrasOf)), false);
  assert.equal('model' in (await withExtras(hookRec('a', 'claude', { model: '<synthetic>' }), undefined, undefined)), false);
  const failing = await withExtras(hookRec('a', 'claude'), undefined, async () => {
    throw new Error('boom');
  });
  assert.equal(failing.session_id, 'a');
  assert.equal(failing.model, undefined);
});

test('loadSessions: a hook’s session takes what its log says, and Claude’s from extrasOf', async () => {
  const dir = tmp();
  try {
    const now = Date.now();
    const rec = (id: string, provider: string) => ({ ...hookRec(id, provider), since: now, updated: now, cwd: '/w' });
    writeFileSync(join(dir, 'a.json'), JSON.stringify(rec('a', 'claude')));
    writeFileSync(join(dir, 'b.json'), JSON.stringify(rec('b', 'qwen')));
    const passive = passiveRecord('qwen', 'b', { state: 'ready', since: now, updated: now, detail: '', event: 'assistant', model: 'qwen3-coder-plus' });
    const got = await loadSessions({ dir, zombieMs: 60_000, staleMs: 60_000, reap: false, extrasOf: async (r) => (r.provider === 'claude' ? { model: 'claude-sonnet-5-5', cost: 1.5 } : undefined) }, undefined, now, undefined, [passive]);
    const by = Object.fromEntries(got.map((r) => [r.session_id, r]));
    assert.equal(got.length, 2);
    assert.equal(by.a!.model, 'claude-sonnet-5-5');
    assert.equal(by.a!.cost, 1.5);
    assert.equal(by.b!.model, 'qwen3-coder-plus');
    assert.equal(by.b!.event, 'PreToolUse', 'the hook’s record wins');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex: the model of the last turn_context', () => {
  const dir = tmp();
  try {
    const id = '0199a213-81c0-7800-8aa1-bbab2a035a53';
    const path = join(dir, `rollout-2026-12-01T10-00-00-${id}.jsonl`);
    const t = '2026-12-01T10:00:00.000Z';
    writeFileSync(
      path,
      jsonl([
        { timestamp: t, type: 'session_meta', payload: { id, cwd: '/w', timestamp: t } },
        { timestamp: t, type: 'turn_context', payload: { cwd: '/w', model: 'gpt-5-codex', approval_policy: 'on-request' } },
        { timestamp: t, type: 'event_msg', payload: { type: 'task_started' } },
        { timestamp: t, type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'synthetic' } },
        { timestamp: t, type: 'turn_context', payload: { cwd: '/w', model: 'gpt-5', approval_policy: 'never', effort: 'high' } },
        { timestamp: t, type: 'event_msg', payload: { type: 'task_started' } },
        {
          timestamp: t,
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 1_000_000, cached_input_tokens: 800_000, output_tokens: 10_000, reasoning_output_tokens: 4000, total_tokens: 1_010_000 },
              last_token_usage: { input_tokens: 200_000, cached_input_tokens: 150_000, output_tokens: 500, reasoning_output_tokens: 0, total_tokens: 200_500 },
              model_context_window: 400_000,
            },
            rate_limits: null,
          },
        },
      ]),
    );
    const size = readFileSync(path).length;
    const r = parseRollout(path, size, Date.parse(t))!;
    assert.equal(r.model, 'gpt-5');
    assert.equal(r.permissionMode, 'never');
    assert.equal(r.effort, 'high');
    assert.equal(r.tokens, 1_010_000);
    assert.deepEqual(r.usage, { input: 200_000, output: 10_000, cacheRead: 800_000, cacheWrite: 0 });
    // gpt-5: $1.25 in, $10 out, $0.125 cached.
    assert.ok(Math.abs(r.cost! - (200_000 * 1.25 + 10_000 * 10 + 800_000 * 0.125) / 1e6) < 1e-9);
    assert.equal(r.context, 0.5);
    writeFileSync(path, jsonl([{ timestamp: t, type: 'session_meta', payload: { id, cwd: '/w', timestamp: t } }, { timestamp: t, type: 'event_msg', payload: { type: 'task_started' } }]));
    assert.equal(parseRollout(path, readFileSync(path).length, Date.parse(t))?.model, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Qwen Code: the model of the last answer', () => {
  const dir = tmp();
  try {
    const path = join(dir, 'abc.jsonl');
    const base = { sessionId: 'abc', cwd: '/w', timestamp: '2026-12-01T10:00:00.000Z' };
    writeFileSync(
      path,
      jsonl([
        { ...base, type: 'user', message: { role: 'user', parts: [{ text: 'synthetic' }] } },
        { ...base, type: 'assistant', model: 'qwen3-coder-plus', message: { role: 'model', parts: [{ text: 'synthetic' }] } },
      ]),
    );
    assert.equal(parseQwenChat(path, readFileSync(path).length, Date.now())?.model, 'qwen3-coder-plus');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('status files: an optional model', () => {
  const now = Date.now();
  assert.equal(parseStatus({ agent: 'opencode', state: 'working', model: 'gpt-5' }, 'x', now, now)?.model, 'gpt-5');
  assert.equal(parseStatus({ agent: 'opencode', state: 'working', model: 'not a model name' }, 'x', now, now)?.model, undefined);
  assert.equal(parseStatus({ agent: 'opencode', state: 'working' }, 'x', now, now)?.model, undefined);
  const full = parseStatus({ agent: 'opencode', state: 'working', tokens: 1200, cost: 0.03, context: 0.9, subagents: 2 }, 'x', now, now)!;
  assert.deepEqual([full.tokens, full.cost, full.context, full.subagents], [1200, 0.03, 0.9, 2]);
  const bad = parseStatus({ agent: 'opencode', state: 'working', tokens: -1, cost: 'x', context: 3, subagents: 1e9 }, 'x', now, now)!;
  assert.deepEqual([bad.tokens, bad.cost, bad.context, bad.subagents], [undefined, undefined, undefined, undefined]);
});

// --- agy: gen_metadata, field 1.19 -------------------------------------------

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
const bField = (f: number, b: number[]) => [...varint(f * 8 + 2), ...varint(b.length), ...b];
const vField = (f: number, v: number) => [...varint(f * 8), ...varint(v)];
const str = (s: string) => [...Buffer.from(s)];
/** A `gen_metadata` blob: 1 the call {3 model enum, 19 model name, 20 {2 enum label}}, 3 the request (other names, not the answer’s). */
const gen = (model?: string) =>
  Uint8Array.from([
    ...bField(1, [...vField(3, 1525), ...(model ? bField(19, str(model)) : []), ...bField(20, bField(2, str('MODEL_PLACEHOLDER_M1')))]),
    ...bField(3, [...bField(28, str('gemini-requested-high')), ...bField(13, bField(39, str('synthetic')))]),
  ]);

test('agy: the model of a call is field 1.19; the request’s names and junk are not', () => {
  assert.equal(genModel(gen('gemini-3-pro')), 'gemini-3-pro');
  assert.equal(genModel(gen()), undefined);
  assert.equal(genModel(Uint8Array.from([0xff, 0xff])), undefined);
  assert.equal(genModel(Uint8Array.from(bField(1, bField(19, str('two words'))))), undefined);
  assert.equal(genModel(undefined), undefined);
});

test('agy reader: the session’s model from its newest call that names one', () => {
  const root = tmp();
  try {
    const id = '00000001-aaaa-4bbb-8ccc-dddddddddddd';
    const sql = readFileSync(new URL('./fixtures/agy-conversation.sql', import.meta.url), 'utf8');
    mkdirSync(join(root, 'conversations'), { recursive: true });
    const path = join(root, 'conversations', `${id}.db`);
    const db = new DatabaseSync(path);
    db.exec(sql);
    db.prepare('INSERT INTO steps (idx, step_type, status) VALUES (0, 14, 3)').run();
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, gen('gemini-2.5-pro'));
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(1, gen('gemini-3-pro'));
    // The newest call is still running: no name yet.
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(2, gen());
    db.close();
    const now = Date.now();
    utimesSync(path, now / 1000, now / 1000);
    const got = createAgyReader({ locksPath: join(root, 'none') })({ root, now, maxAgeMs: 15 * 60_000 });
    assert.equal(got.length, 1);
    assert.equal(got[0]!.model, 'gemini-3-pro');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
