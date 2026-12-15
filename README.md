# pi-claude-code

This Pi extension lets you use your Claude Pro or Max subscription in Pi by
routing all Claude model requests through the official Claude Code CLI.

> [!NOTE]
> **This is a fork of
> [earendil-works/pi-claude-code](https://github.com/earendil-works/pi-claude-code).**
> It changes how Pi's thinking level reaches the model. Everything else matches
> upstream at commit `d5b5e04`.

## Why this fork exists

Pi's thinking level (`/thinking`, `--thinking`, or the `model:level` suffix) was
not reliably reaching the model, and changing it was not designed to keep the
prompt cache.

**The problem.** Upstream sends Pi's level as the request's top-level
`output_config.effort`. Claude Code, however, also inserts its own
[per-message effort](https://platform.claude.com/docs/en/build-with-claude/effort-per-message)
(a `role: "system"` message with `output_config.effort`, always `medium` in
these workers) after the first user message. A per-message level overrides the
top-level one, so on models that support per-message effort the model ran at
Claude Code's level rather than Pi's. Anthropic also documents that changing
the top-level effort between requests can invalidate the prompt cache, while a
per-message change keeps it. See also
[anthropics/claude-code#109366](https://github.com/anthropics/claude-code/issues/109366),
which describes Claude Code's per-message effort messages.

**The change.** On models whose built-in Pi definition sets
`supportsMidConvoEffort` (Claude Opus 5 and 5.5, Sonnet 5.5, Haiku 5.5,
Fable 5.1 and 5.2), the extension now:

- keeps the top-level `output_config.effort` fixed at `medium` and uses
  adaptive thinking with `block_binding.prefix_mismatch_behavior: drop_block`,
  so nothing that shapes the cached prompt changes with the level;
- appends a `{ role: "system", content: [], output_config: { effort } }`
  message carrying Pi's level at the end of each request, and re-sends each
  earlier level before the assistant turn it produced, so the prefix of later
  requests never moves;
- adds the `mid-conversation-output-config-2026-07-01` and
  `thinking-binding-controls-2026-08-01` beta headers;
- drops duplicate copies of Claude Code reminders (such as the date) that a
  warm Claude Code process would otherwise keep mid-history, so warm and fresh
  processes send the same prefix.

Other models keep upstream behavior.

**Observed results** (Claude Code 2.1.345, a Claude subscription login,
December 2026; small samples, not a benchmark):

| Opus 5.5, same prompt | `low` | `max` |
| --- | --- | --- |
| Upstream, output tokens | ~120 | ~118 |
| This fork, output tokens | ~110 | ~360–960 |

In sessions that switched low → high → low → max with tool calls in between,
every request's message prefix matched the previous request's, and cache reads
matched upstream's. Opus 5.5, Sonnet 5.5, and Haiku 5.5 accepted the requests.

**Not yet verified:** long sessions with compaction, `/tree` branching, sessions
started before this change, and Fable models. If a request fails with a 400
mentioning `output_config` or a beta, please open an issue.

Pi still handles conversation history, approvals, compaction, and tool
execution. Claude Code only talks to the model. It never runs tools itself.

> [!WARNING]
> **The future of this extension is uncertain.** Right now it works by running
> Pi's requests through the official Claude Code CLI in non-interactive mode
> (`claude -p`), and that usage counts against your normal Claude subscription
> limits. In May 2026 Anthropic
> [announced](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)
> that `claude -p`, Agent SDK, and third-party usage would move to a separate,
> smaller "Agent SDK credit" billed at API rates. Anthropic has since put that
> change on hold and says it will give advance notice before any future change.
>
> Until then the extension keeps working as described here, but that could
> change at any time. If Anthropic changes how `claude -p` usage is billed, this
> extension may cost more, stop drawing from your subscription, or stop working
> altogether. See Zed's
> [write-up](https://zed.dev/blog/anthropic-subscription-changes) for more
> background.

## Requirements

- Pi
- [Claude Code](https://docs.anthropic.com/en/docs/claude-code), installed and
  on your `PATH`:

  ```sh
  npm install -g @anthropic-ai/claude-code
  ```

- A Claude subscription that you are logged into with Claude Code

## Installation

```sh
pi install https://github.com/hafiezul/pi-claude-code
```

Then pick a model from the **Claude Code Subscription (Experimental)** provider
in Pi.

## Login and logout

Claude Code handles authentication. Log in and out with the Claude Code CLI:

```sh
claude auth login
claude auth logout
```

The extension uses whatever login Claude Code currently has. You don't need
Pi's `/login` or `/logout` for this provider. The extension doesn't read, copy,
or store your Claude Code credentials.

Run `/claude-code-status` in Pi to check that Claude Code is installed and
logged in.

## Configuration

These environment variables are optional:

- `PI_CLAUDE_CODE_COMMAND`: path or name of the Claude Code executable
  (default: `claude`).
- `PI_CLAUDE_CODE_CONFIG_DIR`: Claude Code config directory to use. The
  extension passes it to Claude Code as `CLAUDE_CONFIG_DIR`.
- `PI_CLAUDE_CODE_POWERSHELL`: PowerShell executable used to run a `.ps1`
  `PI_CLAUDE_CODE_COMMAND` (default: `pwsh` when installed, otherwise
  `powershell.exe`).

### Windows

npm installs Claude Code as `claude.cmd` (and a `claude.ps1` for PowerShell).
Both forms work as `PI_CLAUDE_CODE_COMMAND`:

- `.cmd` and `.bat` launchers run through `cmd.exe` with their arguments
  escaped once and passed verbatim, so installation paths with spaces and
  arguments containing quotes or `&` reach Claude Code unchanged.
- `.ps1` launchers run in a noninteractive PowerShell session with
  `-NoProfile` and `-ExecutionPolicy Bypass`. The extension prefers `pwsh`
  (PowerShell 7) because Windows PowerShell 5.1 cannot forward every quoted
  argument from a script to a native program.

### Model discovery and privacy

The extension asks Claude Code for the account's model catalog automatically.
The discovery probe allows Claude Code's normal feature-flag and catalog traffic,
including its usage telemetry, because disabling feature flags hides models such
as Mythos and previous-generation models. This is a
[known Claude Code issue](https://github.com/anthropics/claude-code/issues/105923).
The probe sends no conversation history or generation request. Automatic CLI
updates, official marketplace auto-install, feedback uploads, and error reporting
remain disabled.

To opt out of discovery telemetry, set `DISABLE_TELEMETRY=1` before starting Pi.
Discovery also preserves inherited `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`,
`DO_NOT_TRACK`, and `DISABLE_GROWTHBOOK` settings. These can reduce the discovered
catalog; the extension does not remove them to restore missing models. Claude
Code treats any non-empty `DISABLE_TELEMETRY` or
`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` value as enabled, including `0` or
`false`; unset them to allow normal discovery again. See
[Claude Code's environment variables](https://code.claude.com/docs/en/env-vars#features-that-need-feature-flag-fetching).

Conversation workers still disable telemetry and nonessential traffic regardless
of the discovery settings.

## Claude Code mode

While a model from this provider is selected, Pi's core tools are swapped for
Claude Code's own, so Claude works with the tools it knows from Claude Code.
Switching to another provider's model brings Pi's tools back.

- **Tools.** `Read`, `Edit`, `Write` and `Bash` replace Pi's `read`, `edit`,
  `write` and `bash`. Claude Code sends its own definitions of them (names,
  parameters and descriptions); Pi runs every call with its own tools, so
  approvals and history work as before. Pi's `ls`, `grep` and `find` are
  hidden, as Claude Code's default tools on macOS and Linux have no separate
  search tools; on Windows `grep` and `find` stay. `Read` returns numbered
  lines (`cat -n` style). `Bash` timeouts are in milliseconds. Background
  commands (`run_in_background`) and PDF pages are not supported yet.
- **Claude Code never runs these tools.** Each worker's settings deny every
  call with permission rules and with a `PreToolUse` hook. `dontAsk` mode alone
  is not enough: it still lets Claude Code run read-only tools itself.
- **Instruction files.** Besides the `CLAUDE.md` files Pi already loads, Claude
  Code's managed policy, `~/.claude/CLAUDE.md`, `~/.claude/rules/`,
  `.claude/CLAUDE.md`, `.claude/rules/` (rules without a `paths` field) and
  `CLAUDE.local.md` are loaded, with `@path` imports. A subfolder's
  `CLAUDE.md` and `CLAUDE.local.md` load once a file in it is read, edited or
  written. Project files only import files inside their own folder.
- **`ultrathink`.** A prompt containing `ultrathink` runs at `xhigh` effort for
  that turn.
- **System prompt.** Claude Code's own system prompt comes first, with Pi's
  after it (`--append-system-prompt-file`). Which prompt that is depends on
  the model: Claude Code 2.1.347 sends Opus 5.5, Sonnet 5.5 and Haiku 5.5 a
  short prompt (`# Harness`, `# Environment`, `# Context management`)
  and older models its long one (`# Doing tasks`, `# Using your tools`).
  Set `PI_CLAUDE_CODE_SYSTEM_PROMPT=pi` to send only Pi's prompt.
- **Codemode.** With codemode's `only` mode (`"codemode": { "mode": "only" }`),
  which hides active tools from the model, Claude still sees `Read`,
  `Edit`, `Write` and `Bash` next to `codemode`. Pi's `read`, `edit`,
  `write` and `bash` stay active but hidden, so scripts call those. With the
  default `on` mode, scripts call Claude Code's tools.

Settings (environment variables):

| Variable | Effect |
| - | - |
| `PI_CLAUDE_CODE_TOOLS=0` | Turn Claude Code mode off; Pi's tools stay. |
| `PI_CLAUDE_CODE_CLAUDE_MD=0` | Don't load the extra instruction files. |
| `PI_CLAUDE_CODE_SYSTEM_PROMPT=pi` | Replace Claude Code's own system prompt with Pi's, instead of adding Pi's after it. Works for every Claude Code model, also with `PI_CLAUDE_CODE_TOOLS=0`. |
| `PI_CLAUDE_CODE_EFFORT_TOOL=1` | Add a `change_reasoning` tool that lets Claude change its effort level. Claude Code has no such tool, so it is off by default. |

## Usage and billing

Requests made through this extension count against your Claude subscription's
usage quota and rate limits, the same as any other Claude Code usage. The
extension does not give you separate or unlimited usage.

The extension ignores `ANTHROPIC_API_KEY` in Claude Code child processes without
changing your environment. To avoid silently changing how you're authenticated
or billed, it still rejects auth-token, proxy, Bedrock, Vertex, or Foundry
overrides for Claude Code.

## Limitations

- The extension is experimental.
- Branching, editing earlier messages, or changing settings mid-conversation
  starts a fresh Claude Code process that replays the conversation. The first
  response after that can be slower and may use more quota.
- Complex tool schemas (nullable types, `oneOf`, `allOf`, `anyOf`) may be
  simplified before Claude sees them.
- On Windows, Windows PowerShell 5.1 mangles quoted arguments (such as the
  inline MCP configuration JSON) when a `.ps1` launcher forwards them to a
  native program. Install PowerShell 7 or use the `claude.cmd` launcher in that
  case.
- Adding or removing tools in the middle of a conversation keeps the prompt
  cache only on supported models. On other models it may use more quota.

For details on how the extension works internally, see
[ARCHITECTURE.md](ARCHITECTURE.md).
