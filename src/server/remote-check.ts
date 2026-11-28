/**
 * A look at a repository's remote: how far a branch is ahead of or behind its remote branch comes from git's
 * remote-tracking refs, which only a fetch moves. So the app fetches now and then, and what Changes and the branch sheet
 * show is not days old. A look answers for a while from what it found (longer after it failed), one runs at a time for
 * each repository, and it never throws: the sheet says why the remote could not be checked, and the rest reads on.
 */
import { basename, dirname, resolve } from "node:path";
import { gitDirOf } from "./branches.ts";
import { git } from "./git.ts";

/** What a look at a repository's remote found. */
export type RemoteCheck = {
    /** The remote the checked-out branch follows, such as `origin`; absent when it follows none, so nothing was fetched. */
    name?: string;
    /** When the look ended, in milliseconds. */
    at: number;
    /** Why it could not be checked, as git said it, in one short line; absent when it worked. */
    error?: string;
};

/** How long a look answers for a read that does not wait for a new one: Changes asks often, as the app runs. */
const KEPT_MS = 3 * 60_000;
/** And after it failed, so a remote that cannot be reached is not asked again every few minutes. */
const FAILED_KEPT_MS = 10 * 60_000;
/** How long it answers a view that waits for it, such as a branch sheet that just opened. */
const OPEN_KEPT_MS = 30_000;
const OPEN_FAILED_KEPT_MS = 60_000;
/** A fetch that takes longer than this failed: a view waiting for it goes on without it. */
const TIMEOUT_MS = 15_000;
/** The checks kept, for the repositories looked at last. */
const MAX_KEPT = 200;
/** The longest failure kept, as the branch sheet says it. */
const MAX_SAID = 160;

const checks = new Map<string, RemoteCheck>();
const running = new Map<string, Promise<RemoteCheck>>();

/** The repository's `.git` folder, which its worktrees share: `.git/worktrees/x` is `.git`. */
function repoKey(cwd: string): string | undefined {
    const gitDir = gitDirOf(cwd);

    if (gitDir === undefined) {
        return undefined;
    }

    const dir = resolve(gitDir);

    return basename(dirname(dir)) === "worktrees" ? dirname(dirname(dir)) : dir;
}

/** The remote the checked-out branch follows, as git names it; empty for a detached HEAD, or a branch that follows none. */
async function upstreamRemote(cwd: string): Promise<string> {
    const branch = (
        await git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], { allowExit: [1] })
    ).trim();

    if (branch === "") {
        return "";
    }

    const name = (
        await git(cwd, ["for-each-ref", "--format=%(upstream:remotename)", `refs/heads/${branch}`])
    ).trim();

    // `.` is the branch itself: it follows a local branch, not a remote one.
    return name === "." ? "" : name;
}

/** What git said, cut to one line for the sheet. */
function said(error: unknown): string {
    const text = error instanceof Error ? error.message : String(error);
    const line =
        text
            .split("\n")
            .map((each) => each.trim())
            .find((each) => each !== "") ?? "it failed";

    return line.length > MAX_SAID ? `${line.slice(0, MAX_SAID - 1)}…` : line;
}

/** Fetch the remote that branch follows: with no upstream there is nothing to compare with, so nothing to fetch. */
async function look(cwd: string): Promise<RemoteCheck> {
    const name = await upstreamRemote(cwd);

    if (name === "") {
        return { at: Date.now() };
    }

    try {
        // `--prune` so a branch deleted on the remote is `gone` here, not one the last fetch still remembers.
        await git(
            cwd,
            ["fetch", "--quiet", "--prune", "--no-tags", "--no-recurse-submodules", "--", name],
            {
                timeoutMs: TIMEOUT_MS,
                // The server has nobody at a terminal to answer git, and an ssh key with a passphrase must fail, not wait.
                env: { GIT_TERMINAL_PROMPT: "0" },
            },
        );
    } catch (error) {
        return { name, at: Date.now(), error: said(error) };
    }

    return { name, at: Date.now() };
}

function keep(key: string, check: RemoteCheck): void {
    checks.delete(key);
    checks.set(key, check);

    while (checks.size > MAX_KEPT) {
        checks.delete(checks.keys().next().value!);
    }
}

/** One look for a repository, shared by everyone who asks while it runs, and kept for a while after it ends. */
function start(key: string, cwd: string): Promise<RemoteCheck> {
    const pending = look(cwd)
        .catch((error: unknown): RemoteCheck => ({ at: Date.now(), error: said(error) }))
        .then((check) => {
            keep(key, check);

            return check;
        })
        .finally(() => {
            if (running.get(key) === pending) {
                running.delete(key);
            }
        });

    running.set(key, pending);

    return pending;
}

/** How long a check answers with what it found. */
function holdFor(known: RemoteCheck | undefined, wait: boolean): number {
    if (wait) {
        return known?.error === undefined ? OPEN_KEPT_MS : OPEN_FAILED_KEPT_MS;
    }

    return known?.error === undefined ? KEPT_MS : FAILED_KEPT_MS;
}

/**
 * Look at the remote `cwd`'s branch follows, unless a look is fresh enough, and say what is known (or nothing for a folder
 * that is in no repository). `wait` is for a view that wants fresh numbers and can wait: the branch sheet that just opened,
 * or Changes asked for a look.
 */
export async function checkRemote(
    cwd: string,
    options: { wait?: boolean } = {},
): Promise<RemoteCheck | undefined> {
    const key = repoKey(cwd);

    if (key === undefined) {
        return undefined;
    }

    const known = checks.get(key);

    if (known !== undefined && Date.now() - known.at < holdFor(known, options.wait === true)) {
        return known;
    }

    return running.get(key) ?? start(key, cwd);
}

/**
 * Start a look at the remote and go on, for a read that asks often (Changes): what was found is there for the next look.
 * The look says nothing on its own: a failure is kept, and the branch sheet is where a person sees it.
 */
export function checkRemoteSoon(cwd: string): void {
    void checkRemote(cwd).catch(() => undefined);
}
