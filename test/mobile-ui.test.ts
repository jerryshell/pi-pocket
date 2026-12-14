import {
    type App,
    cleanUp,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import { clickNavigation } from "./navigation-click.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";
import { issueUpload } from "../src/server/upload-references.ts";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let first: ConversationId;

/** Run a script in the page and read back the JSON it returns. */
async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

type Where = {
    path: string;
    layers: number;
    sheet: string | null;
    section: string | null;
    files: boolean;
    file: string | null;
};

/** Where the app is: its address, how many layers its history entry stands for, and what is open (a menu's section too). */
const where = () =>
    inPage<Where>(`
        const { store } = await import("/store.js");

        return JSON.stringify({
            path: location.pathname,
            layers: history.state?.pocket?.layers ?? 0,
            sheet: store.state.sheet?.type ?? null,
            section: store.state.sheet?.section ?? null,
            files: document.querySelector(".files-tile:not(.leaving)") !== null,
            file: document.querySelector(".ft-view:not(.leaving) .ft-view-name")?.textContent ?? null,
        });
    `);

/** Wait until the app is where `expected` says, in the fields it names. */
async function reach(expected: Partial<Where>, what: string): Promise<void> {
    let last: Where | undefined;

    try {
        await until(async () => {
            last = await where();

            return Object.entries(expected).every(
                ([key, value]) => last![key as keyof Where] === value,
            );
        }, what);
    } catch {
        assert.fail(`${what}: the app is at ${JSON.stringify(last)}`);
    }
}

/** Back, as a phone's back gesture or button does it. */
const back = () => page.evaluate(`history.back()`);

const tap = async (selector: string) => {
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(selector)}) !== null)`,
            )) === true,
        selector,
    );
    await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
};

const row = (id: ConversationId) => `.home-list .session-row[data-id="${id}"] .session`;

/** Open the Files tile from the menu's tiles, where the top bar keeps it while it is closed. */
async function openFiles(): Promise<void> {
    await tap('.topbar [aria-label="Menu"]');
    await reach({ sheet: "menu" }, "the menu");
    await tap('.place[data-place="files"]');
}

/** The session list, freshly loaded at phone size with no panel open: each test starts from here. */
async function fresh(): Promise<void> {
    await page.setViewport(VIEWPORTS.mobile);
    await page.evaluate(`
        for (const key of Object.keys(sessionStorage)) {
            if (/^pocket\.(files|browser)/.test(key)) {
                sessionStorage.removeItem(key);
            }
        }
    `);
    // A sheet, and a panel that covers the screen (Files or the Browser), are layers of their own.
    await page.evaluate(`
        const { closeSheet } = await import("/store.js");
        const { setFilesOpen } = await import("/files-panel.js");
        const { setBrowserOpen } = await import("/browser.js");

        closeSheet();
        setFilesOpen(false);
        setBrowserOpen(false);
    `);
    await until(async () => (await where()).layers === 0, "the layers closed", 10_000);
    await page.navigate(`${base}/`);
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(row(first))}) !== null)`,
            )) === true,
        "the session list",
        20_000,
    );
}

/** Go to a session from inside the app, as a peek tile or a subagent's link does. */
const goTo = (id: ConversationId) =>
    page.evaluate(`(await import("/store.js")).navigate(${Number(id)})`);

