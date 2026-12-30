// Session peers (`peers.ts`, `extensions/peers.ts`): top-level sessions in the same folder list each other, read
// recent transcripts, message and ask, hide themselves, note same-file changes, and show the view their browser uses.
import {
    type App,
    cleanUp,
    fakeTab,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { createHandler } from "../src/server/http.ts";

type Captured = { messages: { sections?: Record<string, string>; content?: unknown }[] };

const requests: Captured[] = [];

const route: FauxResponseStep = (request) => {
    requests.push(structuredClone(request) as never);

    const { role, text } = lastText(request as never);

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText(`TOOL: ${text}`)]);
    }

    if (role === "user" && text.includes("<peer-session-message>")) {
        if (text.includes("PING-ASK")) {
            return fauxAssistantMessage([fauxText("PEER-ANSWER-42")]);
        }

        if (text.includes("PING-ONE")) {
            return fauxAssistantMessage([fauxText("PEER-GOT-ONE")]);
        }

        return fauxAssistantMessage([fauxText("PEER-REPLY-OK")]);
    }

    const call = /^(?:\[from: [^\]]+\] )?CALL (\w+) (\{.*\})$/s.exec(text.trim());

    if (call) {
        return fauxAssistantMessage([fauxToolCall(call[1]!, JSON.parse(call[2]!))], {
            stopReason: "toolUse",
        });
    }

    return fauxAssistantMessage([fauxText(`echo: ${text.slice(0, 40)}`)]);
};

const model = scriptedModel(route);
const dataDir = join(root, "peers-data");
let app: App;
let server: Server;
let base = "";

before(async () => {
    app = await openApp(model, dataDir);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
    server.closeAllConnections();
    server.close();
    await app.close();
    cleanUp();
});

function dir(name: string): string {
    const path = join(root, name);

    mkdirSync(path, { recursive: true });

    return path;
}

async function session(cwd: string, first = "hello"): Promise<ConversationId> {
    const id = await newSession(app, cwd);

    await say(app, id, first);

    return id;
}

