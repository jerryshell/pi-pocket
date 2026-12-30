import assert from "node:assert/strict";
import { test } from "node:test";

type Piece = { start: number; end: number; text: string };

const { cardDraft, quoteBlock, shortTitle } = (await import(
    new URL("../web/card-draft.js", import.meta.url).href
)) as {
    cardDraft: (
        text: string,
        pieces?: Piece[],
        strips?: string[],
        expand?: (words: string) => string,
    ) => { title: string; notes: string | null };
    quoteBlock: (passage: string) => string;
    shortTitle: (title: string, max?: number) => string;
};

test("a card's first line is its title and the rest goes in Notes", () => {
    assert.deepEqual(cardDraft("Fix the login bug\n\nRepro steps here\nmore"), {
        title: "Fix the login bug",
        notes: "Repro steps here\nmore",
    });
    assert.deepEqual(cardDraft("  one   line  \n  "), { title: "one line", notes: null });
    assert.deepEqual(cardDraft("\n\n  \n"), { title: "", notes: null });
});

test("a first line over 200 characters splits at a space or at 200, the rest going in Notes", () => {
    const words = Array.from({ length: 50 }, (_, index) => `word${String(index)}`).join(" ");
    const cut = cardDraft(words);
    const characters = [...cut.title];

    assert.ok(characters.length <= 200);
    assert.equal(words.startsWith(cut.title), true);
    assert.equal(words, `${cut.title} ${cut.notes}`);

    const run = "x".repeat(250);
    const hard = cardDraft(run);

    assert.equal(hard.title.length, 200);
    assert.equal(hard.notes, "x".repeat(50));

    const spaced = cardDraft(`${"a".repeat(10)} ${"b".repeat(210)}`);

    assert.equal(spaced.title, "a".repeat(10));
    assert.equal(spaced.notes, "b".repeat(210));
});

test("Reply's quotes leave the words and go at the end of Notes as Markdown quotes", () => {
    const text = "Fix the login bug\n>\n> raw words\n\nDetails after the quote";
    const piece = {
        start: text.indexOf(">"),
        end: text.indexOf("\n\nDetails"),
        text: ">\n> raw words",
    };

    assert.deepEqual(cardDraft(text, [piece], []), {
        title: "Fix the login bug",
        notes: "Details after the quote\n\n>\n> raw words",
    });

    assert.equal(quoteBlock("first line\n\nthird line"), "> first line\n>\n> third line");
    assert.deepEqual(cardDraft("Title\nBody", [], ["one", "two\nlines"]), {
        title: "Title",
        notes: "Body\n\n> one\n\n> two\n> lines",
    });
});

test("pastes expand in the words, never in a quote, and a quote-only card has no title", () => {
    const label = "[Pasted text #1 · 2 lines]";
    const quote = { start: 0, end: 6, text: "> kept" };
    const text = `> kept\nUse ${label}`;

    assert.deepEqual(
        cardDraft(text, [quote], [], (words) => words.replace(label, "the\npasted text")),
        { title: "Use the", notes: "pasted text\n\n> kept" },
    );
    assert.deepEqual(
        cardDraft(
            "> [Pasted text #1]\nTitle",
            [{ start: 0, end: 19, text: "> [Pasted text #1]" }],
            [],
        ),
        {
            title: "Title",
            notes: "> [Pasted text #1]",
        },
    );
    assert.deepEqual(cardDraft("", [], ["only a quote"]), {
        title: "",
        notes: "> only a quote",
    });
});

test("a long title is cut for a notice with an ellipsis", () => {
    assert.equal(shortTitle("short"), "short");
    assert.equal(shortTitle("a".repeat(60)), `${"a".repeat(47)}…`);
});
