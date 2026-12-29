/**
 * Command Code: its Provider API as a model provider, with an API-key sign-in, the live model catalog, and
 * `/commandcode-quota` for the account's credits and usage windows.
 *
 * Vendored from `patlux/pi-commandcode-provider` (`src/server/extensions/commandcode/vendor/`): the catalog, its cache,
 * the key, and the account's endpoints. Streaming goes through Pi's own OpenAI Chat Completions, OpenAI Responses, and
 * Anthropic Messages transports, which the catalog chooses for each model; the Responses transport gets its reasoning
 * frames repaired on the way back, and an account the Provider API refuses (the Go plan) is served by Command Code's
 * own `/alpha/generate` endpoint instead, whose client lives beside the rest.
 */
import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import {
    type Api,
    type AssistantMessage,
    type AssistantMessageEvent,
    type AssistantMessageEventStream,
    createAssistantMessageEventStream,
    getCurrentSystemPrompt,
    getCurrentTools,
    type Model,
    type SimpleStreamOptions,
    type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
    registerApiProvider,
    streamSimple as streamNative,
    unregisterApiProviders,
} from "@earendil-works/pi-ai/compat";
import { homedir } from "node:os";
import { join } from "node:path";
import { getConfiguredApiKey, sanitizeApiKey } from "./commandcode/vendor/api-key.ts";
import { calculateCommandCodeCost } from "./commandcode/vendor/generate/cost.ts";
import { createStreamCommandCode } from "./commandcode/vendor/generate/core.ts";
import {
    type CommandCodeTransport,
    createCommandCodeTransportRouter,
} from "./commandcode/vendor/generate/router.ts";
import type {
    AssistantMessageEventStreamLike as GenerateStream,
    ContextLike as GenerateContext,
    StreamOptions as ClientOptions,
} from "./commandcode/vendor/generate/types.ts";
import {
    baseUrlForModel,
    DEFAULT_MODELS_URL,
    DEFAULT_PROVIDER_API_BASE,
    getModelsTimeoutMs,
    inputModalitiesForModel,
    loadCachedCommandCodeModels,
    loadCommandCodeModels,
    MODEL_EFFORTS,
    thinkingMetadataForModel,
    type CommandCodeModel,
} from "./commandcode/vendor/models.ts";
import { MODEL_COSTS, ZERO_MODEL_COST } from "./commandcode/vendor/pricing.ts";
import { formatQuota } from "./commandcode/vendor/quota-format.ts";
import { fetchCommandCodeQuota, redactValue } from "./commandcode/vendor/quota.ts";
import type { CommandCodeQuota, CommandCodeQuotaResult } from "./commandcode/vendor/quota-types.ts";
import { modelWireTraits, repairResponsesPayload } from "./commandcode/vendor/responses-compat.ts";
import { fitImagesToRequest } from "./commandcode/request-images.ts";
import { normalizeResponsesImages } from "./commandcode/response-images.ts";
import { normalizeCommandCodeResponsesResponse } from "./commandcode/vendor/responses-stream.ts";
import {
    type CommandCodeSessionHeaderState,
    withCommandCodeSessionHeaders,
} from "./commandcode/vendor/session-id.ts";
import {
    describeZdr,
    loadZdrSettings,
    resolveZdr,
    saveZdrSetting,
    type ZdrState,
    zdrHeaders,
} from "./commandcode/vendor/zdr.ts";
import type { ExtensionWeb, PocketHost, WebRequest } from "../host.ts";

/** A chat model's config: the union `models` takes narrows to this one by its required `reasoning`. */
type ChatModelConfig = Extract<
    NonNullable<ProviderConfig["models"]>[number],
    { reasoning: boolean }
>;

