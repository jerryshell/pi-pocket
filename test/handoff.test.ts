// Handing a session's task to a worker (`handoff.ts`): the run stops, a brief written from the conversation starts a
// linked session, and this context begins again with a note that names it. A retried request joins the task it made;
// a worker that cannot start leaves this context as it was.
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
import { HandoffsDoc, RunFailureDoc } from "../src/server/docs.ts";

const BRIEF = [
    "## Goal",
    "Finish the migration of the webhooks.",
    "",
    "## Constraints & Preferences",
    "- Do not push.",
    "",
    "## Progress",
    "### Done",
    "- [x] Three call sites.",
    "",
    "## Next Steps",
    "1. Migrate the last two webhooks.",
    "",
    "## Critical Context",
    "- A marker that stays with the worker.",
].join("\n");
const NOTE = "The new API names are at the top of src/billing/api.ts. Do not push.";

/** A request the test holds open: the run it belongs to stays busy until it is released. */
const gates: { promise: Promise<void>; release: () => void }[] = [];

/** Whether the summary request fails, as a provider's can: the brief then carries the last answer instead. */
let summaryFails = false;

const route: FauxResponseStep = async (request) => {
    const messages = (request as { messages: { role: string }[] }).messages;
    const said = JSON.stringify(messages);

    if (summaryFails && messages[0]?.role === "system") {
        return fauxAssistantMessage([], { stopReason: "error", errorMessage: "no summaries" });
    }

    // A run that a test starts behind a handoff's back stays at work while the handoff goes on.
    if (said.includes("something else")) {
        await new Promise((done) => setTimeout(done, 2_000));
    }

    const next = gates.shift();

    if (next !== undefined) {
        await next.promise;
    }

    return fauxAssistantMessage([fauxText(BRIEF)]);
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

/** Hold the next model request open until the returned release is called. */
const hold = (): { release: () => void } => {
    let release = () => {};

    const promise = new Promise<void>((done) => {
        release = done;
    });

    gates.push({ promise, release });

    return {
        release: () => release(),
    };
};

/** Wait for the handoff running here to be at `phase`. */
const atPhase = (id: ConversationId, phase: string) =>
    until(async () => {
        const pending = (await app.harness.snapshot(HandoffsDoc, id, context))?.pending;

        return pending?.phase === phase;
    }, `the handoff at ${phase}`);

test("a handoff stops the run, gives a worker the brief, and starts a fresh context", async () => {
    const id = await newSession(app);
    const { submissionId } = await app.commands.submit(id, owner(app), {
        text: "migrate the webhooks, and keep the run busy",
        requestId: crypto.randomUUID(),
    });

    const gate = hold();

    await until(() => app.isBusy(id), "the run");
    const handoff = app.commands.handoff(id, owner(app), { requestId: "busy-1", note: NOTE });

    // The run's request comes back after the stop landed on it.
    gate.release();
    const { taskId } = await handoff;

    await (await app.harness.submission(submissionId, context))!.wait(context);
    await until(() => !app.isBusy(id), "the stopped run");
    await finished(taskId);
    await until(() => workerOf(id) !== undefined, "the worker");

    const stop = (await app.harness.snapshot(RunFailureDoc, id, context))?.stop;

    assert.equal(stop?.by, "person", "the run was stopped, as a person's Stop stops it");
    assert.equal(stop?.note, "handed the task to a worker");

    const worker = workerOf(id)!;

    assert.match(worker.title ?? "", /· worker$/);
    assert.equal(worker.cwd, workCwd(id), "the worker works in this session's folder");

    const brief = (await modelTexts(app, worker.id as ConversationId)).join("\n");

    assert.match(brief, /<linked-session-message>/);
    assert.match(brief, /Finish the migration of the webhooks/, "the summary is its brief");
    assert.match(brief, /## Handover note/);
    assert.ok(brief.includes(NOTE), "the person's note, word for word");

    const view = (await (await app.conversation(id)).context(context)).messages;

    assert.equal(view.length, 1, "the task itself is no longer in this context");
    const note = JSON.stringify(view[0]!.content);

    assert.match(note, /This context starts fresh/);
    assert.ok(note.includes(worker.title!), "the note names the worker");
    assert.match(
        note,
        /Finish the migration of the webhooks/,
        "the goal, to check the report against",
    );
    assert.match(note, /Do not push/, "its constraints");
    assert.match(note, /Migrate the last two webhooks/, "its next steps");
    assert.ok(
        !note.includes("marker that stays with the worker"),
        "the worker's own context stays there",
    );
    assert.ok(note.length < 4_000, `the note is ${String(note.length)} characters`);
    assert.ok(
        (await (await app.conversation(id)).entries({}, 100, undefined, context)).items.some(
            (entry) => entry.kind === "pi.reset",
        ),
        "the context started again",
    );
});

const workCwd = (id: ConversationId) => app.cwdOf(id);

test("a retried request joins the task it made: one worker, one brief", async () => {
    const id = await newSession(app);

    await say(app, id, "migrate the other callers");
    const first = await app.commands.handoff(id, owner(app), { requestId: "twice", note: NOTE });

    await finished(first.taskId);
    await until(() => workerOf(id) !== undefined, "the worker");
    const second = await app.commands.handoff(id, owner(app), { requestId: "twice", note: NOTE });

    assert.equal(second.taskId, first.taskId);
    assert.equal(second.requestId, first.requestId);
    assert.equal(
        app.sessions().filter((session) => session.linkedFrom?.id === Number(id)).length,
        1,
        "one worker",
    );
});

test("keep starts the worker and leaves this context as it was", async () => {
    const id = await newSession(app);

    await say(app, id, "migrate the billing calls");
    const { taskId } = await app.commands.handoff(id, owner(app), {
        requestId: "keep-1",
        keep: true,
    });

    await finished(taskId);
    await until(() => workerOf(id) !== undefined, "the worker");

    const parent = (await modelTexts(app, id)).join("\n");

    assert.match(parent, /migrate the billing calls/);
    assert.ok(!parent.includes("The task was handed"), "no new context started");
});

test("a worker cannot hand work on", async () => {
    const id = await newSession(app);

    await say(app, id, "migrate the invoices");
    const { taskId } = await app.commands.handoff(id, owner(app), { requestId: "chain-1" });

    await finished(taskId);
    await until(() => workerOf(id) !== undefined, "the worker");

    const worker = workerOf(id)!.id as unknown as ConversationId;

    await assert.rejects(
        () => app.commands.handoff(worker, owner(app), { requestId: "chain-2" }),
        /A worker cannot hand work on/,
    );
});

test("the owner's model list is checked before the run stops", async () => {
    const id = await newSession(app);

    await say(app, id, "migrate the refunds");
    await app.setSubagentModels(owner(app), ["faux/faux-2"]);

    await assert.rejects(
        () => app.commands.handoff(id, owner(app), { requestId: "list-1" }),
        /not on the owner's list/,
    );

    assert.equal(app.isBusy(id), false);
    assert.match((await modelTexts(app, id)).join("\n"), /migrate the refunds/);

    await app.setSubagentModels(owner(app), []);
});

test("an archived session and an invited viewer cannot hand work off", async () => {
    const id = await newSession(app);

    await app.commands.updateSession(id, owner(app), { archived: true });

    await assert.rejects(
        () => app.commands.handoff(id, owner(app), { requestId: "arch-1" }),
        /archived/,
    );

    const guest = app.config.addUser("Guest", "viewer").user;

    await assert.rejects(
        () => app.commands.handoff(id, guest, { requestId: "guest-1" }),
        /not steer Pi/,
    );

    app.config.removeUser(guest.id);
});

test("a summary that cannot be written leaves a shorter brief: the last answer and the note", async () => {
    const id = await newSession(app);

    await say(app, id, "migrate the payouts");
    summaryFails = true;

    try {
        const { taskId } = await app.commands.handoff(id, owner(app), {
            requestId: "degraded-1",
            note: NOTE,
        });

        await finished(taskId);
    } finally {
        summaryFails = false;
    }

    await until(() => workerOf(id) !== undefined, "the worker");
    const brief = (await modelTexts(app, workerOf(id)!.id as ConversationId)).join("\n");

    assert.match(brief, /## Recent work/, "the shorter brief says what it is");
    assert.match(brief, /Finish the migration of the webhooks/, "what Pi said last");
    assert.ok(brief.includes(NOTE), "the note is still the person's");

    const parent = (await modelTexts(app, id)).join("\n");

    assert.match(parent, /This context starts fresh/);
    assert.ok(parent.includes(NOTE), "the shorter brief rides in the new context");
});

test("the worker's answer comes back to the fresh context", async () => {
    const id = await newSession(app);

    await say(app, id, "migrate the subscriptions");
    const { taskId } = await app.commands.handoff(id, owner(app), { requestId: "report-1" });

    await finished(taskId);
    await until(() => workerOf(id) !== undefined, "the worker");
    await until(
        async () => (await modelTexts(app, id)).join("\n").includes("finished its run"),
        "the worker's report",
    );
    await until(() => !app.isBusy(id), "the parent's answer");
    assert.match((await modelTexts(app, id)).join("\n"), /linked-session-message/);
});

test("a message written while handing off is refused, and starts no run", async () => {
    const id = await newSession(app);

    await say(app, id, "migrate the payouts");

    const gate = hold();
    const handoff = app.commands.handoff(id, owner(app), { requestId: "gate-1", note: NOTE });

    await atPhase(id, "brief");
    await assert.rejects(
        () =>
            app.commands.submit(id, owner(app), {
                text: "and this too",
                requestId: crypto.randomUUID(),
            }),
        /worker is taking this task over/,
    );
    assert.equal(app.isBusy(id), false, "no run started");

    gate.release();
    const { taskId } = await handoff;

    await finished(taskId);
    assert.equal(
        (await app.harness.snapshot(HandoffsDoc, id, context))?.pending,
        undefined,
        "the session takes messages again",
    );
    assert.match((await modelTexts(app, id)).join("\n"), /This context starts fresh/);
});

test("a run that starts during the handoff keeps this context", async () => {
    const id = await newSession(app);

    await say(app, id, "migrate the invoices");

    const gate = hold();
    const handoff = app.commands.handoff(id, owner(app), { requestId: "race-1" });

    await atPhase(id, "brief");
    // A client older than the gate, or a program: admitted straight to Pi, as a schedule's message is.
    const conversation = await app.conversation(id);

    await app.harness.commit(
        (tx) =>
            conversation.admit(tx, {
                type: "input",
                content: "something else",
                requestId: crypto.randomUUID(),
            }),
        context,
    );

    gate.release();
    const { taskId } = await handoff;

    await finished(taskId);
    const record = await app.harness.getTask(taskId as never, context);

    assert.equal(record?.state.status, "terminal");
    assert.equal(
        (record?.state as { outcome?: { status: string } }).outcome?.status,
        "failed",
        "the reset did not happen",
    );
    assert.match(
        (await modelTexts(app, id)).join("\n"),
        /migrate the invoices/,
        "its context was kept",
    );
    assert.equal((await app.harness.snapshot(HandoffsDoc, id, context))?.pending, undefined);
    assert.ok(workerOf(id), "the worker still runs");
    await until(() => !app.isBusy(id), "the run the handoff met");
});

test("a pending handoff its task does not back no longer closes the session", async () => {
    const id = await newSession(app);

    await say(app, id, "migrate the icons");
    // An entry a task that ended without clearing it (an older build, or one whose definition is gone) left behind.
    await app.harness.commit(async (tx) => {
        (await tx.doc(HandoffsDoc, id)).pending = {
            task: 999_999,
            by: owner(app).id,
            at: Date.now(),
            phase: "brief",
        };
    }, context);

    await app.commands.submit(id, owner(app), {
        text: "still works",
        requestId: crypto.randomUUID(),
    });
    await until(() => !app.isBusy(id), "the answer");

    assert.equal((await app.harness.snapshot(HandoffsDoc, id, context))?.pending, undefined);
});
