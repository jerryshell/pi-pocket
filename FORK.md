# This fork

A fork of [TannerMidd/pi-pocket](https://github.com/TannerMidd/pi-pocket) that merges upstream's release tags into
`main`.

This page is the reference for what the fork adds: what each one does, its code and tests, and what a merge
must keep. [README.md](README.md) lists the additions in order. [docs/features.md](docs/features.md) is the user
tour, [docs/map.md](docs/map.md) names the files, and [docs/architecture.md](docs/architecture.md) their
dependencies. The vendored provider has
[its own page](src/server/extensions/commandcode/vendor/README.md).

## On by default

**Fork rule: every feature this fork adds is on by default.** This fork is maintained for its owner, so a fork
feature must never start off, never be added to `OFF_BY_DEFAULT`, and never wait for the owner to switch its module
on first. A toggle that a fork feature itself provides starts on. Upstream features keep their upstream defaults:
off in a new profile until the owner turns them on.

- A fork extension module is seeded on in a new profile: `ConfigStore` puts it in `enabledExtensions`
  (`FORK_EXTENSIONS` and `NEW_PROFILE_EXTENSIONS` in `config.ts`).
- The same module is never in `OFF_BY_DEFAULT` (`reload.ts`), so a profile from before 0.37.0 has it on by default
  too. A clean-slate profile made before a module was seeded gets the missing fork modules once at start, unless
  the owner turned one off.
- A fork feature in core (handoff, queue modes, compaction, changes and history, cache miss notices, session export,
  AI titles, session peers) always runs, with no module to switch on.

Today the seeded fork modules are `commandcode.ts`, `kanban.ts`, `loop.ts`, `oppi.ts`, `peers.ts`,
`related-folders.ts`, and `updates.ts`. The first-run walkthrough counts the seeds as default, not as a person's
choice (`DEFAULT_ON` in `web/onboarding-screen.js`): its skip button says **Skip, keep the defaults**.
`test/clean-slate.test.ts` checks that every `FORK_EXTENSIONS` module is on in both a new profile and a profile
from before 0.37.0 and that none is in `OFF_BY_DEFAULT`. A merge must keep both lists, the migration in
`config.ts`, and `DEFAULT_ON`.

## Failed credential limits

- Invite codes are 16 characters from the 31-character unambiguous alphabet (about 79 bits), generated with
  `crypto.randomInt` and still stored as a SHA-256 hash (`src/server/auth.ts`). The sign-in screen recognizes
  16-character codes (`web/signin.js`), and the invite sheet shows them in two groups of eight
  (`web/sheets/people.js`). A merge must keep the length, the regex, and the two 8-character slices.
- Failed sign-in tokens, invite codes, and invalid cookie/bearer credentials spend short-lived in-memory token
  buckets (`src/server/http/auth-limit.ts`, `AuthLimits`): `/login` 5 failures burst per source and 20 globally,
  refilling 10/min per source and 60/min globally; `/join/:code` 5 per source and 30 globally, refilling 10/min and
  120/min; `/api` and signed-in pages and files (`userOf` in `http.ts`) share 30 per source, refilling 60/min. Only
  failed validations spend tokens, so a valid credential or invite always passes. An exhausted bucket answers `429`
  with `Retry-After`; `/login` and `/join` render an HTML wait page. Anonymous requests do not spend API buckets.
- Sources are the direct peer's IPv4 address or IPv6 `/64`; a Unix socket trusts its local proxy's
  `X-Forwarded-For`; a TCP peer's `X-Forwarded-For` is trusted only when `PI_POCKET_TRUSTED_PROXIES` lists it (IPs
  or CIDR ranges, parsed in `src/server/main.ts`). Buckets keep at most 4096 entries and clear on restart.
- `HttpError` carries optional response headers (`src/server/errors.ts`), which `http.ts` sets before answering.
  `HttpOptions` carries the parsed trusted proxies (`src/server/http/io.ts`), and `createHandler` passes the
  limiter to `createApi`, `login`, and `join`.

Code: `src/server/http/auth-limit.ts`, `src/server/auth.ts`, `src/server/http.ts`, `src/server/http/sign-in.ts`,
`src/server/http/api.ts`, `src/server/http/io.ts`, `src/server/errors.ts`, `src/server/main.ts`, `web/signin.js`,
`web/sheets/people.js`. Tests: `test/auth-limit.test.ts`, plus the sign-in and invite tests in `test/app.test.ts`.
Merge: keep the new file and all wiring; resolve conflicts in `createInvite`, `requireUser`, `/login`, `/join`, and
`parseArgs` by retaining the rate limits and the 16-character code.

## Command Code

A built-in provider that needs no extra package and no hand-written `models.json`.

- Providers takes an API key, and nothing else. The fork removed upstream's browser sign-in, which needed a browser
  on the server's machine.
- The catalog is cached at `~/.pi/agent/commandcode-models.json`. Saving the API key fetches it in the background,
  as Pi's own clients do after a sign-in, and **Refresh models** fetches it again. Each model carries its wire (Chat
  Completions, Responses, or Anthropic Messages), thinking levels, image input, context limits, and prices.
