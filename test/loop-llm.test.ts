// /loop-llm: a judge model reads the aim and the session after each answer, and says whether Pi goes on.
import { LoopDoc, parseJudgeArgs, readVerdict } from "../src/server/extensions/loop.ts";
import {
    type App,
    cleanUp,
    context,
    fakeTab,
    lastText,
    newSession,
    openApp,
    owner,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
    type ClassifierAnswer,
    type ClassifierResult,
    createProvider,
} from "@earendil-works/pi-ai";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";

const model = "faux-jev/jev-test";
/** What the classifier judge answers next; a call that sees it says the aim is done. */
let verdict: ClassifierAnswer = choice("go", 0.95);
/** The states the judge was given, newest last: what the module sends leaves the machine, so a test reads it. */
const asked: Record<string, unknown>[] = [];
/** A judge that fails, as a provider's bad minute does. */
let failing = false;

function choice(value: string, confidence: number): ClassifierAnswer {
    return { type: "choice", choice: value, confidence, probabilities: { [value]: confidence } };
}

/** Pi answers in words only: every answer is one the loop goes on from, unless the judge says stop. */
const route: FauxResponseStep = (request) =>
    fauxAssistantMessage([fauxText(`answered: ${lastText(request as never).text.slice(0, 40)}`)]);

const appModel = scriptedModel(route);
let app: App;

before(async () => {
    app = await openApp(appModel);
    app.models.registerNativeProvider(
        createProvider({
            id: "faux-jev",
            auth: { apiKey: { name: "Faux Jev", resolve: async () => ({ auth: {} }) } },
            models: [
                {
                    type: "classifier",
                    id: "jev-test",
                    name: "Faux Jev",
                    api: "typesafe-system-one",
                    provider: "faux-jev",
                    baseUrl: "https://faux.example/v1",
                    input: ["text"],
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    contextWindow: 64_000,
                },
            ],
            classifiers: {
                "typesafe-system-one": {
                    async classify(_model, input) {
                        if (failing) {
                            const down: ClassifierResult = {
                                api: "typesafe-system-one",
                                provider: "faux-jev",
                                model: "jev-test",
                                answers: {},
                                stopReason: "error",
                                errorMessage: "the classifier is down",
                                timestamp: Date.now(),
                            };

                            return down;
                        }

                        asked.push(input.state as Record<string, unknown>);

                        return {
                            api: "typesafe-system-one",
                            provider: "faux-jev",
                            model: "jev-test",
                            answers: { verdict },
                            stopReason: "stop",
                            timestamp: Date.now(),
                        };
                    },
                },
            },
        }),
    );
});

after(async () => {
    await app?.close();
    cleanUp();
});

/** The id of a command the Loop module adds. */
const commandId = (name: string): string => {
    const found = app.webs.commands().find((each) => each.name === name);

    assert.ok(found, `the module adds /${name}`);

    return found.id;
};

async function run(id: ConversationId, name: string, args = "") {
    return app.extensionCommands.run(id, owner(app), {
        commandId: commandId(name),
        args,
        requestId: crypto.randomUUID(),
    });
}

async function loopOf(id: ConversationId) {
    return (await app.harness.snapshot(LoopDoc, id, context))?.on;
}

async function keptOf(id: ConversationId) {
    return (await app.harness.snapshot(LoopDoc, id, context))?.judge;
}

test("a judge that says stop ends the loop, and its reason is in the notice", async () => {
    const id = await newSession(app);
    // A tab of this session hears its notices; one without a conversation hears none of them.
    const tab = fakeTab(id, owner(app));

    await app.attach(tab.client);

    asked.length = 0;
    verdict = choice("go", 0.95);
    await app.setExtensionSettings(owner(app), "loop", { classifyModel: model });

    const started = await run(id, "loop-llm", "ask make it better");

    assert.equal(started.type, "card");
    assert.match(String((started as { output?: string }).output), /Loop on: make it better/);
    assert.equal((await loopOf(id))?.judge, "ask", "the loop starts with the judge");

    // The first judged answer says "go", so a second round goes out.
    await until(async () => asked.length >= 1, "the first verdict", 30_000);
    assert.equal((await loopOf(id))?.judge, "ask", "a judge that says go keeps the loop");

    // The aim is done: the judge says stop, and the loop ends with its reason.
    verdict = choice("stop", 0.95);
    await until(
        async () => (await loopOf(id)) === undefined,
        "the loop to end on the judge's stop",
        60_000,
    );

    const notices = tab.events
        .filter((event) => event.event === "notice")
        .map((event) => String((event.data as { message?: unknown }).message ?? ""));

    assert.ok(asked.length >= 2, "the judge read the session more than once");

    const last = asked[asked.length - 1] as {
        aim?: string;
        session?: { from: string; text: string }[];
    };

    assert.equal(last.aim, "make it better", "the judge reads the aim");
    assert.ok(
        (last.session ?? []).some(
            (entry) => entry.from === "Pi" && entry.text.includes("answered:"),
        ),
        "the judge reads Pi's answers, not only the aim",
    );
    assert.ok(
        notices.some((message) => /judge|aim|done/i.test(message)),
        `a notice says why the loop stopped: ${notices.join(" | ")}`,
    );
});

