// The vendored Command Code provider's own units (`src/server/extensions/commandcode/vendor/`): where credentials are
// read, the catalog's model facts, and its prices.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import {
    getConfiguredApiKey,
    sanitizeApiKey,
} from "../src/server/extensions/commandcode/vendor/api-key.ts";
import { COMMAND_CODE_CLI_VERSION } from "../src/server/extensions/commandcode/vendor/commandcode-catalog.ts";
import {
    commandCodeModelsFromApiResponse,
    inputModalitiesForModel,
    MODEL_EFFORTS,
    MODEL_MAX_OUTPUT_TOKENS,
    MODEL_REASONING,
    thinkingMetadataForModel,
} from "../src/server/extensions/commandcode/vendor/models.ts";
import {
    MODEL_COSTS,
    PRICING_LAST_VERIFIED,
    TEMPORARY_PRICING,
} from "../src/server/extensions/commandcode/vendor/pricing.ts";
import {
    applyCommandCodeSessionHeader,
    COMMAND_CODE_SESSION_ID_HEADER,
    noteCommandCodeTrackedPiSessionId,
    pickCommandCodeSessionId,
    withCommandCodeSessionHeaders,
    type CommandCodeSessionHeaderState,
    type SessionHeaderStreamOptions,
} from "../src/server/extensions/commandcode/vendor/session-id.ts";
import {
    loadZdrSettings,
    resolveZdr,
    saveZdrSetting,
    zdrEnabled,
    zdrHeaders,
} from "../src/server/extensions/commandcode/vendor/zdr.ts";

const folders: string[] = [];

function tempFolder(): string {
    const folder = mkdtempSync(join(tmpdir(), "pi-pocket-commandcode-"));

    folders.push(folder);

    return folder;
}

after(() => {
    for (const folder of folders) {
        rmSync(folder, { force: true, recursive: true });
    }
});

/** An auth file as pi writes it: {"commandcode": {"type": "api", "key": "..."}}. */
function writeCredentials(path: string, key: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ commandcode: { type: "api", key } }));
}

test("a pasted key loses its terminal paste wrappers and control characters", () => {
    const esc = String.fromCharCode(27);

    assert.equal(sanitizeApiKey(`${esc}[200~user_abc${esc}[201~\n`), "user_abc");
    assert.equal(sanitizeApiKey("  user_\u0007abc  "), "user_abc", "a control character goes too");
});

