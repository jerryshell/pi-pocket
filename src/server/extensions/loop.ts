/**
 * Loop: Pi keeps working in a session on its own, answer after answer, until a person stops it or its time budget runs
 * out. /loop-on [budget] [aim] starts it; /loop-off ends it, and so does Stop. A round that failed is tried again after
 * a wait, longer each time, so a provider's bad minute ends no loop. At the budget's end one round writes a closing
 * report, and then the loop stops. While this is off, a loop waits in its session and does nothing.
 */
import {
    defineDoc,
    defineExtension,
    defineTask,
    GenerationTask,
    hook,
    hookTask,
    LiveDoc,
    section,
    ToolTask,
} from "@earendil-works/pi-durable";
import { PlanDoc } from "../docs.ts";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { ExtensionWeb, PocketHost, WebRequest } from "../host.ts";
import { requestFor } from "../requests.ts";

/** The extension that runs a session's loop; while it is off, a loop waits. */
const LOOP_EXTENSION = "pocket-loop";
/** How each round's message to Pi starts, so that Pi knows what it is. */
const PREFIX = "[loop] ";
/** The aim of a loop that was started without one. */
const DEFAULT_GOAL =
    "Keep improving this project: do the most valuable unfinished work you can see, and verify it.";
const MAX_GOAL = 2_000;
/** How often a running loop looks whether Pi still works: a stopped run ends the loop within two looks. */
const POLL_MS = 5_000;
/** How often a loop that waits for the answer to a plan looks: it waits long, and nobody works there. */
const PLAN_POLL_MS = 60_000;

/** A time budget runs from a second to a year. */
const MIN_BUDGET_MS = 1_000;
const MAX_BUDGET_MS = 365 * 24 * 60 * 60_000;
/** `30m`, `2h`, `1h30m`, `90s`: parts of a duration, the whole word with no spaces. */
const DURATION = /^(?:\d+(?:\.\d+)?[smhd])+$/i;
const DURATION_PART = /(\d+(?:\.\d+)?)([smhd])/gi;
const UNIT_MS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** A failed round waits this long before the loop tries again, and at most the second. */
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 60_000;

/** A loop in one session: its aim, who started it, and when. Two loops are the same one by `at`. */
type LoopOn = {
    goal: string;
    by: string;
    at: number;
    /** The round the loop is on, numbered across the session's loops: 0 until its first message goes out. */
    round?: number;
    /** When the time budget runs out (epoch ms), and how long it was. */
    deadline?: number;
    budgetMs?: number;
    /** This round writes the closing report: the loop stops after its answer. */
    report?: boolean;
    /** Rounds in a row that changed nothing, for the word the next round gets. */
    stalls?: number;
};

/** A session's loop, and the rounds it has taken in this session: a new loop goes on from there. */
export const LoopDoc = defineDoc<{ on?: LoopOn; rounds?: number }>({
    kind: "pocket.loop",
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    checkpointWhen: () => false,
    initial: () => ({}),
});

type LoopCheckpoint =
    | { phase: "kick" }
    | { phase: "watch"; idle: number; delay: number }
    | { phase: "check"; idle: number };

const finished = {
    status: "terminal",
    outcome: { status: "completed", result: null },
} as const;

/** What the next round knows about the one before it. */
type Hints = {
    /** Milliseconds left of the time budget. */
    left?: number;
    /** Rounds in a row with no tool call. */
    stalls?: number;
    /** Why the last round failed, when the loop is trying again. */
    failure?: string;
};

/** A budget in words: `2h`, `1h30m`, `30m`, `45s`. */
function formatBudget(ms: number): string {
    const total = Math.max(0, Math.floor(ms / 1_000));
    const days = Math.floor(total / 86_400);
    const hours = Math.floor((total % 86_400) / 3_600);
    const minutes = Math.floor((total % 3_600) / 60);

    if (days > 0) {
        return hours > 0 ? `${String(days)}d${String(hours)}h` : `${String(days)}d`;
    }

    if (hours > 0) {
        return minutes > 0 ? `${String(hours)}h${String(minutes)}m` : `${String(hours)}h`;
    }

    return minutes > 0 ? `${String(minutes)}m` : `${String(total)}s`;
}

/** The budget a notice names: `2h time budget`, or `time budget` for a document from before budgets. */
function budgetName(on: LoopOn): string {
    return on.budgetMs === undefined ? "time budget" : `${formatBudget(on.budgetMs)} time budget`;
}

