# Architecture

This document explains how pi-claude-code works internally. For installation
and usage, see [README.md](README.md).

## Overview

The extension registers a Pi provider (`claude-code`) that routes all Claude
model communication through the official Claude Code CLI, on the user's
Claude subscription. It talks to Claude Code through Claude Code's native
`stream-json` protocol and translates streamed responses back into Pi's
message format.

Everything the extension adds applies to that provider only: it registers no
request, header, system-prompt or cache-warming hooks, so every other
provider, Claude models included, stays on normal Pi. (Its one `context` hook
only rewrites its own commands: on this provider to what Claude Code sends, without
the `<skill>` block Pi shows them in, and a queued `/code-review` whose turn lands
on another provider to a "didn't run" note; see
[Claude Code's commands](#claude-codes-commands).)

Pi remains responsible for conversation history, approvals, compaction, and tool
execution. The request carries Pi's tool list in place of Claude Code's own. Claude
can request a tool, but Claude Code doesn't know it or is denied it; the request is
returned to Pi instead. Only a request without that list (see
[This extension's provider](#this-extensions-provider)) needs an inert MCP server to
declare Pi's tools. It used to run for every worker without changing the request: it cost
about 90 ms of CPU per start, 50 to 130 ms before a cold request left, and 8 ms after each
call to one of Pi's tools. A Claude Code that knows no
tool at all adds "You have no tools that can run commands" to its prompt, so when
only Pi's tools are offered (codemode `only`), a worker declares `Read`, denied like the others.

## Authentication

Claude Code owns and stores its credentials. The extension does not read its
credential files, refresh its tokens, or persist them. Authenticated request
headers do pass transiently through the local turn relay described below.

The provider has an ambient API-key-style auth method without a login flow. Its
`check()` runs `claude auth status` and reports the provider as configured only
when Claude Code is installed and logged in, so Pi hides the models otherwise.
Pi asks six times when it starts, partly at once; checks that overlap share one process.
Pi waits for two of these before it shows its editor, whatever provider is in use, and for one
on a model switch. So they get the last login right away (`lastClaudeStatus`; only the plan and
login method are noted, in `~/.cache/pi-claude-code/login-*.json`) while Claude Code is asked again.
Requests wait for that answer. After a logout elsewhere, Pi can show the models for one more check.
Requests resolve to a placeholder key. It reports Claude
subscription logins as OAuth-shaped auth so that Pi labels list-price accounting
as a subscription. The provider also declares an `oauth` method, marked
`isSubscription`, only so Pi's subscription-aware UI works. Its `login()` never
starts a flow; it tells the user to run `claude auth login`.

Claude Code child processes do not inherit `ANTHROPIC_API_KEY`. The parent
environment is unchanged. Inherited auth-token, proxy, Bedrock, Vertex, and
Foundry overrides are still rejected to avoid silently changing authentication
or billing.

## Usage-credit guard

Claude Code emits a `rate_limit_event` for each turn. If it reports
`isUsingOverage`, the response was charged to usage credits rather than plan
limits, and the turn fails with a non-retryable `Claude Code billing` error
unless `PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS` is set. Upstream rejections that
ask for usage credits (for example third-party app classification) are
rewritten into the same kind of error. The latest rate-limit status is attached
to the assistant message as a `claude-code.rate-limit` diagnostic.

When a plan limit rejects a request, the turn fails with "Claude usage limit reached (5-hour).
Your limit resets at 2026-12-25 23:00 +08:00.", so the user knows when they can go on. The time
is local, rounded up to a whole minute. Keep the format stable: scripts can read it. The text
avoids the words Pi retries on, because its retries end long before the limit does. The status,
request id and Anthropic's own message are in the message's `claude-code.plan-limit` diagnostic.
Within a minute of the reset, or when its time is unknown, the error is the general one for a
failed response, which Pi retries. The time comes from the `anthropic-ratelimit-unified-*` headers of the 429 response,
not from `rate_limit_event`: Claude Code reports every 429 there as `rejected`, also when the
headers say the plan limit allowed the request.

## Process reuse

Linear conversations may reuse a warm Claude Code process. Only exact linear
continuations reuse one. Branches, edits, configuration changes and errors fall
back to a fresh process, which replays Pi's full conversation. At most two
processes are retained, each until it has been idle for ten minutes or the date changes:
a running process doesn't tell Claude the new date, a fresh one does. An idle process has
50 to 60 MB of its own (`ps` shows over 200 MB, mostly the program itself, which all
processes share) and uses 0.4 ms of CPU per second, so after about 15 minutes it has cost
as much CPU as the start it would save.

A process also continues after a tool call. By then Claude Code has recorded its own
answer to the call, an error. The next turn sends Pi's result under the same id; Claude Code
keeps its own answer, and the relay puts Pi's result in its place, as it does for every user
message. The relay also gives replayed calls the input Claude
wrote, because a process fills in defaults in its own calls (`Edit` gets
`replace_all: false`) and a fresh one doesn't. With 2.1.357 the requests are the same as
from a fresh process, except that Claude Code's own reminders ("The user hasn't heard from
you in a while", task tools) can come a request or two earlier.

Two cases start a fresh process instead. Images do when they come near Claude Code's media
limits (more than 100, 20 MB in all, or one of 5 MB), since a process that answered a call
itself never sees the images in its result, so it can't count them. Below that it doesn't
matter: Claude Code sends images in tool results as they are, whatever their dimensions, and
only sizes the user's own. The other case is a turn in which Claude Code tried a request of
its own, whose refusal stays in its history, or whose tool call didn't end the usual way. If
a kept process sends a request that doesn't line up with Pi's history, the relay refuses it before anything goes
upstream and a fresh process takes the turn.

Starting a process and replaying the history after every tool call cost more the longer the
session was. Per tool call, against dfc7680 (`bench/scale.ts`, results of 3,000 characters,
medians of three interleaved runs, Claude Code 2.1.357):

| Tool calls so far | CPU of `claude` | CPU in Pi's process | Wait for the request |
| - | - | - | - |
| 50 | 410 → 19 ms | 21 → 11 ms | 22 → 12 ms |
| 500 | 958 → 30 ms | 102 → 43 ms | 256 → 33 ms |

Peak memory of the processes at 500 calls falls from 489 to 265 MB. Real sessions on Opus 5.6
with thinking, edits, parallel calls, an image and a restart of Pi read from the cache all that the
previous request had left there, on every request.

Claude Code is always started with a full model id (`modelRoute`), never an
alias. What an alias means depends on Claude Code's version: with 2.1.354,
`opus` became Opus 5.6. `default` also depends on its feature flags, which are
on in discovery and off in workers. So `default` runs the model that discovery
named, and keeps that name in its `baseUrl`: `pi -p`, which subagents use, reads
Pi's saved catalog without running discovery. A release that Pi doesn't know yet
gets the flags and prices of the one before it (`builtinModel`).

Each process has a private temporary folder with its settings, system prompt and
tool list. It is removed when the process closes, or when Pi exits first.

A request without caching (`cacheRetention: "none"`) or with
`disableContinuation` (Pi's cache warming, which replays the last request with
`maxTokens: 1`) always runs on a one-shot process, so it never
replaces the session's warm one; warm replays also skip pending typed command
turns (`takeCommandTurn`). Pi's `CacheWarmer` runs unchanged: the extension
registers no `cache_warming_decision` handler.

The relay gives every block-level `cache_control` marker (tools, system blocks,
messages, tool-result blocks; never tool inputs) the same lifetime
(`relayCacheControl` in `src/cache-retention.ts`). Unless a request's option or
`PI_CACHE_RETENTION` asks for one, that is the lifetime of the markers Claude Code
put in this very request: one hour for a conversation within the plan's limits,
five minutes with an API key login, or what the user chose with Claude Code's
environment variables (its settings files are never loaded: `--setting-sources ""`).
Usage credits are the exception. Claude Code lowers the lifetime to five minutes once a
response says they are in use, but a new process starts
with an hour again (checked with 2.1.355). So `rememberBilling` keeps the last
`isUsingOverage` (Claude Code reports only changes), and `requestRetention` sends five
minutes while it is true, unless the user chose a lifetime. Like Claude Code itself, a
new Pi process learns it from its first response.
A subagent is a process of its own here, which Claude Code would take
for a conversation, so `runPiSubagent` starts it with
`CLAUDE_CODE_PROMPT_CACHE_TTL` set to Claude Code's lifetime for subagents
(`subagentCacheTtl`). Pi's cache warming goes by the model's `promptCache`: with 300
seconds there it re-sent requests every 4.5 minutes for entries that live an hour, and
with 3,600 it lets entries expire that live five minutes. All models share one object
for it (`PROMPT_CACHE`), whose getter works the lifetime out when Pi reads it
(`promptCacheLifetimes`), from the variables, provider-scoped settings, the kind of login
and usage credits. Pi saves the catalog as plain values, and `pi -p` runs on that copy, so
the provider's `refreshModels` puts the object back on restored models. The relay never
removes the markers: `none` is sent as five minutes, with the same breakpoints
and the same four-marker limit (markers are still moved or dropped only to stay within four), since an
uncached request on a flat-rate subscription only makes Anthropic recompute
the whole prompt every turn. `none` still means a one-shot process.

## Local turn relay

Each Claude Code worker receives an `ANTHROPIC_BASE_URL` that points to a
random, loopback-only HTTP route owned by this extension.

The relay exists because Pi, rather than Claude Code, owns the agent loop and
tool execution. In particular, it:

- forwards exactly one Anthropic Messages request for each Pi turn and rejects
  additional native recovery attempts. Claude Code can otherwise issue another
  generation after an inert MCP tool call, even with one turn and HTTP retries
  disabled. Between turns it refuses every request;
- captures and streams the first upstream response before Claude Code processes
  it, preserving signed thinking, tool arguments, usage, and the native stop
  reason. This lets Pi retain a valid tool request even when Claude Code later
  reports an `error_max_turns` boundary or a synthetic recovery error;
- rebuilds every user message from Pi's own history. Claude Code adds
  reminders to user messages and tool results (auto-memory, CLAUDE.md, the
  account email, attachments). The relay matches Pi's blocks to Claude Code's
  in order and drops the rest. It keeps Claude Code's copies of images, because
  it may have downscaled them and added a note on how to map coordinates back
  to the original. Pi writes the same note for images it downscaled itself;
  a note that is in Pi's history is matched like any other block. Past its
  media limits (with 2.1.357, about 68 MB of images in one request) Claude Code
  replaces older images with a note, tool results' before the user's own; those
  images stay out and the note stays in. Workers also
  disable auto-memory and CLAUDE.md loading, so those reminders are not created
  in the first place. If a request no longer lines up with Pi's history, the
  turn fails rather than sending a guess;
- never replays a tool call without a result, which Anthropic rejects. Calls
  from an interrupted or failed turn never ran and are left out; a finished
  turn's unanswered call gets the error result pi-ai gives other providers.
  A result without a call before it is left out, as Claude Code does
  (`settleToolCalls`);
- sends a failed tool call's images without `is_error`, which Anthropic only accepts
  with text, and starts the result with "This tool call failed." instead. Claude Code
  does the same (checked with 2.1.353 to 2.1.357);
- replaces an image that is cut off or no PNG, JPEG, GIF or WebP with a note
  (`image-check.ts`). Anthropic refuses the whole request over one such image, and as it stays
  in the history, every later turn would fail too. An image with the wrong type gets its
  real one;
- keeps thinking in replayed assistant messages. Claude Code keeps a replayed
  message's signed thinking only when its frame names the request's model, so
  each assistant frame carries the model that produced it. Without the label a
  fresh process dropped all replayed thinking while a warm one kept it on the
  turn it produced itself: the two sent different prefixes, the prompt cache
  missed from that turn on, and Claude lost its earlier reasoning.
  `PI_CLAUDE_CODE_KEEP_THINKING=0` drops replayed thinking everywhere instead;
- replays each reply exactly as Claude wrote it, from what the turn stores in Pi's session
  (`makeReplayDiagnostic`). That leaves out what Pi's own message holds already: text,
  thinking, signatures and tool input (`SHARED_FIELDS`). A hash of the whole tells at replay
  whether the turn is unedited; an edited one is sent without its thinking. A block Pi has
  no counterpart for is stored whole, as every reply was in older sessions, which still
  replay the same;
- records Claude Code's initial native system messages (environment, date),
  then restores their stable layout during full-history replay. It also adjusts
  cache breakpoints so tool rounds do not continually invalidate the
  prompt-cache prefix. When the date changes during a session, a fresh process
  states the new one at the end of every request. The relay adds it once, stores it
  with the turn that answers it (`dateReminder`), and repeats it at that place, so
  the history only grows: a reminder that moves would rewrite the last exchange in
  the cache on every turn, and Anthropic drops thinking whose history has changed.
  The record of the initial messages is stored in Pi's session once, with the first
  response. A replayed history without a record (compaction dropped the turn that
  held it, or the session comes from another provider) takes it from the
  request itself, uses that layout at once and stores it again. That costs no cache reads:
  compaction changes the first user message, and these messages follow it;
- repeats Claude Code's other reminders ("The task tools haven't been used recently") where
  they were first sent (`placeReminders`). When one is due depends on how Claude Code counts
  turns, and it counts parallel calls it received itself differently from replayed ones, so
  a process that takes over would move them and the cache would miss from there on. Each
  turn stores the reminders its request ended with;
- injects supported mid-conversation tool additions and removals at their
  original assistant boundaries and adds the corresponding Anthropic beta
  header; and
- ties cancellation to the active upstream socket as well as the Claude Code
  process.

The relay uses Node's shared HTTPS agent, which closes a connection after 5 seconds without a
request. Keeping them for a minute would save a handshake of about 31 ms before the fifth of
requests that follow a pause of 5 to 60 seconds. It isn't done: when the other side's own limit
ends a connection just as a request goes out, that request is reset without a response (73 of
160 requests in a local test at that moment). The relay can't tell whether Anthropic received
it, so it couldn't send it again.

In Bun, which standalone Pi runs on, every request gets a connection of its own, for about one
more handshake per request. Bun itself sends a request a second time when a reused connection drops
before the answer is complete, even with half of it read, and tells nobody (Bun 1.3.11: every
such drop in a local test, none on a new connection). That could charge a turn twice.

### System prompt layout

Anthropic's cache matches from the start of the request (tools, system prompt,
messages), so everything after the first difference is processed again. Pi's
system prompt names the working directory in the middle, and Claude Code mode adds
the git status, both ahead of codemode's long tool documentation.
`layoutSystemPrompt` (`src/system-prompt.ts`) renders the sections that belong to one
session (`addendum`, `project_context`, `cwd`, `claude_output_style`,
`claude_git_status`, `claude_memory`) after all others. `skills` joins them when it lists a
skill inside the session's repository, since Pi gives each skill's full path; the user's
own skills are the same everywhere and stay in the first half. In the request,
`splitSystemPrompt` divides Claude Code's last system block there and marks both halves.
The session's half is divided once more (`sessionBlocks`): the project's instructions and folder
first, then, unmarked, what also differs within a folder, such as the git status and a
subagent's role. The cache matches whole blocks, so in one block with CLAUDE.md, a changed file
or a role stored all of it again.
Sessions in other folders and worktrees then read the tools and the first half from the
cache, and at least the tools when the first half differs, because the marker after the
tools stays. That makes three, which leaves one for the messages. From the second request on
they need two (the tail and an anchor), and the marker in the session's half goes: the
anchor covers it. Claude Code has the same split for custom prompts
(`__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__`), but 2.1.355 ignores that line in
`--append-system-prompt-file`, which keeps Claude Code's own prompt. If the block
doesn't end with the text Pi sent, the request keeps its layout.

Claude Code's billing header, the first system block, differs with the first prompt.
That doesn't get in the way: live requests with different headers read the same
prefix. The relay passes it on unchanged.

## Tool schemas

Tool schemas are normalized for Claude Code. Nullable variants and schema
composition such as `oneOf`, `allOf`, and `anyOf` may be simplified or removed.

Tool names outside `[A-Za-z0-9_-]{1,50}` get a stable alias in Claude Code's tool list
and in replayed calls. Pi receives calls under the original name. Claude Code's own tools
keep their names.

Exact mid-conversation tool additions and removals, including prompt-cache
preservation, work only on supported models. Other cases fall back to the
current tool state and may lose prompt-cache reuse.

## Claude Code mode

`src/claude-mode.ts` swaps Pi's tools for Pi-side versions of Claude Code's
27 of its built-in tools (`src/claude-tools/`) while a model from this extension's
`claude-code` provider is selected (`isClaudeModel` checks
`model.provider === "claude-code"` and nothing else). Claude models on every
other provider or API (`anthropic-messages`, `bedrock-converse-stream`,
`openai-completions`, `pi-messages`, ...) keep Pi's own tools and prompt, and a
stray call to one of these tools there is blocked.

### Lean default

A session starts with `Read`, `Edit`, `Write`, `Bash` and `tool_search`, and with Pi's prompt
instead of Claude Code's. First request, without the user's own skills and instruction files,
in characters (`bench/start-size.ts`, Pi 1.11.0, Claude Code 2.1.358, Opus 5.6):

| Part | `full` | `lean` | Codemode `only`, before | Codemode `only`, `lean` |
| - | - | - | - | - |
| Tool definitions | 13,866 | 8,098 | 1,596 | 1,596 |
| System prompt | 8,428 | 3,476 | 21,529 | 10,857 |
| Messages (environment, Claude Code's skills list) | 7,553 | 993 | 993 | 993 |
| Total | 29,847 | 12,567 | 24,118 | 13,446 |

At about 2.9 characters per token that is some 6,000 tokens per request. The money is less,
since they are written to the cache once and then read at a fortieth of that price: $0.05 for the
first request and $0.001 for each later one at Opus 5.6's prices, so 7% to 12% of runs that cost
$0.46 to $0.85 and 3% of one that cost $2.11. Those shares are calculated. In 22 pairs
of real runs on ten coding tasks, lean cost 8% less in total (-18% to +1%) and both setups passed all of them; see
[bench/quality](bench/quality/README.md) for what that can't show.

- **Why these four.** `Glob` and `Grep` were 29% of the tool text, and Claude Code itself doesn't
  send them by default. With `Skill` declared, Claude Code adds a list of its built-in skills
  (6,560 characters). Pi's own `bash` has no default time limit, so Claude Code's stays.
- **Two captures.** Claude Code words `Bash` by the other tools: with `Grep` declared it says not
  to search with `grep`. `leanClaudeCodeTools` therefore takes everything but `Glob` and `Grep`
  from a capture without them. It drops one line, about `find`, `grep` and `rg` skipping some
  folders: that is done by shell functions of Claude Code's which Pi's shell doesn't have.
- **What can be loaded.** Pi's `tool_search` names no tools, so `LEAN_DEFERRED_SECTION` does. The
  text is the same in every session and in subagents, which keeps the shared prefix.
- **The cache.** A loaded tool goes in as a native mid-conversation addition: in the benchmark the
  request after loading `Grep` or `Skill` reads all of the one before. Loading `Skill` doesn't
  bring Claude Code's skills list into the conversation.
- **Typed `/code-review`** needs `Skill` active for its turn, so `canRunReviewTurn` loads it.
- **What is gone** with Claude Code's prompt is its general advice, for example on pasted text that
  holds instructions, on reporting failures plainly and on private data. The rules on commits and on
  reading before editing are in the tool descriptions, and stay.

### Tool registry and implementations

- `names.ts` is the single list: names, the Pi tool each replaces
  (`read`→`Read`, `find`→`Glob`, ...), the scoped deny rule for each, which
  ones Claude Code defers, and fallback descriptions. Capture, deny rules,
  `planActiveTools` and the registrar all read it. `isClaudeCodeTool` tells
  this extension's tools from others with the same name by their description
  (fallback or captured, ignoring text codemode appends).
- One file per area: `core.ts` (Read, Edit, Write, Bash), `search.ts`,
  `notebook.ts`, `skill.ts`, `web.ts`, `tasks.ts`, `monitor.ts`,
  `schedule.ts`, `worktree.ts`, `agents.ts`, `plan.ts`, `misc.ts`.
- `session-place.ts` keeps the worktree and plan mode in the session (`claude-code-worktree`
  and `claude-code-plan-mode-state` entries) and takes them from the current branch on
  `session_start` and `session_tree`, before a command can run: a host that ends an idle Pi
  and resumes it later would otherwise edit the main checkout, or stop asking before edits. A
  fork works in the worktree but may not remove it. If the worktree is gone, the user and
  Claude are told once. Subagents skip this: a fork has its parent's entries, but its own folder.
- Output files are opened with `openLog`, and a command's output goes there through
  `pipeToLog`. A failed or late write (a full disk, output still arriving as a Monitor ends)
  costs the log; unhandled, it would end Pi and all subagents.
- `state.ts` keeps per-session state, keyed by session id: which files were
  read (path, mtime, size) for the Read-before-Edit rule, the shell's working
  directory, background tasks and their output files under
  `$TMPDIR/pi-claude-code-tasks-<uid>/<session>` (no `-<uid>` on Windows; on
  other systems private to the user: mode 0700. If that folder is a symlink,
  someone else's, or open to others, a fresh `mkdtemp` folder is used instead,
  so another account can't block or read it), cron jobs, the wakeup timer,
  subagents and the WebFetch cache. Session start and shutdown dispose it and
  kill its children. Background work reports back as Claude Code's
  `<task-notification>` text in a steering message that starts a turn.
- `tools.ts` registers all tools. After a capture, `applyCapturedDefinitions`
  re-registers each with Claude Code's captured description and schema
  (`$schema` removed), so direct calls, codemode `on` and codemode `only`
  script declarations all show Claude Code's text. `setDeferredMode` sets the
  20 deferred tools' exposure (23 in the lean profile): `deferred` in the `claude_code` namespace while
  codemode or `tool_search` is active, `direct` otherwise, `hidden` when the
  mode is off or under `PI_CLAUDE_CODE_TOOLS=core`, with per-tool direct
  overrides (`PI_CLAUDE_CODE_DIRECT_TOOLS`, e.g. `ReportFindings` inside
  `/code-review` subagents).

External programs run with stdin closed (`stdio: ["ignore", ...]`):
ripgrep with no path argument reads stdin and would otherwise wait forever. It exits with 2
when it had to skip a folder, matches or not, so `search.ts` returns what it printed with a
note of what was skipped. Claude Code returns the matches without a note.

### WebSearch and WebFetch

`WebSearch` sends one Haiku request with Anthropic's server-side
`web_search_20250305` tool and formats the `web_search_tool_result` links and
text the way Claude Code does. It goes through `runClaudeRequest`, on the
subscription the session already uses. The tool only runs in Claude Code mode;
as a safeguard, on any other provider it returns a `<tool_use_error>` and never
falls back to the user's Claude Code subscription.

`WebFetch` sends an honest `pi-claude-code/0.1 (compatible; Pi coding agent)`
User-Agent (`WEB_FETCH_USER_AGENT`) rather than posing as Claude Code, and
summarizes the page with a Haiku from the session's provider, or the session's
model; it never picks another provider's model. `Agent`'s `resolveAgentModel`
resolves `model` aliases the same way, within the session's provider.

### Subagents and background work

Subagents run inside Pi's process, as in Claude Code: `in-process-subagent.ts` makes each a
session of its own through Pi's SDK. `PI_CLAUDE_CODE_SUBAGENT_MODE=subprocess` makes each a
`pi --mode json -p` instead. `subagent-env.ts` tells a subagent its place, from its
session's state (pass `ctx`, or it answers for the main conversation) or, in a process of
its own, from the environment: how deep it is
(`PI_CLAUDE_CODE_SUBAGENT_DEPTH`), whether its parent waits
(`..._SUBAGENT_BACKGROUND`), and the file its messages arrive in
(`..._SUBAGENT_INBOX`). `withheldTools` derives the tools it doesn't get from the
first two.

What Pi does for a session it starts itself has to be done here for an in-process one:

- **Trust.** `SettingsManager.create` trusts a project unless told otherwise, which started
  the MCP servers of any repository. `projectTrusted` carries the conversation's answer;
  without one the project isn't trusted.
- **Extensions (`subagent-extensions.ts`).** The user's own load as in a subagent process. This
  extension is left out of them, in whichever copy, and its subagent variant takes its
  place. The order matters: extensions add their sections to the system prompt in load
  order. With codemode's before the skills list instead of after it, a subagent shared
  nothing but the tools with the conversation. Pi keeps loaded modules for the next
  session in the same folder. A subagent runs beside the conversation, so it gets modules of
  its own (`loadIsolated`); otherwise its `session_shutdown` would clear state the
  conversation still uses. A later `/new` loads the modules again, as `/reload` does.
- Lazy imports go through `loadModule` (`src/load-module.ts`), one at a time. Pi's loader, jiti, hands
  out a module that is still loading, so two overlapping imports made about a quarter of starts
  fail with "Cannot read properties of undefined (reading 'isAbsolute')".
- **Shutdown.** `session.dispose()` doesn't tell extensions. `session_shutdown` is sent first,
  for at most five seconds, also when a subagent is stopped or stalls; without it every
  subagent left its MCP servers running until Pi ended.

What a subagent's first request shares with the conversation (codemode `only`, 12,000
characters of CLAUDE.md, files changed since the start; estimated with
`bench/prompt-cache.ts` from the requests as sent):

| Subagent | Before: read / stored | Now: read / stored |
| - | - | - |
| General-purpose | 533 / 14,360 | 14,413 / 488 |
| Custom, with a role | 533 / 14,388 | 14,413 / 516 |
| Explore | 533 / 13,979 | 9,802 / 485 |

A real launch confirmed that a subagent's 5-minute request reads what the conversation wrote
for an hour. `Explore` and `Plan` declare every tool and are refused the ones that write
(`refusedTools`), since taking tools away changes the request from its first bytes. In a
process of their own the tools are still taken away.

Rejected: giving subagents the conversation's copy of the git status. Claude Code reads it
when the subagent starts, and the copy goes stale. It now follows the shared block instead
(see [System prompt layout](#system-prompt-layout)), which saves the same.

- **Waiting (`background.ts`).** Pi's print and JSON modes dispose the session once
  its run settles, which stops all background work. An `agent_before_settle`
  handler, which Pi awaits, holds the run open instead; a notification sent
  meanwhile is queued as steering, so Pi continues the run with it. Cron jobs and
  wakeups fire during that wait (`sessionIdle`), although Pi doesn't count as idle.
  Subagents are JSON runs, so nested ones are waited for by the same code. In Pi's
  terminal and RPC mode the session lives on and a notification starts a turn.
- **Interim reports.** A background subagent that answers while only its own commands
  run on appends a `claude-code-subagent-interim` entry before it waits. The parent
  reads it from the JSON output and notifies Claude at once, then again if another
  answer follows.
- **Outcome.** Pi's JSON mode exits with 0 after a failed request, so `runPiSubagent`
  goes by the last assistant message's stop reason.
- **Stopping** aborts an in-process subagent's session. A subagent process gets SIGTERM; its Pi disposes its session and so
  stops its own children, which are in process groups of their own. SIGKILL follows
  after five seconds; sent first, it would orphan them.
- **Limits.** The Agent tool registers a subagent before it awaits anything, since
  calls in one message run at the same time and each must count.
- **Reports** go through `scanSubagentReport`, Claude Code's documented scan for text
  that imitates its own output.
- **Plan mode (`plan.ts`)** takes Claude Code's instructions from a capture run with
  `--permission-mode plan`, plan file path included. `guardPlanMode`, called from the
  `tool_call` hook, asks the user before another file is edited. The three tools are
  registered as hidden unless `ctx.hasUI`, and never offered to subagents. A capture
  holds their definitions because it passes `--permission-prompt-tool stdio`.

### Workflows

`workflow-script.ts` reads and runs a script, `workflow.ts` does what its calls ask for.

- **Availability.** Claude Code decides: captures get the user's `enableWorkflows`,
  `disableWorkflows` and `workflowSizeGuideline` (`claude-settings.ts`, part of the cache
  key), and `Workflow` is registered as hidden unless the captured tools include it.
- **Checking.** `meta` is read by a small literal parser, never evaluated. Node's own parser
  finds syntax errors; `export` is blanked out, so lines and columns stay those of the file.
- **Running.** The body runs in a `vm` context inside a worker thread: a loop that never
  yields can't block Pi, and stopping a run ends the worker. The context has no Node
  globals, `eval` is off, and values cross as JSON. That keeps scripts repeatable; it is no
  security boundary, which Claude's Bash tool wouldn't respect anyway.
- **Agents** go through `runPiSubagent`. With a `schema` the child gets a
  `StructuredOutput` tool (`structured-output.ts`): schema and answer pass through files, an
  accepted call ends the run, and a child about to end without one is reminded once.
  Agents with the same model, effort, type and schema wait for the first one's answer to
  begin, so they read its prompt cache instead of each paying for it.
- **Resuming.** Each call is known by its place in the script's structure (which
  `pipeline()` item, which stage), carried by `AsyncLocalStorage`, because the order in
  which stages finish differs from run to run. `journal.jsonl` holds the results.

- **Bundled workflows.** `deep-research` is Claude Code's own script. Claude Code saves the
  script of each workflow it starts, so it starts this one in an empty folder with every
  request answered by a local error; the saved script is read and its folder removed.
- **Stalls.** `runPiSubagent` watches the time from a turn's start to the end of the model's
  answer, never tool calls. A workflow starts a stalled agent again; other subagents fail.

### Goals

`claude-goal.ts` checks a goal in `agent_before_settle`, after the handler that waits for
background work, and queues what is missing as the next message. One capture of `/goal`
yields both the directive for Claude and the judge's instructions, since Claude Code asks for
a verdict once the recorder has answered the first request. The judge gets the conversation
as text: a request without tools can't repeat tool calls. The goal is kept in the session as
a `claude-code-goal` entry.

### Messages between sessions

`peers.ts` gives each Pi session an entry and an inbox file in `claude-code-sessions/` in
Pi's agent folder, which only the user may open, and reads the inbox once a second. Claude
is told who sent a message and that it approves nothing. Messages are limited in size and
rate, and a session that only answers others stops after 50 until its user types something.

### Files Claude has seen

`file-state.ts` keeps, for each file, its content hash and which lines Claude has seen,
from Read, Write and simple commands such as `cat` and `head`. Edit and Write follow Claude
Code's rules with it: up to Opus 4.6, Sonnet 4.5 and Haiku 4.5 a file must be read first;
newer models may edit one unread and are shown the lines around the edit. A file changed
since it was read can still be edited where the text matches, but not overwritten.

### Prompt capture

`src/claude-prompt.ts` reads Claude Code's system prompt and tool definitions
from the local `claude` for `claude-code` models:

- `captureClaudeCodePrompt` starts a server on `127.0.0.1` under a random path,
  points `claude -p` at it with `ANTHROPIC_BASE_URL` (cloud backends and extra
  body unset, settings sources off, deny rules on), records the first request
  and answers 400, so nothing reaches Anthropic. The model id is the provider's
  normalised (`claude-haiku-5.5` → `claude-haiku-5-5`), the folder is Pi's.
- `parseCapturedRequest` keeps the system blocks except the billing header,
  cuts the main prompt at a random marker passed with
  `--append-system-prompt-file`, drops `<total_tokens>`, keeps the
  `# Environment` system message and the tool definitions (all names go
  in `--tools`; only `Read`, `Edit`, `Write` and `Bash` are required). The user
  message, whose reminders carry the account's e-mail, is never read.
- `claudeCodeTools` returns only the tool definitions, from an on-disk cache under
  `~/.cache/pi-claude-code/prompts` when it can (opt out with
  `PI_CLAUDE_CODE_PROMPT_CACHE=0`). Its key is the Claude Code binary, the model,
  the platform and shell, the config folder and login (Claude Code words the Agent
  tool by the plan), and every `CLAUDE_CODE_*`, `BASH_*` and prompt caching variable
  except those Claude Code gives each of its sessions (`PER_SESSION_ENV`). The login
  comes from `claude auth status` and only goes into a hash; it is remembered for five
  minutes, so a session started that long after a new login has the new definitions.
  Folder, git state and date only appear in Claude Code's
  prompt, so new worktrees and days need no capture. An entry is captured again
  after a week, and a capture removes files nothing reads any more.
- `claude-mode.ts` reads them once per model and session, starting on model
  selection, and applies the current model's on every switch and turn. An
  `input` handler (and `before_agent_start`, for turns that bypass `input`)
  waits for it, best-effort, and `applyCapturedDefinitions` re-registers the
  tools with its definitions before the first request, so Pi's declarations
  carry Claude Code's text and the provider can send Pi's full tool list. A
  failed capture never refuses the turn (the provider then keeps Claude Code's
  own tool list) and is retried on the next turn.
- The same recorder (`captureClaudeCodeRequest`, `replayClaudeCodeRequest`)
  expands Claude Code's slash commands, formats `/code-review` findings and
  reads built-in output styles (see below). Nothing in this file changes
  another provider's requests.

### This extension's provider

When the current tools include them, the provider:

- launches Claude Code with `--tools` listing the active Claude Code tools,
  so Claude Code declares its own definitions of them. `--disable-slash-commands`
  is passed only when `Skill` is not among them, since it removes `Skill`;
- while the request keeps Claude Code's tool list (before the capture, see
  the next item), adds the ones Claude Code leaves out of its request
  (`Monitor` and `PushNotification` under
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`; `Workflow` unless it is turned on) in the relay,
  from Pi's definitions, at their sorted place (`addMissingClaudeTools`), so
  the list is the same every turn and the cache holds. Pi's full list already
  has them;
- when every declared Claude Code tool carries the captured definition (see
  [Prompt capture](#prompt-capture)), sends Pi's full tool list in
  `CLAUDE_CODE_EXTRA_BODY` with Claude Code's tools under their own names, so
  tools added later (`tool_search`, MCP servers) go in as native
  mid-conversation changes and the prompt cache holds. Before the capture,
  leaves `tools` out, so the request keeps Claude Code's tool list: its own
  tools plus Pi's other tools from the inert MCP server, with mid-conversation
  tool changes off;
- replays earlier calls to these tools under their own names, without the
  `mcp__pi__` prefix;
- writes permission deny rules (`Read(//**)` — covering `Read` and `Glob` —
  `Edit(//**)` — covering `Edit`, `Write` and `NotebookEdit` — `Grep(//**)`,
  `Bash(**)`, `Monitor(**)`, `WebFetch(domain:*)`) and a `PreToolUse` hook (matcher `*`) that denies
  every call into the worker's settings. The scoped rules keep the tools
  declared but deny every call, and they hold even if the hook cannot run,
  which Claude Code treats as non-blocking. Bare or `(*)` rules are avoided:
  they remove the tool from Claude Code's request (`Monitor(command:*)` does
  too). Tools without a scoped rule rely on the hook.

The model's call comes back to Pi exactly like a call to one of Pi's MCP tools,
and nothing is renamed in the relay.

### Smaller tool output

Opus 5.6 and Sonnet 5.6 can read more than a task needs. Anthropic documents it for
[Opus 5.6](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-6#keep-research-focused).
On these two, `claude-mode.ts` adds `LEAN_OUTPUT_SECTION` to the shared, cached part of
the system prompt. Besides printing less, it asks for small calls: codemode cuts long
output in the middle, and Claude then reads the missing part again. The limits themselves
stay as they are. Cutting output that Claude asked for only makes it ask again.

Measured with real requests (Opus 5.6, three tasks in this repository: fix four seeded
bugs, find six in a commit, answer ten questions about the code). Sums of the task
averages, without → with the note:

| Effort | Runs per task, each | Tokens processed | Output tokens | Cost at API prices |
| - | - | - | - | - |
| `high` | 3 | 806k → 537k (-33%) | 12.6k → 11.2k | $1.71 → $1.26 |
| `xhigh` | 2 | 1,578k → 977k (-38%) | 30.8k → 24.0k | $2.75 → $1.87 |
| `medium` | 3, with the note only | 395k | 8.0k | $0.98 |

Then two harder tasks at `high`, also with `Agent` and the plan and question tools
deferred, which takes the system prompt of an interactive session from 35.2k to 22.9k
characters: find 14 subtle bugs in a commit, and a session of five prompts (fix, feature,
questions, rename, audit). Averages per run:

| Task | Before (2 runs) | Note (2 runs) | Note and deferred tools (4 runs) |
| - | - | - | - |
| Review: tokens processed | 330k | 200k | 176k (-47%) |
| Review: cost at API prices | $0.77 | $0.55 | $0.47 |
| Session: tokens processed | 1,519k | 1,499k | 1,241k (-18%) |
| Session: cost at API prices | $1.39 | $1.33 | $1.15 |

Two other wordings gave no clear gain over this one (4 runs each): asking for fewer,
batched steps (159k and 1,258k), and a limit of 2,000 tokens per call instead of 5,000
(166k and 1,130k). Runs of the same variant differ by 20% to 70%, so differences this
small need many more of them.

Every run solved its task, so none of this can show a small loss of quality. Sessions of
hundreds of turns, other kinds of work and Sonnet 5.6 were not measured.

**Saving long output to a file** was built and left out. Claude Code does it for Bash output
over about 30,000 characters. Here any result over 10,000 characters went to a file, and
Claude got its start and end (3,000 characters), its size and the path. Replaying real
sessions had promised 16% to 33% fewer tokens on Opus 5.6, assuming that Claude reads 10% to
25% of the files again. Measured with the two harder tasks above (Opus 5.6, `high`, with the
note, 4 runs each), without → with it:

| Per run | Review | Session |
| - | - | - |
| Tokens processed | 162k → 215k (+33%) | 1,306k → 1,358k (+4%) |
| Turns | 5.5 → 8.5 | 19.8 → 25.0 |
| Characters of tool output | 74k → 66k | 161k → 135k |
| Cost at API prices | $0.46 → $0.48 | $1.22 → $1.19 |

Every run solved its task. 35 results were saved, and only one run opened such files, six
times. Instead Claude repeated its own command in smaller pieces, and so got most of the
output after all, over more turns. With the note, what it prints is mostly what it needs. Two
review runs each on Opus 5.5, which doesn't get the note, went the same way (174k → 261k).
Other sizes and sessions of hundreds of turns were not measured.

### Slow commands

Opus 5.6 runs long commands more often than earlier models. In three weeks of real sessions,
Bash commands and scripts of 15 seconds or more took 51% of its active time, against 10% with
Opus 5.5. Anthropic has [a reminder for this](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-6#slow-commands),
which cut the average time of its test tasks by about 15% at similar quality and slightly
higher cost. Claude Code 2.1.357 sends it on Opus 5.6 only, after a command of 15 seconds or
more and at most once a minute (checked against a local server with 5, 13, 15, 17 and 22
seconds, and with Opus 5.5, Sonnet 5.6 and Haiku 5.5). Here the `Bash` tool does the same
(`remindOfSlowCommand`), as a steering message: it goes out with the tool result, so it costs
no request, and the process and the cached conversation are kept. In those sessions it would
have been sent 333 times, for 0.4% of the cost at API prices. The time saved here was not measured.

### Compaction window

Claude Code compacts current 1M models near 400K tokens. Its workers can't do that here,
because Pi owns the conversation (`DISABLE_COMPACT`), and Pi compacts at the model's context
window minus `compaction.reserveTokens`: near 984K. `auto-compact.ts` therefore gives Pi
a smaller `contextWindow`. Nothing else in the extension limits a request by it, except the
length of the transcript a goal's judge reads.

- The size comes from `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, then Claude Code's settings files
  (managed, local, project, user; in each, the model's `modelSettings` entry before
  `autoCompactWindow`), then `auto`. `/autocompact` saves to the user file and registers the
  provider again, which makes Pi read the models anew, the session's current one included.
- The provider maps the models when Pi lists them. Pi's saved catalog keeps the real windows.
- A `reserveTokens` above Pi's default was chosen for the real window. It is added back, so
  Pi compacts at whichever point comes first; taken from 400K, it could leave no room at all.
- `contextWindow` under `modelOverrides` in Pi's `models.json` still wins.
- Opus 4.6 and Sonnet 4.6 keep their full window, as in Claude Code.

What it saves, estimated by replaying the recorded token counts of three weeks of real
sessions (a conversation is 45K tokens after compaction, one-hour cache writes, no extra
turns to read files again):

| Model | Requests | Tokens processed | Cost at API prices |
| - | - | - | - |
| Opus 5.6 | 685 | 222M → 121M (-46%) | $132 → $116 (-13%) |
| Opus 5.5 | 2,670 | 363M → 334M (-8%) | $303 → $294 (-3%) |

Reading 30K tokens again after each compaction takes the cost saving on Opus 5.6 to 11%.
A 300K window would have saved 56% of its tokens, and 12% to 16% of the cost. Sessions
that stay below 400K don't change. How well Claude continues from a summary was not measured.

Pi's terminal also compacts idle sessions, by [Claude Code's rules](https://code.claude.com/docs/en/settings-reference#idlecompaction):
200K tokens or more, 54 minutes after the last request, only with one-hour caching, and not
with `idleCompaction: false`. `cached-compaction.ts` starts it with a timer. It never
writes the conversation to the cache for this: when it can't be read, nothing is compacted.
Hosts that use Pi over RPC are left out, as in Claude Code; T3 Code also stops an idle Pi
after 30 minutes. Claude Code 2.1.357 was left alone for 65 minutes with default settings and a
local server: in the terminal it summarized a conversation of 321K tokens exactly 54 minutes
after the last request, and with `-p` and an open stdin it did nothing.

In `pi` with the real `claude` against a local server, the timer shortened, the summary of a
session of 365K tokens read 313,357 from the cache and wrote 630 (by `bench/prompt-cache.ts`),
and the next request came to 61K tokens instead of 365K. It is rare: of 25 breaks of over an hour in
178 real sessions, five came at 200K tokens or more, two of them outside T3 Code. Those two saved
about 0.6% of all cost, and summaries of sessions that nobody continued would have cost 0.2%.

### Compaction summary

Pi turns the conversation into text and sends that as a new prompt, so its summary request
reads nothing from the cache, and all of it is billed as a cache write (`none` is sent as
five minutes, see [Process reuse](#process-reuse)). `cached-compaction.ts` handles
`session_before_compact` and does what
[Claude Code does](https://code.claude.com/docs/en/prompt-caching): it repeats the session's
last request, which `stream.ts` remembers (`last-request.ts`), adds the messages since then
and asks for the summary in a last user message.

- The model, thinking level, tools and system prompt stay as they were in that request; any
  change would lose the cache. So tools can't be switched off either, and the instructions
  tell Claude not to call one.
- It runs with `disableContinuation`, like cache warming: on a one-shot process that never
  touches the session's warm one. Claude Code can't run Pi's tools, and nothing here does.
- Claude sees the whole conversation, also the part Pi keeps (`firstKeptEntryId`). The
  instructions quote where that part begins and ask not to repeat it. The format is Pi's own,
  so either kind of summary can follow the other, also in one session.
- Pi reads the file lists of an earlier compaction only from its own. The handler adds those of
  an extension's to what Pi prepared, so both kinds of summary keep them.
- `/tree` branch summaries are still Pi's: they cover a branch the last request may not hold.

Pi writes the summary itself when the handler returns nothing, which it does whenever:

- the context overflowed, or fewer than 12,000 tokens of the model's real window are left;
- this process sent no request of the session yet (after a resume), or the last one was for
  another model or wasn't cached;
- the branch no longer continues that request (`/tree`, a context edit, a compaction since);
- **the cache has probably expired**: its lifetime, less a minute, has passed since the last
  request or cache warming. Repeating the request would then write all of the conversation to
  the cache again, for up to twice the input price, and nothing would read it. Pi's prompt is
  much shorter, since it holds only what is replaced and cuts tool results to 2,000 characters;
- Pi's prompt costs less than reading everything from the cache, by both prices of the model.
  Cached tokens cost 1/25 of a cache write on Opus 5.6, so that is rare, but it happens when one
  very long recent prompt, which Pi keeps, makes up most of the context;
- Claude calls a tool, returns no text or runs out of output tokens, or the request fails.

`/debug` logs which of the two wrote a summary, and why.

Measured with real requests (Opus 5.6, `medium`, one session of three prompts on each side with
`CLAUDE_CODE_AUTO_COMPACT_WINDOW=100k`, compacted at 108K tokens in the middle of a turn):

| Summary | Cache read | Cache write | Output | Cost at API prices |
| - | - | - | - | - |
| Pi's | 3,668 | 62,575 | 1,554 | $0.345 |
| Cached | 107,915 | 1,027 | 1,040 | $0.051 |

A `/compact` with instructions, after one that was cancelled, read 108,226 tokens and wrote 630.
Each session then finished the turn it was in and answered from both the summary and the kept
messages. The 23 compactions recorded in real sessions sent prompts that cost $11.61. At their
size, reading the conversation from the cache instead comes to about $1.71, and none of them
would have cost more. The number of tokens processed doesn't go down: it goes up, since the
whole conversation is read. How the two kinds of summary compare in quality over long sessions was not measured.

### Old tool results after a break

After a break of over an hour the next request writes the whole conversation to the cache again.
Asking Anthropic to clear old tool results on that request (`clear_tool_uses_20250919`) was built
and left out. In 178 real sessions (7,718 requests, $758 at API prices with one-hour writes) this
happened 25 times, and all that was written then came to 3.6% of the cost.

| On the request after the break | Breaks it applies to | Saved | After reading again |
| - | - | - | - |
| Clear all but the last 5 results | 19 | 3.7% | 2.2% |
| Clear all but the last 20 | 14 | 2.4% | 1.5% |
| Clear all but the last 40K tokens | 14 | 2.4% | 1.6% |
| Clear what came before the last 2 prompts | 11 | 1.9% | 1.3% |
| Summarize from 200K tokens on | 5 | 1.6% | 1.4% |
| Summarize from 100K tokens on | 16 | 5.5% | 4.1% |

"Reading again" pays once for each result of which later calls or replies used two or more words
(paths, names, numbers) that were nowhere else in the conversation. With all but five cleared,
that happened after 15 of the 19 breaks, in 79 calls and replies, and by chance (another session's
results) in 30. The results used held 32% of the cleared tokens and were spread over the whole
history, so no rule for what to keep did much better. Anthropic can only clear from the start on;
clearing single results in the request itself would lose the signed thinking after them.

Claude Code 2.1.357 has code for clearing too, but sent all 304K tokens when a session three hours
old was resumed against a local server, with `-p` and in its terminal. What it does by default is
to compact idle sessions before the cache expires. Keeping the cache warm instead loses nothing,
but one refresh an hour for up to 1, 2 or 4 hours saved 0.5%, 0.5% and 0%: most sessions are
never continued, and Pi stops warming after 30 idle minutes on purpose.

### Session toggles, instructions & subagents

- `src/claude-session-options.ts` registers `/fast` and `/output-style`,
  persisted per session branch (`claude-code-options` entry) and re-hydrated on
  `session_start` / `session_tree`. Fast mode sets `speed: "fast"` +
  `fast-mode-2026-02-01`. Both commands need Claude Code mode, so they apply only
  to `claude-code` models (`fastModeSupported`); options persisted in a session
  simply do nothing while another provider's model is selected, since no hook
  touches its requests. Output styles load custom `.claude/output-styles/*.md`
  files or capture built-in style blocks on demand from the local `claude`.
- The advisor was removed: Claude Code deprecated it and turns it off on January 5,
  2027. `/advisor` and `PI_CLAUDE_CODE_ADVISOR` only say so, and workers run with
  `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1`, so an inherited setting can't turn on Claude
  Code's own. Older sessions still replay (`src/transcript.ts`): their native
  `server_tool_use` / `advisor_tool_result` blocks go to Claude Code, which leaves
  them out of its request; the "Advising using ..." status text, marked
  `advisor: true`, is never sent; and references to the undeclared tool are taken
  out of the saved first system message.
- `src/claude-md.ts` loads launch instruction files, subfolder `CLAUDE.md` /
  `.claude/` rules, lazy path-scoped `rules/` (`paths:` YAML frontmatter),
  a one-time email-free `# gitStatus` snapshot (`PI_CLAUDE_CODE_GIT_STATUS=0`
  disables it).
- `src/claude-tools/agents.ts` includes Claude Code's built-in agent types
  (`Explore`, `Plan`, `claude-code-guide`, `statusline-setup`, `web-fetch`),
  enforces `tools:` / `disallowedTools:` frontmatter via `--tools` /
  `--exclude-tools`, persists each subagent in a temporary Pi session JSONL
  file so `SendMessage` resumes structured history, and forks the parent
  branch (stripping any in-flight unanswered `toolCall`) for
  `subagent_type: "fork"`. See
  [Subagents and background work](#subagents-and-background-work).

### Claude Code's commands

`src/claude-commands.ts` registers `/code-review`, `/simplify`,
`/security-review`, `/init`, `/loop`, `/verify`, `/batch` and `/debug`,
and the `Skill` tool also resolves Claude Code's other built-in skills
advertised in `# Environment` (plus aliases `review` and `proactive`). Their prompts are Claude Code's and depend on its version, the model,
and for code-review the level and flags, so nothing is bundled:

- `captureClaudeCodeCommand` runs `claude -p "/code-review high --fix"`
  through `captureClaudeCodeRequest`, the recorder that
  `captureClaudeCodePrompt` also uses (local server, deny rules, answers 400).
  Claude Code expands the command, running its `!` shell lines (security-review
  runs `git status`, `git diff` and `git log`), and records the request.
  `commandSettings` allows those three git commands under `dontAsk` and drops
  the deny-everything hook and the deny rules on Bash, Read, Glob and Grep,
  which Claude Code also applies to the files a git command reads. Other tools
  stay denied, and since the recorder never answers, Claude Code calls none.
- `parseCapturedCommand` takes the first user message's text without
  Claude Code's `<system-reminder>` blocks (account e-mail, session details).
  It reads only the layout Claude Code is recorded to send (2.1.339 to
  2.1.357): each reminder is a text block of its own with one opening and one
  closing tag, and the command's blocks never start or end with one, though
  they may quote the tags inside (security-review's diff). `commandBlock`
  drops such a reminder block and refuses any block that mixes a reminder with
  other text, rather than guess where a reminder ends: a wrong guess would
  send the e-mail to the model or cut the command short. Only plain string
  checks run, since a block may hold a large diff. The parser skips requests
  without tools (Claude Code's side requests) and, for every command but
  code-review, requests without that command's `<command-name>` tag; for
  code-review the first request with tools is the review prompt itself.
  Claude Code sends an unknown command as the typed text, which counts as a
  failure. When one of a command's `!` lines fails (security-review's
  `git log origin/HEAD...` without an origin), the error names that line.
- The capture runs with `--effort` set to Pi's level, since code-review's prompt
  depends on it. The recorded request says which effort Claude Code would use (the
  typed level, if any), and the review runs at that one. `review-arguments.ts` keeps
  the last level and limit the user typed, in Pi's agent folder.
- `/code-review ultra` is refused before anything runs: `claude -p` would launch the
  cloud review and exit without its findings.
- `/debug` turns on `debug-log.ts`, this extension's log of the Pi session, and
  `debugPromptForPi` points Claude Code's prompt at it. The prompt names the log of the
  process that expanded it, which holds nothing of the session.
- Code-review runs as a subagent inside Claude Code, and so it does here
  (`src/claude-code-review.ts`): `runReviewSubagent` gives the expanded prompt
  to a Pi subagent (`runPiSubagent`, as the `Agent` tool uses) on the session's
  model and thinking level. Claude Code doesn't show the subagent's answer
  as it is: its own code turns a findings array into a numbered list, `[]` into
  "Code review found no issues.", and leaves other text (a `--fix` summary)
  alone, with no further model call. Only its stream-json result carries
  that format; the plain json result keeps the raw text. `formatCodeReview`
  therefore replays the command through `replayClaudeCodeRequest`: the
  recorder answers the review request with the subagent's text (streamed or
  not, as asked) and every other request with 400, and the result event is
  what the user sees. If that fails, the raw text is shown, and print mode always
  shows it, as `claude -p` does. In Pi's terminal the typed command starts the review
  in the background (`startBackgroundReview`), with the hidden message Claude Code
  keeps of such a command, and its raw findings arrive as a notification. In other
  hosts, or while a review runs there already, on this extension's
  provider with the `Skill` tool active, the typed command is a turn of its
  own, so hosts show the review as work and its findings as a normal reply
  (a custom message shows as a notice: Pi's terminal boxed, T3 Code collapsed;
  work done before a turn shows nowhere). The command sends a hidden
  `code-review` message holding `<command-name>/code-review</command-name>`
  and the arguments, which starts a turn (after a running one), and
  `src/command-reply.ts` answers that turn without calling Claude: first with
  a `Skill` call for code-review, which Pi runs as any tool (with its
  duration, under T3 Code's "Worked for", stopped with the turn), then, given
  its result, with the findings. The `Skill` tool runs a queued call with the
  user's own arguments (`queuedCommandCall`; Claude's calls stay limited) and
  keeps the formatted findings for that reply. Several queued prompts in one
  turn each get a call. A user message in the same turn leaves the reply to
  Claude, which sees the review in the tool's output. If another provider gets
  the turn, the prompt says the review didn't run (Pi's `context` hook) and the
  user is told. The prompt must not start with `/`: replayed into a Claude Code
  worker later, such a message isn't kept as text and the request stops
  matching Pi's history. Without the `Skill` tool, and in print or json mode,
  the command runs the review itself and posts a visible
  `code-review` custom message without a turn (print mode also writes it to
  stdout, since Pi prints only an assistant reply there). Through the `Skill` tool, Claude Code hands the main session
  `Skill "code-review" completed (forked execution).\n\nResult:\n` and the raw
  answer, and `forkedSkillResult` returns the same.
- The command sends the text as a user message inside a `<skill>` block, which
  Pi shows collapsed, as it does for `/skill:name`; the `context` hook takes the
  block off again before the request.
- For the `Skill` tool, `launchClaudeCodeSkill` has Claude Code load the skill itself:
  the recorder answers its first request with a `Skill` call, and the next request holds
  the tool result and the instructions, or Claude Code's refusal. That differs from a
  typed command's text, and follows the version's own rules on what Claude may start.
  `USER_ONLY_SKILLS` answers for the known ones without starting Claude Code. The
  instructions go in as a skill-instructions message, as for other skills. Claude
  chooses the arguments and a command's `!` lines may use them, so `skillArguments`
  lets through only what can't read as an option or a shell expansion, and leaves
  `--comment` (posting on the pull request) to the user. Commands refuse outside Claude
  Code mode, since the prompts call Claude Code's tools by name.
- `scheduled-prompt.ts` expands what a cron job or wakeup holds when it fires, so
  `/loop check it` enters the loop again. Commands Claude may not start, and unknown
  ones, stay text. The autonomous loop's instructions come from an expanded bare
  `/loop` (which includes `loop.md`): in full the first time and after a compaction or
  an edit, else as a short reminder.
- A typed command expands in the active primary folder (the worktree after
  EnterWorktree), as the `Skill` tool does. It doesn't use the running turn's
  abort signal, so stopping that turn doesn't drop it; in Pi's terminal it
  shows a `BorderedLoader` whose Escape cancels the expansion and stops Claude
  Code. Expanding can take minutes, so afterwards the handler checks that the
  session and Claude Code mode are unchanged before sending, and tells the
  user if not. `pi.sendUserMessage` doesn't wait for the run it starts, and
  print and JSON mode end the session when the command returns, so there the
  handler waits for that run to end.

### Exploring with Haiku

Having a Haiku `Explore` subagent do the broad reading was built and left out. Replaying recorded
sessions had promised 1.2 to 1.6 times lower cost. In real runs on four bugs and a search, all passed,
but a rule that suggested it was never followed (4 runs), and one that insisted on it saved nothing
(3 runs, $2.68 against $2.66). See [bench/quality](bench/quality/README.md#exploring-with-haiku-2026-12-25).

## Benchmarks

`bench/` measures what the extension costs. No script but `quality/run.ts` sends anything to
Anthropic, and none is part of the published package.

- `npx tsx bench/e2e.ts` runs an agent loop with the real, logged-in `claude`
  against a local fake upstream. It reports the time until each request leaves,
  and with `BODIES=file` writes the requests so two checkouts can be compared.
- `npx tsx bench/scale.ts` measures one more tool call in sessions of 50, 500 and 2,000 with
  the real `claude` and a local fake upstream: CPU, waiting time, processes and memory.
  `FRESH=7`, `IMAGE=1` and `STEER=1` mix in fresh processes, images and prompts.
- `npx tsx bench/start-size.ts [setup...]` measures a new session's first request by part, for
  the default, `full` and codemode setups, and what the cache reads after a tool is loaded
  (`LOAD=Skill`). It fails when the default starts with more than 13,000 characters.
- `npx tsx bench/quality/run.ts` compares two setups on real coding tasks with hidden checks.
  Its `run` command is the exception here: it sends real requests and uses your plan.
- `npx tsx bench/cpu.ts` measures CPU time in Pi's process and the replay data
  stored per turn, with a fake `claude`.
- `npx tsx bench/cache.ts` plays a working day (new worktrees, breaks of 2 to 112
  minutes on a simulated clock) with real `pi` and `claude`, and reports what
  Anthropic's prompt cache would read and write. `bench/prompt-cache.ts` models the
  cache by its documented rules; `bench/redirect.mjs`, preloaded into `pi`, sends
  the requests to the local model and refuses any other request to Anthropic. It
  reports to the benchmark when it loads, and without that report no prompt is run:
  the standalone `pi` binary would ignore the preload and send real requests.

- `npx tsx bench/parity.ts` answers `claude -p` and `pi -p` with the same scripted
  model and compares what each tells Claude, the effort it asks for and what it prints:
  subagents, background work, skills and typed commands. Run it after a Claude Code
  update. `BENCH_ROOT` set to an older checkout shows what changed.
- `npx tsx bench/parity-interactive.ts` drives Claude Code's terminal UI in tmux, with a
  configuration of its own, and Pi over RPC, and answers the dialogs of both. The scripted
  model and the comparison are shared (`bench/scripted-model.ts`).

`BENCH_ROOT=/path/to/checkout` runs any of them against another checkout.
