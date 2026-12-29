// The Command Code provider (`extensions/commandcode.ts`): its catalog, each model's wire, and its API key.
import { type App, cleanUp, newSession, openApp, owner, root, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createHandler } from "../src/server/http.ts";

const agentDir = process.env.PI_CODING_AGENT_DIR as string;
const cachePath = join(agentDir, "commandcode-models.json");
const dataDir = join(root, "data-commandcode");

/** A catalog as the provider caches it: Claude on its own wire, and two models that answer on Responses. */
const CACHED = {
    version: 2,
    models: [
        {
            id: "claude-sonnet-5-5",
            name: "Claude Sonnet 5.5 (CC)",
            api: "anthropic-messages",
            reasoning: true,
            contextWindow: 1_000_000,
            maxTokens: 65_536,
        },
        {
            id: "gpt-5.6-sol",
            name: "GPT-5.6 Sol (CC)",
            api: "openai-responses",
            reasoning: true,
            contextWindow: 1_050_000,
            maxTokens: 65_536,
        },
        {
            id: "deepseek/deepseek-v4.1-flash",
            name: "DeepSeek V4.1 Flash (latest) (CC)",
            api: "openai-completions",
            reasoning: true,
            contextWindow: 1_000_000,
            maxTokens: 65_536,
        },
        {
            id: "minimax/minimax-m3.1-flash:free",
            name: "MiniMax M3.1 Flash (CC)",
            api: "openai-responses",
            reasoning: true,
            contextWindow: 1_000_000,
            maxTokens: 65_536,
        },
        {
            id: "zai-org/GLM-5.3",
            name: "GLM-5.3 (CC)",
            api: "openai-responses",
            reasoning: true,
            contextWindow: 200_000,
            maxTokens: 65_536,
        },
    ],
};

/** A catalog the live endpoint would answer with: one new model, and no Claude. */
const LIVE = {
    object: "list",
    data: [
        {
            id: "gpt-6-luna",
            name: "GPT-6 Luna",
            context_length: 400_000,
            supported_endpoints: ["/responses"],
        },
        {
            id: "claude-opus-5",
            name: "Claude Opus 5",
            context_length: 200_000,
            supported_endpoints: [],
        },
    ],
};

/** Whether the account is on the Go plan: the Provider API refuses it, and `/alpha/generate` serves it instead. */
let goPlan = false;

/** An OpenAI Chat Completions stream, as the Provider API sends one: a chunk with the text, then the finish. */
function providerStream(text: string): string {
    const chunk = (delta: unknown, finish: string | null, usage?: unknown): string =>
        `data: ${JSON.stringify({
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            created: 0,
            model: "deepseek/deepseek-v4.1-flash",
            choices: [{ index: 0, delta, finish_reason: finish }],
            ...(usage === undefined ? {} : { usage }),
        })}\n\n`;

    return (
        chunk({ role: "assistant", content: text }, null) +
        chunk({}, "stop", { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }) +
        "data: [DONE]\n\n"
    );
}

/** Whether the Responses endpoint answers with a stream instead of refusing the body. */
let responsesStream = false;
/** How many requests the Provider API answers with "could not check the credit balance just now" before the stream. */
let creditChecks = 0;
/** The plaintext reasoning a Responses stream carries on its completed reasoning item. */
const GLM_TEXT = "Three r's in strawberry.";

/** A Responses stream as GLM-5.3 sends one: its thinking only on the completed reasoning item. */
function reasoningStream(): string {
    const item = {
        id: "rs_glm",
        type: "reasoning",
        summary: [] as unknown[],
        encrypted_content: GLM_TEXT,
    };
    const frame = (event: unknown): string => `data: ${JSON.stringify(event)}\n\n`;

    return (
        frame({
            type: "response.output_item.added",
            output_index: 0,
            item: { ...item, encrypted_content: undefined },
        }) +
        frame({ type: "response.output_item.done", output_index: 0, item }) +
        frame({
            type: "response.completed",
            response: {
                id: "resp_glm",
                status: "completed",
                output: [item],
                usage: {
                    input_tokens: 3,
                    output_tokens: 2,
                    total_tokens: 5,
                },
            },
        })
    );
}

