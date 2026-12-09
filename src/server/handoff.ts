/**
 * Handing a session's work to a worker: this session's run stops, a brief written from the conversation goes to a new
 * linked session, and this session's context starts fresh, so its chat goes on without the task. The worker's final
 * answer comes back here by itself (`linked-sessions.ts`), as a linked session's report does.
 *
 * The four steps run in one durable task, so a restart picks it up where it stopped: the brief waits in a memo, the
 * worker starts under the request id (a repeat finds it, and its first message goes once), and the reset goes out under
 * its own request id, so each happens once. A worker that cannot start ends the task before the reset: the session keeps
 * its context, and the person is told why.
 */
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import {
    type ConversationId,
    defineTask,
    LiveDoc,
    ResetEntry,
    type Task,
    type TaskRuntime,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import { type HandoffPending, HandoffsDoc, PlanDoc } from "./docs.ts";
import { describe, HttpError, optionalText } from "./errors.ts";
import { clip } from "./fence.ts";
import { clientKey, ownRequest } from "./requests.ts";

const context = BACKGROUND_CONTEXT;

/** The longest note a handoff adds: the rest of the worker's first message is the brief. */
export const MAX_HANDOFF_NOTE = 4_000;
/** A linked session's first message allows 20,000 characters (`linked-sessions.ts`): the brief stays under it. */
const MAX_BRIEF = 19_000;
/** What the note that starts this context again keeps of the brief: its goal, constraints, decisions, and next steps. */
const NOTE_SECTIONS: readonly string[] = [
    "## Goal",
    "## Constraints & Preferences",
    "## Key Decisions",
    "## Next Steps",
];
/** The longest digest the note carries: the reviewer's copy, not the brief. */
const MAX_NOTE_DIGEST = 3_000;
/** The longest brief the note quotes when it has none of the sections above (a summary that could not be written). */
const MAX_NOTE_WHOLE = 1_500;
/** The longest worker title: linked sessions allow 120, and the suffix stays. */
const MAX_WORKER_TITLE = 120;
/** How many handoffs one session's document keeps, by request id. */
const KEEP_REQUESTS = 20;
/** The memo a brief waits in, so a restart does not pay for it again. */
const BRIEF_MEMO = "pocket.handoff-brief";
/** What a Stop says when a person hands the work off instead. */
const STOP_NOTE = "handed the task to a worker";

/** A handoff: who asked, their request, and what they chose. */
export type Handoff = {
    /** The person who asked: the task acts for them, as their own message would. */
    by: string;
    /** `ownRequest` of the client's key: the task is made once for it, and the worker starts under it. */
    request: string;
    note?: string;
    /** Give the worker a git worktree of its own. */
    worktree?: boolean;
    /** Start the worker only: this session's context stays as it is. */
    keep?: boolean;
    /** The session's title when it was handed off, for the worker's. */
    title?: string;
};

/** Where a handoff is: after the stop, after the brief, then the reset, then the word to the people here. */
export type HandoffStep =
    | { phase: "stop" }
    | { phase: "brief" }
    | { phase: "start" }
    | { phase: "reset" }
    | { phase: "done" };

/** What a handoff came to: the worker, and its title as people see it. */
export type HandoffResult = { worker?: number; title?: string };

/** The brief, and why it is shorter than a summary when it is. */
type Brief = { text: string; shorter?: string };

/** A handoff a person asked for: the client's key, a note, and what to do with this session's context. */
export type HandoffRequest = {
    requestId?: unknown;
    note?: unknown;
    worktree?: unknown;
    keep?: unknown;
};

/** The title a worker starts with: this session's, then the word for what it is. */
export function workerTitle(title: string | undefined): string {
    const base = (title ?? "New session").trim().slice(0, MAX_WORKER_TITLE - 9);

    return `${base || "New session"} · worker`;
}

/** What the worker's first message carries: the summary, then the person's note word for word. */
function withNote(summary: string, note: string | undefined): string {
    const asked = note?.trim();

    return clip(
        asked === undefined || asked === ""
            ? summary
            : `${summary}\n\n## Handover note\nThe person handing this over wrote:\n\n${asked}`,
        MAX_BRIEF,
    );
}

/**
 * What the note that starts this context again carries of the worker's brief: the sections the report is checked
 * against, so the person's assistant can tell whether the work matches what was asked. The worker's steps, its window
 * of files, and the rest of the conversation stay with the worker.
 */
function noteDigest(brief: string): string {
    const sections: { head: string; body: string[] }[] = [];
    let open: { head: string; body: string[] } | undefined;

    for (const line of brief.split("\n")) {
        if (/^##\s/.test(line)) {
            open = { head: line.trim(), body: [] };
            sections.push(open);
        } else if (open !== undefined) {
            open.body.push(line);
        }
    }

    // A brief that is not the checkpoint summary (one written from what Pi said last, when the summary failed) is
    // quoted whole, under a shorter cap: its sections are the fallback's, not the format's.
    if (sections[0] === undefined || !NOTE_SECTIONS.includes(sections[0].head)) {
        return brief.trim() === "" ? "" : clip(brief, MAX_NOTE_WHOLE);
    }

    const kept = sections
        .filter((section) => NOTE_SECTIONS.includes(section.head))
        .map((section) =>
            [section.head, section.body.join("\n").trim()].filter((part) => part !== "").join("\n"),
        );

    return kept.length === 0 ? "" : clip(kept.join("\n\n"), MAX_NOTE_DIGEST);
}

/** The note that starts this context again: who has the task, what to do with its report, and what to check it against. */
function handoffNote(title: string, digest: string): string {
    const head = `This context starts fresh. The task is with the worker “${title}”, which has the full brief; its final answer comes back here by itself. Read that as a report and check it against the goal and constraints below: do not redo the work.`;

    return digest === "" ? head : `${head}\n\n${digest}`;
}

/** The last thing Pi said, for a brief that could not be written as a summary. */
function lastAnswer(messages: readonly Message[]): string {
    for (let at = messages.length - 1; at >= 0; at -= 1) {
        const message = messages[at]!;

        if (message.role !== "assistant") {
            continue;
        }

        const text = message.content
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("\n")
            .trim();

        if (text !== "") {
            return clip(text, 8_000);
        }
    }

    return "";
}

/**
 * The worker's brief: the conversation summarized for it, or, when that cannot be written, what Pi said last and the
 * person's note. Never thrown: a handoff does not stop for a summary.
 */
async function writeBrief(
    app: PocketApp,
    id: ConversationId,
    note: string | undefined,
    context: Context,
): Promise<Brief> {
    try {
        const drafted = await app.compactCache.draft(id, note, context);

        return { text: withNote(drafted.text, note) };
    } catch (error) {
        const why = describe(error);
        let recent = "";

        try {
            const view = await (await app.conversation(id)).context(context);

            recent = lastAnswer(view.messages);
        } catch {
            // A brief that cannot read the conversation still carries the person's note.
        }

        const posed = note?.trim();
        const parts = [
            ...(recent === ""
                ? []
                : [
                      `## Recent work\nWhat Pi said last, since no summary could be written:\n\n${recent}`,
                  ]),
            ...(posed === undefined || posed === ""
                ? []
                : [`## Handover note\nThe person handing this over wrote:\n\n${posed}`]),
        ];

        return {
            text:
                parts.length === 0
                    ? "Continue the task this session worked on, from the conversation before this point."
                    : parts.join("\n\n"),
            shorter: why,
        };
    }
}

/** End the task: the worker did not start, and the person is told why. The session takes its messages again. */
function failed(
    runtime: TaskRuntime<Handoff, HandoffStep, HandoffResult, object>,
    context: Context,
    message: string,
) {
    return runtime.commit(async (tx) => {
        delete (await tx.doc(HandoffsDoc, runtime.conversationId)).pending;

        return { status: "terminal", outcome: { status: "failed", error: { message } } } as const;
    }, context);
}

/**
 * The task one handoff runs: stop, brief, start, reset, and the word to the people in the session. `app`'s pieces act
 * for the person who asked, and each step is safe to run again after a restart.
 */
export const handoffTask = (app: PocketApp) =>
    defineTask<Handoff, HandoffStep, HandoffResult>({
        name: "pocket.handoff",
        version: 1,
        initial: () => ({ phase: "stop" }),
        phases: {
            /** Stop the run as the person's Stop would, and wait for it: the brief is written from a still context. */
            stop: async (task, runtime, request) => {
                const id = runtime.conversationId;
                const user = app.config.userById(task.input.by);

                if (user === undefined || app.steeringUser(id, user.id) === undefined) {
                    return failed(runtime, request, "This person can no longer steer the session.");
                }

                try {
                    await app.commands.abort(id, user, { by: "person", note: STOP_NOTE });
                    await (await runtime.conversation(id, request))?.waitForIdle(request);
                } catch (error) {
                    const why = describe(error);

                    await failed(runtime, request, why);
                    app.notice("error", `The handoff stopped before the brief: ${why}.`, id);

                    return;
                }

                return runtime.commit(async (tx) => {
                    const doc = await tx.doc(HandoffsDoc, id);

                    if (doc.pending !== undefined) {
                        doc.pending.phase = "brief";
                    }

                    return { status: "running", checkpoint: { phase: "brief" } } as const;
                }, request);
            },
            /** Write the brief, once: the memo carries it through a restart, and it is never paid for twice. */
            brief: async (task, runtime, request) => {
                const saved = await runtime.memo<Brief>(BRIEF_MEMO, request);

                if (saved === undefined) {
                    const brief = await writeBrief(
                        app,
                        runtime.conversationId,
                        task.input.note,
                        request,
                    );

                    await runtime.memo(BRIEF_MEMO, brief, request);
                }

                return runtime.commit(async (tx) => {
                    const doc = await tx.doc(HandoffsDoc, runtime.conversationId);

                    if (doc.pending !== undefined) {
                        doc.pending.phase = "starting";
                    }

                    return { status: "running", checkpoint: { phase: "start" } } as const;
                }, request);
            },
            /** Start the worker, under the request id: a repeat finds it, and its first message goes once. */
            start: async (task, runtime, request) => {
                const id = runtime.conversationId;
                const user = app.config.userById(task.input.by);
                const brief = await runtime.memo<Brief>(BRIEF_MEMO, request);

                if (user === undefined || app.steeringUser(id, user.id) === undefined) {
                    return failed(runtime, request, "This person can no longer steer the session.");
                }

                if (brief === undefined) {
                    return failed(
                        runtime,
                        request,
                        "The brief was lost before the worker started.",
                    );
                }

                let worker: ConversationId;

                try {
                    const created = await app.linkedSessions.start(
                        id,
                        {
                            title: workerTitle(task.input.title),
                            message: brief.text,
                            ...(task.input.worktree === true ? { worktree: true } : {}),
                        },
                        task.input.request,
                        user,
                    );

                    worker = created.session;
                } catch (error) {
                    const why = describe(error);

                    await failed(runtime, request, why);
                    app.notice(
                        "error",
                        `No worker was started: ${why}. This session keeps its context; the run stays stopped.`,
                        id,
                    );

                    return;
                }

                const title = app.sessionMeta(worker)?.title ?? workerTitle(task.input.title);

                if (brief.shorter !== undefined) {
                    app.notice(
                        "warning",
                        `The worker's brief is shorter than a summary would be: ${brief.shorter}.`,
                        id,
                    );
                }

                app.scheduleSessions();
                app.refreshViews();

                await runtime.commit(async (tx) => {
                    const doc = await tx.doc(HandoffsDoc, id);
                    const record = doc.requests[task.input.request];

                    if (record !== undefined) {
                        record.worker = Number(worker);
                        record.title = title;
                    }

                    if (doc.pending !== undefined && task.input.keep !== true) {
                        doc.pending.phase = "resetting";
                    }
                }, request);

                return runtime.commit(
                    () => ({
                        status: "running",
                        checkpoint: { phase: task.input.keep === true ? "done" : "reset" },
                    }),
                    request,
                );
            },
            /** Start this session's context fresh, once, under its own request id. */
            reset: async (task, runtime, request) => {
                const id = runtime.conversationId;
                const record = (await runtime.snapshot(HandoffsDoc, id, request))?.requests[
                    task.input.request
                ];
                const title = record?.title ?? workerTitle(task.input.title);
                const brief = await runtime.memo<Brief>(BRIEF_MEMO, request);
                const note = handoffNote(title, brief === undefined ? "" : noteDigest(brief.text));
                const conversation = await runtime.conversation(id, request);
                // A run started while the brief was written (a message from a client older than the gate, a schedule, a
                // loop round): its work is in this context, and the reset would hide it. Keep it, and say so.
                const live = await runtime.snapshot(LiveDoc, id, request);

                if (live?.run !== undefined) {
                    await failed(
                        runtime,
                        request,
                        "a new run started while the handoff was writing",
                    );
                    app.notice(
                        "warning",
                        `${title} has the task, but this session took new work during the handoff: its context was kept. Start a new context with /new when you are ready.`,
                        id,
                    );

                    return;
                }

                await runtime.commit(async (tx) => {
                    await conversation?.admit(tx, {
                        type: "write",
                        requestId: `${task.input.request}:reset`,
                        entry: {
                            kind: ResetEntry.kind,
                            head: "self",
                            model: [
                                {
                                    role: "user" as const,
                                    content: note,
                                    timestamp: app.now(),
                                },
                            ],
                        },
                    });

                    return { status: "running", checkpoint: { phase: "done" } };
                }, request);
            },
            /** Say who has the work, to the people here and to whoever takes the tab next. */
            done: async (task, runtime, request) => {
                const id = runtime.conversationId;
                const user = app.config.userById(task.input.by);
                const record = (await runtime.snapshot(HandoffsDoc, id, request))?.requests[
                    task.input.request
                ];
                const worker = record?.worker;
                const title = record?.title ?? workerTitle(task.input.title);

                if (user !== undefined) {
                    await app.collab.activity(
                        id,
                        user,
                        task.input.keep === true
                            ? `started a worker for this task: “${title}”`
                            : `handed this task to a worker: “${title}”`,
                    );
                }

                app.notice(
                    "info",
                    task.input.keep === true
                        ? `${title} has a brief for this task. Its report comes back here.`
                        : `${title} has the task. Its report comes back here, and this context starts fresh.`,
                    id,
                );

                return runtime.commit(async (tx) => {
                    delete (await tx.doc(HandoffsDoc, id)).pending;

                    return {
                        status: "terminal",
                        outcome: {
                            status: "completed",
                            result: {
                                ...(worker === undefined ? {} : { worker }),
                                title,
                            },
                        },
                    } as const;
                }, request);
            },
        },
        abort: (_task, runtime, request) =>
            runtime.commit(async (tx) => {
                delete (await tx.doc(HandoffsDoc, runtime.conversationId)).pending;

                return { status: "terminal", outcome: { status: "aborted" } } as const;
            }, request),
    });

/**
 * Handoffs a person asks for (`Commands.handoff`): the checks a session's own commands make, and one durable task per
 * request. A retried request joins the task it made the first time.
 */
export class Handoffs {
    readonly #app: PocketApp;
    readonly #task: Task<Handoff, HandoffStep, HandoffResult, object>;

    constructor(
        app: PocketApp,
        task: Task<Handoff, HandoffStep, HandoffResult, object> = handoffTask(app),
    ) {
        this.#app = app;
        this.#task = task;
    }

    /** The handoff running for `id`: while it does, the session takes no new message (`Commands.submit`). */
    async pending(id: ConversationId): Promise<HandoffPending | undefined> {
        const pending = (await this.#app.harness.snapshot(HandoffsDoc, id, context))?.pending;

        if (pending === undefined) {
            return undefined;
        }

        // A task that ended without clearing it (an older build, one whose definition is gone) must not keep the
        // session closed to every message: the entry goes, and the message box with it.
        const task = await this.#app.harness.getTask(pending.task as never, context);

        if (task !== undefined && task.state.status !== "terminal") {
            return pending;
        }

        await this.#app.harness.commit(async (tx) => {
            delete (await tx.doc(HandoffsDoc, id)).pending;
        }, context);

        return undefined;
    }

    /**
     * Hand this session's work to a worker (`request`): its run stops, a brief goes to a new linked session, and the
     * context starts fresh unless `keep`. Only someone who drives the session may, as a Stop and a send are theirs.
     */
    async handoff(
        id: ConversationId,
        user: User,
        request: HandoffRequest,
    ): Promise<{ taskId: number; requestId: string }> {
        const app = this.#app;

        app.requireSee(user, id);
        app.requireSteer(user);
        await app.requireDriver(id, user);

        const meta = app.sessionMeta(id);

        if (meta === undefined) {
            throw new HttpError(400, "Only sessions can hand work to a worker.");
        }

        if (meta.pip !== undefined) {
            throw new HttpError(400, "PiP's conversation cannot hand work to a worker.");
        }

        if (meta.linkedFrom !== undefined) {
            throw new HttpError(
                400,
                "A worker cannot hand work on: the session that started it makes that call.",
            );
        }

        if (meta.archived === true) {
            throw new HttpError(409, "This session is archived.");
        }

        if (user.sessions !== undefined) {
            throw new HttpError(403, "You were invited to one session and cannot start new ones.");
        }

        app.requireWorkspaceOwner(user, app.cwdOf(id));

        if ((await app.harness.snapshot(PlanDoc, id, context))?.on === true) {
            throw new HttpError(
                409,
                "This session is in plan mode: answer the plan before handing the work off.",
            );
        }

        // The worker runs on this session's model, which a list of the owner's must allow before the run stops for it.
        const listed = app.config.subagentModels;
        const model = (await app.agentState(id))?.model;

        if (
            listed.length > 0 &&
            (model === undefined || !listed.includes(`${model.provider}/${model.modelId}`))
        ) {
            throw new HttpError(
                403,
                `This session's model${model === undefined ? "" : ` ${model.provider}/${model.modelId}`} is not on the owner's list for subagents and linked sessions. Choose one of those, then hand the work off: ${listed.join(", ")}.`,
            );
        }

        if (request.worktree === true && app.workspaceScheme(app.cwdOf(id)) !== undefined) {
            throw new HttpError(400, "Remote workspaces and sandboxes do not support worktrees.");
        }

        app.spend.check(user, id);

        const note = optionalText(request.note, "note")?.trim();

        if (note !== undefined && note.length > MAX_HANDOFF_NOTE) {
            throw new HttpError(
                413,
                `A handoff note is at most ${String(MAX_HANDOFF_NOTE)} characters.`,
            );
        }

        const requestId = ownRequest(user.id, clientKey(String(request.requestId ?? "")));

        const made = await app.harness.commit(async (tx) => {
            const doc = await tx.doc(HandoffsDoc, id);
            const known = doc.requests[requestId];

            if (known !== undefined) {
                return { taskId: known.task, fresh: false };
            }

            const task = await tx.createTask(
                this.#task,
                {
                    by: user.id,
                    request: requestId,
                    ...(note === undefined || note === "" ? {} : { note }),
                    ...(request.worktree === true ? { worktree: true } : {}),
                    ...(request.keep === true ? { keep: true } : {}),
                    ...(meta.title === undefined ? {} : { title: meta.title }),
                },
                { ownership: { kind: "conversation" }, background: true, conversationId: id },
            );

            doc.requests[requestId] = { task: Number(task), by: user.id, at: app.now() };
            doc.pending = {
                task: Number(task),
                by: user.id,
                at: app.now(),
                ...(meta.title === undefined ? {} : { title: meta.title }),
                phase: "stopping",
            };

            // The newest are kept: an old request id is never asked for again.
            const keys = Object.keys(doc.requests).sort(
                (a, b) => (doc.requests[a]!.at ?? 0) - (doc.requests[b]!.at ?? 0),
            );

            for (const key of keys.slice(0, Math.max(0, keys.length - KEEP_REQUESTS))) {
                delete doc.requests[key];
            }

            return { taskId: Number(task), fresh: true };
        }, context);

        return { taskId: made.taskId, requestId };
    }
}
