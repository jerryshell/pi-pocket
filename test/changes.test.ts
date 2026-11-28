// Changes: Pi's edits from its tool calls, and a repository's uncommitted changes with their diffs.
import {
    type App,
    cleanUp,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";

/** The model edits one file and writes another, as asked. */
const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText("done")]);
    }

    if (text.endsWith("edit it")) {
        return fauxAssistantMessage(
            [fauxToolCall("edit", { path: "keep.txt", edits: [{ oldText: "b", newText: "c" }] })],
            { stopReason: "toolUse" },
        );
    }

    if (text.endsWith("write notes")) {
        return fauxAssistantMessage(
            [fauxToolCall("write", { path: "notes/todo.md", content: "- one\n" })],
            { stopReason: "toolUse" },
        );
    }

    if (text.endsWith("write outside")) {
        return fauxAssistantMessage(
            [fauxToolCall("write", { path: "../outside.txt", content: "x\n" })],
            { stopReason: "toolUse" },
        );
    }

    if (text.endsWith("script it")) {
        return fauxAssistantMessage(
            [
                fauxToolCall("codemode", {
                    code: 'await tools.write({ path: "scripted.txt", content: "x\\n" });\nawait tools.write({ path: "../scripted-outside.txt", content: "y\\n" });',
                }),
            ],
            { stopReason: "toolUse" },
        );
    }

    return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
};

let app: App;
const repo = join(root, "repo");
const gitIn = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });

before(async () => {
    mkdirSync(repo, { recursive: true });
    gitIn("init", "-q");
    gitIn("config", "user.email", "t@example.com");
    gitIn("config", "user.name", "T");
    writeFileSync(join(repo, "keep.txt"), "a\nb\n");
    writeFileSync(join(repo, "other.txt"), "untouched by Pi\n");
    gitIn("add", "-A");
    gitIn("commit", "-qm", "init");
    app = await openApp(scriptedModel(route));
});

after(async () => {
    await app?.close();
    cleanUp();
});

test("a session's changes list git's uncommitted files, mark Pi's, and give each file's diff", async () => {
    const id = await newSession(app, repo);

    await say(app, id, "edit it");
    await say(app, id, "write notes");
    await say(app, id, "write outside");
    writeFileSync(join(repo, "other.txt"), "changed by a person\n");

    const changes = await app.workspace.changes(id, owner(app));

    assert.equal(changes.repo?.root, realpathSync(repo));
    assert.match(changes.repo?.branch ?? "", /^(main|master)$/);
    assert.deepEqual(
        changes.files.map(({ path, kind, added, removed, byPi }) => ({
            path,
            kind,
            added,
            removed,
            byPi,
        })),
        [
            { path: "keep.txt", kind: "modified", added: 1, removed: 1, byPi: true },
            { path: "other.txt", kind: "modified", added: 1, removed: 1, byPi: false },
            {
                path: "notes/todo.md",
                kind: "new",
                added: 1,
                removed: 0,
                byPi: true,
            },
        ],
    );
    assert.deepEqual(
        changes.piOnly.map((each) => each.path),
        ["../outside.txt"],
        "outside the repository, only Pi's list has it",
    );

    assert.match(await app.workspace.changeDiff(id, owner(app), "keep.txt"), /^-b\n\+c$/m);
    assert.match(await app.workspace.changeDiff(id, owner(app), "notes/todo.md"), /^\+- one$/m);
    await assert.rejects(app.workspace.changeDiff(id, owner(app), "../outside.txt"), {
        status: 404,
    });
    await assert.rejects(app.workspace.changeDiff(id, owner(app), "/etc/passwd"), { status: 404 });
    await assert.rejects(app.workspace.changeDiff(id, owner(app), "README.md"), {
        status: 404,
        message: /no uncommitted changes/,
    });
    const viewer = app.config.addUser("Vee", "viewer").user;

    await assert.rejects(app.workspace.changes(id, viewer), { status: 403 });

    // A same-line-count rewrite still changes its version, so the browser reads the new diff.
    const versionOf = async (path: string) =>
        (await app.workspace.changes(id, owner(app))).files.find((file) => file.path === path)
            ?.version;
    const before = await versionOf("notes/todo.md");

    assert.ok(before);
    writeFileSync(join(repo, "notes/todo.md"), "- two, and longer\n");
    assert.notEqual(await versionOf("notes/todo.md"), before);
});

