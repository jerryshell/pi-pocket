// Kanban board's page in a real Chromium: four columns, adding and editing cards, moving and ordering them, updates
// from another client, deleting, and the phone layout's tabs.
import { type App, cleanUp, newSession, openApp, root, scriptedModel, until } from "./helpers.ts";
import { clickNavigation } from "./navigation-click.ts";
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

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let session: ConversationId;

const inPage = async <T>(script: string): Promise<T> =>
    JSON.parse(await page.evaluate(script)) as T;
const has = (selector: string) =>
    inPage<boolean>(
        `return JSON.stringify(document.querySelector(${JSON.stringify(selector)}) !== null)`,
    );
const textOf = (selector: string) =>
    inPage<string>(
        `return JSON.stringify(document.querySelector(${JSON.stringify(selector)})?.textContent.trim() ?? "")`,
    );
const titlesIn = (column: string) =>
    inPage<string[]>(
        `return JSON.stringify([...document.querySelectorAll(${JSON.stringify(`.kanban-col.kanban-${column} .kanban-card-title`)})].map((each) => each.textContent.trim()))`,
    );

/** Wait for the page's own finite animations and past the tap guard, as other browser tests do. */
async function settle(): Promise<void> {
    await until(
        async () =>
            await inPage<boolean>(
                `return JSON.stringify(document.getAnimations().every((each) => each.effect?.getComputedTiming().endTime === Infinity || each.playState !== "running" || each.effect?.target?.closest?.(".notices")))`,
            ),
        "animations to finish",
    );
    await new Promise((resolve) => setTimeout(resolve, 450));
}

async function click(selector: string): Promise<void> {
    await page.click({ selector });
}

async function clickText(selector: string, text: string): Promise<void> {
    const found = await inPage<boolean>(`
        const button = [...document.querySelectorAll(${JSON.stringify(selector)})]
            .find((each) => each.textContent.trim() === ${JSON.stringify(text)});

        if (!button) {
            return JSON.stringify(false);
        }

        button.click();

        return JSON.stringify(true);
    `);

    assert.equal(found, true, `there is a ${selector} named ${text}`);
}

async function openBoard(): Promise<void> {
    await click('.desktop-rail [data-nav="tools"]');
    await until(() => has('.nav-menu .rail-ext[title="Kanban"]'), "the kanban rail button");
    await clickNavigation(page, { selector: '.nav-menu .rail-ext[title="Kanban"]' });
    await until(() => has(".ext-panel .kanban-page"), "the kanban panel");
    await settle();
}

async function addCard(column: string, title: string): Promise<void> {
    if (!(await has(`.kanban-${column} .kanban-new-input`))) {
        await click(`.kanban-${column} .kanban-add`);
    }

    await until(() => has(`.kanban-${column} .kanban-new-input`), "the new card field");
    await click(`.kanban-${column} .kanban-new-input`);
    await page.type({ selector: `.kanban-${column} .kanban-new-input` }, title);
    await page.press("Enter");
    await until(async () => (await titlesIn(column)).includes(title), `the card "${title}"`);
}

async function openCard(column: string, title: string): Promise<void> {
    const opened = await inPage<boolean>(`
        const card = [...document.querySelectorAll(${JSON.stringify(`.kanban-${column} .kanban-card`)})]
            .find((each) => each.textContent.trim() === ${JSON.stringify(title)});

        if (!card) {
            return JSON.stringify(false);
        }

        card.click();

        return JSON.stringify(true);
    `);

    assert.equal(opened, true, `there is a card "${title}" in ${column}`);
    await until(() => has(".sheet .kanban-sheet"), "the task sheet");
    await settle();
}

