<div align="center">

# Pi Pocket (fork)

**A fork of [Pi Pocket](https://github.com/TannerMidd/pi-pocket) that merges upstream's release tags into
`main` and keeps a small set of additions.**

</div>

| Addition                      | What it adds                                                                                                                                    |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| **Command Code**              | A built-in provider: live catalog, an API key, zero data retention, the Go plan's fallback, and a quota sheet.                                  |
| **Loop**                      | `/loop-on [budget] [aim]` keeps Pi working, answer after answer, until someone stops it or its budget runs out.                                 |
| **Handoff**                   | `/handoff` gives the current task to a background worker and starts a fresh context here. Its answer comes back as a report.                    |
| **Cache-friendly compaction** | A session compacts while its prompt cache still holds it: the provider reads the last prompt at the cache price, and bills only what was added. |
| **Changes and History**       | One review for a folder that holds several checkouts. History lists a repository's commits, each with its diff.                                 |
| **Related folders**           | A session can name other local folders for Pi, from its hold menu, the launcher, or a top bar button.                                           |
| **Cache miss notices**        | An answer that re-billed a large cached prompt says how many tokens and roughly what it cost.                                                   |
| **Fresh remote state**        | The branch sheet and Changes fetch before they show ahead and behind. The up and down arrows beside a branch list the commits the remote has.   |
| **Artifact versions**         | Delete one version and keep the others. The chat says who removed it.                                                                           |
| **Browser closes after use**  | Pi's page closes when its run ends unless someone used it. The tool takes `close`.                                                              |

[FORK.md](FORK.md) is the reference: what each addition does, its code and tests, and every file a merge
must keep. [docs/features.md](docs/features.md) is the user tour, and [docs/map.md](docs/map.md) maps the code.

## Running it

Install and update it as [upstream's README](https://github.com/TannerMidd/pi-pocket#readme) says.
[AGENTS.md](AGENTS.md) and [docs/self-editing.md](docs/self-editing.md) cover editing this checkout and
the checks to run. This fork has no GitHub Actions. It formats and lints with Oxfmt and Oxlint.

[MIT](LICENSE)
