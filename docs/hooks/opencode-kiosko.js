// OpenCode → Kiosko: writes one status file per OpenCode session to
// ~/.config/kiosko/agents/, which the Kiosko `agents` plugin reads (the
// status-file format is in its README). Copy this file to
// ~/.config/opencode/plugins/ (global) or .opencode/plugins/ (one project).
//
// Events, as documented in https://opencode.ai/docs/plugins/ (Events) and
// typed in @opencode-ai/sdk: session.status {sessionID, status: {type:
// busy|idle|retry}}, session.idle, permission.asked (permission.updated in
// older releases), permission.replied, question.asked, question.replied,
// session.deleted {info: {id}}, and message.updated {info}, whose assistant
// messages carry their model (`modelID`), `cost` and `tokens` ({input,
// output, reasoning, cache: {read, write}}): written as `model`, and the
// session's sums as `tokens` and `cost`.
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DIR = process.env.KIOSKO_AGENTS_STATUS_DIR || join(homedir(), '.config', 'kiosko', 'agents');
const safe = (id) => String(id).replace(/[^\w.:@-]/g, '_').slice(0, 128);

export const KioskoAgents = async ({ directory }) => {
  // The model of each session's last answer, and each answer's tokens and cost (an answer is updated as it streams).
  const models = new Map();
  const answers = new Map();
  const sums = (sessionID) => {
    let tokens = 0;
    let cost = 0;
    for (const a of answers.values()) {
      if (a.sessionID !== sessionID) continue;
      tokens += a.tokens;
      cost += a.cost;
    }
    return tokens ? { tokens, cost } : {};
  };
  const write = (sessionID, state, detail = '') => {
    try {
      mkdirSync(DIR, { recursive: true });
      const id = safe(sessionID);
      const file = join(DIR, `opencode-${id}.json`);
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ agent: 'opencode', id, state, cwd: directory, detail: String(detail).slice(0, 240), model: models.get(sessionID), ...sums(sessionID), updated: Date.now() }));
      renameSync(tmp, file);
    } catch {
      // Never get in the way of the session.
    }
  };
  return {
    event: async ({ event }) => {
      const p = event.properties ?? {};
      switch (event.type) {
        case 'message.updated':
          if (p.info?.role === 'assistant' && p.info.sessionID) {
            const i = p.info;
            if (typeof i.modelID === 'string') models.set(i.sessionID, i.modelID);
            const t = i.tokens ?? {};
            const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
            const tokens = num(t.input) + num(t.output) + num(t.reasoning) + num(t.cache?.read) + num(t.cache?.write);
            if (i.id) answers.set(i.id, { sessionID: i.sessionID, tokens, cost: num(i.cost) });
          }
          break;
        case 'session.status':
          if (p.status?.type === 'busy' || p.status?.type === 'retry') write(p.sessionID, 'working');
          else if (p.status?.type === 'idle') write(p.sessionID, 'done');
          break;
        case 'session.idle':
          write(p.sessionID, 'done');
          break;
        case 'permission.asked':
        case 'permission.updated':
          write(p.sessionID, 'permission', p.title ?? p.permission ?? (Array.isArray(p.patterns) ? p.patterns.join(' ') : ''));
          break;
        case 'question.asked':
          write(p.sessionID, 'input', p.questions?.[0]?.question ?? '');
          break;
        case 'permission.replied':
        case 'question.replied':
          write(p.sessionID, 'working');
          break;
        case 'session.deleted':
          if (p.info?.id) {
            models.delete(p.info.id);
            for (const [k, a] of answers) if (a.sessionID === p.info.id) answers.delete(k);
          }
          if (p.info?.id) rmSync(join(DIR, `opencode-${safe(p.info.id)}.json`), { force: true });
          break;
      }
    },
  };
};
