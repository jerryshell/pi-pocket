// Related folders: the extension's route stores the list, and core reads it back for the prompt, a fork, and a subagent.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { ContextFoldersDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";
import {
    cleanUp,
    context,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    work,
} from "./helpers.ts";

let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let base = "";
let lastRequest: { messages: { sections?: Record<string, string> }[] } | undefined;

const sections = () => lastRequest?.messages.find((message) => message.sections)?.sections;

before(async () => {
    app = await openApp(
        scriptedModel((request) => {
            lastRequest = request as never;

            return fauxAssistantMessage([fauxText("ok")]);
        }),
    );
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

const folder = async (id: ConversationId, asked: unknown) => {
    const response = await fetch(`${base}/api/x/related-folders/folders/${id}`, {
        method: "PUT",
        headers: {
            authorization: `Bearer ${app.config.ownerToken}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        body: JSON.stringify({ folders: asked }),
    });

    return { status: response.status, data: (await response.json()) as Record<string, unknown> };
};

const readBack = async (id: ConversationId) => {
    const response = await fetch(`${base}/api/x/related-folders/folders/${id}`, {
        headers: { authorization: `Bearer ${app.config.ownerToken}`, "x-pocket": "1" },
    });

    return (await response.json()) as { folders: string[]; cwd: string };
};

const foldersOf = async (id: ConversationId) =>
    (await app.harness.snapshot(ContextFoldersDoc, id, context))?.folders ?? [];

test("the extension stores the list, and the prompt, a fork, and a plain session read it", async () => {
    const first = join(root, "related-a");
    const second = join(root, "related-b");

    mkdirSync(first);
    mkdirSync(second);

    const id = await newSession(app);
    const saved = await folder(id, [first, second, first, work]);

    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    assert.deepEqual(
        await foldersOf(id),
        [first, second],
        "resolved, deduplicated, without the working folder",
    );
    assert.deepEqual((await readBack(id)).folders, [first, second], "the sheet reads it back");
    assert.equal((await readBack(id)).cwd, work, "and its working folder");

    lastRequest = undefined;
    await say(app, id, "hello");
    const text = sections()?.related_folders;

    assert.ok(text !== undefined, "the prompt has a related folders section");
    assert.ok(text.includes(first), "the first related folder is in the prompt");
    assert.ok(text.includes(second), "the second related folder is in the prompt");
    assert.match(text, /absolute paths/, "the prompt says how to reach them");

    // The same list gives the same text, so the section is a stable prefix.
    const same = await newSession(app);

    assert.equal((await folder(same, [first, second])).status, 200);
    lastRequest = undefined;
    await say(app, same, "hello");
    assert.equal(sections()?.related_folders, text, "the same list gives the same section");

    const plain = await newSession(app);

    lastRequest = undefined;
    await say(app, plain, "hello");
    assert.equal(sections()?.related_folders, undefined, "a session with none has no section");

    // A fork starts with the same list; a subagent is copied by core in its own transaction.
    const fork = await app.commands.fork(id, owner(app), {});

    assert.deepEqual(await foldersOf(fork.id), [first, second], "the fork starts with them");
});

test("the list can be changed, emptied, and ends without the working folder", async () => {
    const first = join(root, "related-c");
    const second = join(root, "related-d");

    mkdirSync(first);
    mkdirSync(second);

    const id = await newSession(app);

    await folder(id, [first, second]);
    assert.deepEqual((await folder(id, [second])).data, { folders: [second] });
    assert.deepEqual(await foldersOf(id), [second]);
    assert.deepEqual((await folder(id, [])).data, { folders: [] });
    assert.deepEqual(await foldersOf(id), []);
});

test("related folders must be local folders, at most 12, and there", async () => {
    const first = join(root, "related-e");
    const file = join(root, "related-file");

    mkdirSync(first);
    writeFileSync(file, "x");

    const id = await newSession(app);
    const refused = async (asked: unknown) => (await folder(id, asked)).status;

    assert.equal(await refused("not a list"), 400);
    assert.equal(await refused([first, 3]), 400);
    assert.equal(await refused([file]), 400);
    assert.equal(await refused(["ssh://host/srv"]), 400);
    assert.equal(await refused(join(root, "nowhere-at-all")), 400);
    assert.equal(await refused(Array.from({ length: 13 }, () => first)), 400);
    assert.deepEqual(await foldersOf(id), [], "a refusal changes nothing");
});
