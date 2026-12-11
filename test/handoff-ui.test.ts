// The sheet that starts a subagent. A session's actions, the top bar, and the menu's places open it, its instruction
// goes into the worker's brief, and this session keeps its run and its context across it (`handoff.ts`).
import {
    type App,
    cleanUp,
    context,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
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
const SUMMARY = "## Goal\nFinish the migration of the webhooks.";
const ANSWER = "Migrated the last two webhooks.";
/** The instruction's first words, as the route finds a summary request. */
const ASKED = "The messages above are a conversation to summarize";

/** A request the test holds open: the run it belongs to stays busy until it is released. */
let gate: Promise<void> | undefined;

let open = () => {};

const route: FauxResponseStep = async (request) => {
    const said = JSON.stringify((request as { messages: unknown[] }).messages);

    const wait = async () => {
        const waiting = gate;

        gate = undefined;

        if (waiting !== undefined) {
            await waiting;
        }
    };

    if (said.includes(ASKED)) {
        await wait();

        return fauxAssistantMessage([fauxText(SUMMARY)]);
    }

    if (said.includes("## What to do")) {
        return fauxAssistantMessage([fauxText(ANSWER)]);
    }

    await wait();

    return fauxAssistantMessage([fauxText("Short answer.")]);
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

const INSTRUCTION = '[aria-label="What the subagent should do"]';

/** Fill the sheet's instruction and start it. */
async function startFromSheet(text: string): Promise<void> {
    await page.evaluate(`
        const box = document.querySelector(${JSON.stringify(INSTRUCTION)});

        box.value = ${JSON.stringify(text)};
        box.dispatchEvent(new Event('input', { bubbles: true }));

        return 'null';
    `);
    await settle();
    await page.evaluate(`
        [...document.querySelectorAll('.sheet-actions .button')]
            .find((each) => each.textContent.trim() === 'Start it').click();

        return 'null';
    `);
}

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
    base = `http://127.0.0.1:${((server.address() as { port: number } | null)?.port ?? 0).toString()}`;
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

test("a session's actions start a subagent, and this session's context stays", real, async () => {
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
            each.textContent.includes('Start a subagent')))`,
        "the subagent action",
    );
    await page.evaluate(`
        [...document.querySelectorAll('.session-menu-item')]
            .find((each) => each.textContent.includes('Start a subagent')).click();

        return 'null';
    `);
    await see(
        `return JSON.stringify(document.querySelector(${JSON.stringify(INSTRUCTION)}) !== null)`,
        "the subagent sheet",
    );

    await startFromSheet(NOTE);
    await until(() => workerOf(session) !== undefined, "the worker", 20_000);

    const worker = workerOf(session)!;

    // The app knows the worker, and this session's transcript was not reset.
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

    assert.doesNotMatch(head, /Show earlier messages/, "no new context started");

    const entries = await (await app.conversation(session)).entries({}, 500, undefined, context);

    assert.ok(
        !entries.items.some((entry) => entry.kind === "pi.reset"),
        "no new context in the session's entries",
    );

    // And the worker's brief carries the instruction as it was written.
    const brief = (await modelTexts(app, worker.id as ConversationId)).join("\n");

    assert.match(brief, /<linked-session-message>/);
    assert.ok(brief.includes(NOTE), "the instruction, word for word");
    assert.match(brief, /## What to do/);
});

test("the top bar starts one while the session is at work, and the run goes on", real, async () => {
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
        `return JSON.stringify(document.querySelector('.topbar [aria-label="Start a subagent"]') !== null)`,
        "the top bar's subagent button",
    );
    await page.evaluate(`
        document.querySelector('.topbar [aria-label="Start a subagent"]').click();

        return 'null';
    `);
    await see(
        `return JSON.stringify(document.querySelector(${JSON.stringify(INSTRUCTION)}) !== null)`,
        "the subagent sheet",
    );

    await startFromSheet(NOTE);
    await until(() => workerOf(id) !== undefined, "the worker", 20_000);

    // The run that was at work was never stopped: it is still the session's, and it answers when it can.
    assert.equal(await app.isBusy(id), true, "the run goes on");
    assert.equal(workerOf(id)!.cwd, work);

    open();
    await until(() => !app.isBusy(id), "the run's answer");
});

test("the message box stays usable while the brief is written", real, async () => {
    const id = await newSession(app);

    // One answer on record, so the brief is a summary the cache can serve, and this test can hold it open.
    await say(app, id, "migrate the webhooks");
    await page.navigate(`${base}/s/${id}`);
    await see(
        `return JSON.stringify(document.querySelector('.composer textarea') !== null)`,
        "the session",
    );
    await page.evaluate(`
        const box = document.querySelector('.composer textarea');

        box.value = 'a message while a subagent starts';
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
    void app.commands.handoff(id, owner(app), { requestId: "ui-open", note: NOTE });

    await see(
        `return JSON.stringify(document.querySelector('.handoff-bar') !== null)`,
        "the subagent bar",
    );
    await see(
        `return JSON.stringify(document.querySelector('[data-part="send-button"]')?.disabled === false)`,
        "the send button, still ready",
    );

    open();
    await see(
        `return JSON.stringify(document.querySelector('.handoff-bar') === null)`,
        "the bar gone, the subagent started",
    );
    await until(() => workerOf(id) !== undefined, "the worker", 20_000);
});

test("the top bar and the menu's places offer it", real, async () => {
    const id = await newSession(app, work);

    await page.navigate(`${base}/s/${id}`);
    await see(
        `return JSON.stringify(document.querySelector('.topbar [aria-label="Start a subagent"]') !== null)`,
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
        "the Start a subagent place",
    );
    await page.evaluate(`
        [...document.querySelectorAll('.place')]
            .find((each) => each.dataset.place === 'handoff').click();

        return 'null';
    `);
    await see(
        `return JSON.stringify(document.querySelector(${JSON.stringify(INSTRUCTION)}) !== null)`,
        "the sheet from the places",
    );
});
