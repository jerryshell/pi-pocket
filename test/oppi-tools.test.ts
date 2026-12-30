// Oppi's tool behavior in Pi Pocket (`src/server/extensions/oppi.ts`, `src/server/local-shell.ts`): streaming output
// shaping, timeout that leaves most background jobs running, truncation with the full output file, aliases, loud argument
// errors, edit diffs, named images, and the local shell's process-group behavior.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
    cleanUp,
    context,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    type App,
    say,
    scriptedModel,
    work,
    until,
} from "./helpers.ts";
import { setExtensionSettings } from "../src/server/app/owner-settings.ts";
import { withLocalShell } from "../src/server/local-shell.ts";
import {
    collapseCarriageReturns,
    countLines,
    ShapedOutput,
    truncateMiddle,
} from "../src/server/extensions/oppi.ts";

// A 1×1 PNG.
const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
);

const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText("done")]);
    }

    const raw = /^(?:\[from: [^\]]+\] )?call (\{.*\})$/s.exec(text)?.[1];

    if (raw === undefined) {
        return fauxAssistantMessage([fauxText("noted")]);
    }

    const parsed = JSON.parse(raw) as { name: string; args?: Record<string, unknown> };

    return fauxAssistantMessage([fauxToolCall(parsed.name, (parsed.args ?? {}) as never)], {
        stopReason: "toolUse",
    });
};

let app: App;
let id: ConversationId;

before(async () => {
    app = await openApp(scriptedModel(route));
    id = await newSession(app);
});

after(async () => {
    await app?.close();
    cleanUp();
});

type ToolResult = { text: string; message: Record<string, unknown> };

async function lastResult(conversation: ConversationId): Promise<ToolResult> {
    const view = await (await app.harness.conversation(conversation, context))!.context(context);
    const message = view.messages.findLast((each) => each.role === "toolResult")!;
    const content =
        typeof message.content === "string"
            ? [{ type: "text", text: message.content }]
            : (message.content as { type: string; text?: string }[]);
    const text = content
        .flatMap((part) => (part.type === "text" ? [part.text ?? ""] : []))
        .join("\n");

    return { text, message: message as unknown as Record<string, unknown> };
}

async function call(
    name: string,
    args: Record<string, unknown>,
    conversation: ConversationId = id,
): Promise<ToolResult> {
    await say(app, conversation, `call ${JSON.stringify({ name, args })}`);

    return lastResult(conversation);
}

async function settings(change: Record<string, unknown>): Promise<void> {
    setExtensionSettings(app, owner(app), "oppi", change);
}

function alive(pid: number): boolean {
    try {
        process.kill(pid, 0);

        return true;
    } catch {
        return false;
    }
}

function kill(pid: number): void {
    try {
        process.kill(pid, "SIGKILL");
    } catch {
        // Gone already.
    }
}

// ---------------------------------------------------------------------------------------------
// Shaping
// ---------------------------------------------------------------------------------------------

test("streaming output shaping matches Oppi's collapse-then-truncate", () => {
    const samples = [
        "hello\nworld\n",
        "",
        "no newline at the end",
        Array.from({ length: 400 }, (_, index) => `line ${index + 1}`).join("\n") + "\n",
        // Progress bars, CRLF, empty frames, and a line with only carriage returns.
        "loading 10%\rloading 50%\rloading 100%\nplain\r\nnext\n\r\nlast\n",
        // A single very long line (head cut inside it), then normal lines.
        `${"x".repeat(2500)}\ntail line\n`,
        // Many short lines.
        Array.from({ length: 1500 }, (_, index) => `${index}`).join("\n") + "\n",
    ];

    for (const limit of [120, 999, 2000, 12_000]) {
        for (const sample of samples) {
            const expected = truncateMiddle(
                collapseCarriageReturns(sample),
                limit,
                "/tmp/full.log",
            );
            const emitted: string[] = [];
            const shaped = new ShapedOutput(limit, (text) => emitted.push(text));

            // Feed in small chunks, splitting lines, CRLF pairs, and multi-byte characters.
            for (let at = 0; at < sample.length; at += 7) {
                shaped.feed(sample.slice(at, at + 7));
            }

            const done = shaped.finish("/tmp/full.log");

            assert.equal(
                emitted.join(""),
                collapseCarriageReturns(sample),
                `collapsed stream (limit ${limit})`,
            );
            assert.equal(done.truncated, expected.truncated, `truncated (limit ${limit})`);
            assert.equal(done.text, expected.text, `text (limit ${limit})`);
        }
    }
});