test("diffs read the same whatever a person's git config says", async () => {
    const id = await newSession(app, repo);

    writeFileSync(join(repo, "fresh.txt"), "new\n");
    gitIn("config", "diff.mnemonicPrefix", "true");
    gitIn("config", "color.diff", "always");

    try {
        const changed = await app.workspace.changeDiff(id, owner(app), "other.txt");
        const added = await app.workspace.changeDiff(id, owner(app), "fresh.txt");

        assert.match(changed, /^diff --git a\/other\.txt b\/other\.txt$/m);
        assert.match(added, /^\+\+\+ b\/fresh\.txt$/m);
        assert.ok(!`${changed}${added}`.includes("\u001b"), "no colors");
    } finally {
        gitIn("config", "--unset", "diff.mnemonicPrefix");
        gitIn("config", "--unset", "color.diff");
        rmSync(join(repo, "fresh.txt"));
    }
});

test("files a codemode script wrote are Pi's too, shown at the reply that ran it", async () => {
    const id = await newSession(app, repo);

    await say(app, id, "script it");
    const changes = await app.workspace.changes(id, owner(app));

    assert.equal(changes.files.find((file) => file.path === "scripted.txt")?.byPi, true);
    assert.equal(changes.more, 0);
    const [outside] = changes.piOnly.filter((each) => each.path === "../scripted-outside.txt");

    assert.equal((await app.transcripts.fullEntry(id, outside!.entryId))?.kind, "assistant");
});

/** A repository of its own, with one commit of `files`. */
function repository(name: string, files: Record<string, string>): string {
    const folder = join(root, name);

    for (const [path, text] of Object.entries(files)) {
        mkdirSync(join(folder, path, ".."), { recursive: true });
        writeFileSync(join(folder, path), text);
    }

    const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args], {
            cwd: folder,
        });

    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "init");

    return folder;
}

test("someone invited to one session sees the changes in its folder, not the rest of the repository", async () => {
    const shared = repository("shared", {
        "public/page.txt": "hello\n",
        "private/notes.txt": "notes\n",
    });

    writeFileSync(join(shared, "public", "page.txt"), "hello again\n");
    writeFileSync(join(shared, "private", "secret.txt"), "the secret\n");
    const id = await newSession(app, join(shared, "public"));
    const guest = app.config.addUser("Scoped", "guest", [String(id)]).user;

    assert.deepEqual(
        (await app.workspace.changes(id, guest)).files.map((file) => file.path),
        ["public/page.txt"],
    );
    assert.match(await app.workspace.changeDiff(id, guest, "public/page.txt"), /^\+hello again$/m);
    await assert.rejects(app.workspace.changeDiff(id, guest, "private/secret.txt"), {
        status: 404,
        message: /no uncommitted changes/,
    });
    assert.deepEqual(
        (await app.workspace.changes(id, owner(app))).files.map((file) => file.path),
        ["public/page.txt", "private/secret.txt"],
        "the owner sees them all",
    );
});