before(async () => {
    if (chromium === undefined) {
        return;
    }

    writeFileSync(join(work, "README.md"), "# Hello\n\nA file to read.\n");
    app = await openApp(scriptedModel());
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "mobile-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    first = await newSession(app);
    page = await browsers.open(1);
    await page.setViewport(VIEWPORTS.mobile);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(row(first))}) !== null)`,
            )) === true,
        "the session list",
        20_000,
    );
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("the served SVG icon decodes as an image", real, async () => {
    const [width, height] = await inPage<[number, number]>(`
        const image = new Image();

        image.src = "/icon.svg";
        await image.decode();

        return JSON.stringify([image.naturalWidth, image.naturalHeight]);
    `);

    assert.ok(width > 0 && height > 0, "the icon has image dimensions");
});

test("a sheet enters once per opening, not on a new level or Back", real, async () => {
    // Read the CSS names even if a slow browser has already finished the animations.
    const entrance = () =>
        inPage<string[]>(`
            const sheet = document.querySelector('.sheet-host .sheet');
            const scrim = sheet.closest('.overlay');

            return JSON.stringify([getComputedStyle(scrim).animationName, getComputedStyle(sheet).animationName]);
        `);

    await fresh();
    await tap(row(first));
    await reach({ path: `/s/${first}` }, "the session");
    await tap('.topbar [aria-label="Menu"]');
    await reach({ sheet: "menu", layers: 1 }, "the menu");
    const initial = await entrance();

    assert.ok(initial.every((name) => name !== "none"));
    await clickNavigation(page, { row: "Appearance" });
    await reach({ sheet: "appearance", layers: 2 }, "Appearance over the menu");
    assert.deepEqual(await entrance(), ["none", "none"]);
    await back();
    await reach({ sheet: "menu", layers: 1 }, "back to the menu");
    assert.deepEqual(await entrance(), ["none", "none"]);
    assert.equal(
        await page.evaluate("return document.activeElement.textContent.trim()"),
        "Appearance",
    );

    await page.evaluate(`
        const { closeSheet, openSheet } = await import('/store.js');

        closeSheet();
        openSheet({ type: 'menu' });
    `);
    assert.deepEqual(await entrance(), initial);
    await back();
    await reach({ sheet: null, layers: 0, path: `/s/${first}` }, "back to the conversation");
});

test(
    "Pocket Models fits a phone and pairs the cards under Assistant on desktop",
    real,
    async () => {
        await fresh();
        await page.setViewport({ ...VIEWPORTS.mobile, width: 320 });
        await page.evaluate(`(await import("/store.js")).openSheet({ type: "models" })`);
        assert.ok(await page.waitFor({ selector: ".models-go" }));

        const layout = () =>
            inPage<{ rows: number[]; fits: boolean; full: boolean }>(`
                await document.fonts.ready;
                const body = document.querySelector(".models-sheet .sheet-body");
                const hero = body.querySelector(".models-hero");
                const cards = [...body.querySelectorAll(".models-card")];
                const fields = [body, ...body.querySelectorAll("dd")];

                return JSON.stringify({
                    rows: cards.map(card => card.offsetTop),
                    fits: fields.every(el => el.scrollWidth <= el.clientWidth),
                    full: hero.offsetWidth === body.querySelector(".models-cards").offsetWidth,
                });
            `);
        const phone = await layout();

        assert.ok(phone.fits && phone.full);
        assert.equal(new Set(phone.rows).size, 4);
        await page.setViewport(VIEWPORTS.desktop);
        const desktop = await layout();

        assert.ok(desktop.fits && desktop.full);
        const [hush, voice, pulse, guard] = desktop.rows;

        assert.equal(hush, voice);
        assert.equal(pulse, guard);
        assert.ok(hush! < pulse!);
        await page.evaluate(`(await import("/store.js")).closeSheet()`);
        await page.setViewport(VIEWPORTS.mobile);
    },
);

test("back closes the open file, then the Files tile, then leaves the session", real, async () => {
    await fresh();
    await tap(row(first));
    await reach({ path: `/s/${first}` }, "the session");
    await openFiles();
    await reach({ files: true, layers: 1 }, "the Files tile");
    await tap('.ft-row[data-path$="/README.md"]');
    await reach({ file: "README.md", layers: 2 }, "the file, over the tree");

    await back();
    await reach({ files: true, file: null, layers: 1 }, "back to the tree");
    await back();
    await reach({ files: false, layers: 0, path: `/s/${first}` }, "back to the conversation");
    await back();
    await reach({ path: "/" }, "back to the list");
});

test("Alt+E sends typing to Go to file and returns to the selected draft", real, async () => {
    const id = await newSession(app);
    const draft = "Compare these steps";

    await fresh();
    await tap(row(id));
    await reach({ path: `/s/${id}` }, "the session");
    await page.setViewport(VIEWPORTS.desktop);
    assert.ok(await page.waitFor({ selector: ".composer textarea" }));
    await page.type({ selector: ".composer textarea" }, draft);
    await page.evaluate(`document.activeElement.setSelectionRange(8, 13)`);
    await page.press("Alt+E");
    await reach({ files: true, layers: 0 }, "the Files dock");
    await page.type(undefined, "read", { append: true });
    assert.equal(await page.evaluate(`return document.activeElement.value`), "read");
    assert.ok(await page.waitFor({ selector: '.ft-row.match[title="README.md"]' }));
    await page.press("Alt+E");
    await reach({ files: false }, "back to the draft");
    const restored = await inPage(`
        const box = document.activeElement;

        return JSON.stringify([box.value, box.selectionStart, box.selectionEnd]);
    `);

    assert.deepEqual(restored, [draft, 8, 13]);
});

test("Mention returns from the file and tree to the visible draft", real, async () => {
    const id = await newSession(app);

    await fresh();
    await tap(row(id));
    await reach({ path: `/s/${id}` }, "the session");
    assert.ok(await page.waitFor({ selector: ".composer textarea" }));
    await page.type({ selector: ".composer textarea" }, "Read the opening of ");
    await openFiles();
    await tap('.ft-row[data-path$="/README.md"]');
    await reach({ file: "README.md", layers: 2 }, "the file over the tree");
    await tap('.file-tools [title="Mention it in the message box"]');
    await reach({ path: `/s/${id}`, files: false, layers: 0 }, "back to the conversation");
    await until(
        () =>
            inPage<boolean>(`
                const box = document.querySelector(".composer textarea");
                const r = box.getBoundingClientRect();

                return JSON.stringify(document.activeElement === box &&
                    document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === box &&
                    box.value === "Read the opening of @README.md " &&
                    box.selectionStart === box.value.length && box.selectionEnd === box.value.length);
            `),
        "one mention in the visible message box, with the caret after it",
    );
    await back();
    await reach({ path: "/" }, "back to the list");
});

test("Assistant opens with the focused setup action in view on a short phone", real, async () => {
    await fresh();

    try {
        await page.setViewport({ ...VIEWPORTS.mobile, width: 568, height: 320 });
        await tap('[data-assistant-trigger="rail"]');
        assert.ok(await page.waitFor({ selector: ".assistant-overlay.is-open" }));
        const visible = await inPage<boolean>(`
            const action = document.querySelector(".assistant-notice button");
            const rect = action.getBoundingClientRect();
            const x = rect.left + rect.width / 2;

            return JSON.stringify(document.activeElement === action &&
                action.contains(document.elementFromPoint(x, rect.top + 2)) &&
                action.contains(document.elementFromPoint(x, rect.bottom - 2)));
        `);

        assert.ok(visible, "the setup action has focus and is visible from top to bottom");
    } finally {
        await page.evaluate(`(await import("/assistant-mode.js")).closeAssistant()`);
        await fresh();
    }
});

test(
    "Places navigation: a scoped viewer sees Find but no file tools or owner controls",
    real,
    async () => {
        const viewer = app.config.addUser("Navigation reader", "viewer", [String(first)]);
        const guests = new Browsers({
            dataDir: mkdtempSync(join(root, "places-viewer-")),
            load: async () => undefined,
            save: () => {},
        });

        try {
            const guest = await guests.open(1);
            const places = async () =>
                JSON.parse(
                    await guest.evaluate(
                        `return JSON.stringify([...document.querySelectorAll('.nav-menu .place')].map(el => el.dataset.place))`,
                    ),
                ) as string[];

            await guest.setViewport(VIEWPORTS.mobile);
            await guest.navigate(`${base}/login?token=${encodeURIComponent(viewer.token)}`);
            await guest.navigate(`${base}/s/${first}`);
            assert.ok(await guest.waitFor({ selector: '.topbar [aria-label="Menu"]' }));
            await guest.click({ selector: '.topbar [aria-label="Menu"]' });
            assert.ok(await guest.waitFor({ selector: '.nav-menu .place[data-place="find"]' }));
            assert.deepEqual(await places(), ["find"]);
            await clickNavigation(guest, { selector: ".nav-menu .menu-all" });
            assert.ok(
                await guest.waitFor({ selector: '.nav-menu .place[data-place="artifacts"]' }),
            );

            for (const id of ["files", "changes", "pip"]) {
                assert.ok(!(await places()).includes(id), `no ${id} for the viewer`);
            }

            await guest.press("Escape");
            await clickNavigation(guest, { label: "App settings" });
            assert.ok(await guest.waitFor({ selector: '.nav-menu[aria-label="App settings"]' }));
            const settings = await guest.evaluate(
                `return document.querySelector('.nav-menu').innerText`,
            );

            assert.match(settings, /Appearance/);
            assert.doesNotMatch(settings, /Providers|Restart server|Refresh models/);
        } finally {
            await guests.closeAll({ final: true });
            app.config.removeUser(viewer.user.id);
        }
    },
);

test("a delayed Chat send clears only the draft it sent", real, async () => {
    await fresh();
    await tap(row(first));
    await reach({ path: `/s/${first}` }, "the session");
    await tap(".topbar .people-button");
    assert.ok(await page.waitFor({ selector: ".chat-compose textarea" }));
    const results = await inPage<string[][]>(`
        const { actions, drafts, store } = await import("/store.js");
        const chat = actions.chat;
        const box = document.querySelector(".chat-compose textarea");
        const button = document.querySelector(".chat-compose .send");
        const tick = () => new Promise(requestAnimationFrame);
        const edit = async (value) => {
            box.value = value;
            box.dispatchEvent(new InputEvent("input", { bubbles: true }));
            await tick();
        };
        const results = [];

        try {
            for (const replacement of ["next", "sent", null]) {
                let finish;

                actions.chat = () => new Promise((resolve) => { finish = resolve; });
                await edit("sent");
                button.click();
                await tick();

                if (replacement !== null) {
                    await edit("");
                    await edit(replacement);
                }

                finish({ ok: true });
                await tick();
                results.push([box.value, drafts.get("chat-" + store.state.conversationId)]);
            }
        } finally {
            actions.chat = chat;
        }

        return JSON.stringify(results);
    `);

    assert.deepEqual(results, [
        ["next", "next"],
        ["sent", "sent"],
        ["", ""],
    ]);
});

test(
    "a Chat notification focuses the docked Chat, an ordinary visit focuses Pi",
    real,
    async () => {
        await fresh();
        await page.setViewport(VIEWPORTS.desktop);
        const session = `${base}/s/${first}`;
        const focused = (selector: string) =>
            inPage<boolean>(`return JSON.stringify(document.activeElement.matches("${selector}"))`);

        await page.navigate(`${session}?chat=1`);
        await until(() => focused(".chat-compose textarea"), "focus in Chat");
        assert.equal(
            await page.evaluate("return location.pathname + location.search"),
            `/s/${first}`,
        );

        await page.navigate(session);
        await until(() => focused(".composer textarea"), "focus in Pi's box");
        assert.ok(await page.waitFor({ selector: ".people .chat-compose" }));
        await tap(".people-head button");
        await fresh();
    },
);

test("Chat keeps the active mention and the field visible in a short sheet", real, async () => {
    await fresh();
    await page.setViewport({ width: 568, height: 320, scale: 1, mobile: true });
    await tap(row(first));
    await reach({ path: `/s/${first}` }, "the session");
    await tap(".topbar .people-button");
    assert.ok(await page.waitFor({ selector: ".chat-compose textarea" }));
    await page.evaluate(`
        const { store } = await import("/store.js");
        const names = ["Jo", "Kay", "Lia", "Max", "Noor"];
        const users = names.map(name => ({ name, id: name, role: "guest" }));

        store.set({ users: [store.state.me, ...users] });
        await new Promise(requestAnimationFrame);
        const box = document.querySelector(".chat-compose textarea");

        box.focus();
        box.value = "@";
        box.dispatchEvent(new InputEvent("input", { bubbles: true }));
    `);
    await page.press("ArrowUp");
    await until(
        () =>
            inPage<boolean>(`
                const box = document.activeElement;
                const option = document.getElementById(box.getAttribute("aria-activedescendant"));
                const visible = (element) => {
                    const r = element.getBoundingClientRect();

                    return [2, r.height - 2].every(y =>
                        element.contains(document.elementFromPoint(r.x + r.width / 2, r.top + y)));
                };

                return JSON.stringify(!!option && option.textContent.includes("Noor") &&
                    visible(option) && visible(box) && visible(document.querySelector(".chat-compose .send")));
            `),
        "the last mention, Chat field and Send button",
    );
    await page.press("Enter");
    assert.equal(await page.evaluate("return document.activeElement.value"), "@Noor ");
    await fresh();
});

test("a session no longer shared is not kept, whatever the tab hears first", real, async () => {
    const other = await newSession(app);
    const theirs = await newSession(app);
    const guest = app.config.addUser("Ivy", "guest", [String(theirs), String(other)]);
    const owners = page;
    const guests = new Browsers({
        dataDir: mkdtempSync(join(root, "mobile-ui-guest-")),
        load: async () => undefined,
        save: () => {},
    });

    await say(app, theirs, "shared for now");

    try {
        page = await guests.open(1);
        await page.setViewport(VIEWPORTS.mobile);
        await page.navigate(`${base}/login?token=${encodeURIComponent(guest.token)}`);
        await until(
            async () =>
                (await inPage<boolean>(`
                    const { store } = await import("/store.js");

                    return JSON.stringify(store.state.me?.id === ${JSON.stringify(guest.user.id)} &&
                        store.state.sessions.some((each) => each.id === ${Number(theirs)}));
                `)) === true,
            "the guest's list",
            20_000,
        );
        await goTo(theirs);
        await until(
            async () =>
                (await inPage<boolean>(`
                    const { store } = await import("/store.js");
                    const { view, connection } = store.state;

                    return JSON.stringify(connection === "open" && view.conversation?.id === ${Number(theirs)} &&
                        view.entries.size > 0 && ![...view.entries.values()].some((each) => each.partial));
                `)) === true,
            "the shared session, whole",
        );
        await goTo(other);
        await reach({ path: `/s/${other}` }, "another session");

        await inPage<boolean>(`
            const { connect } = await import("/store.js");
            const Source = window.EventSource;

            window.__lost = 0;
            window.EventSource = class extends Source {
                constructor(url) {
                    super(url);
                    this.addEventListener("missing", (event) => {
                        window.__lost++;
                        event.stopImmediatePropagation();
                    });
                }
            };
            connect();
            window.EventSource = Source;

            return "true";
        `);
        await until(
            async () =>
                (await inPage<boolean>(`
                    const { store } = await import("/store.js");

                    return JSON.stringify(store.state.connection === "open" && store.state.view.conversation?.id === ${Number(other)});
                `)) === true,
            "connected again",
        );

        const shownAgain = await inPage<boolean>(`
            const { navigate, store } = await import("/store.js");

            navigate(${Number(theirs)});

            return JSON.stringify(store.state.view.conversation?.id === ${Number(theirs)});
        `);

        assert.ok(shownAgain, "kept while it is shared");
        await until(
            async () =>
                (await inPage<boolean>(`
                    const { store } = await import("/store.js");

                    return JSON.stringify(store.state.view.conversation?.id === ${Number(theirs)} &&
                        ![...store.state.view.entries.values()].some((each) => each.partial));
                `)) === true,
            "the session, from the server",
        );

        app.setAccess(owner(app), guest.user.id, { sessions: [String(other)] });
        await until(
            async () =>
                (await inPage<boolean>(`
                    const { store } = await import("/store.js");

                    return JSON.stringify(window.__lost > 0 && !store.state.sessions.some((each) => each.id === ${Number(theirs)}));
                `)) === true,
            "the list without it",
        );
        const keptAfter = await inPage<boolean>(`
            const { navigate, store } = await import("/store.js");

            navigate(${Number(other)});
            navigate(${Number(theirs)});

            return JSON.stringify(store.state.view.entries.size > 0);
        `);

        assert.ok(!keptAfter, "not kept once it is no longer shared");
    } finally {
        await guests.closeAll({ final: true });
        page = owners;
        app.config.removeUser(guest.user.id);
    }
});

test("the sanitizer still takes out what is unsafe, every time", real, async () => {
    await fresh();
    await goTo(first);
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify((await import("/store.js")).store.state.view.conversation?.id === ${Number(first)})`,
            ),
        "the session's view",
    );

    const unsafe = [
        "<script>window.hit = 1</script>",
        '<img src="x" onerror="window.hit = 2">',
        '<a href=" JaVaScRiPt:window.hit = 3">a</a>',
        '<div data-part="approval" class="sheet" style="position:fixed" id="app">b</div>',
        "![shot](file:///tmp/shot.png)",
    ].join("\n\n");
    const drawn = await inPage<{ first: string; second: string }>(`
        const { h, render } = await import("preact");
        const { Markdown } = await import("/ui.js");
        const draw = () => {
            const box = document.createElement("div");

            render(h(Markdown, { text: ${JSON.stringify(unsafe)}, cache: false }), box);

            return box.innerHTML;
        };
        return JSON.stringify({ first: draw(), second: draw() });
    `);

    assert.equal(drawn.second, drawn.first, "the same result each time");

    for (const gone of ["<script", "onerror", "JaVaScRiPt", "data-part=", "position:fixed"]) {
        assert.ok(!drawn.first.includes(gone), `${gone} is taken out`);
    }

    assert.match(drawn.first, /<img[^>]+src="\/api\/c\/\d+\/file\?path=%2Ftmp%2Fshot\.png"/);
    assert.equal(await inPage<unknown>(`return JSON.stringify(window.hit ?? null)`), null);
});

