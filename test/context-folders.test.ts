import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { ContextFoldersDoc } from "../src/server/docs.ts";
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
let lastRequest: { messages: { sections?: Record<string, string> }[] } | undefined;

const sections = () => lastRequest?.messages.find((message) => message.sections)?.sections;

before(async () => {
    app = await openApp(
        scriptedModel((request) => {
            lastRequest = request as never;

            return fauxAssistantMessage([fauxText("ok")]);
        }),
    );
});

after(async () => {
    await app.close();
    cleanUp();
});

const foldersOf = async (id: ConversationId) =>
    (await app.harness.snapshot(ContextFoldersDoc, id, context))?.folders ?? [];

test("a session saves, prompts with, and forks its related folders", async () => {
    const first = join(root, "related-a");
    const second = join(root, "related-b");

    mkdirSync(first);
    mkdirSync(second);

    const { id } = await app.commands.createSession(owner(app), {
        cwd: work,
        contextFolders: [first, second, first, work],
    });

    assert.deepEqual(
        await foldersOf(id),
        [first, second],
        "resolved, deduplicated, without the working folder",
    );

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });

    lastRequest = undefined;
    await say(app, id, "hello");
    const text = sections()?.related_folders;

    assert.ok(text !== undefined, "the prompt has a related folders section");
    assert.ok(text.includes(first), "the first related folder is in the prompt");
    assert.ok(text.includes(second), "the second related folder is in the prompt");
    assert.match(text, /absolute paths/, "the prompt says how to reach them");

    // The same list gives the same text, so the section is a stable prefix.
    const { id: same } = await app.commands.createSession(owner(app), {
        cwd: work,
        contextFolders: [first, second],
    });

    await app.commands.configure(same, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });
    lastRequest = undefined;
    await say(app, same, "hello");
    assert.equal(sections()?.related_folders, text, "the same list gives the same section");

    const plain = await newSession(app);

    lastRequest = undefined;
    await say(app, plain, "hello");
    assert.equal(sections()?.related_folders, undefined, "a session with none has no section");
});

test("the session's related folders can change, and a fork starts with them", async () => {
    const first = join(root, "related-c");
    const second = join(root, "related-d");

    mkdirSync(first);
    mkdirSync(second);

    const { id } = await app.commands.createSession(owner(app), {
        cwd: work,
        contextFolders: [first, second],
    });

    await app.commands.configure(id, owner(app), { contextFolders: [second] });

    assert.deepEqual(await foldersOf(id), [second]);

    await app.commands.configure(id, owner(app), { contextFolders: [] });

    assert.deepEqual(await foldersOf(id), []);

    await app.commands.configure(id, owner(app), { contextFolders: [first] });
    const fork = await app.commands.fork(id, owner(app), {});

    assert.deepEqual(await foldersOf(fork.id), [first], "the fork starts with the same folders");
});

test("related folders must be local folders, at most 12", async () => {
    const first = join(root, "related-e");
    const file = join(root, "related-file");

    mkdirSync(first);
    writeFileSync(file, "x");

    const create = (contextFolders: unknown) =>
        app.commands.createSession(owner(app), { cwd: work, contextFolders });

    await assert.rejects(create("not a list"), /list of folders/);
    await assert.rejects(create([first, 3]), /is a path/);
    await assert.rejects(create([file]), /is a file, not a folder/);
    await assert.rejects(create(["ssh://host/srv"]), /local folders/);
    await assert.rejects(create(Array.from({ length: 13 }, () => first)), /12 related folders/);
});
