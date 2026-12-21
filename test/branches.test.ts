// A session's git branch: shown in its view as it changes, listed for the branch picker, and switched from the app.
import {
    type App,
    cleanUp,
    fakeTab,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";

let app: App;
const upstream = join(root, "upstream");
const repo = join(root, "clone");
const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args], {
        cwd,
        encoding: "utf8",
    }).trim();

/** A repository with a remote someone else pushes to, for the looks at it. */
function remotePair(name: string): { origin: string; work: string } {
    const origin = join(root, `${name}-origin`);
    const work = join(root, `${name}-work`);

    mkdirSync(origin, { recursive: true });
    git(origin, "init", "-q", "-b", "main");
    writeFileSync(join(origin, "a.txt"), "a\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-qm", "first");
    git(root, "clone", "-q", origin, work);

    return { origin, work };
}

/** A commit in the remote's main, as someone else's push. */
function pushTo(origin: string, file: string): void {
    writeFileSync(join(origin, file), `${file}\n`);
    git(origin, "add", "-A");
    git(origin, "commit", "-qm", `add ${file}`);
}

before(async () => {
    // A repository with a remote: main, a branch the clone follows, and one it has only as a remote branch.
    mkdirSync(upstream, { recursive: true });
    git(upstream, "init", "-q", "-b", "main");
    writeFileSync(join(upstream, "a.txt"), "a\n");
    git(upstream, "add", "-A");
    git(upstream, "commit", "-qm", "first");
    git(root, "clone", "-q", upstream, repo);
    git(repo, "branch", "old-idea");
    git(repo, "worktree", "add", "-q", join(root, "elsewhere"), "-b", "in-a-worktree");
    app = await openApp(scriptedModel());
});

after(async () => {
    await app?.close();
    cleanUp();
});

test("switching from the app changes the branch, tells Pi, and shows in the view", async () => {
    const id = await newSession(app, repo);
    const me = owner(app);
    const tab = fakeTab(id, me);

    await app.attach(tab.client);

    try {
        await until(() => tab.field("branch") !== undefined, "the first view");
        assert.deepEqual(tab.field("branch"), { branch: "main" });

        assert.deepEqual(await app.workspace.switchBranch(id, me, { name: "old-idea" }), {
            branch: "old-idea",
        });
        assert.equal(git(repo, "branch", "--show-current"), "old-idea");
        await until(
            () => (tab.field("branch") as { branch?: string })?.branch === "old-idea",
            "the view to show the new branch",
        );

        // One switched outside the app shows too, once the session is quiet and nothing else would update its view.
        await new Promise((resolve) => setTimeout(resolve, 500));
        git(repo, "switch", "-q", "main");
        await until(
            () => (tab.field("branch") as { branch?: string })?.branch === "main",
            "a switch made in a terminal to show",
            8000,
        );
    } finally {
        app.detach(tab.client);
    }
});

test("a repository under a folder lists and switches its own branch", async () => {
    const folder = join(root, "multi-branch");
    const one = join(folder, "one");
    const two = join(folder, "two");

    for (const [path, branch] of [
        [one, "main"],
        [two, "master"],
    ] as const) {
        mkdirSync(path, { recursive: true });
        git(path, "init", "-q", "-b", branch);
        writeFileSync(join(path, "a.txt"), "a\n");
        git(path, "add", "-A");
        git(path, "commit", "-qm", "first");
    }

    const id = await newSession(app, folder);
    const me = owner(app);

    assert.equal(
        (await app.workspace.branches(id, me, "one")).local.find((each) => each.current)?.name,
        "main",
    );
    assert.deepEqual(
        await app.workspace.switchBranch(id, me, { name: "next", create: true, repo: "one" }),
        { branch: "next" },
    );
    assert.equal(git(one, "branch", "--show-current"), "next");
    assert.equal(git(two, "branch", "--show-current"), "master");
    await assert.rejects(app.workspace.branches(id, me, "three"), { status: 404 });
});

