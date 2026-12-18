// The dock lists a /compact asked for while Pi works, with its instructions and a Cancel button, until it starts or goes.
import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";
import {
    type App,
    cleanUp,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

/** A run the test holds open, until released. */
let gate: Promise<void> | undefined;

let open = () => {};

const route: FauxResponseStep = async (request) => {
    const said = JSON.stringify((request as { messages: unknown[] }).messages);

    if (said.includes("context summarization assistant")) {
        return fauxAssistantMessage([fauxText("SUMMARY of the old work")]);
    }

    const { text } = lastText(request as never);

    if (text.includes("hold this run")) {
        const waiting = gate;

        gate = undefined;

        if (waiting !== undefined) {
            await waiting;
        }
    }

    return fauxAssistantMessage([fauxText(`echo: ${text.slice(0, 200)}`)]);
};

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";

const inPage = async <T>(script: string): Promise<T> =>
    JSON.parse(await page.evaluate(script)) as T;
const see = (script: string, what: string) =>
    until(async () => await inPage<boolean>(script), what);

before(async () => {
    if (real.skip) {
        return;
    }

    app = await openApp(scriptedModel(route));
    app.settings.getCompactionSettings = () =>
        ({ enabled: true, reserveTokens: 16_384, keepRecentTokens: 50 }) as never;
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${((server.address() as { port: number } | null)?.port ?? 0).toString()}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "compaction-queue-ui-")),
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

test(
    "a queued /compact shows in the dock, with its instructions, and Cancel takes it back",
    real,
    async () => {
        const id = await newSession(app);

        await page.navigate(`${base}/s/${id}`);
        await see(
            `return JSON.stringify(document.querySelector('.composer textarea') !== null)`,
            "the session",
        );

        let releaseRun!: () => void;

        gate = new Promise<void>((resolve) => {
            releaseRun = resolve;
        });
        open = releaseRun;
        void app.commands.submit(id, owner(app), {
            text: "hold this run",
            requestId: crypto.randomUUID(),
        });
        await until(() => app.isBusy(id), "the run at work");
        await app.commands.compact(id, owner(app), "keep the plan");

        await see(
            `const row = document.querySelector('[data-part="queued-compaction"]');

        return JSON.stringify(row !== null &&
            row.textContent.includes("Compact queued") &&
            row.textContent.includes("keep the plan") &&
            row.querySelector('.queued-remove') !== null)`,
            "the queued compaction in the dock",
        );

        await page.evaluate(`
        document.querySelector('[data-part="queued-compaction"] .queued-remove').click();

        return 'null';
    `);
        await see(
            `return JSON.stringify(document.querySelector('[data-part="queued-compaction"]') === null)`,
            "the queued compaction gone after Cancel",
        );

        open();
        await until(() => !app.isBusy(id), "the run to end");
    },
);
