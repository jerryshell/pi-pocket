// Kanban board: the board routes and who may use them, column order and card fields, the kanban tool (add, claim the
// top of Todo, update, complete, move, delete), the prompt section, and that cards last across a restart.
import {
    type App,
    cleanUp,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { createHandler } from "../src/server/http.ts";
import { after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import createKanban from "../src/server/extensions/kanban.ts";

const requests: { messages: unknown[] }[] = [];

const route: FauxResponseStep = (request) => {
    requests.push(structuredClone(request) as never);

    const { role, text } = lastText(request as never);

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText(`TOOL: ${text}`)]);
    }

    const spawn = /SPAWN: (\{.*\})$/s.exec(text);

    if (spawn) {
        return fauxAssistantMessage(
            [
                fauxToolCall("subagent", {
                    action: "spawn",
                    name: "helper",
                    message: `CALL: ${spawn[1]!}`,
                }),
            ],
            { stopReason: "toolUse" },
        );
    }

    const call = /CALL: (\{.*\})$/s.exec(text);

    if (call) {
        return fauxAssistantMessage([fauxToolCall("kanban", JSON.parse(call[1]!))], {
            stopReason: "toolUse",
        });
    }

    return fauxAssistantMessage([fauxText(`answered: ${text.slice(0, 40)}`)]);
};

const model = scriptedModel(route);
const dataDir = join(root, "kanban-data");
let app: App;
let server: Server;
let base = "";
const people: Record<string, { token: string; id: string }> = {};
let sessionId: ConversationId;

