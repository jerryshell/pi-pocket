// Kanban drag ordering on the server: positions before or after a named card, within a column and across columns
// (including an empty column), validation of every drop target, and the kanban tool's move with a before/after position.
import {
    type App,
    cleanUp,
    lastText,
    modelTexts,
    newSession,
    openApp,
    root,
    say,
    scriptedModel,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createHandler } from "../src/server/http.ts";

const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText(`TOOL: ${text}`)]);
    }

    const call = /CALL: (\{.*\})$/s.exec(text);

    if (call) {
        return fauxAssistantMessage([fauxToolCall("kanban", JSON.parse(call[1]!))], {
            stopReason: "toolUse",
        });
    }

    return fauxAssistantMessage([fauxText("ok")]);
};

let app: App;
let server: Server;
let base = "";
let sessionId: ConversationId;

const headers = () => ({
    authorization: `Bearer ${app.config.ownerToken}`,
    "x-pocket": "1",
});

async function call(method: string, path: string, body?: unknown) {
    const response = await fetch(`${base}${path}`, {
        method,
        headers: {
            ...headers(),
            ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    return { status: response.status, data: (await response.json()) as Record<string, any> };
}

async function board(asked: ConversationId = sessionId) {
    const answer = await call("GET", `/api/x/kanban/board?conversation=${String(asked)}`);

    assert.equal(answer.status, 200, JSON.stringify(answer.data));

    return answer.data.columns as Record<string, { id: string; title: string }[]>;
}

async function addCard(
    title: string,
    column = "inbox",
    extra: Record<string, unknown> = {},
    asked: ConversationId = sessionId,
) {
    const answer = await call("POST", "/api/x/kanban/cards", {
        conversation: asked,
        title,
        column,
        ...extra,
    });

    assert.equal(answer.status, 200, JSON.stringify(answer.data));

    return answer.data.card as { id: string; title: string };
}

async function patchCard(
    id: string,
    body: Record<string, unknown>,
    asked: ConversationId = sessionId,
) {
    return call("PATCH", `/api/x/kanban/cards/${id}`, { conversation: asked, ...body });
}

const ids = (cards: { id: string }[]) => cards.map((card) => card.id);

before(async () => {
    app = await openApp(scriptedModel(route), mkdtempSync(join(root, "kanban-drag-")));
    sessionId = await newSession(app);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("cards move before or after a named card within a column and across columns", async () => {
    const a = await addCard("A");
    const b = await addCard("B");
    const c = await addCard("C");

    assert.deepEqual(ids((await board()).inbox!), [a.id, b.id, c.id]);

    // Same column: before and after anchors, both upward and downward.
    assert.equal((await patchCard(c.id, { position: { before: a.id } })).status, 200);
    assert.deepEqual(ids((await board()).inbox!), [c.id, a.id, b.id]);

    assert.equal((await patchCard(c.id, { position: { after: b.id } })).status, 200);
    assert.deepEqual(ids((await board()).inbox!), [a.id, b.id, c.id]);

    assert.equal((await patchCard(a.id, { position: { after: b.id } })).status, 200);
    assert.deepEqual(ids((await board()).inbox!), [b.id, a.id, c.id]);

    // A new card can be inserted before or after an existing card too.
    const d = await addCard("D", "inbox", { position: { before: b.id } });

    assert.deepEqual(ids((await board()).inbox!), [d.id, b.id, a.id, c.id]);

    // Across columns, into the middle, before or after a card in the target column.
    const x = await addCard("X", "todo");
    const y = await addCard("Y", "todo");

    assert.equal(
        (await patchCard(a.id, { column: "todo", position: { before: y.id } })).status,
        200,
    );
    assert.deepEqual(ids((await board()).todo!), [x.id, a.id, y.id]);

    assert.equal((await patchCard(a.id, { position: { after: y.id } })).status, 200);
    assert.deepEqual(ids((await board()).todo!), [x.id, y.id, a.id]);

    // A card can go to an empty column with its default position or an explicit top/bottom.
    assert.equal((await patchCard(a.id, { column: "doing" })).status, 200);
    assert.deepEqual(ids((await board()).doing!), [a.id]);

    assert.equal((await patchCard(b.id, { column: "done", position: "top" })).status, 200);
    assert.deepEqual(ids((await board()).done!), [b.id]);

    // Existing top/bottom/up/down behavior is kept.
    assert.equal((await patchCard(c.id, { column: "todo", position: "bottom" })).status, 200);
    assert.deepEqual(ids((await board()).todo!), [x.id, y.id, c.id]);

    assert.equal((await patchCard(c.id, { position: "up" })).status, 200);
    assert.deepEqual(ids((await board()).todo!), [x.id, c.id, y.id]);

    assert.equal((await patchCard(c.id, { position: "top" })).status, 200);
    assert.deepEqual(ids((await board()).todo!), [c.id, x.id, y.id]);

    assert.equal((await patchCard(c.id, { position: "down" })).status, 200);
    assert.deepEqual(ids((await board()).todo!), [x.id, c.id, y.id]);
});

test("a drop position is checked: shape, card id, target column, and self", async () => {
    const inbox = await addCard("Here", "inbox");
    const todo = await addCard("There", "todo");
    const before = ids((await board()).inbox!);
    const beforeTodo = ids((await board()).todo!);

    for (const position of [
        {},
        { before: "not-an-id" },
        { before: "k_00000000", after: "k_11111111" },
        { before: 7 },
        { after: null },
        { before: todo.id, extra: true },
        7,
        "left",
    ]) {
        const answer = await patchCard(inbox.id, { position });

        assert.equal(answer.status, 400, JSON.stringify(position));
    }

    // An anchor in another column is refused and changes nothing.
    assert.equal((await patchCard(inbox.id, { position: { before: todo.id } })).status, 400);
    assert.equal(
        (await patchCard(inbox.id, { column: "done", position: { before: todo.id } })).status,
        400,
    );

    // A card cannot be placed relative to itself, or to a missing card.
    assert.equal((await patchCard(inbox.id, { position: { before: inbox.id } })).status, 400);
    assert.equal((await patchCard(inbox.id, { position: { after: "k_00000000" } })).status, 404);

    assert.deepEqual(ids((await board()).inbox!), before);
    assert.deepEqual(ids((await board()).todo!), beforeTodo);
});

test("the kanban tool moves a card before or after a named card", async () => {
    const id = await newSession(app);
    const first = await addCard("First", "todo", {}, id);
    const second = await addCard("Second", "todo", {}, id);
    const third = await addCard("Third", "todo", {}, id);

    await say(
        app,
        id,
        `CALL: {"action":"move","id":"${third.id}","position":{"before":"${first.id}"}}`,
    );

    assert.deepEqual(ids((await board(id)).todo!), [third.id, first.id, second.id]);
    assert.match((await modelTexts(app, id)).join("\n"), /Moved/);

    await say(
        app,
        id,
        `CALL: {"action":"move","id":"${second.id}","column":"done","position":"top"}`,
    );
    await say(
        app,
        id,
        `CALL: {"action":"move","id":"${first.id}","column":"done","position":{"after":"${second.id}"}}`,
    );

    assert.deepEqual(ids((await board(id)).done!), [second.id, first.id]);
    assert.deepEqual(ids((await board(id)).todo!), [third.id]);
});
