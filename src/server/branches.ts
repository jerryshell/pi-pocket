/**
 * A session's git branch: the one its folder has checked out, read from the repository's HEAD file so a view can show
 * it on every update, and the branches it could switch to, for the branch sheet. Switching is `git switch`: changes
 * not yet committed go along to the other branch, and git refuses when the switch would overwrite them.
 */
import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseStatus, parseTrack, type Upstream } from "./changes.ts";
import { CHECKOUT_TIMEOUT_MS, git as runGit, GitError } from "./git.ts";
import type { RemoteCheck } from "./remote-check.ts";

/** What a folder has checked out: a branch (one with no commits yet included), or a commit with no branch. */
export type Head = { branch: string } | { detached: string };

export type LocalBranch = {
    name: string;
    current: boolean;
    /** When its last commit was made, in milliseconds; absent for a branch with no commits yet. */
    at?: number;
    subject?: string;
    /** The remote branch it follows: how far ahead and behind it is, or `gone` when the remote branch was deleted. */
    upstream?: Upstream;
    /** The folder of another worktree that has it checked out: git switches to it only there. */
    worktree?: string;
};

export type RemoteBranch = { name: string; at: number; subject: string };

/** One commit of a repository's checked-out branch. */
export type Commit = {
    /** The whole id. */
    hash: string;
    /** Its first 7 characters, as git shows it. */
    short: string;
    subject: string;
    author: string;
    /** When it was committed, in milliseconds. */
    at: number;
};

export type Branches = {
    head: Head | undefined;
    /** Newest first, at most `MAX_BRANCHES`. */
    local: LocalBranch[];
    /** Remote branches with no local branch of their name: switching to one makes a local branch that follows it. */
    remote: RemoteBranch[];
    /** Branches left out of the lists, past the most each shows. */
    more: number;
    /** Files with changes not yet committed, which go along to the branch switched to. */
    changed: number;
    /**
     * What a look at the remote found as the sheet opened (`remote-check.ts`): how far ahead or behind a branch is comes
     * from refs only a fetch moves, so the sheet waits for one, and says when the remote could not be checked.
     */
    check?: RemoteCheck;
};

/** The most branches each list has, newest first: the picker searches what it has. */
const MAX_BRANCHES = 1000;

/** The commits a look lists by default, and the most it may ask for: a phone shows a screenful at a time. */
export const COMMITS_SHOWN = 50;
const MAX_COMMITS = 200;
const GIT_TIMEOUT_MS = 15_000;
const git = (cwd: string, args: string[]) => runGit(cwd, args, { timeoutMs: GIT_TIMEOUT_MS });

/**
 * Where a folder's repository keeps its files: `.git` in it or a folder above, or where a worktree's `.git` file says.
 * Never throws: views ask on every update, and a folder that cannot be read (no permission, a link in a loop, a lost
 * mount) is in no repository as far as they can tell.
 */
export function gitDirOf(cwd: string): string | undefined {
    for (let folder = cwd; ; folder = dirname(folder)) {
        const dotGit = join(folder, ".git");

        try {
            const found = statSync(dotGit, { throwIfNoEntry: false });

            if (found?.isDirectory()) {
                return dotGit;
            }

            if (found?.isFile()) {
                const pointer = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, "utf8"));

                return pointer ? resolve(folder, pointer[1]!.trim()) : undefined;
            }
        } catch {
            return undefined;
        }

        if (dirname(folder) === folder) {
            return undefined;
        }
    }
}

/** What a repository has checked out, from its HEAD file, without running git. */
export function headOf(gitDir: string): Head | undefined {
    let head: string;

    try {
        head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    } catch {
        return undefined;
    }

    const ref = /^ref: refs\/heads\/(.+)$/.exec(head);

    if (ref) {
        return { branch: ref[1]! };
    }

    return /^[0-9a-f]{40,64}$/.test(head) ? { detached: head.slice(0, 7) } : undefined;
}

