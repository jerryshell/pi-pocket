// Starting a subagent on a session's work (`handoff.ts`). A brief goes to a new linked session, and its answer comes
// back here as a report. The session this starts from keeps its run and its context. A brief the conversation's cache
// cannot carry is written here instead, so the conversation is never paid for twice.
import {
    type App,
    cleanUp,
    context,
    modelTexts,
    newSession,
    openApp,
    owner,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { HandoffsDoc, PlanDoc, RunFailureDoc } from "../src/server/docs.ts";

const SUMMARY = [
    "## Goal",
    "Finish the migration of the webhooks.",
    "",
    "## Constraints & Preferences",
    "- Do not push.",
    "",
    "## Next Steps",
    "1. Migrate the last two webhooks.",
].join("\n");
const NOTE = "The new API names are at the top of src/billing/api.ts. Do not push.";
const ANSWER = "Migrated the last two webhooks; pnpm test:unit passes.";
const SAID = "Short answer, as you asked.";
/** The instruction's first words, as the route finds a summary request. */
const ASKED = "The messages above are a conversation to summarize";
let requested = 0;

/** A request the test holds open: the run it belongs to stays busy until it is released. */
let held: Promise<void> | undefined;
/** A summary request the test holds open: the handoff stays at its brief until it is released. */
let summaryHeld: Promise<void> | undefined;
/** How many summaries were asked for, by kind: a cold one pays for the whole conversation again. */
let warm = 0;
let cold = 0;

const route: FauxResponseStep = async (request) => {
    requested++;

    const messages = (request as { messages: { role: string }[] }).messages;
    const said = JSON.stringify(messages);

    if (said.includes(ASKED)) {
        // The cold kind serializes the conversation into one message: a warm one repeats it as the model has it.
        if (said.includes("<conversation>")) {
            cold += 1;
        } else {
            warm += 1;
        }

        const waiting = summaryHeld;

        summaryHeld = undefined;

        if (waiting !== undefined) {
            await waiting;
        }

        return fauxAssistantMessage([fauxText(SUMMARY)]);
    }

    // The worker's first message carries the brief the handoff wrote.
    if (said.includes("## What to do")) {
        const waiting = held;

        held = undefined;

        if (waiting !== undefined) {
            await waiting;
        }

        return fauxAssistantMessage([fauxText(ANSWER)]);
    }

    const waiting = held;

    held = undefined;

    if (waiting !== undefined) {
        await waiting;
    }

    return fauxAssistantMessage([fauxText(SAID)]);
};

let app: App;

before(async () => {
    app = await openApp(scriptedModel(route));
});

after(async () => {
    await app?.close();
    cleanUp();
});

const workerOf = (id: ConversationId) =>
    app.sessions().find((session) => session.linkedFrom?.id === Number(id));

/** Wait for a handoff's task to be done: nothing of it runs after that. */
const finished = (taskId: number) =>
    until(async () => {
        const record = await app.harness.getTask(taskId as never, context);

        return record?.state.status === "terminal";
    }, "the handoff");

/** Hold the next request of a run open until the returned release is called. */
const hold = (): { release: () => void } => {
    let release = () => {};

    held = new Promise<void>((done) => {
        release = done;
    });

    return { release: () => release() };
};

/** Hold the next summary request open until the returned release is called. */
const holdSummary = (): { release: () => void } => {
    let release = () => {};

    summaryHeld = new Promise<void>((done) => {
        release = done;
    });

    return { release: () => release() };
};

/** Wait for the handoff starting here to be at `phase`. */
const atPhase = (id: ConversationId, phase: string) =>
    until(async () => {
        const pending = (await app.harness.snapshot(HandoffsDoc, id, context))?.pending;

        return pending?.phase === phase;
    }, `the handoff at ${phase}`);

/** The entries of a conversation's context, as people see them. */
const entriesOf = async (id: ConversationId) =>
    (await (await app.conversation(id)).entries({}, 500, undefined, context)).items;

test("a subagent starts on the brief, and this session keeps its run and its context", async () => {
    const id = await newSession(app);

    await say(app, id, "migrate the webhooks");
    const before = (await (await app.conversation(id)).context(context)).messages.length;
    const summaries = warm;

    const worker = hold();
    const { taskId } = await app.commands.handoff(id, owner(app), {
        requestId: "warm-1",
        note: NOTE,
    });

    await finished(taskId);
    await until(() => workerOf(id) !== undefined, "the worker");
    assert.equal(warm, summaries + 1, "the brief is a summary of the conversation");

    const started = workerOf(id)!;

    assert.match(started.title ?? "", /· worker$/);
    assert.equal(started.cwd, app.cwdOf(id), "the worker works in this session's folder");

    // The brief: the summary, then what to do, then the report it is asked for.
    const brief = (await modelTexts(app, started.id as ConversationId)).join("\n");

    assert.match(brief, /<linked-session-message>/);
    assert.match(brief, /Finish the migration of the webhooks/, "the summary is its brief");
    assert.match(brief, /## What to do/);
    assert.ok(brief.includes(NOTE), "the person's instruction, word for word");
    assert.match(brief, /## What to report/);

    // This session: its run was not stopped, its context never started again, and nothing waits.
    assert.equal(
        (await app.harness.snapshot(RunFailureDoc, id, context))?.stop,
        undefined,
        "no run was stopped",
    );
    assert.equal(
        (await (await app.conversation(id)).context(context)).messages.length,
        before,
        "its context is as it was",
    );
    assert.ok(
        !(await entriesOf(id)).some((entry) => entry.kind === "pi.reset"),
        "no new context started",
    );
    assert.equal(await app.commands.handoffPending(id), undefined, "nothing waits on it");

    // The report comes back here by itself, and this session answers it.
    worker.release();
    await until(
        async () => (await modelTexts(app, id)).join("\n").includes(ANSWER),
        "the worker's report",
    );
    await until(() => !app.isBusy(id), "the answer here");
    assert.match((await modelTexts(app, id)).join("\n"), /linked-session-message/);
    assert.ok(
        !(await entriesOf(id)).some((entry) => entry.kind === "pi.reset"),
        "still no new context",
    );
});

test("a retried request joins the task it made: one worker, one brief", async () => {
    const id = await newSession(app);

    await say(app, id, "migrate the other callers");
    const first = await app.commands.handoff(id, owner(app), { requestId: "twice", note: NOTE });

    await finished(first.taskId);
    await until(() => workerOf(id) !== undefined, "the worker");
    const second = await app.commands.handoff(id, owner(app), {
        requestId: "twice",
        note: NOTE,
    });

    assert.equal(second.taskId, first.taskId);
    assert.equal(second.requestId, first.requestId);
    assert.equal(
        app.sessions().filter((session) => session.linkedFrom?.id === Number(id)).length,
        1,
        "one worker",
    );
});

test("a message written while the brief is written goes on as usual", async () => {
    const id = await newSession(app);

    await say(app, id, "migrate the payouts");

    const summary = holdSummary();
    const handoff = app.commands.handoff(id, owner(app), { requestId: "open-1", note: NOTE });

    await atPhase(id, "brief");
    // Nothing waits: a person's message runs while the subagent's brief is being written.
    const { submissionId } = await app.commands.submit(id, owner(app), {
        text: "and this too",
        requestId: crypto.randomUUID(),
    });

    summary.release();
    const { taskId } = await handoff;

    await (await app.harness.submission(submissionId, context))!.wait(context);
    await finished(taskId);
    await until(() => workerOf(id) !== undefined, "the worker");
    assert.match((await modelTexts(app, id)).join("\n"), /and this too/);
});

test("a brief the cache cannot carry is written here, and no summary is paid for", async () => {
    const id = await newSession(app);

    // A run in flight: the conversation does not end with an answer, so no cache read can serve a summary.
    const run = hold();
    const beforeRequest = requested;

    void app.commands.submit(id, owner(app), {
        text: "migrate the refunds",
        requestId: crypto.randomUUID(),
    });

    await until(() => app.isBusy(id), "the run");
    await until(() => requested > beforeRequest, "its model request");
    const before = { warm, cold };
    const { taskId } = await app.commands.handoff(id, owner(app), {
        requestId: "cold-1",
        note: NOTE,
    });

    await finished(taskId);
    await until(() => workerOf(id) !== undefined, "the worker");

    assert.deepEqual({ warm, cold }, before, "no summary request went out");

    const brief = (await modelTexts(app, workerOf(id)!.id as ConversationId)).join("\n");

    assert.match(brief, /## What to do/);
    assert.match(brief, /## Where it stands/, "the newest messages stand in for the summary");
    assert.match(brief, /migrate the refunds/);
    assert.ok(brief.includes(NOTE), "the instruction, word for word");
    assert.match(brief, /## What to report/);

    // The run that was at work was not stopped by any of it.
    assert.equal(await app.isBusy(id), true, "the run goes on");

    run.release();
    await until(() => !app.isBusy(id), "the run's answer");
});

test("without a summary asked for, the brief is written here even when the cache could serve one", async () => {
    const id = await newSession(app);

    await say(app, id, "migrate the icons");
    const before = { warm, cold };
    const { taskId } = await app.commands.handoff(id, owner(app), {
        requestId: "plain-1",
        note: NOTE,
        summarize: false,
    });

    await finished(taskId);
    await until(() => workerOf(id) !== undefined, "the worker");
    assert.deepEqual({ warm, cold }, before, "no summary request went out");

    const brief = (await modelTexts(app, workerOf(id)!.id as ConversationId)).join("\n");

    assert.match(brief, /## Where it stands/);
    assert.match(brief, /migrate the icons/);
});

test("a worker cannot start a subagent", async () => {
    const id = await newSession(app);

    await say(app, id, "migrate the invoices");
    const { taskId } = await app.commands.handoff(id, owner(app), { requestId: "chain-1" });

    await finished(taskId);
    await until(() => workerOf(id) !== undefined, "the worker");

    const worker = workerOf(id)!.id as unknown as ConversationId;

    await assert.rejects(
        () => app.commands.handoff(worker, owner(app), { requestId: "chain-2" }),
        /A worker cannot start a subagent/,
    );
});

test("the checks a person's send makes hold: the model list, plan mode, reports, and who drives", async () => {
    const id = await newSession(app);

    await say(app, id, "migrate the subscriptions");
    await app.setSubagentModels(owner(app), ["faux/faux-2"]);

    await assert.rejects(
        () => app.commands.handoff(id, owner(app), { requestId: "list-1" }),
        /not on the owner's list/,
    );

    await app.setSubagentModels(owner(app), []);

    // A session that takes no reports would leave the person waiting for an answer that never comes.
    await app.linkedSessions.reports(id, { take: false }, "off-1");
    await assert.rejects(
        () => app.commands.handoff(id, owner(app), { requestId: "off-2" }),
        /takes no reports/,
    );
    await app.linkedSessions.reports(id, { take: true }, "off-3");

    await app.harness.commit(async (tx) => void ((await tx.doc(PlanDoc, id)).on = true), context);
    await assert.rejects(
        () => app.commands.handoff(id, owner(app), { requestId: "plan-1" }),
        /plan mode/,
    );
    await app.harness.commit(async (tx) => void ((await tx.doc(PlanDoc, id)).on = false), context);

    const guest = app.config.addUser("Guest", "viewer").user;

    await assert.rejects(
        () => app.commands.handoff(id, guest, { requestId: "guest-1" }),
        /not steer Pi/,
    );

    app.config.removeUser(guest.id);

    await app.commands.updateSession(id, owner(app), { archived: true });
    await assert.rejects(
        () => app.commands.handoff(id, owner(app), { requestId: "arch-1" }),
        /archived/,
    );

    // Nothing above spent a brief or made a worker.
    assert.equal(workerOf(id), undefined);
});

test("an instruction longer than the limit is refused", async () => {
    const id = await newSession(app);

    await assert.rejects(
        () =>
            app.commands.handoff(id, owner(app), {
                requestId: "long-1",
                note: "x".repeat(4_001),
            }),
        /at most 4000 characters/,
    );
});

test("a pending handoff its task does not back is cleared", async () => {
    const id = await newSession(app);

    await say(app, id, "migrate the webhooks again");
    // An entry a task that ended without clearing it (an older build, or one whose definition is gone) left behind.
    await app.harness.commit(async (tx) => {
        (await tx.doc(HandoffsDoc, id)).pending = {
            task: 999_999,
            by: owner(app).id,
            at: Date.now(),
            phase: "brief",
        };
    }, context);

    assert.equal(await app.commands.handoffPending(id), undefined);
    assert.equal((await app.harness.snapshot(HandoffsDoc, id, context))?.pending, undefined);
});
