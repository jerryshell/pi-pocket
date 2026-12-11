/**
 * Cache-friendly compaction: a summary written from the conversation as the provider already holds it, so its prompt is
 * served from the cache instead of being billed again as input.
 *
 * Pi Durable's own summary (`harness/compaction.js`) sends one user message, the conversation serialized to text, with
 * `cacheRetention: "none"`: no breakpoint is written, and the text differs from the conversation at its first token, so
 * no cache entry can serve it. This module takes the summary over through `beforeCompact`, and asks for it the way a
 * next turn is asked: the conversation's own messages, then one user instruction. A provider that caches prefixes then
 * reads everything up to the last message at the cache-read price, and bills only what it appends.
 *
 * What makes it possible is the conversation's last real request. `install()` wraps `models.streamSimple`, as
 * `cache-keeper.ts` does, and keeps per provider session: how many messages the request carried, a hash of them, the
 * prompt tokens it paid for, whether the provider reported a cache, and the options it went out with. Nothing of the
 * prompt itself is kept. At compaction the current messages must still start with that prefix (the hash says so) and
 * the instruction is appended after it: appending is what a cache read needs, since a breakpoint serves only what a
 * cached entry ends at or before it. A request cut before the cached end would pay full input for every message it
 * carries, which is why the kept tail goes into the summary too.
 *
 * It runs only where a hit is possible: inside the model's cache lifetime (`promptCache`, or five minutes for a
 * provider that reported a cache but declares none), on the conversation's current model, with the context unchanged
 * below the recorded end, with an answer as its last message, and with room for the summary left. Everywhere else --
 * and for PiP, whose summary must leave outside text out -- it answers `undefined` and Pi Durable writes its own, as
 * before. A cold entry would write a cache at the write price on a prompt nothing truncated, which is the case this
 * must not create. `PI_POCKET_COMPACT_CACHE=off` turns it off.
 *
 * The kept tail (about `keepRecentTokens`) is then both summarized and kept after the summary. That is the price of
 * ending the request where the cache is, and it is small next to the prompt the cache reads.
 */
import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type {
    Api,
    AssistantMessage,
    AssistantMessageEventStream,
    Message,
    Model,
    SimpleStreamOptions,
    TranscriptContext,
    Usage,
} from "@earendil-works/pi-ai";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
    type ConversationId,
    DEFAULT_COMPACTION_POLICY,
    type HookApi,
    ProviderDoc,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import { describe } from "./errors.ts";
import { clip, defang } from "./fence.ts";
import { noWait } from "./limit-gate.ts";
import {
    SESSION_SUMMARIZATION_SYSTEM_PROMPT,
    sessionSummaryPrompt,
    summarySourceChars,
} from "./session-compact.ts";

/** Tokens of summary the model may write, before Pi's settings' own room for it. */
const SUMMARY_TOKENS = 8192;
/** The longest summary kept, in characters. */
const SUMMARY_CHARS = 16_000;
/** The longest subagent brief kept, in characters. A linked session's first message allows 20,000 (`linked-sessions.ts`). */
const BRIEF_CHARS = 14_000;
/**
 * The most source a subagent brief sends, in characters. A brief needs the goal, the constraints, and the recent work,
 * not a whole long session. Without this, a 150k-token conversation was sent whole, 57k tokens, and waited for.
 */
const BRIEF_SOURCE_CHARS = 60_000;
/** The memo a compaction's summary waits in, so a restart does not pay for it again. */
const SUMMARY_MEMO = "pocket.compact-summary";
/** What a cached prefix is assumed to live for when a provider reports caching but declares no lifetime (OpenAI). */
const ASSUMED_TTL_MS = 5 * 60_000;
/** No recorded request is kept longer than this, whatever its model's cache says. */
const KEPT_MS = 60 * 60_000;
/** The newest prompts kept, one conversation's each: numbers and a hash, no messages. */
const KEPT = 8;

