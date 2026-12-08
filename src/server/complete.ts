/**
 * One chat-model call outside any session (`host.complete`): a short question that a module needs answered in words,
 * such as whether work is finished. The call runs through Pi's model runtime with the owner's stored provider sign-ins
 * and keys, exactly as a session's own model calls do. It has no tools, no session history, and it never wakes a
 * session: the caller gives one prompt, and gets one answer.
 */
import type {
    Api,
    AssistantMessage,
    Model,
    ModelsSimpleStreamOptions,
    Usage,
} from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { findModel } from "./models.ts";

/** The default cap on one answer: a question that needs more words than this asks the wrong thing. */
export const COMPLETE_DEFAULT_MAX_TOKENS = 4_096;
/** The default time one call may take, sign-in checks and the request included. */
export const COMPLETE_DEFAULT_TIMEOUT_MS = 120_000;

/** What `host.complete` takes: the model to ask, what to ask it, and the small limits of a one-off call. */
export interface CompleteRequest {
    /** The chat model, `provider/modelId`; the id may hold more slashes. */
    model: string;
    /** What the model reads: one prompt, and optionally a system prompt to set its place. */
    prompt: string;
    system?: string;
    /** The most tokens the answer may take, 1 to 32,768. Defaults to 4,096. */
    maxTokens?: number;
    /** How long the whole call may take, 1,000 to 600,000 ms. Defaults to 120,000. */
    timeoutMs?: number;
}

/** What `host.complete` gives back: the answer's words, and what the call used. */
export interface CompleteResult {
    /** The answer's text: each text block, in order, with no other blocks. Empty when the model wrote none. */
    text: string;
    /** Why the model stopped (`pending` cannot come back from a finished call). `length` means it was cut. */
    stopReason: "stop" | "length" | "toolUse" | "error" | "aborted";
    /** The provider's own reason, when it gave one. */
    rawStopReason?: string;
    /** The provider's error, when `stopReason` is `error`. */
    errorMessage?: string;
    model: { provider: string; modelId: string };
    /** The tokens the call used, as the provider counted them. */
    usage: Usage;
}

/** The text of an answer: its text blocks joined, without thinking, tool calls, or images. */
function textOf(message: AssistantMessage): string {
    return message.content
        .filter((block) => block.type === "text")
        .map((block) => (block as { text: string }).text)
        .join("");
}

function whole(value: unknown, min: number, max: number, name: string, fallback: number): number {
    if (value === undefined) {
        return fallback;
    }

    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
        throw new Error(`host.complete: ${name} is a whole number from ${min} to ${max}.`);
    }

    return value;
}

/** Throws when the request is not one a call can use, so a mistake fails here and not as a provider error. */
function checkRequest(request: CompleteRequest): void {
    if (typeof request.model !== "string" || request.model.trim() === "") {
        throw new Error('host.complete: model is a chat model as "provider/modelId".');
    }

    if (typeof request.prompt !== "string" || request.prompt.trim() === "") {
        throw new Error("host.complete: prompt is the question, and it cannot be empty.");
    }

    if (request.system !== undefined && typeof request.system !== "string") {
        throw new Error("host.complete: system is a string when it is given.");
    }

    whole(request.maxTokens, 1, 32_768, "maxTokens", COMPLETE_DEFAULT_MAX_TOKENS);
    whole(request.timeoutMs, 1_000, 600_000, "timeoutMs", COMPLETE_DEFAULT_TIMEOUT_MS);
}

/** The chat model `spec` names, or an error that says what to do. A classifier or image model is refused. */
function chatModelOf(models: ModelRuntime, spec: string): Model<Api> {
    const found = findModel(models, spec.trim());

    if (found === undefined) {
        throw new Error(
            `host.complete: no model "${spec}" is known here. Name a chat model as "provider/modelId".`,
        );
    }

    if (models.getModelOfType("chat", found.provider, found.id) === undefined) {
        throw new Error(
            `host.complete: "${spec}" is not a chat model. Name one, as the Providers sheet lists it.`,
        );
    }

    return found;
}

/**
 * One chat-model call: `request.prompt` in, the answer's words out. It throws when the model is not a chat model
 * here, when its provider has no stored sign-in or key, when the call fails, or when it runs past its time.
 */
export async function completeThrough(
    models: ModelRuntime,
    request: CompleteRequest,
    signal?: AbortSignal,
): Promise<CompleteResult> {
    checkRequest(request);

    const model = chatModelOf(models, request.model);

    if (!models.hasConfiguredAuth(model.provider)) {
        throw new Error(
            `host.complete: no sign-in or key is stored for ${model.provider}, the provider of "${request.model}". Sign in to it in Menu → Providers first.`,
        );
    }

    const timeoutMs = request.timeoutMs ?? COMPLETE_DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    const timer = setTimeout(
        () =>
            controller.abort(new Error(`host.complete: no answer within ${String(timeoutMs)} ms.`)),
        timeoutMs,
    );

    signal?.addEventListener("abort", abort, { once: true });

    try {
        const options: ModelsSimpleStreamOptions = {
            maxTokens: request.maxTokens ?? COMPLETE_DEFAULT_MAX_TOKENS,
            signal: controller.signal,
        };
        const answer = await models.completeSimple(
            model,
            {
                systemPrompt: request.system,
                messages: [{ role: "user", content: request.prompt, timestamp: Date.now() }],
                tools: [],
            },
            options,
        );

        return {
            text: textOf(answer),
            stopReason: answer.stopReason as CompleteResult["stopReason"],
            ...(answer.rawStopReason === undefined ? {} : { rawStopReason: answer.rawStopReason }),
            ...(answer.errorMessage === undefined ? {} : { errorMessage: answer.errorMessage }),
            model: { provider: model.provider, modelId: model.id },
            usage: answer.usage,
        };
    } catch (error) {
        if (controller.signal.aborted && !signal?.aborted) {
            throw new Error(
                `host.complete: no answer from ${model.provider}/${model.id} within ${String(timeoutMs)} ms.`,
            );
        }

        throw error;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
    }
}