test("the prices carry the free tiers' zero rates, the dated Ling preview's list rates, and the ultrafast model's single rate", () => {
    assert.equal(PRICING_LAST_VERIFIED, "2026-12-28");
    assert.deepEqual(MODEL_COSTS["recursive/flint-v1.1:free"], {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
    });
    assert.deepEqual(MODEL_COSTS["reflection/beam-contributor:free"], {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
    });
    assert.equal(
        MODEL_COSTS["recursive/flint-v1.0:free"],
        undefined,
        "the retired free entry is gone",
    );

    for (const id of ["meta/muse-spark-1.2-contributor", "meta/muse-spark-1.3-contributor"]) {
        assert.equal(MODEL_COSTS[id], undefined, `${id} left the API`);
    }

    assert.deepEqual(MODEL_COSTS["stealth/crux-alpha:free"], {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
    });
    assert.deepEqual(TEMPORARY_PRICING, [
        {
            models: ["stealth/crux-alpha:free"],
            expiresAt: "2027-01-05T00:00:00Z",
            description: "Crux Alpha free preview",
        },
    ]);
    assert.deepEqual(MODEL_COSTS["tencent/hy4-flash"], {
        input: 0.07,
        output: 0.281,
        cacheRead: 0.003,
        cacheWrite: 0,
    });
    assert.deepEqual(MODEL_COSTS["tencent/hy4.1-flash"], {
        input: 0.07,
        output: 0.281,
        cacheRead: 0.003,
        cacheWrite: 0,
    });
    assert.deepEqual(MODEL_COSTS["moonshotai/Kimi-K3.2-Flash"], {
        input: 0.3,
        output: 1.2,
        cacheRead: 0.006,
        cacheWrite: 0.3,
    });
    assert.equal(MODEL_COSTS["moonshotai/Kimi-K2.6"], undefined, "the retired Kimi entry is gone");
    assert.deepEqual(MODEL_COSTS["Qwen/Qwen4-Max"], {
        input: 1.5,
        output: 4.5,
        cacheRead: 0.075,
        cacheWrite: 1.875,
    });
    assert.deepEqual(MODEL_COSTS["thinkingmachines/inkling-2-mini"], {
        input: 0.075,
        output: 0.3,
        cacheRead: 0.015,
        cacheWrite: 0,
    });
    assert.equal(
        MODEL_COSTS["thinkingmachines/inkling-2-small:free"],
        undefined,
        "the retired free Inkling is gone",
    );
    assert.equal(
        MODEL_COSTS["stealth/crouton-alpha"],
        undefined,
        "the retired stealth preview is gone",
    );
    assert.deepEqual(MODEL_COSTS["inclusionai/ling-3.1-flash-1019"], {
        input: 0.3,
        output: 0.9,
        cacheRead: 0.06,
        cacheWrite: 0,
    });
    assert.equal(
        MODEL_COSTS["inclusionai/ling-3.1-flash-1019:free"],
        undefined,
        "the retired free entry is gone",
    );
    assert.deepEqual(MODEL_COSTS["deepseek/deepseek-v4.1-flash-ultrafast"], {
        input: 0.375,
        output: 1.5,
        cacheRead: 0.0075,
        cacheWrite: 0,
    });
    assert.deepEqual(MODEL_COSTS["mistral/mistral-5-flash"], {
        input: 0.21,
        output: 0.6,
        cacheRead: 0.025,
        cacheWrite: 0,
    });
    assert.deepEqual(MODEL_COSTS["mistral/mistral-5-nano"], {
        input: 0.105,
        output: 0.3,
        cacheRead: 0.0125,
        cacheWrite: 0,
    });
    assert.deepEqual(MODEL_COSTS["thinkingmachines/inkling-2-small"], {
        input: 0.3,
        output: 1,
        cacheRead: 0.03,
        cacheWrite: 0,
    });
    assert.deepEqual(MODEL_COSTS["meta/muse-ember-1.1"], {
        input: 0.07,
        output: 0.35,
        cacheRead: 0.002,
        cacheWrite: 0,
    });
    assert.deepEqual(MODEL_COSTS["subquadratic/subq-savant-1.4"], {
        input: 0.1,
        output: 0.5,
        cacheRead: 0.01,
        cacheWrite: 0,
    });
    assert.equal(
        MODEL_COSTS["poolside/laguna-s-2.1-free"],
        undefined,
        "the retired free poolside entry is gone",
    );
    assert.deepEqual(MODEL_COSTS["tencent/hy4"], {
        input: 0.834,
        output: 2.501,
        cacheRead: 0.042,
        cacheWrite: 0,
    });
    assert.deepEqual(MODEL_COSTS["google/gemini-4-neon"], {
        input: 3,
        output: 15,
        cacheRead: 0.15,
        cacheWrite: 0,
    });
    assert.deepEqual(MODEL_COSTS["google/gemini-helium"], {
        input: 1.5,
        output: 7.5,
        cacheRead: 0.075,
        cacheWrite: 0,
    });
    assert.deepEqual(MODEL_COSTS["claude-sonnet-5-6"], {
        input: 2,
        output: 10,
        cacheRead: 0.1,
        cacheWrite: 2.5,
    });
    assert.deepEqual(MODEL_COSTS["claude-opus-5-6"], {
        input: 4,
        output: 20,
        cacheRead: 0.2,
        cacheWrite: 5,
    });
    assert.deepEqual(MODEL_COSTS["subquadratic/subq-savant-1.5"], {
        input: 0.1,
        output: 0.5,
        cacheRead: 0.01,
        cacheWrite: 0,
    });
    assert.deepEqual(MODEL_COSTS["gpt-6.2-sol"], {
        input: 2,
        output: 10,
        cacheRead: 0.1,
        cacheWrite: 2.5,
        tiers: [{ inputTokensAbove: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }],
    });
    assert.deepEqual(MODEL_COSTS["gpt-6.2-astra"], {
        input: 8,
        output: 40,
        cacheRead: 0.4,
        cacheWrite: 10,
        tiers: [
            { inputTokensAbove: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 },
        ],
    });
    assert.deepEqual(MODEL_COSTS["gpt-6.3-astra"], {
        input: 8,
        output: 40,
        cacheRead: 0.4,
        cacheWrite: 10,
        tiers: [
            { inputTokensAbove: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 },
        ],
    });
});