test("a judge that cannot answer this question is refused at once, and says why", async () => {
    const id = await newSession(app);

    // The local classifier answers its own heads only: the loop's go/stop is not one of them.
    await app.setExtensionSettings(owner(app), "loop", { classifyModel: "local/pulse-nano" });

    const refused = await run(id, "loop-llm", "ask make it better");

    assert.equal(refused.type, "toast", "nothing starts on a judge that cannot decide");
    assert.match(
        String((refused as { message?: string }).message),
        /local\/pulse-nano has no head for this question/,
        "the refusal says what the judge cannot do",
    );
    assert.match(
        String((refused as { message?: string }).message),
        /\/loop-llm chat/,
        "it says what to do instead",
    );
    assert.equal(await loopOf(id), undefined, "no loop started");
    assert.equal(await keptOf(id), undefined, "nothing kept");

    await app.setExtensionSettings(owner(app), "loop", { classifyModel: model });
});

test("a judge that fails lets the loop go on, says so with its reason, and ends it after a few", async () => {
    const id = await newSession(app);
    const tab = fakeTab(id, owner(app));

    await app.attach(tab.client);
    asked.length = 0;
    failing = true;
    await app.setExtensionSettings(owner(app), "loop", { classifyModel: model });
    await run(id, "loop-llm", "ask keep at it");

    await until(async () => (await loopOf(id))?.round !== undefined, "the first round", 30_000);

    const round = (await loopOf(id))?.round ?? 0;

    assert.ok(round >= 1, "the loop went on although the judge failed");

    // The person hears that the judge is down, and why, instead of reading nothing at all.
    await until(
        () =>
            tab.events.some(
                (event) =>
                    event.event === "notice" &&
                    /did not answer .*classifier is down/.test(
                        String((event.data as { message?: unknown }).message ?? ""),
                    ),
            ),
        "the notice that says why the judge answered nothing",
        60_000,
    );

    // A judge that never answers ends the loop after a few rounds, instead of spinning forever.
    await until(
        async () => (await loopOf(id)) === undefined,
        "the loop to end after repeated judge failures",
        60_000,
    );

    failing = false;
    await run(id, "loop-off");
});

test("the judge mode is kept, and a later /loop-on starts with it", async () => {
    const id = await newSession(app);

    const started = await run(id, "loop-llm", "chat faux/faux-1 start judged");

    assert.equal(started.type, "card", "it starts the loop, as /loop-on does");
    assert.equal((await loopOf(id))?.judge, "chat");
    assert.equal((await keptOf(id))?.mode, "chat");
    assert.equal((await keptOf(id))?.model, "faux/faux-1");

    await run(id, "loop-off");
    assert.equal(await loopOf(id), undefined);
    assert.equal((await keptOf(id))?.mode, "chat", "the choice stays after the loop");

    // The kept judge is what a later /loop-on starts with, without naming it again.
    await run(id, "loop-on", "go on");
    assert.equal((await loopOf(id))?.judge, "chat", "the kept judge decides this loop too");

    await run(id, "loop-llm", "off");
    assert.equal(await keptOf(id), undefined, "off drops the kept judge");

    await run(id, "loop-off");
});

