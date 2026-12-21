/**
 * A session as a file people and programs can read: Markdown for sharing, HTML for a browser, JSON for tools and
 * backup, and a ZIP bundle with all three and the transcript's images. Pi's thinking is left out of Markdown and HTML.
 */
import { presentationLine } from "./entry-presentation.ts";
import { FROM_PREFIX, splitAttachments } from "./entry-format.ts";
import type { ClientBlock, ClientEntry } from "./projection.ts";

/** Tool output beyond this keeps its start and end. */
const MAX_OUTPUT = 4000;

/** The formats a conversation exports as, by their query parameter and file extension. */
export const EXPORT_FORMATS = ["markdown", "html", "json", "zip"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** The image types a transcript carries, and their file extensions. */
const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/bmp": "bmp",
};

/** One image part of a stored entry, ready to include in an export. `index` is its position among the entry's images. */
export type ExportImage = {
    entryId: number;
    index: number;
    mimeType: string;
    data: Buffer;
    /** Its path inside an exported ZIP bundle, such as `images/entry-12-0.png`. */
    path: string;
};

/** The path an image has in an export bundle, or undefined for a type browsers cannot show. */
export function exportImagePath(
    entryId: number,
    index: number,
    mimeType: string,
): string | undefined {
    const extension = IMAGE_EXTENSIONS[mimeType];

    return extension === undefined ? undefined : `images/entry-${entryId}-${index}.${extension}`;
}

/** `value` when it is one of the export formats. */
export function parseExportFormat(value: string): ExportFormat | undefined {
    return (EXPORT_FORMATS as readonly string[]).includes(value)
        ? (value as ExportFormat)
        : undefined;
}

export type ExportInput = {
    id?: number;
    title: string;
    cwd: string;
    model?: string;
    exportedAt: Date;
    /** The whole history, oldest first, as `projectEntry(entry, true)` makes it. */
    entries: readonly ClientEntry[];
    /** The name of whoever wrote each message to Pi, by entry id. */
    authors: Readonly<Record<number, string>>;
    /** The images of the entries that carry them. */
    images?: readonly ExportImage[];
    /** Where an image shows from in this file or bundle; without one, Markdown names the images it leaves out. */
    imageHref?: (image: ExportImage) => string;
};