test("the CLI 1.100.3 catalog adds Claude 5.6 and SubQ Savant 1.5, alongside Gemini Helium, Astra 6.3, Mistral 5, and the open and preview models", () => {
    assert.equal(COMMAND_CODE_CLI_VERSION, "1.100.3");

    const added = [
        {
            id: "claude-opus-5-6",
            input: ["text", "image"],
            efforts: ["low", "medium", "high", "xhigh", "max"],
        },
        {
            id: "claude-sonnet-5-6",
            input: ["text", "image"],
            efforts: ["low", "medium", "high", "xhigh", "max"],
        },
        {
            id: "google/gemini-helium",
            input: ["text", "image"],
            efforts: ["low", "medium", "high", "xhigh"],
        },
        {
            id: "gpt-6.3-astra",
            input: ["text", "image"],
            efforts: ["low", "medium", "high", "xhigh", "max"],
        },
        {
            id: "meta/muse-ember-1.1",
            input: ["text", "image"],
            efforts: ["low", "medium", "high", "xhigh", "max"],
        },
        {
            id: "minimax/minimax-m4",
            input: ["text", "image"],
            efforts: ["low", "medium", "high", "xhigh", "max"],
        },
        {
            id: "mistral/mistral-5-flash",
            input: ["text", "image"],
            efforts: ["low", "high", "max"],
        },
        {
            id: "mistral/mistral-5-nano",
            input: ["text", "image"],
            efforts: ["low", "high", "max"],
        },
        {
            id: "reflection/beam-contributor:free",
            input: ["text"],
            efforts: ["low", "medium", "high", "xhigh", "max"],
        },
        {
            id: "stealth/crux-alpha:free",
            input: ["text", "image"],
            efforts: ["off", "high"],
        },
        {
            id: "subquadratic/subq-savant-1.4",
            input: ["text", "image"],
            efforts: ["low", "high", "max"],
        },
        {
            id: "subquadratic/subq-savant-1.5",
            input: ["text", "image"],
            efforts: ["low", "high", "max"],
        },
        {
            id: "thinkingmachines/inkling-2-small",
            input: ["text", "image"],
            efforts: ["low", "medium", "high", "max"],
        },
    ];

    for (const { id, input, efforts } of added) {
        assert.deepEqual(inputModalitiesForModel(id), input);
        assert.equal(MODEL_REASONING[id], true);
        assert.deepEqual(MODEL_EFFORTS[id], efforts);
        assert.deepEqual(thinkingMetadataForModel(id)?.thinking?.efforts, efforts);
    }

    assert.equal(MODEL_MAX_OUTPUT_TOKENS["reflection/beam-contributor:free"], 131_072);
    assert.equal(MODEL_MAX_OUTPUT_TOKENS["thinkingmachines/inkling-2-small"], 128_000);
    assert.equal(MODEL_REASONING["recursive/flint-v1.1:free"], true);
    assert.equal(MODEL_REASONING["recursive/flint-v1.0:free"], undefined);
    assert.equal(
        MODEL_EFFORTS["amazon/ergo-1.0"],
        undefined,
        "the CLI no longer lists selectable efforts for Ergo 1.0",
    );

    for (const id of ["meta/muse-spark-1.2-contributor", "meta/muse-spark-1.3-contributor"]) {
        assert.equal(MODEL_REASONING[id], undefined, `${id} left the API`);
        assert.equal(MODEL_EFFORTS[id], undefined);
    }
});

test("the catalog keeps Gemini 4 Neon and Inkling 2 Mini's facts, without the retired free Inkling", () => {
    const added = [
        {
            id: "google/gemini-4-neon",
            efforts: ["low", "medium", "high", "xhigh"],
        },
        {
            id: "thinkingmachines/inkling-2-mini",
            efforts: ["off", "low", "medium", "high", "max"],
        },
    ];

    for (const { id, efforts } of added) {
        assert.deepEqual(inputModalitiesForModel(id), ["text", "image"]);
        assert.equal(MODEL_REASONING[id], true);
        assert.deepEqual(MODEL_EFFORTS[id], efforts);
        assert.deepEqual(thinkingMetadataForModel(id)?.thinking?.efforts, efforts);
    }

    assert.equal(
        MODEL_REASONING["thinkingmachines/inkling-2-small:free"],
        undefined,
        "the retired free Inkling is gone",
    );
    assert.equal(MODEL_MAX_OUTPUT_TOKENS["thinkingmachines/inkling-2-small:free"], undefined);
});

