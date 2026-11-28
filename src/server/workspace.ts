/**
 * A conversation's folder on this machine, as people reach it through the app: which files a person may load or read,
 * the file viewer, the files for `@` mentions, Changes, its git branch, uploads, and new folders from the folder picker. The
 * operations people call directly check who may do them; the path helpers (`conversationPath`, `conversationFile`,
 * `readableFile`, `uploadDirectory`) leave seeing the conversation to their callers.
 */
import { lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import {
    type Branches,
    branchesIn,
    type Commit,
    commitsIn,
    gitDirOf,
    type Head,
    headOf,
    isRemoteBranch,
    localName,
    switchBranch,
    type UpstreamCommits,
    upstreamCommitsIn,
    validBranchName,
} from "./branches.ts";
import {
    type Changes,
    changesIn,
    commitDiffIn,
    diffOf,
    editFacts,
    type RepoChange,
    repoState,
    revertFile,
    reposUnder,
} from "./changes.ts";
import type { User } from "./config.ts";
import { describe, HttpError } from "./errors.ts";
import { FileLists, type FileListing, type FileView, viewFile } from "./files.ts";
import { displayPath, expandHome } from "./paths.ts";
import type { ClientEntry } from "./projection.ts";
import { checkRemote, checkRemoteSoon } from "./remote-check.ts";

/** How many sessions' Pi edits are kept between looks at Changes (`#edits`). */
const EDITS_KEPT = 64;
/** How long the repositories under a folder, with their branches and file counts, are kept: every tab asks, often together. */
const REPOS_KEPT = 3000;

export class Workspace {
    readonly #app: PocketApp;

    constructor(app: PocketApp) {
        this.#app = app;
    }

    /** The files in each folder, for `@` mentions. */
    readonly #files = new FileLists();

    /** Refuse a local file or Git action for a session on a workspace URI. */
    requireLocal(id: ConversationId): void {
        if (this.#app.workspaceScheme(this.#app.cwdOf(id)) !== undefined) {
            throw new HttpError(
                400,
                "Local file and Git operations are not available for remote workspaces.",
            );
        }
    }

    /**
     * The looks at what a conversation's folder changed that are under way, per reach (its folder only, or its
     * repository). Every tab that shows a session asks (the top bar's count), often together as Pi moves on; those that
     * ask while a look is under way share it, as each reads the new history for Pi's edits and runs git. One asked after
     * it ends looks again, so what it says is never older than the question.
     */
    readonly #changesUnderWay = new Map<string, Promise<Changes>>();

    /**
     * What Changes needs of each session's history (`editFacts`) and the newest entry it read, for the sessions looked
     * at last: entries never change, so a look reads only those added since, not the whole history each time.
     */
    readonly #edits = new Map<ConversationId, { last: number; entries: ClientEntry[] }>();

    /**
     * The repositories right under each folder, with their branches and file counts, for a few seconds: every tab that
     * shows a session asks for them, often together, and each one takes a `git status`.
     */
    readonly #repos = new Map<string, { repos: RepoChange[]; at: number }>();

    /** The looks for the repositories under a folder that are under way, which each tab that asks shares. */
    readonly #repoLookups = new Map<string, Promise<RepoChange[]>>();

    /**
     * Where each folder's repository keeps its files, for a minute: views ask on every update. A folder in none is
     * asked about again after a few seconds, so one Pi has just run `git init` in shows its branch soon.
     */
    readonly #gitDirs = new Map<string, { gitDir: string | undefined; at: number }>();

    #gitDir(cwd: string): string | undefined {
        if (this.#app.workspaceScheme(cwd) !== undefined) {
            // View metadata has no local repository; explicit local Git actions stay guarded.
            return undefined;
        }

        const known = this.#gitDirs.get(cwd);

        if (
            known !== undefined &&
            Date.now() - known.at < (known.gitDir === undefined ? 5000 : 60_000)
        ) {
            return known.gitDir;
        }

        const gitDir = gitDirOf(cwd);

        this.#gitDirs.set(cwd, { gitDir, at: Date.now() });

        return gitDir;
    }

    /** Whether a folder is in a git repository. */
    inRepository(cwd: string): boolean {
        return this.#gitDir(cwd) !== undefined;
    }

    /** What a conversation's folder has checked out, for its view: its repository's HEAD file, read as it is now. */
    head(id: ConversationId): Head | undefined {
        const gitDir = this.#gitDir(this.#app.cwdOf(id));

        return gitDir === undefined ? undefined : headOf(gitDir);
    }

    /** The branches of a session's repository, for the branch sheet: for people who can steer, as Changes is. */
    async branches(id: ConversationId, user: User): Promise<Branches> {
        this.#app.requireSee(user, id);
        this.requireLocal(id);
        this.#app.requireSteer(user);

        const cwd = this.#app.cwdOf(id);

        if (this.#gitDir(cwd) === undefined) {
            throw new HttpError(404, "This session's folder is not in a git repository.");
        }

        // How far a branch is from the remote branch it follows is only as good as the last fetch, so the sheet waits
        // for one now: a push to the remote since the last look shows here.
        const remote = await checkRemote(cwd, { wait: true });

        return branchesIn(cwd)
            .then((branches) => (remote === undefined ? branches : { ...branches, check: remote }))
            .catch((error: unknown) => {
                throw new HttpError(409, describe(error));
            });
    }

    /**
     * The commits of a session's repository, or of one of the repositories under a folder that is in none, newest
     * first. The branch it has checked out, as the folder's own history shows: `scope` names the repository there.
     */
    async commits(
        id: ConversationId,
        user: User,
        scope?: string,
        limit?: number,
    ): Promise<Commit[]> {
        this.#app.requireSee(user, id);
        this.requireLocal(id);
        this.#app.requireSteer(user);

        return commitsIn(await this.#changesFolder(id, scope), limit).catch((error: unknown) => {
            throw new HttpError(409, describe(error));
        });
    }

    /**
     * The commits the remote branch has that the checked-out branch does not, and the other way, for the ↑ and ↓ the
     * review and the branch sheet show beside it: `scope` names one of the repositories under a folder in none.
     */
    async remoteCommits(id: ConversationId, user: User, scope?: string): Promise<UpstreamCommits> {
        this.#app.requireSee(user, id);
        this.requireLocal(id);
        this.#app.requireSteer(user);

        return upstreamCommitsIn(await this.#changesFolder(id, scope)).catch((error: unknown) => {
            throw new HttpError(409, describe(error));
        });
    }

    /** What one commit of that repository changed, as `git show` writes it: every file's diff. */
    async commitDiff(
        id: ConversationId,
        user: User,
        commit: string,
        scope?: string,
    ): Promise<string> {
        this.#app.requireSee(user, id);
        this.requireLocal(id);
        this.#app.requireSteer(user);

        return commitDiffIn(await this.#changesFolder(id, scope), commit).catch(
            (error: unknown) => {
                throw new HttpError(404, describe(error));
            },
        );
    }

    /**
     * Switch a session's folder to another branch: one there already, a new one from what is checked out (`create`),
     * or a new one following a remote branch (`track`). It changes the files under Pi, so as with moving the session to
     * another folder it takes the right to drive, someone not invited to one session only, and Pi not working; Pi is
     * told with its next message.
     */
    async switchBranch(
        id: ConversationId,
        user: User,
        request: { name?: unknown; create?: unknown; track?: unknown },
    ): Promise<{ branch: string }> {
        this.#app.requireSee(user, id);
        this.requireLocal(id);
        this.#app.requireSteer(user);

        if (user.sessions !== undefined) {
            throw new HttpError(403, "You were invited to one session.");
        }

        await this.#app.requireDriver(id, user);

        const track = typeof request.track === "string" ? request.track : undefined;
        const name =
            typeof request.name === "string" ? request.name.trim() : track && localName(track);
        const cwd = this.#app.cwdOf(id);

        if (track !== undefined && !(await isRemoteBranch(cwd, track))) {
            throw new HttpError(400, `${track} is not a remote branch here.`);
        }

        if (!name || !(await validBranchName(cwd, name))) {
            throw new HttpError(400, `${name ? `“${name}”` : "That"} cannot be a branch name.`);
        }

        if (this.#app.isBusy(id)) {
            throw new HttpError(
                409,
                "Pi is working here: wait for it, or stop it, before switching branches.",
            );
        }

        const before = this.head(id);

        await switchBranch(cwd, {
            name,
            create: request.create === true,
            ...(track ? { track } : {}),
        }).catch((error: unknown) => {
            throw new HttpError(409, describe(error));
        });
        const from = before !== undefined && "branch" in before ? ` from ${before.branch}` : "";
        const what =
            request.create === true || track !== undefined
                ? `made the branch ${name}${track ? `, following ${track},` : ""} and switched to it${from}`
                : `switched the branch${from} to ${name}`;

        await this.#app.commands.note(id, user, what);
        await this.#app.collab.activity(id, user, what);

        return { branch: name };
    }

    /** A folder to work in, as its whole path: a 404 when it is not there, so the folder picker can offer to make it. */
    checkDirectory(path: string): string {
        if (this.#app.workspaceScheme(path.trim()) !== undefined) {
            throw new HttpError(
                400,
                "Use the registered workspace resolver for remote workspace URIs.",
            );
        }

        const absolute = resolve(expandHome(path.trim() === "" ? "~" : path.trim()));
        let found;

        try {
            found = statSync(absolute);
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;

            if (code === "ENOTDIR") {
                throw new HttpError(400, `${absolute} is inside a file, not a folder.`);
            }

            if (code === "ELOOP") {
                throw new HttpError(400, `${absolute} is a link to nothing.`);
            }

            if (code !== "ENOENT") {
                throw new HttpError(400, `Could not open ${absolute}: ${describe(error)}`);
            }

            // Not there, unless it is a link to nowhere: that cannot be made a folder either.
            throw lstatSync(absolute, { throwIfNoEntry: false }) === undefined
                ? new HttpError(404, `${absolute} isn't there.`)
                : new HttpError(400, `${absolute} is a link to nothing.`);
        }

        if (!found.isDirectory()) {
            throw new HttpError(400, `${absolute} is a file, not a folder.`);
        }

        return absolute;
    }

    /**
     * Make a folder to start a session in or move one to, with any folders missing above it, for someone who may browse
     * folders (`/api/fs`): who can steer, and was not invited to one session. A folder already there is fine: it is the
     * one asked for. Returns its path.
     */
    makeFolder(user: User, path: string): string {
        this.#app.requireSteer(user);

        if (user.sessions !== undefined) {
            throw new HttpError(403, "You were invited to one session.");
        }

        const written = path.trim();

        if (written === "" || written.includes("\0")) {
            throw new HttpError(400, "Name the folder to make.");
        }

        const expanded = expandHome(written);

        if (!isAbsolute(expanded)) {
            throw new HttpError(400, "Give the folder's whole path, from / or ~.");
        }

        const absolute = resolve(expanded);

        try {
            mkdirSync(absolute, { recursive: true });
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;

            // A file in the way, or a link that leads nowhere (or in a loop): the path cannot be a folder.
            throw new HttpError(
                409,
                code === "EEXIST" || code === "ENOTDIR"
                    ? `${absolute} is a file, or inside one.`
                    : code === "ENOENT" || code === "ELOOP"
                      ? `${absolute} is a broken link, or inside one.`
                      : `Could not make ${absolute}: ${describe(error)}`,
            );
        }

        // Made, or a folder already: either way it must be a folder now.
        return this.checkDirectory(absolute);
    }

    /** A path as a conversation means it: absolute, `~/…`, or relative to the conversation's working directory. */
    conversationPath(id: ConversationId, path: string): string {
        this.requireLocal(id);

        return resolve(this.#app.cwdOf(id), expandHome(path.trim()));
    }

    /**
     * A file a person may load through a conversation. People who can steer reach the whole machine through Pi anyway;
     * viewers and people invited to one session get only files under the conversation's folder or its uploads.
     */
    conversationFile(user: User, id: ConversationId, path: string): string {
        const file = this.conversationPath(id, path);

        if (user.role !== "viewer" && user.sessions === undefined) {
            return file;
        }

        const real = (target: string) => {
            try {
                return realpathSync(target);
            } catch {
                return undefined;
            }
        };

        const target = real(file);
        const cwd = this.#app.cwdOf(id);
        // A fork shows the messages it inherited, with the files attached to them in the sessions it came from. Their
        // later uploads are in the same folders, but an upload's name has random bits in it and shows only in its
        // message, so nobody who cannot read that message can name the file.
        const uploads = this.#lineage(id).map((each) =>
            join(this.#app.dataDir, "uploads", String(each)),
        );
        const roots = [cwd, ...uploads]
            .map(real)
            .filter((root): root is string => root !== undefined);

        if (
            target === undefined ||
            !roots.some((root) => target === root || target.startsWith(root + sep))
        ) {
            throw new HttpError(404, "Image not found");
        }

        return target;
    }

    /**
     * A file a person may read whole through a session: the viewer, and files sent along with a message. As
     * `conversationFile`, but Pi's own folder (sign-ins, settings) and this app's data (people, tokens, the database)
     * are the owner's alone. Uploads, worktrees, and PiP's clones (`repos/`), which sessions use, are not kept back.
     */
    readableFile(user: User, id: ConversationId, path: string): string {
        const file = this.conversationFile(user, id, path);

        if (user.role === "owner") {
            return file;
        }

        // The name on disk (case, long names, no `\\?\` prefix), and names compared without case where the disk does.
        const fold = (path: string) =>
            process.platform === "win32" || process.platform === "darwin"
                ? path.toLowerCase()
                : path;

        const real = (target: string) => {
            try {
                return fold(realpathSync.native(target));
            } catch {
                return fold(resolve(target));
            }
        };

        const target = real(file);

        // A UNC or device path can name a local folder by another name: the owner's alone.
        if (process.platform === "win32" && target.startsWith("\\\\")) {
            throw new HttpError(404, "Not found");
        }

        const inside = (root: string) => target === root || target.startsWith(root + sep);
        const data = real(this.#app.dataDir);

        if (
            inside(real(getAgentDir())) ||
            (inside(data) &&
                !inside(join(data, "uploads")) &&
                !inside(join(data, "worktrees")) &&
                !inside(join(data, "repos")))
        ) {
            throw new HttpError(404, "Not found");
        }

        return file;
    }

    /** This session and the sessions it was forked from, nearest first. */
    #lineage(id: ConversationId): ConversationId[] {
        const lineage = [id];

        // A removed session in between still links its fork to the sessions before it (`session-cleanup.ts`).
        for (let from = this.#app.forkedFrom(id); from !== undefined && lineage.length < 64;) {
            const parent = from.id as unknown as ConversationId;

            if (lineage.includes(parent)) {
                break;
            }

            lineage.push(parent);
            from = this.#app.forkedFrom(parent);
        }

        return lineage;
    }

    /**
     * The files in a conversation's folder, for `@` mentions in the message box: for people who can write to Pi. It lists
     * names under the folder only, so someone invited to one session sees no more than `conversationFile` lets them load.
     */
    async fileList(id: ConversationId, user: User): Promise<FileListing> {
        this.#app.requireSee(user, id);
        this.requireLocal(id);
        this.#app.requireSteer(user);
        await this.#app.conversation(id);

        return this.#files.get(this.#app.cwdOf(id));
    }

    /**
     * A file or folder for the viewer, as a person who can steer may load it through the session (`conversationFile`):
     * its text, or that it is an image, a folder's entries, or binary.
     */
    async viewFile(
        id: ConversationId,
        user: User,
        path: string,
    ): Promise<{ path: string; display: string } & FileView> {
        this.#app.requireSee(user, id);
        this.#app.requireSteer(user);
        await this.#app.conversation(id);
        let file: string;

        try {
            file = this.readableFile(user, id, path);

            return {
                path: file,
                display: displayPath(file, this.#app.cwdOf(id)),
                ...(await viewFile(file)),
            };
        } catch (error) {
            if (error instanceof HttpError || (error as NodeJS.ErrnoException).code === "ENOENT") {
                throw new HttpError(404, `${path} is not there.`);
            }

            throw new HttpError(409, describe(error));
        }
    }

    /**
     * Undo the uncommitted changes to one file of a session's repository. It changes files under Pi, so it takes the
     * right to drive and waits until Pi is not working; Pi is told, with its next message.
     */
    async revertChange(
        id: ConversationId,
        user: User,
        path: string,
        scope?: string,
    ): Promise<void> {
        this.#app.requireSee(user, id);
        this.requireLocal(id);
        await this.#app.requireDriver(id, user);

        if (this.#app.isBusy(id)) {
            throw new HttpError(
                409,
                "Pi is working here: wait for it, or stop it, before undoing a file.",
            );
        }

        const folder = await this.#changesFolder(id, scope);
        const kind = await revertFile(folder, path, user.sessions !== undefined).catch(
            (error: unknown) => {
                throw new HttpError(409, describe(error));
            },
        );
        const what =
            kind === "new" || kind === "added"
                ? `deleted ${path}, which was new since the last commit`
                : `undid the uncommitted changes to ${path}`;

        this.#forgetChanges(id);
        await this.#app.commands.note(id, user, what);
        await this.#app.collab.activity(id, user, what);
    }

    /** What changed in a session's folder: Pi's edits, and the uncommitted changes of its git repository. */
    async changes(
        id: ConversationId,
        user: User,
        scope?: string,
        options: { check?: boolean } = {},
    ): Promise<Changes> {
        this.#app.requireSee(user, id);
        this.requireLocal(id);
        this.#app.requireSteer(user);

        const cwd = this.#app.cwdOf(id);
        // A folder in no repository, one that holds some: Changes reviews one of them at a time.
        const found = this.inRepository(cwd) ? [] : await this.#reposUnder(cwd);
        const repos = found.length === 0 ? undefined : found;
        const chosen =
            scope === undefined ? undefined : repos?.find((repo) => repo.name === scope)?.name;

        if (scope !== undefined && chosen === undefined) {
            throw new HttpError(404, "This session's folder holds no repository by that name.");
        }

        const folder = chosen === undefined ? cwd : join(cwd, chosen);

        // A view someone just opened waits for a look at the remote, so the numbers it shows are not days old; other
        // asks only start one, and show what it found next time (`remote-check.ts`).
        if (options.check === true) {
            await checkRemote(folder, { wait: true });
        }

        // Someone invited to this session only sees the files in its folder, here as in `conversationFile`.
        const onlyHere = user.sessions !== undefined;
        const key = `${id}:${onlyHere}:${chosen ?? ""}`;
        const underWay = this.#changesUnderWay.get(key);

        if (underWay !== undefined) {
            return underWay;
        }

        const pending = (async () => {
            checkRemoteSoon(folder);

            const changes = await changesIn(folder, await this.#editEntries(id), onlyHere);

            return {
                ...changes,
                ...(repos === undefined ? {} : { repos }),
                ...(chosen === undefined ? {} : { scope: chosen }),
            };
        })().finally(() => {
            if (this.#changesUnderWay.get(key) === pending) {
                this.#changesUnderWay.delete(key);
            }
        });

        this.#changesUnderWay.set(key, pending);

        return pending;
    }

    /**
     * The repositories right under a folder, with their branches and how many files changed in each, kept for a few
     * seconds: every tab that shows the session asks, and each repository takes a `git status`. The list comes back in
     * name order.
     */
    #reposUnder(cwd: string): Promise<RepoChange[]> {
        const known = this.#repos.get(cwd);

        if (known !== undefined && Date.now() - known.at < REPOS_KEPT) {
            return Promise.resolve(known.repos);
        }

        const underWay = this.#repoLookups.get(cwd);

        if (underWay !== undefined) {
            return underWay;
        }

        const pending = (async () => {
            const names = await reposUnder(cwd);
            const repos = await Promise.all(
                names.map(async (name): Promise<RepoChange> => {
                    // Each repository's branch is only as fresh as its last fetch, here as in `branches`.
                    checkRemoteSoon(join(cwd, name));

                    return {
                        name,
                        // A look that fails says nothing changed: the branch and the counts are a hint, not a report.
                        ...(await repoState(join(cwd, name)).catch(() => ({ files: 0 }))),
                    };
                }),
            );

            return repos;
        })()
            .then((repos) => {
                this.#repos.set(cwd, { repos, at: Date.now() });

                return repos;
            })
            .finally(() => {
                if (this.#repoLookups.get(cwd) === pending) {
                    this.#repoLookups.delete(cwd);
                }
            });

        this.#repoLookups.set(cwd, pending);

        return pending;
    }

    /**
     * The folder a request's repository names: one of those right under the session's folder, which the folder itself
     * is in none of. Without one, the session's folder, as Changes has always read it.
     */
    async #changesFolder(id: ConversationId, scope: string | undefined): Promise<string> {
        const cwd = this.#app.cwdOf(id);

        if (scope === undefined) {
            return cwd;
        }

        const found = this.inRepository(cwd) ? [] : await this.#reposUnder(cwd);

        if (!found.some((repo) => repo.name === scope)) {
            throw new HttpError(404, "This session's folder holds no repository by that name.");
        }

        return join(cwd, scope);
    }

    /** A session's history as far as Changes reads it, oldest first, read from storage since the last look. */
    async #editEntries(id: ConversationId): Promise<ClientEntry[]> {
        const read = await this.#app.transcripts.entriesAfter(
            id,
            this.#edits.get(id)?.last ?? 0,
            false,
        );
        // Another look may have read some of them meanwhile: keep each entry once, in order.
        const known = this.#edits.get(id) ?? { last: 0, entries: [] };
        const added = read.entries.flatMap((entry) => {
            const facts = entry.id > known.last ? editFacts(entry) : undefined;

            return facts === undefined ? [] : [facts];
        });
        const next = {
            last: Math.max(known.last, read.last),
            entries: added.length === 0 ? known.entries : [...known.entries, ...added],
        };

        this.#edits.delete(id);
        this.#edits.set(id, next);

        if (this.#edits.size > EDITS_KEPT) {
            this.#edits.delete(this.#edits.keys().next().value!);
        }

        return next.entries;
    }

    /** Looks under way began before a file was undone: one asked from now on looks again. */
    #forgetChanges(id: ConversationId): void {
        for (const key of this.#changesUnderWay.keys()) {
            if (key.startsWith(`${id}:`)) {
                this.#changesUnderWay.delete(key);
            }
        }
    }

    /** The diff of one changed file in a session's repository. */
    async changeDiff(
        id: ConversationId,
        user: User,
        path: string,
        scope?: string,
    ): Promise<string> {
        this.#app.requireSee(user, id);
        this.requireLocal(id);
        this.#app.requireSteer(user);

        try {
            const folder = await this.#changesFolder(id, scope);

            return await diffOf(folder, path, user.sessions !== undefined);
        } catch (error) {
            throw new HttpError(404, describe(error));
        }
    }

    uploadDirectory(id: ConversationId): string {
        const directory = join(this.#app.dataDir, "uploads", String(id));

        mkdirSync(directory, { recursive: true });

        return directory;
    }
}