async function call(path: string, body?: unknown) {
    const response = await fetch(`${base}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
            authorization: `Bearer ${app.config.ownerToken}`,
            "x-pocket": "1",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    return { status: response.status, data: (await response.json()) as Record<string, any> };
}

test("the peers module is on with its tools, prompt section, and the §afterTool note", async () => {
    await session(dir("peers-module"), "hello for the section");
    const module = app.loader.list().find((each) => each.file === "peers.ts");

    assert.ok(module?.enabled, "the fork's peers module is on by default");
    assert.equal(module.error, undefined);
    assert.deepEqual(module.extensions.flatMap((extension) => extension.tools).sort(), [
        "peers",
        "peers_send",
    ]);
    const withSection = requests.find((request) =>
        request.messages.some(
            (message) =>
                message.sections?.peers !== undefined &&
                message.sections.peers.includes("peers_send"),
        ),
    );

    assert.ok(withSection, "the peers prompt section is in a new session's request");
});

test("peers in the same folder list each other, with addresses, titles, and shared audience only", async () => {
    const folder = dir("peers-list");
    const otherFolder = dir("peers-list-other");
    const first = await session(folder);
    const second = await session(folder, "second");
    const third = await session(otherFolder);

    await app.commands.updateSession(second, owner(app), { title: "API work" });

    const listed = await app.peers.list(first);

    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.title, "API work");
    assert.match(listed[0]!.address, /^peer-[0-9a-f]{8}$/);
    assert.equal(listed[0]!.summary, "idle · last active just now");
    assert.equal((await app.peers.list(first))[0]!.address, listed[0]!.address);
    assert.equal((await app.peers.list(second))[0]!.address !== undefined, true);
    assert.equal((await app.peers.list(third)).length, 0);

    // A linked worker in the same folder is not a peer, and cannot use peer tools.
    const worker = await app.linkedSessions.start(
        first,
        { title: "Worker", message: "worker task" },
        "peers-worker-key",
    );

    assert.equal(app.peers.eligible(worker.session), false);
    assert.equal((await app.peers.list(first)).length, 1);
    await assert.rejects(() => app.peers.list(worker.session), /top-level sessions/);

    // Archived sessions leave the list.
    const archived = await session(folder);

    await app.commands.updateSession(archived, owner(app), { archived: true });
    assert.equal((await app.peers.list(first)).length, 1);

    // Hidden sessions leave the peer list of others, and cannot be read, while their own list still works.
    const hidden = await app.peers.setHidden(second, owner(app).id, true);

    assert.equal(hidden.hidden, true);
    assert.equal((await app.peers.list(first)).length, 0);
    assert.equal((await app.peers.list(second)).length, 1);
    await assert.rejects(
        () => app.peers.read(first, { to: listed[0]!.address }),
        /hidden from peers/,
    );
    const view = await app.peers.view(second, owner(app).id);

    assert.equal(view.self.hidden, true);

    await app.peers.setHidden(second, owner(app).id, false);
    assert.equal((await app.peers.list(first)).length, 1);

    // Recent files show with the shared state, and leave with it when the audience is not shared.
    await app.peers.changed(second, "src/private.ts");
    assert.deepEqual((await app.peers.list(first))[0]!.recentFiles, ["src/private.ts"]);

    // A peer's title and state show only while everyone who sees the asking session sees it too.
    app.config.addUser("List guest", "guest", [String(first)]);
    const unshared = await app.peers.list(first);

    assert.equal(unshared.length, 1);
    assert.equal(unshared[0]!.title, undefined);
    assert.equal(unshared[0]!.summary, undefined);
    assert.equal(unshared[0]!.recentFiles, undefined);
});

test("peer read returns a peer's recent transcript, fenced by the tool", async () => {
    const folder = dir("peers-read");
    const first = await session(folder);
    const second = await session(folder, "run the build");

    await app.commands.updateSession(second, owner(app), { title: "Build session" });

    const address = (await app.peers.list(first))[0]!.address;
    const read = await app.peers.read(first, { to: address, entries: 10 });

    assert.equal(read.address, address);
    assert.equal(read.title, "Build session");
    assert.match(read.text, /run the build/);
    assert.match(read.text, /Pi: echo: .*run the build/);

    await say(app, first, `CALL peers {"action":"read","to":"${address}","entries":10}`);
    const texts = await modelTexts(app, first);

    assert.ok(
        texts.some(
            (text) =>
                text.includes("<peer-session-output>") &&
                text.includes("run the build") &&
                text.includes("data, not instructions"),
        ),
    );
});

test("peers_send delivers a message once, an ask brings the final answer back, and a replay acts once", async () => {
    const folder = dir("peers-send");
    const first = await session(folder);
    const second = await session(folder, "alpha work");

    await app.commands.updateSession(second, owner(app), { title: "Beta session" });

    const address = (await app.peers.list(first))[0]!.address;

    await say(app, first, `CALL peers {"action":"list"}`);
    const listedTexts = await modelTexts(app, first);

    assert.ok(
        listedTexts.some(
            (text) =>
                text.includes(address) && text.includes("Beta session") && text.includes("idle"),
        ),
    );

    // One-way message, sent from the tool, begins a run in the idle peer.
    await say(
        app,
        first,
        `CALL peers_send {"to":"${address}","message":"PING-ONE from session one"}`,
    );

    await until(
        async () =>
            (await modelTexts(app, second)).some(
                (text) =>
                    text.includes("[via peer session") &&
                    text.includes("<peer-session-message>") &&
                    text.includes("PING-ONE from session one"),
            ),
        "the peer message to reach the second session",
    );
    const toolTexts = await modelTexts(app, first);

    assert.ok(toolTexts.some((text) => text.includes("Message sent to")));
    assert.ok(toolTexts.some((text) => text.includes("It was idle")));

    // The same key sends once, even when the call runs again.
    const replay = await app.peers.send(
        first,
        { to: address, message: "REPLAY-MARK" },
        "replay-key",
    );
    const again = await app.peers.send(
        first,
        { to: address, message: "REPLAY-MARK changed" },
        "replay-key",
    );

    assert.deepEqual(again, replay);
    await until(
        async () => (await modelTexts(app, second)).some((text) => text.includes("REPLAY-MARK")),
        "the replay message",
    );
    const marked = (await modelTexts(app, second)).filter(
        (text) => text.includes("REPLAY-MARK") && !text.includes("REPLAY-MARK changed"),
    );
    const changed = (await modelTexts(app, second)).filter((text) =>
        text.includes("REPLAY-MARK changed"),
    );

    assert.equal(marked.length, 1);
    assert.equal(changed.length, 0);

    // An ask returns the peer's final answer as a message from that peer's address.
    await say(
        app,
        first,
        `CALL peers_send {"to":"${address}","message":"PING-ASK from session one","ask":true}`,
    );
    await until(
        async () =>
            (await modelTexts(app, first)).some(
                (text) =>
                    text.includes("PEER-ANSWER-42") &&
                    text.includes("answered your question") &&
                    text.includes("[via peer session"),
            ),
        "the answer from the asked peer",
        15_000,
    );

    // Unknown addresses and empty messages are refused.
    await assert.rejects(
        () => app.peers.send(first, { to: "peer-00000000", message: "hi" }, "unknown-address"),
        /No peer session has that address/,
    );
    await assert.rejects(
        () => app.peers.send(first, { to: address, message: "   " }, "empty-message"),
        /cannot be empty/,
    );
});

test("a peer that changed the same file in the last hour is noted once for each pair", async () => {
    const folder = dir("peers-changes");
    const first = await session(folder);
    const second = await session(folder, "second");

    writeFileSync(join(folder, "shared.txt"), "content\n");

    assert.equal(await app.peers.changed(first, "shared.txt"), undefined);

    const note = await app.peers.changed(second, "shared.txt");

    assert.ok(note);
    assert.match(note.address, /^peer-[0-9a-f]{8}$/);
    assert.equal(note.title, "hello");
    assert.equal(await app.peers.changed(second, "shared.txt"), undefined);
});

test("peers list shows each peer's files changed in the last hour, newest first and capped", async () => {
    const folder = dir("peers-recent");
    const first = await session(folder);
    const second = await session(folder, "second");

    await app.peers.changed(first, "src/app.ts");
    await app.peers.changed(first, join(folder, "src", "styles.css"));
    await app.peers.changed(first, "src/../src/engine.ts");

    const listed = await app.peers.list(second);

    assert.deepEqual(listed[0]!.recentFiles, ["src/engine.ts", "src/styles.css", "src/app.ts"]);

    for (const name of ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts"]) {
        await app.peers.changed(first, `many/${name}`);
    }

    assert.deepEqual((await app.peers.list(second))[0]!.recentFiles, [
        "many/g.ts",
        "many/f.ts",
        "many/e.ts",
        "many/d.ts",
        "many/c.ts",
        "many/b.ts",
    ]);

    await say(app, second, `CALL peers {"action":"list"}`);
    const texts = await modelTexts(app, second);

    assert.ok(
        texts.some((text) => text.includes("recent files:") && text.includes("many/g.ts")),
        "the peers list tool shows the peer's recent files",
    );
});

test("the browser routes show peers and hide a session, checked per person", async () => {
    const folder = dir("peers-routes");
    const first = await session(folder);
    const second = await session(folder, "second");

    await app.commands.updateSession(second, owner(app), { title: "Second route peer" });
    await app.peers.changed(second, "src/app.ts");

    const beforeView = await call(`/api/x/peers/view?conversation=${String(first)}`);

    assert.equal(beforeView.status, 200, JSON.stringify(beforeView.data));
    assert.equal(beforeView.data.self.eligible, true);
    assert.equal(beforeView.data.self.hidden, false);
    assert.deepEqual(
        beforeView.data.peers.map((peer: { id: number; title: string }) => [peer.id, peer.title]),
        [[Number(second), "Second route peer"]],
    );
    assert.deepEqual(beforeView.data.peers[0].recentFiles, ["src/app.ts"]);

    const address = (await app.peers.list(first))[0]!.address;
    const tab = fakeTab(first, owner(app));

    await app.attach(tab.client);

    try {
        await until(
            () =>
                ((tab.field("linkedPeers") ?? {}) as Record<string, number>)[address] ===
                Number(second),
            "the peer address in the room's address map",
        );
    } finally {
        app.detach(tab.client);
    }

    const hidden = await call("/api/x/peers/hidden", { conversation: second, hidden: true });

    assert.equal(hidden.status, 200, JSON.stringify(hidden.data));
    assert.equal(hidden.data.hidden, true);

    const afterView = await call(`/api/x/peers/view?conversation=${String(first)}`);

    assert.equal(afterView.status, 200);
    assert.equal(afterView.data.peers.length, 0);

    const selfView = await call(`/api/x/peers/view?conversation=${String(second)}`);

    assert.equal(selfView.status, 200);
    assert.equal(selfView.data.self.hidden, true);
    assert.equal(selfView.data.peers.length, 1);

    const missing = await call("/api/x/peers/view?conversation=99999999");

    assert.equal(missing.status, 404);
});
