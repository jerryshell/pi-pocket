// The branch picker: the git branch this session's folder has checked out, and the others to switch to or make, in a
// menu down from the branch in the top bar.
import { useEffect, useRef, useState } from "preact/hooks";
import { actions, attempt, canSteer, closeSheet, notify, scoped, store } from "../store.js";
import { useDragToClose } from "../gestures.js";
import {
    anchorStyle,
    BOTTOM_SHEETS,
    html,
    Icon,
    Loader,
    popAnchor,
    scrimPress,
    shortPath,
    Spinner,
    timeAgo,
} from "../ui.js";

const coarsePointer = matchMedia("(pointer: coarse)").matches;

/** The picker is for people who can steer, in a session whose folder is in a git repository. */
export const branchAvailable = () => canSteer() && Boolean(store.state.view.branch);

/**
 * Where the picker opens: under the branch in the top bar, or under the branch of a repository's chip in Changes
 * (`popAnchor`), and above the message box without either.
 */
const branchAnchor = (repo) =>
    popAnchor(
        repo === undefined ? ".topbar button.title-branch" : ".dr-summary button.dr-branch",
    ) ??
    popAnchor(
        repo === undefined
            ? ".composer"
            : `.dr-repo[data-repo="${CSS.escape(repo)}"] .dr-repo-branch`,
    ) ??
    popAnchor(".composer");

/** What a folder has checked out, in a few characters: its branch, or the commit it is at. */
export const headLabel = (head) => head?.branch ?? head?.detached ?? "";

/** A name typed for a new branch, as git takes one: spaces become dashes. */
const asBranchName = (text) => text.trim().replace(/\s+/g, "-");

/** Why this person cannot switch branches here now, or null when they can: the server's rules, said before a tap. */
function whyNot() {
    const { view, me } = store.state;

    if (!canSteer()) {
        return "Viewers can see the branch, not switch it.";
    }

    if (scoped()) {
        return "You were invited to one session: switching the branch changes the whole folder.";
    }

    if (view.turns?.on && view.turns.driver !== me?.id) {
        return "Take turns is on: the driver switches branches.";
    }

    if (view.live?.busy) {
        return "Pi is working: switch once it is done, or stop it.";
    }

    return null;
}

/** How far a branch is from its upstream, in words: "2 ahead of origin/main", or "origin/main is gone". */
export function upstreamWords({ name, ahead, behind, gone }) {
    if (gone) {
        return `${name} is gone`;
    }

    if (ahead > 0 && behind > 0) {
        return `${ahead} ahead, ${behind} behind ${name}`;
    }

    if (ahead > 0) {
        return `${ahead} ahead of ${name}`;
    }

    return behind > 0 ? `${behind} behind ${name}` : `even with ${name}`;
}

/**
 * How far a branch is from the remote branch it follows, as ↑2 ↓1, or that the remote branch is gone. With `onOpen` it
 * is a button that shows what waits there (the commits in Changes' History); `hint` says where, in its tooltip.
 */
export function Track({ upstream, onOpen, hint }) {
    if (!upstream) {
        return null;
    }

    const words = upstreamWords(upstream);
    const title = hint === undefined ? words : `${words}: ${hint}`;
    const label = upstream.gone
        ? "gone"
        : upstream.ahead > 0 || upstream.behind > 0
          ? html`${upstream.ahead > 0 ? `↑${upstream.ahead}` : ""}${upstream.ahead > 0 && upstream.behind > 0 ? " " : ""}${upstream.behind > 0 ? `↓${upstream.behind}` : ""}`
          : null;

    if (label === null) {
        return null;
    }

    const className = `branch-track${upstream.gone ? " warn" : ""}`;

    return onOpen === undefined
        ? html`<span class=${className} title=${title}>${label}</span>`
        : html`<button
              type="button"
              class=${`${className} go`}
              title=${title}
              aria-label=${words}
              onClick=${onOpen}
          >
              ${label}
          </button>`;
}