async function start(): Promise<void> {
    app = await openApp(model, dataDir);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function stop(): Promise<void> {
    server.closeAllConnections();
    server.close();
    await app.close();
}

before(async () => {
    await start();
    sessionId = await newSession(app);

    for (const [name, role, sessions] of [
        ["Gale", "guest", undefined],
        ["Vic", "viewer", undefined],
        ["Sid", "guest", [String(sessionId)]],
    ] as const) {
        const added = app.config.addUser(name, role, sessions ? [...sessions] : undefined);

        people[name] = { token: added.token, id: added.user.id };
    }

    people.owner = { token: app.config.ownerToken, id: owner(app).id };
});

after(async () => {
    await stop();
    cleanUp();
});

async function call(who: string, method: string, path: string, body?: unknown) {
    const response = await fetch(`${base}${path}`, {
        method,
        headers: {
            authorization: `Bearer ${people[who]!.token}`,
            "x-pocket": "1",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    return { status: response.status, data: (await response.json()) as Record<string, any> };
}

async function kanbanCall(
    who: string,
    method: string,
    path: string,
    body?: Record<string, unknown>,
    asked: ConversationId = sessionId,
) {
    if (method === "GET") {
        return call(who, method, `${path}?conversation=${asked}`);
    }

    if (method === "DELETE") {
        return call(who, method, `${path}?conversation=${asked}`);
    }

    return call(who, method, path, { conversation: asked, ...body });
}

async function board(who = "owner", asked: ConversationId = sessionId) {
    const answer = await kanbanCall(who, "GET", "/api/x/kanban/board", undefined, asked);

    assert.equal(answer.status, 200, JSON.stringify(answer.data));

    return answer.data.columns as Record<string, any[]>;
}

async function addCard(
    who: string,
    body: Record<string, unknown>,
    asked: ConversationId = sessionId,
) {
    const answer = await kanbanCall(who, "POST", "/api/x/kanban/cards", body, asked);

    assert.equal(answer.status, 200, JSON.stringify(answer.data));

    return answer.data.card as Record<string, any>;
}

async function clearBoard(asked: ConversationId = sessionId) {
    for (const column of Object.values(await board("owner", asked))) {
        for (const card of column) {
            await kanbanCall("owner", "DELETE", `/api/x/kanban/cards/${card.id}`, undefined, asked);
        }
    }
}

test("the kanban module is on with its page and agent tool", async () => {
    const module = app.loader.list().find((each) => each.file === "kanban.ts");

    assert.ok(module?.enabled);
    assert.equal(module.error, undefined);
    assert.deepEqual(Object.keys(await board()), ["inbox", "todo", "doing", "done"]);

    // The tool comes to every subagent, even one started with a tool list.
    const web = {
        client() {},
        route() {},
        send() {},
        error: (_status: number, message: string) => new Error(message),
    } as unknown as Parameters<typeof createKanban>[1];
    const made = createKanban(
        { rootOf: (id: ConversationId) => id } as unknown as Parameters<typeof createKanban>[0],
        web,
    );
    const extension = Array.isArray(made) ? made[0] : made;
    const tool = extension?.tools?.[0] as { name?: string; subagents?: string } | undefined;

    assert.equal(tool?.name, "kanban");
    assert.equal(tool?.subagents, "always");
});

test("people who steer change the board; viewers read it; someone invited to one session has no route", async () => {
    await clearBoard();
    const made = await addCard("owner", { title: "Write the release note", notes: "One line." });

    assert.equal(made.column, "inbox");
    assert.equal(made.title, "Write the release note");
    assert.equal(made.notes, "One line.");
    assert.equal(made.createdBy, owner(app).name);

    const moved = await kanbanCall("Gale", "PATCH", `/api/x/kanban/cards/${made.id}`, {
        column: "todo",
    });
    const read = await board("Vic");

    assert.equal(moved.status, 200);
    assert.equal(read.todo![0]?.id, made.id);

    assert.equal(
        (await kanbanCall("Vic", "POST", "/api/x/kanban/cards", { title: "No" })).status,
        404,
    );
    assert.equal(
        (await kanbanCall("Vic", "PATCH", `/api/x/kanban/cards/${made.id}`, { title: "No" }))
            .status,
        404,
    );
    assert.equal((await kanbanCall("Vic", "DELETE", `/api/x/kanban/cards/${made.id}`)).status, 404);
    assert.equal((await kanbanCall("Sid", "GET", "/api/x/kanban/board")).status, 404);
});

test("cards keep their column order, notes, and completion time", async () => {
    await clearBoard();
    const a = await addCard("owner", { title: "First" });
    const b = await addCard("owner", { title: "Second" });
    const c = await addCard("owner", { title: "Third" });
    let columns = await board();

    assert.deepEqual(
        columns.inbox!.map((card) => card.id),
        [a.id, b.id, c.id],
    );

    // A default move to todo goes to the bottom; a top move goes above.
    await kanbanCall("owner", "PATCH", `/api/x/kanban/cards/${a.id}`, { column: "todo" });
    await kanbanCall("owner", "PATCH", `/api/x/kanban/cards/${b.id}`, { column: "todo" });

    const top = await addCard("owner", { title: "Urgent", column: "todo", position: "top" });

    columns = await board();
    assert.deepEqual(
        columns.todo!.map((card) => card.id),
        [top.id, a.id, b.id],
    );

    await kanbanCall("owner", "PATCH", `/api/x/kanban/cards/${b.id}`, { position: "up" });

    columns = await board();
    assert.deepEqual(
        columns.todo!.map((card) => card.id),
        [top.id, b.id, a.id],
    );

    await kanbanCall("owner", "PATCH", `/api/x/kanban/cards/${a.id}`, { position: "top" });

    columns = await board();
    assert.deepEqual(
        columns.todo!.map((card) => card.id),
        [a.id, top.id, b.id],
    );

    // Notes are edited and cleared; done sets doneAt and reopening clears it.
    await kanbanCall("owner", "PATCH", `/api/x/kanban/cards/${a.id}`, { notes: "  more\nlines  " });
    columns = await board();
    assert.equal(columns.todo!.find((card) => card.id === a.id)?.notes, "more\nlines");

    await kanbanCall("owner", "PATCH", `/api/x/kanban/cards/${a.id}`, { notes: null });
    await kanbanCall("owner", "PATCH", `/api/x/kanban/cards/${a.id}`, { column: "done" });
    columns = await board();
    assert.equal(
        columns.todo!.some((card) => card.id === a.id),
        false,
    );
    assert.equal(columns.done![0]?.id, a.id);
    assert.equal(typeof columns.done![0]?.doneAt, "number");
    assert.equal(columns.done![0]?.notes, undefined);

    await kanbanCall("owner", "PATCH", `/api/x/kanban/cards/${a.id}`, { column: "todo" });
    columns = await board();
    assert.equal(columns.todo!.find((card) => card.id === a.id)?.doneAt, undefined);

    // A delete is gone; a missing card is a 404.
    assert.equal((await kanbanCall("owner", "DELETE", `/api/x/kanban/cards/${c.id}`)).status, 200);
    assert.equal((await kanbanCall("owner", "DELETE", `/api/x/kanban/cards/${c.id}`)).status, 404);
    columns = await board();
    assert.equal(
        Object.values(columns)
            .flat()
            .some((card) => card.id === c.id),
        false,
    );
});

test("inputs are checked: a title, a column, a position, and a card id", async () => {
    await clearBoard();

    for (const body of [
        { conversation: sessionId },
        { conversation: sessionId, title: "   " },
        { conversation: sessionId, title: "x".repeat(201) },
        { conversation: sessionId, title: "ok", column: "later" },
        { conversation: sessionId, title: "ok", position: "left" },
        { conversation: sessionId, title: "ok", notes: 7 },
        { conversation: sessionId, title: "ok", notes: "x".repeat(8001) },
        { title: "missing conversation" },
    ]) {
        const answer = await call("owner", "POST", "/api/x/kanban/cards", body);

        assert.equal(answer.status, 400, JSON.stringify(body));
    }

    assert.equal(
        (
            await kanbanCall("owner", "PATCH", "/api/x/kanban/cards/not-an-id", {
                title: "x",
            })
        ).status,
        400,
    );
    assert.equal(
        (
            await kanbanCall("owner", "PATCH", "/api/x/kanban/cards/k_00000000", {
                title: "x",
            })
        ).status,
        404,
    );
    assert.equal(
        (await call("owner", "GET", "/api/x/kanban/board?conversation=999999")).status,
        404,
    );
});

test("a card carries files uploaded to its session, and no path outside its uploads", async () => {
    await clearBoard();
    const card = await addCard("owner", { title: "With a file" });
    const upload = await fetch(`${base}/api/c/${sessionId}/upload?name=notes.txt`, {
        method: "POST",
        headers: {
            authorization: `Bearer ${app.config.ownerToken}`,
            "x-pocket": "1",
            "content-type": "text/plain",
        },
        body: "hello attachment",
    });

    assert.equal(upload.status, 200);
    const uploaded = (await upload.json()) as {
        path: string;
        name: string;
        mime: string;
        size: number;
    };
    const attached = await kanbanCall(
        "owner",
        "POST",
        `/api/x/kanban/cards/${card.id}/attachments`,
        { attachment: uploaded },
    );

    assert.equal(attached.status, 200, JSON.stringify(attached.data));
    let columns = await board();
    let files = columns.inbox!.find((each) => each.id === card.id)!.attachments ?? [];
    let file = files[0]!;

    assert.equal(files.length, 1);
    assert.match(file.id, /^a_[0-9a-f]{8}$/);
    assert.equal(file.name, "notes.txt");
    assert.equal(file.mime, "text/plain");
    assert.equal(file.path, uploaded.path);
    assert.equal(file.addedBy, owner(app).name);

    const downloaded = await fetch(
        `${base}/api/c/${sessionId}/download?path=${encodeURIComponent(file.path)}`,
        {
            headers: {
                authorization: `Bearer ${app.config.ownerToken}`,
                "x-pocket": "1",
            },
        },
    );

    assert.equal(downloaded.status, 200);
    assert.equal(await downloaded.text(), "hello attachment");

    const outside = await kanbanCall(
        "owner",
        "POST",
        `/api/x/kanban/cards/${card.id}/attachments`,
        { attachment: { ...uploaded, path: "/etc/passwd" } },
    );

    assert.equal(outside.status, 400);

    const removed = await kanbanCall(
        "owner",
        "DELETE",
        `/api/x/kanban/cards/${card.id}/attachments/${file.id}`,
    );

    assert.equal(removed.status, 200);
    columns = await board();
    files = columns.inbox!.find((each) => each.id === card.id)!.attachments ?? [];
    assert.equal(files.length, 0);
    await clearBoard();
});

test("the kanban tool adds, claims Todo from the top, updates, completes, moves, and deletes", async () => {
    const id = await newSession(app);

    // The first request carries the board's prompt section and the tool.
    await say(
        app,
        id,
        'CALL: {"action":"add","title":"First task","notes":"Details one","column":"todo"}',
    );
    const first = requests[0]!;
    const system = first.messages.filter(
        (message) => (message as { role?: string }).role === "system",
    ) as { sections?: Record<string, string>; toolsAdded?: { name: string }[] }[];
    const sections = Object.assign({}, ...system.map((message) => message.sections ?? {}));
    const tools = system.flatMap((message) => message.toolsAdded ?? []).map((tool) => tool.name);

    assert.match(sections.kanban ?? "", /belongs to this session/i);
    assert.match(sections.kanban ?? "", /Todo/);
    assert.match(sections.kanban ?? "", /subagent/i);
    assert.match(sections.kanban ?? "", /keep claiming and completing cards from Todo/);
    assert.match(sections.kanban ?? "", /do not answer to report after one or a few cards/);
    assert.match(sections.kanban ?? "", /Prefer splitting work over doing it serially/);
    assert.match(sections.kanban ?? "", /start a subagent for each in parallel/);
    assert.match(sections.kanban ?? "", /break it into separate cards/);
    assert.ok(tools.includes("kanban"));

    let columns = await board("owner", id);
    const firstCard = columns.todo![0]!;

    assert.equal(firstCard.title, "First task");
    assert.equal(firstCard.notes, "Details one");
    assert.match(firstCard.id, /^k_[0-9a-f]{8}$/);

    await say(app, id, 'CALL: {"action":"add","title":"Second task","column":"todo"}');
    columns = await board("owner", id);
    const secondCard = columns.todo![1]!;

    assert.deepEqual(
        columns.todo!.map((card) => card.title),
        ["First task", "Second task"],
    );

    // Claim takes the top card of todo to the top of doing, with the session recorded.
    await say(app, id, 'CALL: {"action":"claim"}');
    columns = await board("owner", id);
    assert.deepEqual(
        columns.doing!.map((card) => card.id),
        [firstCard.id],
    );
    assert.equal(columns.doing![0]!.claimedBy, "Pi");
    assert.equal(columns.doing![0]!.session, Number(id));
    assert.equal(typeof columns.doing![0]!.claimedAt, "number");

    // The next claim takes the next card and puts it above the first.
    await say(app, id, 'CALL: {"action":"claim"}');
    columns = await board("owner", id);
    assert.deepEqual(
        columns.doing!.map((card) => card.id),
        [secondCard.id, firstCard.id],
    );

    await say(app, id, 'CALL: {"action":"claim"}');
    assert.match((await modelTexts(app, id)).join("\n"), /Todo \(todo\) is empty/);

    await say(app, id, `CALL: {"action":"get","id":"${firstCard.id}"}`);
    assert.match((await modelTexts(app, id)).join("\n"), /Details one/);

    await say(app, id, `CALL: {"action":"update","id":"${firstCard.id}","notes":"Result ok"}`);
    columns = await board("owner", id);
    assert.equal(columns.doing!.find((card) => card.id === firstCard.id)?.notes, "Result ok");

    await say(
        app,
        id,
        `CALL: {"action":"complete","id":"${firstCard.id}","notes":"Finished and checked"}`,
    );
    columns = await board("owner", id);
    assert.equal(columns.done![0]!.id, firstCard.id);
    assert.equal(typeof columns.done![0]!.doneAt, "number");
    assert.equal(columns.done![0]!.notes, "Finished and checked");
    assert.equal(
        columns.doing!.some((card) => card.id === firstCard.id),
        false,
    );
    // Todo was empty: nothing tells Pi to keep claiming.
    assert.doesNotMatch((await modelTexts(app, id)).join("\n"), /Todo still has/);

    await say(
        app,
        id,
        `CALL: {"action":"move","id":"${firstCard.id}","column":"todo","position":"top"}`,
    );
    columns = await board("owner", id);
    assert.equal(columns.todo![0]!.id, firstCard.id);
    assert.equal(columns.todo![0]!.doneAt, undefined);

    // Todo still has a card: the reply tells Pi to claim it when this session is working the board.
    await say(app, id, `CALL: {"action":"complete","id":"${secondCard.id}"}`);
    const nudged = (await modelTexts(app, id)).join("\n");

    assert.match(nudged, /Todo still has 1 card/);
    assert.match(nudged, /claim the top one with kanban action claim/);

    await say(app, id, 'CALL: {"action":"list","column":"todo"}');
    const listed = (await modelTexts(app, id)).join("\n");

    assert.match(listed, /Todo \(todo, 1\):/);
    assert.match(listed, new RegExp(firstCard.id));

    await say(app, id, `CALL: {"action":"delete","id":"${firstCard.id}"}`);
    columns = await board("owner", id);
    assert.equal(
        Object.values(columns)
            .flat()
            .some((card) => card.id === firstCard.id),
        false,
    );

    // The prompt section stays the same between requests, for the prompt cache.
    const kanbanSections = requests
        .map(
            (request) =>
                (request.messages as { sections?: Record<string, string> }[])
                    .map((message) => message.sections?.kanban)
                    .find((text) => text !== undefined) ?? "",
        )
        .filter((text) => text !== "");

    assert.ok(kanbanSections.length > 1);
    assert.equal(new Set(kanbanSections).size, 1);
});

test("claim with an id refuses cards outside Todo and cannot take a missing card", async () => {
    const id = await newSession(app);
    const inbox = await addCard("owner", { title: "Later" }, id);

    await say(app, id, `CALL: {"action":"claim","id":"${inbox.id}"}`);
    let texts = (await modelTexts(app, id)).join("\n");

    assert.match(texts, /move it to Todo \(todo\) first/);

    await say(app, id, 'CALL: {"action":"claim","id":"k_00000000"}');
    texts = (await modelTexts(app, id)).join("\n");
    assert.match(texts, /There is no card k_00000000/);
});

test("each session has its own board, and its routes name the session", async () => {
    await clearBoard();
    const other = await newSession(app);
    const here = await addCard("owner", { title: "This session only", column: "todo" });
    const elsewhere = await addCard("owner", { title: "The other session", column: "todo" }, other);

    assert.equal((await board())["todo"]![0]?.id, here.id);
    const theirs = await board("owner", other);

    assert.deepEqual(
        theirs.todo!.map((card) => card.id),
        [elsewhere.id],
    );
    assert.equal(
        theirs.todo!.some((card) => card.id === here.id),
        false,
    );

    // A card of another session cannot be moved through this session's board.
    assert.equal(
        (
            await kanbanCall("owner", "PATCH", `/api/x/kanban/cards/${elsewhere.id}`, {
                column: "done",
            })
        ).status,
        404,
    );
    assert.equal((await call("owner", "GET", "/api/x/kanban/board")).status, 400);
    await clearBoard(other);
});

test("a subagent shares the board of the session that started it", async () => {
    const parent = await newSession(app);

    await say(app, parent, 'SPAWN: {"action":"add","title":"From helper","column":"todo"}');
    await until(async () => {
        const columns = await board("owner", parent);

        return columns.todo!.some((card) => card.title === "From helper");
    }, "the subagent's card on its parent session's board");
    await clearBoard(parent);
});

test("cards last across a restart", async () => {
    const kept = await addCard("owner", { title: "Keep me", notes: "Still here." });

    await stop();
    await start();
    const columns = await board();

    assert.equal(columns.inbox!.find((card) => card.id === kept.id)?.notes, "Still here.");
});