/** What is left of a budget, rounded up to the second: a new 2h says 2h, not 1h59m. */
function formatLeft(ms: number): string {
    return formatBudget(Math.max(0, Math.ceil(ms / 1_000) * 1_000));
}

/** A duration word in milliseconds; undefined when it is not one of 1 s to 365 d. */
function parseDuration(word: string): number | undefined {
    let total = 0;

    for (const part of word.matchAll(DURATION_PART)) {
        const amount = Number(part[1]);
        const unit = UNIT_MS[(part[2] ?? "").toLowerCase()];

        if (!Number.isFinite(amount) || unit === undefined) {
            return undefined;
        }

        total += amount * unit;
    }

    return total >= MIN_BUDGET_MS && total <= MAX_BUDGET_MS ? Math.round(total) : undefined;
}

/** The first word as a budget, and the rest as the aim: `/loop-on 2h make it better`. */
function parseArgs(raw: string): { goal: string; budgetMs?: number } | { invalid: string } {
    const trimmed = raw.trim();

    if (trimmed === "") {
        return { goal: "" };
    }

    const [first, ...rest] = trimmed.split(/\s+/);

    if (!DURATION.test(first ?? "")) {
        return { goal: trimmed };
    }

    const budgetMs = parseDuration(first ?? "");

    return budgetMs === undefined ? { invalid: first ?? "" } : { goal: rest.join(" "), budgetMs };
}

/** What Pi reads each round: the next step, and that only a person or the budget ends the loop. */
function roundMessage(goal: string, round: number, hints: Hints): string {
    const lines = [
        `${PREFIX}Round ${String(round)}. Take the next step now, by yourself: the most valuable unfinished work ` +
            `toward “${goal}”. Change something real, such as a file, a command, or a check. Then verify your work, ` +
            "say in one line what you did and what you found, and go on with the next step. Do not ask for " +
            "permission, do not ask whether to go on, and do not end with a question. When the goal is done, find " +
            "the next most valuable improvement. Only a person, the time budget, or a spend limit ends this loop.",
    ];

    if (hints.left !== undefined) {
        lines.push(
            `The time budget has ${formatLeft(hints.left)} left. At zero, the next round writes a closing report ` +
                "instead of new work, and then the loop stops.",
        );
    }

    if (hints.stalls !== undefined && hints.stalls > 0) {
        lines.push(
            `${hints.stalls === 1 ? "The last round changed nothing" : `The last ${String(hints.stalls)} rounds changed nothing`}. ` +
                "This one must run a tool, change a file, and check the change.",
        );
    }

    if (hints.failure !== undefined) {
        lines.push(
            `The last round failed (${hints.failure}). Find the cause and go around it before you go on with the aim.`,
        );
    }

    return lines.join("\n\n");
}

/** The one round that ends the loop: what the time budget bought, and no new work. */
function reportMessage(goal: string, budgetMs: number | undefined): string {
    return [
        `${PREFIX}The time budget${budgetMs === undefined ? "" : ` (${formatBudget(budgetMs)})`} is used up: ` +
            "this round writes the closing report, and then the loop stops.",
        "Do not start new work, do not change files, and do not run commands. Write a short report of facts only: " +
            "what the loop finished and how it checked that, what is unfinished, and what the next step is. Say " +
            "which checks did not run, and claim no result you did not see.",
        `The aim was “${goal}”.`,
    ].join("\n\n");
}

