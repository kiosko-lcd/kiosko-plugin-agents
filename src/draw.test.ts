import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBaseContext, DEFAULT_THEME, validate, type Graphics, type RenderContext, type StateContext } from '@kiosko/sdk';
import { scenario } from './demo.ts';
import { idLabels } from './draw.ts';
import { sessionsWidget, summaryWidget } from './index.ts';
import { filterSessions, SESSIONS_SOURCE, type SessionView } from './types.ts';

const NOW = new Date(2026, 10, 5, 21, 5).getTime();

/** A context whose canvas and kit only record the text drawn. */
function recorder(widget: typeof sessionsWidget | typeof summaryWidget, options: Record<string, unknown>, o: { sessions?: SessionView[]; locale?: string; timeFormat?: '24h' | '12h'; box?: { x: number; y: number; w: number; h: number } } = {}) {
  const texts: string[] = [];
  const g = new Proxy({} as Record<string, unknown>, {
    get: (target, k) => (k in target ? target[k as string] : () => undefined),
    set: (target, k, v) => ((target[k as string] = v), true),
  }) as unknown as Graphics;
  const record = (_g: unknown, s: string) => (texts.push(s), 10);
  const kit = {
    truncate: (_g: unknown, s: string) => s,
    wrapLines: (_g: unknown, s: string) => [s],
    fitSize: (_g: unknown, _s: string, _w: number, f: { size: number }) => f.size,
    measureTracked: () => 10,
    drawTracked: record,
    drawClipped: record,
    css: () => '#000000',
    hex: () => [0, 0, 0],
  };
  const sessions = o.sessions ?? scenario('threeClaim', NOW);
  const ctx = {
    ...createBaseContext({ now: NOW, locale: o.locale ?? 'en', timeFormat: o.timeFormat ?? '24h' }),
    box: o.box ?? { x: 0, y: 0, w: 1500, h: 390 },
    options: validate(widget.options!, options).value,
    theme: DEFAULT_THEME,
    fonts: DEFAULT_THEME.fonts,
    kit,
    sources: { [SESSIONS_SOURCE]: { sessions }, 'system/vitals': { mem: { used: 44 * 1024 ** 3, total: 62 * 1024 ** 3 } } },
    working: true,
    preview: false,
  } as unknown as RenderContext<never, never>;
  return { g, ctx, texts };
}

const state = (widget: typeof sessionsWidget, options: Record<string, unknown>, sessions: SessionView[]) =>
  ({ options: validate(widget.options!, options).value, data: undefined, sources: { [SESSIONS_SOURCE]: { sessions } }, now: NOW, working: true }) as unknown as StateContext<never, never>;

test('filterSessions: projects by name, repo or folder; states left out; meetings have no project', () => {
  const all = scenario('meeting', NOW);
  const names = (f: Parameters<typeof filterSessions>[1]) => filterSessions(all, f).map((s) => s.project);
  assert.deepEqual(names({}), ['Architecture review', 'web-app', 'api-gateway']);
  assert.deepEqual(names({ projects: ['web-*'] }), ['Architecture review', 'web-app']);
  assert.deepEqual(names({ projects: ['!web-app'] }), ['Architecture review', 'api-gateway']);
  assert.deepEqual(names({ projects: ['/home/user/dev/api-*'] }), ['Architecture review', 'api-gateway'], 'by its folder');
  assert.deepEqual(names({ hideStates: ['active', 'waiting'] }), ['web-app']);
});

test('sessions: the filter decides what is drawn, urgent, idle and empty', () => {
  const r = recorder(sessionsWidget, { projects: ['web-app', 'docs-*'] });
  sessionsWidget.render(r.g, r.ctx);
  assert.ok(r.texts.includes('web-app') && r.texts.includes('docs-site'));
  assert.ok(!r.texts.includes('infra') && !r.texts.includes('api-gateway'));
  const all = scenario('threeClaim', NOW);
  assert.equal(sessionsWidget.urgent!(state(sessionsWidget, {}, all)), true, 'infra waits for a permission');
  assert.equal(sessionsWidget.urgent!(state(sessionsWidget, { projects: ['!infra'] }, all)), false, 'not this widget\'s business');
  assert.equal(sessionsWidget.empty!(state(sessionsWidget, { hideStates: ['permission', 'waiting', 'ready', 'active'] }, all)), true);
  assert.equal(sessionsWidget.empty!(state(sessionsWidget, {}, all)), false, 'sessions to show');
  assert.equal(sessionsWidget.empty!({ ...state(sessionsWidget, {}, all), sources: {} }), false, 'not read yet: loading, not empty');
  assert.equal(sessionsWidget.idle!(state(sessionsWidget, { projects: ['nothing-like-this'] }, all)), true);
  const none = recorder(sessionsWidget, { projects: ['nothing-like-this'] }, { locale: 'es' });
  sessionsWidget.render(none.g, none.ctx);
  assert.deepEqual(none.texts, ['Sin sesiones de agentes']);
});

