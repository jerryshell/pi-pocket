# Pi Pocket (fork)

A fork of [TannerMidd/pi-pocket](https://github.com/TannerMidd/pi-pocket) that merges upstream's release tags into
`main` and keeps the additions below.

This page is the reference for those additions: what each does, its code and tests, and what a merge must
keep. [README.md](README.md) is the one-line list. [docs/features.md](docs/features.md) is the user tour.
[docs/map.md](docs/map.md) describes files, [docs/architecture.md](docs/architecture.md) describes
dependencies, and [src/server/commandcode/README.md](src/server/commandcode/README.md) describes the vendored
provider.

## Additions

### Command Code

A built-in provider that needs no extra package and no hand-written `models.json`.

- Open Menu, then Providers, and sign in with an API key. The browser flow needs a browser on the server's
  machine.
- Pi Pocket caches Command Code's catalog at `~/.pi/agent/commandcode-models.json` and refreshes it with
  **Refresh models**. Each model carries its wire (Chat Completions, Responses, or Anthropic Messages), thinking
  levels, image input, context limits, and prices.
- Zero data retention is on by default (`x-cmd-zdr: 1`). `/commandcode-zdr off` (kept in Pi's `settings.json`)
  or `CMD_ZDR=0` turns it off. The Go plan's `/alpha/generate` fallback never sends it.
- `/commandcode-quota` (the owner's) shows credits, plan, usage, and the 5-hour and weekly windows.
  **Command Code usage** in the Menu opens a sheet with the same numbers. Pi Pocket reads a key typed
  there for one answer and does not save it.
- A 503 that says Command Code could not verify the credit balance waits without end. Stop or Interrupt ends
  it. The wait survives a restart. A real credit or billing error fails at once.

The fork vendors it from [`patlux/pi-commandcode-provider`](https://github.com/patlux/pi-commandcode-provider)
(MIT). The Go plan needs the `/alpha/generate` client that `patlux/pi-commandcode-provider` dropped in 0.8.0.
[The provider page](src/server/commandcode/README.md) says what the fork copies, what it adapts, and what a
sync keeps.

Code: `src/server/commandcode/`, `src/server/extensions/commandcode.ts`,
`src/server/extensions/commandcode/`; `commandcode` in `limit-gate.ts` (`RECORDS_FETCH`) and `reload.ts`
(`ORDER`). Tests: `test/commandcode*.test.ts`, and the credit wait in `test/limits.test.ts` and
`test/limit-gate.test.ts`.

### Loop

`/loop-on [budget] [aim]` makes Pi continue on its own. A budget runs from a second to a year (`30m`, `2h`,
`1h30m`), written before the aim.

- After each answer Pi gets a `[loop]` message: take the next step, check the work, say in one line what you
  did, continue. A round that ran no tool earns a word in the next round that it must change something.
- A round that failed (a model or provider error) is tried again, waiting longer each time up to a minute, and
  the next round is told why. Stop ends the loop; `/loop-off` ends it after the current answer.
- A time budget runs out at an answer's end: one more round writes a closing report and starts no new work,
  then the loop stops, with a notice. An idle loop starts that report round itself. The status line shows
  what is left of the budget, warning under 10 minutes.
- Plan mode pauses the loop until the plan is answered. A spend limit ends it, with a notice.
- The loop is a `pocket.loop` document plus a durable watch task, so a restart continues it. Rounds
  count in the session, across the loops started in it.
- The status line shows **∞ loop**, with the round and the budget left once they exist. Its sheet shows the
  aim and the budget first, then **Stop the loop**, with how the loop works and ends below.

Code: `src/server/extensions/loop.ts` and `src/server/extensions/loop/`, with `loop.ts` in `reload.ts`
(`ORDER`). Tests: `test/loop.test.ts` and `test/loop-ui.test.ts`.

### Delete from the session list

Upstream removes sessions through Session cleanup. The fork adds the same removal behind
`POST /api/sessions/:id/delete`, with two entry points. **Delete permanently** is in an archived session's
hold menu, which a long press or a right-click opens. **Delete** is in the selection bar.

It runs upstream's removal, so it works with the Session cleanup module off. It leaves the session's rows in
`pocket.sqlite` until the owner schedules **Purge on next restart** in Session cleanup's Database section, as
upstream does. The fork also clears the `linkedFrom` of a session that a removed one started.

Code: `session-cleanup.ts` (`#removeOne`), `http/api.ts`, `web/sessions.js`, `web/sheets/session.js`. Tests:
`test/session-cleanup.test.ts`. `pocket.purge` and `keepHistory` stay defined in `docs.ts`; nothing writes
them.

### Related folders

A session can work with other local folders besides its working folder.

- A session's menu and the launcher open **Related folders**. New session has **Related folders after opening**,
  which opens the same sheet right after it creates the session. Up to 12 per session, stored in `pocket.context-folders`.
- Pi's prompt lists the paths and one rule: read each project's `AGENTS.md` or README before changing it, use absolute
  paths, and treat its branch, tests, and dependencies as independent. The working folder's project settings, skills,
  and worktree apply to it only.
- The section holds paths and fixed text only, in a stable order. It does not include file contents, branches, or
  status, so it stays a cacheable prefix. Editing the list changes the prompt once.
- The top bar shows how many related folders the session has, with a folder mark and their paths on hover; the
  session menu's hint names up to two; the sheet shows the working folder, then **Also works with** and each one.
- A fork and a subagent get the same list.
- Files and Changes show the working folder. Related folders are for Pi, which reads and writes them with its own
  tools. A worktree applies to the working folder only; related folders stay shared.

Code: `docs.ts` (`ContextFoldersDoc`), `commands.ts` (`createSession`, `configure`, `#fork`, `#contextFolders`),
`extensions/prompt.ts` (the `related_folders` section), `extensions/subagents.ts` (the copy),
`http/conversation-routes.ts` (the list route), `web/sheets/related.js` (the sheet),
`web/related-folders.js` (the menu's hint cache), `web/sheets/folder.js` (the folder picker's related mode),
`web/sheets/menu.js` and `web/sheets/session.js` (the menu items), `web/app.js` (the top bar), and
`web/store.js`. Tests: `test/context-folders.test.ts`, `test/related-folders.test.ts`, and
`test/launcher-ui.test.ts`.

### Thoughts

With **Show thinking** on, the thought above the live line reads as a quiet quote under a rule, with a sparkle
naming it.

- **Current thought** while Pi writes it; **Latest thought** once the response is saved and its tools run.
- Its words do not repeat in the live step: while the reading area shows them, that step stays folded, and
  opens when the run ends. Fold the reading area away, and a tap on the step still opens it.
- On a touch screen a long thought flows with the conversation, as a finished one does; on a computer it
  scrolls with its edge faded where more is.
- A streamed thought follows a line at a time, from the words' own resize, not at every token: a long one
  does not force a layout for each word, and the scroll it makes itself is not taken as the reader scrolling
  up.
- The reading area and a finished thought's words scroll with the keyboard too. The sparkle, rule, and labels
  are for reading only.

Code: `web/transcript.js` (`LiveThought`, `ThoughtStep`), `web/activity-fold.js`, `web/style.css`.
Tests: `test/activity-fold.test.ts`, and the live thought in `test/mobile-ui.test.ts`.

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
`web/app.js`, `web/diff.js`, `web/store.js`, `web/style.css`, and `web/sheets/branch.js`.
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
`http/conversation-routes.ts` (`?check=1`, `/commits/remote`), `web/store.js`, `web/diff.js`, `web/style.css`,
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
- The status line's cache item adds the session total. Appearance, then Conversation, turns the line off.

Code: `src/server/cache-misses.ts`, `entry-presentation.ts` (option), `room.ts` (scan), `projection.ts`
(`cacheMiss`, `cacheWaste`), `web/turns.js`, `web/transcript.js`, and `web/theme.js`. Tests:
`test/cache-misses.test.ts`, `test/cache-waste.test.ts`, and `test/cache-waste-ui.test.ts`.

### A browser page that closes after use

- The end of Pi's run closes the page it opened, unless a tab watches it or a person used it in the panel.
- The tool takes `close`.
- Chromium stops 1 minute after its last page closed (upstream: 5), and the next page starts it again.

Code: `src/server/browser.ts`, `src/server/browser/page.ts`, and `src/server/extensions/browser.ts`. Tests:
`test/browser.test.ts`.

## Merge rules

New files need no resolution. These upstream files carry a fork change. Take the fork's side, then fit the new
upstream behavior around it. For `package.json`, resolve dependencies and run `npm install` for
`package-lock.json`.
Merge docs by hand, keeping both sides' facts. [docs/map.md](docs/map.md) owns file descriptions.

| Area                     | Shared files                                                                                                                                                                                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Command Code             | `reload.ts` (`ORDER`), `limit-gate.ts` (`RECORDS_FETCH`, the unlimited wait), `limits.ts` (the credit check)                                                                                                                                           |
| Loop                     | `reload.ts` (`ORDER`)                                                                                                                                                                                                                                  |
| Delete from the list     | `session-cleanup.ts` (`linkedFrom`), `http/api.ts`, `web/sessions.js`, `web/sheets/session.js`, `docs.ts` (`PurgeDoc`, `keepHistory`)                                                                                                                  |
| Related folders          | `docs.ts` (`ContextFoldersDoc`), `commands.ts`, `extensions/prompt.ts`, `extensions/subagents.ts`, `http/conversation-routes.ts`, `web/app.js`, `web/store.js`, `web/sheets/folder.js`, `web/sheets/menu.js`, `web/sheets/session.js`, `web/style.css` |
| Changes, History, remote | `changes.ts`, `workspace.ts`, `branches.ts`, `git.ts` (`env`), `http/conversation-routes.ts`, `web/app.js`, `web/diff.js`, `web/store.js`, `web/style.css`, `web/sheets/branch.js`                                                                     |
| Artifacts                | `artifacts.ts`, `http/conversation-routes.ts`, `web/sheets/viewers.js`, `web/sheets/all-artifacts.js`, `web/rich.js`, `web/style.css`                                                                                                                  |
| Cache miss notices       | `projection.ts`, `room.ts`, `entry-presentation.ts`, `web/turns.js`, `web/transcript.js`, `web/composer.js`, `web/theme.js`, `web/sheets/appearance.js`, `web/style.css`                                                                               |
| Browser                  | `browser.ts`, `browser/page.ts`, `extensions/browser.ts`                                                                                                                                                                                               |
| Formatting and build     | `package.json`, `package-lock.json`, `.oxfmtrc.json`, `.oxlintrc.json`, `nix/package.nix`; Oxfmt's line breaks elsewhere                                                                                                                               |
| Workflow and docs        | `AGENTS.md`, `CONTRIBUTING.md`, `docs/self-editing.md`, `docs/architecture.md`, `README.md`, `FORK.md`, `docs/features.md`, `docs/map.md`                                                                                                              |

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