/**
 * The branch picker: a menu down from the branch, with the folder's branches (the current one first and checked, then
 * the newest), the remote branches it has no local branch for, and, for a name typed that is not a branch yet, a new
 * branch made from what is checked out. Arrows and Enter pick, as in the model picker; `/branch fix` opens it already
 * searching.
 */
export function BranchPicker() {
    const { view, server } = store.state;
    const opened = store.state.sheet;
    // A repository under the session's folder: its chip in Changes opened this, not the top bar's branch.
    const repo = opened?.type === "branch" ? opened.repo : undefined;
    const [query, setQuery] = useState(opened?.query ?? "");
    const [branches, setBranches] = useState(null);
    const [error, setError] = useState(null);
    const [switching, setSwitching] = useState(false);
    const [reload, setReload] = useState(0);
    const [picked, setPicked] = useState(0);
    const [anchor, setAnchor] = useState(() => branchAnchor(repo));
    const box = useRef(null);
    const search = useRef(null);
    const list = useRef(null);
    // Arrows scroll the list to the row they reach; the mouse does not, or the list would run away under it.
    const keyed = useRef(false);

    // On a phone, a swipe away from where it opens closes it: up, under the top bar's branch.
    useDragToClose(box, {
        dir: anchor?.down ? "up" : "down",
        onClose: closeSheet,
        enabled: BOTTOM_SHEETS.matches,
    });
    const blocked = whyNot();
    // A view that waited for a look at the remote says so when it could not be checked: ahead and behind are old then.
    const unchecked =
        branches?.check?.error === undefined
            ? null
            : `Could not check ${branches.check.name ?? "the remote"}: ${branches.check.error}`;
    // The branch the repository has checked out: the session's folder from the view, a repository under it from its list.
    const current = repo
        ? (branches?.local?.find((branch) => branch.current)?.name ?? null)
        : headLabel(view.branch);
    const needle = query.trim().toLowerCase();
    const matches = (name) => needle === "" || name.toLowerCase().includes(needle);
    // The current branch first, then the rest newest first: Enter on an untouched list keeps the branch.
    const local = (branches?.local ?? [])
        .filter((branch) => matches(branch.name))
        .sort((a, b) => Number(b.current) - Number(a.current));
    const remote = (branches?.remote ?? []).filter((branch) => matches(branch.name));
    const name = asBranchName(query);
    // A name typed that is no branch yet, here or as a remote one (which its own row switches to), can be made.
    const make =
        branches &&
        name !== "" &&
        !branches.local.some((branch) => branch.name === name) &&
        !branches.remote.some((branch) => branch.name.slice(branch.name.indexOf("/") + 1) === name)
            ? name
            : null;
    const rows = [
        ...local.map((branch) => ({ kind: "local", key: `l:${branch.name}`, branch })),
        ...remote.map((branch) => ({ kind: "remote", key: `r:${branch.name}`, branch })),
        ...(make ? [{ kind: "make", key: "make", name: make }] : []),
    ];
    // The list can change while the picker is open.
    const active = Math.max(0, Math.min(picked, rows.length - 1));

    useEffect(() => {
        const place = () => setAnchor(branchAnchor(repo));
        const onKey = (event) => event.key === "Escape" && closeSheet();

        addEventListener("resize", place);
        visualViewport?.addEventListener("resize", place);
        addEventListener("keydown", onKey);
        // Keys go to the picker, not the message box behind it. Phones keep their keyboard down until the search is tapped.
        (coarsePointer ? box.current : search.current)?.focus({ preventScroll: true });

        return () => {
            removeEventListener("resize", place);
            visualViewport?.removeEventListener("resize", place);
            removeEventListener("keydown", onKey);
        };
    }, [repo]);
    // Read each time the picker opens (one opened again while it was closing, or by `/branch name` while open, is the same
    // picker) and when the branch changes while it is open.
    const head = JSON.stringify([view.branch, repo]);

    useEffect(() => {
        if (opened?.type !== "branch") {
            return;
        }

        let live = true;

        setBranches(null);
        setError(null);
        actions.branches(repo).then(
            (each) => live && setBranches(each),
            (failure) => live && setError(failure.message),
        );

        return () => {
            live = false;
        };
    }, [opened, head, repo, reload]);
    useEffect(() => {
        if (opened?.type === "branch" && opened.query !== undefined) {
            setQuery(opened.query);
            setPicked(0);
        }
    }, [opened]);
    useEffect(() => {
        if (!keyed.current) {
            return;
        }

        keyed.current = false;
        list.current?.querySelector(".pop-menu-row.on")?.scrollIntoView({ block: "nearest" });
    }, [active]);

    const pick = (row) => {
        if (row.kind === "local" && row.branch.current) {
            closeSheet();

            return;
        }

        if (row.kind === "local" && row.branch.worktree) {
            notify(
                "info",
                `${row.branch.name} is checked out in ${shortPath(row.branch.worktree, server?.home)}: git switches to it only there.`,
            );

            return;
        }

        if (blocked) {
            notify("error", blocked);

            return;
        }

        const target = {
            ...(row.kind === "remote"
                ? { track: row.branch.name }
                : row.kind === "make"
                  ? { name: row.name, create: true }
                  : { name: row.branch.name }),
            ...(repo === undefined ? {} : { repo }),
        };

        setSwitching(true);
        attempt(async () => {
            const { branch } = await actions.switchBranch(target);

            notify("info", `On ${branch} now.`);

            if (repo !== undefined) {
                dispatchEvent(new CustomEvent("pocket:branch", { detail: { repo } }));
            }

            closeSheet();
        }).then(() => setSwitching(false));
    };

    const rowBody = (each) => {
        if (each.kind === "make") {
            return html`<${Icon} name="plus" size=${14} />
                <span class="pop-menu-row-text">
                    <span class="pop-menu-row-name">Make the branch <span class="mono">${each.name}</span></span>
                    <span class="pop-menu-row-sub">from ${current || "here"}${branches.changed > 0 ? ", with your uncommitted changes" : ""}</span>
                </span>`;
        }

        const { branch } = each;
        const sub =
            each.kind === "local" && branch.worktree
                ? `in another worktree: ${shortPath(branch.worktree, server?.home)}`
                : [branch.subject, branch.at ? timeAgo(branch.at) : "no commits yet"]
                      .filter(Boolean)
                      .join(" · ");

        return html`<span class="pop-menu-row-text">
                <span class="pop-menu-row-name mono">${branch.name}</span>
                <span class="pop-menu-row-sub">${sub}</span>
            </span>
            ${
                each.kind === "local" &&
                html`<${Track}
                upstream=${branch.upstream}
                hint="see the commits in Changes → History"
            />`
            }
            ${each.kind === "local" && branch.current && html`<${Icon} name="check" size=${14} />`}`;
    };

    // Arrows and Enter move through the rows from the search box or the picker itself, not from its other buttons.
    const onKeyDown = (event) => {
        if (
            event.isComposing ||
            rows.length === 0 ||
            (event.target !== search.current && event.target !== box.current)
        ) {
            return;
        }

        // Alt+↑/↓ stays the app's: it switches sessions.
        const step = event.altKey
            ? 0
            : event.key === "ArrowDown"
              ? 1
              : event.key === "ArrowUp"
                ? -1
                : 0;

        if (step !== 0) {
            event.preventDefault();
            keyed.current = true;
            setPicked((active + step + rows.length) % rows.length);
        } else if (event.key === "Enter" && rows[active] && !switching) {
            event.preventDefault();
            pick(rows[active]);
        }
    };

    const row = (each, index, body) => {
        const isCurrent = each.kind === "local" && each.branch.current;
        const rowDisabled = switching || (Boolean(blocked) && !isCurrent);

        return html`<button
            key=${each.key}
            class=${`pop-menu-row ${index === active ? "on" : ""} ${each.branch?.worktree ? "elsewhere" : ""} ${Boolean(blocked) && !isCurrent ? "blocked" : ""}`}
            role="option"
            aria-selected=${isCurrent}
            disabled=${rowDisabled}
            onMouseMove=${() => index !== active && setPicked(index)}
            onClick=${() => pick(each)}
        >
            ${body}
        </button>`;
    };

    return html`<div
        class="overlay pop-overlay"
        onMouseDown=${scrimPress(closeSheet)}
    >
        <section
            class=${`pop-menu branch-picker ${anchor ? (anchor.down ? "down" : "") : "free"}`}
            style=${anchorStyle(anchor)}
            ref=${box}
            role="dialog"
            aria-modal="true"
            aria-label="Branch"
            tabindex="-1"
            onKeyDown=${onKeyDown}
        >
            <div class="grip" aria-hidden="true"></div>
            <header class="pop-menu-head">
                <span>
                    Branch
                    ${repo !== undefined && html`<span class="branch-repo muted small">${repo}</span>`}
                    ${
                        switching &&
                        html` <span class="branch-switching muted small" role="status">
                            <${Spinner} /> Switching…
                        </span>`
                    }
                </span>
                <span class="branch-head mono" title=${repo !== undefined ? `Checked out in ${repo}` : view.branch?.detached ? "No branch: a commit" : "Checked out"}>
                    <${Icon} name="fork" size=${12} /> ${current || (repo !== undefined ? "…" : "none")}
                </span>
            </header>
            <label class="search pop-menu-search">
                <${Icon} name="search" size=${15} />
                <input
                    ref=${search}
                    placeholder="Switch to or make a branch"
                    value=${query}
                    disabled=${switching}
                    autocapitalize="off"
                    autocomplete="off"
                    spellcheck="false"
                    onInput=${(event) => {
                        setQuery(event.currentTarget.value);
                        setPicked(0);
                    }}
                />
            </label>
            ${
                blocked &&
                html`<div class="branch-blocked warn small" role="status">${blocked}</div>`
            }
            <div
                class=${`pop-menu-list ${blocked ? "blocked" : ""}`}
                ref=${list}
                role="listbox"
                aria-label="Branches"
                aria-busy=${!branches && !error ? "true" : undefined}
            >
                ${
                    error &&
                    html`<div class="pop-menu-error" role="alert">
                        <p class="muted pop-menu-note">${error}</p>
                        <button
                            class="button small"
                            type="button"
                            onClick=${() => setReload((count) => count + 1)}
                        >
                            Try again
                        </button>
                    </div>`
                }
                ${
                    !branches &&
                    !error &&
                    html`<div class="pop-menu-loading">
                        <${Loader} label="Reading branches" />
                    </div>`
                }
                ${
                    branches &&
                    rows.length === 0 &&
                    html`<p class="muted pop-menu-note">No branch matches “${query.trim()}”.</p>`
                }
                ${rows.flatMap((each, index) => [
                    each.kind === "remote" &&
                        rows[index - 1]?.kind !== "remote" &&
                        html`<div class="pop-menu-label" key="remote">Remote</div>`,
                    row(each, index, rowBody(each)),
                ])}
            </div>
            ${
                branches &&
                (branches.changed > 0 || branches.more > 0 || unchecked) &&
                html`<div class="pop-menu-foot small">
                    ${unchecked && html`<p class="warn">${unchecked}</p>`}
                    ${
                        !blocked &&
                        branches.changed > 0 &&
                        html`<p class="muted">
                            ${branches.changed} ${branches.changed === 1 ? "file has" : "files have"} uncommitted changes: they come along, unless the other branch changes them too.
                        </p>`
                    }
                    ${
                        branches.more > 0 &&
                        html`<p class="muted">
                            ${`${branches.more.toLocaleString()} older branches are not listed.`}
                        </p>`
                    }
                </div>`
            }
        </section>
    </div>`;
}
