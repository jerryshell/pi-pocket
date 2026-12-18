/**
 * Compaction queueing (`Commands` hands these on): `/compact` while Pi works waits for the run and any compaction to
 * end, and a message sent while a session compacts waits in the session's queue until the compaction ends.
 */
import type { Context } from "@earendil-works/chord/context";
import { copyJson, type JsonRepresentation } from "@earendil-works/chord/json";
import {
    type CompactionInput,
    type CompactionResult,
    CompactionTask,
    type ConversationId,
    defineTask,
    InboxDoc,
    type InputEntry,
    type InputSubmissionDraft,
    LiveDoc,
    type SubmissionId,
    type TaskId,
    type Tx,
    type UserInput,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "../app.ts";
import { QueuedCompactionsDoc, type QueuedCompactionItem } from "../docs.ts";
import { HttpError } from "../errors.ts";

export type CompactResumeInput = { requestId: string };

/** Remove a task's entry from a session's queued compaction list, when it is there. */
export function dropQueuedCompaction(doc: { items: QueuedCompactionItem[] }, task: number): void {
    const at = doc.items.findIndex((item) => item.task === task);

    if (at !== -1) {
        doc.items.splice(at, 1);
    }
}

/**
 * The durable task behind a message queued while a compaction ran: once no compaction (and no run) is left, it starts
 * the run that places the queue, unless the message already left it (placed by the compaction's summary write, or
 * withdrawn by someone).
 */
export const compactResumeTask = defineTask<CompactResumeInput, { phase: "wait" }, null>({
    name: "pocket.compact-resume",
    version: 1,
    initial: () => ({ phase: "wait" }),
    phases: {
        wait: async (task, runtime, context) => {
            const id = runtime.conversationId;
            const { requestId } = task.input;
            const conversation = await runtime.conversation(id, context);

            if (conversation === undefined) {
                await runtime.commit(
                    () => ({
                        status: "terminal",
                        outcome: { status: "completed", result: null },
                    }),
                    context,
                );

                return;
            }

            let done = false;

            const attempt = async () => {
                await runtime.commit(async (tx) => {
                    const record = await tx.submissionByRequest(id, requestId);

                    if (record?.status !== "queued") {
                        done = true;

                        return {
                            status: "terminal",
                            outcome: { status: "completed", result: null },
                        } as const;
                    }

                    const live = await tx.doc(LiveDoc, id);

                    if (live.run !== undefined || (live.compactions?.length ?? 0) > 0) {
                        return undefined;
                    }

                    await conversation.admit(tx, { type: "continue" });
                    done = true;

                    return {
                        status: "terminal",
                        outcome: { status: "completed", result: null },
                    } as const;
                }, context);
            };

            const watch = await runtime.watchDoc(LiveDoc, id, context);

            if (watch === undefined) {
                await attempt();

                if (!done) {
                    await runtime.sleepUntil(runtime.now() + 100, { phase: "wait" }, context);
                }

                return;
            }

            try {
                const ready = (live: { compactions?: readonly unknown[] } | null) =>
                    live === null || (live.compactions?.length ?? 0) === 0;
                let serial = Promise.resolve();
                let finish!: (error?: unknown) => void;
                const finished = new Promise<void>((resolve, reject) => {
                    finish = (error) => (error === undefined ? resolve() : reject(error));
                });

                const look = () => {
                    if (done) {
                        finish();

                        return;
                    }

                    serial = serial
                        .then(async () => {
                            if (done) {
                                return;
                            }

                            await attempt();

                            if (done) {
                                finish();
                            }
                        })
                        .catch((error: unknown) => finish(error));
                };

                watch.start(async (call) => {
                    if (call.kind === "value" && ready(call.value)) {
                        look();
                    }
                });
                void watch.closed.then(
                    () => finish(new Error("The compaction queue's live watch ended")),
                    (error: unknown) => finish(error),
                );

                if (ready(watch.value)) {
                    look();
                }

                await finished;
            } finally {
                await watch.stop();
            }
        },
    },
    abort: (_task, runtime, context) =>
        runtime.commit(
            () => ({
                status: "terminal",
                outcome: { status: "aborted" },
            }),
            context,
        ),
});

/**
 * Put a message in the conversation's queue as a follow-up while a compaction is running (and no run is): it waits
 * like any queued message, with Pi Durable's `pi.inbox` item and submission, and starts after the compaction ends.
 * Returns `undefined` when no compaction is active (the caller admits the message as usual).
 */
export async function queueDuringCompaction(
    tx: Tx,
    id: ConversationId,
    draft: InputSubmissionDraft & { requestId: string },
): Promise<SubmissionId | undefined> {
    const live = await tx.doc(LiveDoc, id);

    if (live.run !== undefined || (live.compactions?.length ?? 0) === 0) {
        return undefined;
    }

    const existing = await tx.submissionByRequest(id, draft.requestId);

    if (existing !== undefined) {
        return existing.id;
    }

    const inbox = await tx.doc(InboxDoc, id);
    const created = await tx.createSubmission({
        conversationId: id,
        requestId: draft.requestId,
        type: "input",
        status: "queued",
    });
    const content = copyJson(draft.content, {
        omitUndefinedProperties: true,
    }) as unknown as JsonRepresentation<UserInput>;
    const entry =
        draft.entry === undefined
            ? undefined
            : (copyJson(draft.entry, {
                  omitUndefinedProperties: true,
              }) as unknown as JsonRepresentation<InputEntry>);

    inbox.items.push({
        id: created.id,
        mode: "followUp",
        content,
        ...(entry === undefined ? {} : { entry }),
        ...(draft.onAbort === "keep" ? { onAbort: "keep" as const } : {}),
    });
    await tx.createTask(
        compactResumeTask,
        { requestId: draft.requestId },
        {
            ownership: { kind: "conversation" },
            conversationId: id,
            background: true,
        },
    );

    return created.id;
}

export type QueuedCompaction = { by: string; instructions?: string };

/**
 * A compaction a person asked for while Pi was working: once no run and no compaction is active, it starts a manual
 * compaction as `Commands.compact` does when idle.
 */
export function queuedCompactionTask(app: PocketApp) {
    return defineTask<QueuedCompaction, { phase: "wait" }, number | null>({
        name: "pocket.compact-when-idle",
        version: 1,
        initial: () => ({ phase: "wait" }),
        phases: {
            wait: async (task, runtime, context: Context) => {
                const id = runtime.conversationId;
                const taskId = Number(runtime.taskId);
                let started: TaskId<CompactionResult> | undefined;
                let failure: string | undefined;
                let done = false;

                const attempt = async () => {
                    await runtime.commit(async (tx) => {
                        const live = await tx.doc(LiveDoc, id);
                        const queued = await tx.doc(QueuedCompactionsDoc, id);

                        if (live.run !== undefined || (live.compactions?.length ?? 0) > 0) {
                            return undefined;
                        }

                        const user = app.config.userById(task.input.by);

                        if (user === undefined || app.steeringUser(id, user.id) === undefined) {
                            failure = "This person can no longer steer the session.";
                            done = true;
                            dropQueuedCompaction(queued, taskId);

                            return {
                                status: "terminal",
                                outcome: { status: "aborted" },
                            } as const;
                        }

                        try {
                            await app.commands.mayCompact(id, user, tx);
                        } catch (error) {
                            if (!(error instanceof HttpError)) {
                                throw error;
                            }

                            failure = error.message;
                            done = true;
                            dropQueuedCompaction(queued, taskId);

                            return {
                                status: "terminal",
                                outcome: { status: "failed", error: { message: error.message } },
                            } as const;
                        }

                        const input: CompactionInput = {
                            reason: "manual",
                            ...(task.input.instructions === undefined
                                ? {}
                                : { instructions: task.input.instructions }),
                        };
                        const created = await tx.createTask(CompactionTask, input, {
                            ownership: { kind: "conversation" },
                            conversationId: id,
                            background: false,
                        });

                        live.compactions ??= [];
                        live.compactions.push({
                            taskId: created,
                            trigger: "manual",
                            blocking: false,
                            attempt: 1,
                        });
                        dropQueuedCompaction(queued, taskId);
                        started = created;
                        done = true;

                        return {
                            status: "terminal",
                            outcome: { status: "completed", result: Number(created) },
                        } as const;
                    }, context);
                };

                const watch = await runtime.watchDoc(LiveDoc, id, context);

                if (watch === undefined) {
                    await attempt();

                    if (!done) {
                        await runtime.sleepUntil(runtime.now() + 100, { phase: "wait" }, context);
                    }
                } else {
                    try {
                        const idle = (
                            live: {
                                run?: unknown;
                                compactions?: readonly unknown[];
                            } | null,
                        ) =>
                            live === null ||
                            (live.run === undefined && (live.compactions?.length ?? 0) === 0);
                        let serial = Promise.resolve();
                        let finish!: (error?: unknown) => void;
                        const finished = new Promise<void>((resolve, reject) => {
                            finish = (error) => (error === undefined ? resolve() : reject(error));
                        });

                        const look = () => {
                            if (done) {
                                finish();

                                return;
                            }

                            serial = serial
                                .then(async () => {
                                    if (done) {
                                        return;
                                    }

                                    await attempt();

                                    if (done) {
                                        finish();
                                    }
                                })
                                .catch((error: unknown) => finish(error));
                        };

                        watch.start(async (call) => {
                            if (call.kind === "value" && idle(call.value)) {
                                look();
                            }
                        });
                        void watch.closed.then(
                            () => finish(new Error("The queued compaction's live watch ended")),
                            (error: unknown) => finish(error),
                        );

                        if (idle(watch.value)) {
                            look();
                        }

                        await finished;
                    } finally {
                        await watch.stop();
                    }
                }

                if (started !== undefined) {
                    const user = app.config.userById(task.input.by);

                    if (user !== undefined) {
                        await app.commands.compacting(
                            id,
                            user,
                            started,
                            "started compacting the context",
                        );
                    }
                } else if (failure !== undefined) {
                    app.notice("error", `Compaction was not started: ${failure}`, id);
                }
            },
        },
        abort: (_task, runtime, context) =>
            runtime.commit(async (tx) => {
                dropQueuedCompaction(
                    await tx.doc(QueuedCompactionsDoc, runtime.conversationId),
                    Number(runtime.taskId),
                );

                return {
                    status: "terminal",
                    outcome: { status: "aborted" },
                } as const;
            }, context),
    });
}
