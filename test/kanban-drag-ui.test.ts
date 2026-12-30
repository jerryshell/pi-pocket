// Kanban card dragging in a real Chromium: a click still opens the card sheet, a mouse drag reorders within a column
// and drops into another column (middle and empty), and a touch long press drags while a move before the hold cancels
// so the column can still scroll.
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

type Card = { id: string; title: string };

const inPage = async <T>(script: string): Promise<T> =>
    JSON.parse(await page.evaluate(script)) as T;
const has = (selector: string) =>
    inPage<boolean>(
        `return JSON.stringify(document.querySelector(${JSON.stringify(selector)}) !== null)`,
    );
const titlesIn = (column: string) =>
    inPage<string[]>(
        `return JSON.stringify([...document.querySelectorAll(${JSON.stringify(`.kanban-col.kanban-${column} .kanban-card-title`)})].map((each) => each.textContent.trim()))`,
    );
const rectOf = (selector: string) =>
    inPage<{ left: number; top: number; width: number; height: number }>(`
        const element = document.querySelector(${JSON.stringify(selector)});

        if (!element) {
            return JSON.stringify(null);
        }

        const rect = element.getBoundingClientRect();

        return JSON.stringify({ left: rect.left, top: rect.top, width: rect.width, height: rect.height });
    `);

/** Wait for the page's own finite animations, as the other board tests do. */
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

async function openBoard(): Promise<void> {
    await page.click({ selector: '.desktop-rail [data-nav="tools"]' });
    await until(() => has('.nav-menu .rail-ext[title="Kanban"]'), "the kanban rail button");
    await clickNavigation(page, { selector: '.nav-menu .rail-ext[title="Kanban"]' });
    await until(() => has(".ext-panel .kanban-page"), "the kanban panel");
    await settle();
}