/** The branches of the repository `cwd` is in, for the branch sheet. */
export async function branchesIn(cwd: string): Promise<Branches> {
    const gitDir = gitDirOf(cwd);
    const head = gitDir === undefined ? undefined : headOf(gitDir);
    const checkedOut = head !== undefined && "branch" in head ? head.branch : undefined;
    const fields = [
        "%(refname)",
        "%(committerdate:unix)",
        "%(subject)",
        "%(upstream:short)",
        "%(upstream:track,nobracket)",
        "%(worktreepath)",
    ];
    const [refs, status] = await Promise.all([
        git(cwd, [
            "for-each-ref",
            "--sort=-committerdate",
            // Every field ends in NUL, so a newline in one (a worktree's folder can have one) is just text.
            `--format=${fields.join("%00")}%00`,
            "refs/heads",
            "refs/remotes",
        ]),
        git(cwd, ["status", "--porcelain=v1", "-z"]),
    ]);
    const local: LocalBranch[] = [];
    const remote: RemoteBranch[] = [];

    const values = refs.split("\0");

    for (let index = 0; index + fields.length <= values.length; index += fields.length) {
        const [first = "", at = "", subject = "", upstream = "", track = "", worktree = ""] =
            values.slice(index, index + fields.length);
        // Git ends each ref's line with a newline, which starts the next one's first field.
        const ref = first.replace(/^\n/, "");

        if (ref.startsWith("refs/heads/")) {
            const name = ref.slice("refs/heads/".length);
            const current = name === checkedOut;

            local.push({
                name,
                current,
                at: Number(at) * 1000,
                subject,
                ...(upstream === "" ? {} : { upstream: { name: upstream, ...parseTrack(track) } }),
                // Checked out in another worktree, as this folder's own branch is in this one.
                ...(worktree === "" || current ? {} : { worktree }),
            });
        } else if (ref.startsWith("refs/remotes/") && !ref.endsWith("/HEAD")) {
            remote.push({
                name: ref.slice("refs/remotes/".length),
                at: Number(at) * 1000,
                subject,
            });
        }
    }

    // A branch with no commits yet has no ref to list.
    if (checkedOut !== undefined && !local.some((branch) => branch.current)) {
        local.unshift({ name: checkedOut, current: true });
    }

    // A remote branch that a local one follows, or shares its name with, is that branch.
    const known = new Set(local.flatMap((branch) => [branch.name, branch.upstream?.name]));
    const others = remote.filter(
        (branch) => !known.has(branch.name) && !known.has(localName(branch.name)),
    );

    return {
        head,
        local: local.slice(0, MAX_BRANCHES),
        remote: others.slice(0, MAX_BRANCHES),
        more: Math.max(0, local.length - MAX_BRANCHES) + Math.max(0, others.length - MAX_BRANCHES),
        changed: parseStatus(status).length,
    };
}

/** The local name for a remote branch: `origin/fix/login` is `fix/login`. */
export const localName = (remote: string) => remote.slice(remote.indexOf("/") + 1);

/** The fields a commit is read as, each followed by NUL, so a name with a newline in it is just text. */
const COMMIT_FIELDS = ["%H", "%h", "%an", "%at", "%s"];

/** `git log`'s output in those fields, as commits, newest first. */
function parseLog(output: string): Commit[] {
    const values = output.split("\0");
    const commits: Commit[] = [];

    for (
        let index = 0;
        index + COMMIT_FIELDS.length <= values.length;
        index += COMMIT_FIELDS.length
    ) {
        const [first = "", short = "", author = "", at = "", subject = ""] = values.slice(
            index,
            index + COMMIT_FIELDS.length,
        );
        // Git ends each record's line with a newline, which starts the next one's first field.
        const hash = first.replace(/^\n/, "");

        if (hash === "") {
            continue;
        }

        commits.push({ hash, short, author, at: Number(at) * 1000, subject });
    }

    return commits;
}

/** The commits `git log` lists for a revision or a range, newest first: `HEAD`, or `HEAD..origin/main`. */
async function logIn(folder: string, range: string, count: number): Promise<Commit[]> {
    const output = await git(folder, [
        "log",
        `--max-count=${count}`,
        `--format=${COMMIT_FIELDS.join("%x00")}%x00`,
        range,
        "--",
    ]);

    return parseLog(output);
}

/** Whether there is a commit to list: `git log` fails on a repository with no history yet. */
const hasHead = (folder: string): Promise<boolean> =>
    git(folder, ["rev-parse", "--verify", "--quiet", "HEAD"]).then(
        () => true,
        () => false,
    );

/** How many commits a look lists at most: a view shows a screenful, and the count beyond is all it says. */
function countFor(limit: number): number {
    return Math.max(1, Math.min(MAX_COMMITS, Math.floor(limit) || COMMITS_SHOWN));
}