/** How long one answer of the account's endpoints serves the menu and the sheet. */
const QUOTA_FRESH_MS = 30_000;
/** Command Code's credit check can be briefly unavailable: a 503 that says so is load, not a billing problem. */
const CREDIT_CHECK = /\bcouldn['’]?t verify (?:your|the) credit balance just now\b/i;
/** The wait before the first try again, doubled after each failure, up to the cap. */
const CREDIT_WAIT_FIRST_MS = 1_000;
const CREDIT_WAIT_MAX_MS = 60_000;

/** The longest key the sheet takes: past any Command Code key, short of a paste of something else. */
const MAX_TYPED_KEY = 512;

/** Pi's name for Command Code's own api: one stream that picks each model's wire, and the fallback, per request. */
const COMMAND_CODE_API = "commandcode";

/** The name Pi's api registry keeps these streams under, so a model's `api` is one the host can find on its own. */
const COMMAND_CODE_SOURCE = "pi-pocket-commandcode";

/** The wire a model the catalog no longer lists travels on: the one every non-Claude model serves. */
const DEFAULT_WIRE: CommandCodeModel["api"] = "openai-completions";

/**
 * Each model's real wire, by model id. Models register under `COMMAND_CODE_API`, because Pi only takes an extension's
 * own stream for a model whose api is the provider's: this is what the stream hands Pi's own transport instead.
 */
const wires = new Map<string, CommandCodeModel["api"]>();

/** What the menu's hint and the sheet read: the numbers, for the browser to format. */
interface UsageView {
    at: number;
    remaining: number;
    spent: number;
    pool: number;
    percent: number;
    plan: string | null;
    periodEnd: string | null;
    windows: {
        id: "fiveHour" | "weekly";
        used: number;
        cap: number;
        percent: number;
        resetAt: number | null;
    }[];
    unavailable: string[];
    /** What Command Code calls the key behind these numbers, when it says: the sheet shows it for a typed key. */
    keyName: string | null;
    /** Where the account's last request went: the Provider API, or the Go fallback. */
    transport: CommandCodeTransport;
}

/** Read with no account: the sheet says where the key goes, and nothing failed. */
interface UsageUnconfigured {
    configured: false;
    reason: string;
}

/** The provider's base URL without its provider path: the account's own endpoints sit beside it. */
function accountApiBase(providerApiBase: string): string {
    return providerApiBase.replace(/\/provider\/v1\/?$/, "");
}

/**
 * How each wire differs from Pi's defaults. Chat Completions leaves out the OpenAI extras Command Code does not
 * advertise; Responses keeps Pi's defaults and only mutes what the service lacks; Anthropic keeps its Claude tuning.
 */
function compatForModel(model: CommandCodeModel): ChatModelConfig["compat"] {
    if (model.api === "openai-responses") {
        // Pi's Responses default sends session-id; openai-nosession only sends x-client-request-id,
        // which Command Code does not accept as a session id.
        return {
            supportsDeveloperRole: false,
            supportsLongCacheRetention: false,
        };
    }

    if (model.api === "anthropic-messages") {
        return {
            sendSessionAffinityHeaders: true,
            supportsEagerToolInputStreaming: false,
            supportsLongCacheRetention: false,
            supportsCacheControlOnTools: false,
            ...(model.reasoning ? { forceAdaptiveThinking: true } : {}),
        };
    }

    return {
        sendSessionAffinityHeaders: true,
        supportsStore: false,
        supportsDeveloperRole: false,
        supportsReasoningEffort: MODEL_EFFORTS[model.id] !== undefined,
        maxTokensField: "max_tokens",
    };
}

/**
 * Pi's payload hook with Command Code's repairs on top. Every wire drops the oldest inline images when the request
 * body would pass Command Code's 32 MiB limit (`request-images.ts`). The Responses wire also gets its vendor body
 * repairs: GLM-5.3 and DeepSeek V4.1 Flash refuse Pi's untagged message items, GLM-5.3 and Mistral Large 4 refuse
 * `reasoning.effort: "none"`, and the Provider API refuses inline images that are not PNG or JPEG, so GIF and WebP
 * are converted to JPEG (`response-images.ts`). The caller's own hook runs first, so the repairs see what actually
 * goes out. The Responses fetch does the response side the payload cannot: Command Code's non-standard reasoning
 * frames become canonical, and a model that sends its thinking as plaintext `encrypted_content` gets it as reasoning
 * text before the item completes (`responses-stream.ts`).
 */
function repairedStreamOptions(
    modelId: string,
    wire: CommandCodeModel["api"],
    options: SimpleStreamOptions | undefined,
): SimpleStreamOptions | undefined {
    const caller = options?.onPayload;
    const callerFetch = options?.fetch;

    if (wire !== "openai-responses") {
        return {
            ...options,
            onPayload: async (payload, model) =>
                fitImagesToRequest((await caller?.(payload, model)) ?? payload),
        };
    }

    return {
        ...options,
        onPayload: async (payload, model) =>
            fitImagesToRequest(
                await normalizeResponsesImages(
                    repairResponsesPayload((await caller?.(payload, model)) ?? payload, modelId),
                ),
            ),
        fetch: async (input, init) =>
            normalizeCommandCodeResponsesResponse(
                await (callerFetch ?? globalThis.fetch)(input, init),
                undefined,
                { plaintextReasoningContent: modelWireTraits(modelId).plaintextReasoningContent },
            ),
    };
}

/** The ids whose models are free for now: a `:free` or `-free` id, which shares its name with the paid one. */
const FREE = /(?:^|[:/-])free$/;

/** The catalog's name without the provider's own "(CC)", and marked "(Free)" where the id is. */
function displayName(model: CommandCodeModel): string {
    const name = model.name.replace(/ \(CC\)$/, "");

    return FREE.test(model.id) ? `${name} (Free)` : name;
}

/** One model as Pi's runtime takes it: its wire, limits, image input, thinking levels, and display price. */
function modelConfig(model: CommandCodeModel, apiBase: string): ChatModelConfig {
    const metadata = thinkingMetadataForModel(model.id);
    const cost = MODEL_COSTS[model.id] ?? ZERO_MODEL_COST;

    wires.set(model.id, model.api);

    return {
        id: model.id,
        name: displayName(model),
        api: COMMAND_CODE_API,
        baseUrl: baseUrlForModel(apiBase, model.api),
        reasoning: model.reasoning,
        ...(metadata === undefined ? {} : { thinkingLevelMap: metadata.thinkingLevelMap }),
        input: [...inputModalitiesForModel(model.id)],
        cost: {
            input: cost.input,
            output: cost.output,
            cacheRead: cost.cacheRead,
            cacheWrite: cost.cacheWrite,
            ...(cost.tiers === undefined
                ? {}
                : {
                      tiers: cost.tiers.map((tier) => ({
                          input: tier.input,
                          output: tier.output,
                          cacheRead: tier.cacheRead,
                          cacheWrite: tier.cacheWrite,
                          inputTokensAbove: tier.inputTokensAbove,
                      })),
                  }),
        },
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        compat: compatForModel(model),
    };
}

export default async function createCommandCode(
    host: PocketHost,
    web?: ExtensionWeb,
): Promise<void> {
    // A server whose checkout changed under a running process, or one older than `registerModelProvider`.
    if (web === undefined || typeof host.registerModelProvider !== "function") {
        return;
    }

    const apiBase = process.env.COMMANDCODE_API_BASE ?? DEFAULT_PROVIDER_API_BASE;
    const modelsUrl = process.env.COMMANDCODE_MODELS_URL ?? DEFAULT_MODELS_URL;
    const cachePath =
        process.env.COMMANDCODE_MODELS_CACHE ?? join(host.agentDir, "commandcode-models.json");
    // The zero-data-retention opt-in lives in Pi's settings.json, which `/commandcode-zdr` writes: the environment
    // decides first, then the file, then Pi Pocket's default, which is off.
    const settingsPath = join(host.agentDir, "settings.json");
    let zdr: ZdrState = resolveZdr(await loadZdrSettings(settingsPath));
    // The last catalog this provider fetched: until one is there, the provider offers no models, and
    // Menu → Providers → Refresh models fetches the catalog over the network.
    let catalog: readonly CommandCodeModel[] = await loadCachedCommandCodeModels(cachePath);

    /**
     * Pi's event stream, which the client's narrower protocol describes: the two differ only in how a tool call's
     * arguments are typed, and those are JSON on the wire either way.
     */
    const createStream = (): GenerateStream =>
        createAssistantMessageEventStream() as unknown as GenerateStream;

    /**
     * Command Code's own client for `/alpha/generate`. The Go plan has no Provider API access, so an account on it
     * gets `403 upgrade_required`; this endpoint is what serves that account. Upstream 0.7.12 shipped it and 0.8.0
     * removed it, so the copy under `commandcode/generate/` stays to keep Go working here.
     */
    const generateStream = createStreamCommandCode({
        createStream,
        calculateCost: calculateCommandCodeCost,
        apiBase: accountApiBase(apiBase),
        authPaths: [join(host.agentDir, "auth.json")],
        env: process.env,
        cwd: () => process.cwd(),
        homeDir: homedir,
    });

    /** Pi's transcript as the generate client reads it: the prompt and tools replayed out of the system messages. */
    const generateContext = (context: TranscriptContext): GenerateContext => ({
        messages: context.messages,
        systemPrompt: getCurrentSystemPrompt(context.messages),
        tools: getCurrentTools(context.messages),
    });

    /**
     * The state behind `CommandCode-Session-Id`: Pi Pocket has no session manager to track, and every request
     * carries the conversation's provider session id in `options.sessionId` (summaries and titles too, with
     * `cacheRetention: "none"`). Calls without one get a temporary bootstrap UUID.
     */
    const sessionHeaderState: CommandCodeSessionHeaderState = {};

    /** One request: Pi's transport for the model's wire, and the generate endpoint when the account has no API access. */
    const router = createCommandCodeTransportRouter<Model<Api>, TranscriptContext>({
        createStream,
        streamProvider: (model, context, options) => {
            const wire = wires.get(model.id) ?? DEFAULT_WIRE;
            // Only the Provider API carries `CommandCode-Session-Id`: the `/alpha/generate` fallback gets none.
            const withHeaders = withCommandCodeSessionHeaders(
                options as SimpleStreamOptions | undefined,
                sessionHeaderState,
            );

            return streamNative(
                { ...model, api: wire },
                context,
                repairedStreamOptions(model.id, wire, withHeaders),
            ) as unknown as GenerateStream;
        },
        streamGenerate: (model, context, options) => {
            const caller = options?.onPayload;

            return generateStream(model, generateContext(context), {
                ...options,
                onPayload: async (payload, payloadModel) =>
                    fitImagesToRequest((await caller?.(payload, payloadModel)) ?? payload),
            });
        },
    });

    /**
     * The request after a credit check that was unavailable: Command Code asks again, so this waits and tries it again,
     * longer between tries each time, until it answers or the run is stopped. The wait lives here, in the module, and
     * not in core's limit gate: a failover wait with no end is this provider's own case, and core stays as upstream has
     * it. Nothing before content is shown while it waits, so a failed check looks like one slow request.
     */
    const waitingStream = (
        model: Model<Api>,
        context: TranscriptContext,
        options?: SimpleStreamOptions,
    ): AssistantMessageEventStream => {
        const out = createAssistantMessageEventStream();
        const signal = options?.signal;
        let told = false;
        let tries = 0;

        const wait = (ms: number) =>
            new Promise<void>((resolve) => {
                if (signal?.aborted === true) {
                    resolve();

                    return;
                }

                const done = () => {
                    clearTimeout(timer);
                    signal?.removeEventListener("abort", done);
                    resolve();
                };

                const timer = setTimeout(done, ms);

                signal?.addEventListener("abort", done, { once: true });
            });

        const run = async () => {
            const held: AssistantMessageEvent[] = [];

            for (;;) {
                let flowing = false;
                let sent = false;
                let terminal: AssistantMessage | undefined;

                held.length = 0;

                const stream = router.stream(
                    model,
                    context,
                    options as ClientOptions | undefined,
                ) as unknown as AssistantMessageEventStream;

                for await (const event of stream) {
                    if (event.type === "error") {
                        terminal = event.error;

                        // Before content, a failure is held back: it may be the check that this waits out.
                        if (flowing || terminal.stopReason === "aborted") {
                            sent = true;
                            out.push(event);
                        }
                    } else if (event.type === "done") {
                        terminal = event.message;

                        if (!flowing) {
                            flowing = true;

                            for (const earlier of held.splice(0)) {
                                out.push(earlier);
                            }
                        }

                        out.push(event);
                    } else if (flowing) {
                        out.push(event);
                    } else if (event.partial.content.length === 0) {
                        held.push(event);
                    } else {
                        flowing = true;

                        for (const earlier of held.splice(0)) {
                            out.push(earlier);
                        }

                        out.push(event);
                    }
                }

                terminal ??= await stream.result();

                const again =
                    !flowing &&
                    terminal.stopReason === "error" &&
                    CREDIT_CHECK.test(terminal.errorMessage ?? "");

                if (!again) {
                    if (!flowing && !sent && terminal.stopReason === "error") {
                        out.push({ type: "error", reason: "error", error: terminal });
                    }

                    out.end(terminal);

                    return;
                }

                if (!told) {
                    told = true;
                    host.notice(
                        "info",
                        "Command Code could not check the credit balance just now. Waiting; Stop ends the wait.",
                    );
                }

                await wait(Math.min(CREDIT_WAIT_FIRST_MS * 2 ** tries, CREDIT_WAIT_MAX_MS));
                tries += 1;

                if (signal?.aborted === true) {
                    const stopped: AssistantMessage = {
                        ...terminal,
                        stopReason: "aborted",
                        errorMessage: "Stopped while waiting for Command Code's credit check.",
                    };

                    out.push({ type: "error", reason: "aborted", error: stopped });
                    out.end(stopped);

                    return;
                }
            }
        };

        run().catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            const failed: AssistantMessage = {
                role: "assistant",
                content: [],
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: {
                    input: 0,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 0,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
                stopReason: "error",
                errorMessage: message,
                timestamp: Date.now(),
            };

            out.push({ type: "error", reason: "error", error: failed });
            out.end(failed);
        });

        return out;
    };

    /**
     * One request, as Pi's provider config and api registry take it. The stream is Pi's own, from
     * `createAssistantMessageEventStream`, so the cast puts back the type the client's protocol narrowed.
     */
    const piStream = waitingStream;

    const config: ProviderConfig = {
        name: "Command Code",
        api: COMMAND_CODE_API,
        baseUrl: apiBase,
        // A stored key wins; this lets an owner keep the key in the server's environment instead.
        apiKey: "$COMMAND_CODE_API_KEY",
        streamSimple: (model, context, options) => piStream(model, context, options),
        refreshModels: async (context) => {
            if (!context.allowNetwork) {
                return catalog.map((model) => modelConfig(model, apiBase));
            }

            const loaded = await loadCommandCodeModels({
                url: modelsUrl,
                cachePath,
                timeoutMs: getModelsTimeoutMs(),
                signal: context.signal,
            });

            if (loaded.models.length === 0) {
                throw new Error(loaded.warning ?? "Command Code returned no models.");
            }

            catalog = loaded.models;
            // An account whose plan changed answers the Provider API now, so the next request asks it again:
            // without this, a Go account that upgraded would keep the fallback until it changed keys or restarted.
            router.reset();

            return catalog.map((model) => modelConfig(model, apiBase));
        },
        ...(catalog.length === 0
            ? {}
            : { models: catalog.map((model) => modelConfig(model, apiBase)) }),
    };

    // The zero-data-retention header goes out with the registration, so a change to it registers the provider again:
    // this module's previous registration goes first, so nothing of this one's is left behind when the module is off.
    let registration: (() => void) | undefined;

    const register = () => {
        const requestHeaders = zdrHeaders(zdr);

        registration?.();
        registration = host.registerModelProvider(
            "commandcode",
            requestHeaders === undefined ? config : { ...config, headers: requestHeaders },
        );
    };

    /** Applies the opt-in `/commandcode-zdr` just wrote, and asks for the provider to be registered if it changed. */
    const applyZdr = (state: ZdrState) => {
        const changed = state.enabled !== zdr.enabled;

        zdr = state;

        if (changed) {
            register();
        }
    };

    register();

    web.onDispose(() => registration?.());

    // Pi's api registry knows the api too, so a model whose `api` is Command Code's finds its stream by name.
    registerApiProvider(
        {
            api: COMMAND_CODE_API,
            stream: (model, context, options) =>
                piStream(model, context, options as SimpleStreamOptions | undefined),
            streamSimple: (model, context, options) => piStream(model, context, options),
        },
        COMMAND_CODE_SOURCE,
    );
    web.onDispose(() => unregisterApiProviders(COMMAND_CODE_SOURCE));

    // The account's endpoints cost four requests: the menu's hint and the sheet share one answer for a moment.
    let asked: { at: number; quota: CommandCodeQuota; view: UsageView } | undefined;

    const readQuota = async (fresh = false): Promise<CommandCodeQuotaResult> => {
        if (!fresh && asked !== undefined && Date.now() - asked.at < QUOTA_FRESH_MS) {
            return { ok: true, quota: asked.quota };
        }

        const apiKey = getConfiguredApiKey({ authPaths: [join(host.agentDir, "auth.json")] });

        if (apiKey === undefined) {
            return {
                ok: false,
                error: {
                    kind: "config",
                    message:
                        "Command Code has no API key yet: Menu → Providers → Command Code → API key.",
                },
            };
        }

        // Read for each request, so `/commandcode-zdr` applies to the account reads at once.
        const quotaHeaders = zdrHeaders(zdr);
        const result = await fetchCommandCodeQuota({
            apiKey,
            baseUrl: accountApiBase(apiBase),
            ...(quotaHeaders === undefined ? {} : { extraHeaders: quotaHeaders }),
        });

        if (result.ok) {
            const at = Date.now();

            asked = { at, quota: result.quota, view: usageView(result.quota, at) };
        }

        return result;
    };

    const usageView = (quota: CommandCodeQuota, at: number): UsageView => {
        const remaining = quota.credits?.remainingCredits ?? 0;
        const spent = quota.summary?.totalCost ?? 0;
        const pool = remaining + spent;

        return {
            at,
            remaining,
            spent,
            pool,
            percent: pool > 0 ? Math.round((spent / pool) * 100) : 0,
            plan: quota.subscription?.status ?? null,
            periodEnd: quota.subscription?.currentPeriodEnd ?? null,
            windows: (quota.credits?.windowLimits ?? []).map((limit) => ({
                id: limit.window,
                used: limit.used,
                cap: limit.cap,
                percent: limit.cap > 0 ? Math.round((limit.used / limit.cap) * 100) : 0,
                resetAt: limit.resetAt,
            })),
            unavailable: [...(quota.unavailable ?? [])],
            keyName: quota.account.keyName ?? null,
            transport: router.getTransport(),
        };
    };

    /**
     * The numbers, for this account's stored key or one the owner typed for a single read. A typed key is used here and
     * kept nowhere: its answer is not cached, and it never comes back in the sheet.
     */
    const usageRoute = async (body: {
        fresh?: unknown;
        apiKey?: unknown;
    }): Promise<UsageView | UsageUnconfigured> => {
        if (body.apiKey !== undefined && typeof body.apiKey !== "string") {
            throw web.error(400, "A Command Code API key is text.");
        }

        const typed = typeof body.apiKey === "string" ? sanitizeApiKey(body.apiKey) : "";

        if (body.apiKey !== undefined && typed === "") {
            throw web.error(400, "Enter a Command Code API key to check.");
        }

        if (typed.length > MAX_TYPED_KEY) {
            throw web.error(400, "That is longer than any Command Code API key.");
        }

        let result: CommandCodeQuotaResult;

        if (typed === "") {
            result = await readQuota(body.fresh === true);
        } else {
            // The same header as the account's reads, so zero data retention covers a key the owner typed too.
            const quotaHeaders = zdrHeaders(zdr);

            result = await fetchCommandCodeQuota({
                apiKey: typed,
                baseUrl: accountApiBase(apiBase),
                ...(quotaHeaders === undefined ? {} : { extraHeaders: quotaHeaders }),
            });
        }

        if (!result.ok) {
            // No key yet is not a failure: the sheet says where to add one, and a page load shows no error.
            if (typed === "" && result.error.kind === "config") {
                return { configured: false, reason: redactValue(result.error.message) };
            }

            throw web.error(
                result.error.kind === "config" ? 400 : 502,
                redactValue(result.error.message),
            );
        }

        // `readQuota` stored the view of the answer it gave, cached or new; the transport is the one now.
        const view = typed === "" ? asked!.view : usageView(result.quota, Date.now());

        return { ...view, transport: router.getTransport() };
    };

    // The owner's alone: the menu row, its sheet, and this route are not there for anyone else.
    web.route("GET", "usage", () => usageRoute({}), { access: "owner" });
    web.route("POST", "usage", (request: WebRequest) => usageRoute(request.body), {
        access: "owner",
    });
    web.client("commandcode", { access: "owner" });

    // The owner's alone: the card goes to the session it was typed in, so the account's login (an email) stays out.
    web.command("commandcode-quota", {
        description: "Show Command Code usage, credits, and limits",
        scope: "global",
        handler: async () => {
            const result = await readQuota();

            if (!result.ok) {
                return {
                    type: "toast",
                    level: result.error.kind === "config" ? "warning" : "error",
                    message: redactValue(result.error.message),
                };
            }

            return {
                type: "card",
                output: formatQuota(
                    {
                        ...result.quota,
                        account: {
                            ...result.quota.account,
                            login: result.quota.account.keyName ?? "Command Code",
                        },
                    },
                    { transport: router.getTransport() },
                ),
            };
        },
    });

    // The owner's alone: zero-data retention is a setting of the machine, which every session's requests share.
    web.command("commandcode-zdr", {
        description: "Show or set Command Code zero data retention",
        args: "on | off",
        scope: "global",
        handler: async (args) => {
            const choice = args.trim();

            if (choice === "") {
                return {
                    type: "toast",
                    level: "info",
                    message: `Command Code zero data retention: ${describeZdr(zdr)}. Use /commandcode-zdr on or off.`,
                };
            }

            if (choice !== "on" && choice !== "off") {
                return {
                    type: "toast",
                    level: "warning",
                    message: "Usage: /commandcode-zdr on|off",
                };
            }

            // The environment wins at resolution time, so refuse instead of writing a setting that would not apply.
            if (zdr.source === "env") {
                return {
                    type: "toast",
                    level: "warning",
                    message: `Zero data retention is set by ${zdr.envVar ?? "the environment"}. Unset it to change it here.`,
                };
            }

            try {
                applyZdr(resolveZdr(await saveZdrSetting(settingsPath, choice === "on")));
            } catch (error) {
                return {
                    type: "toast",
                    level: "error",
                    message: redactValue(
                        error instanceof Error ? error.message : "Could not save settings.json",
                    ),
                };
            }

            return {
                type: "toast",
                level: "info",
                message: `Command Code zero data retention is ${describeZdr(zdr)}.`,
            };
        },
    });
}
