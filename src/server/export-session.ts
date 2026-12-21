/**
 * A conversation in Pi's session file format (JSONL, version 3): the header, optional session title, and one entry per
 * exported record. Tool calls, thinking, images, authors, and Pi Pocket's own entries (commands, shell commands, notes,
 * resets, turn notes, and continuations) become Pi session entries, so Pi and compatible viewers can read them.
 */
import type { ExportImage, ExportInput, ExportUsage } from "./export.ts";
import { FROM_PREFIX, splitAttachments } from "./entry-format.ts";
import type { ClientEntry } from "./projection.ts";

export type SessionTextContent = { type: "text"; text: string };
export type SessionImageContent = {
    type: "image";
    mimeType: string;
    data?: string;
    href?: string;
};
export type SessionContent = SessionTextContent | SessionImageContent;

export type SessionUserMessage = {
    role: "user";
    content: string | SessionContent[];
    timestamp: number;
    author?: string;
    files?: string[];
    presentation?: { entryKind?: string; label: string; summary?: string };
};

export type SessionAssistantBlock =
    | SessionTextContent
    | { type: "thinking"; thinking: string; redacted?: boolean }
    | {
          type: "toolCall";
          id: string;
          name: string;
          arguments: Record<string, unknown>;
      };

export type SessionAssistantMessage = {
    role: "assistant";
    content: SessionAssistantBlock[];
    timestamp: number;
    provider?: string;
    model?: string;
    stopReason?: string;
    errorMessage?: string;
    usage?: ExportUsage;
};

export type SessionToolResultMessage = {
    role: "toolResult";
    toolCallId: string;
    toolName: string;
    content: SessionContent[];
    isError: boolean;
    details?: unknown;
    usage?: ExportUsage;
    timestamp: number;
};

export type SessionBashExecutionMessage = {
    role: "bashExecution";
    command: string;
    output: string;
    exitCode?: number;
    cancelled: boolean;
    truncated: boolean;
    timestamp: number;
    author?: string;
    status?: string;
    excludeFromContext?: boolean;
};

export type SessionCustomMessage = {
    role: "custom";
    customType: string;
    content: string;
    display: boolean;
    details?: Record<string, unknown>;
    timestamp: number;
};

export type SessionMessage =
    | SessionUserMessage
    | SessionAssistantMessage
    | SessionToolResultMessage
    | SessionBashExecutionMessage
    | SessionCustomMessage;

type EntryBase = { id: string; parentId: string | null; timestamp: string };

export type SessionEntry =
    | ({ type: "session_info"; name: string } & EntryBase)
    | ({ type: "message"; message: SessionMessage } & EntryBase)
    | ({
          type: "custom_message";
          customType: string;
          content: string;
          display: boolean;
          details?: unknown;
      } & EntryBase)
    | ({
          type: "compaction";
          summary: string;
          tokensBefore: number;
          firstKeptEntryId: string;
      } & EntryBase);

export type SessionHeader = {
    type: "session";
    version: 3;
    id: string;
    timestamp: string;
    cwd: string;
};

export type SessionExport = {
    header: SessionHeader;
    entries: SessionEntry[];
    title: string;
};

export type SessionExportOptions = {
    /** Where an image lives when the export names a file beside the JSONL instead of embedding its bytes. */
    imageHref?: (image: ExportImage) => string;
};

