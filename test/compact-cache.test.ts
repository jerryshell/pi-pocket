// A compaction written from the conversation the model already has, so a provider's prompt cache serves it: the last
// real request is repeated whole, with one instruction after it. Wherever a cache read cannot serve it -- a cold entry,
// an edited context, another model, no cache at all -- the summary falls back to Pi Durable's own transcript.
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
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type {
    Api,
    AssistantMessage,
    Message,
    Model,
    SimpleStreamOptions,
    TranscriptContext,
    Usage,
} from "@earendil-works/pi-ai";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, UsageDoc } from "@earendil-works/pi-durable";
import { stripHistoryFooter } from "../src/server/compaction-evidence.ts";
import {
    cacheTtlMs,
    type LastRequest,
    prefixHash,
    type Repetition,
    whyNot,
} from "../src/server/compact-cache.ts";

const SUMMARY = `## Goal
- Answer what is on the plan.

## Progress
### Done
- [x] Told the person what is planned.

## Next Steps
1. Keep it short.`;

/** What a transcript summary was answered, so it cannot be mistaken for the conversation's own summary. */
const OWN = "Pi Durable's summary of the transcript.";

/** The instruction's first words, as the route and the assertions find it. */
const ASKED = "The messages above are a conversation to summarize";

const COST = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
const model = {
    id: "m",
    provider: "anthropic",
    api: "anthropic-messages",
    contextWindow: 200_000,
    cost: COST,
    promptCache: { short: 300, long: 3600 },
} as unknown as Model<Api>;

const lastRequest = (over: Partial<LastRequest> = {}): LastRequest => ({
    provider: "anthropic",
    modelId: "m",
    count: 2,
    prefix: "abc",
    promptTokens: 1000,
    caches: true,
    at: 0,
    options: { cacheRetention: "short" },
    ...over,
});

const repetition = (over: Partial<Repetition> = {}): Repetition => ({
    last: lastRequest(),
    model,
    prefix: "abc",
    answer: true,
    added: 10,
    instruction: 10,
    maxTokens: 100,
    now: 1000,
    ...over,
});

test("a summary repeats the last request only while its cache entry can serve it", () => {
    assert.equal(whyNot(repetition()), undefined);

    // Each guard says why, and answers undefined so Pi Durable writes its own summary.
    assert.match(whyNot(repetition({ last: undefined })) ?? "", /no request is on record/);
    assert.match(whyNot(repetition({ model: undefined })) ?? "", /not available/);
    assert.match(
        whyNot(repetition({ model: { ...model, id: "other" } as Model<Api> })) ?? "",
        /model changed/,
    );
    assert.match(whyNot(repetition({ now: 300_000 })) ?? "", /expired/);
    assert.match(whyNot(repetition({ prefix: "abd" })) ?? "", /changed below/);
    assert.match(whyNot(repetition({ answer: false })) ?? "", /end with an answer/);
    assert.match(whyNot(repetition({ maxTokens: 200_000 })) ?? "", /fits the context window/);

    // The long tier holds an hour, so the same request is still repeatable six minutes later.
    assert.equal(
        whyNot(
            repetition({
                now: 360_000,
                last: lastRequest({ options: { cacheRetention: "long" } }),
            }),
        ),
        undefined,
    );
});

test("a cache the provider never declared needs a report of its own before it is trusted", () => {
    const undeclared = { ...model, promptCache: undefined } as Model<Api>;

    assert.equal(cacheTtlMs(undeclared, undefined), undefined);
    assert.match(
        whyNot(repetition({ model: undeclared, last: lastRequest({ caches: false }) })) ?? "",
        /has not shown it caches/,
    );

    // A provider that reported a read or a write: five minutes are assumed, and no longer.
    assert.equal(whyNot(repetition({ model: undeclared })), undefined);
    assert.match(whyNot(repetition({ model: undeclared, now: 300_000 })) ?? "", /expired/);
});

test("a prefix hash covers the messages it was taken from, and nothing else", () => {
    const messages = [
        { role: "user", content: [{ type: "text", text: "one" }], timestamp: 1 },
        { role: "assistant", content: [{ type: "text", text: "two" }], timestamp: 2 },
    ] as Message[];
    const longer = [...messages, { role: "user", content: "three", timestamp: 3 } as Message];

    assert.equal(prefixHash(messages), prefixHash(messages.slice()));
    assert.notEqual(
        prefixHash(messages),
        prefixHash([{ ...messages[0]!, timestamp: 9 }] as Message[]),
    );
    assert.equal(prefixHash(longer.slice(0, 2)), prefixHash(messages));
});

/** Every request the app sent: what it carried, how it asked for a cache, and what it paid for. */
const sent: {
    messages: readonly Message[];
    options: SimpleStreamOptions | undefined;
    usage?: Usage;
}[] = [];

/** What a request asked for, as the scripted model reads it. */
const askOf = (each: { messages: readonly Message[] }) =>
    lastText({ messages: each.messages }).text;

const route: FauxResponseStep = (request) => {
    const text = askOf(request as { messages: readonly Message[] });

    // Pi Durable's transcript summary starts with the fenced conversation.
    if (text.startsWith("<conversation>")) {
        return fauxAssistantMessage([fauxText(OWN)]);
    }

    return fauxAssistantMessage([
        fauxText(text.includes(ASKED) ? SUMMARY : "Short answers, as you asked."),
    ]);
};

let app: App;