test("countLines and collapseCarriageReturns keep Oppi's counting", () => {
    assert.equal(countLines(""), 0);
    assert.equal(countLines("\n"), 1);
    assert.equal(countLines("a\n"), 1);
    assert.equal(countLines("a\nb"), 2);
    assert.equal(countLines("a\nb\n"), 2);
    assert.equal(collapseCarriageReturns("a\rb\r\nc"), "b\nc");
});

// ---------------------------------------------------------------------------------------------
// bash
// ---------------------------------------------------------------------------------------------

test("bash notes exit codes, shows (no output), and accepts aliases", async () => {
    const hello = await call("bash", { command: "echo hello" });

    assert.equal(hello.text, "hello");

    const failed = await call("bash", { command: "exit 3" });

    assert.match(failed.text, /\[exit code 3\]/);
    assert.equal(failed.message.isError, true);

    const quiet = await call("bash", { command: "true" });

    assert.match(quiet.text, /\(no output\)/);

    const alias = await call("bash", { cmd: "echo aliased", timeoutSeconds: "10" });

    assert.match(alias.text, /aliased/);
});

test("bash names what it expects when an argument is missing", async () => {
    const missing = await call("bash", {});

    assert.match(missing.text, /missing required argument "command"/);
    assert.match(
        missing.text,
        /bash takes: command \(string, required\), timeout \(seconds, optional\)/,
    );
    assert.equal(missing.message.isError, true);
});

test("bash keeps the start and end of long output and saves the full output to a file", async () => {
    await settings({ maxOutputChars: 2000 });

    try {
        const result = await call("bash", { command: "seq 1 700" });

        assert.match(result.text, /^1\n2\n3\n/, "starts with the first lines");
        assert.match(result.text, /\n699\n700$/, "ends with the last lines");
        assert.match(result.text, /chars omitted \(lines \d+-\d+ of 700\)/);

        const path = /Full output \(700 lines\): ([^\s]+)\./.exec(result.text)?.[1];

        assert.ok(path !== undefined, "the marker gives the full output path");
        assert.ok(existsSync(path), `the full output file exists: ${path}`);

        const full = readFileSync(path, "utf8");

        assert.match(full, /^1\n2\n/);
        assert.match(full, /\n699\n700\n$/);

        rmSync(path, { force: true });
    } finally {
        await settings({ maxOutputChars: null });
    }
});

test("bash collapses carriage-return progress bars", async () => {
    const result = await call("bash", { command: "printf 'loading 10%%\\rloading 100%%\\n'" });

    assert.equal(result.text, "loading 100%");
    assert.doesNotMatch(result.text, /10%/);
});

test(
    "a bash timeout stops only the foreground; a background job survives the timeout and a normal return",
    { skip: process.platform === "win32" },
    async () => {
        const pidFile = join(work, "bg-timeout.pid");
        const pidFile2 = join(work, "bg-return.pid");
        let first: number | undefined;
        let second: number | undefined;

        await settings({ bashTimeoutSeconds: 2 });

        try {
            const started = Date.now();
            const timedOut = await call("bash", {
                command: `sleep 600 >/dev/null 2>&1 & echo $! > ${JSON.stringify(pidFile)}; echo started; sleep 600`,
            });
            const elapsed = Date.now() - started;

            first = Number(readFileSync(pidFile, "utf8").trim());
            assert.ok(
                elapsed < 10_000,
                `stopped at the timeout, not after the command: ${elapsed} ms`,
            );
            assert.match(timedOut.text, /started/);
            assert.match(timedOut.text, /timed out after 2\.0s/);
            assert.match(timedOut.text, /background jobs it started may have stopped too/);
            assert.equal(timedOut.message.isError, true);
            assert.ok(alive(first), `the background job survives the timeout: pid ${first}`);

            const returned = await call("bash", {
                command: `sleep 600 >/dev/null 2>&1 & echo $! > ${JSON.stringify(pidFile2)}; echo quick`,
            });

            second = Number(readFileSync(pidFile2, "utf8").trim());
            assert.match(returned.text, /quick/);
            assert.ok(alive(second), `the background job survives a normal return: pid ${second}`);
        } finally {
            if (first !== undefined) {
                kill(first);
            }

            if (second !== undefined) {
                kill(second);
            }

            rmSync(pidFile, { force: true });
            rmSync(pidFile2, { force: true });
            await settings({ bashTimeoutSeconds: null });
        }
    },
);

