// The related folders extension's browser module: a folder's name and short path.
import { nameOf, shortPath } from "../src/server/extensions/related-folders/index.js";
import assert from "node:assert/strict";
import { test } from "node:test";

test("a folder's name is its last part, without a trailing slash; under home it starts with ~", () => {
    assert.equal(nameOf("/home/me/aitomall/"), "aitomall");
    assert.equal(nameOf("/"), "/");
    assert.equal(nameOf("~"), "~");
    assert.equal(shortPath("/home/me/aitomall", "/home/me"), "~/aitomall");
    assert.equal(shortPath("/srv/app", "/home/me"), "/srv/app");
    assert.equal(shortPath("/home/me", null), "/home/me");
});