test("switching waits for git's say, a good name, and the right person", async () => {
    const id = await newSession(app, repo);
    const me = owner(app);

    await assert.rejects(app.workspace.switchBranch(id, me, { name: "in-a-worktree" }), {
        status: 409,
        message: /already (?:used by worktree|checked out at)/,
    });
    await assert.rejects(app.workspace.switchBranch(id, me, { name: "--force" }), { status: 400 });
    // What is to be followed must be a remote branch, never an option for git.
    await assert.rejects(
        app.workspace.switchBranch(id, me, { name: "x", track: "--discard-changes" }),
        { status: 400 },
    );
    // Changes git would overwrite stay, and so does the branch.
    git(repo, "switch", "-q", "old-idea");
    writeFileSync(join(repo, "a.txt"), "mine\n");
    git(repo, "commit", "-qam", "change a");
    git(repo, "switch", "-q", "main");
    writeFileSync(join(repo, "a.txt"), "uncommitted\n");

    try {
        await assert.rejects(app.workspace.switchBranch(id, me, { name: "old-idea" }), {
            status: 409,
            message: /would be overwritten/,
        });
        assert.equal(git(repo, "branch", "--show-current"), "main");
    } finally {
        git(repo, "checkout", "-q", "--", "a.txt");
    }

    const viewer = app.config.addUser("Vee", "viewer").user;
    const invited = app.config.addUser("Ivy", "guest", [String(id)]).user;

    await assert.rejects(app.workspace.switchBranch(id, viewer, { name: "old-idea" }), {
        status: 403,
    });
    await assert.rejects(app.workspace.switchBranch(id, invited, { name: "old-idea" }), {
        status: 403,
    });
    await assert.rejects(app.workspace.branches(id, viewer), { status: 403 });
    assert.equal((await app.workspace.branches(id, invited)).head !== undefined, true);
});

test("the branch sheet fetches the remote, so a push since the last fetch shows", async () => {
    const { origin, work } = remotePair("look");
    const id = await newSession(app, work);
    const me = owner(app);

    pushTo(origin, "b.txt");
    // Git's own status before any fetch still says nothing is behind: ahead and behind come from refs only a fetch moves.
    assert.equal(git(work, "status", "-sb").split("\n")[0], "## main...origin/main");

    const branches = await app.workspace.branches(id, me);
    const current = branches.local.find((branch) => branch.current);

    assert.deepEqual(current?.upstream, { name: "origin/main", ahead: 0, behind: 1, gone: false });
    assert.equal(branches.check?.name, "origin");
    assert.equal(branches.check?.error, undefined);
});

test("a branch that follows no remote branch is not fetched", async () => {
    const { origin, work } = remotePair("solo");
    const id = await newSession(app, work);

    git(work, "switch", "-qc", "solo");
    pushTo(origin, "c.txt");

    const branches = await app.workspace.branches(id, owner(app));

    assert.equal(branches.check !== undefined, true);
    assert.equal(branches.check?.name, undefined);
    assert.equal(branches.check?.error, undefined);
    assert.deepEqual(await app.workspace.remoteCommits(id, owner(app)), {
        incoming: [],
        outgoing: [],
    });
});

test("a remote that cannot be reached is said in the sheet, and the branches still list", async () => {
    const { work } = remotePair("unreachable");
    const id = await newSession(app, work);

    git(work, "remote", "set-url", "origin", join(root, "no-such-remote"));

    const branches = await app.workspace.branches(id, owner(app));

    assert.equal(
        branches.local.some((branch) => branch.current),
        true,
    );
    assert.equal(branches.check?.name, "origin");
    assert.match(branches.check?.error ?? "", /no-such-remote|does not appear/);
});

test("the commits on the remote and on the branch are listed, for the ↑ and the ↓", async () => {
    const { origin, work } = remotePair("between");
    const id = await newSession(app, work);
    const me = owner(app);

    pushTo(origin, "f.txt");
    git(work, "commit", "-q", "--allow-empty", "-m", "mine");
    // The picker looks at the remote first: the incoming commit is only known after a fetch.
    await app.workspace.branches(id, me);

    const remote = await app.workspace.remoteCommits(id, me);

    assert.equal(remote.upstream, "origin/main");
    assert.deepEqual(
        remote.incoming.map((commit) => commit.subject),
        ["add f.txt"],
    );
    assert.deepEqual(
        remote.outgoing.map((commit) => commit.subject),
        ["mine"],
    );
    assert.match(remote.incoming[0]?.short ?? "", /^[0-9a-f]{7,}$/);
});

test("Changes started a look at the remote on its own, and the next look is fresh", async () => {
    const { origin, work } = remotePair("soon");
    const id = await newSession(app, work);
    const me = owner(app);

    pushTo(origin, "d.txt");

    await app.workspace.changes(id, me);
    await until(
        () => git(work, "rev-parse", "origin/main") === git(origin, "rev-parse", "main"),
        "the look at the remote to bring the push in",
        8000,
    );
    const after = await app.workspace.changes(id, me);

    assert.equal(after.repo?.upstream?.behind, 1);
});

test("Changes asked with check waits for a look, so a review that just opened is fresh", async () => {
    const { origin, work } = remotePair("check");
    const id = await newSession(app, work);

    pushTo(origin, "e.txt");

    const changes = await app.workspace.changes(id, owner(app), undefined, { check: true });

    assert.deepEqual(changes.repo?.upstream, {
        name: "origin/main",
        ahead: 0,
        behind: 1,
        gone: false,
    });
});