test("the CLI 1.91.1 catalog adds GPT-6.2 Astra and Sol, and Hy4, with their own facts", () => {
    const added = [
        {
            id: "gpt-6.2-astra",
            input: ["text", "image"],
            efforts: ["low", "medium", "high", "xhigh", "max"],
        },
        {
            id: "gpt-6.2-sol",
            input: ["text", "image"],
            efforts: ["low", "medium", "high", "xhigh", "max"],
        },
        { id: "tencent/hy4", input: ["text", "image"], efforts: ["low", "medium", "high"] },
    ];

    for (const { id, input, efforts } of added) {
        assert.deepEqual(inputModalitiesForModel(id), input);
        assert.equal(MODEL_REASONING[id], true);
        assert.deepEqual(MODEL_EFFORTS[id], efforts);
        assert.deepEqual(thinkingMetadataForModel(id)?.thinking?.efforts, efforts);
        assert.ok(thinkingMetadataForModel(id), "reasoning metadata is registered");
        assert.equal(MODEL_MAX_OUTPUT_TOKENS[id], undefined, "the default output limit applies");

        const models = commandCodeModelsFromApiResponse({
            object: "list",
            data: [
                {
                    id,
                    name: id,
                    context_length: 1_000_000,
                    supported_endpoints: ["/chat/completions", "/responses"],
                },
            ],
        });

        assert.equal(models[0]?.api, "openai-responses", "the API advertises Responses");
        assert.equal(models[0]?.maxTokens, 65_536);
    }
});

test("the session header is added only when absent, and never overrides a caller's value", () => {
    const headers: Record<string, string | null> = {};

    applyCommandCodeSessionHeader(headers, "sess-abc");
    assert.equal(headers[COMMAND_CODE_SESSION_ID_HEADER], "sess-abc");
    applyCommandCodeSessionHeader(headers, "sess-other");
    assert.equal(headers[COMMAND_CODE_SESSION_ID_HEADER], "sess-abc", "an existing header stays");

    const lower = { "commandcode-session-id": "keep-me" };

    applyCommandCodeSessionHeader(lower, "sess-other");
    assert.equal(lower["commandcode-session-id"], "keep-me");
    assert.equal(Object.hasOwn(lower, COMMAND_CODE_SESSION_ID_HEADER), false);

    const empty: Record<string, string | null> = {};

    applyCommandCodeSessionHeader(empty, "");
    assert.equal(empty[COMMAND_CODE_SESSION_ID_HEADER], undefined);
});

test("a request keeps its conversation's id through compaction, and a sessionless call gets one temporary id", () => {
    const state: CommandCodeSessionHeaderState = { createBootstrapId: () => "bootstrap-a" };

    assert.equal(pickCommandCodeSessionId("ephemeral", "stable", "none"), "stable");
    assert.equal(pickCommandCodeSessionId("new-session", "old-session", "short"), "new-session");
    assert.equal(
        pickCommandCodeSessionId("conversation", state, "none"),
        "conversation",
        "with no tracked session manager, the request's conversation id stays",
    );
    assert.equal(pickCommandCodeSessionId("", state), "bootstrap-a");
    assert.equal(pickCommandCodeSessionId("   ", state), "bootstrap-a");
    assert.equal(state.bootstrapSessionId, "bootstrap-a");

    noteCommandCodeTrackedPiSessionId(state, "real-pi");
    assert.equal(pickCommandCodeSessionId("", state), "real-pi");
    assert.equal(state.bootstrapSessionId, undefined);
});

test("merging the session header copies the options and keeps the caller's headers", () => {
    const options = { sessionId: "sess-1", extra: true };
    const merged = withCommandCodeSessionHeaders(
        options,
        undefined,
    ) as SessionHeaderStreamOptions & {
        extra?: boolean;
    };

    assert.equal(merged.headers?.[COMMAND_CODE_SESSION_ID_HEADER], "sess-1");
    assert.equal(merged.extra, true);
    assert.equal(Object.hasOwn(options, "headers"), false, "the caller's options are not changed");

    const withCallerHeader = withCommandCodeSessionHeaders(
        { sessionId: "sess-2", headers: { "x-test": "1" } },
        undefined,
    ) as SessionHeaderStreamOptions;

    assert.equal(withCallerHeader.headers?.["x-test"], "1");
    assert.equal(withCallerHeader.headers?.[COMMAND_CODE_SESSION_ID_HEADER], "sess-2");

    const existing = withCommandCodeSessionHeaders(
        { sessionId: "sess-3", headers: { [COMMAND_CODE_SESSION_ID_HEADER]: "keep-me" } },
        undefined,
    );

    assert.equal(existing?.headers?.[COMMAND_CODE_SESSION_ID_HEADER], "keep-me");
    assert.equal(withCommandCodeSessionHeaders(undefined), undefined);
});