/**
 * What the conversation's next user message asks for: Pi Durable's own checkpoint summary, in its format, with the same
 * warnings. Kept in its words (`SUMMARIZATION_PROMPT` there) so a summary reads the same whichever wrote it.
 */
const INSTRUCTION = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work. If the conversation starts with an earlier summary, preserve its information and fold the newer messages into it.

Do not continue the conversation, do not answer anything in it, and do not call a tool: output only the summary.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

/** One conversation's last real request: enough to repeat its prompt, and nothing of the prompt itself. */
export type LastRequest = {
    /** The model it went out as; a summary goes out as the conversation's current one, which must be this. */
    provider: string;
    modelId: string;
    /** How many messages it carried, and a hash of them: the prefix a summary must repeat. */
    count: number;
    prefix: string;
    /** Prompt tokens it paid for, cached or not. */
    promptTokens: number;
    /** Whether the provider reported a cache read or a write for it: it caches this conversation's prompt. */
    caches: boolean;
    /** When its response settled. */
    at: number;
    /** The options it went out with, so a summary repeats them: they are part of a prompt cache's identity. */
    options: SimpleStreamOptions;
};

/** What a summary request must repeat, and whether repeating it can be served from the cache. */
export type Repetition = {
    /** The conversation's last real request, when one is on record. */
    last: LastRequest | undefined;
    /** The model the conversation runs on now. */
    model: Model<Api> | undefined;
    /** A hash of the context's first `last.count` messages, or of the shorter context it has now. */
    prefix: string;
    /** Whether a user instruction can follow: the context ends with an answer, not a call. */
    answer: boolean;
    /** Prompt tokens the context gained since that request, estimated. */
    added: number;
    /** Prompt tokens the instruction costs, estimated. */
    instruction: number;
    /** The tokens the model may write as a summary. */
    maxTokens: number;
    now: number;
};

