// First-time Command Code configuration: saving the API key asks for the model catalog in the background, as Pi's own
// clients do, so a provider with no cached catalog offers its models without a manual refresh.
import { cleanUp, fakeTab, openApp, owner, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";

const agentDir = process.env.PI_CODING_AGENT_DIR as string;
const cachePath = join(agentDir, "commandcode-models.json");
const authPath = join(agentDir, "auth.json");
const dataDir = join(root, "data-commandcode-sign-in");

/** The catalog the models endpoint answers with: one Responses model, and one Claude. */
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

let server: Server;
/** How many times the models endpoint was asked. */
let asks = 0;
/** When set, the models endpoint waits for it: a sign-in must not wait for the answer. */
let hold: Promise<void> | undefined;
let release: (() => void) | undefined;
/** When true, the models endpoint answers 500, as a provider that cannot serve its catalog does. */
let failing = false;

before(async () => {
    server = createServer((request, response) => {
        if (
            new URL(request.url ?? "/", "http://commandcode.test").pathname !==
            "/provider/v1/models"
        ) {
            response.writeHead(404);
            response.end();

            return;
        }

        asks += 1;

        void (async () => {
            await hold;

            if (failing) {
                response.writeHead(500, { "content-type": "application/json" });
                response.end(JSON.stringify({ error: "down" }));

                return;
            }

            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify(LIVE));
        })();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const origin = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;

    process.env.COMMANDCODE_MODELS_CACHE = cachePath;
    process.env.COMMANDCODE_MODELS_URL = `${origin}/provider/v1/models`;
    process.env.COMMANDCODE_API_BASE = `${origin}/provider/v1`;
});

after(async () => {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    delete process.env.COMMANDCODE_MODELS_CACHE;
    delete process.env.COMMANDCODE_MODELS_URL;
    delete process.env.COMMANDCODE_API_BASE;
    cleanUp();
});

/** Answer the API key prompt of the sign-in started now, and wait for its end. */
async function signInWithKey(
    app: Awaited<ReturnType<typeof openApp>>,
    tab: ReturnType<typeof fakeTab>,
): Promise<void> {
    const user = owner(app);
    const flowId = app.providers.startLogin(user, "commandcode", "api_key");

    await until(() => tab.last("auth")?.step === "prompt", "the API key prompt");
    app.providers.answerLogin(user, flowId, tab.last("auth")!.promptId as string, "user_test");
    await until(() => tab.last("auth")?.step === "done", "the sign-in to finish");
    assert.equal(tab.last("auth")?.ok, true, "the sign-in worked");
}

test("the first API key fetches the model catalog in the background and publishes it", async () => {
    asks = 0;
    failing = false;
    hold = new Promise<void>((resolve) => {
        release = resolve;
    });
    const app = await openApp(scriptedModel(), dataDir);
    const tab = fakeTab(undefined, owner(app));

    app.attach(tab.client);

    try {
        assert.equal(app.models.getModel("commandcode", "gpt-6-luna"), undefined);

        await signInWithKey(app, tab);
        // The sign-in ended while the catalog request is still held: it does not wait for it.
        await until(() => asks === 1, "the models request");
        assert.equal(app.models.getModel("commandcode", "gpt-6-luna"), undefined);

        release?.();
        await until(
            () => app.models.getModel("commandcode", "gpt-6-luna") !== undefined,
            "the fetched catalog",
        );
        assert.equal(app.models.getModel("commandcode", "claude-opus-5")?.api, "commandcode");
        assert.equal(
            app.providers.list(true).find((provider) => provider.id === "commandcode")?.models,
            2,
            "the provider row counts the fetched models",
        );
        assert.deepEqual(
            JSON.parse(readFileSync(cachePath, "utf8"))
                .models.map((model: { id: string }) => model.id)
                .sort(),
            ["claude-opus-5", "gpt-6-luna"],
            "the catalog is cached",
        );
        await until(
            () => JSON.stringify(tab.last("models") ?? "").includes("gpt-6-luna"),
            "the models event",
        );
    } finally {
        release?.();
        await app.close();
    }
});

test("a catalog that fails leaves the sign-in stored and tells the owner", async () => {
    rmSync(cachePath, { force: true });
    rmSync(authPath, { force: true });
    asks = 0;
    failing = true;
    hold = undefined;
    release = undefined;
    const app = await openApp(scriptedModel(), dataDir);
    const tab = fakeTab(undefined, owner(app));

    app.attach(tab.client);

    try {
        await signInWithKey(app, tab);
        assert.equal(app.models.getProviderAuthStatus("commandcode").configured, true);
        await until(
            () =>
                String(tab.last("notice")?.message ?? "").includes(
                    "its model list could not be fetched",
                ),
            "the owner's warning",
        );
        assert.match(
            String(tab.last("notice")?.message),
            /Command Code, but its model list could not be fetched/,
        );
        assert.deepEqual(app.models.getModels("commandcode"), []);
    } finally {
        failing = false;
        await app.close();
    }
});
