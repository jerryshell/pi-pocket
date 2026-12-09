// Related folders: the launcher opens the sheet, and a folder typed into its picker is added and removed.
import {
    type App,
    cleanUp,
    newSession,
    openApp,
    root,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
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
const INPUT = ".launcher input";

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

async function open(): Promise<void> {
    await page.press("Control+K");
    await until(
        async () =>
            inPage<boolean>(
                `return JSON.stringify(document.activeElement === document.querySelector(${JSON.stringify(INPUT)}))`,
            ),
        "the launcher's native input focused",
    );
    await settle();
}

/** Use an input event for replacement, not key aliases which the launcher intentionally intercepts. */
async function search(text: string): Promise<void> {
    await page.evaluate(`
        const input = document.querySelector(${JSON.stringify(INPUT)});

        input.value = ${JSON.stringify(text)};
        input.dispatchEvent(new Event("input", { bubbles: true }));
    `);
    await see(
        `return JSON.stringify(document.querySelector(${JSON.stringify(INPUT)}).value === ${JSON.stringify(text)})`,
        "the new query rendered",
    );
    await settle();
}

before(async () => {
    if (real.skip) {
        return;
    }

    app = await openApp(scriptedModel());
    session = await newSession(app);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "related-folders-ui-")),
        load: async () => undefined,
        save: () => {},
        args: [
            "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4",
        ],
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

test("the related folders sheet lists a folder, adds one, and removes it", real, async () => {
    const related = join(work, "related-ui");

    mkdirSync(related, { recursive: true });
    await page.navigate(`${base}/s/${session}`);
    await see(
        `const { store } = await import('/store.js');

        return JSON.stringify(document.querySelector('.composer textarea') !== null &&
            store.state.conversationId === ${session})`,
        "the session",
    );
    await settle();
    await open();
    await search("related folders");
    await see(
        `return JSON.stringify([...document.querySelectorAll('.launcher-item')].some((row) =>
            /related folders/i.test(row.textContent)))`,
        "the launcher's Related folders action",
    );
    await page.press("Enter");
    await see(
        `return JSON.stringify(document.querySelector('.related-working') !== null)`,
        "the Related folders sheet",
    );

    // Add a folder: the picker starts in the session's working folder, and takes a path typed in.
    await page.evaluate(`
        const button = [...document.querySelectorAll('.sheet-actions .button')].find((each) =>
            each.textContent.trim() === 'Add folder');

        button.click();
        return 'null';
    `);
    await see(`return JSON.stringify(document.querySelector('.rf-picker') !== null)`, "the picker");
    await page.evaluate(`
        const input = document.querySelector('.rf-input');

        input.value = ${JSON.stringify(related)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return 'null';
    `);
    await settle();
    await page.evaluate(`
        document.querySelector('.rf-path').requestSubmit();
        return 'null';
    `);
    await see(
        `return JSON.stringify(document.querySelector('.rf-picker .primary')?.disabled === false)`,
        "the typed folder, ready to add",
    );
    await page.evaluate(`
        document.querySelector('.rf-picker .primary').click();
        return 'null';
    `);
    await see(
        `return JSON.stringify(document.querySelector('.related-row')?.textContent.includes('related-ui') === true)`,
        "the folder in the list",
    );
    await see(
        `const answer = await (await import('/store.js')).api('x/related-folders/folders/${session}');

        return JSON.stringify(answer.folders.length === 1 && answer.folders[0] === ${JSON.stringify(related)})`,
        "the list on the server",
    );

    await page.evaluate(`
        document.querySelector('.related-row .icon-button').click();
        return 'null';
    `);
    await see(
        `return JSON.stringify(document.querySelector('.related-row') === null)`,
        "the folder gone",
    );
    await see(
        `const answer = await (await import('/store.js')).api('x/related-folders/folders/${session}');

        return JSON.stringify(answer.folders.length === 0)`,
        "the empty list on the server",
    );
});

test("its top bar button stays with no folders, and the menu's places open it", real, async () => {
    await page.navigate(`${base}/s/${session}`);
    await see(
        `return JSON.stringify(document.querySelector('.topbar [data-module="related-folders"]') !== null)`,
        "the top bar's button with none",
    );
    await page.evaluate(`
        const { openSheet } = await import('/store.js');

        openSheet({ type: 'menu' });

        return 'null';
    `);
    await see(
        `return JSON.stringify([...document.querySelectorAll('.place')].some((each) =>
            each.dataset.place === 'related'))`,
        "the Related folders place",
    );
    await page.evaluate(`
        [...document.querySelectorAll('.place')]
            .find((each) => each.dataset.place === 'related').click();

        return 'null';
    `);
    await see(
        `return JSON.stringify(document.querySelector('.related-working') !== null)`,
        "the sheet from the places",
    );
});
