// Threading compaction with the queue: /compact while Pi works waits for the run, and a message sent while a session
// compacts waits in the queue until the compaction ends, then is answered after the summary.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep, Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import { QueuedCompactionsDoc } from "../src/server/docs.ts";
import {
    type App,
    cleanUp,
    context,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";

function gate() {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => {
        open = resolve;
    });

    return { promise, open };
}

let app: App;
let holdRun: (() => Promise<void>) | undefined;
let holdSummary: (() => Promise<void>) | undefined;
let failSummary = false;
const summaries: string[] = [];

const route: FauxResponseStep = async (request) => {
    const messages = (request as { messages: Message[] }).messages;
    const system = JSON.stringify(messages.filter((message) => message.role === "system"));
    const { text } = lastText(request as never);

    if (system.includes("context summarization assistant")) {
        summaries.push(text);

        if (holdSummary !== undefined) {
            await holdSummary();
        }

        return failSummary
            ? fauxAssistantMessage([], { stopReason: "error", errorMessage: "summary refused" })
            : fauxAssistantMessage([fauxText("SUMMARY of the old work")]);
    }

    if (text.includes("hold this run") && holdRun !== undefined) {
        await holdRun();
    }

    return fauxAssistantMessage([fauxText(`echo: ${text.slice(0, 200)}`)]);
};

before(async () => {
    process.env.PI_POCKET_COMPACT_CACHE = "off";
    app = await openApp(scriptedModel(route), join(root, "compaction-queue"));
    app.settings.getCompactionSettings = () =>
        ({ enabled: true, reserveTokens: 16_384, keepRecentTokens: 50 }) as never;
});

after(async () => {
    await app?.close();
    delete process.env.PI_POCKET_COMPACT_CACHE;
    cleanUp();
});

test("/compact while Pi is working is queued until the run ends, then compacts", async () => {
    const id = await newSession(app);

    await say(app, id, `old work: ${"x".repeat(4000)}`);
    const run = gate();
    const before = summaries.length;

    holdRun = () => run.promise;

    const { submissionId } = await app.commands.submit(id, owner(app), {
        text: "hold this run",
        requestId: crypto.randomUUID(),
    });

    await until(() => app.isBusy(id), "the run at work");

    await app.commands.compact(id, owner(app), "keep the plan");

    assert.equal(
        (await app.harness.snapshot(LiveDoc, id, context))?.compactions,
        undefined,
        "no compaction starts while the run is going",
    );
    assert.equal(summaries.length, before, "no summary is asked for while the run is going");

    const queued = (await app.harness.snapshot(QueuedCompactionsDoc, id, context))?.items ?? [];

    assert.equal(queued.length, 1, "the queued compaction is in the session's queue");
    assert.equal(queued[0]?.by, owner(app).id);
    assert.equal(queued[0]?.instructions, "keep the plan");
    assert.equal((await app.commands.queuedCompactions(id)).length, 1);

    holdRun = undefined;
    run.open();
    await (await app.harness.submission(submissionId, context))!.wait(context);

    await until(
        () => summaries.length === before + 1,
        "the queued compaction to ask for its summary",
    );
    assert.equal(
        (await app.harness.snapshot(QueuedCompactionsDoc, id, context))?.items.length ?? 0,
        0,
        "the queue entry leaves when the compaction starts",
    );
    await until(
        async () =>
            ((await app.harness.snapshot(LiveDoc, id, context))?.compactions?.length ?? 0) === 0,
        "the compaction to end",
    );
    assert.ok(
        (await app.transcripts.allEntries(id, true)).some((entry) => entry.kind === "compaction"),
        "the summary is placed",
    );
});

