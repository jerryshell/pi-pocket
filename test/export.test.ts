// Conversation export: Markdown, an interactive HTML page, structured JSON, Pi session JSONL, and a ZIP bundle.
import {
    cleanUp,
    lastText,
    newSession,
    openApp,
    owner,
    say,
    scriptedModel,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { inflateRawSync } from "node:zlib";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
    transcriptHtml,
    transcriptJson,
    transcriptJsonl,
    transcriptMarkdown,
    type ExportInput,
} from "../src/server/export.ts";
import { renderMarkdown } from "../src/server/export-html.ts";
import type { ClientEntry } from "../src/server/projection.ts";
import { issueUpload } from "../src/server/upload-references.ts";

const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
);

let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let port = 0;
let id: ConversationId;

before(async () => {
    writeFileSync(join(work, "note.txt"), "note body <raw>\n");
    const model = scriptedModel((request) => {
        const { role, text } = lastText(request as never);

        if (role === "user" && text.includes("read the note")) {
            return fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" })], {
                stopReason: "toolUse",
            });
        }

        if (role === "toolResult") {
            return fauxAssistantMessage([fauxText("read it: <b>note</b>")]);
        }

        return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
    });

    app = await openApp(model);

    const { createHandler } = await import("../src/server/http.ts");

    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
    id = await newSession(app);
    await say(app, id, 'Look <script>alert("x")</script> & see');
    await say(app, id, "read the note");
    await app.commands.reset(id, owner(app), "keep the checklist");
    await say(app, id, "after the reset");

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-vision" },
    });
    const directory = app.workspace.uploadDirectory(id);
    const path = join(directory, "dot.png");

    mkdirSync(directory, { recursive: true });
    writeFileSync(path, PNG);
    const file = { path, name: "dot.png", mime: "image/png", size: PNG.length };

    await issueUpload(app, id, file);
    await say(app, id, "look at this", [file]);
});

after(async () => {
    server.closeAllConnections();
    server.close();
    await app.close();
    cleanUp();
});

function unzip(archive: Buffer): Map<string, Buffer> {
    const eocd = archive.length - 22;

    assert.equal(archive.readUInt32LE(eocd), 0x06054b50, "ZIP EOCD");
    const entries = new Map<string, Buffer>();
    let offset = archive.readUInt32LE(eocd + 16);

    for (let index = 0; index < archive.readUInt16LE(eocd + 10); index++) {
        const method = archive.readUInt16LE(offset + 10);
        const packed = archive.readUInt32LE(offset + 20);
        const nameLength = archive.readUInt16LE(offset + 28);
        const extraLength = archive.readUInt16LE(offset + 30);
        const commentLength = archive.readUInt16LE(offset + 32);
        const local = archive.readUInt32LE(offset + 42);
        const name = archive.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
        const localNameLength = archive.readUInt16LE(local + 26);
        const localExtraLength = archive.readUInt16LE(local + 28);
        const data = local + 30 + localNameLength + localExtraLength;
        const packedBytes = archive.subarray(data, data + packed);

        entries.set(name, method === 8 ? inflateRawSync(packedBytes) : Buffer.from(packedBytes));
        offset += 46 + nameLength + extraLength + commentLength;
    }

    return entries;
}

function exportRequest(query = "", token: string | null = app.config.ownerToken) {
    const headers: Record<string, string> = {};

    if (token !== null) {
        headers.authorization = `Bearer ${token}`;
    }

    return fetch(`http://127.0.0.1:${port}/api/c/${id}/export${query}`, { headers });
}

