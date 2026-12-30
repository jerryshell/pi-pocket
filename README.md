<div align="center">

# Pi Pocket (fork)

**Pi Pocket with a built-in provider, loops that keep Pi working, subagents on demand, and cheaper long
sessions.** Built on [TannerMidd/pi-pocket](https://github.com/TannerMidd/pi-pocket), whose release tags are
merged into `main`.

</div>

## What this fork adds

The order is by how much each one changes a day of work.

| Addition                           | What it does                                                                                                                                                                                                                                                                          |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Command Code**                   | A built-in provider with a live catalog, optional zero data retention, the Go plan's fallback, and a quota sheet. It takes an API key and nothing else.                                                                                                                               |
| **Oppi tools**                     | Bash gets a 300 s default timeout that leaves background jobs running, head-and-tail output with the full log saved; edit shows its changed lines, read names image files, and tools take other harnesses' argument names.                                                            |
| **Loop**                           | `/loop-on [budget] [aim]` keeps Pi working round after round until someone stops it or the budget runs out. `/loop-llm` lets a judge model decide.                                                                                                                                    |
| **Kanban board**                   | A per-session board with Inbox, Todo, Doing, and Done columns. Pi and its subagents share the session's board and use the `kanban` tool to add, claim, move, and finish cards; the message box's `To Pi` / `To Kanban` chip adds a card from its words, files, and quotes, with Undo. |
| **Queue modes**                    | Menu → **Queue** sends waiting messages all at once (the default) or one at a time, for Queue and Steer separately.                                                                                                                                                                   |
| **Handoff**                        | `/handoff` starts a subagent on the task in a session of its own. This session keeps its run and its context, and the answer comes back as a report.                                                                                                                                  |
| **Cache-friendly compaction**      | A long session compacts from its own prompt while the provider still holds it cached, so the summary is read at the cache price instead of billed again.                                                                                                                              |
| **Changes, History, remote**       | One review for a folder of checkouts, each repository's commits with their diffs, and a fetch so ahead and behind are current.                                                                                                                                                        |
| **Related folders**                | A session can name up to 12 other local folders for Pi to read and change, with its working folder still its own.                                                                                                                                                                     |
| **Cache miss notices**             | An answer that re-billed a large cached prompt says how many tokens it cost, with the session's total in the status line.                                                                                                                                                             |
| **Artifact versions**              | Delete one version and keep the others. The chat says who removed it.                                                                                                                                                                                                                 |
| **A browser page that closes**     | Pi's page closes when its run ends unless someone used it, and the tool takes `close`.                                                                                                                                                                                                |
| **A node that survives an update** | The server, npm, and a local model start on the node on `PATH` when an update removed the one Pi Pocket was running on.                                                                                                                                                               |
| **Session removal's links**        | A session that the removed one started stays, without a link to a session that is gone.                                                                                                                                                                                               |
| **Instant session deletion**       | The owner deletes any session from its sheet or the selection bar: files go at once, and a database purge is scheduled for the next restart.                                                                                                                                          |
| **AI session titles**              | The rename sheet's **Generate with AI** has the session's own model write a title from its original request and recent conversation.                                                                                                                                                  |
| **Session export**                 | Export a session as Markdown, an interactive HTML viewer (sidebar, search, thinking and tool toggles), structured JSON, Pi session JSONL, or a ZIP bundle with its images, from the menu, launcher, or `/export [format]`.                                                            |

In a new profile the fork's own modules (Command Code, Kanban board, Loop, Oppi tools, and Related folders) are on
along with the update check; upstream features stay off until you turn them on.

Run and update it as [upstream's README](https://github.com/TannerMidd/pi-pocket#readme) says.

The reference for each addition, with its code, tests, and the shared files a merge must keep, is
[FORK.md](FORK.md). [docs/features.md](docs/features.md) is the user tour and [docs/map.md](docs/map.md) maps
the code. This copy has no GitHub Actions and formats with Oxfmt; [AGENTS.md](AGENTS.md) covers editing it and
[CONTRIBUTING.md](CONTRIBUTING.md) the rest.

[MIT](LICENSE)
