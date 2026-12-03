// The related folders extension's browser module: the names and hints its sheet, launcher, and top bar show.
import { hintOf, nameOf, shortPath } from "../src/server/extensions/related-folders/index.js";
import assert from "node:assert/strict";
import { test } from "node:test";

test("the hint names one or two, counts more, and falls back", () => {
    assert.equal(hintOf(undefined), "Pi's other folders", "not read yet");
    assert.equal(hintOf([]), "none yet");
    assert.equal(hintOf(["/home/me/aitomall"]), "aitomall");
    assert.equal(hintOf(["/home/me/aitomall", "/home/me/ctcpay"]), "aitomall, ctcpay");
    assert.equal(hintOf(["/a", "/b", "/c"]), "3 folders");
    assert.equal(
        hintOf([
            "/home/me/a-folder-with-a-very-long-name",
            "/home/me/another-folder-with-a-long-name",
        ]),
        "2 folders",
        "two long names fall back to a count",
    );
});

test("a folder's name is its last part, without a trailing slash; under home it starts with ~", () => {
    assert.equal(nameOf("/home/me/aitomall/"), "aitomall");
    assert.equal(nameOf("/"), "/");
    assert.equal(nameOf("~"), "~");
    assert.equal(shortPath("/home/me/aitomall", "/home/me"), "~/aitomall");
    assert.equal(shortPath("/srv/app", "/home/me"), "/srv/app");
    assert.equal(shortPath("/home/me", null), "/home/me");
});
