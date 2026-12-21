// The session menu opens the export sheet, whose five links download each format of the open session.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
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

test("the session menu exports a conversation in five formats", async (t) => {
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
        ["Markdown", "HTML page", "JSON", "JSONL", "ZIP bundle"],
    );
    assert.ok(links.every((each) => each.download));
    assert.deepEqual(
        links.map((each) => each.href),
        ["markdown", "html", "json", "jsonl", "zip"].map(
            (format) => `/api/c/${id}/export?format=${format}`,
        ),
    );

    const exported = await page.evaluate(
        `return await fetch("/api/c/${id}/export?format=html").then((response) => response.text());`,
    );
    const file = join(root, "export-viewer.html");

    writeFileSync(file, exported);
    const viewer = await browsers.open(2);

    await viewer.setViewport(VIEWPORTS.desktop);

    const opened = await viewer.navigate(pathToFileURL(file).href);

    assert.equal(opened.error, undefined);
    await until(
        async () =>
            (await viewer.evaluate(
                `return String(/^\\d+ \\/ \\d+ entries$/.test(document.getElementById("tree-status").textContent))`,
            )) === "true",
        "the export viewer filtered its sidebar",
    );
    await viewer.evaluate(`document.querySelector('[data-filter="user-only"]').click();`);

    const visible = Number(
        await viewer.evaluate(
            `return Array.from(document.querySelectorAll(".tree-node")).filter((node) => !node.hidden).length`,
        ),
    );

    assert.equal(visible, 1);
    await viewer.evaluate(`document.querySelector('[data-action="toggle-thinking"]').click();`);
    assert.equal(
        await viewer.evaluate(`return String(document.body.classList.contains("hide-thinking"))`),
        "true",
    );
    await viewer.evaluate(
        `document.querySelector('[data-action="toggle-hidden-messages"]').click();`,
    );
    assert.equal(
        await viewer.evaluate(
            `return String(document.body.classList.contains("show-hidden-messages"))`,
        ),
        "true",
    );
});