export default function createLoop(host: PocketHost, web: ExtensionWeb) {
    /** Each session's tool calls since its round began: a round without one changed nothing. */
    const tools = new Map<number, number>();
    /** Why each session's last run failed, and how many failed in a row: the watch tries again, longer each time. */
    const failures = new Map<
        number,
        { at: number; why: string; count: number; handled: boolean }
    >();

    web.onDispose(
        host.on("run.ended", ({ conversationId, outcome, failure }) => {
            if (outcome !== "failed") {
                failures.delete(conversationId);

                return;
            }

            const before = failures.get(conversationId);

            failures.set(conversationId, {
                at: Date.now(),
                why: failure ?? "the model request failed",
                count: (before?.count ?? 0) + 1,
                handled: false,
            });
        }),
    );

    /** The tabs hear what the session's loop is now: the document after its change. */
    const announce = (conversationId: ConversationId, on: LoopOn | undefined) =>
        web.send("loop", { conversation: Number(conversationId), on: on ?? null });

    /** The round a failed run is tried again with: the wait grows with each failure in a row, to a minute. */
    function retryWait(count: number): number {
        return Math.min(RETRY_MIN_MS * 2 ** (count - 1), RETRY_MAX_MS);
    }

    /**
     * A round's decision after an answer: go on with the next one, write the closing report, or end the loop. It is a
     * task because it writes the loop's document, which a hook cannot.
     */
    const LoopRound = defineTask<{ at: number }, { phase: "decide" }, { continue: string } | null>({
        name: "pocket.loop.round",
        version: 1,
        initial: () => ({ phase: "decide" }),
        phases: {
            decide: async (task, runtime, context) => {
                const conversationId = runtime.conversationId;
                const done = (result: { continue: string } | null) =>
                    ({
                        status: "terminal",
                        outcome: { status: "completed", result },
                    }) as const;
                const tell: { level: "info" | "warning"; message: string }[] = [];

                await runtime.commit(async (tx) => {
                    const doc = await tx.doc(LoopDoc, conversationId);
                    const on = doc.on;

                    // Another loop, or none: this answer stands, and the run ends here.
                    if (on === undefined || on.at !== task.input.at) {
                        return done(null);
                    }

                    // Plan mode: Pi proposes and changes nothing, and the loop waits for the answer to the plan.
                    if ((await tx.doc(PlanDoc, conversationId)).on === true) {
                        return done(null);
                    }

                    // Past a spend limit Pi takes no new work: the loop ends here, and says why.
                    const held = host.heldBack(conversationId);

                    if (held !== undefined) {
                        delete doc.on;
                        tell.push({ level: "warning", message: `The loop stopped: ${held}.` });

                        return done(null);
                    }

                    // The budget's report was the answer: the loop is done.
                    if (on.report === true) {
                        delete doc.on;
                        tell.push({
                            level: "info",
                            message: `The loop stopped: its ${budgetName(on)} ran out, and the report is above.`,
                        });

                        return done(null);
                    }

                    const left = on.deadline === undefined ? undefined : on.deadline - Date.now();

                    // The budget ran out: this round writes the report, and the next answer ends the loop.
                    if (left !== undefined && left <= 0) {
                        doc.on = { ...on, report: true };
                        tell.push({
                            level: "warning",
                            message: `The loop's ${budgetName(on)} ran out: it writes a closing report, then stops.`,
                        });

                        return done({ continue: reportMessage(on.goal, on.budgetMs) });
                    }

                    const used = tools.get(Number(conversationId)) ?? 0;
                    const stalls = used === 0 ? (on.stalls ?? 0) + 1 : 0;
                    // Rounds count in the session, across the loops a person starts in it.
                    const round = Math.max(on.round ?? 0, doc.rounds ?? 0) + 1;

                    tools.delete(Number(conversationId));
                    doc.rounds = round;
                    doc.on = { ...on, round, stalls };

                    return done({
                        continue: roundMessage(on.goal, round, {
                            ...(left === undefined ? {} : { left }),
                            ...(stalls > 0 ? { stalls } : {}),
                        }),
                    });
                }, context);

                const on = (await runtime.snapshot(LoopDoc, conversationId, context))?.on;

                announce(conversationId, on);

                for (const note of tell) {
                    host.notice(note.level, note.message, conversationId);
                }
            },
        },
        abort: (_task, runtime, context) =>
            runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
    });

    /**
     * A loop's supervisor: it starts the first round, tries a failed one again, and ends the loop as soon as Pi's run
     * ends without going on. It holds no invocation between its looks, so it survives a restart.
     */
    const LoopWatch = defineTask<{ at: number }, LoopCheckpoint, null>({
        name: "pocket.loop",
        version: 1,
        initial: () => ({ phase: "kick" }),
        phases: {
            kick: async (task, runtime, context) => {
                const conversationId = runtime.conversationId;
                const on = (await runtime.snapshot(LoopDoc, conversationId, context))?.on;
                const live = await runtime.snapshot(LiveDoc, conversationId, context);
                const conversation = await runtime.conversation(conversationId, context);

                // Pi works already: its own answer goes on with the loop, so this round is not sent now.
                if (
                    conversation !== undefined &&
                    on?.at === task.input.at &&
                    live?.run === undefined
                ) {
                    const round = (on.round ?? 0) + 1;
                    const left = on.deadline === undefined ? undefined : on.deadline - Date.now();

                    await conversation.submit(
                        {
                            type: "input",
                            content: roundMessage(on.goal, round, {
                                ...(left === undefined ? {} : { left }),
                            }),
                            requestId: requestFor(on.by, `loop-${String(on.at)}-${String(round)}`),
                        },
                        context,
                    );
                    await runtime.commit(async (tx) => {
                        const doc = await tx.doc(LoopDoc, conversationId);

                        if (doc.on?.at === task.input.at) {
                            doc.on = { ...doc.on, round };
                            doc.rounds = round;
                        }

                        return {
                            status: "running",
                            checkpoint: { phase: "watch", idle: 0, delay: POLL_MS },
                        };
                    }, context);
                    const sent = (await runtime.snapshot(LoopDoc, conversationId, context))?.on;

                    announce(conversationId, sent);

                    return;
                }

                await runtime.commit(
                    () => ({
                        status: "running",
                        checkpoint: { phase: "watch", idle: 0, delay: POLL_MS },
                    }),
                    context,
                );
            },
            watch: (task, runtime, context) =>
                runtime.sleepUntil(
                    runtime.now() + task.state.checkpoint.delay,
                    { phase: "check", idle: task.state.checkpoint.idle },
                    context,
                ),
            check: async (task, runtime, context) => {
                const conversationId = runtime.conversationId;
                const on = (await runtime.snapshot(LoopDoc, conversationId, context))?.on;

                // Another loop, or none: this watcher is done, and it must not end a loop that is not its own.
                if (on?.at !== task.input.at) {
                    return runtime.commit(() => finished, context);
                }

                const live = await runtime.snapshot(LiveDoc, conversationId, context);

                if (live?.run !== undefined) {
                    return runtime.commit(
                        () => ({
                            status: "running",
                            checkpoint: { phase: "watch", idle: 0, delay: POLL_MS },
                        }),
                        context,
                    );
                }

                // Plan mode: Pi proposes, and the loop waits for the answer to the plan, without looking often.
                if ((await runtime.snapshot(PlanDoc, conversationId, context))?.on === true) {
                    return runtime.commit(
                        () => ({
                            status: "running",
                            checkpoint: { phase: "watch", idle: 0, delay: PLAN_POLL_MS },
                        }),
                        context,
                    );
                }

                const budget = on.deadline !== undefined && Date.now() >= on.deadline;

                /** Delete this watcher's loop, if it is still its own, and finish. */
                const stop = async (): Promise<void> => {
                    await runtime.commit(async (tx) => {
                        const doc = await tx.doc(LoopDoc, conversationId);

                        if (doc.on?.at === task.input.at) {
                            delete doc.on;
                        }

                        return finished;
                    }, context);
                };

                // The report round is over without the answer that ends the loop: the report was not written.
                if (on.report === true) {
                    await stop();
                    host.notice(
                        "warning",
                        `The loop stopped: its ${budgetName(on)} ran out, but Pi's run ended before the report.`,
                        conversationId,
                    );
                    announce(conversationId, undefined);

                    return;
                }

                // The budget ran out while the loop was idle: the report round starts now.
                if (budget) {
                    const conversation = await runtime.conversation(conversationId, context);

                    if (conversation !== undefined) {
                        await conversation.submit(
                            {
                                type: "input",
                                content: reportMessage(on.goal, on.budgetMs),
                                requestId: requestFor(on.by, `loop-${String(on.at)}-report`),
                            },
                            context,
                        );
                    }

                    await runtime.commit(async (tx) => {
                        const doc = await tx.doc(LoopDoc, conversationId);

                        if (doc.on?.at === task.input.at) {
                            doc.on = { ...doc.on, report: true };
                        }

                        return {
                            status: "running",
                            checkpoint: { phase: "watch", idle: 0, delay: POLL_MS },
                        };
                    }, context);
                    host.notice(
                        "warning",
                        `The loop's ${budgetName(on)} ran out: it writes a closing report, then stops.`,
                        conversationId,
                    );

                    const sent = (await runtime.snapshot(LoopDoc, conversationId, context))?.on;

                    announce(conversationId, sent);

                    return;
                }

                // A round failed: try it again, after a wait that grows with each failure in a row.
                const failure = failures.get(Number(conversationId));

                if (failure !== undefined && !failure.handled) {
                    const wait = retryWait(failure.count);
                    const at = failure.at + wait;

                    if (Date.now() < at) {
                        return runtime.commit(
                            () => ({
                                status: "running",
                                checkpoint: { phase: "watch", idle: 0, delay: at - Date.now() },
                            }),
                            context,
                        );
                    }

                    const conversation = await runtime.conversation(conversationId, context);
                    const round = (on.round ?? 0) + 1;
                    const left = on.deadline === undefined ? undefined : on.deadline - Date.now();

                    if (conversation !== undefined) {
                        await conversation.submit(
                            {
                                type: "input",
                                content: roundMessage(on.goal, round, {
                                    ...(left === undefined ? {} : { left }),
                                    ...(on.stalls === undefined ? {} : { stalls: on.stalls }),
                                    failure: failure.why,
                                }),
                                requestId: requestFor(
                                    on.by,
                                    `loop-${String(on.at)}-${String(round)}`,
                                ),
                            },
                            context,
                        );
                    }

                    failure.handled = true;
                    await runtime.commit(async (tx) => {
                        const doc = await tx.doc(LoopDoc, conversationId);

                        if (doc.on?.at === task.input.at) {
                            doc.on = { ...doc.on, round };
                            doc.rounds = round;
                        }

                        return {
                            status: "running",
                            checkpoint: { phase: "watch", idle: 0, delay: POLL_MS },
                        };
                    }, context);
                    host.notice(
                        "warning",
                        `The loop's round failed: ${failure.why}. It tries again in ${formatLeft(wait)}.`,
                        conversationId,
                    );

                    const sent = (await runtime.snapshot(LoopDoc, conversationId, context))?.on;

                    announce(conversationId, sent);

                    return;
                }

                // Two idle looks in a row: the run that should have gone on ended instead, so the loop ends.
                if (task.state.checkpoint.idle === 0) {
                    return runtime.commit(
                        () => ({
                            status: "running",
                            checkpoint: { phase: "watch", idle: 1, delay: POLL_MS },
                        }),
                        context,
                    );
                }

                await stop();
                host.notice(
                    "info",
                    "The loop stopped: Pi's run ended. Start it again with /loop-on.",
                    conversationId,
                );
                announce(conversationId, undefined);
            },
        },
        abort: (_task, runtime, context) =>
            runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
    });

    web.command("loop-on", {
        description:
            "Pi keeps working on its own, step after step, until someone stops it or its budget ends",
        args: "[budget] [aim]",
        scope: "conversation",
        handler: async (args, ctx) => {
            const parsed = parseArgs(args);

            if ("invalid" in parsed) {
                return {
                    type: "toast",
                    level: "error",
                    message: `“${parsed.invalid}” is not a time budget. Use 30m, 2h, or 1h30m, from 1s to 365d.`,
                };
            }

            const doc = await ctx.snapshot(LoopDoc, ctx.conversationId, ctx.context);
            const before = doc?.on;
            const goal = parsed.goal.slice(0, MAX_GOAL) || before?.goal || DEFAULT_GOAL;
            // A new goal on the loop that is there keeps it, and the loop it belongs to.
            const at = before?.at ?? Date.now();
            const budgetMs = parsed.budgetMs ?? before?.budgetMs;
            const deadline =
                parsed.budgetMs === undefined ? before?.deadline : Date.now() + parsed.budgetMs;
            const on: LoopOn = {
                goal,
                by: ctx.user.id,
                at,
                round: before?.round ?? doc?.rounds ?? 0,
                ...(deadline === undefined || budgetMs === undefined ? {} : { deadline, budgetMs }),
                ...(before?.stalls === undefined ? {} : { stalls: before.stalls }),
            };

            failures.delete(Number(ctx.conversationId));
            tools.delete(Number(ctx.conversationId));

            await ctx.commit(async (tx) => {
                const doc = await tx.doc(LoopDoc, ctx.conversationId);

                doc.on = on;

                // One watcher for one loop: a new goal on the same loop keeps the watcher that is there.
                if (before === undefined) {
                    await tx.createTask(
                        LoopWatch,
                        { at },
                        {
                            ownership: { kind: "conversation" },
                            conversationId: ctx.conversationId,
                            background: true,
                        },
                    );
                }
            });

            announce(ctx.conversationId, on);

            const name =
                parsed.budgetMs === undefined ? "" : `, for ${formatBudget(parsed.budgetMs)}`;
            let head: string;
            let note: string;

            if (before === undefined) {
                head = `Loop on: ${goal}${name}`;
                note =
                    "Pi takes the next step after each of its answers, until someone presses Stop or runs /loop-off.";
            } else if (parsed.goal !== "") {
                head = `Loop goal changed: ${goal}${name}`;
                note = "The loop goes on with this aim from Pi's next answer.";
            } else if (parsed.budgetMs !== undefined) {
                head = `Loop budget set: ${formatBudget(parsed.budgetMs)}`;
                note =
                    "It counts from now, and one round writes a closing report when it is spent.";
            } else {
                head = `Loop is on: ${goal}`;
                note = "It goes on from Pi's next answer.";
            }

            if (parsed.budgetMs !== undefined && before === undefined) {
                note +=
                    " When the budget is spent, one round writes a closing report, and then the loop stops.";
            }

            return { type: "card", output: `${head}\n\n${note}` };
        },
    });

    web.command("loop-off", {
        description: "Pi ends after this answer: the loop stops",
        scope: "conversation",
        handler: async (_args, ctx) => {
            const on = (await ctx.snapshot(LoopDoc, ctx.conversationId, ctx.context))?.on;

            if (on === undefined) {
                return { type: "toast", level: "info", message: "No loop is on in this session." };
            }

            failures.delete(Number(ctx.conversationId));
            await ctx.commit(async (tx) => {
                const doc = await tx.doc(LoopDoc, ctx.conversationId);

                delete doc.on;
            });

            announce(ctx.conversationId, undefined);

            return {
                type: "toast",
                level: "info",
                message: "The loop is off: Pi ends after this answer. Press Stop to end it now.",
            };
        },
    });

    /** The status line's loop, its sheet, and their routes: the app's own page, for people who see the session. */
    web.client("loop", { access: "view" });

    /** The session a request names, when the person who asks may see it. */
    function sessionOf(request: WebRequest, asked: unknown): ConversationId {
        const id = Number(asked);
        const seen = request.sessions().some((session) => session.id === id);

        if (!Number.isSafeInteger(id) || !seen) {
            throw web.error(404, "No such session.");
        }

        return id as ConversationId;
    }

    web.route(
        "GET",
        "loop",
        async (request) => {
            const id = sessionOf(request, request.query.get("conversation"));

            return { on: (await request.snapshot(LoopDoc, id, request.context))?.on ?? null };
        },
        { access: "view" },
    );

    // Stop the loop from its sheet, as `/loop-off` does. The people who may steer everywhere ask; anyone who steers
    // one session runs the command there.
    web.route(
        "POST",
        "loop/stop",
        async (request) => {
            const id = sessionOf(request, request.body.conversation);

            if (request.body.off !== true) {
                throw web.error(400, "Only stopping the loop is asked for here.");
            }

            failures.delete(Number(id));
            await request.commit(async (tx) => {
                const doc = await tx.doc(LoopDoc, id);

                delete doc.on;
            });

            announce(id, undefined);

            return { on: null };
        },
        { access: "steer" },
    );

    return defineExtension({
        name: LOOP_EXTENSION,
        sections: [
            section("loop", async (input, context) => {
                const on = (await input.read.snapshot(LoopDoc, input.conversationId, context))?.on;

                if (on === undefined) {
                    return undefined;
                }

                const round =
                    on.round === undefined || on.round === 0
                        ? ""
                        : `, on round ${String(on.round)}`;
                const budget =
                    on.deadline === undefined
                        ? ""
                        : on.report === true
                          ? " Its time budget has run out, and this round writes the closing report."
                          : ` Its time budget has ${formatLeft(on.deadline - Date.now())} left; when it runs out, one round writes a closing report, and then the loop stops.`;

                return `A loop is on in this session, with the aim “${on.goal}”${round}. After each of your answers you get a message that starts with “${PREFIX.trim()}” and tells you to take the next step. Work that way without asking: a person ends the loop by pressing Stop or by running /loop-off.${budget}`;
            }),
        ],
        hooks: [
            hook(GenerationTask, {
                onYield: async (_answer, api, context) => {
                    const on = (await api.snapshot(LoopDoc, api.conversationId, context))?.on;

                    if (on === undefined) {
                        return undefined;
                    }

                    return { kind: "tasks", tasks: [hookTask(LoopRound, { at: on.at })] };
                },
            }),
            // A round that runs no tool changed nothing: the next round's message says so.
            hook(ToolTask, {
                beforeTool: (_call, api) => {
                    const id = Number(api.conversationId);

                    tools.set(id, (tools.get(id) ?? 0) + 1);

                    return undefined;
                },
            }),
        ],
        tasks: [LoopWatch, LoopRound],
    });
}
