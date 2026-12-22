# pi-claude-code (fork)

A fork of
[earendil-works/pi-claude-code](https://github.com/earendil-works/pi-claude-code),
the Pi extension that runs Claude models on your Claude Pro or Max
subscription through the Claude Code CLI. For everything this fork leaves
unchanged (requirements, login, configuration, Windows, model discovery and
billing), see the
[upstream README](https://github.com/earendil-works/pi-claude-code#readme).

> [!WARNING]
> **Read this before you use it.** This is an unofficial project, not made or
> endorsed by Anthropic. It runs Pi's requests through the official Claude Code
> CLI in non-interactive mode (`claude -p`), which today counts against your
> normal Claude subscription limits. In May 2026 Anthropic
> [announced](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)
> that `claude -p`, Agent SDK and third-party usage would move to a separate,
> smaller "Agent SDK credit" billed at API rates; that change is on hold, and
> Anthropic says it will give notice before any future change. If it changes how
> `claude -p` usage is billed, this extension may cost more, stop drawing from
> your subscription, or stop working.
>
> Your subscription is governed by Anthropic's
> [Consumer Terms of Service](https://www.anthropic.com/legal/consumer-terms) and
> [Usage Policy](https://www.anthropic.com/legal/aup). Using it from a
> third-party harness such as Pi may not be something Anthropic supports or
> allows for your plan: read the current terms yourself and use this at your own
> risk. To keep its footprint small, this fork only serves its own
> `claude-code` provider (every other provider stays on normal Pi), never falls
> back to your subscription from another provider, identifies `WebFetch`
> honestly as Pi, and never turns prompt caching off on subscription traffic
> (`cacheRetention: "none"` is sent with 5-minute cache markers).

This fork adds four things:

1. **[Pi's thinking level reaches the model](#thinking-level-as-per-message-effort)**,
   and changing it keeps the prompt cache.
2. **[Claude Code mode](#claude-code-mode)** on `claude-code` models: Claude
   gets all 29 of Claude Code's built-in tools, its system prompt and its
   instruction files, and Pi still runs every tool call. Other providers stay
   on normal Pi.
3. **[Prompt cache fixes](#prompt-cache-fixes)**: the cache lives as long as
   Claude Code's own, new sessions share it, and earlier thinking and tools
   added mid-session no longer break it.
4. **[Claude Code's commands](#claude-codes-commands)**: `/code-review`,
   `/simplify`, `/security-review`, `/init`, `/loop`, `/verify`, `/batch`
   and `/debug` (plus Claude Code's other built-in skills via `Skill`), run by Pi.

## Install

You need Claude Code installed and logged in (`claude auth login`). Then:

```sh
pi install https://github.com/hafiezul/pi-claude-code
```

There is no other setup. Both features are on by default for models from the
**Claude Code Subscription (Experimental)** provider. Claude Code mode can be
turned off with an [environment variable](#environment-variables); the
thinking-level fix is always on for models that support it.

**Check that it works:** run `/claude-code-status` with a `claude-code` model
selected. It checks that Claude Code is installed and logged in, its version
against the one this fork was tested with (2.1.355; a newer or older version
passes when the prompt capture below reads all its tool definitions), your
`PI_CLAUDE_CODE_*` settings, that Claude Code mode is on with its tools
active, that Claude Code's prompt can be read for the current model and
folder (the request goes to a local recorder, not to Anthropic), that ripgrep and poppler are
installed, and whether usage credits are allowed. `✗` lines need fixing; `!`
lines are warnings; `·` lines are optional extras (poppler, for PDF
pages). With a Claude Code model selected, Claude should
list tools such as `Read`, `Edit`, `Bash`, `Glob` and `Grep`, not Pi's
lowercase names.

## Thinking level as per-message effort

**The problem.** Upstream sends Pi's level (`/thinking`, `--thinking`,
`model:level`) as the top-level `output_config.effort`. Claude Code also
inserts its own
[per-message effort](https://platform.claude.com/docs/en/build-with-claude/effort-per-message)
(always `medium`), and that one wins. So the model ran at Claude Code's level
instead of Pi's. Changing the top-level effort can also invalidate the prompt
cache.

**The fix.** On models with per-message effort (Opus 5, 5.5 and 5.6, Sonnet 5.5
and 5.6, Haiku 5.5, Fable 5.1 and 5.2), the extension:

- keeps the top-level effort fixed at `medium` and binds thinking with
  `prefix_mismatch_behavior: drop_block`, so the cached prompt never changes;
- appends a `role: "system"` effort message with Pi's level to each request,
  and re-sends earlier levels where they were, so the prefix never moves;
- adds the `mid-conversation-output-config-2026-07-01` and
  `thinking-binding-controls-2026-08-01` betas;
- drops duplicate Claude Code reminders, so warm and fresh workers send the
  same prefix.

Other models behave as upstream.

**Results** (Opus 5.5, Claude Code 2.1.345, small samples): at `max`, output
grew from ~118 tokens on upstream to ~360–960; at `low` it stayed around 110.
Sessions switching low → high → low → max kept a matching prefix and the
same cache reads as upstream.

Not yet verified: long sessions with compaction, `/tree` branching, and Fable
models. If a request fails with a 400 that mentions `output_config` or a beta,
please open an issue.

## Prompt cache fixes

On this extension's provider:

- **The cache lives as long as Claude Code's own.** On a subscription Claude
  Code keeps a conversation cached for one hour, and for five minutes in
  subagents and on usage credits
  ([docs](https://code.claude.com/docs/en/prompt-caching#which-ttl-each-request-gets)).
  The extension now leaves that choice to Claude Code instead of applying Pi's
  five minutes to everything, so coming back after a short break no longer
  processes the whole conversation again. Claude Code's environment variables for it
  (`CLAUDE_CODE_PROMPT_CACHE_TTL`, `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL`,
  `FORCE_PROMPT_CACHING_5M`, `ENABLE_PROMPT_CACHING_1H`) work here too; `promptCacheTtl`
  in its settings files doesn't, since the extension loads none of them. A new
  Claude Code process doesn't know yet that you are on usage credits and would ask for
  an hour, so the extension remembers it from the last response. Pi's cache
  warming knows the real lifetime, so it no longer re-sends requests every few
  minutes to keep an entry that lives for an hour.
- **New sessions share the cached prompt.** Pi puts the working directory in
  the middle of its system prompt, ahead of the long tool documentation, so
  every new folder, worktree or commit paid for all of it again. What belongs to
  one session (folder, project instructions, git status, appended prompt, output style,
  and the skills list if the project has skills of its own) now comes last, with a
  cache breakpoint before it. No text is added or removed.
- **Earlier thinking is kept.** Claude Code keeps a replayed turn's thinking
  only when the turn names its model, which Pi's replay did not. A fresh
  Claude Code process dropped all earlier thinking, while a reused one kept
  its own last turn, so the two sent different prompts and the cache missed.
  Claude also lost its earlier reasoning, which
  [Anthropic advises against](https://platform.claude.com/docs/en/build-with-claude/thinking-tool-workflows).
  Each replayed turn now names its model, so thinking is kept everywhere.
- **Tools added mid-session keep the cache.** In Claude Code mode, a tool
  loaded through `tool_search` or an MCP server rewrote the whole cache. Once
  Claude Code's tool definitions are captured, Pi sends its full tool list,
  and later tools go in as mid-conversation additions.

**Results.** Real requests (Haiku 5.5, Claude Code 2.1.355): the first request in a
new folder wrote about 1,025 tokens to the cache instead of 12,005 (4 folders each),
and a follow-up after a 6-minute pause wrote 17 instead of 33,409 (3 runs each).
Counting the higher price of one-hour writes (2x the input price instead of 1.25x),
those requests cost 79% and 92% less input. Replaying the numbers of 153 real sessions
(6,777 requests), requests that found their cache expired fell from 168 to 25, and
the tokens processed again for them by 88%. All input together got only about 3%
cheaper at API prices, since most of it is re-reading the conversation, and a session
that finds nothing cached costs more than before. How plan limits count cached tokens
isn't published.
`npx tsx bench/cache.ts` shows the effect with your own setup, without sending
anything to Anthropic. It needs Pi from npm: it can't redirect the requests of the
standalone `pi` binary, and stops before the first one.

Earlier (Haiku 5.5, Claude Code 2.1.348, small samples): after a
`tool_search` load, cache writes for that request fell from ~25.6k tokens to
~5.9k. Sessions that resumed a reused Claude Code process kept a matching
prefix in 7 of 7 runs, against 1 break in 2 runs before.

## Claude Code mode

While a model from this extension's **Claude Code Subscription
(Experimental)** provider (`claude-code/...`) is selected, Claude works as it
does in Claude Code. Every other provider, Claude models included (Anthropic,
Amazon Bedrock, OpenRouter, GitHub Copilot, a company gateway, ...), stays on
normal Pi: the extension changes no requests, headers or system prompts there,
and Claude Code's tools and commands are inactive (a stray call to one is
blocked, and a `/code-review` queued just before switching models is replaced
by a "didn't run" note). Switching to another model restores Pi's setup.

The extension runs your local `claude` once per model and Claude Code version
(again after a week) to read Claude Code's tool definitions, without sending that request anywhere (Claude
Code talks only to a local recorder), so Pi's tool declarations carry Claude
Code's own text and tools added mid-session keep the prompt cache. If that
fails, the turn still runs, with Claude Code's own tool list.

- **Tools.** Claude gets every built-in tool Claude Code 2.1.355 declares,
  with Claude Code's own names, descriptions and schemas, and the same result
  wording. Pi runs every call, so approvals and history work as before.
  `Read`, `Edit`, `Write`, `Bash`, `Glob` and `Grep` replace Pi's `read`,
  `edit`, `write`, `bash`, `find` and `grep`; Pi's `ls` is hidden. Claude
  Code itself cannot run any of them: permission rules and a `PreToolUse` hook
  deny every call. See [Tools](#tools) for the full list.
- **System prompt.** Claude Code's own system prompt and environment note come
  first, followed by Pi's.
- **Instruction files, rules & git snapshot.** On top of Pi's `CLAUDE.md` files:
  Claude Code's managed policy, `~/.claude/CLAUDE.md`, `~/.claude/rules/`,
  `.claude/CLAUDE.md`, `.claude/rules/`, and `CLAUDE.local.md` (with `@path`
  imports), plus a one-time, email-free `# gitStatus` snapshot at session start
  (`PI_CLAUDE_CODE_GIT_STATUS=0` turns it off). When Claude first reads, edits
  or writes a file in a subfolder, that subfolder's `CLAUDE.md` / `.claude/`
  instructions and any matching path-scoped `rules/` (`paths:` frontmatter)
  arrive as a `<system-reminder>`, as they do in Claude Code. Auto-memory
  (`~/.claude/projects/<slug>/memory/MEMORY.md` and `# Memory` guidance) is
  **off by default** and loads only when `PI_CLAUDE_CODE_AUTO_MEMORY=1`.
- **Skills.** Pi's skills list stays. Claude loads a skill with the `Skill`
  tool (Pi's skills and `.claude/skills`), or reads its file with `Read`.
- **`ultrathink`.** A prompt containing it runs at `xhigh` effort for that
  turn.
- **Codemode and `tool_search`.** Codemode treats Claude Code's tools like
  any other tool: with `"codemode": { "mode": "only" }` Claude reaches them
  only from scripts (`tools.Read({ file_path })`, `tools.Bash({ command })`);
  with the default `on` mode Claude can call them directly or from scripts.
  The 20 low-frequency tools (Claude Code's deferred set plus `ScheduleWakeup`,
  `ListAgents`, `ReportFindings`, and `Workflow`) are deferred into a
  `claude_code` namespace while codemode or `tool_search` is active
  (`api("claude_code")` lists them), leaving only the Core 6 plus `Skill` and
  `Agent` direct; otherwise all 28 usable tools are active (`DesignSync` stays
  hidden since it cannot authenticate in local Pi). `/code-review` subagents
  automatically promote `ReportFindings` to direct.

A tool allowlist that leaves `read` or `bash` out (`pi --tools read`) keeps
Pi's tools.

### Tools

| Group | Tools | Notes |
| - | - | - |
| Files | `Read`, `Edit`, `Write`, `NotebookEdit` | `Read` handles images, notebooks and PDF pages (PDFs need [poppler](https://poppler.freedesktop.org/): `brew install poppler`). `Edit`, `Write` and `NotebookEdit` require an earlier `Read` of an existing file, as in Claude Code. |
| Shell | `Bash`, `Monitor` | `cd` persists between calls inside the project. `run_in_background` and `Monitor` (command or WebSocket) report back with `<task-notification>` messages. |
| Search | `Glob`, `Grep` | Run on [ripgrep](https://github.com/BurntSushi/ripgrep), with a slower fallback for `Glob`. |
| Web | `WebFetch`, `WebSearch` | No other extension needed. `WebSearch` uses Anthropic's server-side web search tool through Claude Code, on the subscription the session already uses. `WebFetch` sends an honest `pi-claude-code/0.1 (compatible; Pi coding agent)` User-Agent and summarizes pages with a model from the session's own provider. |
| Tasks | `TaskCreate`, `TaskGet`, `TaskList`, `TaskUpdate`, `TaskStop` | Tasks are saved in the session. `TaskStop` also stops background shells, monitors, agents and workflows. |
| Scheduling | `CronCreate`, `CronList`, `CronDelete`, `ScheduleWakeup` | Session-only, as in Claude Code. A job fires only while Pi is idle. |
| Worktrees | `EnterWorktree`, `ExitWorktree` | Worktrees go in `.claude/worktrees/`. |
| Agents | `Agent`, `ListAgents`, `SendMessage`, `Workflow` | `Agent` runs a Pi subagent (`pi --mode json -p`), with built-in `Explore`, `Plan`, `claude-code-guide`, `statusline-setup` and `web-fetch` types, `.claude/agents/*.md` frontmatter (`model`, `effort`, `tools`, `disallowedTools`, `isolation`, `background`) and `isolation: "worktree"`. |
| Other | `Skill`, `ReportFindings`, `PushNotification` | |
| Unavailable | `DesignSync` | Hidden by default (needs claude.ai/design sign-in and always errors). |

Differences from Claude Code:

- `Agent` with `isolation: "remote"` needs Anthropic's cloud and fails with an
  error. Each subagent persists a temporary Pi session file, so `SendMessage`
  resumes its real structured conversation and `subagent_type: "fork"` forks
  the parent session's active branch. `Workflow` runs its script in the
  background but does not orchestrate like Claude Code's workflows.
- `PushNotification` shows a notice in Pi; it cannot reach your phone.
- On this extension's provider, Claude Code leaves `Monitor`,
  `PushNotification`, `DesignSync` and `Workflow` out of its request (its
  workers turn off nonessential traffic), so the relay adds Pi's definitions
  of them.

## Claude Code's commands

With Claude Code mode on, Claude Code's built-in commands work in Pi:

| Command | What Claude does |
| - | - |
| `/code-review [level] [target] [--fix] [--comment] [--stack] [--include-nits] [--include-pre-existing]` | Reviews your changes for bugs. `level` is `low`, `medium`, `high`, `xhigh` or `max`; without one, Claude Code picks. `--fix` applies the findings; `--comment` posts them on the pull request. |
| `/simplify [target]` | Reviews your changed code for reuse, simplification and efficiency, then applies the fixes. |
| `/security-review` | Reviews your branch's changes for security problems. |
| `/init` | Writes a `CLAUDE.md` for the project. |
| `/loop [interval] [prompt]` | Runs a prompt or command on a recurring interval (or self-paced with `ScheduleWakeup`). |
| `/verify` | Exercises your code change end-to-end and reports whether it works. |
| `/batch <instruction>` | Plans a large change and runs parallel worktree agents. |
| `/debug [issue]` | Investigates and diagnoses an issue. |
| `/fast [on\|off]` | Toggles Claude Code fast mode (`speed: "fast"` + `fast-mode-2026-02-01` beta) on supported models. |
| `/output-style [style]` | Lists or switches output styles (`default`, `Concise`, `Explanatory`, `Learning`, `Proactive`, and `.claude/output-styles/*.md`). |

Claude can also start them (plus Claude Code's other built-in skills advertised
in its environment note, such as `claude-api`, `dataviz`, `run`,
`run-skill-generator`, `eval-builder`, `claude-approvals` and `doctor`, and
aliases `review` / `proactive`) through the `Skill` tool. It can pass
code-review a level, `--fix`, `--max-findings`, `--include-nits`,
`--include-pre-existing`, `--stack` and a target; `simplify` a target; and
prompt-taking skills their text. `--comment`, `--post`, `--no-post` and
`ultra` (a review in Anthropic's cloud) are yours to type.

The prompts are Claude Code's own, so they change with your Claude Code
version (and with code-review's level and flags). The extension doesn't ship
them: when you run a command, it asks your local `claude` to expand it,
against the same local recorder that reads Claude Code's system prompt, so
nothing reaches Anthropic and no usage is spent. Pi then sends the expanded
prompt to Claude and runs every tool call itself, with your approvals and
history. Each command takes a few extra seconds while Claude Code starts;
Escape cancels that. They work in print mode too (`pi -p "/code-review low"`).

`/code-review` runs as it does in Claude Code: a subagent with a fresh context
does the review while Pi shows a loader (Escape stops it), and the findings
appear in the conversation the way Claude Code shows them (`2 findings (1 nit):`
and a numbered list, or "Code review found no issues."). The extension asks
your local `claude` to format them, again against the local recorder, so the
format follows your Claude Code version. No turn starts; Claude sees the
findings from your next message on, so you can ask it to fix one. When Claude
starts a review through the `Skill` tool, it gets the subagent's answer as it
is, as in Claude Code.

Notes:

- `/security-review` and `/simplify` can start subagents (Claude Code's prompt
  decides; a small change may be handled inline). They run as Pi subagents and
  use your plan like any other turn.
- `/security-review` runs a few read-only `git` commands while Claude Code
  builds its prompt, and needs a repository whose `origin` has a default
  branch (`git remote set-head origin --auto`).
- Commands your Claude Code version lacks report that instead of running.

## Environment variables

Claude Code mode:

| Variable | Effect |
| - | - |
| `PI_CLAUDE_CODE_TOOLS` | `1` (default, all 28 usable tools), `core` (Core 6 + `Skill` only; keeps rules and slash commands while hiding overlapping agent/web/worktree/cron tools), or `0` (off; also defaults system prompt to Pi's unless overridden). |
| `PI_CLAUDE_CODE_CLAUDE_MD=0` | Skip the extra instruction files and path-scoped rules. |
| `PI_CLAUDE_CODE_AUTO_MEMORY=1` | Opt in to loading Claude Code's per-project `MEMORY.md` auto-memory index and `# Memory` instructions (off by default). |
| `PI_CLAUDE_CODE_GIT_STATUS=0` | Skip the one-time session-start `# gitStatus` snapshot. |
| `PI_CLAUDE_CODE_HOOKS=1` | Opt in to running `PreToolUse` / `PostToolUse` command hooks from `~/.claude/settings.json`, `.claude/settings.json`, and `.claude/settings.local.json`. |
| `PI_CLAUDE_CODE_FAST_MODE=1` | Start sessions with `/fast` enabled. |
| `PI_CLAUDE_CODE_OUTPUT_STYLE` | Start sessions with `/output-style` set (e.g. `Concise`). |
| `PI_CLAUDE_CODE_SYSTEM_PROMPT` | `claude` (default while Claude Code mode is on) or `pi` (default when `PI_CLAUDE_CODE_TOOLS=0`). |
| `PI_CLAUDE_CODE_DEFER_TOOLS=0` | Keep all 28 usable tools active even with codemode or `tool_search`. |
| `PI_CLAUDE_CODE_PROMPT_CACHE=0` | Disable the on-disk cache of Claude Code's tool definitions (`~/.cache/pi-claude-code/prompts`). |
| `PI_CLAUDE_CODE_EFFORT_TOOL=1` | Add a `change_reasoning` tool so Claude can change its own effort (only on models with per-message effort). |

Provider (unchanged from upstream):

| Variable | Effect |
| - | - |
| `PI_CLAUDE_CODE_COMMAND` | Path to the Claude Code executable (default `claude`). |
| `PI_CLAUDE_CODE_CONFIG_DIR` | Claude Code's configuration folder. Falls back to `CLAUDE_CONFIG_DIR`, then `~/.claude`. |
| `PI_CLAUDE_CODE_POWERSHELL` | PowerShell host used to launch a `.ps1` Claude Code command on Windows. |
| `PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS=1` | Allow turns charged to usage credits instead of plan limits. Without it, such turns fail with a `Claude Code billing` error. |

Prompt cache:

| Variable | Effect |
| - | - |
| `PI_CLAUDE_CODE_KEEP_THINKING=0` | Drop thinking from earlier turns instead of keeping it. Requests read less input, but Claude loses that reasoning. |
| `PI_CACHE_RETENTION` | Pi's own setting (a request's `cacheRetention` option wins). Not needed: unset, Claude Code chooses, which is 1 hour within your plan's limits and 5 minutes in subagents, on usage credits or with an API key login. `long` asks for 1 hour everywhere, `short` for 5 minutes. `cacheRetention: "none"` runs the turn on a one-shot Claude Code process but keeps Claude Code's cache markers on the wire (as `short`, within Anthropic's four breakpoints): stripping them would make Anthropic recompute the whole prompt on every flat-rate subscription turn. Pi's cache warming works normally: it replays the request on a one-shot process and leaves the session's warm Claude Code process alone. |

For how these features work internally, see [ARCHITECTURE.md](ARCHITECTURE.md).
