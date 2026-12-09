// The handoff sheet: a session's actions open it, its note goes into the worker's brief, and the transcript shows the
// context starting again, named for the worker that has the task (`handoff.ts`).
import {
    type App,
    cleanUp,
    modelTexts,
    newSession,
    openApp,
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

    app = await openApp(scriptedModel());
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
