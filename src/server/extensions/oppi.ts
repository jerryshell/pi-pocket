/**
 * Oppi's tool behavior for the four coding tools, from the Hugging Face Harness Leaderboard findings: a default
 * command timeout that leaves background jobs running, output cut to its start and end with the full log saved,
 * images named by their file, edit results that show the changed lines, and the argument aliases models from other
 * harnesses send.
 *
 * It wraps Pi Durable's `bash`, `read`, `edit`, and `write`; turning the module off brings their own behavior back.
 */
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import {
    defineExtension,
    type ToolExecutionApi,
    type ToolExecutionResult,
    type ToolRegistration,
    wrapTool,
} from "@earendil-works/pi-durable";
import type { PocketShellOptions } from "../deadline.ts";
import type { ExtensionWeb, PocketHost } from "../host.ts";

const DEFAULT_BASH_TIMEOUT_SECONDS = 300;
const DEFAULT_MAX_OUTPUT_CHARS = 12_000;
const MIN_MAX_OUTPUT_CHARS = 2_000;
const MAX_MAX_OUTPUT_CHARS = 100_000;
/** The longest a command's timeout may be, in seconds. */
const MAX_TIMEOUT_SECONDS = 24 * 3600;
/** How much of an edit's diff the result shows. */
const EDIT_SNIPPET_CHARS = 3_000;
/** Lines of command output before the full output is saved even when the characters fit. */
const SPILL_LINES = 2_000;
/** Longest partial line kept before it is collapsed and passed on without a newline. */
const MAX_PARTIAL_LINE = 64 * 1024;

// ---------------------------------------------------------------------------------------------
// Argument aliases and errors
// ---------------------------------------------------------------------------------------------

/** What models from other harnesses send: copy `from` to `to` when `to` is absent, and drop `from`. */
export function alias(args: unknown, map: Record<string, string>): unknown {
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
        return args;
    }

    const out: Record<string, unknown> = { ...(args as Record<string, unknown>) };

    for (const [from, to] of Object.entries(map)) {
        if (from in out && !(to in out)) {
            out[to] = out[from];
        }

        if (from in out) {
            delete out[from];
        }
    }

    return out;
}

/**
 * A missing required argument fails here with a message that lists every parameter, instead of reaching the tool's
 * validator, which names only the missing one. Unknown arguments are named too.
 */
export function requireArgs(
    tool: string,
    args: unknown,
    params: Record<string, string>,
    required: string[],
): unknown {
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
        return args;
    }

    const given = args as Record<string, unknown>;
    const missing = required.filter((name) => given[name] === undefined);

    if (missing.length === 0) {
        return args;
    }

    const unknown = Object.keys(given).filter((name) => !(name in params));
    const expected = Object.entries(params)
        .map(
            ([name, type]) =>
                `${name} (${type}${required.includes(name) ? ", required" : ", optional"})`,
        )
        .join(", ");

    throw new Error(
        `${tool}: missing required argument ${missing.map((name) => `"${name}"`).join(", ")}.` +
            (unknown.length === 0
                ? ""
                : ` Unknown argument ${unknown.map((name) => `"${name}"`).join(", ")}.`) +
            ` ${tool} takes: ${expected}.`,
    );
}

const PATH_ALIASES = {
    file_path: "path",
    filePath: "path",
    filename: "path",
    file: "path",
    absolute_path: "path",
};

const EDIT_ALIASES = {
    old_string: "oldText",
    new_string: "newText",
    old_str: "oldText",
    new_str: "newText",
    old: "oldText",
    new: "newText",
};

// ---------------------------------------------------------------------------------------------
// Output shaping
// ---------------------------------------------------------------------------------------------

/** Text after the last carriage return of one line (progress bars), or the line itself. */
function collapseLine(line: string): string {
    if (!line.includes("\r")) {
        return line;
    }

    const parts = line.split("\r");

    for (let index = parts.length - 1; index >= 0; index--) {
        const part = parts[index];

        if (part !== undefined && part !== "") {
            return part;
        }
    }

    return "";
}

/** Keep what a terminal would show: the text after the last carriage return on each line. */
export function collapseCarriageReturns(text: string): string {
    if (!text.includes("\r")) {
        return text;
    }

    return text.replace(/\r\n/g, "\n").split("\n").map(collapseLine).join("\n");
}

