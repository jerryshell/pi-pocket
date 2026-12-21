// The session menu opens the export sheet, whose four links download each format of the open session.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import {
    cleanUp,
    loopback,
    newSession,
    openApp,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

test("the session menu exports a conversation in four formats", async (t) => {
    if (!findBrowser()) {
        t.skip("Chromium not installed");

        return;
    }

    const app = await openApp(scriptedModel());
    const listen = { host: loopback, port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
    const browsers = new Browsers({
        dataDir: join(root, "export-ui"),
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

    await say(app, id, "prepare the export");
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
    await page.evaluate(
        `(await import("/store.js")).openSheet({ type: "menu", section: "commands" });`,
    );
    await ready(`!!document.querySelector(".nav-menu")`);
    await page.evaluate(
        `[...document.querySelectorAll(".nav-menu button")].find((each) => each.textContent.includes("Export conversation")).click();`,
    );
    await ready(`!!document.querySelector('.sheet[data-sheet="export"]')`);
    const links = JSON.parse(
        await page.evaluate(`
            return JSON.stringify(
                [...document.querySelectorAll('[data-section="export-formats"] a')].map((link) => ({
                    href: link.getAttribute("href"),
                    download: link.hasAttribute("download"),
                    label: link.querySelector("span")?.textContent,
                })),
            );
        `),
    ) as { href: string; download: boolean; label: string }[];

    assert.deepEqual(
        links.map((each) => each.label),
        ["Markdown", "HTML page", "JSON", "ZIP bundle"],
    );
    assert.ok(links.every((each) => each.download));
    assert.deepEqual(
        links.map((each) => each.href),
        ["markdown", "html", "json", "zip"].map((format) => `/api/c/${id}/export?format=${format}`),
    );
});
