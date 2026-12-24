/**
 * A session as a file people and programs can read: Markdown for sharing, an interactive HTML viewer modeled after Pi's
 * HTML export, structured JSON, Pi session JSONL, and a ZIP bundle with Markdown, HTML, JSON, and the images. Markdown
 * leaves Pi's thinking out; HTML includes it behind a toggle.
 */
import { presentationLine } from "./entry-presentation.ts";
import { FROM_PREFIX, splitAttachments } from "./entry-format.ts";
import type { ClientBlock, ClientEntry } from "./projection.ts";

export { transcriptHtml } from "./export-html.ts";
export { transcriptJsonl } from "./export-session.ts";
export type { SessionExport, SessionExportOptions } from "./export-session.ts";

/** Tool output beyond this keeps its start and end. */
const MAX_OUTPUT = 4000;

/** The formats a conversation exports as, by their query parameter and file extension. */
export const EXPORT_FORMATS = ["markdown", "html", "json", "jsonl", "zip"] as const;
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

/** Token and cost totals of a conversation's model responses. */
export type ExportUsage = {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cost: {
        input: number;
        output: number;
        cacheRead: number;
        cacheWrite: number;
        total: number;
    };
};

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
    /** The conversation's token and cost totals, when the caller knows them. */
    usage?: ExportUsage;
    /** Each entry's own usage, by entry id. */
    entryUsage?: Readonly<Record<number, ExportUsage>>;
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
        } else if (entry.kind === "widgetSend") {
            sections.push(
                `**${escapeSummary(entry.byName)}** sent from ${escapeSummary(entry.name)} (v${entry.version}):\n\n${fence(entry.json, "json")}`,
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
