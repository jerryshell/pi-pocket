/**
 * What changed in a session's folder, to review on a phone: the files Pi wrote or edited in the session (read from
 * its tool calls, so nothing new is stored), and, when the folder is in a git repository, every uncommitted change
 * there, with each file's diff on request. A folder that is in no repository but holds some, as a folder of checkouts
 * does, is reviewed one of them at a time.
 */
import { constants, type Stats, realpathSync } from "node:fs";
import { access, lstat, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { GitError, type GitOptions, git as runGit } from "./git.ts";
import type { ClientEntry } from "./projection.ts";

/** How a file changed, as git sees it: `new` is a file git does not track yet. */
export type ChangeKind = "modified" | "added" | "deleted" | "renamed" | "new";

export type ChangedFile = {
    /** Relative to the repository's top folder. */
    path: string;
    kind: ChangeKind;
    /** Lines added and removed; absent for binary files or when a count could not be read. */
    added?: number;
    removed?: number;
    /** Pi wrote or edited it in this session. */
    byPi: boolean;
    /**
     * Changes whenever the file does (its size and modification time), so a browser knows its diff is new even when
     * the counts stay the same; absent for a file that is gone.
     */
    version?: string;
};

export type Changes = {
    /**
     * The repository the folder is in, absent when it is in none: its top folder, its branch (the one to come before
     * the first commit), how far that is from its remote branch, and `head`, the last commit's id, which the diffs are
     * against. `head` is absent before the first commit, and `upstream` until the branch follows a remote one.
     */
    repo?: { root: string; branch?: string; upstream?: Upstream; head?: string };
    files: ChangedFile[];
    /** Changed files left out of `files`, past the most it lists. */
    more: number;
    /** Files Pi wrote or edited that git shows no change for (committed since, or no repository), with Pi's last call. */
    piOnly: { path: string; entryId: number }[];
    /**
     * The repositories right under a folder that is in none, each with how many files changed in it: Changes reviews
     * one of them at a time. Absent for a folder in a repository, or one that holds no repository.
     */
    repos?: RepoChange[];
    /** The repository under the folder that `repo` and `files` are of, when the folder is in none. */
    scope?: string;
};

/** How far a branch is from the remote branch it follows: `gone` when that branch was deleted there. */
export type Upstream = { name: string; ahead: number; behind: number; gone: boolean };

/** A repository right under the session's folder: what it has checked out, and how many files changed in it. */
export type RepoChange = {
    name: string;
    files: number;
    /** The branch checked out (the one to come before the first commit too); absent with a commit checked out. */
    branch?: string;
    /** The remote branch that one follows, and how far apart they are. */
    upstream?: Upstream;
};

const MAX_FILES = 500;
/** Repositories listed under one folder at most: past these, a folder is not reviewed from here. */
const MAX_REPOS = 20;
/** Folders never looked into for repositories: a program's packages, one set for each project. */
const PACKAGES = new Set(["node_modules"]);
const MAX_DIFF = 300_000;
/** Untracked files are counted again on every look, so a larger one keeps its count unknown. */
const MAX_COUNTED_BYTES = 2_000_000;
/** Upper bound on binary-split fallback batches if files vanish or become unreadable mid-look. */
const MAX_FALLBACK_BATCHES = 32;
const GIT_TIMEOUT_MS = 15_000;

/** Git for Changes: quick, with room for a long diff. */
const git = (cwd: string, args: string[], options: GitOptions = {}) =>
    runGit(cwd, args, { timeoutMs: GIT_TIMEOUT_MS, maxBuffer: MAX_DIFF * 4, ...options });
/**
 * Diffs as the viewer reads them, whatever a person's git config says: no external diff program or text conversion, no
 * colors, and git's usual `a/` and `b/` before the paths (`diff.mnemonicPrefix` and `diff.noprefix` change them).
 * Patch requests also ask for three context lines (`web/diff.js`); counts must not request patch output.
 */
const DIFF_FLAGS = [
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--src-prefix=a/",
    "--dst-prefix=b/",
];

const EDITORS = new Set(["write", "edit"]);
/** The codemode tool's name (`extensions/codemode.ts`): its results list the calls a script made. */
const CODEMODE = "codemode";

/** Resolve a possibly missing path through its nearest existing ancestor. */
function realpathWithMissingTail(path: string): string {
    const missing: string[] = [];
    let ancestor = path;

    while (true) {
        try {
            return resolve(realpathSync(ancestor), ...missing);
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;

            if (code !== "ENOENT" && code !== "ENOTDIR") {
                return path;
            }

            const parent = dirname(ancestor);

            if (parent === ancestor) {
                return path;
            }

            missing.unshift(basename(ancestor));
            ancestor = parent;
        }
    }
}

/** Resolve a recorded tool path lexically, canonicalizing it only for repository-backed sessions. */
function piEditPath(cwd: string, path: string, canonicalize: boolean): string {
    const absolute = resolve(cwd, path);

    if (!canonicalize) {
        return absolute;
    }

    return realpathWithMissingTail(absolute);
}

/**
 * The files Pi wrote or edited, by absolute path, with the newest of its replies that did: its own calls that did not
 * fail, and the ones its codemode scripts made, which their results list.
 */
function piEdits(
    entries: readonly ClientEntry[],
    cwd: string,
    canonicalize = false,
): Map<string, number> {
    const edits = new Map<string, number>();
    /** The reply that made each tool call, by call id. */
    const callers = new Map<string, number>();
    /** Calls whose results are errors: an edit that could not find its text changed nothing. */
    const failed = new Set(
        entries.flatMap((entry) =>
            entry.kind === "toolResult" && entry.isError ? [entry.callId] : [],
        ),
    );

    for (const entry of entries) {
        if (entry.kind === "assistant") {
            for (const block of entry.blocks) {
                if (block.type !== "toolCall") {
                    continue;
                }

                callers.set(block.id, entry.id);
                const path = block.args.path;

                if (
                    EDITORS.has(block.name) &&
                    !failed.has(block.id) &&
                    typeof path === "string" &&
                    path !== ""
                ) {
                    edits.set(piEditPath(cwd, path, canonicalize), entry.id);
                }
            }
        } else if (entry.kind === "toolResult" && entry.name === CODEMODE) {
            const calls = (entry.details as { calls?: unknown } | undefined)?.calls;

            if (!Array.isArray(calls)) {
                continue;
            }

            for (const call of calls as { name?: unknown; status?: unknown; path?: unknown }[]) {
                if (
                    typeof call.name !== "string" ||
                    !EDITORS.has(call.name) ||
                    call.status !== "ok" ||
                    typeof call.path !== "string" ||
                    call.path === ""
                ) {
                    continue;
                }

                edits.set(
                    piEditPath(cwd, call.path, canonicalize),
                    callers.get(entry.callId) ?? entry.id,
                );
            }
        }
    }

    return edits;
}

/**
 * The part of an entry that `piEdits` reads, or nothing when it reads none: what a session keeps of its history between
 * looks (`workspace.ts`), so each look reads only the entries added since.
 */
export function editFacts(entry: ClientEntry): ClientEntry | undefined {
    if (entry.kind === "assistant") {
        const blocks = entry.blocks.flatMap((block) =>
            block.type === "toolCall" && (EDITORS.has(block.name) || block.name === CODEMODE)
                ? [{ ...block, args: { path: block.args.path } }]
                : [],
        );

        return blocks.length === 0 ? undefined : { id: entry.id, kind: "assistant", blocks };
    }

    if (entry.kind === "toolResult" && (entry.isError || entry.name === CODEMODE)) {
        const { id, kind, callId, name, isError } = entry;
        const calls = (entry.details as { calls?: unknown } | undefined)?.calls;
        const details = Array.isArray(calls)
            ? {
                  calls: (calls as unknown[]).flatMap((call) => {
                      if (typeof call !== "object" || call === null) {
                          return [];
                      }

                      const { name, status, path } = call as Record<string, unknown>;

                      return [{ name, status, path }];
                  }),
              }
            : undefined;

        return { id, kind, callId, name, isError, text: "", details };
    }

    return undefined;
}

function kindOf(code: string): ChangeKind {
    if (code === "??") {
        return "new";
    }

    if (code.includes("R")) {
        return "renamed";
    }

    if (code.includes("A")) {
        return "added";
    }

    if (code.includes("D")) {
        return "deleted";
    }

    return "modified";
}

/** `git status --porcelain=v1 -z`: each change, and the path a renamed or copied file had (`from`), in a field of its own. */
export function parseStatus(output: string): { code: string; path: string; from?: string }[] {
    const fields = output.split("\0");
    const changes: { code: string; path: string; from?: string }[] = [];

    for (let at = 0; at < fields.length; at++) {
        const field = fields[at]!;

        // `git status --branch` puts the branch first: "## master...origin/master [ahead 1]".
        if (field.startsWith("## ")) {
            continue;
        }

        if (field.length < 4) {
            continue;
        }

        const code = field.slice(0, 2);
        const path = field.slice(3);

        if (code.includes("R") || code.includes("C")) {
            at++;
            changes.push({ code, path, from: fields[at] });
        } else {
            changes.push({ code, path });
        }
    }

    return changes;
}

/** `git diff --numstat -z`: lines added and removed per path; binary files have none. */
export function parseNumstat(output: string): Map<string, { added?: number; removed?: number }> {
    const fields = output.split("\0");
    const counts = new Map<string, { added?: number; removed?: number }>();

    for (let at = 0; at < fields.length; at++) {
        const [added = "", removed = "", ...parts] = fields[at]!.split("\t");
        const path = parts.join("\t");

        if (added === "") {
            continue;
        }

        // A rename leaves the path empty and gives the old and the new one as the next two fields.
        const name = path === "" ? fields[(at += 2)] : path;

        if (name === undefined) {
            break;
        }

        counts.set(name, added === "-" ? {} : { added: Number(added), removed: Number(removed) });
    }

    return counts;
}

async function statNoFollow(file: string): Promise<Stats | undefined> {
    try {
        return await lstat(file);
    } catch {
        return undefined;
    }
}

/** Whether a regular file is readable right now, so a `chmod 000` file does not fail a whole batch. */
async function isReadable(file: string): Promise<boolean> {
    try {
        await access(file, constants.R_OK);

        return true;
    } catch {
        return false;
    }
}

/** Where a folder is in its repository, as git writes paths: `app/` for the folder app, empty at the top. */
async function prefixOf(cwd: string): Promise<string> {
    return (await git(cwd, ["rev-parse", "--show-prefix"])).trim();
}

/**
 * The repositories right under a folder, by name: checkouts that someone made in it, as `~/projects` often holds.
 * Only one deep, without hidden folders or `node_modules`, and at most `MAX_REPOS`. A folder that is itself in a
 * repository has no use for them: its changes are the repository's, wherever they are under it.
 */
export async function reposUnder(cwd: string): Promise<string[]> {
    const entries = await readdir(cwd, { withFileTypes: true }).catch(() => []);
    const names: string[] = [];

    for (const entry of entries) {
        if (names.length >= MAX_REPOS) {
            break;
        }

        if (!entry.isDirectory() || entry.name.startsWith(".") || PACKAGES.has(entry.name)) {
            continue;
        }

        // `.git` is a folder in a checkout of its own, and a file in a worktree or a submodule.
        const repository = await lstat(join(cwd, entry.name, ".git")).then(
            () => true,
            () => false,
        );

        if (repository) {
            names.push(entry.name);
        }
    }

    return names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** How far a branch is from its upstream, as git writes it: "ahead 2, behind 1", or "gone". */
export function parseTrack(track: string): Omit<Upstream, "name"> {
    return {
        ahead: Number(/ahead (\d+)/.exec(track)?.[1] ?? 0),
        behind: Number(/behind (\d+)/.exec(track)?.[1] ?? 0),
        gone: track === "gone",
    };
}

/**
 * A `git status --porcelain=v1 --branch` header, such as "## master...origin/master [ahead 1]", as a branch and the
 * remote branch it follows. Before the first commit git names the branch to come; a commit checked out names none.
 */
function readStatusHead(header: string): { branch?: string; upstream?: Upstream } {
    if (!header.startsWith("## ")) {
        return {};
    }

    const text = header.slice(3);

    // "HEAD (no branch)": a commit is checked out, so there is no branch to name.
    if (text === "HEAD (no branch)") {
        return {};
    }

    const unborn = /^No commits yet on (.+)$/.exec(text);

    if (unborn !== null) {
        return { branch: unborn[1]! };
    }

    // A branch name cannot hold "..", so the first "..." is the one before its upstream.
    const tracked = / \[(.*)\]$/.exec(text);
    const rest = tracked === null ? text : text.slice(0, tracked.index);
    const at = rest.indexOf("...");

    if (at === -1) {
        return { branch: rest };
    }

    return {
        branch: rest.slice(0, at),
        upstream: { name: rest.slice(at + 3), ...parseTrack(tracked?.[1] ?? "") },
    };
}

/**
 * What a repository right under a folder says in the list of them: how many files changed, the branch checked out, and
 * how far that is from the remote branch it follows. One `git status` reads all three.
 */
export async function repoState(root: string): Promise<Omit<RepoChange, "name">> {
    const status = await git(root, [
        "status",
        "--porcelain=v1",
        "-z",
        "--branch",
        "--untracked-files=all",
    ]);

    return {
        files: parseStatus(status).length,
        ...readStatusHead(status.slice(0, status.indexOf("\0"))),
    };
}

/**
 * Count untracked (or pre-initial-commit) files with Git in one batch using a private temporary `GIT_INDEX_FILE`:
 * `git add -N` + `git diff --numstat -z`. Keeps Git's exact attributes, binary detection, symlinks (without
 * following them), CRLF, and unusual-path handling without firing hooks, writing `.git/sharedindex.*`, touching
 * `.git/index`, or spawning one process per file.
 */
async function countUntracked(
    root: string,
    paths: readonly string[],
    counts: Map<string, { added?: number; removed?: number }>,
): Promise<void> {
    if (paths.length === 0) {
        return;
    }

    let tempDir: string;

    try {
        tempDir = await mkdtemp(join(tmpdir(), "pocket-changes-"));
    } catch {
        // Without a writable temp directory, keep every row and leave untracked counts unknown.
        return;
    }

    const objectDir = join(tempDir, "objects");
    const tempConfig = ["-c", "core.sparseCheckout=false", "-c", "core.splitIndex=false"];
    let attempt = 0;
    let fallbacks = 0;

    const runBatch = async (batch: readonly string[]): Promise<void> => {
        const indexFile = join(tempDir, `index-${attempt++}`);
        const env = { GIT_INDEX_FILE: indexFile, GIT_OBJECT_DIRECTORY: objectDir };
        const input = Buffer.from(`${batch.join("\0")}\0`, "utf8");

        try {
            await git(
                root,
                [...tempConfig, "add", "-N", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"],
                { env, input, safeReadOnly: true },
            );
            const output = await git(
                root,
                [...tempConfig, "diff", "--numstat", "-z", "--no-renames", ...DIFF_FLAGS],
                { env, safeReadOnly: true },
            );

            for (const [path, count] of parseNumstat(output)) {
                counts.set(path, count);
            }
        } catch (error) {
            // A file can disappear or become unreadable after status; isolate it without losing other counts.
            if (
                batch.length <= 1 ||
                !(error instanceof GitError) ||
                error.exitCode === undefined ||
                fallbacks >= MAX_FALLBACK_BATCHES
            ) {
                return;
            }

            fallbacks++;
            const mid = Math.floor(batch.length / 2);

            await runBatch(batch.slice(0, mid));
            await runBatch(batch.slice(mid));
        }
    };

    try {
        await mkdir(objectDir);
        await runBatch(paths);
    } catch {
        return;
    } finally {
        await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
}

export type RepoChangedFile = Omit<ChangedFile, "byPi">;

export type RepoChanges = {
    repo: { root: string; branch?: string; upstream?: Upstream; head?: string };
    files: RepoChangedFile[];
    more: number;
};

/**
 * The uncommitted changes of a folder's git repository without session-specific `piEdits` overlay, or undefined when
 * `cwd` is not inside a repository. Safe to share only across callers admitted before `beforeSnapshot` runs, with the
 * exact same `(cwd, onlyHere)`.
 */
export async function repoChangesIn(
    cwd: string,
    onlyHere = false,
    beforeSnapshot?: () => void,
): Promise<RepoChanges | undefined> {
    let root: string;

    try {
        root = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
    } catch {
        return undefined;
    }

    beforeSnapshot?.();

    const { head } = await git(root, [
        "rev-parse",
        "HEAD^{commit}",
        "--abbrev-ref",
        "HEAD",
        "--",
    ]).then(
        (output) => {
            const [id = ""] = output.split(/\r?\n/);

            return { head: id.trim() || undefined };
        },
        () => ({ head: undefined }),
    );
    const statusOutput = await git(root, [
        "status",
        "--porcelain=v1",
        "-z",
        "--branch",
        "--untracked-files=all",
    ]);
    const { branch, upstream } = readStatusHead(statusOutput.slice(0, statusOutput.indexOf("\0")));
    const prefix = onlyHere ? await prefixOf(cwd) : "";
    const changed = parseStatus(statusOutput).filter(({ path }) => path.startsWith(prefix));
    const status = changed.slice(0, MAX_FILES);
    // Without a first commit there is nothing to compare with: every file is new.
    const hasTrackedChanges = head !== undefined && status.some(({ code }) => code !== "??");
    const counts = hasTrackedChanges
        ? parseNumstat(await git(root, ["diff", "HEAD", "--numstat", "-z", ...DIFF_FLAGS]))
        : new Map<string, { added?: number; removed?: number }>();
    const stats = await Promise.all(status.map(({ path }) => statNoFollow(join(root, path))));
    const uncountedCandidates: { path: string; info: Stats }[] = [];

    for (let index = 0; index < status.length; index++) {
        const entry = status[index]!;
        const info = stats[index];

        if (
            (entry.code === "??" || head === undefined) &&
            info !== undefined &&
            (info.isFile() || info.isSymbolicLink()) &&
            info.size <= MAX_COUNTED_BYTES
        ) {
            uncountedCandidates.push({ path: entry.path, info });
        }
    }

    const readable = await Promise.all(
        uncountedCandidates.map(({ path, info }) =>
            info.isFile() ? isReadable(join(root, path)) : Promise.resolve(true),
        ),
    );
    const uncounted = uncountedCandidates
        .filter((_, index) => readable[index])
        .map(({ path }) => path);

    await countUntracked(root, uncounted, counts);

    const files = status.map(({ code, path }, index): RepoChangedFile => {
        const info = stats[index];
        const version = info === undefined ? undefined : `${info.size}:${info.mtimeMs}`;

        return {
            path,
            kind: kindOf(code),
            ...counts.get(path),
            ...(version === undefined ? {} : { version }),
        };
    });

    return {
        repo: {
            root,
            ...(branch === undefined ? {} : { branch }),
            ...(upstream === undefined ? {} : { upstream }),
            ...(head === undefined ? {} : { head }),
        },
        files,
        more: changed.length - status.length,
    };
}

/** Which of a repository's changes are Pi's. It follows links, so the server calls it through `folders.ts`. */
export function attachPiEdits(
    snapshot: RepoChanges | undefined,
    cwd: string,
    entries: readonly ClientEntry[],
): Changes {
    if (snapshot === undefined) {
        const edits = piEdits(entries, cwd);

        return {
            files: [],
            more: 0,
            piOnly: [...edits].map(([path, entryId]) => ({ path, entryId })),
        };
    }

    const { root } = snapshot.repo;
    const edits = piEdits(entries, cwd, true);
    const files = snapshot.files.map((file): ChangedFile => ({
        ...file,
        byPi: edits.has(join(root, file.path)),
    }));
    const shown = new Set(files.map((file) => join(root, file.path)));
    const piOnly = [...edits]
        .filter(([path]) => !shown.has(path))
        .map(([path, entryId]) => ({ path: relative(root, path), entryId }));

    return {
        repo: snapshot.repo,
        files,
        more: snapshot.more,
        piOnly,
    };
}

/**
 * The changes in a folder's repository, with the files Pi edited according to `entries`. `onlyHere` leaves out the
 * changes outside the folder: someone invited to one session sees its files only.
 */
export async function changesIn(
    cwd: string,
    entries: readonly ClientEntry[],
    onlyHere = false,
): Promise<Changes> {
    return attachPiEdits(await repoChangesIn(cwd, onlyHere), cwd, entries);
}

/**
 * The diff of one changed file of the repository `cwd` is in, against the last commit; a new file's whole content.
 * Only files that git lists as changed: the path cannot point anywhere else. With `onlyHere`, only files in `cwd`.
 */
export async function diffOf(cwd: string, path: string, onlyHere = false): Promise<string> {
    const root = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
    const change = parseStatus(
        await git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
    ).find((each) => each.path === path);

    // A file outside the folder is as unknown as one without changes.
    if (change === undefined || (onlyHere && !path.startsWith(await prefixOf(cwd)))) {
        throw new Error("That file has no uncommitted changes");
    }

    const hasHead = await git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]).then(
        () => true,
        () => false,
    );
    // `--no-index` exits with 1 when the files differ, which is the point. A renamed file is both its paths: given
    // both, git shows what changed in it, not a whole new file.
    const paths = change.from === undefined ? [path] : [change.from, path];
    const diff =
        change.code === "??" || !hasHead
            ? await git(root, ["diff", "--no-index", "-U3", ...DIFF_FLAGS, "--", devNull, path], {
                  allowExit: [1],
              })
            : await git(root, ["diff", "HEAD", "-M", "-U3", ...DIFF_FLAGS, "--", ...paths]);

    return diff.length > MAX_DIFF
        ? `${diff.slice(0, MAX_DIFF)}\n… the rest of the diff is left out …\n`
        : diff;
}

/**
 * What one commit changed, as `git show` writes it: every file's diff, against the commit before it. Only a commit
 * of this repository, named by its id alone: no other revision, and nothing git could read as an option.
 */
export async function commitDiffIn(cwd: string, commit: string): Promise<string> {
    if (!/^[0-9a-f]{7,64}$/.test(commit)) {
        throw new Error("That is not a commit id");
    }

    const root = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
    const known = await git(root, ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`]).then(
        () => true,
        () => false,
    );

    if (!known) {
        throw new Error("That commit is not in this repository");
    }

    const diff = await git(root, ["show", "--format=", "--patch", "-U3", ...DIFF_FLAGS, commit]);

    return diff.length > MAX_DIFF
        ? `${diff.slice(0, MAX_DIFF)}\n… the rest of the diff is left out …\n`
        : diff;
}

/**
 * Put one changed file back as the last commit has it: edits undone, a deleted file back, a new file gone. As with
 * `diffOf`, only a file git lists as changed, so the path cannot point anywhere else; with `onlyHere`, only one in
 * `cwd`. A renamed file is left alone, as undoing it changes two paths.
 */
export async function revertFile(cwd: string, path: string, onlyHere = false): Promise<ChangeKind> {
    const root = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
    const change = parseStatus(
        await git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
    ).find((each) => each.path === path);

    if (change === undefined || (onlyHere && !path.startsWith(await prefixOf(cwd)))) {
        throw new Error("That file has no uncommitted changes");
    }

    // Unmerged (a conflict): both sides matter, and git is the place to choose.
    if (change.code.includes("U") || change.code === "AA" || change.code === "DD") {
        throw new Error("This file has a merge conflict: resolve it with git.");
    }

    const kind = kindOf(change.code);

    if (kind === "renamed") {
        throw new Error("A renamed file changes two paths: undo it with git.");
    }

    if (kind === "new") {
        await rm(join(root, path), { force: true });

        return kind;
    }

    const hasHead = await git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]).then(
        () => true,
        () => false,
    );
    const inHead =
        hasHead &&
        (await git(root, ["cat-file", "-e", `HEAD:${path}`]).then(
            () => true,
            () => false,
        ));

    if (kind === "added" && !inHead) {
        // Added since the last commit: out of the index, then gone.
        await git(root, ["rm", "--cached", "--quiet", "--force", "--", path]);
        await rm(join(root, path), { force: true });

        return kind;
    }

    if (!hasHead) {
        await git(root, ["rm", "--cached", "--quiet", "--force", "--", path]);
        await rm(join(root, path), { force: true });

        return kind;
    }

    await git(root, ["restore", "--source=HEAD", "--staged", "--worktree", "--", path]);

    return kind;
}