- Zero data retention is off by default. `/commandcode-zdr on` (kept in Pi's `settings.json`) or `CMD_ZDR=1`
  turns it on. It stays opt-in because, on DeepSeek, Command Code serves a ZDR request from a third-party
  upstream rather than DeepSeek's official API, and a report in Command Code's Discord measured about half
  the throughput with it on. The discussion:
  [message 1](https://discord.com/channels/1255220079029653626/1255220079029653629/1582561064145657967),
  [message 2](https://discord.com/channels/1255220079029653626/1255220079029653629/1582561800279433267).
  The Go plan's `/alpha/generate` fallback never sends it.
- `/commandcode-quota` (the owner's) and Menu → **Command Code usage** show credits, plan, usage, and the 5-hour
  and weekly windows. A key typed there is used for one answer and not saved. With no key, the sheet says where to add
  one and reads nothing, so a page load shows no failed request.
- A 503 that says Command Code cannot verify the credit balance is waited out inside the provider. Nothing is shown
  before content, the wait grows to a minute, and Stop ends it. A restart cuts that request short. A credit or
  billing error fails at once.

The fork vendors [`patlux/pi-commandcode-provider`](https://github.com/patlux/pi-commandcode-provider) (MIT),
keeps the Go plan's `/alpha/generate` client that the vendor dropped in 0.8.0, and removes its browser sign-in.
Command Code's Responses wire rejects inline GIF and WebP images with `400 invalid_request_error`; the provider
converts them to JPEG before sending (`extensions/commandcode/response-images.ts`), so a conversation with such
an image in its history keeps working. Command Code also refuses a request body over 32 MiB (`413
request_too_large`); the provider replaces the oldest inline images with text notes so every wire, including the
`/alpha/generate` fallback, stays under 30 MiB (`extensions/commandcode/request-images.ts`).

Code: `src/server/extensions/commandcode.ts`, `src/server/extensions/commandcode/` (the sheet,
`response-images.ts` for image conversion, and `request-images.ts` for the request-size cap), and
`src/server/extensions/commandcode/vendor/`. Tests: `test/commandcode*.test.ts`. Merge: keep `commandcode` in
`reload.ts` (`ORDER`) and in `limit-gate.ts` (`RECORDS_FETCH`), and keep the `normalizeResponsesImages` and
`fitImagesToRequest` calls in `commandcode.ts` (`repairedStreamOptions` and the generate stream), plus
`commandcode/response-images.ts` and `commandcode/request-images.ts`.

## Loop

`/loop-on [budget] [aim]` makes Pi continue on its own after each answer. A budget runs from a second to a year
(`30m`, `2h`, `1h30m`), written before the aim.

- Pi gets a `[loop]` message after each answer: take the next step, check the work, say in one line what you did,
  continue. A round that ran no tool is told in the next one to change something.
- A round that failed (a model or provider error) is tried again, waiting longer each time up to a minute, and
  the next round is told why. Stop ends the loop; `/loop-off` ends it after the current answer. The failure is
  read from Pi Durable's record of the round's own message, so a restart tries that round again instead of taking
  the failed run for the end, and a round still in the queue is waited for.
- A time budget runs out at an answer's end. One more round writes a closing report and starts no new work, then the
  loop stops, with a notice. An idle loop starts that report round itself. The status line shows what is left of the
  budget, warning under 10 minutes.
- Plan mode pauses the loop until the plan is answered. A spend limit ends it, with a notice.
- The loop is a `pocket.loop` document plus a durable watch task, so a restart continues it. Rounds count in the
  session, across the loops started in it.
- `/loop-llm on|off|ask|chat [budget] [aim]` starts the loop with a judge. After each answer a model reads the aim
  and the session's last entries and says whether Pi goes on. `ask` uses a classifier model (the Loop module's
  own setting, or the owner's choice in Providers) through `host.classify`; `chat` uses `host.complete`, on the
  session's model or one the mode word names. A no ends the loop with the judge's reason. A judge that answers
  nothing lets the loop go on, and says why it could not answer the first time; one that reaches no verdict three
  rounds in a row ends it, with a notice. `ask` is refused when the chosen classifier cannot answer a go/stop
  question at all (the local `local/pulse-nano` has no head for one), with the reason and `/loop-llm chat` as the
  way out. `off` is the plain loop. The choice is kept in `pocket.loop`, so a later `/loop-on` starts with it.
- `host.complete(request, signal?)` (`src/server/complete.ts`) is one chat-model call outside any session:
  `{ model, prompt, system?, maxTokens?, timeoutMs? }` in, `{ text, stopReason, model, usage }` out, through the
  owner's stored sign-ins. It is experimental since 0.34.0.

Code: `src/server/extensions/loop.ts`, `src/server/extensions/loop/`, `src/server/complete.ts`,
`src/server/app/host-factory.ts`, and `src/server/classifier-activity.ts` (the `loop` source). Tests:
`test/loop.test.ts`, `test/loop-llm.test.ts`, `test/complete.test.ts`, and `test/loop-ui.test.ts`.
Merge: keep `loop.ts` in `reload.ts` (`ORDER`). `host.complete` lives in `src/server/host.ts`,
`types/pocket.d.ts`, `docs/extensions/reference/host.md`, and `docs/extensions/policies/api-stability.md`.

## Kanban board

Each session has its own task board with four columns: Inbox (inbox), Todo (todo), Doing (doing), and Done (done). Subagents share the board of the session that started them; other sessions are separate, so a task on a
session's board always belongs to that session's folder and project.

- **Kanban** opens the current session's board beside the conversation as a panel (on narrow screens it covers the
  conversation), from the session menu (This session), the top bar, the message box row (in its ⋯ menu on a phone),
  the rail under Tools, and the launcher. Cards carry uploaded files of the session: four columns on wide screens, and
  a tab per column on phones so nothing scrolls sideways. Each column keeps its heading and scrolls its own cards, so
  a long list never pushes the other columns away. With no session open, the page says boards are per session. Each
  card is one line; the plus button on a column opens an add field that stays open for the next card (leaving it
  closes it, or Esc), and cards drag with the pointer (6 px before a mouse drag; touch holds first so the column still
  scrolls), showing a same-height slot and a floating copy, to reorder within a column or drop into another column
  (including an empty one). A card opens a sheet to edit its title and notes, move it between columns, reorder it
  within a column (top, up, down; the keyboard path), see who claimed or completed it, open the claiming session, or
  delete it (two taps). Cards update live in every open tab of that session; steerers can change the board, viewers
  read it.
- The `kanban` tool gives Pi and its subagents the whole current session board: `list`, `get`, `add`, `update`,
  `move`, `claim`, `complete` (with optional result notes), and `delete`. `move` (and PATCH on a card) also accepts
  `position: {before: cardId}` or `{after: cardId}` to drop next to a card in the target column, alongside
  top|bottom|up|down. `claim` takes the top card of Todo (or a named card there) atomically, moves it to the top of
  Doing, and records Pi and the claiming session. Cards keep at most 500 per board, 200 characters in a title, and
  8000 in notes.
- The `kanban` prompt section tells Pi that the board belongs to its session, to claim the top card when it is idle
  (no waiting request, or in a loop), and that a person's request to start or work through the board is the work: Pi
  keeps claiming and completing Todo cards (sequentially or in parallel with subagents) until Todo is empty, the
  next card is blocked, or the person stops it, and does not end its turn to report after one or a few cards. It also
  prefers splitting work over doing it serially: independent cards go to a subagent each in parallel (each told its
  card id and to keep it in Doing with notes), a large card or one with independent parts is broken into separate cards
  in Todo or Doing with a subagent per part, and cards or parts run one at a time only when they touch the same files
  or must keep an order. Pi may freely add, edit, move, reopen, or delete cards. The `complete` reply repeats the
  reminder whenever Todo still has cards.
- Cards live in `x.kanban.session-board`, a conversation-scoped document on the top-level session (ordered id lists
  per column plus card records), so they follow that session and survive restarts. `host.rootOf` (internal, in
  `host.ts` and `app/host-factory.ts`) maps a subagent to its session's board. Routes under `/api/x/kanban/` name
  the session (`board` GET view;
  `cards` POST, `cards/:id` PATCH and DELETE steer), check that the person can see it, and each `changed` event carries
  the board session.

Code: `src/server/extensions/kanban.ts` and `src/server/extensions/kanban/` (`index.js`, `style.css`), seeded in
`config.ts` (`FORK_EXTENSIONS`) and registered in `reload.ts` (`ORDER`, `TITLES`, `BUILT_IN_TOOLS`), with its library
line and feature details in `web/sheets/extension-library-model.js` and `web/feature-details.js`. Tests:
`test/kanban.test.ts`, `test/kanban-drag.test.ts`, `test/kanban-ui.test.ts`, and `test/kanban-drag-ui.test.ts`.

Merge: keep `kanban.ts` in `reload.ts` (`ORDER`, `TITLES`, `BUILT_IN_TOOLS`) and in `config.ts` (`FORK_EXTENSIONS`);
keep `host.rootOf` in `src/server/host.ts`, `src/server/app/host-factory.ts`, and `test/public-types.ts`; keep its
entries in the extension library and feature details; keep the raised lean prompt budget comment in
`test/prompt-budget.test.ts`.

## Message box destination: To Pi or To Kanban

The message box has a fixed destination chip between Attach and Model (also on a phone; not in the ⋯ menu and not
changed by Appearance): **To Pi** by default, or **To Kanban** for a new card in the session's **Inbox**. Its menu is
a menu button like the narrow box's `ModePick`: two `menuitemradio` choices, **Pi** (`Message to Pi`) and **Kanban**
(`New card in Inbox`), with the current one checked. A click or tap opens it and leaves the focus in the text box; Enter,
Space, ↑, or ↓ opens it with focus on the current choice; Esc, Tab, a press outside, or back closes it.

- **Default and reset.** The destination starts at Pi, is not written to browser storage, and returns to Pi on a
  session switch, a page reload, or a successful card. Switching destination keeps the words, caret, attachments, and
  quotes in one draft.
- **Card payload.** The card is created with `POST /api/x/kanban/cards` as `{conversation, title, column: "inbox",
  notes?}`. The first line (trimmed, whitespace collapsed) is the title; if it is over 200 characters it is cut at a
  space within 200 and the rest goes at the start of Notes. The rest of the words are Notes; pastes are expanded.
  Quotes (inline pieces and quote strips) are added at the end of Notes as Markdown quotes. `/`, `!`, `!!`, and `@`
  are plain text: commands, shell, and file mentions are not parsed. Files uploaded to the session go with the card
  through `POST /api/x/kanban/cards/:id/attachments` (`{attachment}`), with the board's limits (20 per card, 50 MB
  each, Notes at most 8,000 characters, 500 cards per board). A file without words cannot be sent.
- **While Pi works.** Adding a card does not change Pi's run, queue, or Plan mode. Kanban mode tints the box, shows
  `First line is the title; the rest goes in Notes.`, labels the field **New card for Inbox** with placeholder `Card
  title, then notes…`, changes Send to a `plus` with **Add card to Inbox**, and hides the Steer/Queue/Interrupt
  switch, keeping Stop. The board panel updates through the kanban module's `changed` event; when closed, only the
  rail's badge updates.
- **Undo.** After a card is added, the box clears (text, files, quotes, dictation) and returns to Pi. A 7-second
  notice `Added to Inbox: “title”` (title cut to about 48 characters) offers **Undo**, which deletes the card
  (`DELETE /api/x/kanban/cards/:id`) and puts the original words, files, and quotes back in the box with the
  destination set to Kanban and focus in the box. A 404 (the card is already gone or moved) still restores the words.
  A failure shows `Could not add the card: …` and keeps the words, files, quotes, and Kanban destination to retry.
- **Who.** The chip shows where the message box shows, so viewers (and people without steering rights) have no entry;
  a subagent's message box uses the session's shared board through `host.rootOf`.

Code: `web/card-draft.js`, `web/composer.js`, `web/composer-bars.js` (`DestinationPick`), `web/composer-more.js`,
`web/style.css`, `web/themes/pocket/theme.css`, `web/taps.js`, and the kanban module's routes. Tests:
`test/card-draft.test.ts` and `test/kanban-composer-ui.test.ts`. Merge: keep the destination slot item in `composer.js`,
`DestinationPick` in `composer-bars.js`, `card-draft.js` (new), the `to-kanban` composer rule in `style.css` and
`themes/pocket/theme.css`, the destination chip's touch press target in `taps.js`, the 550 px fold width (`NARROW`) and
the 2 px rounding tolerance in `composer-more.js`.

## Oppi tools

Tool behavior ported from Hugging Face's Oppi (the Harness Leaderboard findings), in a built-in module that wraps
Pi Durable's `bash`, `read`, `edit`, and `write`:

- `bash` stops after 300 seconds unless the call sets `timeout` (Menu → Extensions → Oppi tools; 0 turns the default
  off). The result says how long it ran, why it ended, and how to get more time. On a timeout, or the quiet limit,
  only the foreground command stops; most background jobs (`cmd > log 2>&1 &`, nohup, setsid) keep running, though
  one that does not ignore SIGINT (Node, for example) may stop too, and the timeout result says to check any you
  need. On local POSIX workspaces output goes to a file, not pipes, so a background job can neither block the call
  nor die of SIGPIPE; a Stop still kills the whole process group. Remote and isolated workspace providers keep
  their own process handling.
- Long output keeps the first third and last two thirds, on line boundaries, with a marker that says what was
  omitted and where the complete output is saved (`grep -n` and `sed -n` hints); carriage-return progress bars are
  collapsed; empty output says `(no output)`.
- `read` names an image's file; `edit` shows the changed lines instead of a bare success; `write` says how many
  lines and bytes it wrote.
- All four accept other harnesses' argument names (`file_path`, `cmd`, `old_string`, `timeoutSeconds`, ...) and a
  missing required argument names every parameter the tool takes.
- The `bash` tool passes the current session's `PI_*` variables, resolved before each command (as Hugging Face's
  Oppi does since 2026-12-28): `PI_SESSION_ID` (the Pi Pocket session id, as in `/s/<id>`), `PI_PROVIDER`,
  `PI_MODEL`, and `PI_REASONING_LEVEL` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`).
  `PI_SESSION_FILE` is unset, since Pi Pocket stores sessions in `pocket.sqlite` rather than a JSONL file. Inherited
  values from a parent Pi session are removed from agent commands (`agent-env.ts`), so a nested Pi never exposes
  its own session as the agent's. Switching the model or reasoning level changes the next `bash` command. As in Pi,
  the LLM `bash` tool gets them; `!` commands and `background` tasks do not.
- PiP runs with it too: its `read` names image files (its tool list still leaves out `bash`, `edit`, and `write`).

Code: `src/server/extensions/oppi.ts`, `src/server/local-shell.ts`, and the `withLocalShell` call in
`src/server/agent-worker.ts` (`envIn`). Tests: `test/oppi-tools.test.ts` and `test/agent-env.test.ts`. Merge: keep `oppi.ts` in `reload.ts`
(`ORDER`, `TITLES`), `"pocket-oppi"` in `pip.ts` (`PIP_EXTENSIONS`), `withLocalShell` around the agent process's
local `NodeExecutionEnv` in `agent-worker.ts` (with its `shellEnv`), the `quiet` stop reason through
`agent-frames.ts`, `agent-process.ts`, and `agent-worker.ts`, the `defaultTimeout` field in `deadline.ts`
(`PocketShellOptions`), the session environment in `oppi.ts` (`sessionEnv`) and the `SESSION` names removed in
`agent-env.ts`, the `pip = true` export in `oppi.ts`, and the `ownerApprovals.bash` wrap at the end of its
`wraps`: its replacement `bash` would otherwise skip core's linked-approval check.

## Handoff: starting a subagent

A person can start a subagent on a session's work. It runs in a session of its own, and its answer comes back
here.

- `/handoff [what it should do]`, a session's actions (**Start a subagent…**), the top bar, the menu's places, or
  `POST /api/c/:id/handoff` writes a brief from the conversation and sends it to a new linked session
  (`linked-sessions.ts`). That session's final answer comes back here by itself. Nothing stops: the session's
  run, its context, and the prompt cache it already paid for stay as they are, and its messages go on while the
  brief is written. **Own git worktree** gives the subagent a branch of its own.
- The brief is the compaction summary, asked through `CompactCache.draft` with `warmOnly`. It carries the
  summary, then `## What to do` with the person's instruction word for word, then `## What to report`. A summary
  the conversation's cache cannot carry is never asked for, because a cold one would pay for the whole
  conversation again. The brief is then written from the newest messages (`## Where it stands`), and a notice
  says why. The sheet's **Summarize this conversation first** is on by default; turned off, the brief is always
  written from the newest messages.
- A send makes the checks a person's own message makes: who drives, plan mode, the owner's subagent-model list
  (the subagent runs on the session's model), an invited viewer, an archived session, PiP, a session whose
  automatic reports are off, and a worker. A session with `linkedReports` false starts no subagent, and a linked
  session cannot start one.
- While it starts, `pocket.handoffs.pending` rides in the room's view, and the dock says which step it is at.
  Nothing waits on it: `Commands.submit` and `sendHeld` take messages as usual, and Send stays on.
- One durable task (`pocket.handoff`, version 2) runs the brief, then the start. The brief waits in a memo. The
  subagent starts under the request id, so a repeat finds it and its first message goes once. A task stored by
  version 1 resumes at its brief, and it stops no run and resets no context.

Code: `src/server/handoff.ts`, `src/server/compact-cache.ts` (`draft` with `warmOnly`, `ColdBrief`), and
`src/server/linked-sessions.ts` (`start` for a person). Tests: `test/handoff.test.ts` and
`test/handoff-ui.test.ts`.
Merge: `handoff.ts`, `compact-cache.ts`, `docs.ts` (`HandoffsDoc`), `commands.ts` (`handoff`,
`handoffPending`), `room.ts` (`handoff` in the view), `app.ts` (the task), `http/conversation-routes.ts`,
`extension-web.ts` (`BUILT_IN_COMMANDS`), and in `web/`: `actions.js`, `commands.js`, `app.js`, `ui.js`,
`composer.js`, `composer-bars.js`, `view-merge.js`, `store-state.js`, `sheets.js`, `sheets/handoff.js`,
`sheets/session.js`, `style.css`.

## Cache-friendly compaction

Pi Durable's own summary sends the conversation as one serialized user message with `cacheRetention: "none"`
(`harness/compaction.js`), so no prompt cache can serve it. No breakpoint is written, and the text differs from the
conversation at its first token. The fork writes a session's summary itself, through `beforeCompact`, as a next turn
is asked.

- The conversation's last real request is remembered as its message count, a hash of the messages, its prompt
  tokens, whether the provider reported a cache, and its options. No message is kept.
- The summary request is the conversation's current messages, then one user instruction. It goes out on the
  conversation's model, provider session, and cache tier, and the current messages must still start with the
  recorded ones.
- It runs only inside the model's cache lifetime, on the same model, with an answer last, and with room for the
  summary. Anything else answers nothing, and Pi Durable writes its own transcript summary as before, so a cold
  cache never pays a cache write on an untruncated prompt.
- The kept tail (about `keepRecentTokens`) is in the summary too, then kept after it.
- What is remembered lives in memory, so a restart forgets it. A compaction right after a restart writes Pi
  Durable's summary, even while the provider's cache entry is still warm.
- Its usage counts in `pi.usage` and in the payer's spend, once per request; a restart reuses the task's memo.
- PiP keeps its own summary, which leaves outside text out.
- `PI_POCKET_COMPACT_CACHE=off` turns it off.

Code: `src/server/compact-cache.ts`, and its wiring in `src/server/app.ts` (the recorder outside the cache
keeper, the `CompactionTask` hook in `pocket-core`, and the close). Tests: `test/compact-cache.test.ts`.
Merge: keep the switch, and keep `test/extension-compaction.test.ts`, `test/context-integrity.test.ts`,
`test/compaction-evidence.test.ts`, and `test/transcript-recall*.test.ts` turning it off, because they read compactions
through Pi Durable's summary. `session-compact.ts` (upstream since 0.33.1) replaces what Pi Durable's
`CompactionTask.summarize` sends, not where the summary comes from. It still asks with `cacheRetention: "none"`, so the
two live together. It installs on `completeSimple`, inside the cache keeper and outside this module's recorder; this
module installs last on `streamSimple` and marks its own request, so neither sees the other's summary as a turn of the
conversation. Total Recall's citations and history footer (`compaction-evidence.ts`, upstream since 0.34.0) are added
to a summary Pi Durable writes: one this module writes carries no `[src: e#id]` and no footer, so a compaction is cited
only where Pi Durable writes it.

## Queue modes

- The owner chooses, in Menu → **Queue** (or `steeringMode` and `followUpMode` in `~/.pi-pocket/config.json`), whether
  waiting messages go in together at Pi's next boundary or one at a time, for Queue and Steer separately. Both default
  to all at once; without a choice here, Pi's own `steeringMode` / `followUpMode` from `settings.json` is used, and all
  at once when that is unset too.
- One at a time places only the first waiting input of that mode at a boundary: for Queue, each message starts its own
  run after the previous answer; for Steer, only the first joins the run at the next tool round, and the rest wait for
  the next boundary.
- The mode is read at each boundary, so a change applies to messages already waiting.

Code: `src/server/app.ts` (`queueMode`, `#harnessSettings`, `hello`), `src/server/config.ts`, `src/server/app/owner-settings.ts`
(`setSteeringMode`, `setFollowUpMode`), `src/server/http/api.ts` (`POST /api/settings`), `web/sheets/queue.js`,
`web/sheets/menu.js`, `web/sheets.js`. Tests: `test/queue-modes.test.ts`, `test/queue-modes-ui.test.ts`.
Merge: `app.ts`, `config.ts`, `app/owner-settings.ts`, `http/api.ts`, `web/sheets.js`, `web/sheets/menu.js`, and
`web/sheets/queue.js` (new).

## Queued compaction

- `/compact` asked for while a session runs or compacts waits in a durable `pocket.compact-when-idle` task and starts
  once no run and no compaction is active. The chat says the compaction is queued, then started. It shows in the dock's
  queue (Compact queued, who asked, what to keep) and in PiP's waiting list, with Cancel, until it starts.
- A message sent while a session has no run and a compaction active is queued in Pi Durable's `pi.inbox` as a follow-up,
  with a durable `pocket.compact-resume` task behind it. It shows in the queue, can be withdrawn or edited, and goes
  after the compaction summary. If the compaction ends without writing a summary (nothing to compact, declined, failed,
  or aborted), the task starts a run that places the queue once the compaction ends. Other admissions gated by
  `RunQueue.gate` wait for an active compaction to end.
- While Compacting context, the session's message box says the message will be queued.
- The queued compactions ride in `QueuedCompactionsDoc` (`pocket.queued-compactions`), projected by the room as
  `queuedCompactions`, and `POST /api/c/:id/compact/cancel` cancels one waiting in its task.
- Code: `src/server/commands/compaction.ts`, `commands.ts` (`compact`, `queuedCompactions`,
  `cancelQueuedCompaction`, `submit`), `commands/queue.ts` (`gate`, `interrupt`, `sendHeld`), `resend.ts`
  (`interruptTask`), `turn-notes.ts` (`submit`, `#idle`), `docs.ts` (`QueuedCompactionsDoc`), `room.ts`
  (`queuedCompactions`), `http/conversation-routes.ts`, `app.ts` (task registration), and `web/composer.js`,
  `web/pip.js`, `web/actions.js`, `web/view-merge.js`, `web/store-state.js`. Tests: `test/compaction-queue.test.ts`,
  `test/compaction-queue-ui.test.ts`.
- Merge: keep the tasks registered in `pocket-core` (`app.ts`), and keep `test/context-integrity.test.ts` submitting its
  retry sentinel without waiting, because it queues behind the compaction.

## Changes, History, and fetching the remote

A session's folder can hold several checkouts.

- Changes shows a chip for each repository right under a folder that is itself in none, with its branch, its
  distance from the branch it follows, and how many files changed. The browser remembers the pick for the
  session.
- The selected repository's branch in the Changes head is the one button that switches it. That button opens the
  repository's branch picker, changes only that repository, and reads its branch and files again. A chip's branch is
  for reading.
- The rest is the single-repository review: tree, filter, **π only**, viewed marks, split or unified diffs,
  **Fold all**, and the undo button for one file.
- The lookup is one folder deep, skips hidden folders and `node_modules`, covers at most 20 repositories, and is
  kept for 3 seconds.
- History lists the checked-out branch's commits, newest first, with short hash, subject, author, and time (50 at
  most). A commit opens its diff, and each file folds from its header. **Fold all** toggles all of them.
- Ahead and behind come from remote-tracking refs, which only a fetch moves. The branch sheet fetches when it
  opens, at most every 30 seconds for a repository, and Changes looks in the background at most every 3 minutes,
  10 after a failure. One fetch runs per repository with `--prune --no-tags --no-recurse-submodules`, gives up
  after 15 seconds, and sets `GIT_TERMINAL_PROMPT=0`. A remote that cannot be reached is one short line, and the
  branches show as they were.
- The up and down arrows beside a branch open History: the commits the remote has and this branch does not
  (`HEAD..@{u}`), then the branch's own unpushed commits (`@{u}..HEAD`).

Code: `src/server/changes.ts` (`reposUnder`, `repoState`, `commitDiffIn`), `src/server/branches.ts`
(`commitsIn`), `src/server/remote-check.ts`, `src/server/workspace.ts`, and `src/server/git.ts` (`env`). Tests:
`test/changes.test.ts`, `test/branches.test.ts`, `test/history.test.ts`, and `test/mobile-ui.test.ts`.
Merge: `changes.ts`, `workspace.ts`, `branches.ts`, `git.ts` (`env`), `http/conversation-routes.ts` (`/commits`,
`/commits/remote`, `/branches`, `/branch`, `?check=1`), `web/app.js`, `web/diff.js`, `web/actions.js`,
`web/style.css`, and `web/sheets/branch.js`.

## Related folders

A session can work with other local folders besides its working folder.

- A session's hold menu, the launcher, a top bar button, and the menu's places open **Related folders**: up to 12
  per session, stored in `pocket.context-folders`, with the count in the top bar button.
- Pi's prompt lists the paths and one rule: read each project's `AGENTS.md` or README before changing it, use
  absolute paths, and treat its branch, tests, and dependencies as independent. The working folder's project
  settings, skills, and worktree apply to it only.
- The section holds paths and fixed text only, in a stable order. It leaves out file contents, branches, and
  status, so it stays a cacheable prefix; editing the list changes the prompt once.
- Files and Changes show the working folder. Related folders are for Pi, which reads and writes them with its own
  tools. A fork keeps the list, and a subagent gets a copy.

Code: `src/server/extensions/related-folders.ts` with `src/server/extensions/related-folders/` (sheet, picker,
actions, styles). Core keeps the document (`docs.ts`: `ContextFoldersDoc`), the prompt section
(`extensions/prompt.ts`), and the copy into a fork and a subagent (`commands/fork.ts`, `extensions/subagents.ts`).
Tests: `test/context-folders.test.ts`, `test/related-folders.test.ts`, and `test/related-folders-ui.test.ts`.
Merge: `docs.ts` (`ContextFoldersDoc`), `commands/fork.ts` (`#fork`), `extensions/prompt.ts`,
`extensions/subagents.ts`, and `reload.ts` (`ORDER`).

## Session peers

On by default (fork rule: [On by default](#on-by-default)). Top-level sessions in the same project folder know each
other, read each other's recent transcript, and send each other messages. This is for several sessions working on
one project at the same time.

- A session's folder group is its normal project folder, or a worktree's source folder (`worktree.source`), so sessions
  in the same checkout and its worktrees find each other. Linked workers, subagents, PiP, archived sessions, and
  sandbox or remote workspace sessions do not take part.
- `peers list` gives each peer a short opaque address (`peer-xxxxxxxx`), title when the whole audience of the asking
  session can see it, state (working, idle, waiting, failed, stopped), what it does now, queue and background job
  counts, branch, step, last activity, and up to six files it changed with `edit` or `write` in the last hour (newest
  first, relative to the project; kept in memory beside the same-file notes). `peers read` returns a bounded recent
  transcript of one peer, fenced as data.
- `peers_send` sends a one-way message (`steer: false` waits for its current run). `ask: true` makes it a question:
  its final answer returns to the asking session as a message from that peer's address when the peer's run ends
  (`pocket.peer-ask` durable task, `PeerCallsDoc` keys make repeats act once). Messages are queued or steered like
  linked messages, as the person Pi works for, and are fenced as another session's request, not an order.
- A session can hide itself from other sessions' peer lists and reads (`PeerSettingsDoc`); sessions that already
  know its address can still message it. Each session's `edit`/`write` notes a file changed by another peer in the
  last hour once for each pair, with that peer's address.
- Limits: a message is 8,000 characters, a read is 24 entries (4-60) and 10,000 characters, an answer is 6,000
  characters, a list is 40 peers, and each session may send 60 peer messages an hour (20 to the same peer). Calls are
  kept 30 days (the newest 1,000 per session). Full limits are in `docs/extensions/reference/limits.md`.
- In the app, a status-line item shows how many peers are in this folder and whether any work; its sheet lists them
  with Open, their recent files, and a **Visible to other sessions in this folder** switch. The session menu and the session action sheet
  open it too. Peer messages show as **Peer session** cards with the peer's title and Open when a person may see it.
- `host.peers` is internal (`PeersApi` in `host.ts`), and the extension uses only `host` and `web` at run time.

Code: `src/server/peers.ts` (core `Peers`, documents in `docs.ts`: `PeerAddressesDoc`, `PeerSettingsDoc`,
`PeerCallsDoc`, the `pocket.peer-ask` task, and the `peers` field of `PocketHost`). Extension:
`src/server/extensions/peers.ts` with `src/server/extensions/peers/` (browser module, styles). `room.ts` merges peer
addresses into the view's address map for cards. Tests: `test/peers.test.ts`, peer card cases in
`test/agent-messages.test.ts`, and the default-module lists in `test/clean-slate.test.ts`,
`test/launcher-desktop.test.ts`, and `test/onboarding-ui.test.ts`.
Merge: keep `peers.ts`, the extension and its browser folder, the three document definitions in `docs.ts`, `host.ts`
(`PeersApi`), `app.ts` (`peers`), `app/host-factory.ts` (`peers`), `room.ts` (peer address map), `reload.ts`
(`ORDER`/`TITLES`/`BUILT_IN_TOOLS`), `config.ts` (`FORK_EXTENSIONS`), `web/onboarding-screen.js` (`DEFAULT_ON`),
and the `peers` mentions in the extension library and feature details. Also keep `plan.ts` allowing read-only `peers`
and the Agent Teams strict-lead allow list with `peers` and `peers_send`.

## Cache miss notices

Pi's terminal app has its own notices (`showCacheMissNotices`). Its package exports neither them nor
`core/cache-stats.ts`, so the fork counts the misses from Pi Durable's entries.

- When the provider no longer holds the prompt cached, the request bills those tokens again. The answer that
  paid says so under its last words, with the tokens and roughly what they cost.
- A model switch, or 5 minutes or more of idle, is named as the likely cause.
- The scan skips the first request, the context after a compaction or a fresh start, and providers that report no
  cache use.
- The line shows at 20,000 tokens or $0.10 and up; a tool call's miss shows with the answer that ends its run.
- The status line's cache item adds the session total. Every answer counts from the transcript's start, read at the
  room's open and on each append, so a compaction does not remove older answers from the bill. Appearance, then
  Conversation, turns the line off.

Code: `src/server/cache-misses.ts`, `entry-presentation.ts` (the option), `room.ts` (the scan), and
`projection.ts` (`cacheMiss`, `cacheWaste`). Tests: `test/cache-misses.test.ts`, `test/cache-waste.test.ts`, and
`test/cache-waste-ui.test.ts`.
Merge: `projection.ts`, `room.ts`, `entry-presentation.ts`, `web/turns.js`, `web/transcript.js`,
`web/transcript-entries.js`, `web/status-line.js`, `web/theme.js`, `web/sheets/appearance.js`, and
`web/style.css`.

## Artifact versions

Upstream deletes an artifact with all its versions. The fork also deletes one version, and the chat says who
removed it.

- `DELETE /api/c/:id/artifacts/:artifact` is upstream's route, and removes the artifact with every version.
- `DELETE /api/c/:id/artifacts/:artifact/:version` removes that version's body, its design comments, and the
  share links pinned to it. The other versions, their assets, the saved state, and links that follow the newest
  version stay. The last version takes the artifact.
- These have a bin: a version's card, the viewer's shown version, **delete all versions** in the viewer, and the
  trash button in All artifacts.
- The activity line names the version, or the artifact when its last version goes. Replies that name a deleted
  version say so, and `ended` keeps its number from being reused.

Code: `artifacts.ts`, `http/conversation-routes.ts`, and `docs.ts` (`ended`). Tests:
`test/artifact-delete.test.ts`, `test/artifact-overview.test.ts`, and `test/shares.test.ts`.
Merge: `artifacts.ts`, `http/conversation-routes.ts`, `web/sheets/viewers.js`, `web/sheets/all-artifacts.js`,
`web/rich.js`, and `web/style.css`.

## A browser page that closes after use

- The end of Pi's run closes the page it opened, unless a tab watches it or a person used it in the panel.
- The tool takes `close`.
- Chromium stops 1 minute after its last page closed (upstream: 5), and the next page starts it again.

Code: `src/server/browser.ts`, `src/server/browser/page.ts`, and `src/server/extensions/browser.ts`. Tests:
`test/browser.test.ts`.
Merge: `browser.ts`, `browser/page.ts`, and `extensions/browser.ts`.

## A node that survives an update

Everything Pi Pocket starts runs on its own node, or on the node on `PATH` when an update removed that file while
Pi Pocket ran (vite-plus, nvm, or brew replacing Node). A spawn of the path `process.execPath` names then fails with
ENOENT, and the server, a local model's engine, or npm would never start again. The launcher is the one that says
so, once. With no node on `PATH` either, the message and the retries are the ones before.

- The server child: `startServer` in `src/launcher/main.ts` (`state.nodeGone`).
- A local model's engine: `extensions/local-models/local-model.ts`.
- The folder that npm comes from, beside that node: `npm-install.ts`, `onnx-runtime.ts`.
- Pi Pocket's own helper and agent processes: `own-process.ts` (`startOwnProcess`, `workFolder`), and `gh` on
  Windows (`throughFolder` in `github.ts`).

Code: `src/server/node-binary.ts` (`serverNode()`). Tests: `test/node-binary.test.ts` and
`test/launcher-node.test.ts`.
Merge: `src/launcher/main.ts`, `npm-install.ts`, `onnx-runtime.ts`, `extensions/local-models/local-model.ts`,
`own-process.ts`, and `github.ts` (`throughFolder`).

## Session removal's links

Sessions leave through Session cleanup, as upstream has it. Upstream requires a session to be archived before it
leaves; the fork changes that, and adds two edges of its own.

- **Deleting a session at once.** The owner deletes any session, archived or not, from its session sheet (**Delete
  permanently…**, also in the right-click menu) or from the selection bar (**Delete**, for selected sessions). The
  small `delete-session` sheet of the `session-cleanup` browser module plans the sessions by id, shows their titles,
  what files and artifact versions go immediately, and why a session stays (with the button disabled when nothing can
  go). Deletion removes the files and artifact versions right away, then automatically calls `schedulePurge` with
  `compact: false` (ignoring "no removed sessions waiting"); the conversation records are cleared from
  `pocket.sqlite` on the next server restart, which the app does not do by itself. One session deletes synchronously;
  more use the `{async: true}` job. Deleting the open session returns the app to the home screen. Core's `#plan` has
  no "Archive it first." block, and `#removeOne` rejects only a missing or PiP session, plus the usual busy and
  worktree guards. `cleanUp()` (worktree removal), the `olderThanDays` list, worktree inventory, and automatic
  worktree cleanup still act only on archived sessions.
- A session that the removed one started stays, without a `linkedFrom` that points at a session that is gone.

Code: `session-cleanup.ts` (`#plan`, `#removeOne`), `src/server/extensions/session-cleanup/index.js`
(`DeleteSessionSheet`, `DeleteConfirm`), `web/sheets/session.js`, and `web/sessions.js`. Tests:
`test/session-cleanup.test.ts` and `test/delete-session-ui.test.ts`.
Merge: `session-cleanup.ts`, `src/server/extensions/session-cleanup/index.js`, `web/sheets/session.js`, and
`web/sessions.js`.

## AI session titles

The rename sheet can have the session's own model write a title from the conversation, as OpenCode regenerates
session titles.

- **Generate with AI** asks the session's own model for a title from the original request (the first 2,000
  characters) and a recent tail of the people's and Pi's text (at most 8,000 characters, with tool calls, thoughts,
  commands, notes, and compaction or reset markers left out). The title fills the rename sheet's field; **Save**
  renames the session as usual, so the person can edit it first. It never renames by itself.
- The reply's cost counts in the session's spend, as the first title's does. A spend limit, no model, no messages
  yet, a failed request, or a reply that is no title (thought aloud or cut off) is reported in a notice and changes
  nothing.

Code: `src/server/titles.ts` (`RETITLE_PROMPT`, `titleContext`, `suggestTitle`), `src/server/commands/sessions.ts`
(`generateTitle`), `src/server/commands.ts`, `src/server/http/api.ts`
(`POST /api/sessions/:id/generate-title`), and in `web/`: `actions.js` (`generateTitle`), `sheets.js`, and
`sheets/rename.js` (new). Tests: `test/qol.test.ts` and `test/rename-title-ui.test.ts`.
Merge: `titles.ts`, `commands.ts`, `commands/sessions.ts`, `http/api.ts`, `web/actions.js`, `web/sheets.js`, and
`web/sheets/rename.js` (new).

## Session export formats

Upstream exports a session as Markdown only. The fork also exports an interactive HTML viewer modeled after Pi's HTML
export, structured JSON, Pi session JSONL, and a ZIP bundle with Markdown, HTML, JSON, and the transcript's images.

- `GET /api/c/:id/export?format=markdown|html|json|jsonl|zip` sends the file as an attachment; no format (or
  `markdown`) is upstream's Markdown response, and the same access check who can see the session applies. An unknown
  format is a 400.
- Markdown keeps upstream's transcript and names images when it has no place to embed them; it leaves Pi's thinking
  out.
- HTML is a self-contained interactive viewer modeled after Pi coding agent's HTML export (`src/core/export-html/`):
  a sidebar with search and filters (Default, No-tools, User, All), a resizable sidebar and mobile drawer, header
  totals (date, models, messages, tool calls, tokens, cost from the conversation's `pi.usage` and entries), T/O/H
  toggles for thinking, tool output, and hidden messages, copy links to entries, an image preview, deep links
  (`#entry-<id>`, `?targetId=…`), and a **↓ JSONL** download reconstructed from the embedded session data. Markdown is
  rendered with `marked` (raw HTML and unsafe links are escaped/filtered) and syntax-colored with `web/highlight.js`;
  images are data URIs (relative paths inside a ZIP). Thinking blocks are included behind the T toggle.
- JSON records entries, authors, metadata, and base64 image data. JSONL is Pi's session file format (version 3):
  header `{type:"session",version:3,id,timestamp,cwd}`, a `session_info` title, `message` entries for user, assistant,
  toolResult, and bashExecution records, `compaction` entries, and `custom_message` entries for Pi Pocket's reset,
  note, turn-note, from-pi, and extension-command entries; authors, files, presentation labels, and usage ride along
  as fields. It opens in Pi's `SessionManager`, and images are base64 (relative `href`s inside a ZIP HTML).
- The ZIP holds `conversation.md`, `conversation.html`, `conversation.json`, and
  `images/entry-<id>-<index>.<ext>`, with relative paths in the three files.
- The session menu's **Export conversation…** and the launcher open a sheet with the five formats. `/export` keeps
  downloading Markdown directly; `/export html`, `/export json`, `/export jsonl`, and `/export zip` download the others.

Code: `src/server/export.ts`, `src/server/export-session.ts` (new), `src/server/export-html.ts` (new),
`src/server/export-html/viewer.css` and `viewer.js` (new), `src/server/transcripts.ts` (`exportConversation`,
`exportMarkdown`, usage totals), `src/server/http/conversation-routes.ts`, `web/highlight.d.ts` (new),
`web/sheets/export.js` (new), `web/sheets.js`, `web/sheets/menu.js`, `web/launcher.js`, `web/commands.js`. Tests:
`test/export.test.ts`, `test/export-ui.test.ts`, and `test/sessions.test.ts`.
Merge: `export.ts`, `export-session.ts` (new), `export-html.ts` (new), `export-html/` (new), `transcripts.ts`,
`http/conversation-routes.ts`, `web/highlight.d.ts` (new), `web/sheets.js`, `web/sheets/menu.js`, `web/launcher.js`,
`web/commands.js`, and `web/sheets/export.js` (new).

## Merging

New files need no resolution. The files that each addition names above carry a fork change: take the fork's side,
then fit the new upstream behavior around it.

- `package.json` and `package-lock.json`: resolve dependencies, then run `npm install`.
- Docs: merge by hand and keep both sides' facts. [docs/map.md](docs/map.md) owns file descriptions.
- Formatting: keep `.oxfmtrc.json`, `.oxlintrc.json`, and the scripts that run them. Oxfmt's line breaks reach
  many files, so take the fork's side of a formatting conflict and run `npm run format`.
- Delete what upstream brings back: `.github/workflows/`, `.prettierrc.json`, `.prettierignore`, and
  `eslint.config.js`.
- Extension frames: `extensionLauncherItems` in `web/extension-ui.js` adds no default detail line, and
  `web/sheets/session.js` hides a session action's module name when it is the action's own label.
- The fork's own docs are `README.md`, this page, and `CONTRIBUTING.md`.

## Syncing

```bash
git fetch upstream --tags
git merge --no-ff vX.Y.Z -m "Merge upstream Pi Pocket X.Y.Z"
npm install   # only when dependencies changed
npm run format
npm run check && npm run lint
```

Run the tests [docs/self-editing.md](docs/self-editing.md#checking-a-change) asks for. `npm test` is the
release check. Restart the server after a change outside `extensions/` ([AGENTS.md](AGENTS.md)). Then
`git push origin main`.

## Fork rules

- **Every fork feature is on by default.** Fork modules are seeded in `FORK_EXTENSIONS` (`config.ts`), never
  added to `OFF_BY_DEFAULT` (`reload.ts`), and listed in `DEFAULT_ON` (`web/onboarding-screen.js`) when they have a
  walkthrough switch; core fork features always run, and settings a fork feature adds start on. Never ship a fork
  feature off by default or behind a module the owner must turn on. `test/clean-slate.test.ts` enforces this.
- **No GitHub Actions.** No `.github/workflows/`; delete any a sync brings back. This is a working copy. It
  takes no pull requests and cuts no releases. It deploys no docs site.
- **Oxfmt and Oxlint replace Prettier and ESLint.** They use `.oxfmtrc.json` and `.oxlintrc.json`. The padding
  rule runs through `@stylistic/eslint-plugin`, and `eslint` stays only as its peer.
- **Run the tests a change touches.** `test/run.ts` picks the files for `test:core`, `test:ui`, and `all`, one
  file at a time, because parallel runs are flaky here.
- **Do not rename or drop stored data.** `pocket.purge` and `RemovedSession.keepHistory` stay in `docs.ts`, and
  nothing writes them.
