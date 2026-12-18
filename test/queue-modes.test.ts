// How waiting messages go in at Pi's boundaries: all together by default, or one at a time as the owner chooses.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { InboxDoc } from "@earendil-works/pi-durable";
import { ConfigStore } from "../src/server/config.ts";
import {
    cleanUp,
    context,
    fakeTab,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import { apiPost, startPrivateHttp } from "./worktree-helpers.ts";

/** The user messages a model request carries, oldest first. */
function userTextsOf(request: unknown): string[] {
    const messages = (request as { messages: readonly { role: string; content: unknown }[] })
        .messages;

    return messages
        .filter((message) => message.role === "user")
        .map((message) => {
            if (typeof message.content === "string") {
                return message.content;
            }

            if (!Array.isArray(message.content)) {
                return "";
            }

            return message.content
                .map((part) =>
                    typeof part === "object" && part !== null && "text" in part
                        ? String((part as { text?: unknown }).text ?? "")
                        : "",
                )
                .join("");
        });
}

after(cleanUp);

test("config.json keeps valid queue modes and ignores bad stored values", () => {
    const dir = join(root, "queue-config");

    mkdirSync(dir, { recursive: true });
    writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({
            version: 1,
            ownerToken: "private",
            users: [],
            steeringMode: "together",
            followUpMode: "one-at-a-time",
        }),
    );

    const config = new ConfigStore(dir);

    assert.equal(config.steeringMode, undefined);
    assert.equal(config.followUpMode, "one-at-a-time");

    config.steeringMode = "one-at-a-time";
    config.followUpMode = "all";

    const reopened = new ConfigStore(dir);

    assert.equal(reopened.steeringMode, "one-at-a-time");
    assert.equal(reopened.followUpMode, "all");

    reopened.steeringMode = undefined;
    reopened.followUpMode = undefined;

    const cleared = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as Record<
        string,
        unknown
    >;

    assert.equal("steeringMode" in cleared, false);
    assert.equal("followUpMode" in cleared, false);
});

test("the owner sets queue modes, stored in config.json, broadcast in hello, and Pi's setting is the fallback", async (t) => {
    const dir = join(root, "queue-settings");
    let app = await openApp(scriptedModel(), dir);

    try {
        const guest = app.config.addUser("Gia", "guest");
        const ownerTab = fakeTab(undefined, owner(app));
        const guestTab = fakeTab(undefined, guest.user);

        await app.attach(ownerTab.client);
        await app.attach(guestTab.client);

        const serverOf = (tab: ReturnType<typeof fakeTab>) =>
            (
                tab.last("hello") as
                    | { server?: { steeringMode?: string; followUpMode?: string } }
                    | undefined
            )?.server;

        assert.equal(serverOf(ownerTab)?.steeringMode, "all");
        assert.equal(serverOf(ownerTab)?.followUpMode, "all");
        assert.equal(app.queueMode("steeringMode"), "all");
        assert.equal(app.queueMode("followUpMode"), "all");

        // Pi's own settings apply when Pi Pocket has no choice.
        app.settings.applyOverrides({
            steeringMode: "one-at-a-time",
            followUpMode: "one-at-a-time",
        });
        assert.equal(app.queueMode("steeringMode"), "one-at-a-time");
        assert.equal(app.queueMode("followUpMode"), "one-at-a-time");
        assert.equal((await app.hello(owner(app))).server.followUpMode, "one-at-a-time");

        const { base } = await startPrivateHttp(t, app);

        assert.equal(
            (await apiPost(base, "/api/settings", guest.token, { followUpMode: "one-at-a-time" }))
                .status,
            403,
        );
        assert.equal(
            (
                await apiPost(base, "/api/settings", app.config.ownerToken, {
                    followUpMode: "sometimes",
                })
            ).status,
            400,
        );
        assert.equal(
            (
                await apiPost(base, "/api/settings", app.config.ownerToken, {
                    followUpMode: "all",
                    steeringMode: "all",
                })
            ).status,
            400,
        );
        assert.equal(app.config.followUpMode, undefined);
        assert.equal(app.config.steeringMode, undefined);

        // The owner's choice wins over Pi's own setting and is heard by every tab.
        assert.equal(
            (await apiPost(base, "/api/settings", app.config.ownerToken, { followUpMode: "all" }))
                .status,
            200,
        );
        assert.equal(app.config.followUpMode, "all");
        assert.equal(app.queueMode("followUpMode"), "all");
        assert.equal((await app.hello(owner(app))).server.followUpMode, "all");

        await app.setSteeringMode(owner(app), "one-at-a-time");
        assert.equal(app.config.steeringMode, "one-at-a-time");
        assert.equal(app.queueMode("steeringMode"), "one-at-a-time");

        await until(
            () =>
                serverOf(ownerTab)?.followUpMode === "all" &&
                serverOf(ownerTab)?.steeringMode === "one-at-a-time" &&
                serverOf(guestTab)?.steeringMode === "one-at-a-time",
            "the tabs to hear the new queue modes",
        );

        await assert.rejects(app.setFollowUpMode(guest.user, "all"), { status: 403 });
        await assert.rejects(app.setSteeringMode(owner(app), "together"), { status: 400 });
        assert.equal(app.config.followUpMode, "all");
        assert.equal(app.config.steeringMode, "one-at-a-time");

        await app.close();
        app = await openApp(scriptedModel(), dir);

        assert.equal(app.config.followUpMode, "all");
        assert.equal(app.config.steeringMode, "one-at-a-time");
        assert.equal((await app.hello(owner(app))).server.followUpMode, "all");
        assert.equal((await app.hello(owner(app))).server.steeringMode, "one-at-a-time");
    } finally {
        await app.close();
    }
});