before(async () => {
    if (chromium === undefined) {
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
        dataDir: mkdtempSync(join(root, "kanban-ui-")),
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
    await page.navigate(`${base}/s/${String(session)}`);
    await until(() => has(".composer"), "the message box");
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "the board shows four columns, adds cards, edits notes, moves, orders, deletes, and hears another client",
    real,
    async () => {
        // The board is one tap away in a session: top bar, message box, and the session menu.
        await until(
            () => has('.ext-top-button[data-module="kanban"]'),
            "the kanban top bar button",
        );
        assert.equal(await has('.ext-composer-button[data-module="kanban"]'), true);

        await openBoard();
        assert.equal(
            await inPage<boolean>(
                `const panel = document.querySelector(".ext-panel").getBoundingClientRect();
                return JSON.stringify(panel.width < window.innerWidth && panel.height <= window.innerHeight + 1 && document.querySelector(".composer") !== null)`,
            ),
            true,
            "the board opens beside the conversation, not over it",
        );
        assert.equal(
            await inPage<number>(
                `return JSON.stringify(document.querySelectorAll('.ext-top-button[data-module="kanban"]').length)`,
            ),
            1,
            "one top bar button",
        );

        assert.deepEqual(
            await inPage<string[]>(
                `return JSON.stringify([...document.querySelectorAll(".kanban-col-head h3")].map((each) => each.textContent.trim()))`,
            ),
            ["Inbox", "Todo", "Doing", "Done"],
        );
        assert.equal(
            await inPage<string>(
                `return JSON.stringify(document.querySelector(".ext-panel-title h2")?.textContent.trim() ?? "")`,
            ),
            "Kanban",
        );
        assert.equal(await has(".ext-panel-sub"), false, "no subtitle under the panel's title");

        await addCard("inbox", "整理需求");
        // The add field stays open and ready for the next card; leaving it closes it.
        assert.equal(
            await inPage<string>(
                `return JSON.stringify(document.querySelector(".kanban-inbox .kanban-new-input")?.value ?? null)`,
            ),
            "",
            "the add field stays open and empty after a card is added",
        );
        await addCard("todo", "实现登录");
        await addCard("todo", "写测试");
        assert.deepEqual(await titlesIn("todo"), ["实现登录", "写测试"]);

        // The add field keeps the focus for the next card, and Esc closes it.
        assert.equal(
            await inPage<string>(`return JSON.stringify(document.activeElement?.className ?? "")`),
            "kanban-input kanban-new-input",
        );
        await page.press("Escape");
        await until(
            async () => !(await has(".kanban-todo .kanban-new-input")),
            "the add field to close",
        );
        assert.equal(await has(".kanban-todo .kanban-add"), true, "the add button returns");

        // Notes save in the card sheet, then the card moves to Doing from it.
        await openCard("todo", "实现登录");
        assert.equal(
            await inPage<string>(
                `return JSON.stringify(document.querySelector(".sheet .kanban-input").value)`,
            ),
            "实现登录",
        );
        await click(".sheet .kanban-notes");
        await page.type({ selector: ".sheet .kanban-notes" }, "先写接口");
        await click(".sheet .kanban-sheet-actions .button.primary");
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".sheet .kanban-sheet-actions .button.primary")?.disabled === true)`,
                )) === true,
            "the card to save",
        );
        await click('.sheet .kanban-move[data-column="doing"]');
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.sheet .kanban-move[data-column="doing"]')?.classList.contains("on") ?? false)`,
                )) === true,
            "the card to move to Doing",
        );
        await clickText(".sheet .kanban-sheet-actions .button", "Close");
        await until(async () => (await titlesIn("doing")).includes("实现登录"), "the moved card");
        assert.equal(await has(".kanban-meta"), false, "no claim line on a card nobody claimed");

        // Moving back to Todo puts it at the bottom; the sheet's Up brings it back up.
        await openCard("doing", "实现登录");
        await click('.sheet .kanban-move[data-column="todo"]');
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.sheet .kanban-move[data-column="todo"]')?.classList.contains("on") ?? false)`,
                )) === true,
            "the card to move back to Todo",
        );
        await click('.sheet .kanban-order [data-position="up"]');
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.sheet .kanban-order [data-position="up"]')?.disabled === true)`,
                )) === true,
            "the card to move to the top",
        );
        await clickText(".sheet .kanban-sheet-actions .button", "Close");
        await until(async () => (await titlesIn("todo"))[0] === "实现登录", "the reordered card");

        // Another client adds a card: the page hears the event and draws it without a reload.
        const response = await fetch(`${base}/api/x/kanban/cards`, {
            method: "POST",
            headers: {
                authorization: `Bearer ${app.config.ownerToken}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            body: JSON.stringify({ conversation: session, title: "外部添加" }),
        });

        assert.equal(response.status, 200);
        await until(async () => (await titlesIn("inbox")).includes("外部添加"), "the live card");

        // Delete asks twice, then removes the card and closes its sheet.
        await openCard("inbox", "外部添加");
        await clickText(".sheet .kanban-sheet-actions .button", "Delete");
        await until(
            async () => (await textOf(".sheet .kanban-delete")) === "Delete again",
            "the delete confirmation",
        );
        await click(".sheet .kanban-delete");
        await until(async () => !(await has(".sheet .kanban-sheet")), "the sheet to close");
        await until(async () => !(await titlesIn("inbox")).includes("外部添加"), "the card to go");

        // The card's notes came through to the server.
        const board = (await (
            await fetch(`${base}/api/x/kanban/board?conversation=${session}`, {
                headers: {
                    authorization: `Bearer ${app.config.ownerToken}`,
                    "x-pocket": "1",
                },
            })
        ).json()) as { columns: Record<string, { title: string; notes?: string }[]> };
        const moved = board.columns.todo!.find((card) => card.title === "实现登录");

        assert.equal(moved?.notes, "先写接口");

        // Upload and remove an attachment from the card sheet.
        await openCard("todo", "实现登录");
        await page.evaluate(`
            const input = document.querySelector(".kanban-upload input");
            const transfer = new DataTransfer();

            transfer.items.add(new File(["hello from the board"], "hello.txt", { type: "text/plain" }));
            input.files = transfer.files;
            input.dispatchEvent(new Event("change", { bubbles: true }));
            return "null";
        `);
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".kanban-attachment-name")?.textContent === "hello.txt")`,
                )) === true,
            "the uploaded attachment",
        );
        const href = await inPage<string>(
            `return JSON.stringify(document.querySelector(".kanban-attachment-name")?.getAttribute("href") ?? "")`,
        );

        assert.match(href, /\/api\/c\/\d+\/download\?path=/);
        assert.equal(await has(".kanban-card-files"), true);

        await page.evaluate(`
            document.querySelector(".kanban-attachment-remove").click();
            return "null";
        `);
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".kanban-attachment") === null)`,
                )) === true,
            "the attachment removed",
        );
        await clickText(".sheet .kanban-sheet-actions .button", "Close");
        await until(async () => !(await has(".sheet .kanban-sheet")), "the card sheet to close");
    },
);

test("on a phone the columns are tabs, one at a time, within the screen", real, async () => {
    await page.setViewport(VIEWPORTS.mobile);
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(getComputedStyle(document.querySelector(".kanban-tabs")).display !== "none")`,
            )) === true,
        "the column tabs on a phone",
    );

    const visibleColumns = () =>
        inPage<string[]>(
            `return JSON.stringify([...document.querySelectorAll(".kanban-col-wrap")]
                .filter((each) => getComputedStyle(each).display !== "none")
                .map((each) => each.querySelector(".kanban-col").className))`,
        );

    assert.equal((await visibleColumns()).length, 1);
    assert.match((await visibleColumns())[0]!, /kanban-inbox/);

    await click('.kanban-tab[data-column="todo"]');
    await until(async () => {
        const shown = await visibleColumns();

        return shown.length === 1 && /kanban-todo/.test(shown[0]!);
    }, "the Todo tab");

    // Add a card on a phone: the add button is a thumb's size, and the page does not scroll sideways.
    await addCard("todo", "手机上添加");
    const fits = await inPage<boolean>(
        `return JSON.stringify(document.documentElement.scrollWidth <= window.innerWidth + 1 && document.querySelector(".kanban-page").scrollWidth <= document.querySelector(".ext-panel-body").clientWidth + 1)`,
    );

    assert.equal(fits, true);
});