test("the format writers escape text, fold tool calls, and include or name images", () => {
    const entries: ClientEntry[] = [
        {
            id: 1,
            kind: "user",
            text: 'Hi <b>world</b> & <script>alert("x")</script>',
            images: 1,
            files: ["note.txt"],
        },
        {
            id: 2,
            kind: "assistant",
            blocks: [
                { type: "thinking", text: "plan <b>first</b>" },
                {
                    type: "text",
                    text: "Answer <i>here</i> and **bold** code `x<y>`\n\n```js\nconst a = 1 < 2;\n```",
                },
                { type: "toolCall", id: "c1", name: "bash", args: { command: "printf '<x>'" } },
            ],
            stopReason: "toolUse",
        },
        {
            id: 3,
            kind: "toolResult",
            callId: "c1",
            name: "bash",
            text: "<output>",
            isError: true,
        },
        {
            id: 9,
            kind: "assistant",
            blocks: [{ type: "text", text: "After the call" }],
            stopReason: "stop",
        },
        { id: 4, kind: "compaction", summary: "Short <summary>" },
        { id: 5, kind: "reset", text: "Carry this" },
        { id: 6, kind: "note", name: "Ada", text: "commented" },
        {
            id: 7,
            kind: "shell",
            command: "echo hi",
            by: "u:1",
            name: "Ada",
            context: true,
            output: "hi\n",
            status: "done",
            taskId: 1,
        },
        {
            id: 8,
            kind: "assistant",
            blocks: [{ type: "text", text: "broken" }],
            stopReason: "error",
            error: "boom <bad>",
        },
    ];
    const input: ExportInput = {
        id: 42,
        title: "Test <script>title</script> & more",
        cwd: "/work",
        model: "faux/faux-1",
        exportedAt: new Date("2026-01-02T03:04:00Z"),
        entries,
        authors: { 1: "Ada" },
        images: [
            {
                entryId: 1,
                index: 0,
                mimeType: "image/png",
                data: PNG,
                path: "images/entry-1-0.png",
            },
        ],
        usage: {
            input: 1000,
            output: 500,
            cacheRead: 200,
            cacheWrite: 0,
            cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0, total: 0.031 },
        },
    };
    const markdown = transcriptMarkdown(input);

    assert.match(markdown, /# Test <script>title<\/script> & more/);
    assert.match(markdown, /\*\*Ada\*\*\n\nHi <b>world<\/b>/);
    assert.match(markdown, /Attached: `note\.txt`/);
    assert.match(markdown, /_1 image \(export the ZIP bundle to include it\)\._/);
    assert.match(markdown, /<summary>bash: printf '&#60;x&#62;'<\/summary>/);
    assert.match(markdown, /```sh\n\$ printf '<x>'\n```/);
    assert.match(markdown, /Failed:\n\n```\n<output>\n```/);
    assert.match(markdown, /> Error: boom <bad>/);
    assert.match(markdown, /_Ada commented\._/);
    assert.match(markdown, /New context\.[\s\S]*Carry this/);
    assert.match(
        transcriptMarkdown({ ...input, imageHref: (image) => image.path }),
        /!\[Image 1\]\(images\/entry-1-0\.png\)/,
    );

    const page = transcriptHtml(input);

    assert.match(page, /^<!doctype html>/);
    assert.match(page, /<title>Test &lt;script&gt;title&lt;\/script&gt; &amp; more<\/title>/);
    assert.doesNotMatch(page, /<script>alert/);
    assert.doesNotMatch(page, /<b>world<\/b>/);
    assert.match(page, /id="tree-search"/);
    assert.match(page, /data-filter="no-tools"/);
    assert.match(page, /id="tree-container"/);
    assert.match(page, /data-target="tool-call-c1"/);
    assert.match(page, /data-action="toggle-thinking"/);
    assert.match(page, /data-action="toggle-tools"/);
    assert.match(page, /data-action="toggle-hidden-messages"/);
    assert.match(page, /data-action="download-jsonl"/);
    assert.match(page, /id="session-jsonl"/);
    assert.match(page, /<script type="text\/javascript">/);
    assert.match(page, /↑1\.0k/);
    assert.match(page, /↓500/);
    assert.match(page, /R200/);
    assert.match(page, /\$0\.031/);
    assert.match(page, /Models:<\/span><span class="info-value">faux\/faux-1<\/span>/);
    assert.match(
        page,
        /Hi &lt;b&gt;world&lt;\/b&gt; &amp; &lt;script&gt;alert\("x"\)&lt;\/script&gt;/,
    );
    assert.match(
        page,
        /Answer &lt;i&gt;here&lt;\/i&gt; and <strong>bold<\/strong> code <code>x&lt;y&gt;<\/code>/,
    );
    assert.match(page, /<pre data-lang="js"><code class="hl">/);
    assert.match(page, /<span class="hl-kw">const<\/span> a/);
    assert.match(page, /plan &lt;b&gt;first&lt;\/b&gt;/);
    assert.match(page, /class="thinking-text"/);
    assert.match(page, /class="thinking-collapsed"/);
    assert.doesNotMatch(markdown, /plan <b>first<\/b>/);
    assert.match(page, /data:image\/png;base64,/);
    assert.match(page, /<div class="tool-execution error" id="tool-call-c1">/);
    assert.match(page, /\$ printf &#39;&lt;x&gt;&#39;/);
    assert.match(page, /<pre>&lt;output&gt;<\/pre>/);
    assert.match(page, /After the call/);
    assert.equal(page.match(/<div class="assistant-message"/g)?.length, 3);
    assert.match(page, /Error: boom &lt;bad&gt;/);
    assert.match(page, /Context compacted/);
    assert.match(page, /Short &lt;summary&gt;/);
    assert.match(page, /New context[\s\S]*Carry this/);
    assert.match(page, /<strong>Ada<\/strong> <span>commented<\/span>/);
    assert.match(page, /\$ echo hi/);
    assert.match(page, /class="tool-execution success" id="entry-7"/);
    const pageWithPaths = transcriptHtml({
        ...input,
        imageHref: (image) => image.path,
    });

    assert.match(pageWithPaths, /src="images\/entry-1-0\.png"/);
    const embedded = pageWithPaths.match(/id="session-jsonl"[^>]*>([^<]+)</);

    assert.ok(embedded?.[1]);
    const embeddedJsonl = Buffer.from(embedded[1], "base64").toString("utf8");

    assert.match(embeddedJsonl, /"href":"images\/entry-1-0\.png"/);
    assert.doesNotMatch(embeddedJsonl, /"data":"iVBORw0KGgo/);

    const json = JSON.parse(transcriptJson(input)) as {
        format: string;
        version: number;
        exportedAt: string;
        conversation: Record<string, unknown>;
        authors: Record<string, string>;
        entries: ClientEntry[];
        images: { entryId: number; data?: string; path?: string; mimeType: string }[];
    };

    assert.equal(json.format, "pi-pocket.conversation");
    assert.equal(json.version, 1);
    assert.equal(json.exportedAt, "2026-01-02T03:04:00.000Z");
    assert.equal(json.conversation.id, 42);
    assert.equal(json.conversation.title, "Test <script>title</script> & more");
    assert.equal(json.conversation.cwd, "/work");
    assert.equal(json.conversation.model, "faux/faux-1");
    assert.equal(json.authors["1"], "Ada");
    assert.equal(json.entries.length, entries.length);
    assert.equal(json.images[0]!.mimeType, "image/png");
    assert.equal(json.images[0]!.data, PNG.toString("base64"));

    const bundled = JSON.parse(transcriptJson(input, { inlineImages: false })) as typeof json;

    assert.equal(bundled.images[0]!.data, undefined);
    assert.equal(bundled.images[0]!.path, "images/entry-1-0.png");

    const jsonl = transcriptJsonl(input);
    const lines = jsonl
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);

    assert.equal(lines.length, entries.length + 2);
    assert.deepEqual(lines[0], {
        type: "session",
        version: 3,
        id: "pocket-42",
        timestamp: "2026-01-02T03:04:00.000Z",
        cwd: "/work",
    });
    assert.deepEqual(lines[1], {
        type: "session_info",
        id: "session-info",
        parentId: null,
        timestamp: "2026-01-02T03:04:00.000Z",
        name: "Test <script>title</script> & more",
    });

    let parentId = "session-info";

    for (const line of lines.slice(2)) {
        assert.equal(line.parentId, parentId);
        parentId = line.id as string;
    }

    const userEntry = lines.find(
        (line) => line.type === "message" && (line.message as { role?: string }).role === "user",
    ) as { message: Record<string, unknown> };

    assert.equal(userEntry.message.author, "Ada");
    assert.deepEqual(userEntry.message.files, ["note.txt"]);
    assert.equal(
        (userEntry.message.content as { type: string; text?: string }[])[0]!.text,
        'Hi <b>world</b> & <script>alert("x")</script>',
    );
    assert.equal(
        (userEntry.message.content as { type: string; data?: string }[])[1]!.data,
        PNG.toString("base64"),
    );

    const assistantEntry = lines.find(
        (line) =>
            line.type === "message" &&
            (line.message as { role?: string }).role === "assistant" &&
            Array.isArray((line.message as { content?: unknown[] }).content) &&
            (line.message as { content: { type?: string }[] }).content.some(
                (block) => block.type === "toolCall",
            ),
    ) as { message: { content: Record<string, unknown>[] } };
    const blocks = assistantEntry.message.content;

    assert.deepEqual(blocks[0], { type: "thinking", thinking: "plan <b>first</b>" });
    assert.equal(blocks[2]!.type, "toolCall");
    assert.equal(blocks[2]!.name, "bash");
    assert.deepEqual(blocks[2]!.arguments, { command: "printf '<x>'" });

    const resultEntry = lines.find(
        (line) =>
            line.type === "message" && (line.message as { role?: string }).role === "toolResult",
    ) as { message: { toolCallId: string; isError: boolean } };

    assert.equal(resultEntry.message.toolCallId, "c1");
    assert.equal(resultEntry.message.isError, true);

    const shellEntry = lines.find(
        (line) =>
            line.type === "message" && (line.message as { role?: string }).role === "bashExecution",
    ) as { message: Record<string, unknown> };

    assert.equal(shellEntry.message.command, "echo hi");
    assert.equal(shellEntry.message.author, "Ada");

    const custom = lines.filter((line) => line.type === "custom_message");
    const customTypes = custom.map((line) => line.customType);

    assert.ok(customTypes.includes("pocket.reset"));
    assert.ok(customTypes.includes("pocket.note"));
    assert.ok(lines.some((line) => line.type === "compaction"));

    const bundledJsonl = transcriptJsonl({ ...input, imageHref: (image) => image.path });

    assert.match(bundledJsonl, /"href":"images\/entry-1-0\.png"/);
    assert.doesNotMatch(bundledJsonl, /"data":"iVBORw0KGgo/);

    // Pi's own SessionManager opens the file and reads its title, branch, and context.
    const file = join(work, "exported-session.jsonl");

    writeFileSync(file, jsonl);
    const manager = SessionManager.open(file);

    assert.equal(manager.getSessionName(), input.title);
    assert.equal(manager.getEntries().length, entries.length + 1);
    assert.equal(manager.getBranch().length, entries.length + 1);
    const contextMessages = manager.buildSessionContext().messages;

    assert.ok(contextMessages.length > 0);
    assert.ok(contextMessages.some((message) => message.role === "assistant"));
});

test("exported Markdown escapes raw HTML and unsafe links", () => {
    const rendered = renderMarkdown(
        '<b>raw</b> [bad](javascript:alert(1)) ![bad image](data:image/svg+xml,<svg onload="alert(1)">) [good](https://example.com)',
    );

    assert.match(rendered, /&lt;b&gt;raw&lt;\/b&gt;/);
    assert.doesNotMatch(rendered, /javascript:/);
    assert.doesNotMatch(rendered, /<img/);
    assert.match(rendered, /<a href="https:\/\/example\.com"/);
});

test("a conversation exports as Markdown, HTML, JSON, JSONL, or a ZIP bundle with its images", async () => {
    const markdown = await exportRequest();

    assert.equal(markdown.status, 200);
    assert.match(markdown.headers.get("content-type") ?? "", /^text\/markdown/);
    assert.match(
        markdown.headers.get("content-disposition") ?? "",
        /^attachment; filename=".+\.md"$/,
    );
    assert.equal(markdown.headers.get("x-content-type-options"), "nosniff");
    const text = await markdown.text();

    assert.match(text, /Look <script>alert\("x"\)<\/script> & see/);
    assert.match(text, /<summary>read: note\.txt<\/summary>/);
    assert.match(text, /note body <raw>/);
    assert.match(text, /_New context\._[\s\S]*after the reset/);
    assert.match(text, /_1 image \(export the ZIP bundle to include it\)\._/);

    const html = await exportRequest("?format=html");

    assert.equal(html.status, 200);
    assert.match(html.headers.get("content-type") ?? "", /^text\/html/);
    assert.match(
        html.headers.get("content-disposition") ?? "",
        /^attachment; filename=".+\.html"$/,
    );
    const page = await html.text();

    assert.match(page, /^<!doctype html>/);
    assert.doesNotMatch(page, /<script>/);
    assert.match(page, /&lt;script&gt;alert\("x"\)&lt;\/script&gt;/);
    assert.match(page, /note body &lt;raw&gt;/);
    assert.match(page, /read it: &lt;b&gt;note&lt;\/b&gt;/);
    assert.match(page, /New context[\s\S]*keep the checklist/);
    assert.match(page, /data:image\/png;base64,/);
    assert.match(page, /class="tool-execution success"/);
    assert.match(page, /class="user-message"/);
    assert.match(page, /class="assistant-message"/);
    assert.match(page, /id="session-jsonl"/);
    assert.match(page, new RegExp(`data-name="pocket-${id}"`));

    const json = await exportRequest("?format=json");

    assert.equal(json.status, 200);
    assert.match(json.headers.get("content-type") ?? "", /^application\/json/);
    assert.match(
        json.headers.get("content-disposition") ?? "",
        /^attachment; filename=".+\.json"$/,
    );
    const data = (await json.json()) as {
        format: string;
        conversation: { id: number; title: string; cwd: string; model?: string };
        authors: Record<string, string>;
        entries: ClientEntry[];
        images: { entryId: number; index: number; mimeType: string; data: string }[];
    };

    assert.equal(data.format, "pi-pocket.conversation");
    assert.equal(data.conversation.id, Number(id));
    assert.ok(data.conversation.title.length > 0);
    assert.ok(data.conversation.cwd.length > 0);
    assert.equal(data.conversation.model, "faux/faux-vision");
    assert.ok(Object.values(data.authors).includes(owner(app).name));
    assert.ok(
        data.entries.some((entry) => entry.kind === "user" && entry.text.includes("<script>")),
    );
    assert.equal(data.images.length, 1);
    assert.equal(data.images[0]!.mimeType, "image/png");
    assert.equal(data.images[0]!.data, PNG.toString("base64"));

    const jsonl = await exportRequest("?format=jsonl");

    assert.equal(jsonl.status, 200);
    assert.match(jsonl.headers.get("content-type") ?? "", /^application\/x-ndjson/);
    assert.match(
        jsonl.headers.get("content-disposition") ?? "",
        /^attachment; filename=".+\.jsonl"$/,
    );
    assert.equal(jsonl.headers.get("x-content-type-options"), "nosniff");
    const jsonlLines = (await jsonl.text())
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);

    assert.equal(jsonlLines[0]!.type, "session");
    assert.equal(jsonlLines[0]!.version, 3);
    assert.equal(jsonlLines[0]!.id, `pocket-${id}`);
    assert.ok(
        jsonlLines.some(
            (line) =>
                line.type === "message" &&
                (line.message as { role?: string }).role === "assistant" &&
                (line.message as { content?: { type: string }[] }).content?.some(
                    (block) => block.type === "toolCall",
                ),
        ),
    );
    assert.ok(
        jsonlLines.some(
            (line) =>
                line.type === "message" && (line.message as { role?: string }).role === "user",
        ),
    );

    const zip = await exportRequest("?format=zip");

    assert.equal(zip.status, 200);
    assert.match(zip.headers.get("content-type") ?? "", /^application\/zip/);
    assert.match(zip.headers.get("content-disposition") ?? "", /^attachment; filename=".+\.zip"$/);
    const archive = unzip(Buffer.from(await zip.arrayBuffer()));
    const imageName = `images/entry-${data.images[0]!.entryId}-${data.images[0]!.index}.png`;

    assert.deepEqual(
        [...archive.keys()].sort(),
        ["conversation.html", "conversation.json", "conversation.md", imageName].sort(),
    );
    assert.ok(archive.get(imageName)!.equals(PNG));
    const bundled = JSON.parse(archive.get("conversation.json")!.toString("utf8")) as {
        images: { data?: string; path: string }[];
    };

    assert.equal(bundled.images[0]!.data, undefined);
    assert.equal(bundled.images[0]!.path, imageName);
    assert.match(
        archive.get("conversation.html")!.toString("utf8"),
        new RegExp(`src="${imageName}"`),
    );
    assert.match(
        archive.get("conversation.md")!.toString("utf8"),
        new RegExp(`!\\[Image 1\\]\\(${imageName}\\)`),
    );
});

test("an export needs access and a known format", async () => {
    assert.equal((await exportRequest("", null)).status, 401);
    assert.equal((await exportRequest("?format=pdf")).status, 400);

    const scoped = app.config.addUser("Scoped viewer", "viewer", ["999999"]).token;

    assert.equal((await exportRequest("?format=json", scoped)).status, 404);
});
