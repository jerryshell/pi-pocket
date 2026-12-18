// The Queue sheet in App settings: the owner switches waiting messages between all at once and one at a time.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { type App, cleanUp, openApp, root, scriptedModel, until } from "./helpers.ts";
import { startPrivateHttp } from "./worktree-helpers.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

let app: App;
let server: Server;
let ownerBrowsers: Browsers;
let guestBrowsers: Browsers;
let ownerPage: BrowserPage;
let guestPage: BrowserPage;

const inPage = async <T>(page: BrowserPage, script: string): Promise<T> =>
    JSON.parse(await page.evaluate(script)) as T;

const waitFor = (page: BrowserPage, script: string, what: string) =>
    until(async () => (await inPage<boolean>(page, script)) === true, what, 10_000);

async function openLoggedInTab(prefix: string, base: string, token: string, label: string) {
    const browsers = new Browsers({
        dataDir: mkdtempSync(join(root, prefix)),
        load: async () => undefined,
        save: () => {},
    });
    const page = await browsers.open(1);

    await page.setViewport(VIEWPORTS.desktop);
    await page.navigate(`${base}/login?token=${encodeURIComponent(token)}`);
    await waitFor(page, `return JSON.stringify(document.querySelector(".layout") !== null)`, label);

    return { browsers, page };
}

async function openSettings(page: BrowserPage) {
    await page.evaluate(
        `const { openSheet } = await import("/store.js"); openSheet({ type: "menu", section: "settings" });`,
    );
    await waitFor(
        page,
        `return JSON.stringify(document.querySelector(".nav-menu") !== null)`,
        "settings menu",
    );
}

const hasQueueRow = (page: BrowserPage) =>
    inPage<boolean>(
        page,
        `return JSON.stringify([...document.querySelectorAll(".nav-menu button")].some((b) => b.textContent.includes("Queue")))`,
    );

const pressed = (page: BrowserPage, setting: string, label: string) =>
    inPage<boolean>(
        page,
        `const row = document.querySelector('[data-setting="${setting}"]');
         const button = row && [...row.querySelectorAll("button")].find((b) => b.textContent.trim() === ${JSON.stringify(label)});
         return JSON.stringify(button !== null && button !== undefined && button.getAttribute("aria-pressed") === "true" && !button.disabled);`,
    );

const choose = (page: BrowserPage, setting: string, label: string) =>
    page.evaluate(
        `const row = document.querySelector('[data-setting="${setting}"]');
         [...row.querySelectorAll("button")].find((b) => b.textContent.trim() === ${JSON.stringify(label)}).click();`,
    );

before(async () => {
    if (real.skip) {
        return;
    }

    app = await openApp(scriptedModel(), join(root, "queue-ui-data"));
    const guest = app.config.addUser("Guest", "guest");
    const started = await startPrivateHttp(undefined, app);

    server = started.server;
    const ownerTab = await openLoggedInTab(
        "queue-ui-owner-",
        started.base,
        app.config.ownerToken,
        "owner shell",
    );
    const guestTab = await openLoggedInTab(
        "queue-ui-guest-",
        started.base,
        guest.token,
        "guest shell",
    );

    ownerBrowsers = ownerTab.browsers;
    ownerPage = ownerTab.page;
    guestBrowsers = guestTab.browsers;
    guestPage = guestTab.page;
});

after(async () => {
    await ownerBrowsers?.closeAll({ final: true }).catch(() => undefined);
    await guestBrowsers?.closeAll({ final: true }).catch(() => undefined);
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "the owner sets queue modes in App settings and guests do not see the Queue sheet",
    real,
    async () => {
        await openSettings(ownerPage);
        assert.equal(await hasQueueRow(ownerPage), true);
        assert.equal(await hasQueueRow(guestPage), false);

        await ownerPage.evaluate(
            `[...document.querySelectorAll(".nav-menu button")].find((b) => b.textContent.includes("Queue")).click();`,
        );
        await waitFor(
            ownerPage,
            `return JSON.stringify(document.querySelector('[data-section="queue-settings"]') !== null)`,
            "Queue sheet",
        );

        await choose(ownerPage, "queue-follow-up-mode", "One at a time");
        await until(() => app.config.followUpMode === "one-at-a-time", "followUpMode saved");
        await until(
            () => pressed(ownerPage, "queue-follow-up-mode", "One at a time"),
            "queued shown",
        );

        await choose(ownerPage, "queue-steering-mode", "One at a time");
        await until(() => app.config.steeringMode === "one-at-a-time", "steeringMode saved");
        await until(
            () =>
                inPage<boolean>(
                    guestPage,
                    `const { store } = await import("/store.js"); return JSON.stringify(store.state.server?.steeringMode === "one-at-a-time");`,
                ),
            "guest hears the new steering mode",
        );

        await choose(ownerPage, "queue-follow-up-mode", "All at once");
        await until(() => app.config.followUpMode === "all", "followUpMode restored");
        await until(
            () => pressed(ownerPage, "queue-follow-up-mode", "All at once"),
            "queued shown",
        );
    },
);
