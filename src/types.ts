/**
 * What the agents plugin passes around. The session protocol itself (states,
 * the record the hook writes) lives in @loksly/agent-sessions; this adds what
 * the panel paints.
 */
import { matchFilter } from '@kiosko/sdk';
import type { SessionState } from '@loksly/agent-sessions';
import type { EnrichedSession } from '@loksly/agent-sessions/git';

export type { Provider, SessionState } from '@loksly/agent-sessions';

/**
 * One tile: the session as the hook writes it, plus what git says about it
 * (see EnrichedSession). `startsAt` turns it into a meeting tile, so a
 * calendar source can reuse the same ordering, weights and layout; the
 * sessions source never sets it.
 */
export interface SessionView extends EnrichedSession {
  /** A meeting: the big number counts down to this instant instead of up. */
  startsAt?: number;
  /** End of the meeting, ms epoch. */
  endsAt?: number;
  /**
   * Read from an agent's own files, which say the session is still open
   * (agy's presence lock): it is dropped like a hook's session, not after
   * the shorter "forget a quiet log" time.
   */
  live?: boolean;
  /**
   * The model the session's last answer came from (`claude-opus-4-1`,
   * `gpt-5-codex`…), as its agent writes it; it follows a switch or a
   * fallback mid-session. Undefined when the agent's files don't say.
   */
  model?: string;
  /** Tokens the session has used so far, all kinds together (`usage` adds up to it). */
  tokens?: number;
  /** `tokens` by kind. */
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /**
   * Dollars those tokens would cost at API list prices (the source's price
   * table), or what the agent itself says it cost. With a subscription it is
   * not what you pay. Undefined when a model in it has no price.
   */
  cost?: number;
  /** Sub-agents running now. */
  subagents?: number;
  /** How full the context window is, 0–1, by the last answer's input. */
  context?: number;
  /** `default`, `plan`, `acceptEdits`, `auto`, `bypassPermissions`… (Claude Code); the approval policy (Codex). */
  permissionMode?: string;
  /** Reasoning effort of the last answer: `low`, `medium`, `high`… */
  effort?: string;
  /**
   * The last answer was an API error, by kind only (`rate_limit`,
   * `authentication_failed`, `network`…): stopped waiting, not working.
   */
  apiError?: string;
  /** Background tasks running now (not filled in yet: no agent says it reliably). */
  background?: number;
  /** The pull request the session opened or works on. */
  pr?: { url: string; number: number; repo: string };
}

/** The fields a session can carry beyond the hook's record, read from its agent's files. */
export const EXTRA_FIELDS = ['model', 'tokens', 'usage', 'cost', 'subagents', 'context', 'permissionMode', 'effort', 'apiError', 'background', 'pr'] as const satisfies readonly (keyof SessionView)[];
export type SessionExtras = Partial<Pick<SessionView, (typeof EXTRA_FIELDS)[number]>>;

/** Data of the `agents/sessions` source. */
export interface SessionsData {
  sessions: SessionView[];
  /**
   * The source's `zombieMs`: a working session silent this long is dropped.
   * Widgets that hint at it before (the cats' Schrödinger box) read it here
   * instead of asking for the same threshold again.
   */
  zombieMs?: number;
}

/** Visual weight of a tile. At most one is `solid`. */
export type Weight = 'solid' | 'marked' | 'quiet';

/** Full type of the shared source, as widgets declare it. */
export const SESSIONS_SOURCE = 'agents/sessions';

/** The sessions handed to a widget, or none if the source has no data yet. */
export function sessionsOf(sources: Record<string, unknown>): SessionView[] {
  const data = sources[SESSIONS_SOURCE] as Partial<SessionsData> | undefined;
  return Array.isArray(data?.sessions) ? data.sessions : [];
}

/** Which sessions a widget shows: `projects` (a `t.filter`) and states to leave out. */
export interface SessionFilter {
  projects?: readonly string[];
  hideStates?: readonly SessionState[];
}

/**
 * The sessions that pass a widget's filter. A session is matched by its
 * project name, its repository and its folder; a meeting has no project and
 * is only subject to `hideStates`.
 */
export function filterSessions(sessions: SessionView[], f: SessionFilter): SessionView[] {
  const hidden = new Set(f.hideStates ?? []);
  return sessions.filter((s) => {
    if (hidden.has(s.state)) return false;
    if (s.startsAt !== undefined) return true;
    return matchFilter([s.project, s.repo, s.cwd].filter((v): v is string => !!v), f.projects);
  });
}

/** A session is blocked on a permission prompt: the one thing that can't wait. */
export function needsPermission(sessions: SessionView[]): boolean {
  return sessions.some((s) => s.state === 'permission');
}