test(
    "a Pi-only path wraps in the Changes panel, which does not scroll sideways",
    real,
    async () => {
        await fresh();

        const sizes = await inPage<{
            tile: [number, number];
            pionly: [number, number];
            title: [number, number];
            row: [number, number];
        }>(`
        const { store } = await import("/store.js");
        const { DiffReview } = await import("/diff.js");
        const { h, render } = await import("preact");
        const tile = document.createElement("div");
        tile.className = "files-tile";
        const body = document.createElement("div");
        body.className = "files-body";
        tile.append(body);
        document.body.append(tile);
        const fetched = window.fetch;

        window.fetch = async (url, ...args) => {
            const address = String(url);

            if (address.split("?")[0].endsWith("/changes")) {
                return new Response(JSON.stringify({ repo: { root: "/tmp", head: "abc", branch: "main" },
                    more: 0, files: [], piOnly: [{ path:
                    "web/uploads/screenshot_2024_11_29_at_14_30_00_saved_from_the_browser_window.png",
                    entryId: "e1" }] }));
            }

            if (address.includes("/changes/diff?")) {
                return new Response("");
            }

            return fetched(url, ...args);
        };
        store.set({ conversationId: ${Number(first)} });
        const draw = () => render(h(DiffReview, { active: false }), body);
        const stop = store.subscribe(draw);
        draw();
        await new Promise((resolve) => setTimeout(resolve, 1500));
        stop();
        window.fetch = fetched;

        const size = (element) => [element.clientWidth, element.scrollWidth];
        const panels = {
            tile: size(tile),
            pionly: size(body.querySelector(".dr-pionly")),
            title: size(body.querySelector(".dr-pionly .group-title")),
            row: size(body.querySelector(".dr-pionly .list-item")),
        };
        tile.remove();

        return JSON.stringify(panels);
    `);

        for (const [panel, [client, scroll]] of Object.entries(sizes)) {
            assert.ok(scroll <= client, `${panel} fits the phone: ${scroll} in ${client}`);
        }

        assert.ok(sizes.pionly[1] > 0, "the Pi-only block is drawn");
    },
);