/** Queue two follow-ups behind a held run, then let them go; the user texts each model request carried. */
async function queuedRequests(mode: "all" | "one-at-a-time"): Promise<string[][]> {
    const requests: string[][] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
        release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
        entered = resolve;
    });
    let gated = false;

    const route: FauxResponseStep = async (request) => {
        requests.push(userTextsOf(request));

        if (!gated) {
            gated = true;
            entered();
            await held;

            return fauxAssistantMessage([fauxText("answer first")]);
        }

        return fauxAssistantMessage([fauxText(`answer ${requests.length}`)]);
    };

    const app = await openApp(scriptedModel(route), join(root, `queue-${mode}`));

    try {
        const id = await newSession(app);
        const send = (text: string) =>
            app.commands.submit(id, owner(app), {
                text,
                requestId: crypto.randomUUID(),
            });

        const first = await send("first");

        await started;

        const second = await send("second");
        const third = await send("third");

        assert.equal((await app.harness.snapshot(InboxDoc, id, context))?.items.length, 2);

        // The mode is read at the boundary, so changing it while the run is in flight applies to the queue behind it.
        if (mode === "one-at-a-time") {
            await app.setFollowUpMode(owner(app), mode);
        }

        release();

        for (const sent of [first, second, third]) {
            await (await app.harness.submission(sent.submissionId, context))!.wait(context);
        }

        await until(() => !app.isBusy(id), "the runs to end");

        return requests;
    } finally {
        await app.close();
    }
}

test("queued messages go in together by default, and one at a time when the owner chooses", async () => {
    const together = await queuedRequests("all");
    const togetherQueued = together.map((texts) =>
        texts.filter((text) => text === "second" || text === "third"),
    );

    assert.deepEqual(togetherQueued, [[], ["second", "third"]]);

    const alone = await queuedRequests("one-at-a-time");

    assert.equal(alone.length, 3);
    assert.deepEqual(
        alone[1]!.filter((text) => text === "second" || text === "third"),
        ["second"],
    );
    assert.deepEqual(
        alone[2]!.filter((text) => text === "second" || text === "third"),
        ["second", "third"],
    );
});