test("bash exposes this session's PI_* variables and drops a parent Pi session's", async (t) => {
    const names = [
        "PI_SESSION_ID",
        "PI_SESSION_FILE",
        "PI_PROVIDER",
        "PI_MODEL",
        "PI_REASONING_LEVEL",
        "OPPI_SESSION_UNRELATED",
    ];
    const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));

    process.env.PI_SESSION_ID = "parent-session";
    process.env.PI_SESSION_FILE = "/parent-session.jsonl";
    process.env.PI_PROVIDER = "parent-provider";
    process.env.PI_MODEL = "parent-model";
    process.env.PI_REASONING_LEVEL = "parent-level";
    process.env.OPPI_SESSION_UNRELATED = "preserved";
    t.after(() => {
        for (const [name, value] of Object.entries(saved)) {
            if (value === undefined) {
                delete process.env[name];
            } else {
                process.env[name] = value;
            }
        }
    });

    const model = app.models.getModel("faux", "faux-vision");

    assert.ok(model !== undefined);
    const reasoning = model.reasoning;

    model.reasoning = true;
    t.after(() => {
        model.reasoning = reasoning;
    });

    const session = await newSession(app);
    const show = async () =>
        (
            await call(
                "bash",
                {
                    command:
                        'printf "%s|%s|%s|%s|%s|%s" "$PI_SESSION_ID" "${PI_SESSION_FILE-unset}" "$PI_PROVIDER" "$PI_MODEL" "$PI_REASONING_LEVEL" "$OPPI_SESSION_UNRELATED"',
                },
                session,
            )
        ).text;

    assert.equal(await show(), `${String(session)}|unset|faux|faux-1|off|preserved`);

    await app.commands.configure(session, owner(app), {
        model: { provider: "faux", modelId: "faux-vision" },
        thinkingLevel: "high",
    });
    assert.equal(await show(), `${String(session)}|unset|faux|faux-vision|high|preserved`);
});

// ---------------------------------------------------------------------------------------------
// read, edit, write
// ---------------------------------------------------------------------------------------------

test("write says what it wrote, accepts aliases, and names a missing argument", async () => {
    const target = join(work, "oppi-notes.txt");

    const wrote = await call("write", { file_path: target, text: "one\ntwo\nthree\n" });

    assert.match(wrote.text, /Wrote .*oppi-notes\.txt \(3 lines, 14 bytes\)\./);
    assert.equal(readFileSync(target, "utf8"), "one\ntwo\nthree\n");

    const missing = await call("write", { path: target });

    assert.match(missing.text, /missing required argument "content"/);
    assert.match(
        missing.text,
        /write takes: path \(string, required\), content \(string, required\)/,
    );
    rmSync(target, { force: true });
});

test("edit returns the changed lines, handles several edits in one call, and names missing arguments", async () => {
    const target = join(work, "oppi-edit.txt");

    writeFileSync(target, "one\ntwo\nthree\n");

    const edited = await call("edit", {
        file_path: target,
        old_string: "two",
        new_string: "TWO",
    });

    assert.match(
        edited.text,
        /^Edited .*oppi-edit\.txt \(1 replacement\)\. Changed lines \(- old, \+ new\):/,
    );
    assert.match(edited.text, /-2 two/);
    assert.match(edited.text, /\+2 TWO/);
    assert.equal(readFileSync(target, "utf8"), "one\nTWO\nthree\n");

    const both = await call("edit", {
        path: target,
        edits: [
            { oldText: "one", newText: "ONE" },
            { oldText: "three", newText: "THREE" },
        ],
    });

    assert.match(both.text, /\(2 replacements\)/);
    assert.equal(readFileSync(target, "utf8"), "ONE\nTWO\nTHREE\n");

    const missing = await call("edit", { path: target });

    assert.match(missing.text, /missing required argument "edits"/);
    assert.match(
        missing.text,
        /edit takes: path \(string, required\), edits \(list of \{oldText, newText\}, required\)/,
    );
    rmSync(target, { force: true });
});