test("a queued compaction can be cancelled before it starts", async () => {
    const id = await newSession(app);

    await say(app, id, `old work: ${"x".repeat(4000)}`);
    const run = gate();
    const before = summaries.length;

    holdRun = () => run.promise;

    const { submissionId } = await app.commands.submit(id, owner(app), {
        text: "hold this run",
        requestId: crypto.randomUUID(),
    });

    await until(() => app.isBusy(id), "the run at work");
    await app.commands.compact(id, owner(app), "keep the cancelled plan");

    const [item] = (await app.harness.snapshot(QueuedCompactionsDoc, id, context))?.items ?? [];

    assert.ok(item !== undefined, "the compaction is queued");
    await app.commands.cancelQueuedCompaction(id, owner(app), item.task);

    const task = await app.harness.getTask(item.task as never, context);

    assert.equal(task?.state.status, "terminal");
    assert.equal(task?.state.outcome.status, "aborted");
    assert.equal(
        (await app.harness.snapshot(QueuedCompactionsDoc, id, context))?.items.length ?? 0,
        0,
        "the cancelled compaction leaves the queue",
    );

    holdRun = undefined;
    run.open();
    await (await app.harness.submission(submissionId, context))!.wait(context);
    await until(() => !app.isBusy(id), "the run to end");
    assert.equal(summaries.length, before, "no summary is asked for after the cancellation");
});

test("a message sent while Compacting context is queued and goes after the summary", async () => {
    const id = await newSession(app);

    await say(app, id, `old work: ${"x".repeat(4000)}`);
    await say(app, id, "more old work");

    const hold = gate();
    const before = summaries.length;

    holdSummary = () => hold.promise;
    await app.commands.compact(id, owner(app), "keep the question");
    await until(() => summaries.length > before, "the compaction to start");

    const { submissionId } = await app.commands.submit(id, owner(app), {
        text: "message during compaction",
        requestId: crypto.randomUUID(),
    });
    const record = await (await app.harness.submission(submissionId, context))!.status(context);

    assert.equal(record.status, "queued", "the message waits in the queue");
    assert.equal(
        (await app.harness.snapshot(LiveDoc, id, context))?.run,
        undefined,
        "no run starts while Compacting context",
    );
    assert.ok(
        (await app.harness.snapshot(InboxDoc, id, context))?.items.some(
            (item) => item.id === submissionId && item.mode === "followUp",
        ),
        "the message is in the session's queue",
    );

    holdSummary = undefined;
    hold.open();

    await until(async () => {
        const entries = await app.transcripts.allEntries(id, true);
        const summaryAt = entries.findIndex((entry) => entry.kind === "compaction");
        const userAt = entries.findIndex(
            (entry) => entry.kind === "user" && entry.text === "message during compaction",
        );
        const answerAt = entries.findIndex(
            (entry) =>
                entry.kind === "assistant" &&
                JSON.stringify(entry).includes("echo: message during compaction"),
        );

        return summaryAt >= 0 && userAt > summaryAt && answerAt > userAt;
    }, "the summary, then the queued message and its answer");
    await until(() => !app.isBusy(id), "the answer's run to end");
});

test("a message queued while Compacting context still runs if the compaction fails", async () => {
    const id = await newSession(app);

    await say(app, id, `old work: ${"x".repeat(4000)}`);
    await say(app, id, "more old work");

    const hold = gate();
    const before = summaries.length;

    holdSummary = () => hold.promise;
    failSummary = true;

    try {
        await app.commands.compact(id, owner(app), undefined);
        await until(() => summaries.length > before, "the compaction to start");

        const { submissionId } = await app.commands.submit(id, owner(app), {
            text: "runs after failed compaction",
            requestId: crypto.randomUUID(),
        });

        assert.equal(
            (await (await app.harness.submission(submissionId, context))!.status(context)).status,
            "queued",
        );

        holdSummary = undefined;
        hold.open();
        await until(async () => {
            const entries = await app.transcripts.allEntries(id, true);

            return (
                entries.some(
                    (entry) =>
                        entry.kind === "user" && entry.text === "runs after failed compaction",
                ) &&
                entries.some(
                    (entry) =>
                        entry.kind === "assistant" &&
                        JSON.stringify(entry).includes("echo: runs after failed compaction"),
                )
            );
        }, "the queued message to run after the failed compaction");
    } finally {
        failSummary = false;
        holdSummary = undefined;
        hold.open();
    }
});
