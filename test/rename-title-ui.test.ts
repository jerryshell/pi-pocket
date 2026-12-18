// The rename sheet's AI option fills the field with a title the session's own model wrote, and Save applies it.
import {
    cleanUp,
    lastText,
    loopback,
    newSession,
    openApp,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";
import { RETITLE_PROMPT } from "../src/server/titles.ts";

test("the rename sheet generates a title from the conversation and saves it", async (t) => {
    if (!findBrowser()) {
        t.skip("Chromium not installed");

        return;
    }

    const route: FauxResponseStep = (request) =>
        lastText(request as never).text.startsWith(RETITLE_PROMPT)
            ? fauxAssistantMessage([fauxText("AI Written Title")])
            : fauxAssistantMessage([fauxText(`echo: ${lastText(request as never).text}`)]);
    const app = await openApp(scriptedModel(route));
    const listen = { host: loopback, port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
    const browsers = new Browsers({
        dataDir: join(root, "rename-title"),
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
        cleanUp();
    });
    const id = await newSession(app);

    await say(app, id, "fix the login bug");
    await new Promise<void>((resolve) => server.listen(listen, resolve));
    const base = `http://${loopback}:${(server.address() as { port: number }).port}`;
    const page = await browsers.open(1);
    const ready = (condition: string) =>
        until(
            async () => (await page.evaluate(`return String(${condition})`)) === "true",
            condition,
        );

    await page.setViewport(VIEWPORTS.desktop);
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=${encodeURIComponent(`/s/${id}`)}`,
    );
    await ready(`!!document.querySelector(".prompt")`);
    await page.evaluate(`(await import("/store.js")).openSheet({ type: "rename" })`);
    await ready(`!!document.querySelector('.sheet[data-sheet="rename"] input')`);
    assert.equal(
        await page.evaluate(
            `return document.querySelector('.sheet[data-sheet="rename"] input').value`,
        ),
        "fix the login bug",
    );
    await page.evaluate(
        `[...document.querySelectorAll('.sheet[data-sheet="rename"] button')].find((each) => each.textContent.includes("Generate with AI")).click()`,
    );
    await ready(
        `document.querySelector('.sheet[data-sheet="rename"] input')?.value === "AI Written Title"`,
    );
    assert.equal(app.sessions().find((each) => each.id === Number(id))?.title, "fix the login bug");
    await page.evaluate(
        `[...document.querySelectorAll('.sheet[data-sheet="rename"] .sheet-actions button')].find((each) => each.textContent.trim() === "Save").click()`,
    );
    await until(
        () => app.sessions().find((each) => each.id === Number(id))?.title === "AI Written Title",
        "the saved title",
    );
    await ready(`!document.querySelector('.sheet[data-sheet="rename"]')`);
});
