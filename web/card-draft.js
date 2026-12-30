// A message box's words as a Kanban card: the first line is the title, the rest goes in Notes, and the quotes go at
// the end of Notes as Markdown quotes. The message box (`composer.js`) sends cards with it.
export const CARD_TITLE_MAX = 200;
export const CARD_NOTES_MAX = 8000;
export const CARD_ATTACHMENTS_MAX = 20;
export const CARD_NOTICE_TITLE = 48;

const lines = (text) => text.replace(/\r\n?/g, "\n");

/** A passage's lines as a Markdown quote (`> …`), as a quote strip holds it. */
export function quoteBlock(passage) {
    const text = lines(passage).trim();

    return text
        .split("\n")
        .map((line) => (line === "" ? ">" : `> ${line}`))
        .join("\n");
}

/** A card's title, cut to `max` characters for a notice, with an ellipsis where it was cut. */
export function shortTitle(title, max = CARD_NOTICE_TITLE) {
    const characters = [...title];

    return characters.length > max
        ? `${characters.slice(0, max - 1).join("")}…`
        : characters.join("");
}

/** Split a title line into a title of at most `CARD_TITLE_MAX` code points and the words that did not fit. */
function splitTitle(line) {
    const title = line.trim().replace(/\s+/g, " ");
    const characters = [...title];

    if (characters.length <= CARD_TITLE_MAX) {
        return { title, overflow: "" };
    }

    let cut = CARD_TITLE_MAX;

    for (let at = CARD_TITLE_MAX - 1; at > 0; at -= 1) {
        if (/\s/.test(characters[at])) {
            cut = at;
            break;
        }
    }

    return {
        title: characters.slice(0, cut).join("").trim().replace(/\s+/g, " "),
        overflow: characters.slice(cut).join("").trim(),
    };
}

/**
 * A card from the box's text: `pieces` are Reply's quotes in it (`{ start, end, text }`) and `strips` are its quote
 * strips. They are left out of the words and added to the end of Notes as Markdown quotes. `expand` expands the long
 * pastes' placeholders in the words, never in a quote. The first line is the title, with whitespace collapsed; if it is
 * longer than `CARD_TITLE_MAX`, it is cut at a space (or at the limit) and the rest goes at the start of Notes.
 */
export function cardDraft(text, pieces = [], strips = [], expand = (words) => words) {
    let words = "";
    let at = 0;

    for (const piece of pieces) {
        words += expand(text.slice(at, piece.start));
        at = piece.end;
    }

    words += expand(text.slice(at));

    const quotes = [
        ...pieces.map((piece) => lines(piece.text).trim()),
        ...strips.map(quoteBlock),
    ].filter((block) => block !== "");
    const body = lines(words).trim();

    if (body === "") {
        return { title: "", notes: quotes.length === 0 ? null : quotes.join("\n\n") };
    }

    const [first = "", ...rest] = body.split("\n");
    const { title, overflow } = splitTitle(first);
    const restText = [overflow, ...rest].join("\n").trim();
    const notes = [restText, ...quotes].filter((block) => block !== "").join("\n\n");

    return { title, notes: notes === "" ? null : notes };
}