test("zero data retention is off by default, and on only when the owner asks", () => {
    assert.equal(zdrEnabled({}), false);
    assert.equal(zdrEnabled({ CMD_ZDR: "1" }), true, "the opt-in turns it on");
    assert.equal(zdrEnabled({ CMD_ZDR: "0" }), false);
    assert.equal(zdrEnabled({ COMMANDCODE_ZDR: "0" }), false);
    assert.equal(
        zdrEnabled({ CMD_ZDR: "1", COMMANDCODE_ZDR: "0" }),
        false,
        "the explicit opt-out wins",
    );

    assert.deepEqual(resolveZdr(undefined, {}), { enabled: false, source: "default" });
    assert.deepEqual(resolveZdr({ commandcode: { enableZDR: false } }, {}), {
        enabled: false,
        source: "settings",
    });
    assert.deepEqual(resolveZdr({ commandcode: { enableZDR: true } }, {}), {
        enabled: true,
        source: "settings",
    });
    assert.deepEqual(
        resolveZdr({ commandcode: { enableZDR: true } }, { CMD_ZDR: "0" }),
        { enabled: false, source: "env", envVar: "CMD_ZDR" },
        "a shell export cannot be weakened by a settings file",
    );
    assert.equal(
        resolveZdr({ commandcode: { enableZDR: "no" } }, {}).source,
        "default",
        "only a literal boolean counts",
    );
    assert.deepEqual(zdrHeaders({ enabled: true, source: "settings" }), { "x-cmd-zdr": "1" });
    assert.equal(zdrHeaders({ enabled: false, source: "default" }), undefined);
});

test("the opt-in is written to Pi's settings file, and its other keys stay", async () => {
    const folder = tempFolder();
    const path = join(folder, "settings.json");

    writeFileSync(path, JSON.stringify({ theme: "dark", commandcode: { other: 1 } }), {
        mode: 0o600,
    });

    const written = await saveZdrSetting(path, false);

    assert.deepEqual(written, { theme: "dark", commandcode: { other: 1, enableZDR: false } });
    assert.deepEqual(await loadZdrSettings(path), written);
    assert.deepEqual(resolveZdr(await loadZdrSettings(path), {}), {
        enabled: false,
        source: "settings",
    });
    assert.equal(
        (statSync(path).mode & 0o777).toString(8),
        "600",
        "the file keeps the owner's permissions",
    );

    // A malformed file is never overwritten: someone else's broken JSON stays for them to fix.
    writeFileSync(path, "{ not json");
    await assert.rejects(() => saveZdrSetting(path, true), /refusing to overwrite/);
    assert.equal(readFileSync(path, "utf8"), "{ not json");

    // A missing file is made, with a leading BOM read through as the host's own parser does.
    const fresh = join(folder, "fresh", "settings.json");

    await saveZdrSetting(fresh, true);
    writeFileSync(fresh, `\uFEFF${readFileSync(fresh, "utf8")}`);
    assert.deepEqual(resolveZdr(await loadZdrSettings(fresh), {}), {
        enabled: true,
        source: "settings",
    });
});

test("credentials come from the pi profile the environment names, and not from the default one", () => {
    const home = tempFolder();
    const profile = join(home, "profile");

    writeCredentials(join(home, ".pi", "agent", "auth.json"), "default-profile");
    writeCredentials(join(profile, "auth.json"), "named-profile");

    assert.equal(
        getConfiguredApiKey({ env: { PI_CODING_AGENT_DIR: profile }, homeDir: () => home }),
        "named-profile",
    );
    assert.equal(
        getConfiguredApiKey({
            env: { PI_CODING_AGENT_DIR: join(home, "empty") },
            homeDir: () => home,
        }),
        undefined,
        "a named profile does not fall back to another profile's key",
    );
    assert.equal(getConfiguredApiKey({ env: {}, homeDir: () => home }), "default-profile");
});

test("the Command Code CLI's own credentials still resolve from the home folder", () => {
    const home = tempFolder();

    writeCredentials(join(home, ".pi", "agent", "auth.json"), "default-profile");
    writeCredentials(join(home, ".commandcode", "auth.json"), "cli-profile");

    assert.equal(
        getConfiguredApiKey({
            env: { PI_CODING_AGENT_DIR: join(home, "empty") },
            homeDir: () => home,
        }),
        "cli-profile",
    );
});