test("a renamed file's diff is what changed in it, under both its names", async () => {
    const moved = repository("moved", { "café.txt": "one\ntwo\nthree\n" });

    execFileSync("git", ["mv", "café.txt", "thé.txt"], { cwd: moved });
    writeFileSync(join(moved, "thé.txt"), "one\ntwo\nthree\nfour\n");
    const id = await newSession(app, moved);
    const [file] = (await app.workspace.changes(id, owner(app))).files;
    const diff = await app.workspace.changeDiff(id, owner(app), "thé.txt");

    assert.deepEqual([file?.path, file?.kind, file?.added], ["thé.txt", "renamed", 1]);
    assert.match(diff, /^rename from "caf\\303\\251\.txt"$/m);
    assert.match(diff, /^\+four$/m);
    assert.doesNotMatch(diff, /^\+one$/m, "not the whole file as new");
});

test("each look finds Pi's edits since the last one, in a fork too", async () => {
    const folder = repository("looks", { "keep.txt": "a\nb\n" });
    const id = await newSession(app, folder);

    const byPi = async (session: ConversationId) => {
        const changes = await app.workspace.changes(session, owner(app));

        return [
            ...changes.files.filter((file) => file.byPi).map((file) => file.path),
            ...changes.piOnly.map((each) => each.path),
        ];
    };

    await say(app, id, "edit it");
    assert.deepEqual(await byPi(id), ["keep.txt"]);
    await say(app, id, "write notes");
    assert.deepEqual(await byPi(id), ["keep.txt", "notes/todo.md"]);

    const last = (await app.transcripts.allEntries(id, false)).at(-1)!;
    const { id: fork } = await app.commands.fork(id, owner(app), { entryId: last.id });

    assert.deepEqual(await byPi(fork), ["keep.txt", "notes/todo.md"]);
    await say(app, fork, "write outside");
    assert.deepEqual(await byPi(fork), ["keep.txt", "notes/todo.md", "../outside.txt"]);
});

test("a folder that holds repositories reviews one of them at a time", async () => {
    const one = repository("projects/one", { "same.txt": "one\n" });
    const two = repository("projects/two", { "same.txt": "two\n" });
    const projects = join(root, "projects");
    const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args], {
            cwd,
            encoding: "utf8",
        }).trim();

    // A remote for each: `one` has a commit to push, and `two`'s remote branch is gone.
    const branch = git(one, "rev-parse", "--abbrev-ref", "HEAD");

    for (const [name, folder] of [
        ["one", one],
        ["two", two],
    ] as const) {
        const remote = join(root, "remotes", `${name}.git`);

        git(root, "init", "-q", "--bare", remote);
        git(folder, "remote", "add", "origin", remote);
        git(folder, "push", "-q", "-u", "origin", "HEAD");
    }

    git(one, "commit", "-q", "--allow-empty", "-m", "to push");
    // Deleted where it lived: the look at the remote is what finds it gone (`remote-check.ts`).
    git(join(root, "remotes", "two.git"), "update-ref", "-d", `refs/heads/${branch}`);

    // Neighbours that are not reviewed with them: a hidden folder, and a program's packages.
    mkdirSync(join(projects, ".cache", ".git"), { recursive: true });
    mkdirSync(join(projects, "node_modules", "pkg", ".git"), { recursive: true });
    writeFileSync(join(one, "same.txt"), "one\nchanged\n");
    writeFileSync(join(two, "same.txt"), "two\nchanged\n");

    const id = await newSession(app, projects);
    const all = await app.workspace.changes(id, owner(app));

    assert.equal(all.repo, undefined, "the folder itself is in no repository");
    assert.deepEqual(
        all.repos?.map((repo) => [repo.name, repo.files, repo.branch]),
        [
            ["one", 1, branch],
            ["two", 1, branch],
        ],
        "each repository's branch, and how many files changed",
    );
    assert.deepEqual(
        all.repos?.[0]?.upstream,
        { name: `origin/${branch}`, ahead: 1, behind: 0, gone: false },
        "how far the first one is from its remote",
    );

    // Each look at a remote starts on its own; the branch deleted there shows as gone once one has pruned it.
    await until(
        () => git(two, "for-each-ref", "refs/remotes/origin") === "",
        "the look at the remote to prune the deleted branch",
        8000,
    );
    assert.deepEqual(all.files, []);

    const reviewed = await app.workspace.changes(id, owner(app), "two");

    assert.equal(reviewed.scope, "two");
    assert.equal(reviewed.repo?.root, realpathSync(two));
    assert.equal(reviewed.repo?.branch, branch);
    assert.deepEqual(reviewed.repo?.upstream, {
        name: `origin/${branch}`,
        ahead: 0,
        behind: 0,
        gone: true,
    });
    assert.deepEqual(
        reviewed.files.map((file) => file.path),
        ["same.txt"],
    );
    assert.deepEqual(
        reviewed.repos?.map((repo) => repo.name),
        ["one", "two"],
        "the list stays, to switch",
    );

    // One file name, two repositories: the scope says which one is meant.
    assert.match(await app.workspace.changeDiff(id, owner(app), "same.txt", "two"), /^ two$/m);
    assert.match(await app.workspace.changeDiff(id, owner(app), "same.txt", "one"), /^ one$/m);
    await assert.rejects(app.workspace.changeDiff(id, owner(app), "same.txt", "missing"), {
        status: 404,
    });
    await assert.rejects(app.workspace.revertChange(id, owner(app), "same.txt", "../two"), {
        status: 404,
    });

    // Undoing a file puts back only the repository the review shows.
    await app.workspace.revertChange(id, owner(app), "same.txt", "two");

    assert.equal(readFileSync(join(two, "same.txt"), "utf8"), "two\n");
    assert.equal(readFileSync(join(one, "same.txt"), "utf8"), "one\nchanged\n");
});