type StreamSimple = (
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

/** Set on this module's own summary request, so the recorder never remembers it as a conversation's turn. */
const SUMMARY_REQUEST = Symbol("compact-cache-summary-request");

type Marked = SimpleStreamOptions & { [SUMMARY_REQUEST]?: true };

/** A summary this module wrote, kept in the compaction task's memo. */
type Made = { summary: string; model: string };

/** A hash of these messages as they serialize: the prompt prefix a summary has to repeat. */
export function prefixHash(messages: readonly Message[]): string {
    const hash = createHash("sha256");

    for (const message of messages) {
        hash.update(JSON.stringify(message)).update("\n");
    }

    return hash.digest("hex");
}

/** How long a provider holds a request's prompt cache, from the model's own tiers; undefined when it declares none. */
export function cacheTtlMs(model: Model<Api>, retention: string | undefined): number | undefined {
    const seconds = model.promptCache?.[retention === "long" ? "long" : "short"];

    return seconds === undefined ? undefined : seconds * 1000;
}

/** Whether a user's instruction can follow these messages: the last one is an answer, not a tool call. */
export function followsAnswer(messages: readonly Message[]): boolean {
    const last = messages.at(-1);

    return (
        last !== undefined &&
        last.role === "assistant" &&
        !last.content.some((block) => block.type === "toolCall")
    );
}

/** Why a summary cannot repeat the request on record now; undefined when it can. */
export function whyNot(input: Repetition): string | undefined {
    const { last, model, prefix, answer, added, instruction, maxTokens, now } = input;

    if (last === undefined) {
        return "no request is on record";
    }

    if (model === undefined) {
        return `the model ${last.provider}/${last.modelId} is not available`;
    }

    if (model.provider !== last.provider || model.id !== last.modelId) {
        return "the conversation's model changed since that request";
    }

    const ttl =
        cacheTtlMs(model, last.options.cacheRetention) ??
        (last.caches ? ASSUMED_TTL_MS : undefined);

    if (ttl === undefined) {
        return "the provider has not shown it caches this conversation";
    }

    if (now - last.at >= ttl) {
        return "the cache entry has expired";
    }

    if (prefix !== last.prefix) {
        return "the conversation changed below that request";
    }

    if (!answer) {
        return "the conversation does not end with an answer";
    }

    if (
        last.promptTokens > 0 &&
        model.contextWindow > 0 &&
        last.promptTokens + added + instruction + maxTokens > model.contextWindow
    ) {
        return "the prompt no longer fits the context window";
    }

    return undefined;
}

/**
 * A brief that the conversation's cache cannot carry, because a cold request would pay for the whole conversation
 * again. A caller that asks `draft` with `warmOnly` gets this one and writes the brief itself instead, and says why.
 */
export class ColdBrief extends Error {
    /** Why the conversation is not one a summary can repeat now, in words that follow "cannot". */
    readonly why: string;

    constructor(why: string) {
        super(`the conversation's cache cannot carry a brief now: ${why}`);
        this.name = "ColdBrief";
        this.why = why;
    }
}

/** The instruction a person's focus for `/compact` goes into, at its end. */
function instructionFor(focus: string | undefined): string {
    const asked = focus?.trim();

    return asked === undefined || asked === ""
        ? INSTRUCTION
        : `${INSTRUCTION}\n\nAdditional focus: ${asked}`;
}

/**
 * What a subagent's brief asks for. It is the same checkpoint summary, written for the agent that takes the work over,
 * with the person's instruction as its focus.
 */
function briefInstruction(note: string | undefined): string {
    const asked = note?.trim();
    const forAnother =
        "Another agent continues this work in a new session and sees only this summary: make the next steps concrete, and keep every file path, branch, command, and error message it needs.";

    return asked === undefined || asked === ""
        ? `${INSTRUCTION}\n\n${forAnother}`
        : `${INSTRUCTION}\n\n${forAnother}\n\nThe person handing it over adds: ${asked}`;
}

/** The summary of a clean stop with text and no tool call; anything else is not a summary. */
function summaryOf(message: AssistantMessage): string | undefined {
    if (
        message.stopReason !== "stop" ||
        message.content.some((block) => block.type === "toolCall")
    ) {
        return undefined;
    }

    const text = message.content
        .flatMap((block) => (block.type === "text" ? [block.text] : []))
        .join("\n")
        .trim();

    return text === "" ? undefined : text;
}

/**
 * The options a summary repeats: what a prompt cache's identity depends on (the model's own request fields, the
 * session, the retention tier), without what replays a finished request (its signal, telemetry, payload callbacks, key)
 * or what this module decides (its own output cap).
 */
function repeatable(options: SimpleStreamOptions): SimpleStreamOptions {
    const {
        signal: _signal,
        telemetry: _telemetry,
        onPayload: _payload,
        onResponse: _response,
        onProviderStreamEvent: _event,
        apiKey: _apiKey,
        deferred: _deferred,
        maxTokens: _maxTokens,
        toolChoice: _toolChoice,
        ...rest
    } = options;

    return { ...rest };
}

export type CompactCacheDeps = {
    now?: () => number;
    log?: (line: string) => void;
    /** True turns it off. Read at each compaction. */
    disabled?: () => boolean;
};

export class CompactCache {
    readonly #app: PocketApp;
    readonly #deps: Required<CompactCacheDeps>;
    /** The newest real request of each conversation, by the provider session its requests go out under. */
    readonly #last = new Map<string, LastRequest>();

    constructor(app: PocketApp, deps: CompactCacheDeps = {}) {
        this.#app = app;
        this.#deps = {
            now: () => app.now(),
            log: () => {},
            disabled: () => process.env.PI_POCKET_COMPACT_CACHE === "off",
            ...deps,
        };
    }

    /**
     * Wrap the model runtime: each real request of a conversation is remembered, as numbers and a hash of its messages.
     * Installed outside `cache-keeper.ts`, whose warm replays call below it and are therefore never remembered here.
     */
    install(models: { streamSimple: StreamSimple }): void {
        const underlying = models.streamSimple.bind(models);

        models.streamSimple = (model, context, options) => {
            const stream = underlying(model, context, options);

            this.#remember(stream, model, context, options);

            return stream;
        };
    }

    /** Shutdown: nothing is repeated after this. */
    close(): void {
        this.#last.clear();
    }

    /**
     * The summary for a compaction of this conversation, from `beforeCompact`. Undefined wherever a cache read cannot
     * serve it, so Pi Durable writes its own as before; never thrown, since Pi Durable writes its own anyway when a hook
     * throws, and the reason would be lost.
     */
    async summarize(
        compaction: { readonly instructions?: string },
        api: HookApi,
        hookContext: Context,
    ): Promise<{ kind: "summary"; summary: string } | undefined> {
        const id = api.conversationId;

        // PiP's summary is PiP's own: it leaves outside text out, so its prompt cannot be the conversation's.
        if (this.#deps.disabled() || this.#app.pip.ownerOf(id) !== undefined) {
            return undefined;
        }

        try {
            return await this.#summarize(id, compaction.instructions, api, hookContext);
        } catch (error) {
            if (hookContext.abortSignal?.aborted === true) {
                throw error;
            }

            this.#deps.log(
                `The conversation's summary fell back to Pi Durable's: ${describe(error)}`,
            );

            return undefined;
        }
    }

    async #summarize(
        id: ConversationId,
        instructions: string | undefined,
        api: HookApi,
        hookContext: Context,
    ): Promise<{ kind: "summary"; summary: string } | undefined> {
        // A rerun of this task (a restart) must not be paid for again.
        const wrote = await api.memo<Made>(SUMMARY_MEMO, hookContext);

        if (wrote !== undefined) {
            return { kind: "summary", summary: wrote.summary };
        }

        const sessionId = (await api.snapshot(ProviderDoc, id, hookContext))?.sessionId;
        const last = sessionId === undefined ? undefined : this.#last.get(sessionId);
        const agent = await this.#app.agentState(id);
        const ref = agent?.model;
        const model =
            ref === undefined ? undefined : api.models.getModel(ref.provider, ref.modelId);
        const now = this.#deps.now();

        if (last === undefined || model === undefined) {
            return undefined;
        }

        const messages = (await (await this.#app.conversation(id)).context(hookContext)).messages;
        const maxTokens = this.#room(model);
        const instruction = instructionFor(instructions);
        const instructionMessage: Message = {
            role: "user",
            content: [{ type: "text", text: instruction }],
            timestamp: now,
        };
        let added = 0;

        for (const message of messages.slice(last.count)) {
            added += estimateMessageTokens(message);
        }

        const why = whyNot({
            last,
            model,
            prefix: prefixHash(messages.slice(0, last.count)),
            answer: followsAnswer(messages),
            added,
            instruction: estimateMessageTokens(instructionMessage),
            maxTokens,
            now,
        });

        if (why !== undefined) {
            this.#deps.log(`The conversation's summary is Pi Durable's: ${why}.`);

            return undefined;
        }

        // A summary is never worth a wait for a limit, as Pi Durable's own is not.
        const options: Marked = noWait({
            ...last.options,
            maxTokens,
            [SUMMARY_REQUEST]: true,
            ...(hookContext.abortSignal === undefined ? {} : { signal: hookContext.abortSignal }),
        });
        const message = await api.models.completeSimple(
            model,
            { messages: [...messages, instructionMessage] },
            options,
        );
        const usage = message.usage;
        const prompt = usage.input + usage.cacheRead + usage.cacheWrite;

        // The one line that says whether the shape did its work: a provider serves it from the cache or does not.
        this.#deps.log(
            `Summarized the conversation: ${String(prompt)} prompt tokens, ${String(usage.cacheRead)} read from the cache.`,
        );

        // What it cost counts whether or not it ends well, as a failed summary of Pi Durable's does.
        await this.#count(id, message);

        const summary = summaryOf(message);

        if (summary === undefined) {
            throw new Error(
                `summarizing failed: ${message.errorMessage ?? (message.stopReason === "length" ? "it ran out of room" : message.stopReason)}`,
            );
        }

        const kept = await api.memo<Made>(
            SUMMARY_MEMO,
            {
                // Placed between <summary> tags: nothing in it may end them.
                summary: clip(defang(summary), SUMMARY_CHARS),
                model: `${message.provider}/${message.model}`,
            },
            hookContext,
        );

        return { kind: "summary", summary: kept.summary };
    }

    /**
     * A subagent's brief (`handoff.ts`), which is the conversation summarized for a linked session that starts on the
     * work of a session that keeps its own. A compaction's own request cannot be reused as it is, because this one is
     * asked with a person's instruction after it. The conversation's own prompt is repeated when the cache still
     * serves it. Otherwise one serialized message asks for the summary with no cache written. Either way the request is
     * marked, so it is never a turn of the conversation. With `warmOnly`, a brief the cache cannot carry throws
     * `ColdBrief` instead, and the caller writes one itself, so the conversation is never paid for twice. It throws
     * when no summary comes back too, and the caller falls back to a shorter brief.
     */
    async draft(
        id: ConversationId,
        note: string | undefined,
        context: Context,
        options: { warmOnly?: boolean } = {},
    ): Promise<{ text: string; cached: boolean }> {
        const agent = await this.#app.agentState(id);
        const ref = agent?.model;
        const model =
            ref === undefined ? undefined : this.#app.models.getModel(ref.provider, ref.modelId);

        if (model === undefined) {
            throw new Error("the session has no model to write a brief with");
        }

        const now = this.#deps.now();
        const focus = note?.trim() === "" ? undefined : note?.trim();
        const messages = (await (await this.#app.conversation(id)).context(context)).messages;
        const sessionId = (await this.#app.harness.snapshot(ProviderDoc, id, context))?.sessionId;
        const last = sessionId === undefined ? undefined : this.#last.get(sessionId);
        const maxTokens = this.#room(model);
        const asked: Message = {
            role: "user",
            content: [{ type: "text", text: briefInstruction(focus) }],
            timestamp: now,
        };
        let added = 0;

        for (const message of messages.slice(last?.count ?? messages.length)) {
            added += estimateMessageTokens(message);
        }

        const why =
            last === undefined
                ? "no request of this conversation is on record"
                : whyNot({
                      last,
                      model,
                      prefix: prefixHash(messages.slice(0, last.count)),
                      answer: followsAnswer(messages),
                      added,
                      instruction: estimateMessageTokens(asked),
                      maxTokens,
                      now,
                  });
        const warm = why === undefined;

        // A caller that cannot afford a cold brief writes one itself: it never pays for the conversation twice.
        if (options.warmOnly === true && why !== undefined) {
            throw new ColdBrief(why);
        }

        const system: Message = {
            role: "system",
            content: SESSION_SUMMARIZATION_SYSTEM_PROMPT,
            timestamp: now,
        };
        const source: Message = {
            role: "user",
            content: [
                {
                    type: "text",
                    text: sessionSummaryPrompt(
                        messages,
                        focus,
                        Math.min(
                            summarySourceChars(model.contextWindow, maxTokens),
                            BRIEF_SOURCE_CHARS,
                        ),
                    ),
                },
            ],
            timestamp: now,
        };
        const request = warm ? { messages: [...messages, asked] } : { messages: [system, source] };
        // A brief is never worth a wait for a limit, as Pi Durable's own summary is not.
        const sent: Marked = noWait({
            ...(warm ? last!.options : {}),
            maxTokens,
            ...(warm ? {} : { cacheRetention: "none" as const }),
            ...(warm || sessionId === undefined ? {} : { sessionId }),
            [SUMMARY_REQUEST]: true,
            ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
        });
        const message = await this.#app.models.completeSimple(model, request, sent);
        const usage = message.usage;
        const prompt = usage.input + usage.cacheRead + usage.cacheWrite;

        this.#deps.log(
            `Wrote a subagent's brief: ${String(prompt)} prompt tokens, ${String(usage.cacheRead)} read from the cache.`,
        );

        await this.#count(id, message);

        const summary = summaryOf(message);

        if (summary === undefined) {
            throw new Error(
                `the brief came back without a summary: ${message.errorMessage ?? (message.stopReason === "length" ? "it ran out of room" : message.stopReason)}`,
            );
        }

        return { text: clip(defang(summary), BRIEF_CHARS), cached: warm };
    }

    /** The tokens the model may write as a summary: Pi's room for one, its own output cap, and this module's ceiling. */
    #room(model: Model<Api>): number {
        let reserve = DEFAULT_COMPACTION_POLICY.reserveTokens;

        try {
            reserve =
                this.#app.settings.getCompactionSettings({
                    provider: model.provider,
                    id: model.id,
                })?.reserveTokens ?? reserve;
        } catch {
            // Pi refuses these settings: Pi Durable's default reserve stands as the summary's room.
        }

        return Math.min(
            SUMMARY_TOKENS,
            Math.floor(0.8 * reserve),
            model.maxTokens > 0 ? model.maxTokens : SUMMARY_TOKENS,
        );
    }

    /** Add a request's cost to the conversation's `pi.usage` and to whoever pays for it, once for this call. */
    async #count(id: ConversationId, message: AssistantMessage): Promise<void> {
        await this.#app.spend.recordModelUsage(id, this.#app.spend.payer(id), message);
    }

    /** Remember a request once its response settles, if it is one a summary could repeat. */
    #remember(
        stream: AssistantMessageEventStream,
        model: Model<Api>,
        context: TranscriptContext,
        options: SimpleStreamOptions | undefined,
    ): void {
        // A title, a summary, or any request that is not the conversation's own cannot be repeated for it.
        if (
            options === undefined ||
            options.sessionId === undefined ||
            options.cacheRetention === "none" ||
            (options as Marked)[SUMMARY_REQUEST] === true ||
            context.messages.length === 0
        ) {
            return;
        }

        const sessionId = options.sessionId;
        const messages = context.messages;
        const sent = options;

        void stream.result().then(
            (message) => {
                try {
                    this.#store(sessionId, model, messages, sent, message);
                } catch {
                    // A request that cannot be remembered costs nothing: its compaction writes Pi Durable's summary.
                }
            },
            () => {},
        );
    }

    #store(
        sessionId: string,
        model: Model<Api>,
        messages: readonly Message[],
        options: SimpleStreamOptions,
        message: AssistantMessage,
    ): void {
        // A failed request's prompt is not one the conversation goes on from.
        if (message.stopReason === "error" || message.stopReason === "aborted") {
            return;
        }

        const usage: Usage = message.usage;
        const at = this.#deps.now();

        // Newest last in insertion order: a conversation's own request replaces its last, and the oldest go first.
        this.#last.delete(sessionId);
        this.#last.set(sessionId, {
            provider: model.provider,
            modelId: model.id,
            count: messages.length,
            prefix: prefixHash(messages),
            promptTokens: usage.input + usage.cacheRead + usage.cacheWrite,
            caches: usage.cacheRead + usage.cacheWrite > 0,
            at,
            options: repeatable(options),
        });

        for (const [key, entry] of this.#last) {
            if (entry.at < at - KEPT_MS) {
                this.#last.delete(key);
            }
        }

        while (this.#last.size > KEPT) {
            const oldest = this.#last.keys().next().value;

            if (oldest === undefined) {
                return;
            }

            this.#last.delete(oldest);
        }
    }
}
