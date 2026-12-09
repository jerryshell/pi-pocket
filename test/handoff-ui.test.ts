// The handoff sheet: a session's actions open it, its note goes into the worker's brief, and the transcript shows the
// context starting again, named for the worker that has the task (`handoff.ts`).
import {
    type App,
    cleanUp,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;
const NOTE = "Finish the last two webhooks, then run pnpm test:unit.";
const BRIEF = "## Goal\nFinish the migration of the webhooks.";

/** A request the test holds open: the run it belongs to stays busy until it is released. */
let gate: Promise<void> | undefined;

let open = () => {};

const route: FauxResponseStep = async () => {
    if (gate !== undefined) {
        const waiting = gate;

        gate = undefined;
        await waiting;
    }

    return fauxAssistantMessage([fauxText(BRIEF)]);
};

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let session: ConversationId;

const inPage = async <T>(script: string): Promise<T> =>
    JSON.parse(await page.evaluate(script)) as T;
const see = (script: string, what: string) =>
    until(async () => await inPage<boolean>(script), what);

const settle = () =>
    page.evaluate(`
        await Promise.all(document.getAnimations()
            .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
            .map((animation) => animation.finished.catch(() => {})));
        for (let frame = 0; frame < 3; frame++) {
            await new Promise((resolve) => requestAnimationFrame(resolve));
        }
    `);

const workerOf = (id: ConversationId) =>
    app.sessions().find((each) => each.linkedFrom?.id === Number(id));

before(async () => {
    if (real.skip) {
        return;
    }

    app = await openApp(scriptedModel(route));
    session = await newSession(app, work);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "handoff-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport(VIEWPORTS.desktop);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify((await import("/store.js")).store.state.me?.role === "owner")`,
            )) === true,
        "signed in",
    );
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("a session's actions open the handoff sheet, and it hands the task over", real, async () => {
    await page.navigate(`${base}/s/${session}`);
    await see(
        `const { store } = await import('/store.js');

        return JSON.stringify(document.querySelector('.composer textarea') !== null &&
            store.state.conversationId === ${session})`,
        "the session",
    );
    await settle();

    // The session's own actions, as a right-click on its row opens them.
    await page.navigate(`${base}/`);
    await see(
        `return JSON.stringify(document.querySelector('.session-row[data-id="${session}"] .session') !== null)`,
        "the session's row",
    );
    await page.evaluate(`
        document.querySelector('.session-row[data-id="${session}"] .session').dispatchEvent(
            new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 120 }),
        );

        return 'null';
    `);
    await see(
        `return JSON.stringify([...document.querySelectorAll('.session-menu-item')].some((each) =>
            each.textContent.includes('Hand off this task')))`,
        "the handoff action",
    );
    await page.evaluate(`
        [...document.querySelectorAll('.session-menu-item')]
            .find((each) => each.textContent.includes('Hand off this task')).click();

        return 'null';
    `);

    const field = `[aria-label="What the worker should know"]`;

    await see(
        `return JSON.stringify(document.querySelector(${JSON.stringify(field)}) !== null)`,
        "the handoff sheet",
    );
    await page.evaluate(`
        const box = document.querySelector(${JSON.stringify(field)});

        box.value = ${JSON.stringify(NOTE)};
        box.dispatchEvent(new Event('input', { bubbles: true }));

        return 'null';
    `);
    await settle();
    await page.evaluate(`
        [...document.querySelectorAll('.sheet-actions .button')]
            .find((each) => each.textContent.trim() === 'Hand off').click();

        return 'null';
    `);

    await until(() => workerOf(session) !== undefined, "the worker", 20_000);
    const worker = workerOf(session)!;

    // The app knows the worker, and the transcript starts at the new context.
    await page.navigate(`${base}/s/${session}`);
    await see(
        `return JSON.stringify(document.querySelector('.composer textarea') !== null)`,
        "the session",
    );
    await see(
        `const { store } = await import('/store.js');

        return JSON.stringify(store.state.sessions.some((each) =>
            each.linkedFrom?.id === ${session} && each.title === ${JSON.stringify(worker.title)}))`,
        "the worker in the app's sessions",
    );
    const head = await inPage<string>(
        `return JSON.stringify(document.querySelector('.divider')?.textContent ?? '')`,
    );

    assert.match(head, /Show earlier messages/, "the context starts again, above the old messages");

    // And the worker's brief carries the note as it was written.
    const brief = (await modelTexts(app, worker.id as ConversationId)).join("\n");

    assert.match(brief, /<linked-session-message>/);
    assert.ok(brief.includes(NOTE), "the note, word for word");
});