function entryAt(entry: ClientEntry): number | undefined {
    const at = (entry as { at?: unknown }).at;

    return typeof at === "number" && Number.isFinite(at) ? at : undefined;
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

function imageBlocks(
    entryId: number,
    images: ReadonlyMap<number, readonly ExportImage[]>,
    href: ((image: ExportImage) => string) | undefined,
): SessionImageContent[] {
    return (images.get(entryId) ?? []).map((image) => ({
        type: "image" as const,
        mimeType: image.mimeType,
        ...(href === undefined ? { data: image.data.toString("base64") } : { href: href(image) }),
    }));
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

/** One conversation in Pi's session format, ready to serialize as JSONL or embed in an export. */
export function sessionExport(
    input: ExportInput,
    options: SessionExportOptions = {},
): SessionExport {
    const images = groupImages(input.images);
    const imageHref = options.imageHref ?? input.imageHref;
    const earliest = input.entries.reduce<number | undefined>((first, entry) => {
        const at = entryAt(entry);

        return at === undefined || (first !== undefined && first <= at) ? first : at;
    }, undefined);
    const header: SessionHeader = {
        type: "session",
        version: 3,
        id: input.id === undefined ? "pocket-session" : `pocket-${input.id}`,
        timestamp: new Date(earliest ?? input.exportedAt.getTime()).toISOString(),
        cwd: input.cwd,
    };
    const entries: SessionEntry[] = [];
    let parentId: string | null = null;

    const push = (entry: SessionEntry) => {
        entries.push(entry);
        parentId = entry.id;
    };

    if (input.title.trim() !== "") {
        push({
            type: "session_info",
            id: "session-info",
            parentId: null,
            timestamp: header.timestamp,
            name: input.title.trim(),
        });
    }

    for (const entry of input.entries) {
        const id = `e${entry.id}`;
        const at = entryAt(entry);
        const timestamp = new Date(at ?? input.exportedAt.getTime()).toISOString();
        const timestampMs = at ?? input.exportedAt.getTime();
        const usage = input.entryUsage?.[entry.id];

        if (entry.kind === "user") {
            const { body, names } = userParts(entry);
            const attached = imageBlocks(entry.id, images, imageHref);
            const content =
                attached.length > 0
                    ? [...(body === "" ? [] : [{ type: "text" as const, text: body }]), ...attached]
                    : body;
            const message: SessionUserMessage = {
                role: "user",
                content,
                timestamp: timestampMs,
            };
            const author = input.authors[entry.id] ?? entry.from;

            if (author !== undefined) {
                message.author = author;
            }

            if (names.length > 0) {
                message.files = names;
            }

            if (entry.presentation !== undefined) {
                message.presentation = {
                    label: entry.presentation.label,
                    ...(entry.presentation.summary === undefined
                        ? {}
                        : { summary: entry.presentation.summary }),
                };
            }

            push({ type: "message", id, parentId, timestamp, message });
        } else if (entry.kind === "assistant") {
            const content: SessionAssistantBlock[] = [];

            for (const block of entry.blocks) {
                if (block.type === "text") {
                    content.push({ type: "text", text: block.text });
                } else if (block.type === "thinking") {
                    content.push({
                        type: "thinking",
                        thinking: block.text,
                        ...(block.redacted === true ? { redacted: true } : {}),
                    });
                } else if (block.type === "toolCall") {
                    content.push({
                        type: "toolCall",
                        id: block.id,
                        name: block.name,
                        arguments: block.args,
                    });
                }
            }

            const message: SessionAssistantMessage = {
                role: "assistant",
                content,
                timestamp: timestampMs,
                ...(entry.provider === undefined ? {} : { provider: entry.provider }),
                ...(entry.model === undefined ? {} : { model: entry.model }),
                ...(entry.stopReason === undefined ? {} : { stopReason: entry.stopReason }),
                ...(entry.error === undefined ? {} : { errorMessage: entry.error }),
                ...(usage === undefined ? {} : { usage }),
            };

            push({ type: "message", id, parentId, timestamp, message });
        } else if (entry.kind === "toolResult") {
            const attached = imageBlocks(entry.id, images, imageHref);
            const content: SessionContent[] =
                entry.text !== "" || attached.length === 0
                    ? [{ type: "text", text: entry.text }, ...attached]
                    : attached;
            const message: SessionToolResultMessage = {
                role: "toolResult",
                toolCallId: entry.callId,
                toolName: entry.name,
                content,
                isError: entry.isError,
                timestamp: timestampMs,
                ...(entry.details === undefined ? {} : { details: entry.details }),
                ...(usage === undefined ? {} : { usage }),
            };

            push({ type: "message", id, parentId, timestamp, message });
        } else if (entry.kind === "compaction") {
            push({
                type: "compaction",
                id,
                parentId,
                timestamp,
                summary: entry.summary,
                tokensBefore: 0,
                firstKeptEntryId: id,
            });
        } else if (entry.kind === "reset") {
            push({
                type: "custom_message",
                id,
                parentId,
                timestamp,
                customType: "pocket.reset",
                content: entry.text ?? "",
                display: true,
                details: { kind: "reset" },
            });
        } else if (entry.kind === "note") {
            push({
                type: "custom_message",
                id,
                parentId,
                timestamp,
                customType: "pocket.note",
                content: entry.text,
                display: true,
                details: { name: entry.name },
            });
        } else if (entry.kind === "turnNote") {
            push({
                type: "custom_message",
                id,
                parentId,
                timestamp,
                customType: "pocket.turn-note",
                content: entry.text,
                display: false,
                details: { source: entry.source },
            });
        } else if (entry.kind === "fromPi") {
            push({
                type: "custom_message",
                id,
                parentId,
                timestamp,
                customType: "pocket.from-pi",
                content: `Continued from Pi in the terminal (${entry.file}).`,
                display: true,
                details: { title: entry.title, file: entry.file },
            });
        } else if (entry.kind === "command") {
            push({
                type: "custom_message",
                id,
                parentId,
                timestamp,
                customType: "pocket.extension-command",
                content: entry.output,
                display: true,
                details: {
                    command: entry.command,
                    by: entry.by,
                    name: entry.name,
                    taskId: entry.taskId,
                },
            });
        } else if (entry.kind === "shell") {
            const message: SessionBashExecutionMessage = {
                role: "bashExecution",
                command: entry.command,
                output: entry.output,
                ...(entry.code === undefined ? {} : { exitCode: entry.code }),
                cancelled: entry.status === "stopped" || entry.status === "interrupted",
                truncated: entry.clipped === true,
                timestamp: timestampMs,
                author: entry.name,
                status: entry.status,
                ...(entry.context ? {} : { excludeFromContext: true }),
            };

            push({ type: "message", id, parentId, timestamp, message });
        }
        // Tool results show inside their calls in the viewer; system and unknown entries stay out.
    }

    return { header, entries, title: input.title };
}

/** A conversation as a Pi session JSONL file: the header line, then one JSON entry per line. */
export function transcriptJsonl(input: ExportInput, options: SessionExportOptions = {}): string {
    const session = sessionExport(input, options);

    return `${[session.header, ...session.entries].map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}
