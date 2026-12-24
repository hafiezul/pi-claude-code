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
   gets Claude Code's 32 built-in tools, its system prompt and its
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
against the one this fork was tested with (2.1.357; a newer or older version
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

- **A lean start.** A session starts with four of Claude Code's tools (`Read`, `Edit`,
  `Write`, `Bash`) and Pi's prompt. Claude loads the others with `tool_search` when it needs
  them, which keeps the prompt cache, and searches files with `rg` or `grep` in `Bash`. The
  first request is about 12,500 characters instead of 29,800, before your own skills and
  instruction files. `PI_CLAUDE_CODE_TOOLS=full` brings back `Glob`, `Grep`, `Skill` with
  Claude Code's list of built-in skills, and Claude Code's own prompt.
- **Tools.** Claude gets the built-in tools Claude Code 2.1.357 declares,
  with Claude Code's own names, descriptions and schemas, and the same result
  wording. Pi runs every call, so approvals and history work as before.
  `Read`, `Edit`, `Write`, `Bash`, `Glob` and `Grep` replace Pi's `read`,
  `edit`, `write`, `bash`, `find` and `grep`; Pi's `ls` is hidden. Claude
  Code itself cannot run any of them: permission rules and a `PreToolUse` hook
  deny every call. See [Tools](#tools) for the full list.
- **System prompt.** Pi's, with Claude Code's environment note.
  `PI_CLAUDE_CODE_SYSTEM_PROMPT=claude` puts Claude Code's own prompt in front of it.
- **Smaller tool output.** Opus 5.6 and Sonnet 5.6 can read more than a task
  needs, and all of it is processed again with every later request. On these models
  a short note asks Claude to print only what it needs
  (`PI_CLAUDE_CODE_LEAN_OUTPUT=0` leaves it out). In a small test (see
  [Architecture](ARCHITECTURE.md#smaller-tool-output)) Opus 5.6 processed about
  a third fewer tokens on short tasks with the same results; long sessions gain less.
- **Slow commands.** On Opus 5.6, Claude is told when a command took 15 seconds or
  more, at most once a minute, and asked to make slow ones finish sooner, as Claude Code does.
- **Compaction near 400K tokens.** Every request reads the whole conversation again,
  so long sessions cost the most near their end. Claude Code therefore
  [compacts near 400K tokens](https://code.claude.com/docs/en/model-config#compaction-near-400k-on-a-1m-model)
  on its current 1M models. Pi used to fill the whole 1M; now it compacts at the same
  size, and its footer counts against 400K. `/autocompact 300k` sets another size for the
  current model (`1m` for the old behavior), and is saved where Claude Code saves it, so the
  two share it. Pi's own `compaction` settings still apply, and `compaction.enabled`
  turns it on and off, not Claude Code's `autoCompactEnabled`. See [Architecture](ARCHITECTURE.md#compaction-window) for what it saves.
- **Summaries from the prompt cache.** Pi writes the conversation out as new text to
  have it summarized, so nothing of that is cached. Here the summary is asked for at the
  end of the conversation itself, as in Claude Code, and reads it at the cached price. In
  a real session that cost $0.05 instead of $0.34. When the cache has expired, the
  model changed, there is little to summarize or anything goes wrong, Pi summarizes as
  before (`PI_CLAUDE_CODE_CACHED_COMPACTION=0` for always). See
  [Architecture](ARCHITECTURE.md#compaction-summary).
- **Idle compaction.** After 54 minutes without a request, a conversation of 200K tokens or
  more is summarized in Pi's terminal, just before the prompt cache expires, so your next
  message doesn't pay for all of it again. Claude Code
  [does the same](https://code.claude.com/docs/en/settings-reference#idlecompaction) by default.
  `"idleCompaction": false` in Claude Code's `settings.json` turns it off for both, and
  `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS` changes the size.
- **Instruction files, rules & git snapshot.** On top of Pi's `CLAUDE.md` files:
  Claude Code's managed policy, `~/.claude/CLAUDE.md`, `~/.claude/rules/`,
  `.claude/CLAUDE.md`, `.claude/rules/`, and `CLAUDE.local.md` (with `@path`
  imports), plus a one-time, email-free `# gitStatus` snapshot at session start
  (`PI_CLAUDE_CODE_GIT_STATUS=0` turns it off). When Claude first reads, edits
  or writes a file in a subfolder, that subfolder's `CLAUDE.md` / `.claude/`
  instructions and any matching path-scoped `rules/` (`paths:` frontmatter)
  arrive as a `<system-reminder>`, as they do in Claude Code.
- **Skills.** Pi's skills list stays, and Claude reads a skill's file with `Read`. The
  `Skill` tool, loaded when needed, also runs Claude Code's own skills. Claude doesn't see
  a list of those by default; typed commands such as `/code-review` work as before.
- **`ultrathink`.** A prompt containing it runs at `xhigh` effort for that
  turn.
- **Codemode and `tool_search`.** Codemode treats Claude Code's tools like
  any other tool: with `"codemode": { "mode": "only" }` Claude reaches them
  only from scripts (`tools.Read({ file_path })`, `tools.Bash({ command })`);
  with the default `on` mode Claude can call them directly or from scripts.
  The 20 low-frequency tools (Claude Code's deferred set plus `ScheduleWakeup`,
  `ListAgents`, `ReportFindings`, `Workflow`, `Agent` and the three for plans and
  questions) are deferred into a `claude_code` namespace while codemode or
  `tool_search` is active: Claude sees their names and reads a description when it
  needs the tool. By default `Glob`, `Grep` and `Skill` are deferred with them. That leaves
  four tools direct (seven with `PI_CLAUDE_CODE_TOOLS=full`); without codemode and
  `tool_search`, as on models that can't take new tools in mid-conversation, all 23
  are active. `Workflow` joins them when
  Claude Code itself offers it: see [Workflows](#workflows). Where someone can answer
  (Pi's terminal, and hosts that show Pi's dialogs) `EnterPlanMode`,
  `ExitPlanMode` and `AskUserQuestion` are available too, as in Claude Code.

A tool allowlist that leaves `read` or `bash` out (`pi --tools read`) keeps
Pi's tools.

### Tools

| Group | Tools | Notes |
| - | - | - |
| Files | `Read`, `Edit`, `Write`, `NotebookEdit` | `Read` handles images, notebooks and PDF pages (PDFs need [poppler](https://poppler.freedesktop.org/): `brew install poppler`). `Edit`, `Write` and `NotebookEdit` require an earlier `Read` of an existing file, as in Claude Code. |
| Shell | `Bash`, `Monitor` | `cd` persists between calls inside the project. `run_in_background` and `Monitor` (command or WebSocket) report back with `<task-notification>` messages. A `Monitor` event is cut at 3,000 characters and a line at 500, as in Claude Code; the output file has all of it. |
| Search | `Glob`, `Grep` | Run on [ripgrep](https://github.com/BurntSushi/ripgrep), with a slower fallback for `Glob`. A folder that can't be read is named after the matches found elsewhere. |
| Web | `WebFetch`, `WebSearch` | No other extension needed. `WebSearch` uses Anthropic's server-side web search tool through Claude Code, on the subscription the session already uses. `WebFetch` sends an honest `pi-claude-code/0.1 (compatible; Pi coding agent)` User-Agent and summarizes pages with a model from the session's own provider. |
| Tasks | `TaskStop` | Stops background shells, monitors, agents and workflows. |
| Scheduling | `CronCreate`, `CronList`, `CronDelete`, `ScheduleWakeup` | A resumed session gets its jobs back. One you ask to keep is taken over by the project's next Pi session (saved in Pi's agent folder, not in Claude Code's file, so both don't run it). A job fires only while Pi is idle, spread out [as in Claude Code](https://code.claude.com/docs/en/scheduled-tasks#jitter), and a `/command` it holds runs if Claude may start it. |
| Worktrees | `EnterWorktree`, `ExitWorktree` | Worktrees go in `.claude/worktrees/`. A resumed session is back in its worktree, or says that it is gone. |
| Plan and ask | `EnterPlanMode`, `ExitPlanMode`, `AskUserQuestion` | Only where someone can answer. The plan goes in Claude Code's own `~/.claude/plans/`; until you approve it, Pi asks you before Claude changes any other file. |
| Agents | `Agent`, `ListAgents`, `SendMessage`, `Workflow` | See [Subagents and background work](#subagents-and-background-work). `Agent` runs a Pi subagent inside Pi's own process, with built-in `Explore`, `Plan`, `claude-code-guide`, `statusline-setup` and `web-fetch` types, `.claude/agents/*.md` frontmatter (`model`, `effort`, `tools`, `disallowedTools`, `isolation`, `background`) and `isolation: "worktree"`. |
| Other | `Skill`, `ReportFindings`, `PushNotification` | |

Differences from Claude Code:

- `Agent` with `isolation: "remote"` needs Anthropic's cloud and fails with an
  error.
- On macOS and Linux, Claude Code leaves `Glob` and `Grep` out; here Claude can load them.
- The task list tools (`TaskCreate`, `TaskGet`, `TaskList`, `TaskUpdate`), which Claude Code
  gives only older models by default, aren't available here.
- `ListAgents` and `SendMessage` reach this session's subagents and your other Pi
  sessions with this extension. Your Claude Code sessions aren't reached: Pi has no
  permission prompts, so they would hold its messages, and couldn't answer them. Set
  `"crossSessionInbound"` to `"refuse"` or `"hold"` in Claude Code's settings to turn
  incoming messages off, as in Claude Code.
- Pi has no permission modes, so approving a plan offers one "Yes", and plan
  mode doesn't stop Claude's shell commands (its instructions do).
- A background event that arrives in the middle of a turn reaches Claude as a
  user message with Claude Code's text; Claude Code sends a system message.
- `PushNotification` shows a notice in Pi; it cannot reach your phone.
- On this extension's provider, Claude Code leaves `Monitor`,
  `PushNotification` and `Workflow` out of its request (its
  workers turn off nonessential traffic), so the relay adds Pi's definitions
  of them.

### Subagents and background work

These follow Claude Code, down to the wording Claude gets:

- **Print and JSON mode wait.** `pi -p` stays open until the subagents,
  background commands, monitors and `/loop` wakeups Claude started are done, and
  Claude takes another turn with each result. Every turn's answer is printed.
  Subagents and monitors get 10 minutes of idle waiting
  (`CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS`, `0` for no limit); a background
  command or a pending wakeup is waited for without one.
- **Nested subagents report back.** From the conversation, subagents start in the
  background. A subagent waits for the ones it starts, up to three layers deep.
- **Stopping one stops its own.** `TaskStop` lets a subagent stop its subagents and
  commands first, instead of leaving them running on your plan.
- **`SendMessage`** reaches a running subagent at its next tool call, and resumes a
  finished one in the background.
- **Failures count as failures.** A subagent that ends on an API error is reported
  as failed, with what it had written.
- **`isolation: "worktree"`** starts from the remote's default branch
  (`worktree.baseRef: "head"` in Claude Code's settings changes that) and copies the
  files `.worktreeinclude` names.
- **Your extensions apply in subagents**, so one that blocks a command blocks it there
  too. As before with separate processes, an extension can't ask you there: `ctx.hasUI` is
  false. Extensions given with `pi -e` aren't loaded.
- **Project trust carries over.** Settings, extensions and MCP servers in a repository's
  `.pi` folder only run in a subagent when you trust the project in the conversation.
- **MCP servers end with their subagent.**
- **`Explore` and `Plan` can't edit files with Claude's tools or start agents**, and, as in Claude Code, start without
  CLAUDE.md files and the git status.

`PI_CLAUDE_CODE_SUBAGENT_MODE=subprocess` runs each subagent as a separate
`pi --mode json -p` instead.

Claude Code's own variables apply: `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`,
`CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH`, `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` and
`CLAUDE_CODE_DISABLE_CRON`.

One difference: with `claude -p`, a background subagent that outlives the subagent
that started it reports to the conversation. Here its parent waits for it, as in
Claude Code's terminal.

### Workflows

With [dynamic workflows](https://code.claude.com/docs/en/workflows) on, Claude can write
a script that runs many subagents and hands back one result. Ask for one in your own
words ("use a workflow to ..."); Claude reads Claude Code's own reference for it first.

- **On or off** follows Claude Code: on by default, but off on the Pro plan. Set
  `"enableWorkflows": true` in `~/.claude/settings.json` to turn it on (that is what
  the switch in Claude Code's `/config` does), or `"disableWorkflows": true` to turn it off.
  A workflow can use far more of your plan than a normal turn.
- **The script API is Claude Code's**: `agent()` with `schema`, `model`, `effort`,
  `isolation` and `agentType`, `pipeline()`, `parallel()`, `phase()`, `log()`, `args`, and
  `workflow()` for one inside another. So are the limits (1,000 agents a run, up to 16 at
  a time, `CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS`).
- **Resuming** a run repeats only the agents that failed or changed.
- **Saved workflows** in `.claude/workflows/` and `~/.claude/workflows/` run by name.
- `/workflows` shows this session's runs. Progress is in Pi's status line.

- **`/deep-research <question>`**, Claude Code's own workflow, and each workflow you saved
  are commands. `/workflows` also stops a run, or saves its script as a command.
- **`ultracode`** in a prompt asks for a workflow for that prompt. `/effort ultracode`
  does so for every substantive task until `/effort ultracode off`.

An agent whose model goes silent for 10 minutes is started again, up to five times
(`stallMs`, `CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS`). Each agent is a Pi process of its own,
so many at once need more memory than in Claude Code.

## Claude Code's commands

With Claude Code mode on, Claude Code's built-in commands work in Pi:

| Command | What Claude does |
| - | - |
| `/code-review [level] [target] [--fix] [--comment] [--stack] [--max-findings n] [--include-nits] [--include-pre-existing]` | Reviews your changes for bugs. `level` is `low`, `medium`, `high`, `xhigh` or `max`, and sets the effort the review runs at; without one, the last level you typed, or else the session's. `--fix` applies the findings; `--comment` posts them on the pull request. |
| `/simplify [target]` | Reviews your changed code for reuse, simplification and efficiency, then applies the fixes. |
| `/security-review` | Reviews your branch's changes for security problems. |
| `/init` | Writes a `CLAUDE.md` for the project. |
| `/loop [interval] [prompt]` | Runs a prompt or command on a recurring interval (or self-paced with `ScheduleWakeup`). |
| `/verify` | Exercises your code change end-to-end and reports whether it works. |
| `/batch <instruction>` | Plans a large change, asks for your approval, and runs parallel worktree agents. |
| `/goal <condition>` | Keeps Claude working until the condition is met. After each turn the small fast model (Haiku, or `ANTHROPIC_DEFAULT_HAIKU_MODEL`) judges it from the conversation, which uses your plan too. `/goal` shows where it stands, `/goal clear` ends it. |
| `/effort [level]` | Sets how much Claude thinks (`low` to `max`), or `ultracode [on\|off]`. |
| `/debug [issue]` | Turns on a log of this Pi session and diagnoses an issue from it. |
| `/fast [on\|off]` | Toggles fast mode for the session, moving to Opus 5.5 if your model lacks it. On a plan it is paid with usage credits, so it needs `PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS=1`. |
| `/autocompact [auto\|<tokens>]` | Shows or sets how full the context gets before Pi summarizes the conversation, for the current model. Saved to `~/.claude/settings.json` (`modelSettings`), as in Claude Code. |
| `/output-style [style]` | Lists or switches output styles (built-in and `.claude/output-styles/*.md`). Saved to `.claude/settings.local.json`, as in Claude Code. |

`/review` and `/proactive` work as aliases of `/code-review` and `/loop`, unless
another command has the name.

`/doctor` and `/run-skill-generator` work as in Claude Code too.

Claude can also start most of them, and Claude Code's other built-in skills (such
as `claude-api`, `dataviz`, `run`, `schedule` and `update-config`), through the
`Skill` tool. As in Claude Code, `/verify`, `/batch`, `/debug`, `doctor` and
`run-skill-generator` are yours to start: Claude is told to ask you. For
code-review Claude can pass a level, `--fix`, `--max-findings`, `--include-nits`,
`--include-pre-existing`, `--stack` and a target; `--comment` is yours to type.

`/code-review ultra` isn't started from Pi. It runs in Anthropic's cloud, uses a
free run or usage credits, and `claude -p`, which this extension expands commands
with, would launch it without returning the findings. Run `claude ultrareview` in
your terminal instead.

The prompts are Claude Code's own, so they change with your Claude Code
version (and with code-review's level and flags). The extension doesn't ship
them: when you run a command, it asks your local `claude` to expand it,
against the same local recorder that reads Claude Code's system prompt, so
nothing reaches Anthropic and no usage is spent. Pi then sends the expanded
prompt to Claude and runs every tool call itself, with your approvals and
history. Each command takes a few extra seconds while Claude Code starts;
Escape cancels that. They work in print mode too (`pi -p "/code-review low"`).

`/code-review` runs as it does in Claude Code: a subagent with a fresh context does
the review. In Pi's terminal it runs in the background as `@code-review`: you go
on, and Claude tells you the findings when they arrive. Typed again meanwhile, or
with `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`, the review is waited for. Hosts that
drive Pi over RPC (such as T3 Code) wait for it as well, as Claude Code's SDK does:
it shows as work, and the findings are the reply, the way Claude Code shows them
(`2 findings (1 nit):` and a numbered list, or "Code review found no issues.").
`pi -p` prints them as the review wrote them, for scripts. When Claude starts a
review through the `Skill` tool, it gets the subagent's answer as it is.

Notes:

- `/simplify`, `/batch` and `/security-review` start subagents when Claude Code's
  prompt says so. They run as Pi subagents and use your plan like any other turn.
- `/security-review` runs a few read-only `git` commands while Claude Code
  builds its prompt, and needs a repository whose `origin` has a default
  branch (`git remote set-head origin --auto`).
- Commands your Claude Code version lacks report that instead of running.
- Claude Code's other commands are not here. Some have a Pi counterpart (`/model`,
  `/compact`, `/resume`, `/tree`); others belong to its terminal, account or cloud
  (`/usage`, `/plugin`, `/teleport`, `/ship`).
- `npx tsx bench/parity.ts` runs the same scripted conversations through
  `claude -p` and `pi -p`, without sending anything to Anthropic, and shows where
  they differ (`LINES=1` prints only those lines). With Claude Code 2.1.357 all but two
  are the same: `/debug`, which reads the Pi session's log here, and `/fast`, which
  `claude -p` doesn't have. `npx tsx bench/parity-interactive.ts` does the same with
  Claude Code's terminal UI (it needs tmux) and Pi's RPC mode, for plan mode, questions,
  goals and `ultracode`. Neither covers search results, `PushNotification` or messages
  between sessions.

## Environment variables

Claude Code mode:

| Variable | Effect |
| - | - |
| `PI_CLAUDE_CODE_TOOLS` | `lean` (default: `Read`, `Edit`, `Write` and `Bash`, the rest loaded when needed, and Pi's prompt), `full` (also `Glob`, `Grep`, `Skill` and Claude Code's own prompt from the start), `core` (Core 6 + `Skill` only; keeps rules and slash commands while hiding overlapping agent/web/worktree/cron tools), or `0` (off; also defaults system prompt to Pi's unless overridden). |
| `PI_CLAUDE_CODE_CLAUDE_MD=0` | Skip the extra instruction files and path-scoped rules. |
| `PI_CLAUDE_CODE_GIT_STATUS=0` | Skip the one-time session-start `# gitStatus` snapshot. |
| `PI_CLAUDE_CODE_LEAN_OUTPUT=0` | Leave out the note that asks Claude 5.6 to keep tool output small. |
| `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | Claude Code's own variable for scripts: the size `/autocompact` sets, for every model and ahead of any saved one (at least `100k`). |
| `PI_CLAUDE_CODE_CACHED_COMPACTION=0` | Let Pi write every compaction summary from its own copy of the conversation, not from the cached one. |
| `PI_CLAUDE_CODE_FAST_MODE=1` | Start sessions with `/fast` enabled. |
| `PI_CLAUDE_CODE_OUTPUT_STYLE` | Start sessions with this output style, whatever Claude Code's settings files say (e.g. `Concise`). |
| `PI_CLAUDE_CODE_SYSTEM_PROMPT` | `pi` (default) or `claude` (Claude Code's own prompt, then Pi's; default with `PI_CLAUDE_CODE_TOOLS=full` or `core`). |
| `PI_CLAUDE_CODE_DEFER_TOOLS=0` | Keep all 27 usable tools active even with codemode or `tool_search`. |
| `PI_CLAUDE_CODE_DEBUG=1` | Log sessions from the start, as `/debug` does from when you run it (`claude-code-debug/` in Pi's agent folder). |
| `PI_CLAUDE_CODE_PROMPT_CACHE=0` | Disable the on-disk cache of Claude Code's tool definitions (`~/.cache/pi-claude-code/prompts`). |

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