/**
 * The commits of the branch a repository has checked out, newest first, up to `limit` (at most `MAX_COMMITS`). A
 * repository with no commit yet has none: `git log` fails on one, which is no problem to report.
 */
export async function commitsIn(folder: string, limit = COMMITS_SHOWN): Promise<Commit[]> {
    if (!(await hasHead(folder))) {
        return [];
    }

    return logIn(folder, "HEAD", countFor(limit));
}

/** What waits on the remote and what waits here, for the ↑ and ↓ beside a branch. */
export type UpstreamCommits = {
    /** The remote branch the checked-out branch follows, such as `origin/main`; absent when it follows none. */
    upstream?: string;
    /** Newest first: commits the remote branch has that this one does not. */
    incoming: Commit[];
    /** Newest first: commits this branch has that the remote branch does not. */
    outgoing: Commit[];
};

/** The remote branch the checked-out branch follows, as git shortens it (`origin/main`); none for a detached HEAD or no upstream. */
async function upstreamOf(folder: string): Promise<string | undefined> {
    const branch = (
        await git(folder, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "")
    ).trim();

    if (branch === "") {
        return undefined;
    }

    const short = (
        await git(folder, ["for-each-ref", "--format=%(upstream:short)", `refs/heads/${branch}`])
    ).trim();

    return short === "" ? undefined : short;
}

/**
 * The commits between the branch a repository has checked out and the remote branch it follows: those the remote has
 * and this one does not, and the other way. Empty for a branch that follows no remote branch, or before the first
 * commit; a remote branch that is gone has nothing to list.
 */
export async function upstreamCommitsIn(
    folder: string,
    limit = COMMITS_SHOWN,
): Promise<UpstreamCommits> {
    const upstream = await upstreamOf(folder);
    const count = countFor(limit);

    if (upstream === undefined) {
        return { incoming: [], outgoing: [] };
    }

    if (!(await hasHead(folder))) {
        return { upstream, incoming: [], outgoing: [] };
    }

    const empty: Commit[] = [];
    const [incoming, outgoing] = await Promise.all([
        logIn(folder, `HEAD..${upstream}`, count).catch(() => empty),
        logIn(folder, `${upstream}..HEAD`, count).catch(() => empty),
    ]);

    return { upstream, incoming, outgoing };
}

/** Whether git takes a name for a branch: no spaces, no `..`, not starting with `-`, and the rest of git's rules. */
export async function validBranchName(cwd: string, name: string): Promise<boolean> {
    if (name === "" || name.startsWith("-")) {
        return false;
    }

    return git(cwd, ["check-ref-format", "--branch", name]).then(
        () => true,
        () => false,
    );
}

/** Whether `name` (such as `origin/fix`) is one of the repository's remote branches. */
export async function isRemoteBranch(cwd: string, name: string): Promise<boolean> {
    if (name === "" || name.startsWith("-")) {
        return false;
    }

    return git(cwd, ["rev-parse", "--verify", "--quiet", `refs/remotes/${name}^{commit}`]).then(
        () => true,
        () => false,
    );
}

/**
 * Switch the folder `cwd` to a branch: one there already, a new one made from what is checked out (`create`), or a
 * new one following a remote branch (`track`, such as `origin/fix`, which `isRemoteBranch` has checked). Git's own
 * words say why it could not.
 */
export async function switchBranch(
    cwd: string,
    target: { name: string; create?: boolean; track?: string },
): Promise<void> {
    const args =
        target.track !== undefined
            ? // As a whole ref the remote branch cannot be taken for an option.
              ["switch", "--create", target.name, "--track", `refs/remotes/${target.track}`]
            : target.create === true
              ? ["switch", "--create", target.name]
              : ["switch", "--no-guess", target.name];

    try {
        // Stopped halfway, it would leave files of both branches.
        await runGit(cwd, args, {
            timeoutMs: CHECKOUT_TIMEOUT_MS,
            purpose: "switch the branch",
        });
    } catch (error) {
        throw new GitError(
            error instanceof Error ? cleanMessage(error.message) : String(error),
            error instanceof GitError ? error.exitCode : undefined,
        );
    }
}

/** Git's message without its hints and its closing "Aborting": what went wrong, and the files it names. */
function cleanMessage(message: string): string {
    return message
        .split("\n")
        .filter((line) => !/^(hint:|Aborting$)/.test(line.trim()))
        .map((line) => line.replace(/^(error|fatal): /, ""))
        .join("\n")
        .trim();
}