/** A fenced code block that no backtick run inside `text` can close early. */
export function fence(text: string, language = ""): string {
    let longest = 2;

    for (const run of text.matchAll(/`+/g)) {
        longest = Math.max(longest, run[0].length);
    }

    const marks = "`".repeat(longest + 1);

    return `${marks}${language}\n${text.replace(/\n$/, "")}\n${marks}`;
}

function clipped(text: string): string {
    if (text.length <= MAX_OUTPUT) {
        return text;
    }

    const half = MAX_OUTPUT / 2;

    return `${text.slice(0, half)}\n… ${text.length - MAX_OUTPUT} characters left out …\n${text.slice(-half)}`;
}

/** Text for a `<summary>`, which is HTML. */
const escapeSummary = (text: string) =>
    text.replace(/[&<>]/g, (char) => `&#${char.charCodeAt(0)};`);

/** Text or an attribute for HTML. */
const escapeHtml = (text: string) =>
    text.replace(
        /[&<>"']/g,
        (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!,
    );

/** Inline Markdown of one prose run, escaped first; only `https:`/`http:` links become anchors. */
function inlineMarkdown(text: string): string {
    return text
        .split(/(`[^`\n]+`)/g)
        .map((part) => {
            if (part.length > 2 && part.startsWith("`") && part.endsWith("`")) {
                return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
            }

            return escapeHtml(part)
                .replace(
                    /\[([^\]\n]+)\]\(([^)\s]+)\)/g,
                    (whole, label: string, address: string) => {
                        const href = address.replace(/&amp;/g, "&");

                        if (!/^https?:\/\//i.test(href)) {
                            return whole;
                        }

                        return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
                    },
                )
                .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
                .replace(/(^|[\s(])\*([^*\s][^*\n]*)\*(?=$|[\s).,;:!?])/g, "$1<em>$2</em>");
        })
        .join("");
}

/** A message as HTML: fenced code blocks become `<pre>`, and prose keeps its lines with inline Markdown. */
function formatText(text: string): string {
    const lines = text.split("\n");
    const out: string[] = [];
    let prose: string[] = [];

    const flush = () => {
        if (prose.length === 0) {
            return;
        }

        out.push(`<div class="text">${inlineMarkdown(prose.join("\n"))}</div>`);
        prose = [];
    };

    for (let at = 0; at < lines.length; at++) {
        const fence = /^```\s*([\w+-]*)\s*$/.exec(lines[at]!);

        if (fence === null) {
            prose.push(lines[at]!);
            continue;
        }

        flush();
        const code: string[] = [];
        const language = fence[1] ?? "";

        at++;

        while (at < lines.length && !/^```\s*$/.test(lines[at]!)) {
            code.push(lines[at]!);
            at++;
        }

        const attributes = language === "" ? "" : ` data-language="${language}"`;

        out.push(
            `<pre class="code"${attributes}><code>${escapeHtml(code.join("\n"))}</code></pre>`,
        );
    }

    flush();

    return out.join("\n");
}

/** One line naming a tool call, for its `<summary>`. HTML-escaped: summaries are HTML. */
function summary(call: Extract<ClientBlock, { type: "toolCall" }>): string {
    const args = call.args;
    const subject =
        typeof args.command === "string"
            ? args.command
            : typeof args.path === "string"
              ? args.path
              : typeof args.title === "string"
                ? args.title
                : typeof args.name === "string"
                  ? args.name
                  : "";
    const line = `${call.name}${subject === "" ? "" : `: ${subject.replace(/\s+/g, " ")}`}`;
    const short = line.length > 120 ? `${line.slice(0, 119)}…` : line;

    return escapeSummary(short);
}

type CallPart =
    | { kind: "code"; text: string; language?: string }
    | { kind: "diff"; text: string }
    | { kind: "result"; text: string; error: boolean }
    | { kind: "missing" };

/** What a tool call did: its arguments as they matter to a reader, then its result. */
function callParts(
    call: Extract<ClientBlock, { type: "toolCall" }>,
    result: Extract<ClientEntry, { kind: "toolResult" }> | undefined,
): CallPart[] {
    const args = call.args;
    const parts: CallPart[] = [];

    if (call.name === "bash" && typeof args.command === "string") {
        parts.push({ kind: "code", text: `$ ${args.command}`, language: "sh" });
    } else if (call.name === "write" && typeof args.content === "string") {
        parts.push({ kind: "code", text: clipped(args.content) });
    } else if (call.name === "codemode" && typeof args.code === "string") {
        parts.push({ kind: "code", text: args.code, language: "js" });
    } else if (call.name !== "read" && call.name !== "edit") {
        parts.push({ kind: "code", text: JSON.stringify(args, null, 2), language: "json" });
    }

    const diff = (result?.details as { diff?: unknown } | undefined)?.diff;

    if (call.name === "edit" && typeof diff === "string") {
        parts.push({ kind: "diff", text: clipped(diff) });
    } else if (result !== undefined && result.text.trim() !== "") {
        parts.push({ kind: "result", text: clipped(result.text), error: result.isError });
    } else if (result === undefined) {
        parts.push({ kind: "missing" });
    }

    return parts;
}

function groupImages(
    images: readonly ExportImage[] | undefined,
): ReadonlyMap<number, readonly ExportImage[]> {
    const groups = new Map<number, ExportImage[]>();

    for (const image of images ?? []) {
        const list = groups.get(image.entryId);

        if (list === undefined) {
            groups.set(image.entryId, [image]);
        } else {
            list.push(image);
        }
    }

    return groups;
}

function imageNote(count: number): string {
    if (count === 1) {
        return "_1 image (export the ZIP bundle to include it)._";
    }

    return `_${count} images (export the ZIP bundle to include them)._`;
}

function markdownImages(
    images: readonly ExportImage[],
    href: ((image: ExportImage) => string) | undefined,
): string {
    if (images.length === 0) {
        return "";
    }

    if (href === undefined) {
        return imageNote(images.length);
    }

    return images.map((image, index) => `![Image ${index + 1}](${href(image)})`).join("\n\n");
}

/** What a tool call did in Markdown: its arguments and result fenced, and its images. */
function callBody(
    call: Extract<ClientBlock, { type: "toolCall" }>,
    result: Extract<ClientEntry, { kind: "toolResult" }> | undefined,
    images: readonly ExportImage[],
    href: ((image: ExportImage) => string) | undefined,
): string {
    const parts: string[] = [];

    for (const part of callParts(call, result)) {
        if (part.kind === "code") {
            parts.push(fence(part.text, part.language));
        } else if (part.kind === "diff") {
            parts.push(fence(part.text, "diff"));
        } else if (part.kind === "result") {
            parts.push(`${part.error ? "Failed:\n\n" : ""}${fence(part.text)}`);
        } else {
            parts.push("_No result: the call did not finish._");
        }
    }

    const attached = markdownImages(images, href);

    if (attached !== "") {
        parts.push(attached);
    }

    return parts.join("\n\n");
}

/** A person's message: who wrote it, what they wrote, the files they attached, and their images. */
function userMarkdown(
    entry: Extract<ClientEntry, { kind: "user" }>,
    author: string | undefined,
    images: readonly ExportImage[],
    href: ((image: ExportImage) => string) | undefined,
): string {
    const [written, files] = splitAttachments(entry.text);
    const body = written.replace(FROM_PREFIX, "").trim();
    const names =
        entry.files ??
        (files ?? "")
            .split("\n")
            .map((line) => /\((.*?), /.exec(line)?.[1])
            .filter((name): name is string => name !== undefined);
    const lines = [
        `**${author ?? entry.from ?? "Someone"}**`,
        "",
        body === "" ? "_(files only)_" : body,
    ];

    if (names.length > 0) {
        lines.push("", `Attached: ${names.map((name) => `\`${name}\``).join(", ")}`);
    }

    const attached = markdownImages(images, href);

    if (attached !== "") {
        lines.push("", attached);
    }

    return lines.join("\n");
}

/** A presented input: the label opens to the full message, which stays in the file. */
function presentedMarkdown(
    entry: Extract<ClientEntry, { kind: "user" }>,
    author: string | undefined,
    images: readonly ExportImage[],
    href: ((image: ExportImage) => string) | undefined,
): string {
    const presentation = entry.presentation;
    const title =
        presentation === undefined
            ? "Input"
            : presentationLine(presentation.label, presentation.summary);

    return `<details><summary>${escapeSummary(title)}</summary>\n\n${userMarkdown(entry, author, images, href)}\n\n</details>`;
}

export function transcriptMarkdown(input: ExportInput): string {
    const results = new Map<string, Extract<ClientEntry, { kind: "toolResult" }>>();

    for (const entry of input.entries) {
        if (entry.kind === "toolResult") {
            results.set(entry.callId, entry);
        }
    }

    const images = groupImages(input.images);
    const when = input.exportedAt.toISOString().slice(0, 16).replace("T", " ");
    const sections: string[] = [
        `# ${input.title}`,
        `_Exported from Pi Pocket on ${when} UTC. Folder \`${input.cwd}\`${input.model === undefined ? "" : `, model \`${input.model}\``}._`,
    ];
    // One answer is often several model responses with tool calls between them: one "Pi" heading for all of them.
    let piSpeaking = false;

    for (const entry of input.entries) {
        if (entry.kind === "assistant") {
            const parts: string[] = [];

            for (const block of entry.blocks) {
                if (block.type === "text") {
                    parts.push(block.text);
                } else if (block.type === "toolCall") {
                    const result = results.get(block.id);

                    parts.push(
                        `<details><summary>${summary(block)}</summary>\n\n${callBody(block, result, result === undefined ? [] : (images.get(result.id) ?? []), input.imageHref)}\n\n</details>`,
                    );
                }
            }

            if (entry.stopReason === "error") {
                parts.push(`> Error: ${entry.error ?? "the model request failed."}`);
            }

            if (entry.stopReason === "aborted") {
                parts.push("_Stopped._");
            }

            if (parts.length > 0) {
                sections.push([...(piSpeaking ? [] : ["**Pi**"]), ...parts].join("\n\n"));
                piSpeaking = true;
            }

            continue;
        }

        if (entry.kind === "user") {
            sections.push(
                entry.presentation === undefined
                    ? userMarkdown(
                          entry,
                          input.authors[entry.id],
                          images.get(entry.id) ?? [],
                          input.imageHref,
                      )
                    : presentedMarkdown(
                          entry,
                          input.authors[entry.id],
                          images.get(entry.id) ?? [],
                          input.imageHref,
                      ),
            );
        } else if (entry.kind === "compaction") {
            sections.push(
                `<details><summary>Context compacted</summary>\n\n${entry.summary}\n\n</details>`,
            );
        } else if (entry.kind === "reset") {
            sections.push(
                ["---", "_New context._", entry.text ?? ""]
                    .filter((line) => line !== "")
                    .join("\n\n"),
            );
        } else if (entry.kind === "note") {
            sections.push(`_${entry.name} ${entry.text}._`);
        } else if (entry.kind === "fromPi") {
            sections.push(`---\n\n_Continued from Pi in the terminal (${entry.file})._`);
        } else if (entry.kind === "command") {
            sections.push(
                `**${entry.name}** ran \`/${entry.command}\` (not shown to Pi):\n\n${fence(entry.output)}`,
            );
        } else if (entry.kind === "shell") {
            const marks = entry.output.includes("```") ? "````" : "```";

            sections.push(
                `**${entry.name}** ran \`${entry.command}\`${entry.context ? "" : " (not shown to Pi)"}:\n\n${marks}\n${entry.output.replace(/\s+$/, "")}\n${marks}`,
            );
        }
        // Tool results show inside their calls; system entries are not for people.
        else {
            continue;
        }

        piSpeaking = false;
    }

    return `${sections.join("\n\n")}\n`;
}

/** Images for HTML: embedded as data URIs unless the caller names where they sit beside the page. */
function imageSrc(image: ExportImage, href: ((image: ExportImage) => string) | undefined): string {
    return href === undefined
        ? `data:${image.mimeType};base64,${image.data.toString("base64")}`
        : href(image);
}

function htmlImages(
    images: readonly ExportImage[],
    href: ((image: ExportImage) => string) | undefined,
): string {
    if (images.length === 0) {
        return "";
    }

    return `<div class="images">${images
        .map(
            (image, index) =>
                `<img src="${escapeHtml(imageSrc(image, href))}" alt="Image ${index + 1}" loading="lazy">`,
        )
        .join("")}</div>`;
}

function userHtmlBody(
    entry: Extract<ClientEntry, { kind: "user" }>,
    author: string | undefined,
    images: readonly ExportImage[],
    href: ((image: ExportImage) => string) | undefined,
): string {
    const [written, files] = splitAttachments(entry.text);
    const body = written.replace(FROM_PREFIX, "").trim();
    const names =
        entry.files ??
        (files ?? "")
            .split("\n")
            .map((line) => /\((.*?), /.exec(line)?.[1])
            .filter((name): name is string => name !== undefined);
    const parts = [
        `<div class="role">${escapeHtml(author ?? entry.from ?? "Someone")}</div>`,
        body === ""
            ? `<p class="files-only">(files only)</p>`
            : `<div class="text">${escapeHtml(body)}</div>`,
    ];

    if (names.length > 0) {
        parts.push(
            `<p class="attachments">Attached: ${names
                .map((name) => `<code>${escapeHtml(name)}</code>`)
                .join(", ")}</p>`,
        );
    }

    parts.push(htmlImages(images, href));

    return parts.filter((part) => part !== "").join("\n");
}

function userHtml(
    entry: Extract<ClientEntry, { kind: "user" }>,
    author: string | undefined,
    images: readonly ExportImage[],
    href: ((image: ExportImage) => string) | undefined,
): string {
    const inner = userHtmlBody(entry, author, images, href);
    const presentation = entry.presentation;

    if (presentation === undefined) {
        return `<section class="message user">\n${inner}\n</section>`;
    }

    const title = presentationLine(presentation.label, presentation.summary);

    return `<section class="message user presented">\n<details open><summary>${escapeSummary(title)}</summary>\n${inner}\n</details>\n</section>`;
}

function callHtml(
    call: Extract<ClientBlock, { type: "toolCall" }>,
    result: Extract<ClientEntry, { kind: "toolResult" }> | undefined,
    images: readonly ExportImage[],
    href: ((image: ExportImage) => string) | undefined,
): string {
    const parts: string[] = [];

    for (const part of callParts(call, result)) {
        if (part.kind === "code" || part.kind === "diff") {
            const language = part.kind === "diff" ? "diff" : (part.language ?? "");
            const attributes = language === "" ? "" : ` data-language="${escapeHtml(language)}"`;
            const className = part.kind === "diff" ? "code diff" : "code";

            parts.push(
                `<pre class="${className}"${attributes}><code>${escapeHtml(part.text)}</code></pre>`,
            );
        } else if (part.kind === "result") {
            parts.push(
                `<pre class="output${part.error ? " failed" : ""}">${escapeHtml(part.text)}</pre>`,
            );
        } else {
            parts.push(`<p class="missing">No result: the call did not finish.</p>`);
        }
    }

    const attached = htmlImages(images, href);

    if (attached !== "") {
        parts.push(attached);
    }

    return parts.join("\n");
}

const STYLES = `
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    line-height: 1.55;
    background: #f6f7f9;
    color: #1d232b;
}
main { max-width: 860px; margin: 0 auto; padding: 36px 20px 64px; }
header.page { margin-bottom: 28px; }
header.page h1 { margin: 0 0 8px; font-size: 1.75rem; line-height: 1.25; }
header.page p { margin: 4px 0; color: #5b6673; font-size: 0.875rem; }
code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 0.9em;
    background: rgba(127, 127, 127, 0.14);
    border-radius: 4px;
    padding: 0.1em 0.35em;
}
pre {
    margin: 0.6em 0;
    padding: 12px 14px;
    overflow-x: auto;
    border-radius: 8px;
    background: #111820;
    color: #e6edf3;
    font-size: 0.85rem;
    line-height: 1.45;
}
pre code { padding: 0; background: none; color: inherit; font-size: inherit; }
.message { margin: 0 0 18px; padding: 14px 16px; border-radius: 12px; background: #ffffff; border: 1px solid #dfe4ea; }
.message.user { background: #eef4ff; border-color: #cbdcff; }
.message.assistant { background: #ffffff; }
.role { margin-bottom: 6px; font-size: 0.8rem; font-weight: 650; color: #4a5665; }
.text { white-space: pre-wrap; overflow-wrap: anywhere; }
.text a { color: inherit; }
.entry + .entry { margin-top: 10px; }
.files-only, .attachments, .note { color: #5b6673; font-size: 0.9rem; }
.attachments code { margin-right: 2px; }
.images { display: flex; flex-direction: column; gap: 10px; margin-top: 10px; }
.images img { max-width: 100%; height: auto; border-radius: 8px; border: 1px solid #dfe4ea; }
.tool { margin: 8px 0; border: 1px solid #dfe4ea; border-radius: 8px; background: #fbfcfd; }
.tool > summary { cursor: pointer; padding: 8px 12px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.82rem; color: #3a4654; overflow-wrap: anywhere; }
.tool-body { padding: 0 12px 10px; }
.divider { margin: 20px 0; }
.divider details, details.presented { border: 1px solid #dfe4ea; border-radius: 8px; padding: 8px 12px; background: #fbfcfd; }
.divider summary, details.presented > summary { cursor: pointer; color: #4a5665; font-size: 0.88rem; }
blockquote.error, .error-box { margin: 8px 0 0; padding: 8px 12px; border-left: 3px solid #d14343; background: #fff1f1; color: #8a1f1f; border-radius: 4px; }
.stopped { color: #5b6673; font-style: italic; }
.message.user.presented details { border: 0; background: none; padding: 0; }
hr { border: 0; border-top: 1px solid #dfe4ea; margin: 24px 0; }
.card { margin: 0 0 18px; padding: 12px 14px; border-radius: 10px; background: #ffffff; border: 1px solid #dfe4ea; }
@media (prefers-color-scheme: dark) {
    body { background: #10151b; color: #e6edf3; }
    header.page p, .role, .files-only, .attachments, .note, .divider summary, details.presented > summary { color: #9aa7b4; }
    .message, .card, .divider details, details.presented, .tool { background: #171e26; border-color: #2b3642; }
    .message.user { background: #17243a; border-color: #2d456c; }
    .tool > summary { color: #c3ced9; }
    pre { background: #0b1016; }
    blockquote.error, .error-box { background: #331a1c; color: #ffb3b3; }
    .images img { border-color: #2b3642; }
}
`;

export function transcriptHtml(input: ExportInput): string {
    const results = new Map<string, Extract<ClientEntry, { kind: "toolResult" }>>();

    for (const entry of input.entries) {
        if (entry.kind === "toolResult") {
            results.set(entry.callId, entry);
        }
    }

    const images = groupImages(input.images);
    const when = input.exportedAt.toISOString().slice(0, 16).replace("T", " ");
    const meta = [
        `Exported from Pi Pocket on ${when} UTC`,
        `Folder <code>${escapeHtml(input.cwd)}</code>`,
        ...(input.model === undefined ? [] : [`model <code>${escapeHtml(input.model)}</code>`]),
    ].join(" · ");
    const sections: string[] = [];
    let piSpeaking = false;

    const closeAssistant = () => {
        if (piSpeaking) {
            sections.push(`</section>`);
            piSpeaking = false;
        }
    };

    for (const entry of input.entries) {
        if (entry.kind === "assistant") {
            const parts: string[] = [];

            for (const block of entry.blocks) {
                if (block.type === "text") {
                    parts.push(formatText(block.text));
                } else if (block.type === "toolCall") {
                    const result = results.get(block.id);
                    const attached = result === undefined ? [] : (images.get(result.id) ?? []);

                    parts.push(
                        `<details class="tool"><summary>${summary(block)}</summary>\n<div class="tool-body">\n${callHtml(block, result, attached, input.imageHref)}\n</div>\n</details>`,
                    );
                }
            }

            if (entry.stopReason === "error") {
                parts.push(
                    `<blockquote class="error">Error: ${escapeHtml(entry.error ?? "the model request failed.")}</blockquote>`,
                );
            }

            if (entry.stopReason === "aborted") {
                parts.push(`<p class="stopped">Stopped.</p>`);
            }

            if (parts.length > 0) {
                if (!piSpeaking) {
                    sections.push(
                        `<section class="message assistant">\n<div class="role">Pi</div>`,
                    );
                    piSpeaking = true;
                }

                sections.push(`<div class="entry">\n${parts.join("\n")}\n</div>`);
            }

            continue;
        }

        if (entry.kind === "toolResult" || entry.kind === "turnNote" || entry.kind === "other") {
            continue;
        }

        closeAssistant();

        if (entry.kind === "user") {
            sections.push(
                userHtml(
                    entry,
                    input.authors[entry.id],
                    images.get(entry.id) ?? [],
                    input.imageHref,
                ),
            );
        } else if (entry.kind === "compaction") {
            sections.push(
                `<details class="divider"><summary>Context compacted</summary>\n${formatText(entry.summary)}\n</details>`,
            );
        } else if (entry.kind === "reset") {
            sections.push(
                `<hr>\n<div class="divider"><div class="role">New context.</div>${entry.text === undefined ? "" : `\n<div class="text">${escapeHtml(entry.text)}</div>`}\n</div>`,
            );
        } else if (entry.kind === "note") {
            sections.push(
                `<p class="note"><strong>${escapeHtml(entry.name)}</strong> ${escapeHtml(entry.text)}</p>`,
            );
        } else if (entry.kind === "fromPi") {
            sections.push(
                `<hr>\n<p class="note">Continued from Pi in the terminal (<code>${escapeHtml(entry.file)}</code>).</p>`,
            );
        } else if (entry.kind === "command") {
            sections.push(
                `<section class="card command">\n<div><strong>${escapeHtml(entry.name)}</strong> ran <code>/${escapeHtml(entry.command)}</code> (not shown to Pi):</div>\n<pre class="output">${escapeHtml(entry.output)}</pre>\n</section>`,
            );
        } else if (entry.kind === "shell") {
            sections.push(
                `<section class="card shell">\n<div><strong>${escapeHtml(entry.name)}</strong> ran <code>${escapeHtml(entry.command)}</code>${entry.context ? "" : " (not shown to Pi)"}:</div>\n<pre class="output">${escapeHtml(entry.output.replace(/\s+$/, ""))}</pre>\n</section>`,
            );
        }
        // Tool results show inside their calls; system entries are not for people.
    }

    closeAssistant();

    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="Pi Pocket">
<title>${escapeHtml(input.title)}</title>
<style>${STYLES}</style>
</head>
<body>
<main>
<header class="page">
<h1>${escapeHtml(input.title)}</h1>
<p>${meta}</p>
</header>
${sections.join("\n")}
</main>
</body>
</html>
`;
}

export type JsonExportOptions = {
    /** Put each image's bytes in the JSON as base64. False writes its path inside the bundle instead. */
    inlineImages?: boolean;
    imagePath?: (image: ExportImage) => string;
};

/** The conversation as structured JSON, for tools, scripts, and backup. */
export function transcriptJson(input: ExportInput, options: JsonExportOptions = {}): string {
    const inline = options.inlineImages !== false;
    const images = (input.images ?? []).map((image) => ({
        entryId: image.entryId,
        index: image.index,
        mimeType: image.mimeType,
        bytes: image.data.length,
        ...(inline
            ? { data: image.data.toString("base64") }
            : { path: options.imagePath?.(image) ?? image.path }),
    }));
    const document = {
        format: "pi-pocket.conversation",
        version: 1,
        exportedAt: input.exportedAt.toISOString(),
        conversation: {
            ...(input.id === undefined ? {} : { id: input.id }),
            title: input.title,
            cwd: input.cwd,
            ...(input.model === undefined ? {} : { model: input.model }),
        },
        authors: input.authors,
        entries: input.entries,
        ...(images.length === 0 ? {} : { images }),
    };

    return `${JSON.stringify(document, null, 2)}\n`;
}