test('sessions: maxTiles sends the rest to the summary column; ids and detail can go', () => {
  const r = recorder(sessionsWidget, { maxTiles: 2 });
  sessionsWidget.render(r.g, r.ctx);
  assert.ok(r.texts.includes('+2 more'), r.texts.join('|'));
  const full = recorder(sessionsWidget, {});
  sessionsWidget.render(full.g, full.ctx);
  assert.ok(full.texts.includes('CLAUDE · sonnet-5-5 · A1B2C3'), full.texts.join('|'));
  assert.ok(full.texts.includes('Waiting for your input'));
  const bare = recorder(sessionsWidget, { showId: false, detailLines: 0 });
  sessionsWidget.render(bare.g, bare.ctx);
  assert.ok(!bare.texts.some((s) => s.includes('A1B2C3')));
  assert.ok(!bare.texts.includes('Waiting for your input'));
  assert.ok(bare.texts.includes('web-app'));
});

test('sessions: cost or tokens, a nearly full context and the pull request in the footer; each can go', () => {
  const base = scenario('one', NOW)[0]!;
  const sessions = [{ ...base, model: 'claude-opus-5-5', cost: 12.4, tokens: 1_400_000, context: 0.86, pr: { url: 'https://github.com/acme/web/pull/131', number: 131, repo: 'acme/web' } }];
  const r = recorder(sessionsWidget, {}, { sessions, locale: 'es' });
  sessionsWidget.render(r.g, r.ctx);
  for (const want of ['CLAUDE · opus-5-5 · A1B2C3', '$12.40', 'contexto 86%', '#131']) assert.ok(r.texts.includes(want), `${want} in ${r.texts.join('|')}`);
  const tok = recorder(sessionsWidget, { showUsage: 'tokens', showContext: false, showPr: false }, { sessions });
  sessionsWidget.render(tok.g, tok.ctx);
  assert.ok(tok.texts.includes('1.4M tok'));
  assert.ok(!tok.texts.some((s) => s.startsWith('context') || s === '#131' || s.startsWith('$')));
  const calm = recorder(sessionsWidget, {}, { sessions: [{ ...sessions[0]!, context: 0.5 }] });
  sessionsWidget.render(calm.g, calm.ctx);
  assert.ok(!calm.texts.some((s) => s.startsWith('context')), 'under 80 %: not shown');
  const none = recorder(sessionsWidget, { showUsage: 'none' }, { sessions });
  sessionsWidget.render(none.g, none.ctx);
  assert.ok(!none.texts.some((s) => s.startsWith('$') || s.endsWith('tok')));
});

test('sessions: the model, short, in the corner with the agent and the id; it can go', () => {
  const r = recorder(sessionsWidget, {});
  sessionsWidget.render(r.g, r.ctx);
  assert.ok(r.texts.includes('CODEX · gpt-5-codex · C3D4E5'), r.texts.join('|'));
  assert.ok(r.texts.includes('GEMINI · B2C3D4'), 'no model: as before');
  const off = recorder(sessionsWidget, { showModel: false });
  sessionsWidget.render(off.g, off.ctx);
  assert.ok(!off.texts.some((s) => s.includes('sonnet') || s.includes('gpt-5')));
  const r0 = scenario('threeClaim', NOW)[0]!;
  assert.deepEqual(idLabels(r0, { showId: true, showModel: true }), ['CLAUDE · sonnet-5-5 · A1B2C3', 'sonnet-5-5 · A1B2C3', 'CLAUDE · A1B2C3', 'A1B2C3']);
  assert.deepEqual(idLabels(r0, { showId: false, showModel: true }), ['CLAUDE · sonnet-5-5', 'sonnet-5-5']);
  assert.deepEqual(idLabels(r0, { showId: false, showModel: false }), []);
});

test('sessions: times through ctx.fmt, a meeting\'s start in the configured clock', () => {
  const r = recorder(sessionsWidget, {}, { sessions: scenario('meeting', NOW), timeFormat: '12h' });
  sessionsWidget.render(r.g, r.ctx);
  assert.ok(r.texts.includes('9:09 PM'), r.texts.join('|'));
  assert.ok(r.texts.includes('4 min'), 'a countdown rounds up');
  assert.ok(r.texts.includes('2 min'));
});

test('summary: parts can go, the clock follows the time format, projects filter the counts', () => {
  const all = recorder(summaryWidget, {}, { timeFormat: '12h' });
  summaryWidget.render(all.g, all.ctx);
  assert.equal(all.texts[0], '9:05 PM');
  assert.ok(all.texts.includes('RAM: 44GB/62GB'));
  assert.ok(all.texts.includes('4 consoles'));
  assert.ok(all.texts.includes('3 waiting for you'));
  const lean = recorder(summaryWidget, { showRam: false, showConsoles: false, showClock: false, projects: ['infra'] }, { locale: 'es' });
  summaryWidget.render(lean.g, lean.ctx);
  assert.deepEqual(lean.texts, ['1 te espera']);
});

test('summary counts: singular and plural in each language', async () => {
  const { plural } = await import('@kiosko/sdk');
  const { COUNT } = await import('./texts.ts');
  assert.equal(plural(1, COUNT.consoles, 'en'), '1 console');
  assert.equal(plural(3, COUNT.consoles, 'en'), '3 consoles');
  assert.equal(plural(1, COUNT.waiting, 'es'), '1 te espera');
  assert.equal(plural(2, COUNT.waiting, 'es'), '2 te esperan');
  assert.equal(plural(2, COUNT.consoles, 'zh-TW'), '2 個終端機');
  assert.equal(plural(2, COUNT.waiting, 'zh-CN'), '2 个在等你');
});