test("the top bar hands the running task off", real, async () => {
    const id = await newSession(app, work);

    gate = new Promise((release) => {
        open = release;
    });
    void app.commands.submit(id, owner(app), {
        text: "keep the run busy",
        requestId: crypto.randomUUID(),
    });

    await page.navigate(`${base}/s/${id}`);
    await see(
        `return JSON.stringify(document.querySelector('.topbar [aria-label="Hand off this task"]') !== null)`,
        "the top bar's handoff button",
    );
    await page.evaluate(`
        document.querySelector('.topbar [aria-label="Hand off this task"]').click();

        return 'null';
    `);
    await see(
        `return JSON.stringify(document.querySelector('[aria-label="What the worker should know"]') !== null)`,
        "the handoff sheet",
    );

    // The run comes back as the stop lands on it.
    open();
    await settle();
    await page.evaluate(`
        [...document.querySelectorAll('.sheet-actions .button')]
            .find((each) => each.textContent.trim() === 'Hand off').click();

        return 'null';
    `);

    await until(() => workerOf(id) !== undefined, "the worker", 20_000);
    await until(() => !app.isBusy(id), "the stopped run");
    assert.equal(workerOf(id)!.cwd, work);
});

test("the top bar and the menu's places offer the handoff", real, async () => {
    const id = await newSession(app, work);

    await page.navigate(`${base}/s/${id}`);
    await see(
        `return JSON.stringify(document.querySelector('.topbar [aria-label="Hand off this task"]') !== null)`,
        "the top bar's button while idle",
    );

    await page.evaluate(`
        const { openSheet } = await import('/store.js');

        openSheet({ type: 'menu' });

        return 'null';
    `);
    await see(
        `return JSON.stringify([...document.querySelectorAll('.place')].some((each) =>
            each.dataset.place === 'handoff'))`,
        "the Hand off place",
    );
    await page.evaluate(`
        [...document.querySelectorAll('.place')]
            .find((each) => each.dataset.place === 'handoff').click();

        return 'null';
    `);
    await see(
        `return JSON.stringify(document.querySelector('[aria-label="What the worker should know"]') !== null)`,
        "the sheet from the places",
    );
});

test("the message box waits while the task is handed off", real, async () => {
    const id = await newSession(app, work);

    await page.navigate(`${base}/s/${id}`);
    await see(
        `return JSON.stringify(document.querySelector('.composer textarea') !== null)`,
        "the session",
    );
    await page.evaluate(`
        const box = document.querySelector('.composer textarea');

        box.value = 'a message for after the handoff';
        box.dispatchEvent(new Event('input', { bubbles: true }));

        return 'null';
    `);
    await see(
        `return JSON.stringify(document.querySelector('[data-part="send-button"]')?.disabled === false)`,
        "the send button, ready",
    );

    gate = new Promise((release) => {
        open = release;
    });
    void app.commands.handoff(id, owner(app), { requestId: "ui-waits" });

    await see(
        `return JSON.stringify(document.querySelector('.handoff-bar') !== null)`,
        "the handoff bar",
    );
    await see(
        `return JSON.stringify(document.querySelector('[data-part="send-button"]')?.disabled === true)`,
        "the send button, off while handing off",
    );

    open();
    await see(
        `return JSON.stringify(document.querySelector('.handoff-bar') === null)`,
        "the bar gone, its context started",
    );
    await until(() => workerOf(id) !== undefined, "the worker", 20_000);
});
