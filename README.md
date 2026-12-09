# kiosko-plugin-agents

Your AI coding agents at a glance (Claude Code, Gemini CLI, Qwen Code, Codex CLI, OpenCode, Kimi CLI, Antigravity CLI, iFlow CLI…, also with local models): who waits for you, for how long, and git status. Ported from aimonitor.

A plugin for [Kiosko](https://github.com/kiosko-lcd/kiosko), the widget mosaic for small USB LCD panels.

![Agent sessions](docs/sessions.png)

## Install

In Kiosko, **Plugins → Install from npm** → `kiosko-plugin-agents`, then restart Kiosko. Or from a terminal:

```sh
npm install --prefix ~/.config/kiosko/plugins kiosko-plugin-agents
```

(macOS: `~/Library/Application Support/Kiosko/plugins`, Windows: `%APPDATA%\Kiosko\plugins`.)

## Requirements

- Codex CLI, Qwen Code and Kimi CLI sessions are read from their own folders with nothing to set up (working, done, waiting for an answer); to see when they wait for your permission, add their hook (see *Supported agents* below). Antigravity CLI (`agy`) is read from `~/.gemini/antigravity-cli` with nothing to set up, permission prompts included.
- Claude Code and Gemini CLI: add `agent-sessions-hook` (from [`@loksly/agent-sessions`](https://github.com/kiosko-lcd/kiosko/tree/main/packages/agent-sessions)) to their hooks (`--provider gemini` for Gemini); sessions land in `~/.aimonitor/sessions` by default.
- OpenCode, iFlow CLI or anything else: a small hook that writes status files to `~/.config/kiosko/agents` (ready-to-paste snippets below).

## What it does on your machine

- **Runs**: `git`.
- **Reads**: `~/.aimonitor/sessions`, `~/.claude/projects`, `~/.codex/sessions`, `~/.qwen/projects`, `~/.kimi/sessions`, `~/.kimi/kimi.json`, `~/.gemini/antigravity-cli`, `/proc/locks` (Linux: whether an agy conversation is still open), `~/.config/kiosko/agents`.
- **Environment**: `AGENT_SESSIONS_DIR`, `AIMONITOR_DIR`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `QWEN_RUNTIME_DIR`, `KIMI_SHARE_DIR`, `KIOSKO_AGENTS_STATUS_DIR`: where each agent keeps its files when you moved them, read only while the matching folder option is empty.

- Uses `system/vitals` from [kiosko-plugin-system](../kiosko-plugin-system) when it is there.

## Widgets

### Agent sessions — `agents/sessions`

One tile per AI coding session. The one that needs you most turns solid, the others that wait get a colour spine, and working ones stay dark.

![Agent sessions](docs/sessions.png)

Uses: `agents/sessions`.

| Option | Type | Default | |
|---|---|---|---|
| `projects` | list | `[]` | Projects. Empty: all. Project, repository or folder names or patterns, comma-separated: * matches anything, a leading ! leaves out (web-app, acme-*, !scratch). |
| `hideStates` | list | `[]` | Hide sessions that are. E.g. Active and Idle, to see only the ones that claim you. |
| `maxTiles` | number | `0` | Most tiles. 0 = as many as fit. The rest go to the summary column, so the tiles get wider. |
| `tileMin` | number | `320` | Narrowest tile. At a 374 px tall widget; scales with the height. Sessions that would need narrower tiles go to the summary column. |
| `tileMax` | number | `430` | Widest tile. So a single session doesn’t stretch across the panel. 0 = no limit: the tiles fill the width. |
| `gap` | number | `12` | Gap between tiles |
| `detailLines` | number | `3` | Detail lines. Lines of the last tool call or message before cutting with an ellipsis. 0 hides it. |
| `spineWidth` | number | `7` | Colour spine width |
| `summaryWidth` | number | `150` | Summary column width |
| `align` | `left` \| `center` \| `right` | `"left"` | Alignment |
| `showGit` | boolean | `true` | Show uncommitted files |
| `showId` | boolean | `true` | Show the console id. PROVIDER · ABC123 in the corner, to tell two consoles of one project apart. |
| `showModel` | boolean | `true` | Show the model. The model the session uses, in the corner next to the agent, when its agent says it. |
| `showUsage` | `cost` \| `tokens` \| `none` | `"cost"` | Show what it has used. Cost: what its tokens would cost at API list prices (tokens when its model has no price); with a subscription it is not what you pay. |
| `showContext` | boolean | `true` | Warn when the context is nearly full. From 80 %, before the agent compacts it. |
| `showPr` | boolean | `true` | Show its pull request. The number of the pull request the session opened, when its agent says it. |

### Agents summary strip — `agents/summary`

A thin header line: RAM, how many consoles are open, how many wait for you (tinted by the most urgent) and the clock.

![Agents summary strip](docs/summary.png)

Uses: `agents/sessions`, `system/vitals`.

| Option | Type | Default | |
|---|---|---|---|
| `projects` | list | `[]` | Projects. Empty: all. Project, repository or folder names or patterns, comma-separated: * matches anything, a leading ! leaves out (web-app, acme-*, !scratch). |
| `showRam` | boolean | `true` | Show RAM. Needs the system vitals source. |
| `showConsoles` | boolean | `true` | Show how many consoles. Off: only how many wait for you, for short strips. |
| `showClock` | boolean | `true` | Show the clock |
| `showRule` | boolean | `true` | Rule underneath |

## Data sources

### AI agent sessions — `agents/sessions`

Sessions of Claude Code, Gemini CLI, Qwen Code, Codex CLI, Kimi CLI, Antigravity CLI… from the agent-sessions hook, from the agents’ own logs and from status files, with git status. Options are set once in Kiosko → Settings → Data sources.

| Option | Type | Default | |
|---|---|---|---|
| `dir` | string | `"~/.aimonitor/sessions"` | Sessions folder. Where the hook writes one JSON file per session. Empty: $AGENT_SESSIONS_DIR, $AIMONITOR_DIR/sessions or ~/.aimonitor/sessions. |
| `git` | boolean | `true` | Read git status. Repository name and uncommitted files of each session (runs git). |
| `zombieMs` | duration (ms) | `900000` | Drop silent working sessions after. A session that says it is working and writes nothing for this long is dead. The cats room turns it into Schrödinger's box at half of this. |
| `staleMs` | duration (ms) | `7200000` | Drop any silent session after. The net under SessionEnd, which never arrives if the terminal is killed. Raise it if you leave permission prompts waiting for hours. |
| `reap` | boolean | `true` | Delete files of dead sessions. Safe: a live session writes its file again on its next event. |
| `debounceMs` | duration (ms) | `200` | Wait for a burst of events |
| `pollMs` | duration (ms) | `30000` | Re-read every. Fallback to file watching; also refreshes the git counts. |
| `codex` | boolean | `true` | Read Codex CLI sessions. From its own logs in ~/.codex/sessions, if that folder exists; no hook needed. Working and done only: for permission prompts, add the hook (see the README). |
| `codexDir` | string | `""` | Codex folder. Empty: $CODEX_HOME or ~/.codex. |
| `qwen` | boolean | `true` | Read Qwen Code sessions. From its own chat logs in ~/.qwen/projects, if that folder exists; no hook needed. Working and done only: for permission prompts, add the hook (see the README). |
| `qwenDir` | string | `""` | Qwen Code folder. Empty: $QWEN_RUNTIME_DIR or ~/.qwen. |
| `kimi` | boolean | `true` | Read Kimi CLI sessions. From its own logs in ~/.kimi/sessions, if that folder exists; no hook needed. In the interactive shell permission prompts are not logged: add the hook for those (see the README). |
| `kimiDir` | string | `""` | Kimi folder. Empty: $KIMI_SHARE_DIR or ~/.kimi. |
| `agy` | boolean | `true` | Read Antigravity CLI sessions. agy, from its own state in ~/.gemini/antigravity-cli, if that folder exists; no hook needed. Working, done, a question for you, waiting for your permission and closed. Read only: nothing there is written or locked. |
| `agyDir` | string | `""` | Antigravity CLI folder. Empty: ~/.gemini/antigravity-cli. |
| `statusFiles` | boolean | `true` | Read status files. Tiny JSON files that any agent’s hooks or your own scripts write, one per session, in ~/.config/kiosko/agents (OpenCode’s plugin, for one). See the README for the format. |
| `statusDir` | string | `""` | Status files folder. Empty: $KIOSKO_AGENTS_STATUS_DIR or ~/.config/kiosko/agents. |
| `claudeTranscripts` | boolean | `true` | Read Claude Code’s transcripts. Each session’s transcript in ~/.claude/projects gives its model, tokens, cost, how full its context is, sub-agents, permission mode, effort, API errors and pull request. Only those fields are read, nothing of the conversation, and nothing is stored. |
| `claudeDirs` | list | `[]` | Claude Code folders. Its config folders, if you use more than one. Empty: $CLAUDE_CONFIG_DIR and ~/.claude. |
| `prices` | list | (see *What a session carries*) | Model prices and context windows. For the cost (equivalent to API list prices; with a subscription it is not what you pay) and how full the context is. First match wins. A model not listed has no cost. Defaults: list prices of December 2026. |
| `fileStaleMs` | duration (ms) | `900000` | Forget a quiet log after. An agent read from its own log can’t say you closed it: a finished session stays this long. |
| `filePollMs` | duration (ms) | `3000` | Look at the agents’ logs every |

## Interludes

### 8-bit runner — `agents/runner`

A side-scrolling platformer run through a server room, in flat colours. Every slot plays a different ending; now and then the runner ships the release. Add it in Kiosko → Screens → Interludes.

| Option | Type | Default | |
|---|---|---|---|
| `title` | string | `"KIOSKO"` | Name in the score. Letters, digits and - . ! ? |

## Supported agents

Each session is one tile (and one cat in the [cats room](../kiosko-plugin-cats)). What matters most is
**"waiting for you"**: a permission prompt or a question. Some agents only say that through their hooks,
so each one can be read in up to two ways: from **its own files** (nothing to set up) or through
**its hooks** (one line of config, and then it can also tell a permission prompt). When both report the
same session, the hook wins.

| Agent | Own files, no setup | Hooks | Waiting for your permission |
|---|---|---|---|
| Claude Code | — | `agent-sessions-hook` | yes (hook) |
| Gemini CLI | — | `agent-sessions-hook --provider gemini` | yes (hook) |
| **Qwen Code** (also with local OpenAI-compatible models) | `~/.qwen/projects/*/chats/*.jsonl`: working / done | `agent-sessions-hook --provider qwen` | yes, with the hook |
| **Codex CLI** (also `--oss` / Ollama) | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`: working / done / interrupted | `agent-sessions-hook --provider codex` | yes, with the hook |
| **Kimi CLI** | `~/.kimi/sessions/*/*/wire.jsonl`: working / done / question, and permission when it is logged | `agent-sessions-hook --provider kimi` | yes, with the hook |
| **Antigravity CLI** (`agy`) | `~/.gemini/antigravity-cli`: working / done / question / interrupted / closed, and permission | — (its `hooks.json` has no permission or notification event: the files say more) | yes, from its files |
| **iFlow CLI** | — | the script in [`docs/hooks/iflow-kiosko.sh`](docs/hooks/iflow-kiosko.sh) | yes, on its permission notification |
| **OpenCode** (often with local models) | — | the plugin in [`docs/hooks/opencode-kiosko.js`](docs/hooks/opencode-kiosko.js) | yes (`permission.asked`) |
| Anything else | — | a status file (below) | if you write it |

Every reader can be turned off in Kiosko → Settings → Data sources → *AI agent sessions*; one whose
folder doesn't exist reads nothing. Nothing outside those folders is opened, nothing is written to them,
and only logs written in the last 15 minutes (*Forget a quiet log after*) are read, a few kilobytes from
their end. A session read from its log can't say you closed the agent: a finished one stays until then
(Qwen Code also leaves a `.runtime.json` with its PID, so a closed Qwen session goes away at once).

Where those formats come from (the readers' source comments say exactly which files):
[openai/codex](https://github.com/openai/codex) (`codex-rs/rollout`, `codex-rs/protocol`, `codex-rs/hooks`),
[QwenLM/qwen-code](https://github.com/QwenLM/qwen-code) (`packages/core/src/services/chatRecordingService.ts`,
[hooks](https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/hooks.md)),
[MoonshotAI/kimi-cli](https://github.com/MoonshotAI/kimi-cli) ([data locations](https://github.com/MoonshotAI/kimi-cli/blob/main/docs/en/configuration/data-locations.md),
[hooks](https://github.com/MoonshotAI/kimi-cli/blob/main/docs/en/customization/hooks.md)),
[iflow-ai/iflow-cli](https://github.com/iflow-ai/iflow-cli/blob/main/docs_en/examples/hooks.md) and
[OpenCode plugins](https://opencode.ai/docs/plugins/).

### Antigravity CLI (`agy`)

Read from its own state, with nothing to set up, and never written to: each conversation's SQLite
database (`conversations/<id>.db`) is opened read only (`immutable` when its WAL is empty, otherwise with a
read-only shared index), so agy is never held up. Only step numbers, statuses, tool names and times are
read, never what you or the agent wrote; the folder comes from `conversation_summaries.db`.

| On the tile | What agy's files say |
|---|---|
| **Idle** | the conversation is open and has no steps yet |
| **Active** (tool name) | a step pending, running or generating, or a tool or your message just done |
| **Permission** (tool name) | a tool step `WAITING`: agy asks before running it |
| **Waiting** | a question for you (`ask_question`), or the turn was cancelled (*Interrupted*) |
| **Ready** | the turn ended with the agent's answer, or with an error (*Error*) |
| gone | agy closed: its presence lock (`presence/<id>.lock`) is free |

Whether a conversation is open comes from the lock agy holds on `presence/<id>.lock`, which Linux lists in
`/proc/locks`; so a closed agy disappears at once, and an open one stays like a hooked session. On macOS and
Windows there is no such list: there an agy session is shown while its database was written in the last
15 minutes, like the other logs. Sub-agent conversations are left out (their parent's tile says it works).
The format is agy's own and undocumented (read from agy 1.5.21): a database of another shape says
*agy: unknown data format* on its tile instead of guessing.

### What a session carries

Besides its state, each session of the `agents/sessions` source can carry what its agent's files say
about it. Every field is optional: absent when the agent doesn't say it. Other plugins (the
[office](../kiosko-plugin-office), for one) read them as they are named here.

| Field | Type | What | Claude Code | Codex CLI | Qwen Code | agy | Status files (OpenCode…) |
|---|---|---|---|---|---|---|---|
| `model` | text | the model of the last answer; follows a switch or a fallback | `message.model` | `turn_context.model` | `model` of its answers | `gen_metadata`, field 1.19 | `model` |
| `tokens` | number | tokens used so far, every kind | sum of each answer's `usage`, once per answer | `token_count`: `total_token_usage` | — | — | `tokens` |
| `usage` | `{input, output, cacheRead, cacheWrite}` | `tokens` by kind | same | same (`cached_input_tokens` as cache reads) | — | — | — |
| `cost` | number, $ | what those tokens would cost at API list prices: **with a subscription it is not what you pay**; or what the agent says it cost | from the price table | from the price table | — | — | `cost` (the OpenCode plugin writes its own) |
| `context` | 0–1 | how full the context window is, by the last answer's input | input + cache of the last answer / the model's window (`[1m]`: one million) | `last_token_usage` / `model_context_window` | — | — | `context` |
| `subagents` | number | sub-agents running now | `subagents/*.meta.json` without `finished` (or Agent calls without their result) | — | — | — | `subagents` |
| `permissionMode` | text | `default`, `plan`, `acceptEdits`, `auto`, `bypassPermissions`… | `permissionMode` of your messages | `approval_policy` | — | — | — |
| `effort` | text | reasoning effort of the last answer | `effort` | `turn_context.effort` | — | — | — |
| `apiError` | text | the last answer was an API error, by kind only (`rate_limit`, `authentication_failed`, `network`…): stopped, not working | error answers and retries | — | — | — | — |
| `pr` | `{url, number, repo}` | the session's pull request | `pr-link` | — | — | — | — |
| `background` | number | background tasks running | — (only told in a message) | — | — | — | — |

Gemini CLI and iFlow CLI (hooks only) and Kimi CLI (its logs don't name the model) carry none of them.

**The price table** (*Model prices and context windows* in the source's advanced options): one row per model
name or pattern (`*` matches anything; first match wins), in dollars per million tokens for input, output,
cache reads and cache writes (empty or 0: 10 % and 125 % of input), and the context window in tokens. The
defaults are list prices of December 2026 for current Claude, GPT-5 and Gemini models; a model not in the
table has no cost, only tokens.

**Claude Code's transcripts** (`~/.claude/projects/<folder>/<session>.jsonl`, and `$CLAUDE_CONFIG_DIR`; add
other config folders in *Claude Code folders*) are read whole once, in 1 MiB pieces that don't hold Kiosko up
(a 250 MB transcript takes about a second and a half), then only what was appended. Of each line only the
fields in the table are looked at: never what you, the agent or a tool wrote, and nothing is stored. Turn
*Read Claude Code's transcripts* off to skip them.

### Hooks

Install the hook once: `npm install -g @loksly/agent-sessions`. It writes one file per session to
`~/.aimonitor/sessions`, never fails loudly and needs no network.

**Qwen Code**: the same `hooks` block as Claude Code, in `~/.qwen/settings.json`, with
`--provider qwen`:

```json
{
  "hooks": {
    "SessionStart":      [{ "hooks": [{ "type": "command", "command": "agent-sessions-hook --provider qwen", "timeout": 5 }] }],
    "UserPromptSubmit":  [{ "hooks": [{ "type": "command", "command": "agent-sessions-hook --provider qwen", "timeout": 5 }] }],
    "PreToolUse":        [{ "hooks": [{ "type": "command", "command": "agent-sessions-hook --provider qwen", "timeout": 5 }] }],
    "PostToolUse":       [{ "hooks": [{ "type": "command", "command": "agent-sessions-hook --provider qwen", "timeout": 5 }] }],
    "PermissionRequest": [{ "hooks": [{ "type": "command", "command": "agent-sessions-hook --provider qwen", "timeout": 5 }] }],
    "Notification":      [{ "hooks": [{ "type": "command", "command": "agent-sessions-hook --provider qwen", "timeout": 5 }] }],
    "Stop":              [{ "hooks": [{ "type": "command", "command": "agent-sessions-hook --provider qwen", "timeout": 5 }] }],
    "SessionEnd":        [{ "hooks": [{ "type": "command", "command": "agent-sessions-hook --provider qwen", "timeout": 5 }] }]
  }
}
```

**iFlow CLI** hands the session to hooks in environment variables rather than on stdin, so it gets a
small script instead: copy [`docs/hooks/iflow-kiosko.sh`](docs/hooks/iflow-kiosko.sh) somewhere on your
`PATH` and, in `~/.iflow/settings.json`:

```json
{
  "hooks": {
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "iflow-kiosko.sh working" }] }],
    "PreToolUse":       [{ "matcher": ".*", "hooks": [{ "type": "command", "command": "iflow-kiosko.sh working" }] }],
    "Notification":     [{ "matcher": ".*permission.*", "hooks": [{ "type": "command", "command": "iflow-kiosko.sh permission" }] }],
    "Stop":             [{ "hooks": [{ "type": "command", "command": "iflow-kiosko.sh done" }] }],
    "SessionEnd":       [{ "hooks": [{ "type": "command", "command": "iflow-kiosko.sh end" }] }]
  }
}
```

**Codex CLI**: `~/.codex/hooks.json`, the same shape (`SessionStart`, `UserPromptSubmit`, `PreToolUse`,
`PermissionRequest`, `PostToolUse`, `Stop`, `SessionEnd`) with `agent-sessions-hook --provider codex`.
Codex has no `Notification` event: `PermissionRequest` is what tells a permission prompt. New hooks must be
trusted before they run: open `/hooks` in Codex and trust them.

**Kimi CLI**: `~/.kimi/config.toml`, one `[[hooks]]` per event:

```toml
[[hooks]]
event = "Notification"
command = "agent-sessions-hook --provider kimi"
timeout = 5

[[hooks]]
event = "PreToolUse"
command = "agent-sessions-hook --provider kimi"
timeout = 5

# … and the same for UserPromptSubmit, PostToolUse, Stop, SessionStart and SessionEnd.
```

**OpenCode**: copy [`docs/hooks/opencode-kiosko.js`](docs/hooks/opencode-kiosko.js) to
`~/.config/opencode/plugins/`. It writes status files (below) on `session.status`, `session.idle`,
`permission.asked` and `question.asked`, and deletes them on `session.deleted`.

### Status files: any agent, any script

For an agent this plugin doesn't know, or your own script: write one small JSON file per session to
`~/.config/kiosko/agents/` (or `$KIOSKO_AGENTS_STATUS_DIR`), and delete it when the session ends.

```json
{ "agent": "my-agent", "id": "42", "state": "permission", "cwd": "/home/me/web-app", "detail": "bash: npm publish" }
```

- `agent` (required): a short name, letters, digits, `.`, `_`, `-`; it shows in the tile's corner.
- `state` (required): `working`, `permission`, `input` (a question or your turn), `done` or `idle`.
- `id`: defaults to the file name. `cwd`: absolute, for the project name and git status. `detail`: one line.
- `updated` / `since` (ms epoch or ISO): default to the file's modification time; a silent file is dropped
  like any session.
- `model`, `tokens`, `cost` (dollars), `context` (0–1) and `subagents`: optional, if your agent knows them
  (see *What a session carries*).

From a shell hook, for example:

```sh
printf '{"agent":"my-agent","id":"%s","state":"%s","cwd":"%s"}' "$SESSION" "$STATE" "$PWD" \
  > ~/.config/kiosko/agents/my-agent-$SESSION.json
```

It's read defensively: regular files only (no symlinks), at most 16 KiB each and 200 in the folder, text cut
to one line and secrets redacted. There is no network listener: a file is the whole interface.

## Development

```sh
npm install
npm test          # node:test
npm run check     # TypeScript
npm run build     # dist/index.js, what Kiosko loads
```

To try it in a running Kiosko without publishing: `kiosko plugins link .` and restart Kiosko.

Working on Kiosko and its plugins together: clone them side by side
(`kiosko/` and `kiosko-plugins/kiosko-plugin-agents/`) and run `npm install` in
`kiosko/`; its workspaces link every plugin found in `../kiosko-plugins`.

## License

MIT