test("a commit's files fold on their own, and all at once", real, async () => {
    await fresh();

    const result = await inPage<{
        before: { files: number; folds: number; folded: boolean[]; all: string; tables: number };
        one: { folded: boolean[]; tables: number };
        all: { folded: boolean[]; all: string; tables: number };
        again: { folded: boolean[]; all: string };
    }>(`
        const { store } = await import("/store.js");
        const { DiffReview } = await import("/diff.js");
        const { h, render } = await import("preact");
        const box = document.createElement("div");
        const fetched = window.fetch;
        const patch = [
            "diff --git a/a.txt b/a.txt",
            "--- a/a.txt",
            "+++ b/a.txt",
            "@@ -1 +1 @@",
            "-old",
            "+new",
            "diff --git a/b.txt b/b.txt",
            "--- a/b.txt",
            "+++ b/b.txt",
            "@@ -1 +1 @@",
            "-one",
            "+two",
        ].join("\\n");

        window.fetch = async (url, ...args) => {
            const address = String(url);

            if (address.split("?")[0].endsWith("/changes")) {
                return new Response(JSON.stringify({ repo: { root: "/tmp", head: "abc", branch: "main" },
                    more: 0, piOnly: [], files: [] }));
            }

            if (address.includes("/commits/diff?")) {
                return new Response(patch + "\\n");
            }

            if (address.includes("/commits/remote")) {
                return new Response(JSON.stringify({ upstream: "origin/main", incoming: [], outgoing: [] }));
            }

            if (address.includes("/commits")) {
                return new Response(JSON.stringify({ commits: [{ hash: "a".repeat(40), short: "aaaaaaaa",
                    subject: "two files", author: "T", at: Date.now() / 1000 }] }));
            }

            return fetched(url, ...args);
        };
        document.body.append(box);
        store.set({ conversationId: ${Number(first)} });
        const draw = () => render(h(DiffReview, { active: false }), box);
        draw();
        const stop = store.subscribe(draw);
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        await wait(800);
        box.querySelector(".dr-history").click();
        await wait(400);
        box.querySelector(".cm-row").click();
        await wait(600);

        const cards = () => [...box.querySelectorAll(".cm-files .dv")];
        const folded = () => cards().map((card) => card.classList.contains("folded"));
        const all = () => box.querySelector(".cm-fold-all")?.textContent.trim();
        const tables = () => box.querySelectorAll(".cm-files .dv-table").length;
        const before = { files: cards().length, folds: box.querySelectorAll(".cm-files .dv-fold").length,
            folded: folded(), all: all(), tables: tables() };

        cards()[0].querySelector(".dv-fold").click();
        await wait(100);
        const one = { folded: folded(), tables: tables() };

        box.querySelector(".cm-fold-all").click();
        await wait(100);
        const every = { folded: folded(), all: all(), tables: tables() };

        box.querySelector(".cm-fold-all").click();
        await wait(100);
        const again = { folded: folded(), all: all() };

        window.fetch = fetched;
        stop();
        box.remove();

        return JSON.stringify({ before, one, all: every, again });
    `);

    assert.equal(result.before.files, 2, "the commit's two files show");
    assert.equal(result.before.folds, 2, "each with a fold of its own");
    assert.deepEqual(result.before.folded, [false, false], "both open as the commit opens");
    assert.equal(result.before.all, "Fold all");
    assert.equal(result.before.tables, 2);

    assert.deepEqual(result.one.folded, [true, false], "one file folded, the other left open");
    assert.equal(result.one.tables, 1, "a folded file draws no lines");

    assert.deepEqual(result.all.folded, [true, true], "Fold all folds every file");
    assert.equal(result.all.all, "Expand all", "and offers to open them again");
    assert.equal(result.all.tables, 0);

    assert.deepEqual(result.again.folded, [false, false], "Expand all opens every file");
    assert.equal(result.again.all, "Fold all");
});

