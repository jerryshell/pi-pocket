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
} from "../src/server/extensions/commandcode/vendor/pricing.ts";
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

test("the prices carry the free tier's zero rates, the dated Ling preview's list rates, and the ultrafast model's single rate", () => {
    assert.equal(PRICING_LAST_VERIFIED, "2026-12-03");
    assert.deepEqual(MODEL_COSTS["recursive/flint-v1.0:free"], {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
    });
    assert.deepEqual(MODEL_COSTS["tencent/hy4-flash"], {
        input: 0.07,
        output: 0.281,
        cacheRead: 0.003,
        cacheWrite: 0,
    });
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
        input: 2.4,
        output: 9.6,
        cacheRead: 0.048,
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
});

test("the CLI 1.94.0 catalog gives Gemini 4 Neon its facts, and replaces Inkling 2 Small with Inkling 2 Mini", () => {
    assert.equal(COMMAND_CODE_CLI_VERSION, "1.94.0");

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

test("zero data retention is on by default, and off only when the owner says so", () => {
    assert.equal(zdrEnabled({}), true);
    assert.equal(zdrEnabled({ CMD_ZDR: "1" }), true, "the old opt-in still means on");
    assert.equal(zdrEnabled({ CMD_ZDR: "0" }), false);
    assert.equal(zdrEnabled({ COMMANDCODE_ZDR: "0" }), false);
    assert.equal(
        zdrEnabled({ CMD_ZDR: "1", COMMANDCODE_ZDR: "0" }),
        false,
        "the explicit opt-out wins",
    );

    assert.deepEqual(resolveZdr(undefined, {}), { enabled: true, source: "default" });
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
    assert.deepEqual(zdrHeaders({ enabled: true, source: "default" }), { "x-cmd-zdr": "1" });
    assert.equal(zdrHeaders({ enabled: false, source: "settings" }), undefined);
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