async function addCard(
    column: string,
    title: string,
    extra: Record<string, unknown> = {},
): Promise<Card> {
    const response = await fetch(`${base}/api/x/kanban/cards`, {
        method: "POST",
        headers: {
            authorization: `Bearer ${app.config.ownerToken}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        body: JSON.stringify({ conversation: session, title, column, ...extra }),
    });

    assert.equal(response.status, 200);

    const answer = (await response.json()) as { card: Card };

    return answer.card;
}

async function boardIds(column: string): Promise<string[]> {
    const response = await fetch(`${base}/api/x/kanban/board?conversation=${String(session)}`, {
        headers: {
            authorization: `Bearer ${app.config.ownerToken}`,
            "x-pocket": "1",
        },
    });

    assert.equal(response.status, 200);

    const answer = (await response.json()) as { columns: Record<string, { id: string }[]> };

    return answer.columns[column]!.map((card) => card.id);
}

const centerOf = async (selector: string) => {
    const rect = await rectOf(selector);

    assert.ok(rect !== null, `${selector} is on the page`);

    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
};

/** A real mouse drag through the browser's input pipeline, moving in smaller steps like a hand. */
async function mouseDrag(from: { x: number; y: number }, to: { x: number; y: number }) {
    await page.input([
        { type: "mouse", action: "move", x: from.x, y: from.y },
        { type: "mouse", action: "down", x: from.x, y: from.y, button: "left" },
        { type: "mouse", action: "move", x: from.x, y: from.y + 3, button: "left", pressed: true },
        { type: "mouse", action: "move", x: from.x, y: from.y + 9, button: "left", pressed: true },
    ]);
    await until(() => has(".kanban-drag-ghost"), "the drag ghost");

    for (let step = 1; step <= 6; step += 1) {
        const x = from.x + ((to.x - from.x) * step) / 6;
        const y = from.y + ((to.y - from.y) * step) / 6;

        await page.input([{ type: "mouse", action: "move", x, y, button: "left", pressed: true }]);
    }

    await page.input([{ type: "mouse", action: "up", x: to.x, y: to.y, button: "left" }]);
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
        dataDir: mkdtempSync(join(root, "kanban-drag-ui-")),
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
    "cards drag with the mouse and touch, and a click still opens the card sheet",
    real,
    async () => {
        const first = await addCard("todo", "第一");
        const second = await addCard("todo", "第二");
        const third = await addCard("todo", "第三");
        const fourth = await addCard("todo", "第四");
        const d1 = await addCard("doing", "D1", { position: "bottom" });
        const d2 = await addCard("doing", "D2", { position: "bottom" });

        await page.navigate(`${base}/s/${String(session)}`);
        await until(() => has(".composer"), "the message box");
        await openBoard();
        assert.deepEqual(await titlesIn("todo"), ["第一", "第二", "第三", "第四"]);

        // A plain click still opens the card sheet.
        const firstCenter = await centerOf(`[data-card="${first.id}"]`);

        await page.input([
            { type: "mouse", action: "move", x: firstCenter.x, y: firstCenter.y },
            { type: "click", x: firstCenter.x, y: firstCenter.y },
        ]);
        await until(() => has(".sheet .kanban-sheet"), "the card sheet");
        await page.evaluate(`
            const button = [...document.querySelectorAll(".sheet .kanban-sheet-actions .button")]
                .find((each) => each.textContent.trim() === "Close");

            button.click();
            return "null";
        `);
        await until(async () => !(await has(".sheet .kanban-sheet")), "the card sheet to close");
        await settle();

        // Mouse: drag the fourth card to the top of Todo; the ghost follows and a slot shows the drop.
        const fourthCenter = await centerOf(`[data-card="${fourth.id}"]`);
        const firstRect = await rectOf(`[data-card="${first.id}"]`);

        assert.ok(firstRect !== null);

        await mouseDrag(fourthCenter, {
            x: firstRect.left + firstRect.width / 2,
            y: firstRect.top + 3,
        });

        await until(async () => (await titlesIn("todo"))[0] === "第四", "the dragged card on top");
        assert.deepEqual(await boardIds("todo"), [fourth.id, first.id, second.id, third.id]);
        assert.equal(await has(".kanban-drag-ghost"), false, "the ghost is gone after the drop");
        assert.equal(await has(".kanban-drop-slot"), false, "the drop slot is gone after the drop");
        assert.equal(await has(".sheet .kanban-sheet"), false, "the drag did not open the sheet");

        // Mouse: drag a card into the middle of Doing, before D2 (the arbitrary before/after position).
        const firstCenterFresh = await centerOf(`[data-card="${first.id}"]`);
        const doingRect = await rectOf(".kanban-doing .kanban-cards");
        const d1Center = await centerOf(`[data-card="${d1.id}"]`);
        const d2Center = await centerOf(`[data-card="${d2.id}"]`);

        assert.ok(doingRect !== null);

        assert.ok(d2Center.y > d1Center.y, "D2 is the lower card in Doing");

        await mouseDrag(firstCenterFresh, {
            x: doingRect.left + doingRect.width / 2,
            y: d2Center.y + 4,
        });

        await until(async () => {
            const titles = await titlesIn("doing");

            return titles.length === 3 && titles[1] === "第一";
        }, "the card dropped between the Doing cards");
        assert.deepEqual(await boardIds("doing"), [d1.id, first.id, d2.id]);
        assert.deepEqual(await boardIds("todo"), [fourth.id, second.id, third.id]);

        // The ghost tracks the pointer: while holding it, its box moves with the mouse.
        const secondCenter = await centerOf(`[data-card="${second.id}"]`);

        await page.input([
            { type: "mouse", action: "move", x: secondCenter.x, y: secondCenter.y },
            { type: "mouse", action: "down", x: secondCenter.x, y: secondCenter.y, button: "left" },
            {
                type: "mouse",
                action: "move",
                x: secondCenter.x,
                y: secondCenter.y + 10,
                button: "left",
                pressed: true,
            },
        ]);
        await until(() => has(".kanban-drag-ghost"), "the drag ghost for the tracking check");
        const moved = await inPage<{ x: number; y: number }>(`
            const ghost = document.querySelector(".kanban-drag-ghost").getBoundingClientRect();

            return JSON.stringify({ x: ghost.left + ghost.width / 2, y: ghost.top + ghost.height / 2 });
        `);

        assert.ok(
            Math.abs(moved.y - (secondCenter.y + 10)) < 12,
            `the ghost follows the pointer (${String(moved.y)} vs ${String(secondCenter.y + 10)})`,
        );
        await page.press("Escape");
        await until(async () => !(await has(".kanban-drag-ghost")), "Escape to cancel the drag");
        await page.input([
            {
                type: "mouse",
                action: "up",
                x: secondCenter.x,
                y: secondCenter.y + 10,
                button: "left",
            },
        ]);
        assert.deepEqual(await boardIds("todo"), [fourth.id, second.id, third.id]);

        // Mouse: drag a card into an empty column (Done).
        const thirdCenter = await centerOf(`[data-card="${third.id}"]`);
        const doneRect = await rectOf(".kanban-done .kanban-cards");

        assert.ok(doneRect !== null);

        await mouseDrag(thirdCenter, {
            x: doneRect.left + doneRect.width / 2,
            y: doneRect.top + 18,
        });
        await until(
            async () => (await titlesIn("done")).includes("第三"),
            "the card in the empty column",
        );
        assert.deepEqual(await boardIds("done"), [third.id]);
        assert.deepEqual(await boardIds("todo"), [fourth.id, second.id]);

        // Touch: touch-action keeps vertical scrolling; a move before the long press cancels the drag.
        assert.equal(
            await inPage<string>(
                `return JSON.stringify(getComputedStyle(document.querySelector('[data-card="${fourth.id}"]')).touchAction)`,
            ),
            "pan-y",
        );

        const secondTouch = await centerOf(`[data-card="${second.id}"]`);
        const fourthRect = await rectOf(`[data-card="${fourth.id}"]`);

        assert.ok(fourthRect !== null);

        const touchPoint = (
            pointerId: number,
            type: string,
            x: number,
            y: number,
            target: string | null = null,
        ) => `
            const event = new PointerEvent(${JSON.stringify(type)}, {
                bubbles: true,
                cancelable: true,
                pointerId: ${String(pointerId)},
                pointerType: "touch",
                isPrimary: true,
                button: 0,
                buttons: ${type === "pointerup" ? "0" : "1"},
                clientX: ${String(x)},
                clientY: ${String(y)},
            });

            ${
                target === null
                    ? `window.dispatchEvent(event);`
                    : `document.querySelector(${JSON.stringify(target)}).dispatchEvent(event);`
            }
            return "null";
        `;

        // Touch: a move before the long press cancels the drag.
        await page.evaluate(
            touchPoint(
                41,
                "pointerdown",
                secondTouch.x,
                secondTouch.y,
                `[data-card="${second.id}"]`,
            ),
        );
        await new Promise((resolve) => setTimeout(resolve, 60));
        await page.evaluate(touchPoint(41, "pointermove", secondTouch.x, secondTouch.y + 24));
        await new Promise((resolve) => setTimeout(resolve, 360));
        assert.equal(
            await has(".kanban-drag-ghost"),
            false,
            "moving before the hold does not drag",
        );
        await page.evaluate(touchPoint(41, "pointerup", secondTouch.x, secondTouch.y + 24));
        assert.deepEqual(await titlesIn("todo"), ["第四", "第二"]);

        // Touch: long press, then drag the second card above the fourth card.
        await page.evaluate(
            touchPoint(
                42,
                "pointerdown",
                secondTouch.x,
                secondTouch.y,
                `[data-card="${second.id}"]`,
            ),
        );
        await until(() => has(".kanban-drag-ghost"), "the touch drag ghost after the long press");
        const dropX = fourthRect.left + fourthRect.width / 2;
        const dropY = fourthRect.top + 3;

        await page.evaluate(touchPoint(42, "pointermove", dropX, dropY));
        await until(async () => {
            const slot = await rectOf(".kanban-todo .kanban-drop-slot");

            return slot !== null && slot.top <= fourthRect.top + 2;
        }, "the touch drop slot above the fourth card");
        await page.evaluate(touchPoint(42, "pointerup", dropX, dropY));
        await until(async () => (await titlesIn("todo"))[0] === "第二", "the touch-reordered card");
        assert.deepEqual(await boardIds("todo"), [second.id, fourth.id]);
        assert.equal(await has(".kanban-drag-ghost"), false);
        assert.equal(await has(".kanban-drop-slot"), false);
        assert.equal(
            await has(".sheet .kanban-sheet"),
            false,
            "the touch drag did not open the sheet",
        );
    },
);
