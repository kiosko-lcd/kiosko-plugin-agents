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
