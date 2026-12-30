<div align="center">

# Pi Pocket (fork)

**Pi Pocket with a built-in provider, loops that keep Pi working, subagents on demand, and cheaper long
sessions.** Built on [TannerMidd/pi-pocket](https://github.com/TannerMidd/pi-pocket), whose release tags are
merged into `main`.

</div>

## What this fork adds

The order is by how much each one changes a day of work.

| Addition                           | What it does                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Command Code**                   | A built-in provider with a live catalog, optional zero data retention, the Go plan's fallback, and a quota sheet. It takes an API key and nothing else.                                                                                                                                                                                             |
| **Oppi tools**                     | Bash gets a 300 s default timeout that leaves most background jobs running, passes the session's `PI_*` variables (`PI_SESSION_ID`, `PI_PROVIDER`, `PI_MODEL`, `PI_REASONING_LEVEL`), and keeps head-and-tail output with the full log saved; edit shows its changed lines, read names image files, and tools take other harnesses' argument names. |
| **Loop**                           | `/loop-on [budget] [aim]` keeps Pi working round after round until someone stops it or the budget runs out. `/loop-llm` lets a judge model decide.                                                                                                                                                                                                  |
| **Kanban board**                   | A per-session board with Inbox, Todo, Doing, and Done columns. Pi and its subagents share the session's board and use the `kanban` tool to add, claim, move, and finish cards; the message box's `To Pi` / `To Kanban` chip adds a card from its words, files, and quotes, with Undo.                                                               |
| **Session peers**                  | Top-level sessions in the same folder find each other, see each other's recent files and state, read recent transcripts, message or ask each other, and get automatic answers; a status-line sheet lists them, and each session can hide itself from peers.                                                                                         |
| **Queue modes**                    | Menu → **Queue** sends waiting messages all at once (the default) or one at a time, for Queue and Steer separately.                                                                                                                                                                                                                                 |
| **Handoff**                        | `/handoff` starts a subagent on the task in a session of its own. This session keeps its run and its context, and the answer comes back as a report.                                                                                                                                                                                                |
| **Cache-friendly compaction**      | A long session compacts from its own prompt while the provider still holds it cached, so the summary is read at the cache price instead of billed again.                                                                                                                                                                                            |
| **Changes, History, remote**       | One review for a folder of checkouts, each repository's commits with their diffs, and a fetch so ahead and behind are current.                                                                                                                                                                                                                      |
| **Related folders**                | A session can name up to 12 other local folders for Pi to read and change, with its working folder still its own.                                                                                                                                                                                                                                   |
| **Cache miss notices**             | An answer that re-billed a large cached prompt says how many tokens it cost, with the session's total in the status line.                                                                                                                                                                                                                           |
| **Artifact versions**              | Delete one version and keep the others. The chat says who removed it.                                                                                                                                                                                                                                                                               |
| **A browser page that closes**     | Pi's page closes when its run ends unless someone used it, and the tool takes `close`.                                                                                                                                                                                                                                                              |
| **A node that survives an update** | The server, npm, and a local model start on the node on `PATH` when an update removed the one Pi Pocket was running on.                                                                                                                                                                                                                             |
| **Session removal's links**        | A session that the removed one started stays, without a link to a session that is gone.                                                                                                                                                                                                                                                             |
| **Instant session deletion**       | The owner deletes any session from its sheet or the selection bar: files go at once, and a database purge is scheduled for the next restart.                                                                                                                                                                                                        |
| **AI session titles**              | The rename sheet's **Generate with AI** has the session's own model write a title from its original request and recent conversation.                                                                                                                                                                                                                |
| **Session export**                 | Export a session as Markdown, an interactive HTML viewer (sidebar, search, thinking and tool toggles), structured JSON, Pi session JSONL, or a ZIP bundle with its images, from the menu, launcher, or `/export [format]`.                                                                                                                          |

In a new profile the fork's own modules (Command Code, Kanban board, Loop, Oppi tools, Session peers, and Related folders) are on
along with the update check; upstream features stay off until you turn them on.

Run and update it as [upstream's README](https://github.com/TannerMidd/pi-pocket#readme) says.

## Run with pm2 and start at boot

Copy the prompt below to your AI agent to run Pi Pocket under pm2 and start it when the machine boots.
The prompt is in English; translate it first if your agent works in another language.

```text
Run Pi Pocket on this machine under pm2, and make it start again when the machine boots. Check first and
tell me what you find. Never put API keys, sign-in tokens, or other secrets in a command line, in a
committed file, or in this repository.

1. Check the machine and Pi Pocket:
   - Node.js must be 22.19 or newer (`node --version`); npm must work. If Node is missing or too old, tell me
     what to install and wait for my confirmation.
   - Check whether pm2 is installed (`pm2 --version`). If it is missing, ask before installing it globally
     (`npm install -g pm2`).
   - Get Pi Pocket from this fork: `git clone https://github.com/jerryshell/pi-pocket.git` into a folder of
     my choice (ask me, or default to `~/pi-pocket`), then run `npm install` in it. If the folder already
     holds this fork's checkout, reuse it (`git remote -v` shows the URL). Always use this fork, not the
     upstream `pi-pocket` npm package or another repository. If git is missing, say so and ask before
     installing it. The entry point is `<checkout>/bin/pi-pocket.js`. Do not use `npx` under pm2.
   - Make sure `node` and `pm2` will be on `PATH` for the boot service. If Node comes from nvm, mise, asdf, or
     another version manager, use a system Node or make the service use the right `PATH`.

2. Choose the settings:
   - Data folder: use `--data "$HOME/.pi-pocket"` by default. Never overwrite, move, or delete existing data:
     if the folder exists, reuse it; ask me if it belongs to a different install. Back it up with the server
     stopped before an update, especially one with a migration warning. Only one Pi Pocket launcher can use
     a data folder at a time.
   - Working folder for new sessions: pass `--cwd <absolute-path>` pointing at an existing writable folder
     that is not the Pi Pocket install folder; ask me which folder if unsure.
   - Access and port: default to `--access local --port 8787` (127.0.0.1 only, for this machine or a local
     reverse proxy). If I need other devices to connect, ask me: `--access lan` (plain HTTP on the local
     network), `cloudflare` (needs `cloudflared` installed and on PATH; a non-interactive start cannot
     download it), `tailscale` (Tailscale connected), or `tailscale-serve` (Tailscale 1.52+ with HTTPS). If
     port 8787 is in use, pick another free port and say so. Always pass `--access` explicitly because pm2
     has no terminal for the launcher's menu. Use `--host <address>` only to choose a specific listen address
     (never with `tailscale-serve`), or `--socket <path>` for a reverse proxy on a Unix socket instead of
     access, host, and port.
   - Check that no old process already uses the port or the data folder (`pm2 list`, `ss -ltnp`, or
     `lsof -i`). Restart or replace that process instead of starting a second one.

3. Start and verify with pm2:
   - Use absolute paths and a stable name, for example:
     `pm2 start "/absolute/path/to/bin/pi-pocket.js" --name pi-pocket -- --access local --port 8787 --data "$HOME/.pi-pocket" --cwd "/absolute/path/to/workspace"`
   - Run `pm2 status` and read the log with `pm2 logs pi-pocket --lines 100 --nostream`. Fix any startup
     error before going on.
   - Check HTTP with `curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/` (use the actual
     port and address). Expect an HTTP answer such as `200`; wait a few seconds and retry if it is not ready
     yet. Confirm the log shows the listen address and an owner sign-in link (`/login?token=...`). Treat that
     link and every token as a secret: give it to me directly or tell me where to find it
     (`pm2 logs pi-pocket`), and never commit it or paste it into a public place.
   - Keep secrets out of the `pm2 start` arguments and any committed config or `.env` file. Configure
     providers in the app's Providers sheet after sign-in, or use a private environment file readable only by
     me (`chmod 600`) if an environment variable is required. Do not commit the data folder, logs, tokens, or
     `.env`.

4. Enable start at boot:
   - Run `pm2 startup` and run the exact command it prints (Linux systemd, macOS launchd, and similar; it may
     need `sudo`). If pm2 startup is unsupported on this platform, say so and suggest a real alternative
     instead of claiming it works.
   - Run `pm2 save` after the process is running correctly, and check that the saved process list includes
     `pi-pocket` and that the startup service is enabled.

5. Show me how to use and update it:
   - Give me the final `pm2 status` output, the URL, and the commands to view logs (`pm2 logs pi-pocket`),
     restart (`pm2 restart pi-pocket`), and stop (`pm2 stop pi-pocket`).
   - To update the checkout: stop the process, back up the data folder, run `git pull` and `npm install`,
     then restart (`pm2 restart pi-pocket`; if you deleted the process, start it again with the same
     arguments). The app's Menu → Update Pi Pocket can also update the checkout and restart; verify it came
     back. After any change to the pm2 arguments, delete and recreate the process, then run `pm2 save` again.
   - Report what you could not verify.
```

See [docs/running.md](docs/running.md) for every launch option, and [docs/systemd.md](docs/systemd.md) if you
prefer a systemd unit to pm2.

The reference for each addition, with its code, tests, and the shared files a merge must keep, is
[FORK.md](FORK.md). [docs/features.md](docs/features.md) is the user tour and [docs/map.md](docs/map.md) maps
the code. This copy has no GitHub Actions and formats with Oxfmt; [AGENTS.md](AGENTS.md) covers editing it and
[CONTRIBUTING.md](CONTRIBUTING.md) the rest.

[MIT](LICENSE)