/** Lines as Oppi counts them: a trailing newline adds no line, and empty text has none. */
export function countLines(text: string): number {
    if (text === "") {
        return 0;
    }

    let newlines = 0;

    for (let index = 0; index < text.length; index++) {
        if (text.charCodeAt(index) === 10) {
            newlines++;
        }
    }

    return newlines + (text.endsWith("\n") ? 0 : 1);
}

function marker(
    head: string,
    tail: string,
    beforeTail: string,
    totalChars: number,
    totalLines: number,
    fullPath: string | undefined,
): string {
    const firstOmitted = countLines(head) + (head.endsWith("\n") || head === "" ? 1 : 0);
    const lastOmitted =
        totalLines - countLines(tail) + (tail.startsWith("\n") ? 0 : beforeTail === "\n" ? 0 : 1);
    const omittedChars = totalChars - head.length - tail.length;
    const where =
        fullPath === undefined
            ? ""
            : ` Full output (${totalLines} lines): ${fullPath}. Search it with grep -n PATTERN ${fullPath}, or print a range with sed -n 'START,ENDp' ${fullPath}.`;

    return `${head.endsWith("\n") ? "" : "\n"}[... ${omittedChars} chars omitted (lines ${firstOmitted}-${Math.max(firstOmitted, lastOmitted)} of ${totalLines}).${where} ...]\n`;
}

/**
 * Cut `text` to about `limit` chars, keeping 1/3 head and 2/3 tail on line boundaries, with a marker in the middle.
 * `fullPath` is where the complete output is saved.
 */
export function truncateMiddle(
    text: string,
    limit: number,
    fullPath?: string,
): { text: string; truncated: boolean } {
    if (text.length <= limit) {
        return { text, truncated: false };
    }

    const headBudget = Math.floor(limit / 3);
    const tailBudget = limit - headBudget;
    let headEnd = text.lastIndexOf("\n", headBudget);

    if (headEnd < headBudget / 2) {
        headEnd = headBudget; // one very long line: cut inside it
    } else {
        headEnd += 1;
    }

    let tailStart = text.indexOf("\n", text.length - tailBudget);

    if (tailStart === -1 || tailStart - (text.length - tailBudget) > tailBudget / 2) {
        tailStart = text.length - tailBudget;
    } else {
        tailStart += 1;
    }

    const head = text.slice(0, headEnd);
    const tail = text.slice(tailStart);
    const totalLines = countLines(text);

    return {
        text:
            head +
            marker(head, tail, text[tailStart - 1] ?? "", text.length, totalLines, fullPath) +
            tail,
        truncated: true,
    };
}

export type ShapedResult = { text: string; truncated: boolean; chars: number };

/**
 * Streaming output shaping: feed raw chunks as they arrive, get collapsed text for the live view, and at the end
 * the same text `truncateMiddle(collapseCarriageReturns(...))` gives, without holding the whole output. The whole
 * text is kept up to `limit` chars; after that only the head and tail budgets are kept, and counts.
 */
export class ShapedOutput {
    readonly #limit: number;
    readonly #headBudget: number;
    readonly #tailBudget: number;
    readonly #onText: (text: string) => void;
    #line = "";
    #out = "";
    #full = "";
    #truncated = false;
    #headKeep = "";
    #tailKeep = "";
    #chars = 0;
    #newlines = 0;
    #last = "";

    constructor(limit: number, onText: (text: string) => void = () => {}) {
        this.#limit = limit;
        this.#headBudget = Math.floor(limit / 3);
        this.#tailBudget = limit - this.#headBudget;
        this.#onText = onText;
    }

    /** Feed raw output; collapsed complete lines go to `onText` as they come. */
    feed(raw: string): void {
        if (raw === "") {
            return;
        }

        this.#out = "";
        const text = this.#line + raw;
        let start = 0;
        let at = text.indexOf("\n", start);

        while (at !== -1) {
            this.#append(`${collapseLine(text.slice(start, at))}\n`);
            start = at + 1;
            at = text.indexOf("\n", start);
        }

        this.#line = text.slice(start);

        if (this.#line.length > MAX_PARTIAL_LINE) {
            // A huge line without a newline: collapse and pass it on, so memory stays bounded.
            this.#append(collapseLine(this.#line));
            this.#line = "";
        }

        const out = this.#out;

        this.#out = "";

        if (out !== "") {
            this.#onText(out);
        }
    }

