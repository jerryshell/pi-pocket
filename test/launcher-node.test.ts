import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
    copyFileSync,
    existsSync,
    linkSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
} from "node:fs";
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

function help(version: string) {
    return spawnSync(
        process.execPath,
        [
            "--input-type=module",
            "--eval",
            `Object.defineProperty(process.versions, "node", { value: ${JSON.stringify(version)} });
             await import("./bin/pi-pocket.js");`,
            "--",
            "pi-pocket",
            "--help",
        ],
        { cwd: new URL("../", import.meta.url), encoding: "utf8" },
    );
}

test("the launcher warns below each Node security floor without raising the minimum", () => {
    const unsupported = help("22.18.0");

    assert.equal(unsupported.status, 1);
    assert.match(unsupported.stderr, /needs Node.js 22.19/);

    for (const [older, fixed] of [
        ["22.19.0", "22.24.0"],
        ["22.23.4", "22.24.0"],
        ["24.23.1", "24.24.0"],
        ["26.15.0", "26.15.1"],
    ] as const) {
        const result = help(older);

        assert.equal(result.status, 0, result.stderr);
        assert.ok(
            result.stderr.includes(
                `Node.js ${older} lacks security fixes: update to ${fixed} or newer.`,
            ),
        );
    }

    for (const version of ["22.24.0", "24.24.0", "26.15.1", "26.16.0"]) {
        const result = help(version);

        assert.equal(result.status, 0, result.stderr);
        assert.doesNotMatch(result.stderr, /lacks security fixes/);
    }
});

test("the desktop installers pin the same patched Node release and its official archive checksums", () => {
    const mac = readFileSync(new URL("../packaging/macos/build.sh", import.meta.url), "utf8");
    const win = readFileSync(new URL("../packaging/windows/build.ps1", import.meta.url), "utf8");

    // https://nodejs.org/dist/v26.15.1/SHASUMS256.txt
    assert.ok(mac.includes('NODE_VERSION="26.15.1"'));
    assert.ok(
        mac.includes(
            'NODE_SHA256_ARM64="6c0bb15defe2f5ce840456c1fbb47a9e53a5783ae6a6da0014b73bb81f0d2d20"',
        ),
    );
    assert.ok(
        mac.includes(
            'NODE_SHA256_X64="ebe87985d5839d0a8e44eadaab59b7beb8c06e5f76edd492c3f00c4859311fc9"',
        ),
    );
    assert.ok(win.includes('$NodeVersion = "26.15.1"'));
    assert.ok(
        win.includes(
            '$NodeSha256 = "d2547f11d5f9b9d227c73ae32ce7c47ea9acfdf1fe77421268909c5e0c37de1e"',
        ),
    );
});
