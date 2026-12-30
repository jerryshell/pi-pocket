// Deleting a session at once: the owner's session sheet and selection bar entry open the small delete sheet, which
// removes the files and schedules the database purge for the next restart. Viewers and guests never see the entries.
import { type App, cleanUp, openApp, owner, root, scriptedModel, until, work } from "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";
import { readPendingPurge } from "../src/server/sqlite-purge.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;
const DESKTOP = { ...VIEWPORTS.desktop, width: 1440, height: 900 };

const dataDir = join(root, "delete-session-ui-data");
let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";

async function inPage<T>(script: string, on: BrowserPage = page): Promise<T> {
    return JSON.parse(await on.evaluate(script)) as T;
}

const see = (expression: string, what: string, on: BrowserPage = page) =>
    until(
        async () => {
            try {
                return await inPage<boolean>(`return JSON.stringify(Boolean(${expression}))`, on);
            } catch {
                return false;
            }
        },
        what,
        15_000,
    );

async function waitForSelector(selector: string, what = selector, on: BrowserPage = page) {
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(selector)}) !== null)`,
                on,
            )) === true,
        what,
        15_000,
    );
}

async function readyDeleteSheet(on: BrowserPage = page) {
    await until(
        async () =>
            (await inPage<boolean>(
                `const { moduleSheetReady } = await import("/extension-ui.js");
                return JSON.stringify(moduleSheetReady("session-cleanup", "delete-session"));`,
                on,
            )) === true,
        "session-cleanup browser module ready",
        15_000,
    );
}

const rowOf = (id: ConversationId) => `.sessions .session-row[data-id="${id}"] .session`;

async function createSession(title: string): Promise<ConversationId> {
    const { id } = await app.commands.createSession(owner(app), { cwd: work, title });

    return id;
}

async function openSessionMenu(on: BrowserPage, id: ConversationId): Promise<void> {
    await waitForSelector(rowOf(id), `row for ${id}`, on);
    await on.evaluate(`
        document.querySelector(${JSON.stringify(rowOf(id))}).dispatchEvent(
            new MouseEvent("contextmenu", {
                bubbles: true,
                cancelable: true,
                clientX: 120,
                clientY: 120,
            }),
        );
        return "null";
    `);
    await waitForSelector('[data-part="session-menu"]', "session menu", on);
}

before(async () => {
    if (real.skip) {
        return;
    }

    app = await openApp(scriptedModel(), dataDir);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "delete-session-ui-browser-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1, { viewport: DESKTOP });
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await waitForSelector(".layout", "app shell loaded");
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "the owner deletes an unarchived session from its session sheet, and the app returns home",
    real,
    async () => {
        const id = await createSession("Delete me now");
        const uploads = app.managedStorage.uploadFolder(Number(id), true)!;
        const logs = app.managedStorage.folder("background", String(id), true)!;

        writeFileSync(join(uploads, "photo.png"), "x".repeat(2048));
        writeFileSync(join(logs, "abc.log.aaaaaa"), "output\n");

        await page.navigate(`${base}/s/${id}`);
        await see(
            `document.querySelector(".composer textarea") !== null && location.pathname === "/s/${id}"`,
            "the session",
        );
        await readyDeleteSheet();

        await openSessionMenu(page, id);
        const item = await inPage<{ found: boolean; caution: boolean }>(`
            const button = [...document.querySelectorAll(".session-menu-item")].find((each) =>
                each.textContent.includes("Delete permanently"));

            return JSON.stringify({
                found: Boolean(button),
                caution: button?.classList.contains("caution") ?? false,
            });
        `);

        assert.equal(item.found, true, "the session sheet has Delete permanently…");
        assert.equal(item.caution, true, "it is a caution action");

        await page.evaluate(`
            [...document.querySelectorAll(".session-menu-item")]
                .find((each) => each.textContent.includes("Delete permanently")).click();
            return "null";
        `);
        await waitForSelector('[data-action="confirm-delete-session"]', "delete sheet");

        const sheet = await inPage<string>(
            `return JSON.stringify(document.querySelector(".cleanup-sheet").textContent);`,
        );

        assert.match(sheet, /Delete me now/);
        assert.match(sheet, /pocket\.sqlite/);
        assert.match(sheet, /next server restart/i);
        assert.match(sheet, /cannot be undone/i);
        assert.match(sheet, /Delete permanently/);

        const enabled = await inPage<boolean>(`
            const button = document.querySelector('[data-action="confirm-delete-session"]');

            return JSON.stringify(Boolean(button) && !button.disabled);
        `);

        assert.equal(enabled, true, "the confirm button is enabled");

        await page.evaluate(`
            document.querySelector('[data-action="confirm-delete-session"]').click();
            return "null";
        `);

        await until(
            async () =>
                await inPage<boolean>(`
                    const { store } = await import("/store.js");

                    return JSON.stringify(
                        store.state.sheet === null &&
                            store.state.conversationId === null &&
                            location.pathname === "/",
                    );
                `),
            "sheet closed and the home screen shown",
            15_000,
        );
        await until(() => app.sessionMeta(id) === undefined, "the session left the app");
        assert.equal(existsSync(uploads), false, "its uploads are gone");
        assert.equal(existsSync(logs), false, "its background logs are gone");
        await until(
            () => readPendingPurge(dataDir)?.groups[String(id)] !== undefined,
            "the purge was scheduled for the removed session",
        );
    },
);

test("a session that cannot be deleted shows why and disables the button", real, async () => {
    const busy = await createSession("Busy now");
    const realBusy = app.isBusy.bind(app);

    app.isBusy = ((candidate: ConversationId) =>
        Number(candidate) === Number(busy) || realBusy(candidate)) as typeof app.isBusy;

    try {
        await page.navigate(base);
        await waitForSelector(rowOf(busy), "busy row");
        await readyDeleteSheet();
        await openSessionMenu(page, busy);
        await page.evaluate(`
            [...document.querySelectorAll(".session-menu-item")]
                .find((each) => each.textContent.includes("Delete permanently")).click();
            return "null";
        `);
        await waitForSelector('[data-action="confirm-delete-session"]', "delete sheet");

        const sheet = await inPage<{ text: string; disabled: boolean | null }>(`
            const box = document.querySelector(".cleanup-sheet");
            const button = box.querySelector('[data-action="confirm-delete-session"]');

            return JSON.stringify({
                text: box.textContent,
                disabled: button?.disabled ?? null,
            });
        `);

        assert.match(sheet.text, /Pi is working in it\. Stop it first\./);
        assert.equal(sheet.disabled, true, "the delete button is disabled");
        await page.evaluate(`(await import("/store.js")).closeSheet(); return "null";`);
    } finally {
        app.isBusy = realBusy;
    }
});

test("the owner deletes selected active sessions from the list's selection bar", real, async () => {
    const one = await createSession("Bulk one");
    const two = await createSession("Bulk two");
    const uploads = app.managedStorage.uploadFolder(Number(two), true)!;

    writeFileSync(join(uploads, "draft.txt"), "remove me");

    await page.navigate(base);
    await waitForSelector(rowOf(one), "first row");
    await waitForSelector(rowOf(two), "second row");
    await readyDeleteSheet();

    for (const id of [one, two]) {
        await page.evaluate(`
                document.querySelector(${JSON.stringify(rowOf(id))}).dispatchEvent(
                    new MouseEvent("click", {
                        bubbles: true,
                        ctrlKey: true,
                        metaKey: true,
                    }),
                );
                return "null";
            `);
    }

    await waitForSelector(".select-bar", "selection bar");
    const labels = await inPage<string[]>(
        `return JSON.stringify([...document.querySelectorAll(".select-bar .button")].map((each) => each.textContent.trim()));`,
    );

    assert.ok(labels.includes("Delete"), "the selection bar offers Delete");

    await page.evaluate(`
            [...document.querySelectorAll(".select-bar .button")]
                .find((each) => each.textContent.trim() === "Delete").click();
            return "null";
        `);
    await waitForSelector('[data-action="confirm-delete-session"]', "delete sheet");
    assert.equal(
        await inPage<boolean>(
            `return JSON.stringify(document.querySelector(".select-bar") === null);`,
        ),
        true,
        "the selection clears",
    );

    const sheet = await inPage<string>(
        `return JSON.stringify(document.querySelector(".cleanup-sheet").textContent);`,
    );

    assert.match(sheet, /Bulk one/);
    assert.match(sheet, /Bulk two/);
    assert.match(sheet, /Delete 2 permanently/);

    await page.evaluate(`
            document.querySelector('[data-action="confirm-delete-session"]').click();
            return "null";
        `);

    await until(
        () => app.sessionMeta(one) === undefined && app.sessionMeta(two) === undefined,
        "both sessions left the app",
        20_000,
    );
    await until(
        async () =>
            await inPage<boolean>(
                `return JSON.stringify((await import("/store.js")).store.state.sheet === null);`,
            ),
        "the delete sheet closed",
        15_000,
    );
    assert.equal(existsSync(uploads), false, "the selected session's uploads are gone");

    const pending = readPendingPurge(dataDir);

    assert.ok(pending?.groups[String(one)] !== undefined, "the purge includes the first");
    assert.ok(pending?.groups[String(two)] !== undefined, "the purge includes the second");
});

test(
    "viewers and guests do not see Delete in the session sheet or the selection bar",
    real,
    async () => {
        const id = await createSession("Shared active");
        const people = [
            app.config.addUser("Delete reader", "viewer", [String(id)]),
            app.config.addUser("Delete guest", "guest", [String(id)]),
        ];
        const others: BrowserPage[] = [];

        try {
            for (const [index, person] of people.entries()) {
                const other = await browsers.open(501 + index, { viewport: DESKTOP });

                others.push(other);
                await other.navigate(`${base}/login?token=${encodeURIComponent(person.token)}`);
                await waitForSelector(".layout", "app shell loaded", other);
                await other.navigate(`${base}/s/${id}`);
                await waitForSelector(rowOf(id), "shared session row", other);
                await see(`location.pathname === "/s/${id}"`, "the shared session", other);
                assert.equal(
                    await inPage<boolean>(
                        `const { moduleSheetReady } = await import("/extension-ui.js");
                        return JSON.stringify(moduleSheetReady("session-cleanup", "delete-session"));`,
                        other,
                    ),
                    false,
                    "session-cleanup's delete sheet is not loaded",
                );

                await openSessionMenu(other, id);
                const hasDelete = await inPage<boolean>(
                    `
                    return JSON.stringify([...document.querySelectorAll(".session-menu-item")].some((each) =>
                        each.textContent.includes("Delete permanently")));
                `,
                    other,
                );

                assert.equal(hasDelete, false, "no Delete permanently in the session sheet");
                await other.evaluate(`(await import("/store.js")).closeSheet(); return "null";`);

                await other.evaluate(`
                    document.querySelector(${JSON.stringify(rowOf(id))}).dispatchEvent(
                        new MouseEvent("click", {
                            bubbles: true,
                            ctrlKey: true,
                            metaKey: true,
                        }),
                    );
                    return "null";
                `);
                await waitForSelector(".select-bar", "selection bar", other);
                const hasBarDelete = await inPage<boolean>(
                    `
                    return JSON.stringify([...document.querySelectorAll(".select-bar .button")].some((each) =>
                        each.textContent.trim() === "Delete"));
                `,
                    other,
                );

                assert.equal(hasBarDelete, false, "no Delete in the selection bar");
            }
        } finally {
            for (const other of others) {
                await other.close();
            }
        }
    },
);
