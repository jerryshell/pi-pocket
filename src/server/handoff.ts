/**
 * Starting a subagent on a session's work. A person asks for it, a brief is written from the conversation, and a linked
 * session does the work in a session of its own (`linked-sessions.ts`). Its final answer comes back here by itself, as a
 * linked session's report does. The session it starts from keeps its context and its run. Nothing stops, nothing is
 * reset, and the prompt cache it already paid for stays valid.
 *
 * The brief is a summary of the conversation, asked for only when the conversation's own request can be repeated from
 * its cache (`CompactCache.draft` with `warmOnly`). A cold summary would pay for the whole conversation again, so the
 * brief is then written here instead, from the person's words and the newest messages, in the order the worker needs
 * them.
 *
 * The two steps run in one durable task, so a restart picks it up where it stopped. The brief waits in a memo. The
 * worker starts under the request id, so a repeat finds it and its first message goes once. A worker that cannot start
 * ends the task, and the person is told why.
 */
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import {
    type ConversationId,
    defineTask,
    type Task,
    type TaskRuntime,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import { ColdBrief } from "./compact-cache.ts";
import type { User } from "./config.ts";
import { type HandoffPending, HandoffsDoc, PlanDoc } from "./docs.ts";
import { describe, HttpError, optionalText } from "./errors.ts";
import { clip } from "./fence.ts";
import { clientKey, ownRequest } from "./requests.ts";

const context = BACKGROUND_CONTEXT;

/** The longest instruction a handoff adds. The rest of the worker's first message is the brief. */
export const MAX_HANDOFF_NOTE = 4_000;
/** A linked session's first message allows 20,000 characters (`linked-sessions.ts`), so the brief stays under it. */
const MAX_BRIEF = 19_000;
/** How much of the conversation a brief written here carries, the newest turns, about 3k tokens. */
const MAX_LOCAL_DIGEST = 12_000;
/** How much of one message that brief carries, so one long answer cannot be the whole of it. */
const MAX_DIGEST_MESSAGE = 4_000;
/** The longest worker title: linked sessions allow 120, and the suffix stays. */
const MAX_WORKER_TITLE = 120;
/** How many handoffs one session's document keeps, by request id. */
const KEEP_REQUESTS = 20;
/** The memo a brief waits in, so a restart does not pay for it again. */
const BRIEF_MEMO = "pocket.handoff-brief";
/** What the worker is asked for. Its final answer is the report, and it comes back here by itself. */
const REPORT_ASKS =
    "## What to report\nAnswer first, then the evidence: the paths you read or changed, the commands you ran, and what the checks said. About 200 words. Do not ask whether to go on; use your judgment.";

/** A handoff: who asked, their request, and what they chose. */
export type Handoff = {
    /** The person who asked: the task acts for them, as their own message would. */
    by: string;
    /** `ownRequest` of the client's key: the task is made once for it, and the worker starts under it. */
    request: string;
    /** What the worker should do, word for word. The summary alone carries the task when this is left out. */
    note?: string;
    /** Give the worker a git worktree of its own. */
    worktree?: boolean;
    /** Ask for a summary of the conversation; `false` writes the brief from its newest messages instead. */
    summarize?: boolean;
    /** The session's title when it started the worker, for the worker's. */
    title?: string;
};

/** Where a handoff is: the brief, then the worker. Nothing waits on either (`Commands.submit`). */
export type HandoffStep = { phase: "brief" } | { phase: "start" } | { phase: "done" };

/** What a handoff came to: the worker, and its title as people see it. */
export type HandoffResult = { worker?: number; title?: string };

/** The brief, and why it is not a summary of the conversation when it is not. */
type Brief = { text: string; plain?: string };

/** A handoff a person asked for: the client's key, what the worker should do, and the brief's shape. */
export type HandoffRequest = {
    requestId?: unknown;
    note?: unknown;
    worktree?: unknown;
    summarize?: unknown;
};

/** The title a worker starts with: this session's, then the word for what it is. */
export function workerTitle(title: string | undefined): string {
    const base = (title ?? "New session").trim().slice(0, MAX_WORKER_TITLE - 9);

    return `${base || "New session"} · worker`;
}

/** What the worker is asked to do: the person's words, or the task the brief describes when they left them out. */
function asked(note: string | undefined): string {
    const told = note?.trim();

    return told === undefined || told === ""
        ? "Carry on with the task this conversation was on. The brief above says where it stands."
        : told;
}

/** The worker's first message: the summary, then what to do, then the report it is asked for. */
function briefFrom(summary: string, note: string | undefined): string {
    return clip(
        [summary.trim(), `## What to do\n${asked(note)}`, REPORT_ASKS]
            .filter((part) => part !== "")
            .join("\n\n"),
        MAX_BRIEF,
    );
}

/** What one message says as text: a worker reads words, not calls, thoughts, or pictures. */
function saidOf(message: Message): string {
    if (message.role !== "assistant" && message.role !== "user") {
        return "";
    }

    const content = message.content;

    if (typeof content === "string") {
        return content.trim();
    }

    return content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n")
        .trim();
}

/** The newest messages as a worker can read them, oldest first, in about `limit` characters. */
function recentDigest(messages: readonly Message[], limit: number): string {
    const kept: string[] = [];
    let used = 0;

    for (let at = messages.length - 1; at >= 0 && used < limit; at -= 1) {
        const message = messages[at]!;
        const who =
            message.role === "assistant"
                ? "Pi"
                : message.role === "user"
                  ? "The person"
                  : undefined;

        if (who === undefined) {
            continue;
        }

        const text = saidOf(message);

        if (text === "") {
            continue;
        }

        const piece = `${who}: ${clip(text, MAX_DIGEST_MESSAGE)}`;

        kept.unshift(piece);
        used += piece.length + 2;
    }

    return kept.join("\n\n");
}

/** The brief when no summary can be had: the person's words, then the newest messages of the conversation. */
function localBrief(messages: readonly Message[], note: string | undefined): string {
    const digest = recentDigest(messages, MAX_LOCAL_DIGEST);
    const parts = [`## What to do\n${asked(note)}`];

    if (digest !== "") {
        parts.push(
            `## Where it stands\nThe newest messages of the session this comes from, oldest first:\n\n${digest}`,
        );
    }

    parts.push(REPORT_ASKS);

    return clip(parts.join("\n\n"), MAX_BRIEF);
}

/**
 * The worker's brief. A summary is asked for only when the conversation's cache can carry it (`warmOnly`). Otherwise,
 * and when one cannot be written, the brief is written here, and `plain` says why. It never throws, because a handoff
 * does not stop for a brief.
 */
async function writeBrief(
    app: PocketApp,
    id: ConversationId,
    input: Handoff,
    context: Context,
): Promise<Brief> {
    let plain: string | undefined;

    if (input.summarize !== false) {
        try {
            const drafted = await app.compactCache.draft(id, input.note, context, {
                warmOnly: true,
            });

            return { text: briefFrom(drafted.text, input.note) };
        } catch (error) {
            plain = error instanceof ColdBrief ? error.why : describe(error);
        }
    }

    let messages: readonly Message[] = [];

    try {
        messages = (await (await app.conversation(id)).context(context)).messages;
    } catch (error) {
        plain ??= describe(error);
    }

    return { text: localBrief(messages, input.note), ...(plain === undefined ? {} : { plain }) };
}

/** End the task because the worker did not start. The person is told why, and this session is as it was. */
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
 * The task one handoff runs: the brief, then the worker. `app`'s pieces act for the person who asked, and each step is
 * safe to run again after a restart. The session this starts from is never stopped, and its context never starts again.
 */
export const handoffTask = (app: PocketApp) =>
    defineTask<Handoff, HandoffStep, HandoffResult>({
        name: "pocket.handoff",
        version: 2,
        initial: () => ({ phase: "brief" }),
        // A task of version 1 stopped the run and reset the context; the one it was in now starts at its brief, with
        // nothing stopped. Its input carries every field this version reads.
        migrate: (input) => ({
            input: input as unknown as Handoff,
            checkpoint: { phase: "brief" },
        }),
        phases: {
            /** Write the brief once. The memo carries it through a restart, so it is never paid for twice. */
            brief: async (task, runtime, request) => {
                const saved = await runtime.memo<Brief>(BRIEF_MEMO, request);

                if (saved === undefined) {
                    await runtime.memo(
                        BRIEF_MEMO,
                        await writeBrief(app, runtime.conversationId, task.input, request),
                        request,
                    );
                }

                return runtime.commit(async (tx) => {
                    const doc = await tx.doc(HandoffsDoc, runtime.conversationId);

                    if (doc.pending !== undefined) {
                        doc.pending.phase = "starting";
                    }

                    return { status: "running", checkpoint: { phase: "start" } } as const;
                }, request);
            },
            /** Start the worker under the request id. A repeat finds it, and its first message goes once. */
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
                        undefined,
                        user,
                    );

                    worker = created.session;
                } catch (error) {
                    const why = describe(error);

                    await failed(runtime, request, why);
                    app.notice(
                        "error",
                        `No subagent was started, and this session keeps its context and its run. ${why}`,
                        id,
                    );

                    return;
                }

                const title = app.sessionMeta(worker)?.title ?? workerTitle(task.input.title);

                if (brief.plain !== undefined) {
                    app.notice(
                        "warning",
                        `The subagent's brief is not a summary. It was written from this conversation's newest messages because ${brief.plain}.`,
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
                }, request);

                return runtime.commit(
                    () => ({ status: "running", checkpoint: { phase: "done" } }),
                    request,
                );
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
                    await app.collab.activity(id, user, `started a subagent, “${title}”`);
                }

                app.notice(
                    "info",
                    `Started ${title}. It works in a session of its own, and its report comes back here.`,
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

    /** The handoff starting for `id`, for the dock: while it does, the session takes every message as usual. */
    async pending(id: ConversationId): Promise<HandoffPending | undefined> {
        const pending = (await this.#app.harness.snapshot(HandoffsDoc, id, context))?.pending;

        if (pending === undefined) {
            return undefined;
        }

        // A task that ended without clearing it (an older build, one whose definition is gone) must not leave the dock
        // saying a subagent is starting: the entry goes.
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
     * Start a subagent on this session's work (`request`): a brief goes to a new linked session, and its report comes
     * back here. This session keeps its context and its run. Only someone who drives the session may, as a send is
     * theirs.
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
            throw new HttpError(400, "Only sessions can start a subagent.");
        }

        if (meta.pip !== undefined) {
            throw new HttpError(400, "PiP's conversation cannot start a subagent.");
        }

        if (meta.linkedFrom !== undefined) {
            throw new HttpError(
                400,
                "A worker cannot start a subagent. The session that started it makes that call.",
            );
        }

        if (meta.archived === true) {
            throw new HttpError(409, "This session is archived.");
        }

        if (user.sessions !== undefined) {
            throw new HttpError(403, "You were invited to one session and cannot start new ones.");
        }

        // A worker's report is the whole point of it: a session that turned reports off takes none, and would leave the
        // person waiting for an answer that never comes.
        if (meta.linkedReports === false) {
            throw new HttpError(
                409,
                "This session takes no reports from its workers, so a subagent's answer would not come back here. Ask Pi to turn reports back on (`team reports take: true`), then start it again.",
            );
        }

        app.requireWorkspaceOwner(user, app.cwdOf(id));

        if ((await app.harness.snapshot(PlanDoc, id, context))?.on === true) {
            throw new HttpError(
                409,
                "This session is in plan mode. Answer the plan before starting a subagent.",
            );
        }

        // The worker runs on this session's model, which a list of the owner's must allow before anything is spent.
        const listed = app.config.subagentModels;
        const model = (await app.agentState(id))?.model;

        if (
            listed.length > 0 &&
            (model === undefined || !listed.includes(`${model.provider}/${model.modelId}`))
        ) {
            throw new HttpError(
                403,
                `This session's model${model === undefined ? "" : ` ${model.provider}/${model.modelId}`} is not on the owner's list for subagents and linked sessions. Choose one of those, then start a subagent: ${listed.join(", ")}.`,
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
                `An instruction for a subagent is at most ${String(MAX_HANDOFF_NOTE)} characters.`,
            );
        }

        const summarize = request.summarize !== false;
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
                    ...(summarize ? {} : { summarize: false }),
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
                phase: "brief",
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
