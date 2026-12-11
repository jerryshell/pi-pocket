# Pi Pocket (fork)

A fork of [TannerMidd/pi-pocket](https://github.com/TannerMidd/pi-pocket) that merges upstream's release tags into
`main` and keeps the additions below.

This page is the reference for those additions: what each does, its code and tests, and what a merge must
keep. [README.md](README.md) is the one-line list. [docs/features.md](docs/features.md) is the user tour.
[docs/map.md](docs/map.md) describes files, [docs/architecture.md](docs/architecture.md) describes
dependencies, and
[src/server/extensions/commandcode/vendor/README.md](src/server/extensions/commandcode/vendor/README.md)
describes the vendored provider.

## Additions

### Command Code

A built-in provider that needs no extra package and no hand-written `models.json`.

- Open Menu, then Providers, and paste an API key. There is no other sign-in: the fork removed the browser flow,
  which needed a browser on the server's machine.
- Pi Pocket caches Command Code's catalog at `~/.pi/agent/commandcode-models.json` and refreshes it with
  **Refresh models**. Each model carries its wire (Chat Completions, Responses, or Anthropic Messages), thinking
  levels, image input, context limits, and prices.
- Zero data retention is on by default (`x-cmd-zdr: 1`). `/commandcode-zdr off` (kept in Pi's `settings.json`)
  or `CMD_ZDR=0` turns it off. The Go plan's `/alpha/generate` fallback never sends it.
- `/commandcode-quota` (the owner's) shows credits, plan, usage, and the 5-hour and weekly windows.
  **Command Code usage** in the Menu opens a sheet with the same numbers. Pi Pocket reads a key typed
  there for one answer and does not save it.
- A 503 that says Command Code could not verify the credit balance is waited out inside the provider: nothing
  before content is shown, it asks again with a longer wait between tries (a minute at most), and Stop ends the
  wait. A restart cuts that request short; the next one waits again. A real credit or billing error fails at
  once.

The fork vendors it from [`patlux/pi-commandcode-provider`](https://github.com/patlux/pi-commandcode-provider)
(MIT). The Go plan needs the `/alpha/generate` client that `patlux/pi-commandcode-provider` dropped in 0.8.0.
The fork also drops the provider's browser sign-in, so Providers takes an API key and nothing else.
[The provider page](src/server/extensions/commandcode/vendor/README.md) says what the fork copies, what it
adapts, and what a sync keeps.

Code: `src/server/extensions/commandcode.ts`, `src/server/extensions/commandcode/vendor/` (the vendor) and
`src/server/extensions/commandcode/` (the sheet); `commandcode` in `limit-gate.ts` (`RECORDS_FETCH`) and
`reload.ts` (`ORDER`). Tests: `test/commandcode*.test.ts`, the credit wait in `test/commandcode.test.ts`.

### Loop

`/loop-on [budget] [aim]` makes Pi continue on its own. A budget runs from a second to a year (`30m`, `2h`,
`1h30m`), written before the aim.

- After each answer Pi gets a `[loop]` message: take the next step, check the work, say in one line what you
  did, continue. A round that ran no tool earns a word in the next round that it must change something.
- A round that failed (a model or provider error) is tried again, waiting longer each time up to a minute, and
  the next round is told why. Stop ends the loop; `/loop-off` ends it after the current answer. The failure is
  read from Pi Durable's record of the round's own message, so a restart still tries that round instead of taking
  the failed run for the loop's end, and a round still waiting in the queue is waited for.
- A time budget runs out at an answer's end: one more round writes a closing report and starts no new work,
  then the loop stops, with a notice. An idle loop starts that report round itself. The status line shows
  what is left of the budget, warning under 10 minutes.
- Plan mode pauses the loop until the plan is answered. A spend limit ends it, with a notice.
- The loop is a `pocket.loop` document plus a durable watch task, so a restart continues it. Rounds
  count in the session, across the loops started in it.
- The status line shows **∞ loop**, with the round and the budget left once they exist. Its sheet shows the
  aim and the budget first, then **Stop the loop**, with how the loop works and ends below.
- `/loop-llm on|off|ask|chat [budget] [aim]` starts the loop with a judge: after each answer a model reads
  the aim and the session's last entries and says whether Pi goes on. `ask` uses a classifier model (the
  Loop module's own setting, or the owner's choice in Providers) through `host.classify`; `chat` uses
  `host.complete` (the session's model, or one the mode word names). A no ends the loop with the judge's
  reason; a judge that answers nothing lets it go on, saying why it could not answer the first time, and one
  that reaches no verdict 3 rounds in a row ends it, with a notice. `ask` is refused when the chosen classifier
  cannot answer this question at all (the local `local/pulse-nano` has no head for a go/stop verdict), with
  the reason and `/loop-llm chat` as the way out, rather than every round failing silently. `off` is the plain
  loop. The choice is kept in `pocket.loop`, so a later `/loop-on` starts with it.
- `host.complete(request, signal?)` (`src/server/complete.ts`) is one chat-model call outside any session:
  `{ model, prompt, system?, maxTokens?, timeoutMs? }` in, `{ text, stopReason, model, usage }` out, through
  the owner's stored sign-ins. Experimental, since 0.34.0, in `src/server/host.ts`, `types/pocket.d.ts`,
  `docs/extensions/reference/host.md`, and `docs/extensions/policies/api-stability.md`.

Code: `src/server/extensions/loop.ts` and `src/server/extensions/loop/`, with `loop.ts` in `reload.ts`
(`ORDER`); `src/server/complete.ts` and `src/server/app/host-factory.ts` for `host.complete`;
`src/server/classifier-activity.ts` (the `loop` source). Tests: `test/loop.test.ts`,
`test/loop-llm.test.ts`, `test/complete.test.ts`, and `test/loop-ui.test.ts`.

### Starting a subagent

A person can start a subagent on a session's work. It runs in a session of its own, and its answer comes back here.

- `/handoff [what it should do]`, a session's actions (**Start a subagent…**), the top bar (always, for a session), the
  menu's places, or `POST /api/c/:id/handoff` writes a brief from the conversation and sends it to a new linked session
  (`linked-sessions.ts`). That session's final answer comes back here by itself, as a team worker's does. Nothing stops.
  The session's run, its context, and the prompt cache it already paid for stay as they are, and its messages go on
  while the brief is written. **Own git worktree** gives the subagent a branch of its own.
- The brief is the compaction summary, asked through `CompactCache.draft` with `warmOnly`. It carries the summary, then
  `## What to do` with the person's instruction word for word, then `## What to report`, which asks for the answer first
  and the evidence after it. A summary that the conversation's cache cannot carry is never asked for, because a cold one
  would pay for the whole conversation again. The brief is then written here from the newest messages
  (`## Where it stands`), and a notice says why. The sheet's **Summarize this conversation first** is on by default.
  Turned off, the brief is always written from the newest messages.
- A send makes the checks a person's own message makes: who drives, plan mode, the owner's subagent-model list (the
  subagent runs on the session's model), an invited viewer, an archived session, PiP, a session whose automatic reports
  are off, and a worker. A session with `linkedReports` false takes no report, so it starts no subagent, and a linked
  session cannot start one.
- While it starts, `pocket.handoffs.pending` rides in the room's view, and the dock says which step it is at, writing the
  brief or starting it. Nothing waits on it. `Commands.submit` and `sendHeld` take messages as usual, and the message
  box's Send stays on.
- One durable task (`pocket.handoff`, version 2) runs the brief, then the start. The brief waits in a memo. The subagent
  starts under the request id, so a repeat finds it and its first message goes once. One that cannot start ends the task,
  and the person is told why. A task stored by version 1 resumes at its brief, and it stops no run and resets no context.
- The brief's source is capped at 60,000 characters, about 15k tokens, because a subagent needs the goal, the
  constraints, and the recent work rather than a whole session. A brief written here carries about 12,000 characters of
  the newest messages, one message at 4,000 at most.

Code: `src/server/handoff.ts` (the task and `Commands.handoff`), `compact-cache.ts` (`draft`, `warmOnly`,
`ColdBrief`), `session-compact.ts` (`summarySourceChars`), `linked-sessions.ts` (`start` for a person),
`docs.ts` (`HandoffsDoc`, its `pending`), `commands.ts` (`handoff`, its `handoffPending`), `room.ts` (`handoff` in the
view), `http/conversation-routes.ts`, `app.ts` (the task registered), `web/actions.js`, `web/commands.js`,
`web/sheets.js`, `web/sheets/handoff.js`, `web/sheets/session.js`, `web/app.js` (the top bar's button), `web/ui.js`
(its icon), `web/composer.js`, `web/composer-bars.js` (the dock's bar), `web/view-merge.js`, `web/store-state.js`, and
`web/style.css`. Tests: `test/handoff.test.ts` and `test/handoff-ui.test.ts`.

### Session removal's links

Sessions leave through Session cleanup, as upstream has it. The fork fixes two edges of a removal:

- A session that the removed one started stays, without a `linkedFrom` that points at a session that is gone.
- A fork refuses a source that a removal has already committed (`DeletedDoc`), so it cannot stage a session
  whose files are on their way out.

Code: `session-cleanup.ts` (`#removeOne`), `commands/fork.ts` (`#fork`). Tests: `test/session-cleanup.test.ts`.
`pocket.purge` and `keepHistory` stay defined in `docs.ts`; nothing writes them.

### Related folders

A session can work with other local folders besides its working folder.

- A session's hold menu, the launcher, a top bar button, and the menu's places open **Related folders**. Up to
  12 per session, stored in `pocket.context-folders`. The top bar button is there while a session is open,
  with their count when it has some.
- Pi's prompt lists the paths and one rule: read each project's `AGENTS.md` or README before changing it, use absolute
  paths, and treat its branch, tests, and dependencies as independent. The working folder's project settings, skills,
  and worktree apply to it only.
- The section holds paths and fixed text only, in a stable order. It does not include file contents, branches, or
  status, so it stays a cacheable prefix. Editing the list changes the prompt once.
- The launcher names up to two; the sheet shows the working folder, then **Also works with** and each one.
- A fork and a subagent get the same list.
- Files and Changes show the working folder. Related folders are for Pi, which reads and writes them with its own
  tools. A worktree applies to the working folder only; related folders stay shared.

Code: `extensions/related-folders.ts` (the list's route, the picker's folders, and the module) with
`extensions/related-folders/` (its sheet, picker, actions, and styles); core keeps the document
(`docs.ts`: `ContextFoldersDoc`), the prompt section (`extensions/prompt.ts`), and the copy into a fork and a
subagent (`commands/fork.ts`: `#fork`, `extensions/subagents.ts`). Tests: `test/context-folders.test.ts`,
`test/related-folders.test.ts`, and `test/related-folders-ui.test.ts`.

### Changes across a folder of repositories, and History

A session's folder can hold several checkouts; Changes reviews one at a time.

- Changes shows a row of chips, one per repository right under a folder that is itself in none. Each chip
  has its branch, its distance from the branch it follows, and how many files changed. The browser remembers
  the pick for the session.
- A chip's branch is for reading; the selected repository's branch in the Changes head is the one button
  that switches it, opening that repository's branch picker. A switch changes only that repository, and
  Changes reads its branch and files again after it.
- The rest is the single-repository review: tree, filter, **π only**, viewed marks, split or unified diffs,
  **Fold all** to fold or expand every file not marked viewed, and the undo button to put a file back.
- The lookup is one folder deep, skips hidden folders and `node_modules`, covers at most 20 repositories, and
  is kept for 3 seconds.
- History lists the checked-out branch's commits, newest first, with short hash, subject, author, and time
  (50 at most). A commit opens its diff. Each file folds from its header. **Fold all** toggles all of them.

Code: `src/server/changes.ts` (`reposUnder`, `repoState`, `commitDiffIn`), `branches.ts` (`commitsIn`),
`http/conversation-routes.ts` (`/commits`, `/branches`, `/branch`), `workspace.ts` (`#changesFolder`),
`web/app.js`, `web/diff.js`, `web/actions.js`, `web/style.css`, and `web/sheets/branch.js`.
Tests: `test/branches.test.ts`, `test/changes.test.ts`, and `test/history.test.ts`.

### Fetching the remote

Ahead and behind come from git's remote-tracking refs, which only a fetch moves. The fork fetches:

- The branch sheet fetches when it opens; a review that just opened waits for one.
- Changes starts a background look at most every 3 minutes for a repository, and every 10 after a failure.
- One fetch runs per repository. It uses `--prune --no-tags --no-recurse-submodules`, gives up after 15
  seconds, and sets `GIT_TERMINAL_PROMPT=0`. It keeps its answer for 30 seconds for a view that waits.
- A remote that cannot be reached is one short line in the branch sheet; the branches still show as they
  were.
- The up and down arrows beside a branch open History. It lists the commits the remote has and this branch
  does not (`HEAD..@{u}`) above the branch's own, and marks the branch's unpushed commits (`@{u}..HEAD`).

Code: `src/server/remote-check.ts`, `workspace.ts`, `branches.ts`, `git.ts` (`env`),
`http/conversation-routes.ts` (`?check=1`, `/commits/remote`), `web/actions.js`, `web/diff.js`, `web/style.css`,
and `web/sheets/branch.js`. Tests: `test/branches.test.ts`, `test/changes.test.ts`, and `test/mobile-ui.test.ts`.

### Artifact versions

Upstream deletes an artifact with all its versions. The fork also deletes one version and writes in the chat
who removed it.

- `DELETE /api/c/:id/artifacts/:artifact` is upstream's: the artifact and every version.
- `DELETE /api/c/:id/artifacts/:artifact/:version` removes that version's body, its design comments, and the
  share links pinned to it. The other versions, their assets, the saved state, and links that follow the
  newest version stay. The last version takes the artifact.
- These have a bin: a version's card, the viewer's shown version, **delete all versions** in the viewer, and
  the trash button in All artifacts, which removes all of them.
- The activity line names the version, or the artifact when its last version goes. Replies that name a
  deleted version say so, and `ended` keeps its number from being reused.

Code: `artifacts.ts`, `http/conversation-routes.ts`, `docs.ts` (`ended`), `web/sheets/viewers.js`,
`web/sheets/all-artifacts.js`, `web/rich.js`, and `web/style.css`. Tests: `test/artifact-delete.test.ts`,
`test/artifact-overview.test.ts`, and `test/shares.test.ts`.

### Cache miss notices

Pi's terminal app has its own notices (`showCacheMissNotices`). Its package exports neither them nor
`core/cache-stats.ts`. The fork counts the misses from Pi Durable's entries:

- The provider no longer holds the prompt cached, so the request bills those tokens again. The answer that
  paid says so under its last words, with the tokens and roughly what they cost.
- A model switch or 5 minutes or more of idle is named as the likely cause.
- The scan skips the first request, the context after a compaction or a fresh start, and providers that
  report no cache use.
- The line shows at 20,000 tokens or $0.10 and up; a tool call's miss shows with the answer that ends its run.
- The status line's cache item adds the session total: every answer from the transcript's start, counted
  at the room's open and on each append, so a compaction that hides older answers from the context does
  not remove them from the bill. Appearance, then Conversation, turns the line off.

Code: `src/server/cache-misses.ts`, `entry-presentation.ts` (option), `room.ts` (scan), `projection.ts`
(`cacheMiss`, `cacheWaste`), `web/turns.js`, `web/transcript.js`, `web/transcript-entries.js`,
`web/status-line.js`, and `web/theme.js`. Tests:
`test/cache-misses.test.ts`, `test/cache-waste.test.ts`, and `test/cache-waste-ui.test.ts`.

### Cache-friendly compaction

Pi Durable's own summary sends the conversation as one serialized user message with `cacheRetention: "none"`
(`harness/compaction.js`), so no prompt cache can serve it: no breakpoint is written, and the text differs from
the conversation at its first token. The fork writes a session's summary itself, through `beforeCompact`, as a
next turn is asked:

- The conversation's last real request is remembered as its message count, a hash of the messages, its prompt
  tokens, whether the provider reported a cache, and its options. No message is kept.
- The summary request is the conversation's current messages, then one user instruction; it goes out on the
  conversation's model, provider session, and cache tier. The current messages must still start with the
  recorded ones.
- It runs only inside the model's cache lifetime, on the same model, with an answer last, and with room for the
  summary. Anything else answers nothing, and Pi Durable writes its own transcript summary as before, so a cold
  cache never pays a cache write on an untruncated prompt.
- The kept tail (about `keepRecentTokens`) is in the summary too, then kept after it.
- What is remembered lives in memory, so a restart forgets it: a compaction right after a restart writes
  Pi Durable's summary, even while the provider's cache entry is still warm.
- Its usage counts in `pi.usage` and in the payer's spend, once per request; a restart reuses the task's memo.
- PiP keeps its own summary, which leaves outside text out.
- `PI_POCKET_COMPACT_CACHE=off` turns it off. A merge keeps that switch, and keeps
  `test/extension-compaction.test.ts` and `test/context-integrity.test.ts` turning it off: they read compactions
  through Pi Durable's summary.

Code: `src/server/compact-cache.ts`, and its wiring in `src/server/app.ts` (the recorder outside the cache
keeper, the `CompactionTask` hook in `pocket-core`, and the close). Tests: `test/compact-cache.test.ts`.

Upstream 0.33.1 adds `session-compact.ts`, which replaces what Pi Durable's `CompactionTask.summarize` sends,
not where the summary comes from: it still asks with `cacheRetention: "none"`, so the two live together. It
installs on `completeSimple`, inside the cache keeper and outside this module's recorder; this module installs
last on `streamSimple` and marks its own request, so neither sees the other's summaries as a conversation's turn.
Its telemetry rides in through `Harness.open`'s `telemetry` (`app.ts`). 0.33.2 caps that summary's room at 80% of the
model's normal reserve when the owner set a per-model auto-compact threshold; this module's own summary is
already under that cap, since `#room` reads the reserve from Pi's settings, where no threshold is stored.

### A browser page that closes after use

- The end of Pi's run closes the page it opened, unless a tab watches it or a person used it in the panel.
- The tool takes `close`.
- Chromium stops 1 minute after its last page closed (upstream: 5), and the next page starts it again.

Code: `src/server/browser.ts`, `src/server/browser/page.ts`, and `src/server/extensions/browser.ts`. Tests:
`test/browser.test.ts`.

### Where the node comes from

Everything Pi Pocket starts runs on its own node, or on the node on `PATH` when an update removed that file while Pi
Pocket ran (vite-plus, nvm, or brew replacing Node): a spawn of the path `process.execPath` still reports fails with
ENOENT, and the server, a local model's engine, or npm would never start again. The launcher is the one that says so,
once. With no node on `PATH` either, the message and the retries are the ones before.

- The server child: `startServer` in `src/launcher/main.ts` (`state.nodeGone`).
- A local model's engine: `extensions/local-models/local-model.ts`.
- The folder that npm comes from, beside that node: `npm-install.ts`, `onnx-runtime.ts`.

Code: `src/server/node-binary.ts` (`serverNode()`). Tests: `test/node-binary.test.ts` and `test/launcher-node.test.ts`.

## Merge rules

New files need no resolution. These upstream files carry a fork change. Take the fork's side, then fit the new
upstream behavior around it. For `package.json`, resolve dependencies and run `npm install` for
`package-lock.json`.
Merge docs by hand, keeping both sides' facts. [docs/map.md](docs/map.md) owns file descriptions.

| Area                      | Shared files                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Command Code              | `reload.ts` (`ORDER`), `limit-gate.ts` (`RECORDS_FETCH`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Loop                      | `reload.ts` (`ORDER`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Handoff                   | `handoff.ts`, `compact-cache.ts` (`draft` with `warmOnly`, `ColdBrief`), `session-compact.ts` (`summarySourceChars`), `linked-sessions.ts` (`start`), `docs.ts` (`HandoffsDoc`), `commands.ts` (`handoff`, `handoffPending`), `room.ts` (`handoff` in the view), `app.ts`, `http/conversation-routes.ts`, `extension-web.ts` (`BUILT_IN_COMMANDS`), `web/`: `actions.js`, `commands.js`, `app.js`, `ui.js`, `composer.js`, `composer-bars.js`, `view-merge.js`, `store-state.js`, `sheets.js`, `sheets/handoff.js`, `sheets/session.js`, `style.css` |
| Session removal's links   | `session-cleanup.ts` (`linkedFrom`), `commands/fork.ts` (`#fork`'s `DeletedDoc` check)                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Related folders           | `docs.ts` (`ContextFoldersDoc`), `commands/fork.ts` (`#fork`), `extensions/prompt.ts`, `extensions/subagents.ts`, `reload.ts` (`ORDER`)                                                                                                                                                                                                                                                                                                                                                                                                              |
| Changes, History, remote  | `changes.ts`, `workspace.ts`, `branches.ts`, `git.ts` (`env`), `http/conversation-routes.ts`, `web/app.js`, `web/diff.js`, `web/actions.js`, `web/style.css`, `web/sheets/branch.js`                                                                                                                                                                                                                                                                                                                                                                 |
| Artifacts                 | `artifacts.ts`, `http/conversation-routes.ts`, `web/sheets/viewers.js`, `web/sheets/all-artifacts.js`, `web/rich.js`, `web/style.css`                                                                                                                                                                                                                                                                                                                                                                                                                |
| Cache miss notices        | `projection.ts`, `room.ts`, `entry-presentation.ts`, `web/turns.js`, `web/transcript.js`, `web/transcript-entries.js`, `web/status-line.js`, `web/theme.js`, `web/sheets/appearance.js`, `web/style.css`                                                                                                                                                                                                                                                                                                                                             |
| Browser                   | `browser.ts`, `browser/page.ts`, `extensions/browser.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Where the node comes from | `src/launcher/main.ts`, `npm-install.ts`, `onnx-runtime.ts`, `extensions/local-models/local-model.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Formatting and build      | `package.json`, `package-lock.json`, `.oxfmtrc.json`, `.oxlintrc.json`, `nix/package.nix`; Oxfmt's line breaks elsewhere                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Message box font          | `web/composer.js`, `web/theme.js`, `web/sheets/appearance.js`, `web/style.css`                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Workflow and docs         | `AGENTS.md`, `CONTRIBUTING.md`, `docs/self-editing.md`, `docs/architecture.md`, `README.md`, `FORK.md`, `docs/features.md`, `docs/map.md`                                                                                                                                                                                                                                                                                                                                                                                                            |

A merge deletes `.github/workflows/`, `.prettierrc.json`, `.prettierignore`, and `eslint.config.js` if upstream
brings them back.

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

- **No GitHub Actions.** No `.github/workflows/`; delete any a sync brings back. This is a working copy. It
  takes no pull requests and cuts no releases. It deploys no docs site.
- **Oxfmt and Oxlint replace Prettier and ESLint.** They use `.oxfmtrc.json` and `.oxlintrc.json`. The padding
  rule runs through `@stylistic/eslint-plugin`, and `eslint` stays only as its peer. Keep the configs and
  scripts, and run `npm run format` after a formatting conflict.
- **Run the tests a change touches.** `test/run.ts` picks the files for `test:core`, `test:ui`, and `all`, one
  file at a time, because parallel runs are flaky here.
- **README, this page, and CONTRIBUTING are the fork's own.** README gives the list. This page gives the
  reference. Features gives the tour.
- **Do not rename or drop stored data.** `pocket.purge` is the example: it stays in `docs.ts`, and nothing
  reads or writes it.