test("Changes folds every file at once, and opens them again", real, async () => {
    await fresh();

    const result = await inPage<{
        before: { files: number; folded: boolean[]; all: string; tables: number };
        one: { folded: boolean[] };
        all: { folded: boolean[]; all: string; tables: number };
        again: { folded: boolean[]; all: string };
        viewed: { folded: boolean[]; all: string };
        viewedAll: { folded: boolean[]; all: string };
        restored: { folded: boolean[]; all: string };
    }>(`
        const { store } = await import("/store.js");
        const { DiffReview } = await import("/diff.js");
        const { h, render } = await import("preact");
        const box = document.createElement("div");
        const fetched = window.fetch;
        const patch = [
            "diff --git a/fold-a.txt b/fold-a.txt",
            "--- a/fold-a.txt",
            "+++ b/fold-a.txt",
            "@@ -1 +1 @@",
            "-old",
            "+new",
        ].join("\\n");

        window.fetch = async (url, ...args) => {
            const address = String(url);

            if (address.split("?")[0].endsWith("/changes")) {
                return new Response(JSON.stringify({ repo: { root: "/tmp", head: "fold-head", branch: "main" },
                    more: 0, piOnly: [], files: [
                        { path: "fold-a.txt", kind: "modified", version: "5:1", added: 1, removed: 1 },
                        { path: "fold-b.txt", kind: "modified", version: "5:1", added: 1, removed: 1 },
                    ] }));
            }

            if (address.includes("/changes/diff?")) {
                return new Response(patch + "\\n");
            }

            return fetched(url, ...args);
        };
        document.body.append(box);
        store.set({ conversationId: ${Number(first)} });
        const draw = () => render(h(DiffReview, { active: false }), box);
        const stop = store.subscribe(draw);
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const cards = () => [...box.querySelectorAll(".dr-files .dv")];
        const folded = () => cards().map((card) => card.classList.contains("folded"));
        const all = () => box.querySelector(".dr-fold-all")?.textContent.trim();
        const tables = () => box.querySelectorAll(".dr-files .dv-table").length;
        const loaded = async () => {
            for (let n = 0; n < 60 && tables() < 2; n++) {
                await wait(50);
            }
        };

        draw();
        await loaded();

        const before = { files: cards().length, folded: folded(), all: all(), tables: tables() };

        cards()[0].querySelector(".dv-fold").click();
        await wait(100);
        const one = { folded: folded() };

        box.querySelector(".dr-fold-all").click();
        await wait(100);
        const every = { folded: folded(), all: all(), tables: tables() };

        box.querySelector(".dr-fold-all").click();
        await wait(100);
        const again = { folded: folded(), all: all() };

        cards()[0].querySelector(".dv-viewed input").click();
        await wait(100);
        const viewed = { folded: folded(), all: all() };

        box.querySelector(".dr-fold-all").click();
        await wait(100);
        const viewedAll = { folded: folded(), all: all() };

        box.querySelector(".dr-fold-all").click();
        await wait(100);
        const restored = { folded: folded(), all: all() };

        window.fetch = fetched;
        stop();
        box.remove();

        return JSON.stringify({ before, one, all: every, again, viewed, viewedAll, restored });
    `);

    assert.equal(result.before.files, 2, "the review's two files show");
    assert.deepEqual(result.before.folded, [false, false], "both open as Changes opens");
    assert.equal(result.before.all, "Fold all");
    assert.equal(result.before.tables, 2);

    assert.deepEqual(result.one.folded, [true, false], "one file folded, the other left open");

    assert.deepEqual(result.all.folded, [true, true], "Fold all folds every file");
    assert.equal(result.all.all, "Expand all", "and offers to open them again");
    assert.equal(result.all.tables, 0);

    assert.deepEqual(result.again.folded, [false, false], "Expand all opens every file");
    assert.equal(result.again.all, "Fold all");

    assert.deepEqual(result.viewed.folded, [true, false], "a viewed file folds on its own");
    assert.equal(result.viewed.all, "Fold all", "and Fold all keeps it viewed");

    assert.deepEqual(result.viewedAll.folded, [true, true], "Fold all folds the other file");
    assert.equal(result.viewedAll.all, "Expand all");

    assert.deepEqual(
        result.restored.folded,
        [true, false],
        "Expand all leaves the viewed file folded",
    );
    assert.equal(result.restored.all, "Fold all");
});