/** An Anthropic Messages stream, as the Provider API sends one: one text block, then the finish. */
function anthropicStream(text: string): string {
    const frame = (event: { type: string; [key: string]: unknown }): string =>
        `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

    return (
        frame({
            type: "message_start",
            message: {
                id: "msg_1",
                type: "message",
                role: "assistant",
                model: "claude-sonnet-5-5",
                content: [],
                stop_reason: null,
                usage: { input_tokens: 3, output_tokens: 0 },
            },
        }) +
        frame({
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
        }) +
        frame({
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text },
        }) +
        frame({ type: "content_block_stop", index: 0 }) +
        frame({
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 2 },
        }) +
        frame({ type: "message_stop" })
    );
}

/** Command Code's own generate stream: its events, one `data:` line each. */
function generateStream(text: string): string {
    return [
        { type: "text-delta", text },
        { type: "finish", finishReason: "stop", totalUsage: { inputTokens: 3, outputTokens: 2 } },
    ]
        .map((event) => `data: ${JSON.stringify(event)}\n\n`)
        .join("");
}

/** The account endpoints' answers, and the key each request carried. */
const ACCOUNT: Record<string, unknown> = {
    "/alpha/whoami": {
        success: true,
        user: { id: "u1", name: "A person", email: "person@example.com", userName: "person" },
        org: null,
    },
    "/alpha/billing/credits": {
        credits: { monthlyCredits: 10, purchasedCredits: 0, freeCredits: 0 },
        windowLimits: {
            fiveHour: { used: 2, cap: 8, resetAt: Date.now() + 3_600_000 },
            weekly: { used: 12, cap: 40, resetAt: Date.now() + 86_400_000 },
        },
    },
    "/alpha/billing/subscriptions": {
        success: true,
        data: {
            status: "active",
            currentPeriodStart: "2026-10-01T00:00:00.000Z",
            currentPeriodEnd: "2026-11-01T00:00:00.000Z",
        },
    },
    "/alpha/usage/summary": {
        totalCount: 42,
        totalCost: 1.5,
        totalTokens: 1000,
        periodStart: "2026-10-01T00:00:00.000Z",
    },
};
const calls: {
    path: string;
    authorization: string | undefined;
    zdr: string | undefined;
    sessionId: string | undefined;
}[] = [];
/** The bodies the Provider API's Responses endpoint received: the wire repairs are read from them. */
const responses: string[] = [];
/** The body of the latest request any endpoint received. */
let lastRequestBody = "";
/** Whether the account's endpoints refuse the key, as an expired one does. */
let accountFails = false;

function readRequestBody(request: IncomingMessage): Promise<string> {
    return new Promise((resolve) => {
        let body = "";

        request.setEncoding("utf8");
        request.on("data", (chunk: string) => {
            body += chunk;
        });
        request.on("end", () => resolve(body));
    });
}

let app: App;
let server: Server;
let endpoint: string;
let origin: string;
let http: Server;
let base: string;
let guestToken: string;

before(async () => {
    // The owner signed in before: Pi keeps the credential, and the provider's last catalog sits beside it.
    writeFileSync(
        join(agentDir, "auth.json"),
        JSON.stringify({ commandcode: { type: "api_key", key: "user_test" } }),
    );
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(cachePath, JSON.stringify(CACHED));

    server = createServer(async (request, response) => {
        const path = new URL(request.url ?? "/", "http://commandcode.test").pathname;

        calls.push({
            path,
            authorization: request.headers.authorization,
            zdr: request.headers["x-cmd-zdr"]?.toString(),
            sessionId: request.headers["commandcode-session-id"]?.toString(),
        });

        const body = await readRequestBody(request);

        lastRequestBody = body;

        if (accountFails && path.startsWith("/alpha/")) {
            response.writeHead(401, { "content-type": "application/json" });
            response.end(JSON.stringify({ message: "bad key" }));

            return;
        }

        // The generate endpoint serves an account the Provider API refuses, as it does on the Go plan.
        if (path === "/alpha/generate") {
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.end(generateStream("from generate"));

            return;
        }

        if (goPlan && path.startsWith("/provider/")) {
            response.writeHead(403, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: { code: "upgrade_required" } }));

            return;
        }

        if (path === "/provider/v1/chat/completions") {
            if (creditChecks > 0) {
                creditChecks -= 1;
                response.writeHead(503, { "content-type": "application/json" });
                response.end(
                    JSON.stringify({
                        message:
                            "Couldn't verify your credit balance just now — please try again in a moment.",
                        type: "overloaded_error",
                        code: "INTERNAL_SERVER_ERROR",
                    }),
                );

                return;
            }

            response.writeHead(200, { "content-type": "text/event-stream" });
            response.end(providerStream("from provider"));

            return;
        }

        if (path === "/provider/v1/messages") {
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.end(anthropicStream("from messages"));

            return;
        }

        // The Responses endpoint keeps the body and refuses it, so a test can read what Pi sent; when the account says
        // so, it instead streams the reasoning item GLM-5.3 sends.
        if (path === "/provider/v1/responses") {
            responses.push(body);

            if (responsesStream) {
                response.writeHead(200, { "content-type": "text/event-stream" });
                response.end(reasoningStream());

                return;
            }

            response.writeHead(400, { "content-type": "application/json" });
            response.end(
                JSON.stringify({
                    error: { message: "refused on purpose", type: "invalid_request_error" },
                }),
            );

            return;
        }

        // A key the usage sheet was handed gets numbers of its own, so a test can tell it from this account's.
        const anotherKey = request.headers.authorization === "Bearer user_someone_else";

        response.writeHead(200, { "content-type": "application/json" });
        response.end(
            JSON.stringify(
                anotherKey && path === "/alpha/billing/credits"
                    ? {
                          credits: { monthlyCredits: 3, purchasedCredits: 0, freeCredits: 0 },
                          windowLimits: { fiveHour: { used: 1, cap: 2 } },
                      }
                    : (ACCOUNT[path] ?? LIVE),
            ),
        );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();

    origin = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;

    endpoint = `${origin}/provider/v1/models`;
    process.env.COMMANDCODE_MODELS_CACHE = cachePath;
    process.env.COMMANDCODE_MODELS_URL = endpoint;
    process.env.COMMANDCODE_API_BASE = `${origin}/provider/v1`;
    app = await openApp(scriptedModel(), dataDir);
    guestToken = app.config.addUser("Gale", "guest").token;

    http = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
});

after(async () => {
    http?.closeAllConnections();
    http?.close();
    await app?.close();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    delete process.env.COMMANDCODE_MODELS_CACHE;
    delete process.env.COMMANDCODE_MODELS_URL;
    delete process.env.COMMANDCODE_API_BASE;
    cleanUp();
});

test("the cached catalog is registered on the provider's one stream, with its API key and price", () => {
    const provider = app.models.getProvider("commandcode");

    assert.ok(provider, "the provider is registered while the module is on");
    assert.equal(provider.name, "Command Code");
    assert.ok(provider.auth.apiKey, "the API key is the one way in");
    assert.equal(provider.auth.oauth, undefined, "and there is no sign-in beside it");
    assert.equal(
        app.models.getProviderAuthStatus("commandcode").configured,
        true,
        "the stored key counts",
    );

    const claude = app.models.getModel("commandcode", "claude-sonnet-5-5");

    // Every model carries the provider's own api: one stream picks the model's wire, and the generate fallback, itself.
    assert.equal(claude?.api, "commandcode");
    assert.ok(getApiProvider("commandcode"), "Pi's api registry knows that api by name");
    assert.equal(
        claude?.name,
        "Claude Sonnet 5.5",
        "the catalog's (CC) goes: the provider says it",
    );
    assert.equal(claude?.baseUrl, `${origin}/provider`, "Pi adds /v1/messages");
    assert.deepEqual(claude?.input, ["text", "image"]);
    assert.ok((claude?.thinkingLevelMap ?? {}) !== undefined);
    assert.equal(
        (claude?.compat as { sendSessionAffinityHeaders?: boolean })?.sendSessionAffinityHeaders,
        true,
        "Messages sends Pi's session-affinity header",
    );

    const sol = app.models.getModel("commandcode", "gpt-5.6-sol");

    assert.equal(sol?.api, "commandcode");
    assert.equal(sol?.baseUrl, `${origin}/provider/v1`);
    assert.equal(
        (sol?.compat as { supportsDeveloperRole?: boolean })?.supportsDeveloperRole,
        false,
    );
    assert.equal(
        (sol?.compat as { sessionAffinityFormat?: string })?.sessionAffinityFormat,
        undefined,
        "Responses keeps Pi's default session-id header",
    );
    assert.equal(sol?.cost.input, 5, "the provider's table prices it");
    assert.equal(sol?.cost.tiers?.[0]?.inputTokensAbove, 272_000, "and its long-prompt tier");

    assert.equal(
        app.models.getModel("commandcode", "minimax/minimax-m3.1-flash:free")?.name,
        "MiniMax M3.1 Flash (Free)",
        "a free model says so: its paid twin has the same name",
    );

    const flash = app.models.getModel("commandcode", "deepseek/deepseek-v4.1-flash");

    assert.equal(flash?.api, "commandcode");
    assert.equal(
        (flash?.compat as { supportsReasoningEffort?: boolean })?.supportsReasoningEffort,
        true,
    );
    assert.equal(
        (flash?.compat as { sendSessionAffinityHeaders?: boolean })?.sendSessionAffinityHeaders,
        true,
        "Chat Completions sends Pi's session-affinity header",
    );
    assert.ok((flash?.cost.input ?? 0) > 0);
});

/** The text a model call streams back with the options given, read from Pi's own runtime. */
async function streamWith(
    model: NonNullable<ReturnType<App["models"]["getModel"]>>,
    options: Parameters<App["models"]["streamSimple"]>[2],
): Promise<string> {
    const context = {
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    };
    const stream = app.models.streamSimple(model, context as never, options);
    let text = "";

    for await (const event of stream) {
        if (event.type === "text_delta") {
            text += event.delta;
        }
    }

    return text;
}

/** The text a model call streams back, with a fresh conversation id. */
async function streamText(
    model: NonNullable<ReturnType<App["models"]["getModel"]>>,
): Promise<string> {
    return streamWith(model, { sessionId: crypto.randomUUID() });
}

test("a 503 that could not check the credit balance waits, then asks the same request again", async () => {
    const model = app.models.getModel("commandcode", "deepseek/deepseek-v4.1-flash");

    assert.ok(model);

    // The gate would have given up on a backoff after its tries; the module holds the failure and retries it itself.
    creditChecks = 1;

    const text = await streamText(model);

    assert.equal(text, "from provider");
    assert.equal(creditChecks, 0);
});

test("a Responses call to GLM-5.3 carries message types and no inert reasoning", async () => {
    const model = app.models.getModel("commandcode", "zai-org/GLM-5.3");

    assert.ok(model, "the cached catalog lists it");
    responses.length = 0;

    const stream = app.models.streamSimple(
        model,
        {
            systemPrompt: "Be terse.",
            messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        } as never,
        { sessionId: crypto.randomUUID() },
    );

    // The endpoint refuses the request on purpose: the body is what this test reads.
    for await (const _event of stream) {
        // Nothing to read here.
    }

    assert.equal(responses.length, 1, "one request went to the Responses endpoint");
    assert.equal(calls.at(-1)?.zdr, undefined, "zero data retention is off by default");

    const body = JSON.parse(responses[0] ?? "{}") as {
        input?: { type?: string; role?: string }[];
        reasoning?: unknown;
    };

    assert.equal(body.reasoning, undefined, "GLM-5.3 refuses reasoning.effort none");
    assert.ok(
        Array.isArray(body.input) && body.input.length > 0,
        "the request carries its input items",
    );
    assert.ok(
        body.input.every((item) => item.type === "message"),
        "every item that carries a role says it is a message",
    );
    assert.ok(
        body.input.some((item) => item.role === "user"),
        "and the user turn is still there",
    );
});

test("a Responses request converts GIF and WebP images before sending", async () => {
    const model = app.models.getModel("commandcode", "gpt-5.6-sol");

    assert.ok(model, "the cached catalog lists it");
    responses.length = 0;

    const webp = "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";
    const gif = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
    const stream = app.models.streamSimple(
        model,
        {
            messages: [
                {
                    role: "user",
                    content: [
                        { type: "text", text: "look" },
                        { type: "image", mimeType: "image/webp", data: webp },
                        { type: "image", mimeType: "image/gif", data: gif },
                    ],
                },
            ],
        } as never,
        { sessionId: crypto.randomUUID() },
    );

    // The endpoint refuses the request on purpose: the body is what this test reads.
    for await (const _event of stream) {
        // Nothing to read here.
    }

    assert.equal(responses.length, 1, "one request went to the Responses endpoint");

    const body = responses[0] ?? "";
    const types = [...body.matchAll(/data:(image\/[a-z]+);base64,/g)].map((match) => match[1]);

    assert.ok(types.length >= 2, "both images are in the request");
    assert.ok(
        types.every((type) => type === "image/png" || type === "image/jpeg"),
        `every image sent is PNG or JPEG: ${types.join(", ")}`,
    );
});

test("every Provider API wire drops the oldest images to stay under the request size limit", async () => {
    const big = "A".repeat(4_500_000);
    const context = {
        messages: Array.from({ length: 7 }, (_, index) => ({
            role: "user",
            content: [
                { type: "text", text: `image ${String(index + 1)}` },
                { type: "image", mimeType: "image/png", data: big },
            ],
        })),
    };
    const models = [
        app.models.getModel("commandcode", "deepseek/deepseek-v4.1-flash"),
        app.models.getModel("commandcode", "gpt-5.6-sol"),
        app.models.getModel("commandcode", "claude-sonnet-5-5"),
    ];

    try {
        for (const model of models) {
            assert.ok(model, "the cached catalog lists all three wires");
            responses.length = 0;
            lastRequestBody = "";

            const stream = app.models.streamSimple(model, context as never, {
                sessionId: crypto.randomUUID(),
            });

            for await (const _event of stream) {
                // The request body is what this test reads.
            }

            const sent = lastRequestBody;

            assert.ok(sent.length > 0, `${model.id} sent a request`);
            assert.ok(
                Buffer.byteLength(sent, "utf8") <= 30 * 1024 * 1024,
                `${model.id} stayed under the request budget`,
            );
            assert.equal(
                sent.split(big).length - 1,
                6,
                `${model.id} dropped the oldest image and kept the other six`,
            );
            assert.equal(
                (sent.match(/Earlier image omitted/g) ?? []).length,
                1,
                `${model.id} replaced the dropped image with a text note`,
            );
        }
    } finally {
        lastRequestBody = "";
        responses.length = 0;
    }
});

test("GLM-5.3's plaintext reasoning arrives as thinking through the stream repair", async () => {
    const model = app.models.getModel("commandcode", "zai-org/GLM-5.3");

    assert.ok(model, "the cached catalog lists it");
    responses.length = 0;
    responsesStream = true;

    try {
        const stream = app.models.streamSimple(
            model,
            { messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] } as never,
            { sessionId: crypto.randomUUID() },
        );
        let thinking = "";

        for await (const event of stream) {
            if (event.type === "thinking_delta") {
                thinking += event.delta;
            }
        }

        assert.equal(thinking, GLM_TEXT, "the item's plaintext content is shown as thinking");
        assert.equal(responses.length, 1, "one request went to the Responses endpoint");
    } finally {
        responsesStream = false;
    }
});

test("every wire sends CommandCode-Session-Id, and compaction keeps the conversation's id", async () => {
    const chat = app.models.getModel("commandcode", "deepseek/deepseek-v4.1-flash");
    const claude = app.models.getModel("commandcode", "claude-sonnet-5-5");
    const glm = app.models.getModel("commandcode", "zai-org/GLM-5.3");

    assert.ok(chat && claude && glm, "the cached catalog lists all three wires");

    const sessionId = `conversation-${crypto.randomUUID()}`;

    responsesStream = true;

    try {
        assert.equal(await streamWith(chat, { sessionId }), "from provider");
        assert.equal(calls.at(-1)?.path, "/provider/v1/chat/completions");
        assert.equal(calls.at(-1)?.sessionId, sessionId, "Chat Completions carries the header");

        assert.equal(await streamWith(claude, { sessionId }), "from messages");
        assert.equal(calls.at(-1)?.path, "/provider/v1/messages");
        assert.equal(calls.at(-1)?.sessionId, sessionId, "Messages carries the header");

        await streamWith(glm, { sessionId });
        assert.equal(calls.at(-1)?.path, "/provider/v1/responses");
        assert.equal(calls.at(-1)?.sessionId, sessionId, "Responses carries the header");
    } finally {
        responsesStream = false;
    }

    // A summary or title with cacheRetention none keeps the conversation's id, not a fresh one.
    assert.equal(await streamWith(chat, { sessionId, cacheRetention: "none" }), "from provider");
    assert.equal(calls.at(-1)?.sessionId, sessionId, "compaction keeps the same header");
    assert.equal(await streamWith(claude, { sessionId, cacheRetention: "none" }), "from messages");
    assert.equal(calls.at(-1)?.sessionId, sessionId, "Messages compaction keeps it too");
});

test("a sessionless call gets one temporary id, and an existing header stays", async () => {
    const model = app.models.getModel("commandcode", "deepseek/deepseek-v4.1-flash");

    assert.ok(model);
    assert.equal(await streamWith(model, {}), "from provider");

    const temporary = calls.at(-1)?.sessionId;

    assert.match(
        temporary ?? "",
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
        "a sessionless call gets a UUID",
    );
    assert.equal(await streamWith(model, {}), "from provider");
    assert.equal(calls.at(-1)?.sessionId, temporary, "the bootstrap id is reused");

    assert.equal(
        await streamWith(model, {
            sessionId: "conversation-id",
            headers: { "CommandCode-Session-Id": "caller-chosen" },
        }),
        "from provider",
    );
    assert.equal(calls.at(-1)?.sessionId, "caller-chosen", "the caller's header is not overridden");

    // The api-registry path sibling extensions use carries the header too.
    const api = getApiProvider("commandcode");

    assert.ok(api, "Pi's api registry knows the api");

    const context = { messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] };

    for await (const _event of api.streamSimple(model as never, context as never, {
        apiKey: "user_test",
        sessionId: "api-registry-session",
    })) {
        // The request and its header are what this test reads.
    }

    assert.equal(calls.at(-1)?.path, "/provider/v1/chat/completions");
    assert.equal(calls.at(-1)?.sessionId, "api-registry-session");
});

test("a call streams through Pi's own transport, and the Go plan falls back to the generate endpoint", async () => {
    const model = app.models.getModel("commandcode", "deepseek/deepseek-v4.1-flash");

    assert.ok(model);
    assert.equal(
        await streamWith(model, { sessionId: "entitled-session" }),
        "from provider",
        "an entitled account uses the Provider API",
    );

    // The same key, on a plan without API access: Command Code refuses it, and its own endpoint answers.
    goPlan = true;

    const fallbackSession = "go-plan-session";

    assert.equal(await streamWith(model, { sessionId: fallbackSession }), "from generate");
    assert.ok(
        calls.some((call) => call.path === "/alpha/generate"),
        "the request went to the generate endpoint",
    );
    assert.equal(
        calls.filter((call) => call.path === "/provider/v1/chat/completions").at(-1)?.sessionId,
        fallbackSession,
        "the refused Provider API attempt carried the session header",
    );
    assert.ok(
        calls
            .filter((call) => call.path === "/alpha/generate")
            .every((call) => call.sessionId === undefined),
        "the /alpha/generate fallback gets no session header",
    );

    const usage = await call(app.config.ownerToken, "/api/x/commandcode/usage");

    assert.equal(
        (usage.data as { transport?: string }).transport,
        "generate",
        "the sheet says where the account's requests go",
    );
    goPlan = false;
});

test("a refresh replaces the catalog from the endpoint, and writes it to the cache", async () => {
    const result = await app.providers.modelRefresh.refresh();

    assert.deepEqual(result.errors, [], "nothing failed");
    assert.ok(app.models.getModel("commandcode", "gpt-6-luna"), "the new model is there");
    assert.equal(
        app.models.getModel("commandcode", "claude-sonnet-5-5"),
        undefined,
        "the old one is gone",
    );
    assert.equal(app.models.getModel("commandcode", "gpt-6-luna")?.api, "commandcode");
    assert.equal(app.models.getModel("commandcode", "claude-opus-5")?.api, "commandcode");

    assert.equal(
        (await call(app.config.ownerToken, "/api/x/commandcode/usage")).data.transport,
        "unknown",
        "a refresh makes the next request ask the Provider API again",
    );

    const cached = JSON.parse(await (await import("node:fs/promises")).readFile(cachePath, "utf8"));

    assert.deepEqual(cached.models.map((model: { id: string }) => model.id).sort(), [
        "claude-opus-5",
        "gpt-6-luna",
    ]);
});

test("/commandcode-quota shows the account's credits, and never its login", async () => {
    const id = await newSession(app);
    const command = app.webs.commands().find((each) => each.name === "commandcode-quota");

    assert.ok(command, "the module adds the command");
    assert.equal(command.scope, "global", "the owner's alone");

    const receipt = await app.extensionCommands.run(id, owner(app), {
        commandId: command.id,
        args: "",
        requestId: crypto.randomUUID(),
    });

    assert.equal(receipt.status, "done");
    assert.equal(receipt.type, "card");

    const output = String((receipt as { output?: string }).output);

    assert.match(output, /Credits/);
    assert.match(output, /5-hour/);
    assert.match(output, /Usage windows/);
    assert.match(output, /Requests/, "the card says where the requests go");
    assert.ok(!output.includes("person@example.com"), "the account's login stays out of the card");
    assert.ok(
        calls.some(
            (call) =>
                call.path === "/alpha/billing/credits" && call.authorization === "Bearer user_test",
        ),
        "the stored key went to the account endpoints",
    );
});

test("/commandcode-zdr turns zero data retention on and off, and Pi's settings keep it", async () => {
    const id = await newSession(app);
    const command = app.webs.commands().find((each) => each.name === "commandcode-zdr");

    assert.ok(command, "the module adds the command");
    assert.equal(command.scope, "global", "the owner's alone");

    const run = (args: string) =>
        app.extensionCommands.run(id, owner(app), {
            commandId: command.id,
            args,
            requestId: crypto.randomUUID(),
        });
    const toast = (receipt: object) => String((receipt as { message?: string }).message ?? "");

    assert.match(toast(await run("")), /off \(default\)/, "off until someone asks");
    assert.match(toast(await run("sideways")), /Usage/, "only on or off");

    assert.match(toast(await run("on")), /on \(settings\.json commandcode\.enableZDR\)/);
    assert.deepEqual(
        JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")),
        { commandcode: { enableZDR: true } },
        "the choice is Pi's own setting, for the next start too",
    );

    // The header goes out with the registration: the next request carries it, and so do the account's routes.
    await streamText(app.models.getModel("commandcode", "deepseek/deepseek-v4.1-flash")!);
    assert.equal(calls.at(-1)?.zdr, "1", "the header goes out once it is on");

    assert.match(toast(await run("off")), /off \(settings\.json commandcode\.enableZDR\)/);
    await streamText(app.models.getModel("commandcode", "deepseek/deepseek-v4.1-flash")!);
    assert.equal(calls.at(-1)?.zdr, undefined, "no header once it is off");

    // What this test wrote stays out of the other tests' way.
    rmSync(join(agentDir, "settings.json"), { force: true });
});

/** A request as someone, with the `X-Pocket` header the app asks for. */
async function call(
    token: string,
    path: string,
    { method = "GET", body }: { method?: string; body?: unknown } = {},
) {
    const response = await fetch(`${base}${path}`, {
        method,
        headers: {
            authorization: `Bearer ${token}`,
            "x-pocket": "1",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    return { status: response.status, data: (await response.json()) as Record<string, unknown> };
}

const alphaCalls = () => calls.filter((call) => call.path.startsWith("/alpha/")).length;

test("the usage route answers the owner, and one read serves the menu for a moment", async () => {
    const ownerToken = app.config.ownerToken;
    const before = alphaCalls();
    const fresh = await call(ownerToken, "/api/x/commandcode/usage", {
        method: "POST",
        body: { fresh: true },
    });

    assert.equal(fresh.status, 200);
    assert.equal(alphaCalls() - before, 4, "a fresh read asks the account's four endpoints");
    assert.equal(typeof fresh.data.remaining, "number");
    assert.equal(typeof fresh.data.pool, "number");
    assert.equal(fresh.data.plan, "active");
    assert.deepEqual((fresh.data.windows as { id: string }[]).map((window) => window.id).sort(), [
        "fiveHour",
        "weekly",
    ]);

    const again = await call(ownerToken, "/api/x/commandcode/usage");

    assert.equal(again.status, 200);
    assert.equal(alphaCalls() - before, 4, "a read just after answers from the one before");
    assert.deepEqual(again.data, fresh.data);

    // A read that fails changes nothing that worked, and says why.
    accountFails = true;

    const failed = await call(ownerToken, "/api/x/commandcode/usage", {
        method: "POST",
        body: { fresh: true },
    });

    assert.equal(failed.status, 502);
    assert.match(String(failed.data.error ?? failed.data.message), /401/);
    accountFails = false;

    const kept = await call(ownerToken, "/api/x/commandcode/usage");

    assert.equal(kept.status, 200, "the last good numbers stay for the moment");
    assert.deepEqual(kept.data, fresh.data);
});

test("the usage sheet reads a key of its own, and keeps it nowhere", async () => {
    const ownerToken = app.config.ownerToken;
    const account = await call(ownerToken, "/api/x/commandcode/usage", {
        method: "POST",
        body: { fresh: true },
    });

    assert.equal(account.status, 200);

    const before = calls.length;
    const other = await call(ownerToken, "/api/x/commandcode/usage", {
        method: "POST",
        body: { apiKey: "user_someone_else" },
    });

    assert.equal(other.status, 200);
    assert.equal(other.data.remaining, 3, "the numbers are the typed key's, not the account's");
    assert.equal(other.data.keyName, null);
    assert.ok(!JSON.stringify(other.data).includes("someone_else"), "the key does not come back");

    const asked = calls.slice(before);

    assert.equal(asked.filter((each) => each.path.startsWith("/alpha/")).length, 4);
    assert.ok(
        asked.every((each) => each.authorization === "Bearer user_someone_else"),
        "every endpoint is read with the key that was typed",
    );
    assert.ok(
        asked.every((each) => each.zdr === undefined),
        "no zero-data-retention header unless the owner asks",
    );

    // The typed key is not this account's: its answer is neither cached for the menu nor used by the stored key.
    const after = calls.length;
    const accountAgain = await call(ownerToken, "/api/x/commandcode/usage");

    assert.equal(accountAgain.status, 200);
    assert.deepEqual(accountAgain.data, account.data);
    assert.ok(
        calls.slice(after).every((each) => each.authorization === "Bearer user_test"),
        "the stored key still answers for this account",
    );

    // What the sheet will not send: nothing, a key that is not text, or one longer than any key.
    for (const apiKey of ["   ", 42, "x".repeat(513)]) {
        const refused = await call(ownerToken, "/api/x/commandcode/usage", {
            method: "POST",
            body: { apiKey },
        });

        assert.equal(refused.status, 400);
    }

    // A key Command Code refuses says so, and leaves the account's numbers as they were.
    accountFails = true;

    const rejected = await call(ownerToken, "/api/x/commandcode/usage", {
        method: "POST",
        body: { apiKey: "user_revoked" },
    });

    accountFails = false;

    assert.equal(rejected.status, 502);
    assert.match(String(rejected.data.error ?? rejected.data.message), /401/);
    assert.deepEqual((await call(ownerToken, "/api/x/commandcode/usage")).data, account.data);
});

test("the usage route and the menu are the owner's alone", async () => {
    assert.equal((await call(guestToken, "/api/x/commandcode/usage")).status, 404);
    assert.equal(
        (await call(guestToken, "/api/x/commandcode/usage", { method: "POST", body: {} })).status,
        404,
    );

    const ownerUi = (await call(app.config.ownerToken, "/api/me")).data as {
        server: { ui: { module: string }[] };
    };

    assert.ok(ownerUi.server.ui.some((module) => module.module === "commandcode"));

    const guestUi = (await call(guestToken, "/api/me")).data as {
        server: { ui: { module: string }[] };
    };

    assert.ok(!guestUi.server.ui.some((module) => module.module === "commandcode"));
});

test("turning the module off takes the provider out of Pi", async () => {
    await app.setExtensionEnabled(owner(app), "commandcode.ts", false);
    assert.equal(app.models.getProvider("commandcode"), undefined);

    await app.setExtensionEnabled(owner(app), "commandcode.ts", true);
    assert.ok(app.models.getModel("commandcode", "gpt-6-luna"), "back with its catalog");
});