before(async () => {
    app = await openApp(scriptedModel(route), join(root, "compact-cache-data"));
    // Compaction keeps only the newest message as it is, so a short conversation has something to summarize.
    app.settings.getCompactionSettings = () => ({
        enabled: true,
        reserveTokens: 16_384,
        keepRecentTokens: 0,
    });

    // Outside every wrapper, Pi Pocket's own included: what each request carried, and with what options.
    const underlying = app.models.streamSimple.bind(app.models);

    app.models.streamSimple = (each: Model<Api>, request: TranscriptContext, options) => {
        const stream = underlying(each, request, options);
        const entry: (typeof sent)[number] = { messages: request.messages, options };

        sent.push(entry);
        void stream.result().then(
            (message: AssistantMessage) => {
                entry.usage = message.usage;
            },
            () => {},
        );

        return stream;
    };
});

after(async () => {
    await app?.close();
    cleanUp();
});

/**
 * The summaries placed in a conversation, oldest first, without Pi Durable's tags or Total Recall's history footer
 * (`session-compact.ts` adds it to any summary Pi Durable writes).
 */
async function placed(id: ConversationId): Promise<string[]> {
    const entries = await app.transcripts.allEntries(id, true);

    return entries
        .flatMap((entry) => (entry.kind === "compaction" ? [entry.summary] : []))
        .map((text) =>
            stripHistoryFooter(
                text.replace(/^[\s\S]*?<summary>\n/, "").replace(/\n<\/summary>$/, ""),
            ),
        );
}

const tokensUsed = async (id: ConversationId) =>
    (await app.harness.snapshot(UsageDoc, id, context))?.models["faux/faux-1"]?.totalTokens ?? 0;

/** One answered turn in a new session: the request that ran it, and where that conversation's requests start. */
async function turn(): Promise<{ id: ConversationId; ran: (typeof sent)[number] }> {
    const id = await newSession(app);
    const from = sent.length;

    await say(app, id, "What is on the plan?");
    await until(() => !app.isBusy(id), "the answer");

    const ran = sent.slice(from).find((each) => askOf(each).includes("What is on the plan?"));

    assert.ok(ran !== undefined, "the turn's own request went out");

    return { id, ran };
}

/** A conversation's own summary requests, apart from a transcript's (`cacheRetention: "none"`). */
const repeated = (each: { messages: readonly Message[]; options?: SimpleStreamOptions }) =>
    askOf(each).includes(ASKED) && each.options?.cacheRetention !== "none";

test("a compaction repeats the conversation's own prompt, so the provider's cache serves it", async () => {
    const { id, ran } = await turn();
    const from = sent.length;
    const before = await tokensUsed(id);

    await app.commands.compact(id, owner(app), "keep the open questions");
    await until(async () => (await placed(id)).length === 1, "the summary in place");

    const asked = sent.slice(from).filter(repeated);

    assert.equal(asked.length, 1, "one summary request");
    const summary = asked[0]!;

    // The whole prefix the provider was sent is repeated, message for message: a cache read serves it.
    assert.deepEqual(summary.messages.slice(0, ran.messages.length), ran.messages);
    // The answer to it, then the instruction: what a cache read can append to.
    assert.ok(summary.messages.length > ran.messages.length);
    assert.match(
        askOf(summary),
        /keep the open questions/,
        "the person's focus is in the instruction",
    );
    assert.equal(
        summary.options?.sessionId,
        ran.options?.sessionId,
        "the conversation's own session",
    );

    // The provider served that prefix from its cache and billed only what was appended: the shape worked.
    assert.equal(summary.usage?.input, 0, "nothing was paid as plain input");
    assert.ok((summary.usage?.cacheRead ?? 0) > 0, "the prompt was read from the cache");
    assert.ok(
        (summary.usage?.cacheRead ?? 0) > (summary.usage?.cacheWrite ?? 0),
        "mostly read, not written",
    );

    // Pi Durable's transcript summary never ran.
    assert.deepEqual(
        sent.slice(from).filter((each) => askOf(each).includes("context summarization assistant")),
        [],
        "never Pi Durable's summary",
    );

    // Its words are placed as the summary, and what it cost is counted.
    assert.deepEqual(await placed(id), [SUMMARY]);
    assert.ok((await tokensUsed(id)) > before, "the summary's cost is counted");
});

test("a cache that cannot serve the summary leaves it to Pi Durable's transcript", async () => {
    const { id } = await turn();
    const from = sent.length;
    const provider = app.models.getModel("faux", "faux-1")!;
    const had = provider.promptCache;

    // A cache that is over before the summary is asked for.
    Object.assign(provider, { promptCache: { short: 0 } });

    try {
        await app.commands.compact(id, owner(app), undefined);
        await until(async () => (await placed(id)).length === 1, "the summary in place");
    } finally {
        provider.promptCache = had;
    }

    assert.deepEqual(sent.slice(from).filter(repeated), [], "the prompt is not repeated");

    const fallback = sent
        .slice(from)
        .find((each) => askOf(each).includes("structured context checkpoint summary"));

    assert.ok(fallback !== undefined, "Pi Durable's own summary ran");
    assert.equal(fallback.options?.cacheRetention, "none");
    // The contrast with a repeated prompt: every token of the transcript is paid as plain input.
    assert.equal(fallback.usage?.cacheRead, 0);
    assert.ok((fallback.usage?.input ?? 0) > 0);
    assert.deepEqual(await placed(id), [OWN]);
});

test("PiP's summary stays PiP's own", async () => {
    const id = await app.pip.ensure(owner(app));
    const from = sent.length;

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
    await say(app, id, "Remember that I like short answers.");
    await until(() => !app.isBusy(id), "PiP's answer");
    await app.commands.compact(id, owner(app), undefined);
    await until(async () => (await placed(id)).length >= 1, "PiP's summary in place");

    assert.deepEqual(
        sent.slice(from).filter(repeated),
        [],
        "PiP's prompt is not repeated: its summary leaves outside text out",
    );
});
