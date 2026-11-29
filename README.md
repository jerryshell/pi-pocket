<div align="center">

# Pi Pocket, this fork

**A fork of [Pi Pocket](https://github.com/TannerMidd/pi-pocket) that merges upstream's release tags and keeps a
small set of additions.**

</div>

| Addition                     | What it adds                                                                                                                |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| **Command Code**             | A built-in provider: live catalog, key or browser sign-in, zero data retention, the Go plan's fallback, and a quota sheet.  |
| **Loop**                     | `/loop-on [aim]` keeps Pi working, answer after answer, until someone stops it.                                             |
| **Delete from the list**     | Delete an archived session from its hold menu or the selection bar; its files go now, its rows at the next scheduled purge. |
| **Changes and History**      | One review for a folder that holds several checkouts, and a repository's commits with each commit's diff.                   |
| **Fresh remote state**       | The branch sheet and Changes fetch before they show ahead and behind; ↑↓ lists the commits the remote has.                  |
| **Artifact versions**        | Delete one version and keep the others; the chat says who removed it.                                                       |
| **Cache miss notices**       | An answer that re-billed a large cached prompt says how many tokens and roughly what it cost.                               |
| **Browser closes after use** | Pi's page closes when its run ends unless someone used it; the tool takes `close`.                                          |

[FORK.md](FORK.md) is the reference: what each addition does, its code and tests, and every file a merge must
keep. [docs/features.md](docs/features.md) is the user tour, and [docs/map.md](docs/map.md) maps the code.

## Running it

Install and update it as [upstream's README](https://github.com/TannerMidd/pi-pocket#readme) says.
[AGENTS.md](AGENTS.md) and [docs/self-editing.md](docs/self-editing.md) cover editing this checkout and the
checks to run. This fork has no GitHub Actions and formats and lints with Oxfmt and Oxlint.

[MIT](LICENSE)
