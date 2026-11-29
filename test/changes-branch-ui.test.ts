// Changes reviews a folder of repositories one at a time: the chips pick the repository, and the selected
// repository's branch in the head is the one button that switches it, with the picker it opens.
import { type App, cleanUp, newSession, openApp, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let session: ConversationId;
const folder = join(root, "changes-branch-ui");
const one = join(folder, "one");
const two = join(folder, "two");

const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args], {
        cwd,
        encoding: "utf8",
    }).trim();
const inPage = async <T>(script: string): Promise<T> =>
    JSON.parse(await page.evaluate(script)) as T;

before(async () => {
    if (real.skip !== false) {
        return;
    }

    for (const path of [one, two]) {
        mkdirSync(path, { recursive: true });
        git(path, "init", "-q", "-b", "main");
        writeFileSync(join(path, "a.txt"), "a\n");
        git(path, "add", "-A");
        git(path, "commit", "-qm", "first");
    }

    git(one, "branch", "next");

    app = await openApp(scriptedModel());
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    session = await newSession(app, folder);
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "changes-branch-ui-browser-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport({ ...VIEWPORTS.desktop, width: 1440, height: 900 });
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
    "a repository chip picks it, and the head branch is the only branch button",
    real,
    async () => {
        await page.navigate(`${base}/s/${session}`);
        assert.ok(await page.waitFor({ selector: ".changes-button", timeoutMs: 15_000 }));
        await page.evaluate(`document.querySelector(".changes-button")?.click(); return "ok";`);
        assert.ok(await page.waitFor({ selector: ".dr-repo", timeoutMs: 20_000 }));
        await page.evaluate(`
        const chip = [...document.querySelectorAll(".dr-repo")]
            .find((each) => each.querySelector(".dr-repo-name")?.textContent === "one");
        chip?.click();
        return "ok";
    `);
        assert.ok(
            await page.waitFor({ selector: ".dr-summary button.dr-branch", timeoutMs: 15_000 }),
        );

        const chips = await inPage<{
            count: number;
            nestedButtons: number;
            branchTag: string;
            headerTag: string;
            headerTitle: string;
            headerText: string;
        }>(`
        const all = [...document.querySelectorAll(".dr-repo")];
        const header = document.querySelector(".dr-summary .dr-branch");

        return JSON.stringify({
            count: all.length,
            nestedButtons: all.reduce((sum, chip) => sum + chip.querySelectorAll("button").length, 0),
            branchTag: all[0]?.querySelector(".dr-repo-branch")?.tagName ?? "",
            headerTag: header?.tagName ?? "",
            headerTitle: header?.title ?? "",
            headerText: header?.textContent.trim() ?? "",
        });
    `);

        assert.equal(chips.count, 2, "both repositories are chips");
        assert.equal(
            chips.nestedButtons,
            0,
            "a chip is one button, with no branch button inside it",
        );
        assert.equal(chips.branchTag, "SPAN", "a chip's branch is text");
        assert.equal(chips.headerTag, "BUTTON", "the head's branch is the branch control");
        assert.equal(chips.headerTitle, "Switch the branch of one");
        assert.equal(chips.headerText, "main");

        await page.evaluate(
            `document.querySelector(".dr-summary button.dr-branch")?.click(); return "ok";`,
        );
        assert.ok(await page.waitFor({ selector: ".branch-picker", timeoutMs: 15_000 }));
        await until(
            async () =>
                (
                    await inPage<string>(
                        `return JSON.stringify(document.querySelector(".branch-picker .branch-head")?.textContent.trim() ?? "")`,
                    )
                ).includes("main"),
            "the repository's branches",
        );

        const picker = await inPage<{ repo: string; head: string }>(`
        const box = document.querySelector(".branch-picker");

        return JSON.stringify({
            repo: box?.querySelector(".branch-repo")?.textContent.trim() ?? "",
            head: box?.querySelector(".branch-head")?.textContent.trim() ?? "",
        });
    `);

        assert.equal(picker.repo, "one");
        assert.match(picker.head, /main/);

        await until(
            async () =>
                (
                    await inPage<string>(
                        `return JSON.stringify([...document.querySelectorAll(".branch-picker .pop-menu-row-name")].map((each) => each.textContent.trim()))`,
                    )
                ).includes("next"),
            "the next branch",
        );
        await page.evaluate(`
        const row = [...document.querySelectorAll(".branch-picker .pop-menu-row")]
            .find((each) => each.querySelector(".pop-menu-row-name")?.textContent.trim() === "next");
        row?.click();
        return "ok";
    `);
        await until(
            async () =>
                (await inPage<string>(
                    `return JSON.stringify(document.querySelector(".dr-summary .dr-branch")?.textContent.trim() ?? "")`,
                )) === "next",
            "the selected repository's new branch",
        );
        assert.equal(
            git(one, "branch", "--show-current"),
            "next",
            "the chosen repository switched",
        );
        assert.equal(git(two, "branch", "--show-current"), "main", "the other repository stayed");
    },
);
