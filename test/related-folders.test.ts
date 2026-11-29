// The session menu names a session's related folders when a view has read them, without asking the server again.
import { relatedHint, relatedNameOf, rememberRelated } from "../web/related-folders.js";
import assert from "node:assert/strict";
import { test } from "node:test";

test("the related folders hint names one or two, counts more, and falls back", () => {
    assert.equal(relatedHint(901), "Pi's other folders", "not read yet");

    rememberRelated(901, []);
    assert.equal(relatedHint(901), "none yet");

    rememberRelated(901, ["/home/me/aitomall"]);
    assert.equal(relatedHint(901), "aitomall");

    rememberRelated(901, ["/home/me/aitomall", "/home/me/ctcpay"]);
    assert.equal(relatedHint(901), "aitomall, ctcpay");

    rememberRelated(901, ["/a", "/b", "/c"]);
    assert.equal(relatedHint(901), "3 folders");

    rememberRelated(901, [
        "/home/me/a-folder-with-a-very-long-name",
        "/home/me/another-folder-with-a-long-name",
    ]);
    assert.equal(relatedHint(901), "2 folders", "two long names fall back to a count");
});

test("a folder's name is its last part, without a trailing slash", () => {
    assert.equal(relatedNameOf("/home/me/aitomall/"), "aitomall");
    assert.equal(relatedNameOf("/"), "/");
    assert.equal(relatedNameOf("~"), "~");
});
