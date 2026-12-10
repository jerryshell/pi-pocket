// Loop: Pi takes the next round by itself until a person stops it, and Stop or /loop-off ends the loop.
import { LoopDoc } from "../src/server/extensions/loop.ts";
import {
    type App,
    cleanUp,
    context,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

/** Pi answers in words only: every round is one answer, which the loop goes on from. */
let failNextRound = false;

const route: FauxResponseStep = (request) => {
    const { text } = lastText(request as never);

    // A provider's bad minute: the first round of the next loop fails, and the loop must try again.
    if (failNextRound && text.includes("[loop] ")) {
        failNextRound = false;

        return fauxAssistantMessage([], {
            stopReason: "error",
            errorMessage: "Invalid request: unsupported parameter temperature",
        });
    }

    // A round that runs a tool: the loop must not tell the next one that it changed nothing.
    if (text.includes("[loop] ") && text.includes("use a tool")) {
        return fauxAssistantMessage([fauxToolCall("bash", { command: "true" })], {
            stopReason: "toolUse",
        });
    }

    return fauxAssistantMessage([fauxText(`answered: ${text.slice(0, 40)}`)]);
};

const model = scriptedModel(route);
let app: App;

before(async () => {
    app = await openApp(model);
});

after(async () => {
    await app?.close();
    cleanUp();
});

const commandId = (name: string): string => {
    const found = app.webs.commands().find((each) => each.name === name);

    assert.ok(found, `the module adds /${name}`);

    return found.id;
};

async function run(id: ConversationId, name: string, args = "") {
    return app.extensionCommands.run(id, owner(app), {
        commandId: commandId(name),
        args,
        requestId: crypto.randomUUID(),
    });
}

/** The text of the session's messages to Pi, each as stored. */
async function messages(id: ConversationId): Promise<string[]> {
    const page = await (await app.harness.conversation(id, context))!.entries(
        {},
        500,
        undefined,
        context,
    );

    return page.items
        .filter((entry) => entry.kind === "pi.user")
        .map((entry) => JSON.stringify(entry.model));
}

/** The texts of a session's messages to Pi, for an app of its own. */
async function entriesOf(app: App, id: ConversationId): Promise<string[]> {
    const page = await (await app.harness.conversation(id, context))!.entries(
        {},
        500,
        undefined,
        context,
    );

    return page.items
        .filter((entry) => entry.kind === "pi.user")
        .map((entry) => JSON.stringify(entry.model));
}

/** The rounds Pi went on with: each is a message of the loop's. */
async function rounds(id: ConversationId): Promise<number> {
    return (await messages(id)).filter((text) => text.includes("[loop] ")).length;
}

async function loopOf(id: ConversationId) {
    return (await app.harness.snapshot(LoopDoc, id, context))?.on;
}

test("a loop takes round after round by itself, and a person's stop ends it", async () => {
    const id = await newSession(app);
    const command = app.webs.commands().find((each) => each.name === "loop-on");

    assert.equal(command?.scope, "conversation", "the people who steer the session start it");

    const started = await run(id, "loop-on", "make it better");

    assert.equal(started.type, "card");
    assert.match(String((started as { output?: string }).output), /Loop on: make it better/);

    // The first round comes from the command, the others from Pi's answer: no person sends anything.
    await until(async () => (await rounds(id)) >= 3, "three rounds by themselves", 30_000);
    assert.equal((await loopOf(id))?.goal, "make it better");
    // No tool ran in any of them, so each next round is told to change something.
    assert.match((await messages(id)).join("\n"), /changed nothing/);

    await app.commands.abort(id, owner(app));
    await until(
        async () => (await loopOf(id)) === undefined,
        "the loop to end after the stop",
        30_000,
    );

    const count = await rounds(id);

    await new Promise((resolve) => setTimeout(resolve, 2_000));
    assert.equal(await rounds(id), count, "no round after the stop");
});

test("/loop-off ends the loop after the current answer", async () => {
    const id = await newSession(app);

    await run(id, "loop-on", "keep at it");
    await until(async () => (await rounds(id)) >= 1, "the first round", 30_000);

    const ended = await run(id, "loop-off");

    assert.equal(ended.type, "toast");
    await until(async () => (await loopOf(id)) === undefined, "the loop to be off");

    const count = await rounds(id);

    await new Promise((resolve) => setTimeout(resolve, 2_000));
    assert.equal(await rounds(id), count, "no round after /loop-off");
});

test("the status line's route says what the loop is, and the people who steer end it", async () => {
    const { createServer } = await import("node:http");
    const { createHandler } = await import("../src/server/http.ts");
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const call = async (token: string, path: string, body?: unknown) => {
        const response = await fetch(`${base}/api/x/loop/${path}`, {
            method: body === undefined ? "GET" : "POST",
            headers: {
                authorization: `Bearer ${token}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });

        return { status: response.status, data: (await response.json()) as Record<string, any> };
    };

    try {
        const id = await newSession(app);

        await run(id, "loop-on", "make it better");
        // Pi's run would go on by itself: the loop's own round is all this test needs.
        await app.commands.abort(id, owner(app));

        const seen = await call(app.config.ownerToken, `loop?conversation=${String(id)}`);

        assert.equal(seen.status, 200);
        assert.equal(seen.data.on.goal, "make it better", "the status line's words are the loop's");
        assert.equal(typeof seen.data.on.at, "number");

        const viewer = app.config.addUser("Val", "viewer").token;

        assert.equal(
            (await call(viewer, "loop/stop", { conversation: id, off: true })).status,
            404,
            "a viewer ends no loop",
        );
        assert.equal((await loopOf(id))?.goal, "make it better");

        const stopped = await call(app.config.ownerToken, "loop/stop", {
            conversation: id,
            off: true,
        });

        assert.equal(stopped.status, 200);
        assert.equal(stopped.data.on, null);
        assert.equal(await loopOf(id), undefined, "the sheet's Stop ends the loop");
    } finally {
        server.close();
    }
});

test("/loop-off on a session without a loop says so, and changes nothing", async () => {
    const id = await newSession(app);
    const ended = await run(id, "loop-off");

    assert.equal(ended.type, "toast");
    assert.equal(await loopOf(id), undefined);
});

test("a round that runs a tool is not told that it changed nothing", async () => {
    const id = await newSession(app);

    await run(id, "loop-on", "use a tool to make it better");
    await until(async () => (await rounds(id)) >= 2, "two rounds", 30_000);
    assert.doesNotMatch((await messages(id)).join("\n"), /changed nothing/);

    await run(id, "loop-off");
});

test("a new loop goes on from the session's round count", async () => {
    const id = await newSession(app);

    await run(id, "loop-on", "count the rounds");
    await until(async () => ((await loopOf(id))?.round ?? 0) >= 2, "two rounds", 30_000);
    await run(id, "loop-off");
    await until(async () => (await loopOf(id)) === undefined, "the loop to be off");

    const counted = (await app.harness.snapshot(LoopDoc, id, context))?.rounds ?? 0;

    assert.ok(counted >= 2, "the rounds the session took are kept after the loop");
    await run(id, "loop-on", "again");
    assert.ok(
        ((await loopOf(id))?.round ?? 0) >= counted,
        "a new loop does not start the count over",
    );
    await run(id, "loop-off");
});

test("a time budget ends the loop with a closing report", async () => {
    const id = await newSession(app);

    await run(id, "loop-on", "2s keep at it");

    const started = await loopOf(id);

    assert.equal(started?.goal, "keep at it", "the budget word is not part of the aim");
    assert.equal(started?.budgetMs, 2_000);
    assert.equal(typeof started?.deadline, "number");

    await until(
        async () => (await loopOf(id)) === undefined,
        "the loop to stop at its budget",
        60_000,
    );
    assert.match(
        (await messages(id)).join("\n"),
        /time budget \(2s\) is used up/,
        "a closing report was asked for, not just a stop",
    );

    const count = await rounds(id);

    await new Promise((resolve) => setTimeout(resolve, 2_000));
    assert.equal(await rounds(id), count, "no round after the report");
});

test("a time budget out of range is refused, and starts nothing", async () => {
    const id = await newSession(app);
    const refused = await run(id, "loop-on", "0s go");

    assert.equal(refused.type, "toast");
    assert.match(String((refused as { message?: string }).message), /not a time budget/);
    assert.equal(await loopOf(id), undefined, "no loop on a budget this copy cannot keep");
});

test("a round that failed is tried again after a restart, which does not read it as the loop's end", async () => {
    const dir = join(root, "loop-restart");
    const first = await openApp(scriptedModel(route), dir);
    const id = await newSession(first);
    const start = first.webs.commands().find((each) => each.name === "loop-on");

    assert.ok(start, "the module adds /loop-on");

    failNextRound = true;
    await first.extensionCommands.run(id, owner(first), {
        commandId: start.id,
        args: "keep at it",
        requestId: crypto.randomUUID(),
    });

    // The round has gone out, and the loop's document says so before the process goes.
    await until(
        async () => (await entriesOf(first, id)).some((entry) => entry.includes("[loop] Round 1")),
        "the first round",
        30_000,
    );
    assert.equal((await first.harness.snapshot(LoopDoc, id, context))?.on?.round, 1);
    await first.close();

    const again = await openApp(scriptedModel(route), dir);

    try {
        // The failed round is tried again, with what went wrong in the next round's words: a restart is no end.
        await until(
            async () =>
                (await entriesOf(again, id)).some((entry) =>
                    entry.includes("The last round failed"),
                ),
            "the round after the failure, after the restart",
            60_000,
        );
        assert.ok(
            (await again.harness.snapshot(LoopDoc, id, context))?.on !== undefined,
            "the loop is still on",
        );

        const off = again.webs.commands().find((each) => each.name === "loop-off");

        await again.extensionCommands.run(id, owner(again), {
            commandId: off!.id,
            args: "",
            requestId: crypto.randomUUID(),
        });
    } finally {
        await again.close();
    }
});

test("a round that fails is tried again, and the next round knows why", async () => {
    const id = await newSession(app);

    failNextRound = true;
    await run(id, "loop-on", "keep at it");

    await until(
        async () => {
            const said = (await messages(id)).join("\n");

            return said.includes("The last round failed") && (await loopOf(id)) !== undefined;
        },
        "the round after the failure",
        60_000,
    );
    assert.match(
        (await messages(id)).join("\n"),
        /Invalid request: unsupported parameter temperature/,
    );

    await run(id, "loop-off");
});
