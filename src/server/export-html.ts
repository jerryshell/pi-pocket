/**
 * An interactive, self-contained HTML viewer for an exported session, modeled after Pi's HTML export: a sidebar with
 * search and filters, a header with totals and toggles, rendered Markdown with syntax colors, collapsible thinking and
 * tool output, hidden messages, image previews, deep links, and a JSONL download. The page renders without JavaScript
 * for reading and uses a small inline script for its controls.
 */
import { readFileSync } from "node:fs";
import { Marked } from "marked";
import { highlight, langOf } from "../../web/highlight.js";
import { FROM_PREFIX, splitAttachments } from "./entry-format.ts";
import { presentationLine } from "./entry-presentation.ts";
import { sessionExport, transcriptJsonl } from "./export-session.ts";
import type { ExportImage, ExportInput, ExportUsage } from "./export.ts";
import type { ClientBlock, ClientEntry } from "./projection.ts";

const VIEWER_CSS = readFileSync(new URL("./export-html/viewer.css", import.meta.url), "utf8");
const VIEWER_JS = readFileSync(new URL("./export-html/viewer.js", import.meta.url), "utf8");

const ESCAPES: Readonly<Record<string, string>> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
};

function escapeHtml(text: string): string {
    return text.replace(/[&<>"']/g, (char) => ESCAPES[char]!);
}

/** Text for a `<summary>`, which is HTML. */
function escapeSummary(text: string): string {
    return text.replace(/[&<>]/g, (char) => `&#${char.charCodeAt(0)};`);
}

function escapeText(text: string): string {
    return escapeHtml(text).replace(/\r?\n/g, "<br>");
}

/** A URL safe to put in an anchor or image: relative or one of the schemes Pi's HTML export allows. */
function safeMarkdownUrl(value: string): string | undefined {
    const href = value.trim().replace(/[\u0000-\u001f\u007f]/g, "");

    if (href === "") {
        return "";
    }

    const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(href);

    if (scheme !== null && !/^(https?|mailto|tel|ftp)$/i.test(scheme[1]!)) {
        return undefined;
    }

    return href;
}

function safeMarkdownImageUrl(value: string): string | undefined {
    const href = value.trim().replace(/[\u0000-\u001f\u007f]/g, "");

    if (/^data:image\/(?:png|jpe?g|gif|webp);base64,/i.test(href)) {
        return href;
    }

    return safeMarkdownUrl(href);
}

const markdown = new Marked({ gfm: true, breaks: true });

markdown.use({
    renderer: {
        // Raw HTML in a message or reply is shown as text, never as markup.
        html({ text }) {
            return escapeHtml(text);
        },
        link(token) {
            const href = safeMarkdownUrl(token.href);

            if (href === undefined) {
                return this.parser.parseInline(token.tokens);
            }

            const title =
                token.title === null || token.title === undefined
                    ? ""
                    : ` title="${escapeHtml(token.title)}"`;
            const body = this.parser.parseInline(token.tokens);

            if (href === "") {
                return body;
            }

            return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer"${title}>${body}</a>`;
        },
        image(token) {
            const href = safeMarkdownImageUrl(token.href);

            if (href === undefined || href === "") {
                return escapeHtml(token.text || "");
            }

            const title =
                token.title === null || token.title === undefined
                    ? ""
                    : ` title="${escapeHtml(token.title)}"`;

            return `<img src="${escapeHtml(href)}" alt="${escapeHtml(token.text || "")}"${title} loading="lazy" decoding="async">`;
        },
        code(token) {
            const name = (token.lang ?? "").trim().split(/\s+/)[0] ?? "";
            const safe = /^[\w+#.-]{1,24}$/.test(name) ? name : "";
            const language = safe === "" ? undefined : langOf(safe);
            const body =
                language === undefined ? escapeHtml(token.text) : highlight(token.text, language);

            return `<pre${safe === "" ? "" : ` data-lang="${escapeHtml(safe)}"`}><code${language === undefined ? "" : ' class="hl"'}>\n${body}</code></pre>\n`;
        },
        codespan({ text }) {
            return `<code>${escapeHtml(text)}</code>`;
        },
        checkbox({ checked }) {
            return checked ? "☑ " : "☐ ";
        },
    },
});

/** Markdown as safe HTML, with raw HTML escaped and code blocks highlighted. */
export function renderMarkdown(text: string): string {
    if (text.trim() === "") {
        return "";
    }

    return markdown.parse(text, { async: false });
}

function preview(text: string, max = 100): string {
    const flat = text.replace(/[\n\t\r]+/g, " ").trim();

    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function entryAt(entry: ClientEntry): number | undefined {
    const at = (entry as { at?: unknown }).at;

    return typeof at === "number" && Number.isFinite(at) ? at : undefined;
}

function timeLabel(entry: ClientEntry): string {
    const at = entryAt(entry);

    return at === undefined ? "" : `${new Date(at).toISOString().slice(11, 19)} UTC`;
}

function timestampHtml(entry: ClientEntry): string {
    const label = timeLabel(entry);

    return label === "" ? "" : `<div class="message-timestamp">${label}</div>`;
}

function formatTokens(count: number): string {
    if (count < 1000) {
        return String(count);
    }

    if (count < 10000) {
        return `${(count / 1000).toFixed(1)}k`;
    }

    if (count < 1000000) {
        return `${Math.round(count / 1000)}k`;
    }

    return `${(count / 1000000).toFixed(1)}M`;
}

function groupImages(images: readonly ExportImage[] | undefined): Map<number, ExportImage[]> {
    const grouped = new Map<number, ExportImage[]>();

    for (const image of images ?? []) {
        const list = grouped.get(image.entryId);

        if (list === undefined) {
            grouped.set(image.entryId, [image]);
        } else {
            list.push(image);
        }
    }

    return grouped;
}

function imageSrc(image: ExportImage, href: ((image: ExportImage) => string) | undefined): string {
    return href === undefined
        ? `data:${image.mimeType};base64,${image.data.toString("base64")}`
        : href(image);
}

function renderImages(
    images: readonly ExportImage[],
    href: ((image: ExportImage) => string) | undefined,
    className: string,
): string {
    if (images.length === 0) {
        return "";
    }

    const tags = images
        .map(
            (image, index) =>
                `<img class="${className}" src="${escapeHtml(imageSrc(image, href))}" alt="Image ${index + 1}" loading="lazy" decoding="async">`,
        )
        .join("");

    return `<div class="image-grid">${tags}</div>`;
}

function formatExpandableOutput(text: string, maxLines: number, lang?: string): string {
    const normalized = text.replace(/\r\n/g, "\n").replace(/\t/g, "   ");
    const lines = normalized.split("\n");
    const display = lines.slice(0, maxLines);
    const remaining = lines.length - maxLines;
    const language = lang === undefined ? undefined : langOf(lang);
    const render = (source: string): string =>
        language === undefined
            ? `<pre>${escapeHtml(source)}</pre>`
            : `<pre><code class="hl">${highlight(source, language)}</code></pre>`;

    if (remaining <= 0) {
        return `<div class="tool-output">${render(normalized)}</div>`;
    }

    return `<div class="tool-output expandable" role="button" tabindex="0"><div class="output-preview">${render(display.join("\n"))}<div class="expand-hint">… (${remaining} more lines)</div></div><div class="output-full">${render(normalized)}</div></div>`;
}

function renderDiff(diff: string): string {
    const lines = diff
        .replace(/\r\n/g, "\n")
        .split("\n")
        .map((line) => {
            const cls = line.startsWith("+")
                ? "diff-added"
                : line.startsWith("-")
                  ? "diff-removed"
                  : "diff-context";

            return `<div class="${cls}">${escapeHtml(line.replace(/\t/g, "   "))}</div>`;
        })
        .join("");

    return `<div class="tool-diff">${lines}</div>`;
}

function argText(args: Record<string, unknown>, ...names: string[]): string | undefined {
    for (const name of names) {
        const value = args[name];

        if (typeof value === "string") {
            return value;
        }
    }

    return undefined;
}

function argPath(args: Record<string, unknown>): string | undefined {
    return argText(args, "path", "file_path");
}

function argRange(args: Record<string, unknown>): string {
    const offset = typeof args.offset === "number" ? args.offset : undefined;
    const limit = typeof args.limit === "number" ? args.limit : undefined;

    if (offset === undefined && limit === undefined) {
        return "";
    }

    if (limit === undefined) {
        return `:${offset ?? 1}`;
    }

    return `:${offset ?? 1}-${(offset ?? 1) + limit - 1}`;
}

function resultText(result: Extract<ClientEntry, { kind: "toolResult" }> | undefined): string {
    if (result === undefined) {
        return "";
    }

    return result.text.replace(/\s+$/, "");
}

function renderToolCall(
    call: Extract<ClientBlock, { type: "toolCall" }>,
    result: Extract<ClientEntry, { kind: "toolResult" }> | undefined,
    images: readonly ExportImage[],
    href: ((image: ExportImage) => string) | undefined,
): string {
    const status = result === undefined ? "pending" : result.isError ? "error" : "success";
    const id = `tool-call-${escapeHtml(call.id)}`;
    const args = call.args;
    let body = "";
    const missing =
        result === undefined
            ? `<div class="tool-output missing">No result: the call did not finish.</div>`
            : "";

    if (call.name === "bash") {
        const command = argText(args, "command", "cmd");

        body += `<div class="tool-header"><span class="tool-name">bash</span></div><div class="tool-command">$ ${escapeHtml(command ?? "...")}</div>`;

        const output = resultText(result);

        if (output !== "") {
            body += formatExpandableOutput(output, 5);
        }
    } else if (call.name === "read") {
        const path = argPath(args);

        body += `<div class="tool-header"><span class="tool-name">read</span> <span class="tool-path">${escapeHtml(path ?? "…")}${escapeHtml(argRange(args))}</span></div>`;

        const output = resultText(result);

        if (output !== "") {
            body += formatExpandableOutput(
                output,
                10,
                path === undefined ? undefined : langOf(path),
            );
        }
    } else if (call.name === "write") {
        const path = argPath(args);
        const content = argText(args, "content");
        const lineCount =
            content === undefined
                ? ""
                : ` <span class="line-count">(${content.split("\n").length} lines)</span>`;

        body += `<div class="tool-header"><span class="tool-name">write</span> <span class="tool-path">${escapeHtml(path ?? "…")}</span>${lineCount}</div>`;

        if (content !== undefined && content !== "") {
            body += formatExpandableOutput(
                content,
                10,
                path === undefined ? undefined : langOf(path),
            );
        }

        const output = resultText(result);

        if (output !== "") {
            body += formatExpandableOutput(output, 10);
        }
    } else if (call.name === "edit") {
        const path = argPath(args);

        body += `<div class="tool-header"><span class="tool-name">edit</span> <span class="tool-path">${escapeHtml(path ?? "…")}</span></div>`;

        const diff = (result?.details as { diff?: unknown } | undefined)?.diff;

        if (typeof diff === "string") {
            body += renderDiff(diff);
        } else {
            const output = resultText(result);

            if (output !== "") {
                body += formatExpandableOutput(output, 10);
            }
        }
    } else if (call.name === "codemode") {
        const code = argText(args, "code");

        body += `<div class="tool-header"><span class="tool-name">codemode</span></div>`;

        if (code !== undefined) {
            body += formatExpandableOutput(code, 10, "js");
        }

        const output = resultText(result);

        if (output !== "") {
            body += formatExpandableOutput(output, 10);
        }
    } else {
        body += `<div class="tool-header"><span class="tool-name">${escapeHtml(call.name)}</span></div>`;

        const argsText = JSON.stringify(args, null, 2);

        if (argsText !== "{}") {
            body += formatExpandableOutput(argsText, 10, "json");
        }

        const output = resultText(result);

        if (output !== "") {
            body += formatExpandableOutput(output, 10);
        }
    }

    body += missing;
    body += renderImages(images, href, "tool-image");

    return `<div class="tool-execution ${status}" id="${id}">${body}</div>`;
}

function userParts(entry: Extract<ClientEntry, { kind: "user" }>): {
    body: string;
    names: string[];
} {
    const [written, files] = splitAttachments(entry.text);
    const body = written.replace(FROM_PREFIX, "").trim();
    const names =
        entry.files ??
        (files ?? "")
            .split("\n")
            .map((line) => /\((.*?), /.exec(line)?.[1])
            .filter((name): name is string => name !== undefined);

    return { body, names };
}

function renderUser(
    entry: Extract<ClientEntry, { kind: "user" }>,
    author: string | undefined,
    images: readonly ExportImage[],
    href: ((image: ExportImage) => string) | undefined,
): string {
    const { body, names } = userParts(entry);
    const name = author ?? entry.from ?? "Someone";
    const attached = renderImages(images, href, "message-image");
    const text =
        body !== ""
            ? `<div class="markdown-content">${renderMarkdown(body)}</div>`
            : names.length === 0 && images.length === 0
              ? `<p class="files-only">(empty message)</p>`
              : names.length > 0 && images.length === 0
                ? `<p class="files-only">(files only)</p>`
                : "";
    const files =
        names.length === 0
            ? ""
            : `<p class="attachments">Attached: ${names.map((each) => `<code>${escapeHtml(each)}</code>`).join(", ")}</p>`;
    const inner = `<div class="role">${escapeHtml(name)}</div>${attached}${text}${files}`;
    const id = `entry-${entry.id}`;
    const copy = renderCopyButton(entry.id);
    const timestamp = timestampHtml(entry);

    if (entry.presentation === undefined) {
        return `<div class="user-message" id="${id}">${copy}${timestamp}${inner}</div>`;
    }

    const title = presentationLine(entry.presentation.label, entry.presentation.summary);

    return `<div class="user-message presented" id="${id}">${copy}${timestamp}<details open><summary>${escapeSummary(title)}</summary><div class="presented-body">${inner}</div></details></div>`;
}

function renderAssistant(
    entry: Extract<ClientEntry, { kind: "assistant" }>,
    results: ReadonlyMap<string, Extract<ClientEntry, { kind: "toolResult" }>>,
    images: ReadonlyMap<number, readonly ExportImage[]>,
    href: ((image: ExportImage) => string) | undefined,
): string {
    const id = `entry-${entry.id}`;
    let body = `<div class="role">Pi</div>`;

    for (const block of entry.blocks) {
        if (block.type === "text" && block.text.trim() !== "") {
            body += `<div class="assistant-text markdown-content">${renderMarkdown(block.text)}</div>`;
        } else if (block.type === "thinking" && block.text.trim() !== "") {
            body += `<div class="thinking-block"><div class="thinking-text">${escapeHtml(block.text)}</div><div class="thinking-collapsed">Thinking …</div></div>`;
        }
    }

    for (const block of entry.blocks) {
        if (block.type === "toolCall") {
            const result = results.get(block.id);
            const attached = result === undefined ? [] : (images.get(result.id) ?? []);

            body += renderToolCall(block, result, attached, href);
        }
    }

    if (entry.stopReason === "aborted") {
        body += `<p class="stopped">Stopped.</p>`;
    } else if (entry.stopReason === "error") {
        body += `<blockquote class="error-text">Error: ${escapeHtml(entry.error ?? "the model request failed.")}</blockquote>`;
    }

    return `<div class="assistant-message" id="${id}">${renderCopyButton(entry.id)}${timestampHtml(entry)}${body}</div>`;
}

function renderCopyButton(entryId: number): string {
    return `<button type="button" class="copy-link-btn" data-entry-id="${entryId}" title="Copy link to this message"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg></button>`;
}

function renderEntry(
    entry: ClientEntry,
    input: ExportInput,
    results: ReadonlyMap<string, Extract<ClientEntry, { kind: "toolResult" }>>,
    images: ReadonlyMap<number, readonly ExportImage[]>,
): string {
    const id = `entry-${entry.id}`;

    if (entry.kind === "user") {
        return renderUser(
            entry,
            input.authors[entry.id],
            images.get(entry.id) ?? [],
            input.imageHref,
        );
    }

    if (entry.kind === "assistant") {
        return renderAssistant(entry, results, images, input.imageHref);
    }

    if (entry.kind === "compaction") {
        return `<div class="compaction expandable" role="button" tabindex="0" id="${id}"><div class="compaction-label">[compaction]</div><div class="compaction-collapsed">Context compacted</div><div class="compaction-content markdown-content">${renderMarkdown(entry.summary)}</div></div>`;
    }

    if (entry.kind === "reset") {
        return `<div class="reset-entry" id="${id}"><div class="reset-label">New context</div>${entry.text === undefined ? "" : `<div class="markdown-content">${renderMarkdown(entry.text)}</div>`}</div>`;
    }

    if (entry.kind === "note") {
        return `<div class="note-entry" id="${id}">${timestampHtml(entry)}<strong>${escapeHtml(entry.name)}</strong> <span>${escapeText(entry.text)}</span></div>`;
    }

    if (entry.kind === "turnNote") {
        return `<div class="hook-message hook-message-hidden" id="${id}"><div class="hook-type">[turn note · ${escapeHtml(entry.source)}]</div><div class="hook-content">${escapeText(entry.text)}</div></div>`;
    }

    if (entry.kind === "fromPi") {
        return `<div class="from-pi-entry" id="${id}">Continued from Pi in the terminal (<code>${escapeHtml(entry.file)}</code>)${entry.title === "" ? "" : ` · ${escapeHtml(entry.title)}`}.</div>`;
    }

    if (entry.kind === "shell") {
        const failed = entry.status !== "done";
        const detail =
            entry.status === "done"
                ? ""
                : `<div class="tool-status">${escapeHtml(entry.status)}${entry.code === undefined ? "" : ` (exit ${entry.code})`}</div>`;
        const output = entry.output.replace(/\s+$/, "");

        return `<div class="tool-execution ${failed ? "error" : "success"}" id="${id}">${timestampHtml(entry)}<div class="tool-header"><span class="tool-name">${escapeHtml(entry.name)}</span>${entry.context ? "" : ' <span class="muted">(not shown to Pi)</span>'}</div><div class="tool-command">$ ${escapeHtml(entry.command)}</div>${detail}${output === "" ? "" : formatExpandableOutput(output, 10)}</div>`;
    }

    if (entry.kind === "command") {
        const output = entry.output.replace(/\s+$/, "");

        return `<div class="custom-message command-card" id="${id}">${timestampHtml(entry)}<div class="hook-type"><strong>${escapeHtml(entry.name)}</strong> ran <code>/${escapeHtml(entry.command)}</code> (not shown to Pi):</div>${output === "" ? "" : formatExpandableOutput(output, 10)}</div>`;
    }

    if (entry.kind === "toolResult" || entry.kind === "other") {
        return "";
    }

    return "";
}

const EMPTY_USAGE: ExportUsage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

type EntryStats = {
    userMessages: number;
    assistantMessages: number;
    toolResults: number;
    customMessages: number;
    compactions: number;
    toolCalls: number;
    models: string[];
};

function computeStats(input: ExportInput): EntryStats {
    const stats: EntryStats = {
        userMessages: 0,
        assistantMessages: 0,
        toolResults: 0,
        customMessages: 0,
        compactions: 0,
        toolCalls: 0,
        models: [],
    };
    const models = new Set<string>();

    if (input.model !== undefined && input.model !== "") {
        models.add(input.model);
    }

    for (const entry of input.entries) {
        if (entry.kind === "user") {
            stats.userMessages++;
        } else if (entry.kind === "assistant") {
            stats.assistantMessages++;

            if (entry.model !== undefined && entry.model !== "") {
                models.add(
                    entry.provider === undefined || entry.provider === ""
                        ? entry.model
                        : `${entry.provider}/${entry.model}`,
                );
            }

            stats.toolCalls += entry.blocks.filter((block) => block.type === "toolCall").length;
        } else if (entry.kind === "toolResult") {
            stats.toolResults++;
        } else if (entry.kind === "compaction") {
            stats.compactions++;
        } else if (
            entry.kind === "note" ||
            entry.kind === "turnNote" ||
            entry.kind === "fromPi" ||
            entry.kind === "command" ||
            entry.kind === "reset"
        ) {
            stats.customMessages++;
        }
    }

    stats.models = [...models];

    return stats;
}

function formatToolCallLabel(name: string, args: Record<string, unknown>): string {
    const subject =
        argText(args, "command", "cmd") ??
        argPath(args) ??
        argText(args, "title") ??
        argText(args, "name") ??
        "";

    return subject === "" ? name : `${name}: ${preview(subject)}`;
}

type TreeRow = {
    target: string;
    role: string;
    label: string;
    search: string;
    hidden?: boolean;
    quiet?: boolean;
    tool?: boolean;
};

function treeRows(input: ExportInput): TreeRow[] {
    const rows: TreeRow[] = [];
    const calls = new Map<string, { name: string; args: Record<string, unknown> }>();

    for (const entry of input.entries) {
        if (entry.kind !== "assistant") {
            continue;
        }

        for (const block of entry.blocks) {
            if (block.type === "toolCall") {
                calls.set(block.id, { name: block.name, args: block.args });
            }
        }
    }

    for (const entry of input.entries) {
        if (entry.kind === "user") {
            const { body, names } = userParts(entry);
            const label =
                body === ""
                    ? names.length > 0
                        ? `[files: ${names.join(", ")}]`
                        : "(empty)"
                    : preview(body);

            rows.push({
                target: `entry-${entry.id}`,
                role: "user",
                label,
                search: `${body} ${names.join(" ")} ${entry.from ?? ""}`,
            });
        } else if (entry.kind === "assistant") {
            const text = entry.blocks
                .filter((block) => block.type === "text")
                .map((block) => block.text)
                .join("\n")
                .trim();
            const thinking = entry.blocks
                .filter((block) => block.type === "thinking")
                .map((block) => block.text)
                .join("\n");
            const callsText = entry.blocks
                .filter((block) => block.type === "toolCall")
                .map((block) => formatToolCallLabel(block.name, block.args))
                .join(" ");
            const error = entry.stopReason === "error" ? (entry.error ?? "error") : "";
            const aborted = entry.stopReason === "aborted";
            const label =
                text !== ""
                    ? preview(text)
                    : aborted
                      ? "(aborted)"
                      : error !== ""
                        ? preview(error)
                        : "(no text)";

            rows.push({
                target: `entry-${entry.id}`,
                role: "assistant",
                label,
                search: `${text} ${thinking} ${callsText} ${error}`,
                hidden: text === "" && error === "" && !aborted,
            });
        } else if (entry.kind === "toolResult") {
            const call = calls.get(entry.callId);
            const label =
                call === undefined ? `[${entry.name}]` : formatToolCallLabel(call.name, call.args);

            rows.push({
                target: call === undefined ? "entry-orphan" : `tool-call-${entry.callId}`,
                role: "tool",
                label,
                search: `${label} ${entry.text}`,
                tool: true,
            });
        } else if (entry.kind === "compaction") {
            rows.push({
                target: `entry-${entry.id}`,
                role: "compaction",
                label: "Context compacted",
                search: `compaction ${entry.summary}`,
            });
        } else if (entry.kind === "reset") {
            rows.push({
                target: `entry-${entry.id}`,
                role: "reset",
                label: preview(entry.text ?? "") || "New context",
                search: `new context reset ${entry.text ?? ""}`,
            });
        } else if (entry.kind === "note") {
            rows.push({
                target: `entry-${entry.id}`,
                role: "note",
                label: `${entry.name}: ${preview(entry.text)}`,
                search: `${entry.name} ${entry.text}`,
            });
        } else if (entry.kind === "turnNote") {
            rows.push({
                target: `entry-${entry.id}`,
                role: "turnNote",
                label: `[${entry.source}] ${preview(entry.text)}`,
                search: `${entry.source} ${entry.text}`,
                quiet: true,
            });
        } else if (entry.kind === "fromPi") {
            rows.push({
                target: `entry-${entry.id}`,
                role: "fromPi",
                label: preview(entry.title || entry.file),
                search: `from pi ${entry.title} ${entry.file}`,
            });
        } else if (entry.kind === "command") {
            rows.push({
                target: `entry-${entry.id}`,
                role: "command",
                label: `${entry.name} ran /${entry.command}`,
                search: `${entry.name} ${entry.command} ${entry.output}`,
                tool: true,
            });
        } else if (entry.kind === "shell") {
            rows.push({
                target: `entry-${entry.id}`,
                role: "shell",
                label: preview(entry.command),
                search: `${entry.name} ${entry.command} ${entry.output}`,
                tool: true,
            });
        }
    }

    return rows;
}

function roleLabel(role: string): string {
    switch (role) {
        case "user":
            return "user";
        case "assistant":
            return "assistant";
        case "tool":
            return "tool";
        case "shell":
            return "bash";
        case "compaction":
            return "compaction";
        case "reset":
            return "new context";
        case "note":
            return "note";
        case "turnNote":
            return "turn note";
        case "fromPi":
            return "from pi";
        case "command":
            return "command";
        default:
            return role;
    }
}

function renderTreeRow(row: TreeRow): string {
    const attributes = [
        `data-target="${escapeHtml(row.target)}"`,
        `data-role="${escapeHtml(row.role)}"`,
        `data-search="${escapeHtml(row.search.toLowerCase().replace(/\s+/g, " "))}"`,
        row.hidden === true ? 'data-hidden="true"' : "",
        row.quiet === true ? 'data-quiet="true"' : "",
        row.tool === true ? 'data-tool="true"' : "",
    ]
        .filter((part) => part !== "")
        .join(" ");
    const prefix =
        row.role === "tool"
            ? ""
            : `<span class="tree-role-${escapeHtml(row.role)}">${escapeHtml(roleLabel(row.role))}:</span> `;

    return `<div class="tree-node in-path" role="button" tabindex="0" ${attributes}><span class="tree-prefix"></span><span class="tree-marker">•</span><span class="tree-content">${prefix}${escapeHtml(row.label)}</span></div>`;
}

function renderHeader(input: ExportInput, stats: EntryStats, sessionId: string): string {
    const usage = input.usage ?? EMPTY_USAGE;
    const when = input.exportedAt.toISOString().slice(0, 16).replace("T", " ");
    const metadata = [
        `Exported from Pi Pocket on ${when} UTC`,
        `Folder <code>${escapeHtml(input.cwd)}</code>`,
        ...(input.model === undefined ? [] : [`model <code>${escapeHtml(input.model)}</code>`]),
    ].join(" · ");
    const tokenParts: string[] = [];

    if (usage.input > 0) {
        tokenParts.push(`↑${formatTokens(usage.input)}`);
    }

    if (usage.output > 0) {
        tokenParts.push(`↓${formatTokens(usage.output)}`);
    }

    if (usage.cacheRead > 0) {
        tokenParts.push(`R${formatTokens(usage.cacheRead)}`);
    }

    if (usage.cacheWrite > 0) {
        tokenParts.push(`W${formatTokens(usage.cacheWrite)}`);
    }

    const messageParts: string[] = [];

    if (stats.userMessages > 0) {
        messageParts.push(`${stats.userMessages} user`);
    }

    if (stats.assistantMessages > 0) {
        messageParts.push(`${stats.assistantMessages} assistant`);
    }

    if (stats.toolResults > 0) {
        messageParts.push(`${stats.toolResults} tool results`);
    }

    if (stats.customMessages > 0) {
        messageParts.push(`${stats.customMessages} custom`);
    }

    if (stats.compactions > 0) {
        messageParts.push(`${stats.compactions} compactions`);
    }

    return `<header class="header" data-session="${escapeHtml(sessionId)}">
<h1>${escapeHtml(input.title)}</h1>
<p class="header-meta">${metadata}</p>
<div class="help-bar">
<span class="help-hint">T toggle thinking · O toggle tools · H toggle hidden messages</span>
<div class="help-actions">
<button type="button" class="header-toggle-btn" data-action="toggle-thinking" aria-pressed="true" title="Toggle thinking (T)">Toggle thinking</button>
<button type="button" class="header-toggle-btn" data-action="toggle-tools" aria-pressed="false" title="Toggle tools (O)">Toggle tools</button>
<button type="button" class="header-toggle-btn" data-action="toggle-hidden-messages" aria-pressed="false" title="Show messages hidden in the app (H)">Show hidden messages</button>
<button type="button" class="download-jsonl-btn" data-action="download-jsonl" title="Download session as JSONL">↓ JSONL</button>
</div>
</div>
<div class="header-info">
<div class="info-item"><span class="info-label">Date:</span><span class="info-value">${when} UTC</span></div>
<div class="info-item"><span class="info-label">Models:</span><span class="info-value">${escapeHtml(stats.models.join(", ") || "unknown")}</span></div>
<div class="info-item"><span class="info-label">Messages:</span><span class="info-value">${escapeHtml(messageParts.join(", ") || "0")}</span></div>
<div class="info-item"><span class="info-label">Tool Calls:</span><span class="info-value">${stats.toolCalls}</span></div>
<div class="info-item"><span class="info-label">Tokens:</span><span class="info-value">${escapeHtml(tokenParts.join(" ") || "0")}</span></div>
<div class="info-item"><span class="info-label">Cost:</span><span class="info-value">$${usage.cost.total.toFixed(3)}</span></div>
</div>
</header>`;
}

/** An exported conversation as one interactive HTML page. */
export function transcriptHtml(input: ExportInput): string {
    const images = groupImages(input.images);
    const results = new Map<string, Extract<ClientEntry, { kind: "toolResult" }>>();

    for (const entry of input.entries) {
        if (entry.kind === "toolResult") {
            results.set(entry.callId, entry);
        }
    }

    const rows = treeRows(input);
    const stats = computeStats(input);
    const options = input.imageHref === undefined ? {} : { imageHref: input.imageHref };
    const session = sessionExport(input, options);
    const jsonl = transcriptJsonl(input, options);
    const jsonlBase64 = Buffer.from(jsonl, "utf8").toString("base64");
    const sidebar = rows.map(renderTreeRow).join("\n");
    const transcript = input.entries
        .map((entry) => renderEntry(entry, input, results, images))
        .filter((html) => html !== "")
        .join("\n");

    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="Pi Pocket">
<meta name="theme-color" content="#f6f7f9" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#10151b" media="(prefers-color-scheme: dark)">
<title>${escapeHtml(input.title)}</title>
<style>
${VIEWER_CSS}
</style>
</head>
<body>
<button type="button" id="hamburger" title="Open sidebar" aria-label="Open sidebar">☰</button>
<div id="sidebar-overlay"></div>
<div id="app">
<aside id="sidebar" aria-label="Session entries">
<div class="sidebar-header">
<div class="sidebar-controls">
<input type="text" class="sidebar-search" id="tree-search" placeholder="Search..." aria-label="Search entries">
</div>
<div class="sidebar-filters">
<button type="button" class="filter-btn active" data-filter="default" title="Hide hidden entries">Default</button>
<button type="button" class="filter-btn" data-filter="no-tools" title="Default minus tool results">No-tools</button>
<button type="button" class="filter-btn" data-filter="user-only" title="Only user messages">User</button>
<button type="button" class="filter-btn" data-filter="all" title="Show everything">All</button>
<button type="button" class="sidebar-close" id="sidebar-close" title="Close">✕</button>
</div>
</div>
<div class="tree-container" id="tree-container">
${sidebar}
</div>
<div class="tree-status" id="tree-status">${rows.length} entries</div>
</aside>
<div id="sidebar-resizer" role="separator" aria-orientation="vertical" aria-label="Resize session sidebar"></div>
<main id="content">
<div id="header-container">
${renderHeader(input, stats, session.header.id)}
</div>
<div id="messages">
${transcript}
</div>
</main>
</div>
<div id="image-modal" class="image-modal" role="dialog" aria-modal="true" aria-label="Image preview"><img id="modal-image" src="" alt=""></div>
<script id="session-jsonl" type="application/json" data-name="${escapeHtml(session.header.id)}">${jsonlBase64}</script>
<script type="text/javascript">
${VIEWER_JS}
</script>
</body>
</html>
`;
}