test("History says which commits the remote has and this branch does not", real, async () => {
    await fresh();

    const result = await inPage<{
        group: string;
        subjects: string[];
        meta: string;
        files: number;
    }>(`
        const { store } = await import("/store.js");
        const { DiffReview } = await import("/diff.js");
        const { h, render } = await import("preact");
        const box = document.createElement("div");
        const fetched = window.fetch;
        const patch = [
            "diff --git a/a.txt b/a.txt",
            "--- a/a.txt",
            "+++ b/a.txt",
            "@@ -1 +1 @@",
            "-old",
            "+new",
        ].join("\\n");
        const at = Date.now() / 1000;

        window.fetch = async (url, ...args) => {
            const address = String(url);

            if (address.split("?")[0].endsWith("/changes")) {
                return new Response(JSON.stringify({ repo: { root: "/tmp", head: "abc", branch: "main" },
                    more: 0, piOnly: [], files: [] }));
            }

            if (address.includes("/commits/remote")) {
                return new Response(JSON.stringify({ upstream: "origin/main", incoming: [
                    { hash: "b".repeat(40), short: "bbbbbbbb", subject: "remote work", author: "R", at }],
                    outgoing: [{ hash: "a".repeat(40), short: "aaaaaaaa", subject: "mine", author: "T", at }] }));
            }

            if (address.includes("/commits/diff?")) {
                return new Response(patch + "\\n");
            }

            if (address.includes("/commits")) {
                return new Response(JSON.stringify({ commits: [{ hash: "a".repeat(40), short: "aaaaaaaa",
                    subject: "mine", author: "T", at }] }));
            }

            return fetched(url, ...args);
        };
        document.body.append(box);
        store.set({ conversationId: ${Number(first)} });
        const draw = () => render(h(DiffReview, { active: false }), box);
        draw();
        const stop = store.subscribe(draw);
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

        await wait(600);
        box.querySelector(".dr-history").click();
        await wait(500);

        const group = box.querySelector(".cm-group")?.textContent.replace(/\\s+/g, " ").trim() ?? "";
        const subjects = [...box.querySelectorAll(".cm-row .cm-subject")].map((each) => each.textContent);
        const meta = [...box.querySelectorAll(".cm-meta")].map((each) => each.textContent).join(" | ");
        // The remote's commit opens its own diff, as one of this branch's does.
        box.querySelector(".cm-row").click();
        await wait(500);

        const files = box.querySelectorAll(".cm-files .dv").length;

        window.fetch = fetched;
        stop();
        box.remove();

        return JSON.stringify({ group, subjects, meta, files });
    `);

    assert.equal(result.group, "Not here yet: 1 on origin/main");
    assert.deepEqual(
        result.subjects,
        ["remote work", "mine"],
        "the remote's commit, then this branch's",
    );
    assert.match(result.meta, /not pushed/, "a commit the remote does not have is marked");
    assert.equal(result.files, 1, "the remote commit's diff shows");
});

