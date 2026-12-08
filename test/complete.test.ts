// `host.complete` (`src/server/complete.ts`): one chat-model call outside any session. Its spec is resolved against
// the runtime's available models, a non-chat model and a missing sign-in are refused before anything is sent, a normal
// answer's text blocks are joined with thinking dropped, and a call that fails or runs past its time throws.
// No network, no key: the runtime here is a fake, its models synthetic.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxThinking } from "@earendil-works/pi-ai/providers/faux";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
    COMPLETE_DEFAULT_MAX_TOKENS,
    type CompleteRequest,
    completeThrough,
} from "../src/server/complete.ts";

const usage = {
    input: 12,
    output: 3,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 15,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const chat = (provider: string, id: string): Model<Api> =>
    ({
        id,
        name: `Faux ${id}`,
        api: "faux",
        provider,
        baseUrl: "https://faux.example/v1",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 64_000,
        maxTokens: 8_192,
    }) as Model<Api>;

const gpt = chat("faux", "faux-1");
const vision = chat("faux", "faux-vision");

/** The answer a fake runtime gives, unless the test gives its own. */
const answered = (): AssistantMessage => ({
    ...fauxAssistantMessage([fauxText("the answer")]),
    usage,
});

/** The signal each fake runtime handed to its provider, so a test can abort it as a provider would see. */
const signalOf = new WeakMap<ModelRuntime, AbortSignal | undefined>();

/** A fake of the model runtime's slice: what it resolved, and what it was asked. */
function fakeRuntime(
    options: {
        signedIn?: boolean;
        answer?: () => AssistantMessage | Promise<AssistantMessage>;
    } = {},
) {
    const calls: {
        model: string;
        prompt: string;
        system: string | undefined;
        maxTokens: number | undefined;
    }[] = [];
    const runtime = {
        getAvailableSnapshot: () => [gpt, vision],
        getModelOfType: (type: string, provider: string, id: string) =>
            type === "chat"
                ? [gpt, vision].find((each) => each.provider === provider && each.id === id)
                : undefined,
        hasConfiguredAuth: (provider: string) => options.signedIn !== false && provider === "faux",
        completeSimple: async (
            model: Model<Api>,
            context: { systemPrompt?: string; messages: { content: string }[] },
            requestOptions: { maxTokens?: number; signal?: AbortSignal },
        ) => {
            signalOf.set(runtime, requestOptions.signal);
            calls.push({
                model: `${model.provider}/${model.id}`,
                prompt: context.messages[0]!.content,
                system: context.systemPrompt,
                maxTokens: requestOptions.maxTokens,
            });

            return options.answer === undefined ? answered() : await options.answer();
        },
    } as unknown as ModelRuntime;

    return { runtime, calls };
}

const request: CompleteRequest = { model: "faux/faux-1", prompt: "Is the work finished?" };

test("complete answers with the text blocks joined, and thinking left out", async () => {
    const { runtime, calls } = fakeRuntime({
        answer: () => ({
            ...fauxAssistantMessage([
                fauxThinking("weighing it"),
                fauxText("first. "),
                fauxText("second."),
            ]),
            usage,
        }),
    });
    const result = await completeThrough(runtime, { ...request, system: "You judge work." });

    assert.equal(result.text, "first. second.");
    assert.equal(result.stopReason, "stop");
    assert.deepEqual(result.model, { provider: "faux", modelId: "faux-1" });
    assert.deepEqual(result.usage, usage);
    assert.deepEqual(calls, [
        {
            model: "faux/faux-1",
            prompt: "Is the work finished?",
            system: "You judge work.",
            maxTokens: COMPLETE_DEFAULT_MAX_TOKENS,
        },
    ]);
});

test("the request's own maxTokens is passed on, and its timeout is kept", async () => {
    const { runtime, calls } = fakeRuntime();

    await completeThrough(runtime, { ...request, maxTokens: 200, timeoutMs: 60_000 });
    assert.equal(calls[0]!.maxTokens, 200);
});

test("a cut answer says so, with the provider's error when there is one", async () => {
    const { runtime } = fakeRuntime({
        answer: () => fauxAssistantMessage([fauxText("half")], { stopReason: "length" }),
    });
    const cut = await completeThrough(runtime, request);

    assert.equal(cut.stopReason, "length");
    assert.equal(cut.text, "half");

    const { runtime: failing } = fakeRuntime({
        answer: () =>
            fauxAssistantMessage([], { stopReason: "error", errorMessage: "the provider refused" }),
    });
    const failed = await completeThrough(failing, request);

    assert.equal(failed.stopReason, "error");
    assert.equal(failed.errorMessage, "the provider refused");
});

test("an unknown model is refused, and nothing is sent", async () => {
    const { runtime, calls } = fakeRuntime();

    await assert.rejects(
        completeThrough(runtime, { ...request, model: "faux/no-such-model" }),
        /no model "faux\/no-such-model" is known here/,
    );
    assert.equal(calls.length, 0, "nothing was sent");
});

test("a model that is not a chat model is refused, and nothing is sent", async () => {
    const { runtime, calls } = fakeRuntime();

    // On the available list, yet the runtime does not offer it as a chat model.
    const bare = {
        ...runtime,
        getModelOfType: () => undefined,
    } as unknown as ModelRuntime;

    await assert.rejects(completeThrough(bare, request), /"faux\/faux-1" is not a chat model/);
    assert.equal(calls.length, 0, "nothing was sent");
});

test("no stored sign-in for the model's provider is refused before anything is sent", async () => {
    const { runtime, calls } = fakeRuntime({ signedIn: false });

    await assert.rejects(completeThrough(runtime, request), /no sign-in or key is stored for faux/);
    assert.equal(calls.length, 0, "nothing was sent");
});

test("an empty prompt, and a limit out of range, are refused with what to write", async () => {
    const { runtime, calls } = fakeRuntime();

    await assert.rejects(
        completeThrough(runtime, { ...request, prompt: "   " }),
        /prompt is the question, and it cannot be empty/,
    );
    await assert.rejects(
        completeThrough(runtime, { ...request, model: " " }),
        /model is a chat model as "provider\/modelId"/,
    );
    await assert.rejects(
        completeThrough(runtime, { ...request, maxTokens: 0 }),
        /maxTokens is a whole number from 1 to 32768/,
    );
    await assert.rejects(completeThrough(runtime, { ...request, maxTokens: 32_769 }), /maxTokens/);
    await assert.rejects(completeThrough(runtime, { ...request, maxTokens: 1.5 }), /maxTokens/);
    await assert.rejects(
        completeThrough(runtime, { ...request, timeoutMs: 999 }),
        /timeoutMs is a whole number from 1000 to 600000/,
    );
    await assert.rejects(completeThrough(runtime, { ...request, timeoutMs: 600_001 }), /timeoutMs/);
    assert.equal(calls.length, 0, "nothing was sent");
});

test("a call that fails throws its error", async () => {
    const { runtime } = fakeRuntime({
        answer: () => {
            throw new Error("connection reset");
        },
    });

    await assert.rejects(completeThrough(runtime, request), /connection reset/);
});

test("a call that takes longer than its time throws, naming the model and the time", async () => {
    // The provider stops when the call's signal aborts, as a real one does.
    const { runtime } = fakeRuntime({
        answer: () =>
            new Promise((_resolve, reject) => {
                const at = setTimeout(() => reject(new Error("never")), 10_000);

                signalOf.get(runtime)?.addEventListener(
                    "abort",
                    () => {
                        clearTimeout(at);
                        reject(new Error("aborted"));
                    },
                    { once: true },
                );
            }),
    });

    const started = Date.now();

    await assert.rejects(
        completeThrough(runtime, { ...request, timeoutMs: 1_000 }),
        /no answer from faux\/faux-1 within 1000 ms/,
    );
    assert.ok(Date.now() - started < 4_000, "it gives up at its time, not at the call's");
});

test("the caller's own signal ends the call, and its reason is kept", async () => {
    const { runtime } = fakeRuntime({
        answer: () =>
            new Promise((_resolve, reject) => {
                signalOf
                    .get(runtime)
                    ?.addEventListener("abort", () => reject(new Error("the caller gave up")), {
                        once: true,
                    });
            }),
    });
    const controller = new AbortController();
    const pending = completeThrough(runtime, request, controller.signal);

    controller.abort();

    await assert.rejects(pending, /the caller gave up/, "not reported as a timeout");
});
