// A conversation's prompt-cache misses reach the room's view: the miss rides on the answer that paid it, and the stats
// count the session's total from the transcript's start, past a compaction that hid those answers from the context
// (`src/server/cache-misses.ts`, `room.ts`, and the projection's `cacheMiss`).
import {
    type App,
    cleanUp,
    context,
    fakeTab,
    newSession,
    openApp,
    owner,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Usage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";

let app: App;

before(async () => {
    app = await openApp(scriptedModel());
});

after(async () => {
    await app?.close();
    cleanUp();
});

const at = (seconds: number) => 1_000_000 + seconds * 1_000;

/** An answer as Pi Durable keeps it, with the usage its request billed. */
async function answer(id: ConversationId, usage: Usage, timestamp: number): Promise<void> {
    const message = { ...fauxAssistantMessage("done"), timestamp, usage };

    await app.harness.commit(async (tx) => {
        await tx.appendEntry(id, { kind: "pi.assistant", model: [message] });
    }, context);
}

/** The view updates a tab got, oldest first. */
const views = (tab: ReturnType<typeof fakeTab>) =>
    tab.events.filter((each) => each.event === "view").map((each) => each.data);

/** The newest cache-waste total on the wire. */
const waste = (tab: ReturnType<typeof fakeTab>) =>
    views(tab)
        .map((data) => data.stats as { cacheWaste?: Record<string, number> } | undefined)
        .findLast((stats) => stats?.cacheWaste !== undefined)?.cacheWaste;

const miss = (tab: ReturnType<typeof fakeTab>) =>
    views(tab)
        .flatMap(
            (data) =>
                (data.entries ?? []) as {
                    kind: string;
                    cacheMiss?: Record<string, number | boolean>;
                }[],
        )
        .findLast((each) => each.kind === "assistant" && each.cacheMiss !== undefined)?.cacheMiss;

/** A prompt written to the cache, at $37.50/M. */
const wrote = (tokens: number): Usage => ({
    input: 0,
    output: 10,
    cacheRead: 0,
    cacheWrite: tokens,
    totalTokens: tokens + 10,
    cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: (tokens / 1e6) * 37.5,
        total: (tokens / 1e6) * 37.5,
    },
});

/** The same prompt billed again as input, at $30/M. */
const rebilled = (tokens: number): Usage => ({
    input: tokens,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: tokens + 10,
    cost: {
        input: (tokens / 1e6) * 30,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: (tokens / 1e6) * 30,
    },
});

/** A compaction whose summary keeps `head` and what follows it: the answers before it leave the context. */
async function compact(id: ConversationId, head: number): Promise<void> {
    await app.harness.commit(async (tx) => {
        await tx.appendEntry(id, {
            kind: "pi.compaction",
            head,
            model: [
                {
                    role: "user",
                    content: [{ type: "text", text: "the summary" }],
                    timestamp: at(500),
                },
            ],
            data: { reason: "manual" },
        } as never);
    }, context);
}

/** One of the person's messages, the first entry a compaction keeps here. */
async function message(id: ConversationId, timestamp: number): Promise<number> {
    const entry = await app.harness.commit(
        async (tx) =>
            tx.appendEntry(id, {
                kind: "pi.user",
                model: [{ role: "user", content: "what next?", timestamp }],
            } as never),
        context,
    );

    return Number(entry.id);
}

test("the answer that paid a cache miss carries it, and the stats count it", async () => {
    const id = await newSession(app);
    const tab = fakeTab(id, owner(app));

    await app.attach(tab.client);

    try {
        // A cache write of 100k at $37.50/M, then 7 minutes later the same prompt as input at $30/M.
        await answer(id, wrote(100_000), at(0));
        await answer(id, rebilled(100_000), at(420));

        await until(
            () => miss(tab) !== undefined && waste(tab) !== undefined,
            "the cache miss's view",
        );

        assert.deepEqual(miss(tab), {
            missedTokens: 100_000,
            missedCost: 3,
            idleMs: 420_000,
            modelChanged: false,
        });
        assert.deepEqual(waste(tab), { missedTokens: 100_000, missedCost: 3, missCount: 1 });
    } finally {
        app.detach(tab.client);
    }
});

test("a miss before a compaction still counts: the totals are the session's, not the context's", async () => {
    const id = await newSession(app);
    const tab = fakeTab(id, owner(app));

    await app.attach(tab.client);

    try {
        // An answer the context loses: 100k written, then billed again.
        await answer(id, wrote(100_000), at(0));
        await answer(id, rebilled(100_000), at(420));

        // A compaction that keeps only the message and what follows it.
        await compact(id, await message(id, at(500)));

        // The context after it, with a miss of its own.
        await answer(id, wrote(50_000), at(600));
        await answer(id, rebilled(50_000), at(700));

        await until(() => waste(tab)?.missCount === 2, "both misses counted");
        assert.deepEqual(waste(tab), { missedTokens: 150_000, missedCost: 4.5, missCount: 2 });
    } finally {
        app.detach(tab.client);
    }
});
