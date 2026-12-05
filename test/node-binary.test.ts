import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after, test } from "node:test";
import { serverNode } from "../src/server/node-binary.ts";

const root = mkdtempSync(join(realpathSync(tmpdir()), "pp-node-binary-"));

after(() => rmSync(root, { recursive: true, force: true }));

/** A file at `<root>/<folder>/<name>` that this user can run, and its path. */
function executable(folder: string, name = "node", mode = 0o755): string {
    const file = join(root, folder, name);

    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "");
    chmodSync(file, mode);

    return file;
}

test("the server runs on the launcher's own node while that file is there", () => {
    const own = executable("own");
    const onPath = executable("on-path");

    assert.equal(serverNode(own, dirname(onPath)), own);
});

test("a node removed under a running launcher is replaced by the one on PATH", () => {
    const gone = join(root, "removed", "bin", "node");
    const onPath = executable("replacement");

    assert.equal(serverNode(gone, dirname(onPath)), onPath);
});

test("with no node on PATH the launcher's own path comes back, so the start fails as it did", () => {
    const gone = join(root, "removed", "bin", "node");

    assert.equal(serverNode(gone, join(root, "nothing-here")), gone);
    assert.equal(serverNode(gone, `${join(root, "nothing-here")}${delimiter}`), gone);
    assert.equal(serverNode(gone, ""), gone);
});

test("PATH's empty entries, folders without node, and a file nobody can run do not stop the search", () => {
    const onPath = executable("last");
    // Mode bits decide on POSIX only; Windows calls a file it can see executable.
    const unreadable = process.platform === "win32" ? [] : [executable("first", "node", 0o644)];
    const path = [...unreadable, "", join(root, "nothing-here"), dirname(onPath), ""].join(
        delimiter,
    );

    assert.equal(serverNode(join(root, "removed", "node"), path), onPath);
});

test("Windows looks for node.exe, then for node", () => {
    const exe = executable("windows-exe", "node.exe");
    const plain = executable("windows-plain", "node");

    assert.equal(serverNode(join(root, "removed", "node"), dirname(exe), "win32"), exe);
    assert.equal(serverNode(join(root, "removed", "node"), dirname(plain), "win32"), plain);
});
