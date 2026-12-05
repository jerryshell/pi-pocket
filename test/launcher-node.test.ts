import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, linkSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { readRunning } from "../src/launcher/desktop.ts";

const root = mkdtempSync(join(realpathSync(tmpdir()), "pp-node-"));
const LAUNCHER = fileURLToPath(new URL("../src/launcher/main.ts", import.meta.url));

after(() => rmSync(root, { recursive: true, force: true }));

async function freePort(): Promise<number> {
    const probe = createServer();

    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as { port: number }).port;

    await new Promise((resolve) => probe.close(resolve));

    return port;
}

async function until<T>(check: () => T | undefined, what: string, timeoutMs = 60_000): Promise<T> {
    const started = Date.now();

    for (;;) {
        const value = check();

        if (value !== undefined) {
            return value;
        }

        if (Date.now() - started > timeoutMs) {
            throw new Error(`Timed out waiting for ${what}`);
        }

        await new Promise((resolve) => setTimeout(resolve, 50));
    }
}

/**
 * A node of the test's own, which the test can delete while the launcher runs: that is the bug it covers, a launcher
 * whose `process.execPath` an update removed, so the restart cannot spawn it. A hard link where the two folders share a
 * filesystem, and a copy where they do not.
 */
function movableNode(): string {
    const file = join(root, "node");

    try {
        linkSync(process.execPath, file);
    } catch {
        copyFileSync(process.execPath, file);
    }

    return file;
}

test(
    "a launcher whose own node was removed restarts its server with the node on PATH",
    {
        skip:
            process.platform === "win32" ? "a running program cannot be removed on Windows" : false,
    },
    async () => {
        const node = movableNode();
        const home = join(root, "home");
        const data = join(home, "data");
        const port = await freePort();
        const proc = spawn(
            node,
            [LAUNCHER, "--desktop", "--port", String(port), "--data", data, "--cwd", home],
            {
                env: {
                    ...process.env,
                    HOME: home,
                    USERPROFILE: home,
                    PI_CODING_AGENT_DIR: join(home, "agent"),
                    PI_POCKET_GUARD: "off",
                    PI_POCKET_ACCESS: "",
                },
                stdio: ["pipe", "pipe", "pipe"],
            },
        );
        let output = "";

        proc.stdout.on("data", (chunk) => (output += chunk));
        proc.stderr.on("data", (chunk) => (output += chunk));
        const exited = once(proc, "exit");

        try {
            assert.equal(
                await until(
                    () => readRunning(data)?.pid === proc.pid || undefined,
                    "the running launcher",
                ),
                true,
            );

            // The update: the path this launcher reports is gone, and a restart asks to spawn it again.
            rmSync(node);
            proc.kill("SIGUSR2");

            await until(
                () => /Server restarted\./.test(output) || undefined,
                "the replacement server",
                30_000,
            );

            const found = output.match(
                /This launcher's node is gone; the server starts with (.+)\.\n/,
            );

            assert.ok(found, "the launcher says which node runs the server now");
            assert.notEqual(found[1], node, "not the path the update removed");
            assert.ok(existsSync(found[1]!), `${found[1]} is a node that is there`);
            assert.doesNotMatch(output, /Could not run the server/);
            assert.doesNotMatch(output, /trying again in/);
        } finally {
            proc.stdin.end();
            await exited;
        }
    },
);
