// Sending from the message box to the session's Kanban board: the destination chip and its menu, the card's title
// and Notes, files and quotes, Undo, failures, the phone layout, and no entry for a viewer.
import { type App, cleanUp, newSession, openApp, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;
const PHONE = { width: 390, height: 844, scale: 1, mobile: true };

let app: App;
let server: Server;
let base = "";
let browsers: Browsers;
let page: BrowserPage;
let session: ConversationId;
let viewerToken = "";

type Card = {
    id: string;
    title: string;
    notes?: string;
    attachments?: { name: string; mime: string; size: number; path: string }[];
};
type Board = { columns: Record<string, Card[]> };

const inPage = async <T>(script: string, target: BrowserPage = page): Promise<T> =>
    JSON.parse(
        await target.evaluate(`return JSON.stringify(await (async () => { ${script} })())`),
    ) as T;

const has = (selector: string, target: BrowserPage = page) =>
    inPage<boolean>(`return Boolean(document.querySelector(${JSON.stringify(selector)}))`, target);

const textOf = (selector: string, target: BrowserPage = page) =>
    inPage<string>(
        `return document.querySelector(${JSON.stringify(selector)})?.textContent.trim() ?? ""`,
        target,
    );

const waitFor = (selector: string, target: BrowserPage = page) =>
    until(() => has(selector, target), `the element ${selector}`);

const waitGone = (selector: string, target: BrowserPage = page) =>
    until(async () => !(await has(selector, target)), `no element ${selector}`);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function openPage(
    view: BrowserPage,
    token = app.config.ownerToken,
    { composer = true } = {},
): Promise<void> {
    await view.setViewport(VIEWPORTS.desktop);
    await view.navigate(`${base}/login?token=${encodeURIComponent(token)}`);
    await view.navigate(`${base}/s/${String(session)}`);
    await until(
        async () =>
            (await inPage<boolean>(
                `const { store } = await import("/store.js");
                return store.state.conversationId === ${session} &&
                    Boolean(store.state.me) &&
                    Boolean(document.querySelector(${JSON.stringify(
                        composer ? ".composer textarea" : ".view-only",
                    )}));`,
                view,
            )) === true,
        "the session's message box",
    );
    await sleep(500);
}

async function board(): Promise<Board> {
    const response = await fetch(`${base}/api/x/kanban/board?conversation=${String(session)}`, {
        headers: {
            authorization: `Bearer ${app.config.ownerToken}`,
            "x-pocket": "1",
        },
    });

    assert.equal(response.status, 200);

    return (await response.json()) as Board;
}

const inbox = async () => (await board()).columns.inbox ?? [];

async function waitInbox(check: (cards: Card[]) => boolean, what: string): Promise<Card[]> {
    let cards: Card[] = [];

    await until(async () => {
        cards = await inbox();

        return check(cards);
    }, what);

    return cards;
}

async function deleteCard(cardId: string): Promise<void> {
    const response = await fetch(
        `${base}/api/x/kanban/cards/${encodeURIComponent(cardId)}?conversation=${String(session)}`,
        {
            method: "DELETE",
            headers: {
                authorization: `Bearer ${app.config.ownerToken}`,
                "x-pocket": "1",
            },
        },
    );

    assert.equal(response.status, 200);
}

async function pickDestination(name: "Pi" | "Kanban"): Promise<void> {
    if ((await textOf(".destination-chip .destination-label")) === `To ${name}`) {
        return;
    }

    await page.click({ selector: ".destination-chip" });
    await waitFor(".destination-menu:not(.leaving)");
    // A layer opened right after a tap holds the next tap back for a moment (`back.js`).
    await sleep(340);
    const index = name === "Pi" ? 1 : 2;

    await page.click({ selector: `.destination-menu .session-menu-item:nth-of-type(${index})` });
    await until(
        async () => (await textOf(".destination-chip .destination-label")) === `To ${name}`,
        `the ${name} destination`,
    );
    await waitGone(".destination-menu");
    await sleep(320);
}

async function typeBox(value: string): Promise<void> {
    await page.evaluate(`
        const box = document.querySelector(".composer textarea");
        box.focus();
        box.value = ${JSON.stringify(value)};
        box.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
        return "null";
    `);
    await until(
        async () =>
            (await page.evaluate(`return document.querySelector(".composer textarea").value`)) ===
            value,
        "the box's words",
    );
}

async function dropFile(name: string, content = "hello"): Promise<void> {
    await page.evaluate(`
        const transfer = new DataTransfer();
        transfer.items.add(new File([${JSON.stringify(content)}], ${JSON.stringify(name)}, { type: "text/plain" }));
        document.querySelector(".composer").dispatchEvent(
            new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }),
        );
        return "null";
    `);
    await until(
        async () =>
            (await inPage<boolean>(`
                const chip = [...document.querySelectorAll(".files .chip")].find(
                    (each) => each.querySelector(".chip-name")?.textContent === ${JSON.stringify(name)},
                );
                return Boolean(chip) && !chip.querySelector(".spinner") && !chip.classList.contains("failed");`)) ===
            true,
        `the uploaded ${name}`,
    );
}

async function resetBox(): Promise<void> {
    await page.evaluate(`
        const { closeSheet, store } = await import("/store.js");
        const { dismiss } = await import("/notices.js");
        closeSheet();

        for (const notice of [...store.state.notices]) dismiss(notice.id);
        const view = store.state.view;
        store.set({ view: { ...view, live: { ...view.live, busy: false } } });

        if (document.querySelector(".destination-menu")) {
            dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        }
        for (const button of [...document.querySelectorAll(".files .chip button")]) button.click();
        for (const button of [...document.querySelectorAll(".quote-strips .icon-button, .quote-count .link")]) button.click();
        return "null";
    `);
    await waitGone(".destination-menu");
    await typeBox("");
    await pickDestination("Pi");
    await page.setViewport(VIEWPORTS.desktop);
    await sleep(320);
}

before(async () => {
    if (real.skip) {
        return;
    }

    app = await openApp(scriptedModel());
    session = await newSession(app);
    viewerToken = app.config.addUser("Vic", "viewer").token;
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "kanban-composer-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await openPage(page);
});

after(async () => {
    await browsers?.closeAll({ final: true }).catch(() => undefined);
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "the destination chip sits between Attach and Model, opens its menu without losing focus, and switches states",
    real,
    async () => {
        await resetBox();

        assert.equal(await textOf(".destination-chip .destination-label"), "To Pi");
        assert.equal(
            await inPage<boolean>(`
                const row = document.querySelector(".composer-row");
                const chip = document.querySelector(".destination-chip");
                const attach = document.querySelector(".attach-button");
                const model = document.querySelector(".model-chip");

                return Boolean(chip) && chip.closest(".composer-row") === row &&
                    row.contains(attach) && row.contains(model) &&
                    Boolean(attach.compareDocumentPosition(chip) & Node.DOCUMENT_POSITION_FOLLOWING) &&
                    Boolean(chip.compareDocumentPosition(model) & Node.DOCUMENT_POSITION_FOLLOWING);`),
            true,
            "between Attach and Model in the same row",
        );

        await page.evaluate(`
            const box = document.querySelector(".composer textarea");
            box.focus();
            return "null";
        `);
        await page.type({ selector: ".composer textarea" }, "Keep this text");
        await page.evaluate(`
            const box = document.querySelector(".composer textarea");
            box.setSelectionRange(4, 4);
            window.sendRect = document.querySelector(".send-button").getBoundingClientRect().toJSON();
            return "null";
        `);

        await page.click({ selector: ".destination-chip" });
        await waitFor(".destination-menu:not(.leaving)");

        const opened = await inPage<Record<string, unknown>>(`
            const menu = document.querySelector(".destination-menu");
            const chip = document.querySelector(".destination-chip");
            const box = document.querySelector(".composer textarea");
            const items = [...menu.querySelectorAll('[role="menuitemradio"]')];
            const rect = menu.getBoundingClientRect();
            const chipRect = chip.getBoundingClientRect();
            return {
                role: menu.getAttribute("role"),
                checked: items.map((item) => item.getAttribute("aria-checked")),
                names: items.map((item) => item.querySelector(".mode-menu-name")?.textContent),
                tips: items.map((item) => item.querySelector(".mode-menu-tip")?.textContent),
                check: items.map((item) => Boolean(item.querySelector(".icon"))),
                focused: document.activeElement === box,
                above: rect.bottom <= chipRect.top + 1,
                wide: getComputedStyle(menu).minWidth === "220px",
            };`);

        assert.deepEqual(opened, {
            role: "menu",
            checked: ["true", "false"],
            names: ["Pi", "Kanban"],
            tips: ["Message to Pi", "New card in Inbox"],
            check: [true, false],
            focused: true,
            above: true,
            wide: true,
        });

        await sleep(340);
        await page.click({ selector: ".destination-menu .session-menu-item:nth-of-type(2)" });
        await waitGone(".destination-menu");
        await until(
            async () => (await textOf(".destination-chip .destination-label")) === "To Kanban",
            "To Kanban",
        );
        await sleep(340);

        const kanban = await inPage<Record<string, unknown>>(`
            const box = document.querySelector(".composer textarea");
            const chip = document.querySelector(".destination-chip");
            const composer = document.querySelector(".composer");
            const send = document.querySelector(".send-button");
            const probe = document.createElement("div");
            document.body.append(probe);
            const color = (name) => {
                probe.style.backgroundColor = \`var(\${name})\`;
                return getComputedStyle(probe).backgroundColor;
            };
            const probeBorder = document.createElement("div");
            document.body.append(probeBorder);
            probeBorder.style.borderColor = "var(--accent-line)";
            const line = getComputedStyle(probeBorder).borderColor;
            const result = {
                text: box.value,
                selection: [box.selectionStart, box.selectionEnd],
                focused: document.activeElement === box,
                hint: document.querySelector('[data-part="kanban-hint"]')?.textContent.trim(),
                label: box.getAttribute("aria-label"),
                placeholder: box.getAttribute("placeholder"),
                sendLabel: send.getAttribute("aria-label"),
                sendTitle: send.title,
                icon: send.querySelector("path")?.getAttribute("d") ?? "",
                composer: [getComputedStyle(composer).backgroundColor, getComputedStyle(composer).borderColor],
                chip: [getComputedStyle(chip).color, getComputedStyle(chip).backgroundColor, getComputedStyle(chip).borderColor],
                accentSoft: color("--accent-soft"),
                accent: color("--accent"),
                accentLine: line,
                sendSame: JSON.stringify(send.getBoundingClientRect()) === JSON.stringify(window.sendRect),
            };
            probe.remove();
            probeBorder.remove();
            return result;`);

        assert.equal(kanban.text, "Keep this text");
        assert.deepEqual(kanban.selection, [4, 4]);
        assert.equal(kanban.focused, true);
        assert.equal(kanban.hint, "First line is the title; the rest goes in Notes.");
        assert.equal(kanban.label, "New card for Inbox");
        assert.equal(kanban.placeholder, "Card title, then notes…");
        assert.equal(kanban.sendLabel, "Add card to Inbox");
        assert.equal(kanban.sendTitle, "Add card to Inbox (Enter)");
        assert.equal(kanban.icon, "M12 5v14M5 12h14");
        assert.deepEqual(kanban.composer, [kanban.accentSoft, kanban.accentLine]);
        assert.deepEqual(kanban.chip, [kanban.accent, kanban.accentSoft, kanban.accentLine]);
        assert.equal(kanban.sendSame, true, "Send stays in its place");

        await pickDestination("Pi");
        assert.equal(await has(".composer.to-kanban"), false);
        assert.equal(await has('[data-part="kanban-hint"]'), false);
        assert.deepEqual(
            await inPage<Record<string, unknown>>(`
                const box = document.querySelector(".composer textarea");
                const send = document.querySelector(".send-button");
                return {
                    text: box.value,
                    selection: [box.selectionStart, box.selectionEnd],
                    label: box.getAttribute("aria-label"),
                    sendLabel: send.getAttribute("aria-label"),
                    sendTitle: send.title,
                };`),
            {
                text: "Keep this text",
                selection: [4, 4],
                label: "Message to Pi",
                sendLabel: "Send",
                sendTitle: "Send (Enter)",
            },
        );
        await typeBox("");
    },
);

test(
    "the destination menu works from the keyboard, Esc returns focus to the chip, and back/outside/Tab close it",
    real,
    async () => {
        await resetBox();

        // Busy so a stray Escape would show the first of the two presses that stop Pi.
        await page.evaluate(`
        const { store } = await import("/store.js");
        const { view } = store.state;
        store.set({ view: { ...view, live: { ...view.live, busy: true } } });
        document.querySelector(".destination-chip").focus();
        return "null";
    `);
        await page.press("Enter");
        await waitFor(".destination-menu:not(.leaving)");
        await until(
            async () =>
                (await inPage<boolean>(`
                const active = document.activeElement;
                return active?.getAttribute("role") === "menuitemradio" &&
                    active.querySelector(".mode-menu-name")?.textContent === "Pi" &&
                    active.getAttribute("aria-checked") === "true";`)) === true,
            "focus on the current destination",
        );

        await page.press("ArrowUp");
        assert.equal(
            await inPage<string>(
                `return document.activeElement.querySelector(".mode-menu-name").textContent`,
            ),
            "Kanban",
        );
        await page.press("ArrowUp");
        assert.equal(
            await inPage<string>(
                `return document.activeElement.querySelector(".mode-menu-name").textContent`,
            ),
            "Pi",
        );
        await page.press("ArrowDown");
        assert.equal(
            await inPage<string>(
                `return document.activeElement.querySelector(".mode-menu-name").textContent`,
            ),
            "Kanban",
        );
        await page.press("ArrowDown");
        assert.equal(
            await inPage<string>(
                `return document.activeElement.querySelector(".mode-menu-name").textContent`,
            ),
            "Pi",
        );

        await page.press("Escape");
        await waitGone(".destination-menu");
        assert.equal(
            await inPage<boolean>(
                `return document.activeElement === document.querySelector(".destination-chip")`,
            ),
            true,
        );
        assert.equal(
            await inPage<boolean>(`
            const { store } = await import("/store.js");
            return store.state.notices.some((notice) => notice.message.includes("Press Esc again"));`),
            false,
            "Esc closes the menu without counting toward stopping Pi",
        );

        // Space chooses the focused item and returns focus to the chip.
        await page.press(" ");
        await waitFor(".destination-menu:not(.leaving)");
        await page.press("ArrowDown");
        await page.press(" ");
        await waitGone(".destination-menu");
        await until(
            async () => (await textOf(".destination-chip .destination-label")) === "To Kanban",
            "To Kanban from the keyboard",
        );
        assert.equal(
            await inPage<boolean>(
                `return document.activeElement === document.querySelector(".destination-chip")`,
            ),
            true,
        );

        // ArrowDown on the chip opens the menu; Tab closes it.
        await page.press("ArrowDown");
        await waitFor(".destination-menu:not(.leaving)");
        assert.equal(
            await inPage<string>(
                `return document.activeElement.querySelector(".mode-menu-name").textContent`,
            ),
            "Kanban",
        );
        await page.press("Tab");
        await waitGone(".destination-menu");

        // A press outside closes it, and focus stays in the text box.
        await page.evaluate(`
        const box = document.querySelector(".composer textarea");
        box.focus();
        return "null";
    `);
        await page.click({ selector: ".destination-chip" });
        await waitFor(".destination-menu:not(.leaving)");
        assert.equal(
            await inPage<boolean>(
                `return document.activeElement === document.querySelector(".composer textarea")`,
            ),
            true,
        );
        await page.click({ selector: ".pane > .scroller" });
        await waitGone(".destination-menu");

        // Back closes it too.
        await page.evaluate(`document.querySelector(".destination-chip").focus(); return "null";`);
        await page.press("Enter");
        await waitFor(".destination-menu:not(.leaving)");
        await page.evaluate(`history.back(); return "null";`);
        await waitGone(".destination-menu");

        await page.evaluate(`
        const { store } = await import("/store.js");
        const { view } = store.state;
        store.set({ view: { ...view, live: { ...view.live, busy: false } } });
        return "null";
    `);
    },
);

test(
    "sending to Kanban adds an Inbox card with title, Notes, quote, file, and plain / ! @ words, then resets and Undoes",
    real,
    async () => {
        await resetBox();
        await pickDestination("Kanban");
        await typeBox("Fix the login bug\nFirst detail line\n/look !ls !!echo @mention");
        await dropFile("card-note.txt", "attached card bytes");
        await page.evaluate(`
            (await import("/store.js")).quoteReply("The quoted passage");
            return "null";
        `);
        await until(async () => await has(".quote-count"), "the quote piece");
        const before = await inbox();

        await page.click({ selector: ".send-button" });
        const cards = await waitInbox(
            (list) =>
                list.some(
                    (card) => card.title === "Fix the login bug" && card.attachments?.length === 1,
                ),
            "the new Inbox card with its attachment",
        );
        const card = cards.find((each) => each.title === "Fix the login bug")!;
        const created = cards.filter((each) => !before.some((old) => old.id === each.id));

        assert.equal(created.length, 1);
        assert.equal(
            card.notes,
            "First detail line\n/look !ls !!echo @mention\n\n> The quoted passage",
        );
        assert.equal(card.attachments?.length, 1);
        assert.equal(card.attachments?.[0]?.name, "card-note.txt");

        await until(
            async () =>
                (await page.evaluate(
                    `return document.querySelector(".composer textarea").value`,
                )) === "",
            "the box to empty",
        );
        const cleared = await inPage<Record<string, unknown>>(`
            const { store } = await import("/store.js");
            const notice = store.state.notices.find((each) => each.label === "Undo");
            return {
                chip: document.querySelector(".destination-chip .destination-label").textContent.trim(),
                label: document.querySelector(".composer textarea").getAttribute("aria-label"),
                files: document.querySelectorAll(".files .chip").length,
                quotes: document.querySelectorAll(".quote-count, .quote-strips").length,
                focused: document.activeElement === document.querySelector(".composer textarea"),
                message: notice?.message,
                life: notice?.life,
            };`);

        assert.deepEqual(cleared, {
            chip: "To Pi",
            label: "Message to Pi",
            files: 0,
            quotes: 0,
            focused: true,
            message: "Added to Inbox: “Fix the login bug”",
            life: 7000,
        });

        // Undo deletes the card and puts the words, quote, and file back, ready for Kanban.
        await page.click({ selector: ".notices .notice" });
        await until(
            async () => !(await inbox()).some((each) => each.id === card.id),
            "the card deleted",
        );
        await until(
            async () => (await textOf(".destination-chip .destination-label")) === "To Kanban",
            "the Kanban destination back",
        );
        const restored = await inPage<Record<string, unknown>>(`
            const box = document.querySelector(".composer textarea");
            return {
                text: box.value,
                files: [...document.querySelectorAll(".files .chip-name")].map((each) => each.textContent),
                quotes: document.querySelectorAll(".quote-count").length,
                focused: document.activeElement === box,
            };`);

        assert.equal(
            restored.text,
            "Fix the login bug\nFirst detail line\n/look !ls !!echo @mention\n> The quoted passage\n",
        );
        assert.deepEqual(restored.files, ["card-note.txt"]);
        assert.equal(restored.quotes, 1);
        assert.equal(restored.focused, true);

        // A card deleted elsewhere (404) still restores the words on Undo.
        await page.evaluate(`
            for (const button of [...document.querySelectorAll(".files .chip button")]) button.click();
            const box = document.querySelector(".composer textarea");
            box.value = "Gone card";
            box.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
            return "null";
        `);
        await until(
            async () =>
                (await page.evaluate(
                    `return document.querySelector(".composer textarea").value`,
                )) === "Gone card",
            "the second card's words",
        );
        await page.click({ selector: ".send-button" });
        const gone = await waitInbox(
            (list) => list.some((card) => card.title === "Gone card"),
            "the second card",
        );

        await deleteCard(gone.find((each) => each.title === "Gone card")!.id);
        await until(async () => await has(".notices .notice"), "the new card's notice");
        await page.click({ selector: ".notices .notice" });
        await until(
            async () =>
                (await page.evaluate(
                    `return document.querySelector(".composer textarea").value`,
                )) === "Gone card",
            "the words restored after a 404",
        );
        assert.equal(await textOf(".destination-chip .destination-label"), "To Kanban");
    },
);

test(
    "a busy Pi keeps its run: Kanban hides modes, keeps Stop, keeps Plan on, and sends no queue message",
    real,
    async () => {
        await resetBox();
        await pickDestination("Kanban");
        await page.evaluate(`
            (await import("/store.js")).actions.setPlan(true);
            return "null";
        `);
        await waitFor(".plan-chip.on");
        await sleep(150);
        await page.evaluate(`
            const { store } = await import("/store.js");
            const { view } = store.state;
            window.beforeQueue = view.inbox.length;
            store.set({ view: { ...view, live: { ...view.live, busy: true } } });
            return "null";
        `);
        await typeBox("Card while busy");

        const row = await inPage<Record<string, unknown>>(`
            return {
                modes: document.querySelectorAll(".mode-switch, .mode-pick").length,
                stop: Boolean(document.querySelector(".stop-button")),
                send: document.querySelector(".send-button").getAttribute("aria-label"),
                plan: document.querySelector(".plan-chip")?.getAttribute("aria-pressed"),
            };`);

        assert.deepEqual(row, { modes: 0, stop: true, send: "Add card to Inbox", plan: "true" });

        await page.click({ selector: ".send-button" });
        const cards = await waitInbox(
            (list) => list.some((card) => card.title === "Card while busy"),
            "the card sent while Pi works",
        );

        assert.equal(cards.filter((card) => card.title === "Card while busy").length, 1);
        const state = await inPage<Record<string, unknown>>(`
            const { store } = await import("/store.js");
            return {
                plan: document.querySelector(".plan-chip")?.getAttribute("aria-pressed"),
                inbox: store.state.view.inbox.length,
                before: window.beforeQueue,
                chip: document.querySelector(".destination-chip .destination-label").textContent.trim(),
            };`);

        assert.equal(state.plan, "true");
        assert.equal(state.inbox, state.before);
        assert.equal(state.chip, "To Pi");
        await page.evaluate(`
            const { actions, store } = await import("/store.js");
            await actions.setPlan(false);
            const { view } = store.state;
            store.set({ view: { ...view, live: { ...view.live, busy: false } } });
            return "null";
        `);
    },
);

test(
    "a failed card keeps the words, files, quote, and Kanban state; only-attachment cards cannot send",
    real,
    async () => {
        await resetBox();
        await pickDestination("Kanban");
        await dropFile("kept.txt");
        const tooLong = `Long card\n${"x".repeat(8100)}`;

        await typeBox(tooLong);
        await page.evaluate(`
            (await import("/store.js")).quoteReply("kept quote");
            return "null";
        `);
        await until(async () => await has(".quote-count"), "the quote piece");
        const longText = await inPage<string>(
            `return document.querySelector(".composer textarea").value`,
        );

        await page.click({ selector: ".send-button" });
        await until(
            async () =>
                await inPage<boolean>(`
                    const text = [...document.querySelectorAll(".notice-text")]
                        .map((each) => each.textContent)
                        .join("\\n");
                    return text.includes("Could not add the card: Notes are at most 8000 characters.");`),
            "the Notes length error notice",
        );
        const failed = await inPage<Record<string, unknown>>(`
            const box = document.querySelector(".composer textarea");
            return {
                text: box.value,
                files: [...document.querySelectorAll(".files .chip-name")].map((each) => each.textContent),
                quotes: document.querySelectorAll(".quote-count").length,
                chip: document.querySelector(".destination-chip .destination-label").textContent.trim(),
                kanban: document.querySelector(".composer").classList.contains("to-kanban"),
                ready: document.querySelector(".send-button").classList.contains("ready"),
                disabled: document.querySelector(".send-button").disabled,
            };`);

        assert.deepEqual(failed, {
            text: longText,
            files: ["kept.txt"],
            quotes: 1,
            chip: "To Kanban",
            kanban: true,
            ready: true,
            disabled: false,
        });
        assert.equal(
            (await inbox()).some((each) => each.title === "Long card"),
            false,
        );

        // Clear the words: a file alone does not make a card, and Send stays disabled.
        await typeBox("");
        const attachmentOnly = await inPage<Record<string, unknown>>(`
            return {
                ready: document.querySelector(".send-button").classList.contains("ready"),
                disabled: document.querySelector(".send-button").disabled,
                label: document.querySelector(".send-button").getAttribute("aria-label"),
            };`);

        assert.deepEqual(attachmentOnly, {
            ready: false,
            disabled: true,
            label: "Add card to Inbox",
        });

        // Retry with a short title succeeds and attaches the file.
        await typeBox("Retry works\nwith notes");
        await page.click({ selector: ".send-button" });
        const cards = await waitInbox(
            (list) =>
                list.some((card) => card.title === "Retry works" && card.attachments?.length === 1),
            "the retried card with its attachment",
        );
        const card = cards.find((each) => each.title === "Retry works")!;

        assert.equal(card.notes, "with notes");
        assert.equal(card.attachments?.[0]?.name, "kept.txt");
    },
);

test(
    "at 390px the destination chip stays in the row, out of More, and its menu fits the box",
    real,
    async () => {
        await resetBox();
        await page.setViewport(PHONE);
        await until(
            async () =>
                (await inPage<boolean>(
                    `return document.querySelector(".composer")?.clientWidth <= 390`,
                )) === true,
            "the phone width",
        );
        const inRow = () =>
            inPage<boolean>(`
                const chip = document.querySelector(".destination-chip");
                const r = chip.getBoundingClientRect();
                const row = document.querySelector(".composer-row");
                const rr = row.getBoundingClientRect();
                return r.width > 0 && r.left >= rr.left - 1 && r.right <= rr.right + 1 &&
                    r.bottom <= window.innerHeight && row.scrollWidth <= row.clientWidth + 1;`);

        await until(async () => await inRow(), "the chip inside the row");

        await page.click({ selector: ".more-button" });
        await waitFor(".sheet-host .more-list");
        assert.equal(
            await inPage<boolean>(`
                const text = document.querySelector(".more-list").textContent;
                return !/Destination|To Pi|To Kanban/.test(text);`),
            true,
            "the destination is not folded into More",
        );
        await page.evaluate(`(await import("/store.js")).closeSheet(); return "null";`);
        await waitGone(".sheet-host");
        await sleep(340);

        // Kanban mode while Pi works still fits one row on a phone, with no mode switch but Stop kept.
        await page.evaluate(`document.querySelector(".destination-chip").focus(); return "null";`);
        await page.press("Enter");
        await waitFor(".destination-menu:not(.leaving)");
        await page.press("ArrowDown");
        await page.press("Enter");
        await waitGone(".destination-menu");
        await until(
            async () => (await textOf(".destination-chip .destination-label")) === "To Kanban",
            "To Kanban on the phone",
        );
        await page.evaluate(`
            const { store } = await import("/store.js");
            const { view } = store.state;
            store.set({ view: { ...view, live: { ...view.live, busy: true } } });
            return "null";
        `);
        await waitFor(".stop-button");
        await until(async () => await inRow(), "the Kanban chip inside the row");
        assert.equal(await has(".mode-pick"), false);
        assert.equal(await has(".mode-switch"), false);

        await page.evaluate(`document.querySelector(".destination-chip").focus(); return "null";`);
        await page.press("Enter");
        await waitFor(".destination-menu:not(.leaving)");
        await sleep(340);
        const menu = await inPage<{
            top: number;
            bottom: number;
            left: number;
            right: number;
            width: number;
            minWidth: string;
            chipTop: number;
            rowWidth: number;
        }>(`
            const element = document.querySelector(".destination-menu");
            const rect = element.getBoundingClientRect();
            const chip = document.querySelector(".destination-chip").getBoundingClientRect();
            return {
                top: rect.top,
                bottom: rect.bottom,
                left: rect.left,
                right: rect.right,
                width: rect.width,
                minWidth: getComputedStyle(element).minWidth,
                chipTop: chip.top,
                rowWidth: document.querySelector(".composer-row").getBoundingClientRect().width,
            };`);

        assert.ok(menu.bottom <= menu.chipTop + 1, "the menu opens upward");
        assert.ok(menu.width >= 220 && menu.width <= Math.min(268, menu.rowWidth - 16) + 1);
        assert.equal(menu.minWidth, "220px");
        assert.ok(menu.left >= 0 && menu.right <= 390);

        await page.press("Escape");
        await waitGone(".destination-menu");
        await page.evaluate(`
            const { store } = await import("/store.js");
            const { view } = store.state;
            store.set({ view: { ...view, live: { ...view.live, busy: false } } });
            return "null";
        `);
        await pickDestination("Pi");
    },
);

test("a viewer sees no destination chip", real, async () => {
    const guests = new Browsers({
        dataDir: mkdtempSync(join(root, "kanban-composer-viewer-")),
        load: async () => undefined,
        save: () => {},
    });

    try {
        const guest = await guests.open(1);

        await openPage(guest, viewerToken, { composer: false });
        assert.equal(await has(".view-only", guest), true);
        assert.equal(await has(".destination-chip", guest), false);
        assert.equal(await has(".composer", guest), false);
    } finally {
        await guests.closeAll({ final: true });
    }
});