test(
    "the board holds the worst case: long and hard text, many cards, and a long column",
    real,
    async () => {
        await page.setViewport(VIEWPORTS.desktop);

        const worst = await newSession(app);

        const post = async (path: string, body: unknown) => {
            const response = await fetch(`${base}/api/x/kanban/${path}`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${app.config.ownerToken}`,
                    "x-pocket": "1",
                    "content-type": "application/json",
                },
                body: JSON.stringify({ conversation: worst, ...(body as object) }),
            });

            assert.equal(response.status, 200, `POST ${path}`);

            return (await response.json()) as { card: { id: string } };
        };

        const longTitle = (
            "整理 Q4 支付回调遗留问题：确认 northwind-industries-holdings.example.com 的 webhook 重复投递告警已关闭，" +
            "核对 3 个币种的对账差异，并逐条回复财务、法务与合规团队提出的 12 条批注和后续跟进事项。"
        )
            .repeat(3)
            .slice(0, 200);
        const longNotes =
            "验收标准：支付回调重试最多 5 次，指数退避上限 15 分钟；超过后写入 dead-letter 队列并通知值班人。".repeat(
                6,
            );
        const longName =
            "northwind-industries-holdings-Q3-board-deck-FINAL-revised-v12-approved-by-legal-appendix-2025-12-31.pdf";
        const rtlTitle =
            "مراجعة إعدادات الفوترة والاشتراكات للعملاء في منطقة الشرق الأوسط وشمال أفريقيا";

        const longCard = (
            await post("cards", { title: longTitle, notes: longNotes, column: "inbox" })
        ).card;
        const rtlCard = (await post("cards", { title: rtlTitle, column: "inbox" })).card;

        await post("cards", {
            title: "<script>alert(1)</script> &amp; **bold** <b>tag</b>",
            column: "inbox",
        });
        await post("cards", { title: "唯一的一张", column: "todo" });

        for (let n = 1; n <= 30; n += 1) {
            await post("cards", { title: `任务 ${String(n)}`, column: "inbox" });
        }

        const upload = await fetch(
            `${base}/api/c/${String(worst)}/upload?name=${encodeURIComponent(longName)}`,
            {
                method: "POST",
                headers: {
                    authorization: `Bearer ${app.config.ownerToken}`,
                    "x-pocket": "1",
                    "content-type": "application/pdf",
                },
                body: "%PDF-1.4",
            },
        );

        assert.equal(upload.status, 200);
        const uploaded = (await upload.json()) as {
            path: string;
            name: string;
            mime: string;
            size: number;
        };

        await post(`cards/${longCard.id}/attachments`, { attachment: uploaded });

        await page.navigate(`${base}/s/${String(worst)}`);
        await until(() => has(".composer"), "the message box");

        if (!(await has(".ext-panel .kanban-page"))) {
            await openBoard();
        }

        await settle();

        // Every column stays on screen and scrolls its own cards: the panel itself does not scroll.
        const layout = await inPage<{
            bodyScrolls: boolean;
            inboxScrolls: boolean;
            headsOnScreen: boolean;
            headStayed: boolean;
        }>(`
        const body = document.querySelector(".ext-panel-body");
        const panel = document.querySelector(".ext-panel").getBoundingClientRect();
        const heads = [...document.querySelectorAll(".kanban-col-head")];
        const cards = document.querySelector(".kanban-inbox .kanban-cards");
        const head = document.querySelector(".kanban-inbox .kanban-col-head");
        const before = head.getBoundingClientRect().top;
        cards.scrollTop = 200;
        return JSON.stringify({
            bodyScrolls: body.scrollHeight > body.clientHeight + 1,
            inboxScrolls: cards.scrollHeight > cards.clientHeight + 1,
            headsOnScreen: heads.every((each) => {
                const r = each.getBoundingClientRect();
                return r.top >= panel.top - 1 && r.bottom <= panel.bottom + 1;
            }),
            headStayed: head.getBoundingClientRect().top === before,
        });
    `);

        assert.equal(layout.bodyScrolls, false, "the panel itself does not scroll");
        assert.equal(layout.inboxScrolls, true, "a long column scrolls its own cards");
        assert.equal(layout.headsOnScreen, true, "every column header stays on screen");
        assert.equal(layout.headStayed, true, "a column header stays put while its cards scroll");

        // A card's tooltip keeps a short preview of long notes, not all of them.
        const tip = await inPage<string>(
            `return JSON.stringify(document.querySelector('[data-card="${longCard.id}"]').title)`,
        );

        assert.ok(
            tip.length < longTitle.length + 220,
            `the tooltip stays short (${String(tip.length)})`,
        );
        assert.match(tip, /…\n\n1 attachment$/);

        // An RTL title reads from the right.
        assert.equal(
            await inPage<string>(
                `return JSON.stringify(getComputedStyle(document.querySelector('[data-card="${rtlCard.id}"] .kanban-card-title')).direction)`,
            ),
            "rtl",
        );

        // Card text is escaped, never markup.
        assert.equal(
            await inPage<number>(
                `return JSON.stringify(document.querySelectorAll(".kanban-inbox script, .kanban-inbox b").length)`,
            ),
            0,
        );

        // The sheet keeps all the notes, and a long file name keeps its extension in view.
        await openCard("inbox", longTitle);
        const sheet = await inPage<{ notes: number; ext: string; fits: boolean }>(`
        const name = document.querySelector(".sheet .kanban-attachment-name");
        return JSON.stringify({
            notes: document.querySelector(".sheet .kanban-notes").value.length,
            ext: document.querySelector(".sheet .kanban-attachment-ext")?.textContent ?? "",
            fits: name !== null && name.scrollWidth <= name.clientWidth + 1,
        });
    `);

        assert.equal(sheet.notes, longNotes.length);
        assert.equal(sheet.ext, ".pdf");
        assert.equal(sheet.fits, true);
        await clickText(".sheet .kanban-sheet-actions .button", "Close");
        await until(async () => !(await has(".sheet .kanban-sheet")), "the card sheet to close");

        // On a phone the tabs and the column header stay put while the column scrolls, and the file's remove
        // button has a thumb's size.
        await page.setViewport(VIEWPORTS.mobile);
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(getComputedStyle(document.querySelector(".kanban-tabs")).display !== "none")`,
                )) === true,
            "the column tabs on a phone",
        );
        const phone = await inPage<{ scrolls: boolean; headStayed: boolean; fits: boolean }>(`
        const cards = document.querySelector(".kanban-inbox .kanban-cards");
        const head = document.querySelector(".kanban-inbox .kanban-col-head");
        const before = head.getBoundingClientRect().top;
        cards.scrollTop = 120;
        return JSON.stringify({
            scrolls: cards.scrollHeight > cards.clientHeight + 1,
            headStayed: head.getBoundingClientRect().top === before,
            fits: document.documentElement.scrollWidth <= window.innerWidth + 1,
        });
    `);

        assert.equal(phone.scrolls, true);
        assert.equal(phone.headStayed, true);
        assert.equal(phone.fits, true);

        await page.evaluate(`
        document.querySelector('[data-card="${longCard.id}"]').click();
        return "null";
    `);
        await until(() => has(".sheet .kanban-sheet"), "the task sheet");
        await settle();
        const remove = await inPage<number[]>(
            `const rect = document.querySelector(".sheet .kanban-attachment-remove").getBoundingClientRect();
        return JSON.stringify([Math.round(rect.width), Math.round(rect.height)]);`,
        );

        assert.deepEqual(remove, [40, 40], "the attachment's remove button is a thumb's size");
        await clickText(".sheet .kanban-sheet-actions .button", "Close");
        await until(async () => !(await has(".sheet .kanban-sheet")), "the card sheet to close");
    },
);