    /** The collapsed, shaped text; whatever is left of a last partial line goes to `onText` too. */
    finish(fullPath?: string): ShapedResult {
        this.#out = "";

        if (this.#line !== "") {
            this.#append(collapseLine(this.#line));
            this.#line = "";
        }

        const out = this.#out;

        this.#out = "";

        if (out !== "") {
            this.#onText(out);
        }

        return this.#truncated
            ? { text: this.#middle(fullPath), truncated: true, chars: this.#chars }
            : { text: this.#full, truncated: false, chars: this.#chars };
    }

    #append(piece: string): void {
        if (piece === "") {
            return;
        }

        this.#out += piece;
        this.#chars += piece.length;

        for (let index = 0; index < piece.length; index++) {
            if (piece.charCodeAt(index) === 10) {
                this.#newlines++;
            }
        }

        this.#last = piece[piece.length - 1] ?? "";

        if (!this.#truncated) {
            if (this.#full.length + piece.length <= this.#limit) {
                this.#full += piece;

                return;
            }

            const needHead = this.#headBudget + 1;
            const headKeep =
                this.#full.length >= needHead
                    ? this.#full.slice(0, needHead)
                    : (this.#full + piece).slice(0, needHead);
            const needTail = this.#tailBudget + 1;
            const tailKeep =
                piece.length >= needTail
                    ? piece.slice(-needTail)
                    : (this.#full + piece).slice(-needTail);

            this.#truncated = true;
            this.#headKeep = headKeep;
            this.#tailKeep = tailKeep;
            this.#full = "";

            return;
        }

        const needTail = this.#tailBudget + 1;

        this.#tailKeep =
            piece.length >= needTail
                ? piece.slice(-needTail)
                : (this.#tailKeep + piece).slice(-needTail);
    }

    #middle(fullPath: string | undefined): string {
        const headBudget = this.#headBudget;
        const tailBudget = this.#tailBudget;
        const headKeep = this.#headKeep;
        let headEnd = headKeep.lastIndexOf("\n");

        if (headEnd < headBudget / 2) {
            headEnd = Math.min(headBudget, headKeep.length);
        } else {
            headEnd += 1;
        }

        const head = headKeep.slice(0, headEnd);
        const tailWindow =
            this.#tailKeep.length > tailBudget
                ? this.#tailKeep.slice(this.#tailKeep.length - tailBudget)
                : this.#tailKeep;
        const previous =
            this.#tailKeep.length > tailBudget
                ? (this.#tailKeep[this.#tailKeep.length - tailBudget - 1] ?? "")
                : "";
        const found = tailWindow.indexOf("\n");
        let tail: string;
        let beforeTail: string;

        if (found === -1 || found > tailBudget / 2) {
            tail = tailWindow;
            beforeTail = previous;
        } else {
            tail = tailWindow.slice(found + 1);
            beforeTail = "\n";
        }

        const totalLines = this.#chars === 0 ? 0 : this.#newlines + (this.#last === "\n" ? 0 : 1);

        return head + marker(head, tail, beforeTail, this.#chars, totalLines, fullPath) + tail;
    }
}

function formatSeconds(seconds: number): string {
    return seconds < 60
        ? `${seconds.toFixed(1)}s`
        : `${Math.floor(seconds / 60)}m${String(Math.round(seconds % 60)).padStart(2, "0")}s`;
}

// ---------------------------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------------------------

function isPark(result: unknown): boolean {
    return typeof result === "object" && result !== null && "kind" in result;
}

type BashInput = { command: string; timeout?: number };
type ReadInput = { path: string; offset?: number; limit?: number };
type EditInput = { path: string; edits: { oldText: string; newText: string }[] };
type WriteInput = { path: string; content: string };

function timeoutSetting(web: ExtensionWeb): number | undefined {
    const value = web.setting("bashTimeoutSeconds");
    const seconds =
        typeof value === "number" && Number.isFinite(value) ? value : DEFAULT_BASH_TIMEOUT_SECONDS;

    return seconds > 0 ? seconds : undefined;
}

function maxCharsSetting(web: ExtensionWeb): number {
    const value = web.setting("maxOutputChars");

    if (typeof value !== "number" || !Number.isFinite(value)) {
        return DEFAULT_MAX_OUTPUT_CHARS;
    }

    return Math.min(Math.max(Math.round(value), MIN_MAX_OUTPUT_CHARS), MAX_MAX_OUTPUT_CHARS);
}

function timeoutNote(seconds: number | undefined, background: boolean): string {
    const span = seconds === undefined ? "its timeout" : formatSeconds(seconds);
    const alternative = background
        ? "run it again with a larger timeout (seconds), or with the background tool"
        : "run it again with a larger timeout (seconds), or start it in the background (nohup CMD > log 2>&1 &)";

    return `[timed out after ${span}: the command was stopped; background jobs it started may have stopped too, so check any you need. If it needs longer, ${alternative}.]`;
}

/** The current session's PI_* variables for a bash command, resolved before each call. */
function sessionEnv(
    conversationId: number,
    agent: { model?: { provider: string; modelId: string }; thinkingLevel?: string } | undefined,
): Record<string, string> {
    return {
        PI_SESSION_ID: String(conversationId),
        ...(agent?.model === undefined
            ? {}
            : { PI_PROVIDER: agent.model.provider, PI_MODEL: agent.model.modelId }),
        ...(agent?.thinkingLevel === undefined ? {} : { PI_REASONING_LEVEL: agent.thinkingLevel }),
    };
}

function wrapBash(base: ToolRegistration, web: ExtensionWeb): ToolRegistration {
    const defaultSeconds = timeoutSetting(web);
    const limit = maxCharsSetting(web);
    const timeoutText =
        defaultSeconds === undefined
            ? "No default timeout; pass timeout (seconds) to limit a command"
            : `Stopped after ${defaultSeconds}s unless timeout (seconds) is set`;
    const description = `Run a bash command in a fresh shell in the working directory and return its combined stdout and stderr. ${timeoutText}. Most background jobs (cmd > log 2>&1 &) keep running after the call and after a timeout. Output over ${limit} chars keeps its start and end, on line boundaries, and the full output is saved to a file.`;
    const parameters = obj(
        {
            command: str({ description: "Bash command to execute" }),
            timeout: opt(
                num({
                    description:
                        defaultSeconds === undefined
                            ? "Timeout in seconds (optional, no default timeout)"
                            : `Timeout in seconds (optional, default ${defaultSeconds})`,
                }),
            ),
        },
        { open: true },
    );

    const prepareArguments = (args: unknown) => {
        const out = alias(args, {
            cmd: "command",
            script: "command",
            timeout_seconds: "timeout",
            timeoutSeconds: "timeout",
            timeout_sec: "timeout",
        });

        if (out !== null && typeof out === "object" && "timeout" in out) {
            const record = out as Record<string, unknown>;

            if (typeof record.timeout === "string" && /^\d+(\.\d+)?$/.test(record.timeout)) {
                record.timeout = Number(record.timeout);
            }
        }

        return requireArgs("bash", out, { command: "string", timeout: "seconds" }, [
            "command",
        ]) as never;
    };

    const execute = async (
        args: never,
        api: ToolExecutionApi,
        context: Parameters<ToolRegistration["execute"]>[2],
    ): Promise<ToolExecutionResult> => {
        const input = args as unknown as BashInput;
        const env = api.env;

        if (env === undefined) {
            throw new Error("No execution environment is configured");
        }

        const fallback = timeoutSetting(web);
        const requested = input.timeout;

        if (requested !== undefined && (!Number.isFinite(requested) || requested <= 0)) {
            throw new Error(
                `Invalid timeout ${String(requested)}: give a positive number of seconds (${fallback === undefined ? "no default" : `default ${fallback}`}, max ${MAX_TIMEOUT_SECONDS}).`,
            );
        }

        const cap = requested ?? fallback;
        const timeoutSeconds = cap === undefined ? undefined : Math.min(cap, MAX_TIMEOUT_SECONDS);
        const maxChars = maxCharsSetting(web);
        const output = new ShapedOutput(maxChars, (text) => api.output(text));
        const agent = await api.agent(context).catch(() => undefined);
        const execOptions: PocketShellOptions = {
            ...(timeoutSeconds === undefined ? {} : { timeout: timeoutSeconds }),
            ...(requested === undefined && timeoutSeconds !== undefined
                ? { defaultTimeout: true }
                : {}),
            env: sessionEnv(api.conversationId, agent),
            spill: { afterBytes: maxChars, afterLines: SPILL_LINES },
            onOutput: (text) => output.feed(text),
        };
        const started = Date.now();
        const result = await env.exec(input.command, execOptions, context);
        const seconds = (Date.now() - started) / 1000;
        const spillPath = result.ok ? result.value.spillPath : result.error.spillPath;
        const shaped = output.finish(spillPath);
        const body = shaped.text.trim() === "" ? "(no output)" : shaped.text.replace(/\n+$/, "");
        const details = {
            exitCode: result.ok ? result.value.exitCode : null,
            timedOut: !result.ok && result.error.code === "timeout",
            seconds,
            truncated: shaped.truncated,
            ...(spillPath === undefined ? {} : { fullOutputPath: spillPath }),
        };

        if (!result.ok) {
            if (result.error.code === "aborted" && context.abortSignal?.aborted === true) {
                throw result.error;
            }

            let note = result.error.message;

            if (result.error.code === "timeout") {
                const background = agent?.tools.some((tool) => tool.name === "background") === true;

                note = timeoutNote(timeoutSeconds, background);
            }

            return {
                output: [{ type: "text", text: `${body}\n${note}` }],
                details,
                isError: true,
            };
        }

        const exitCode = result.value.exitCode;
        const notes: string[] = [];

        if (exitCode !== 0) {
            notes.push(`[exit code ${exitCode}]`);
        }

        if (seconds >= 30) {
            notes.push(`[took ${formatSeconds(seconds)}]`);
        }

        const text = notes.length === 0 ? body : `${body}\n${notes.join(" ")}`;
        const structuredOutput = {
            output: text,
            truncated: shaped.truncated,
            ...(spillPath === undefined ? {} : { fullOutputPath: spillPath }),
            exitCode,
        };
        const answered: ToolExecutionResult = {
            output: [{ type: "text", text }],
            structuredOutput,
            details,
        };

        return exitCode === 0 ? answered : { ...answered, isError: true };
    };

    return {
        ...base,
        description,
        parameters,
        prepareArguments,
        outputLimits: {
            retain: "tail",
            maxBytes: Math.max(50 * 1024, limit * 4 + 8 * 1024),
            maxLines: Math.max(2_000, limit + 10),
        },
        execute,
    } as unknown as ToolRegistration;
}

function wrapRead(base: ToolRegistration): ToolRegistration {
    const description =
        "Read a text file (up to 2000 lines or 50KB per call; use offset/limit for more) or an image (jpg, png, gif, webp, bmp), which is returned with its path.";
    const prepareArguments = (args: unknown) =>
        requireArgs(
            "read",
            alias(args, {
                ...PATH_ALIASES,
                start_line: "offset",
                line: "offset",
                lines: "limit",
                max_lines: "limit",
            }),
            { path: "string", offset: "first line, 1-based", limit: "number of lines" },
            ["path"],
        ) as never;

    const execute = async (
        args: never,
        api: ToolExecutionApi,
        context: Parameters<ToolRegistration["execute"]>[2],
    ): Promise<ToolExecutionResult> => {
        const result = await base.execute(args, api, context);

        if (isPark(result) || result.diagnostics === undefined) {
            return result as ToolExecutionResult;
        }

        const path = String((args as unknown as ReadInput).path ?? "");

        const renameImage = (message: string): string => {
            if (!message.startsWith("Read image file ")) {
                return message;
            }

            const rest = message.slice("Read image file ".length);
            const bracket = rest.startsWith("[") ? rest : rest.replace(/^.*? (\[[^\]]+\])/, "$1");

            return `Image ${path} ${bracket}`;
        };

        const diagnostics = result.diagnostics.map((diagnostic) => {
            const message = renameImage(diagnostic.message);

            return message === diagnostic.message ? diagnostic : { ...diagnostic, message };
        });

        return { ...(result as ToolExecutionResult), diagnostics };
    };

    return { ...base, description, prepareArguments, execute } as unknown as ToolRegistration;
}

function wrapEdit(base: ToolRegistration): ToolRegistration {
    const description =
        "Edit one file by exact text replacement. Each edits[].oldText must match exactly once in the original file (keep it small but unique); edits must not overlap. Put all changes to one file in a single call. The result shows the changed lines.";

    const prepareArguments = (args: unknown) => {
        const top = alias(alias(args, PATH_ALIASES), EDIT_ALIASES);

        if (
            top !== null &&
            typeof top === "object" &&
            Array.isArray((top as Record<string, unknown>).edits)
        ) {
            const record = top as Record<string, unknown>;

            record.edits = (record.edits as unknown[]).map((each) => alias(each, EDIT_ALIASES));
        }

        const prepared = base.prepareArguments === undefined ? top : base.prepareArguments(top);

        return requireArgs(
            "edit",
            prepared,
            { path: "string", edits: "list of {oldText, newText}" },
            ["path", "edits"],
        ) as never;
    };

    const execute = async (
        args: never,
        api: ToolExecutionApi,
        context: Parameters<ToolRegistration["execute"]>[2],
    ): Promise<ToolExecutionResult> => {
        const result = await base.execute(args, api, context);

        if (isPark(result) || result.isError === true) {
            return result as ToolExecutionResult;
        }

        const details = (result as ToolExecutionResult).details as { diff?: unknown } | undefined;
        const diff = typeof details?.diff === "string" ? details.diff : "";
        const snippet =
            diff.length > EDIT_SNIPPET_CHARS
                ? `${diff.slice(0, EDIT_SNIPPET_CHARS)}\n[... diff cut; read the file to see the rest]`
                : diff;
        const input = args as unknown as EditInput;
        const count = Array.isArray(input.edits) ? input.edits.length : 1;
        const text = `Edited ${String(input.path ?? "")} (${count} replacement${count === 1 ? "" : "s"}). Changed lines (- old, + new):${snippet === "" ? "" : `\n${snippet}`}`;

        return {
            ...(result as ToolExecutionResult),
            output: [{ type: "text", text }],
        };
    };

    return { ...base, description, prepareArguments, execute } as unknown as ToolRegistration;
}

function wrapWrite(base: ToolRegistration): ToolRegistration {
    const prepareArguments = (args: unknown) =>
        requireArgs(
            "write",
            alias(args, {
                ...PATH_ALIASES,
                contents: "content",
                text: "content",
                data: "content",
            }),
            { path: "string", content: "string" },
            ["path", "content"],
        ) as never;

    const execute = async (
        args: never,
        api: ToolExecutionApi,
        context: Parameters<ToolRegistration["execute"]>[2],
    ): Promise<ToolExecutionResult> => {
        const result = await base.execute(args, api, context);

        if (isPark(result) || result.isError === true) {
            return result as ToolExecutionResult;
        }

        const input = args as unknown as WriteInput;
        const content = typeof input.content === "string" ? input.content : "";
        const lines = countLines(content);

        return {
            ...(result as ToolExecutionResult),
            output: [
                {
                    type: "text",
                    text: `Wrote ${String(input.path ?? "")} (${lines} line${lines === 1 ? "" : "s"}, ${Buffer.byteLength(content)} bytes).`,
                },
            ],
        };
    };

    return { ...base, prepareArguments, execute } as unknown as ToolRegistration;
}

export default function oppi(host: PocketHost, web: ExtensionWeb) {
    web.settings([
        {
            name: "bashTimeoutSeconds",
            label: "Default command timeout (seconds)",
            description:
                "A bash command stops after this many seconds unless it sets timeout. Background jobs it started keep running. 0: no default timeout.",
            type: "number",
            default: DEFAULT_BASH_TIMEOUT_SECONDS,
            min: 0,
            max: 86_400,
        },
        {
            name: "maxOutputChars",
            label: "Command output kept (characters)",
            description:
                "Long bash output keeps its first third and last two thirds, on line boundaries; the full output is saved to a file.",
            type: "number",
            default: DEFAULT_MAX_OUTPUT_CHARS,
            min: MIN_MAX_OUTPUT_CHARS,
            max: MAX_MAX_OUTPUT_CHARS,
        },
    ]);

    return defineExtension({
        name: "pocket-oppi",
        wraps: [
            wrapTool({ name: "bash" } as ToolRegistration, (base) => wrapBash(base, web)),
            wrapTool({ name: "read" } as ToolRegistration, (base) => wrapRead(base)),
            wrapTool({ name: "edit" } as ToolRegistration, (base) => wrapEdit(base)),
            wrapTool({ name: "write" } as ToolRegistration, (base) => wrapWrite(base)),
            // This bash replaces the tools under it, so the core's own bash gate wraps it again, outermost.
            ...(host.linkedSessions.ownerApprovals?.bash === undefined
                ? []
                : [host.linkedSessions.ownerApprovals.bash]),
        ],
    });
}

/** The module's extensions also run in PiP, so its read names image files too. */
export const pip = true;