test("on a phone, the ↓ in Changes opens History at the remote's commits", real, async () => {
    // A repository whose remote someone else pushed to: the ↓ shows once the app has looked there.
    const origin = mkdtempSync(join(root, "phone-origin-"));
    const work = mkdtempSync(join(root, "phone-work-"));
    const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args], {
            cwd,
            encoding: "utf8",
        }).trim();

    git(origin, "init", "-q", "-b", "main");
    writeFileSync(join(origin, "a.txt"), "a\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-qm", "first");
    git(root, "clone", "-q", origin, work);
    writeFileSync(join(origin, "b.txt"), "b\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-qm", "remote work");

    const id = await newSession(app, work);

    await fresh();
    await tap(row(id));
    await reach({ path: `/s/${id}` }, "the session");
    await openFiles();
    await reach({ files: true }, "the Files tile");
    await tap(".files-tabs button:nth-child(2)");

    // The ↓ beside the branch is a button at the size of a thumb: a tap opens History, where the commits wait.
    await tap(".dr-summary button.branch-track.go");
    await until(
        async () =>
            (await inPage<string>(
                `return JSON.stringify(document.querySelector(".cm-group")?.textContent.trim().replace(/\\s+/g, " ") ?? "")`,
            )) === "Not here yet: 1 on origin/main",
        "the remote's commits in History",
    );

    const subjects = await inPage<string[]>(
        `return JSON.stringify([...document.querySelectorAll(".cm-row .cm-subject")].map((each) => each.textContent));`,
    );

    assert.deepEqual(subjects, ["remote work", "first"], "the remote's commit, then this branch's");
});

test("a sent HEIC photo shows the JPEG the model got", real, async () => {
    const id = await newSession(app);

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-vision" },
    });
    const photo = readFileSync(new URL("./fixtures/photo.heic", import.meta.url));
    const path = join(app.workspace.uploadDirectory(id), "photo.heic");
    const file = { path, name: "photo.heic", mime: "image/heic", size: photo.length };

    writeFileSync(path, photo);
    await issueUpload(app, id, file);
    await say(app, id, "look at this", [file]);

    await fresh();
    await goTo(id);
    await until(
        async () =>
            (await inPage<string>(
                `return JSON.stringify(document.querySelector(".thumbs .thumb img")?.alt ?? "")`,
            )) === "photo.heic",
        "the HEIC photo's thumbnail",
    );
    const thumbnail = await inPage<{ path: string; width: number }>(`
        const image = document.querySelector(".thumbs .thumb img");

        await image.decode();

        return JSON.stringify({ path: new URL(image.src).pathname, width: image.naturalWidth });
    `);

    assert.match(thumbnail.path, /\/image\/\d+\/0$/, "the image stored in the message");
    assert.ok(thumbnail.width > 0);
});