test("read accepts aliases, names an image's file, and names a missing path", async () => {
    const textFile = join(work, "oppi-read.txt");

    writeFileSync(textFile, "alpha\nbeta\ngamma\n");

    const line = await call("read", { file_path: textFile, line: 2, lines: 1 });

    assert.match(line.text, /beta/);
    assert.doesNotMatch(line.text, /alpha|gamma/);

    const image = join(work, "oppi-dot.png");

    writeFileSync(image, PNG);
    const vision = await newSession(app);

    await app.commands.configure(vision, owner(app), {
        model: { provider: "faux", modelId: "faux-vision" },
    });

    const read = await call("read", { path: image }, vision);
    const content = read.message.content as { type: string }[];

    assert.ok(
        content.some((part) => part.type === "image"),
        "the image is sent",
    );
    assert.match(
        read.text,
        new RegExp(`Image ${image.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\[image/png\\]`),
    );

    const missing = await call("read", { offset: 1 });

    assert.match(missing.text, /missing required argument "path"/);
    assert.match(
        missing.text,
        /read takes: path \(string, required\), offset \(first line, 1-based, optional\), limit \(number of lines, optional\)/,
    );
    rmSync(textFile, { force: true });
    rmSync(image, { force: true });
});

test("turning the module off restores Pi Durable's tool results", async () => {
    const target = join(work, "oppi-off.txt");

    try {
        await app.setExtensionEnabled(owner(app), "oppi.ts", false);
        const base = await call("write", { path: target, content: "x\n" });

        assert.match(base.text, /Successfully wrote to /);

        await app.setExtensionEnabled(owner(app), "oppi.ts", true);
        const wrapped = await call("write", { path: target, content: "x\n" });

        assert.match(wrapped.text, /Wrote .*oppi-off\.txt \(1 line, 2 bytes\)\./);
    } finally {
        await app.setExtensionEnabled(owner(app), "oppi.ts", true);
        rmSync(target, { force: true });
    }
});

// ---------------------------------------------------------------------------------------------
// Local shell
// ---------------------------------------------------------------------------------------------

test("the local shell streams output, keeps spill files, and kills the group on abort", async () => {
    const env = withLocalShell(new NodeExecutionEnv({ cwd: work }));

    try {
        const chunks: string[] = [];
        const streamed = await env.exec(
            "echo a; printf b",
            { onOutput: (text) => chunks.push(text) },
            BACKGROUND_CONTEXT,
        );

        assert.ok(streamed.ok);
        assert.equal(streamed.value.exitCode, 0);
        assert.equal(chunks.join(""), "a\nb");

        const spilled = await env.exec(
            "printf '123456789012345\\n'",
            {
                spill: { afterBytes: 10, afterLines: 100 },
                onOutput: () => {},
            },
            BACKGROUND_CONTEXT,
        );

        assert.ok(spilled.ok);
        assert.ok(spilled.value.spillPath !== undefined, "spilled output keeps its file");
        assert.equal(readFileSync(spilled.value.spillPath, "utf8"), "123456789012345\n");
        rmSync(spilled.value.spillPath, { force: true });

        const pidFile = join(root, "local-shell-abort.pid");
        const abort = new AbortController();
        const aborted = await env.exec(
            `sleep 600 >/dev/null 2>&1 & echo $! > ${JSON.stringify(pidFile)}; echo up; sleep 600`,
            {
                onOutput: (text) => {
                    if (text.includes("up")) {
                        abort.abort();
                    }
                },
            },
            withAbortSignal(abort.signal, BACKGROUND_CONTEXT),
        );
        const pid = Number(readFileSync(pidFile, "utf8").trim());

        assert.ok(!aborted.ok);
        assert.equal(aborted.ok ? "" : aborted.error.code, "aborted");
        await until(
            () => !alive(pid),
            `a Stop to kill the whole group, including background jobs: pid ${pid}`,
        );
        rmSync(pidFile, { force: true });
    } finally {
        await env.cleanup(BACKGROUND_CONTEXT);
    }
});