test("a folder's repositories show their own commits, newest first", async () => {
    const one = repository("history/one", { "a.txt": "one\n" });

    repository("history/two", { "b.txt": "two\n" });
    const projects = join(root, "history");
    const empty = join(projects, "empty");

    mkdirSync(empty, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: empty });

    // A second commit, so the order shows: newest first, as `git log` lists them.
    writeFileSync(join(one, "a.txt"), "one\nmore\n");
    execFileSync("git", ["commit", "-qam", "second"], {
        cwd: one,
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: "T",
            GIT_AUTHOR_EMAIL: "t@example.com",
            GIT_COMMITTER_NAME: "T",
            GIT_COMMITTER_EMAIL: "t@example.com",
        },
    });

    const id = await newSession(app, projects);
    const commits = await app.workspace.commits(id, owner(app), "one");

    assert.deepEqual(
        commits.map((commit) => commit.subject),
        ["second", "init"],
    );
    assert.match(commits[0]!.hash, /^[0-9a-f]{40}$/);
    assert.ok(commits[0]!.hash.startsWith(commits[0]!.short), "the short id is its start");
    assert.equal(commits[0]!.author, "T");
    assert.ok(commits[0]!.at > 0);

    assert.deepEqual(
        (await app.workspace.commits(id, owner(app), "two")).map((commit) => commit.subject),
        ["init"],
    );
    assert.deepEqual(await app.workspace.commits(id, owner(app), "empty"), []);
    await assert.rejects(app.workspace.commits(id, owner(app), "missing"), { status: 404 });

    const [only] = await app.workspace.commits(id, owner(app), "one", 1);

    assert.equal(only?.subject, "second", "a look may ask for fewer");

    // A commit opens what it changed, and only a commit of this repository.
    const diff = await app.workspace.commitDiff(id, owner(app), commits[0]!.hash, "one");

    assert.match(diff, /^diff --git a\/a\.txt b\/a\.txt$/m);
    assert.match(diff, /^\+more$/m);
    await assert.rejects(app.workspace.commitDiff(id, owner(app), "--output=/tmp/x", "one"), {
        status: 404,
    });
    await assert.rejects(
        app.workspace.commitDiff(id, owner(app), "0123456789abcdef0123456789abcdef01234567", "one"),
        { status: 404 },
    );
});