test("/loop-llm without a mode, and ask without a classifier, are refused and change nothing", async () => {
    const id = await newSession(app);

    await app.setExtensionSettings(owner(app), "loop", { classifyModel: "" });

    const blank = await run(id, "loop-llm", "");

    assert.equal(blank.type, "toast");
    assert.match(String((blank as { message?: string }).message), /on, off, ask, or chat/);

    const noClassifier = await run(id, "loop-llm", "ask go on");

    assert.equal(noClassifier.type, "toast");
    assert.match(
        String((noClassifier as { message?: string }).message),
        /No classifier model is chosen/,
    );
    assert.equal(await loopOf(id), undefined, "nothing started");
    assert.equal(await keptOf(id), undefined, "nothing kept");

    await app.setExtensionSettings(owner(app), "loop", { classifyModel: model });
});

test("a chat judge says no through host.complete, and the loop ends with its words", async () => {
    const id = await newSession(app);
    const said: string[] = [];
    const errors: string[] = [];
    const tab = fakeTab(id, owner(app));

    await app.attach(tab.client);

    // The judge is the one call that has a system prompt; the session's own calls have none.
    const complete = app.models.completeSimple.bind(app.models);
    let no = false;

    app.models.completeSimple = ((model, request, options) => {
        const system = (request as { systemPrompt?: string }).systemPrompt ?? "";

        if (!system.includes("You judge one coding session")) {
            return complete(model, request, options);
        }

        said.push(String((request as { messages: { content: string }[] }).messages[0]?.content));

        return Promise.resolve({
            role: "assistant",
            content: [
                { type: "text", text: no ? "NO\nThe aim is done." : "YES\nPolicy pages remain." },
            ],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
            stopReason: "stop",
            timestamp: Date.now(),
        });
    }) as typeof app.models.completeSimple;

    try {
        await run(id, "loop-llm", "chat faux/faux-1 judged work");

        for (const event of tab.events) {
            if (event.event === "notice") {
                errors.push(String((event.data as { message?: unknown }).message));
            }
        }

        await until(
            async () => said.length >= 1,
            `the first chat verdict (${errors.join(" | ")})`,
            30_000,
        );
        assert.equal((await loopOf(id))?.judge, "chat", "a yes keeps the loop");

        no = true;
        await until(
            async () => (await loopOf(id)) === undefined,
            "the loop to end on the chat judge's no",
            60_000,
        );

        assert.ok(said.length >= 2, "the judge read the session more than once");
        assert.match(said[0] ?? "", /The aim: judged work/, "the judge reads the aim");
        assert.match(said[0] ?? "", /\[Pi\] answered:/, "the judge reads Pi's answers");
    } finally {
        app.models.completeSimple = complete;
        await run(id, "loop-off");
    }
});

// ---- the pure parts: no app, no model ----

test("the mode word, a model a chat judge names, a budget, and the aim are read in that order", () => {
    assert.deepEqual(parseJudgeArgs("ask 2h fix the tests"), {
        mode: "ask",
        goal: "fix the tests",
        budgetMs: 7_200_000,
    });
    assert.deepEqual(parseJudgeArgs("on"), { mode: "ask", goal: "" }, "on is the classifier judge");
    assert.deepEqual(parseJudgeArgs("chat openai/gpt-5.4 30m go"), {
        mode: "chat",
        judgeModel: "openai/gpt-5.4",
        goal: "go",
        budgetMs: 1_800_000,
    });
    assert.deepEqual(parseJudgeArgs("chat"), { mode: "chat", goal: "" });
    assert.deepEqual(parseJudgeArgs("off"), { mode: "off", goal: "" });
    assert.ok("invalid" in parseJudgeArgs("sometimes go"));
    assert.ok("invalid" in parseJudgeArgs("off 2h go"), "off takes no budget");
    assert.ok("invalid" in parseJudgeArgs("ask 0s go"), "a budget out of range");
});

test("a judge's answer is read for a yes or a no at its start or its end", () => {
    assert.equal(readVerdict("YES\nWork on the policy pages remains."), "go");
    assert.equal(readVerdict("NO\nThe aim is done."), "stop");
    assert.equal(readVerdict("Verdict: yes"), "go");
    assert.equal(readVerdict("**Go on.**"), "go");
    assert.equal(readVerdict("Here is why.\nnothing is left\nSTOP"), "stop");
    assert.equal(readVerdict("The aim is probably done."), undefined, "a guess is no verdict");
    assert.equal(readVerdict(""), undefined);
});
