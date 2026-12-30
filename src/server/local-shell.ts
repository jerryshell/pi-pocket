/**
 * Local shell execution, from Oppi's bash tool: a command's stdout and stderr go to a file, not pipes, so a background
 * job that keeps the descriptor can neither block the call nor die of SIGPIPE when the call returns. A timeout, or
 * the quiet limit's stop, ends only the foreground command: SIGINT to the process group, then SIGKILL for what is left
 * that is not a background job (most background jobs ignore SIGINT; node does not). An abort (Stop) or cleanup kills
 * the process group.
 *
 * Only local POSIX string commands take this path. Windows, argv commands, and other execution environments keep
 * their own behavior.
 */
import { spawn, spawnSync } from "node:child_process";
import {
    accessSync,
    closeSync,
    constants as fsConstants,
    existsSync,
    openSync,
    readdirSync,
    readFileSync,
    readSync,
    statSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { delimiter, join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import {
    ExecutionError,
    err,
    ok,
    type ExecutionEnv,
    type Result,
    type ShellExecOptions,
    type ShellExecResult,
} from "@earendil-works/pi-durable/env";

/** The longest timeout the timer can take, as `NodeExecutionEnv` allows. */
const MAX_TIMEOUT_MS = 2_147_483_647;
/** How long a stopped foreground command may take to end after SIGINT before SIGKILL. */
const KILL_GRACE_MS = 2_000;
/** How often output written to the file is read while the command runs. */
const STREAM_INTERVAL_MS = 100;
const READ_CHUNK = 64 * 1024;
/** Signal 2 (SIGINT) is bit 1 of the ignored-signals mask. */
const SIGINT_BIT = 1n << 1n;

let cachedShell: { shell: string; args: string[] } | undefined;

function executableOnPath(name: string): string | undefined {
    for (const directory of (process.env.PATH ?? "").split(delimiter)) {
        if (directory === "") {
            continue;
        }

        const candidate = join(directory, name);

        try {
            accessSync(candidate, fsConstants.X_OK);

            return candidate;
        } catch {
            // Not here; try the next folder.
        }
    }

    return undefined;
}

/** The shell `NodeExecutionEnv` would pick on POSIX: bash when there is one, else sh. */
function shellConfig(): { shell: string; args: string[] } {
    if (cachedShell !== undefined) {
        return cachedShell;
    }

    const bash =
        ["/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash"].find((path) => existsSync(path)) ??
        executableOnPath("bash");

    cachedShell =
        bash === undefined ? { shell: "sh", args: ["-c"] } : { shell: bash, args: ["-c"] };

    return cachedShell;
}

function resolveTimeoutMs(timeout: number | undefined): Result<number | undefined, ExecutionError> {
    if (timeout === undefined) {
        return ok(undefined);
    }

    if (!Number.isFinite(timeout) || timeout <= 0) {
        return err(
            new ExecutionError("timeout", "Invalid timeout: must be a finite number of seconds"),
        );
    }

    const ms = timeout * 1000;

    if (ms > MAX_TIMEOUT_MS) {
        return err(
            new ExecutionError(
                "timeout",
                `Invalid timeout: maximum is ${MAX_TIMEOUT_MS / 1000} seconds`,
            ),
        );
    }

    return ok(ms);
}

function signal(pid: number, sig: NodeJS.Signals): void {
    try {
        process.kill(pid, sig);
    } catch {
        // Gone already.
    }
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The pids in process group `pgid`: `/proc` on Linux, `ps` elsewhere. */
function groupMembers(pgid: number): number[] {
    if (existsSync("/proc/self/stat")) {
        const pids: number[] = [];

        for (const entry of readdirSync("/proc")) {
            if (!/^\d+$/.test(entry)) {
                continue;
            }

            try {
                const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
                const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");

                // state ppid pgrp ...
                if (Number(fields[2]) === pgid) {
                    pids.push(Number(entry));
                }
            } catch {
                // The process ended while it was read.
            }
        }

        return pids;
    }

    const ps = spawnSync("ps", ["-A", "-o", "pid=,pgid="], { encoding: "utf8" });

    return (ps.stdout ?? "")
        .split("\n")
        .map((line) => line.trim().split(/\s+/).map(Number))
        .filter(([pid, group]) => pid !== undefined && pid > 0 && group === pgid)
        .map(([pid]) => pid as number);
}

/**
 * Whether `pid` ignores SIGINT, as a non-interactive shell's asynchronous (`&`) command does. An ignored
 * signal stays ignored across exec. Linux reads `/proc`; elsewhere `ps` is asked, and when it cannot tell the
 * process is treated as foreground.
 */
function isBackgroundJob(pid: number): boolean {
    if (existsSync("/proc/self/stat")) {
        try {
            const status = readFileSync(`/proc/${pid}/status`, "utf8");
            const mask = /SigIgn:\s*([0-9a-f]+)/.exec(status)?.[1];

            return mask !== undefined && (BigInt(`0x${mask}`) & SIGINT_BIT) !== 0n;
        } catch {
            return false;
        }
    }

    const ps = spawnSync("ps", ["-p", String(pid), "-o", "sigignore="], { encoding: "utf8" });

    if (ps.status !== 0) {
        return false;
    }

    const mask = ps.stdout.trim();

    if (!/^[0-9a-fA-F]+$/.test(mask)) {
        return false;
    }

    return (BigInt(`0x${mask}`) & SIGINT_BIT) !== 0n;
}

/**
 * Stop the foreground part of a command: SIGINT to the group (most background jobs ignore it; node does not), wait for
 * the shell to end, then SIGKILL what is left of the group that is not a background job, and the shell itself.
 */
async function stopForeground(pgid: number, exited: () => boolean): Promise<void> {
    signal(-pgid, "SIGINT");
    const deadline = Date.now() + KILL_GRACE_MS;

    while (!exited() && Date.now() < deadline) {
        await delay(50);
    }

    for (const pid of groupMembers(pgid)) {
        if (!isBackgroundJob(pid)) {
            signal(pid, "SIGKILL");
        }
    }

    if (!exited()) {
        signal(pgid, "SIGKILL");
    }
}

type ActiveRun = { stopForeground: () => Promise<void> };

function fileSize(path: string): number {
    try {
        return statSync(path).size;
    } catch {
        return 0;
    }
}

function messageOf(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

function isAborted(context: Context): boolean {
    return context.abortSignal?.aborted === true;
}

/**
 * Run one string command through the POSIX shell, writing its output to a temporary file and streaming it to
 * `options.onOutput` as it grows. Its path is returned as `spillPath` when the spill thresholds were crossed (then
 * the file is kept); otherwise the file is removed when the call ends.
 */
async function runLocal(
    base: ExecutionEnv,
    command: string,
    options: ShellExecOptions | undefined,
    context: Context,
    active: Set<ActiveRun>,
    baseEnv: NodeJS.ProcessEnv | undefined,
): Promise<Result<ShellExecResult, ExecutionError>> {
    if (isAborted(context)) {
        return err(new ExecutionError("aborted", "aborted"));
    }

    const timeout = resolveTimeoutMs(options?.timeout);

    if (!timeout.ok) {
        return timeout;
    }

    let cwd = base.cwd;

    if (options?.cwd !== undefined) {
        const resolved = await base.absolutePath(options.cwd, context);

        cwd = resolved.ok ? resolved.value : options.cwd;
    }

    try {
        accessSync(cwd, fsConstants.F_OK);
    } catch {
        return err(
            new ExecutionError(
                "spawn_error",
                `Working directory does not exist: ${cwd}\nCannot execute bash commands.`,
            ),
        );
    }

    const env =
        options?.inheritEnv === false
            ? { ...options?.env }
            : { ...process.env, ...baseEnv, ...options?.env };

    const created = await base.createTempFile({ prefix: "pocket-shell-", suffix: ".log" }, context);

    if (!created.ok) {
        return err(new ExecutionError("unknown", created.error.message, created.error));
    }

    const outputFile = created.value;

    if (isAborted(context)) {
        await rm(outputFile, { force: true }).catch(() => {});

        return err(new ExecutionError("aborted", "aborted"));
    }

    let fd: number;

    try {
        fd = openSync(outputFile, "a");
    } catch (error) {
        await rm(outputFile, { force: true }).catch(() => {});

        return err(new ExecutionError("spawn_error", messageOf(error).message, messageOf(error)));
    }

    const { shell, args } = shellConfig();
    let child: ReturnType<typeof spawn>;

    try {
        // The output file is the shell's stdout and stderr: no pipes for a background job to hold or get SIGPIPE on.
        child = spawn(shell, [...args, command], {
            cwd,
            env,
            detached: true,
            stdio: ["ignore", fd, fd],
            windowsHide: true,
        });
    } catch (error) {
        closeSync(fd);
        await rm(outputFile, { force: true }).catch(() => {});
        const cause = messageOf(error);

        return err(new ExecutionError("spawn_error", cause.message, cause));
    }

    closeSync(fd);

    const pid = child.pid;
    let exited = false;
    let timedOut = false;
    let aborted = false;
    let callbackError: ExecutionError | undefined;
    let readFd: number | undefined;
    let readOffset = 0;
    let newlineCount = 0;
    let lastByte = -1;
    const decoder = new TextDecoder();

    const outcome = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve, reject) => {
            child.once("error", reject);
            child.once("exit", (code, exitSignal) => {
                exited = true;
                resolve({ code, signal: exitSignal });
            });
        },
    );

    let activeRun: ActiveRun | undefined;

    const stopIfPid = async () => {
        if (pid !== undefined) {
            await stopForeground(pid, () => exited);
        }
    };

    if (pid !== undefined) {
        activeRun = { stopForeground: stopIfPid };
        active.add(activeRun);

        try {
            readFd = openSync(outputFile, "r");
        } catch {
            readFd = undefined;
        }
    }

    const emit = (text: string) => {
        if (text === "" || options?.onOutput === undefined || callbackError !== undefined) {
            return;
        }

        try {
            options.onOutput(text, context, { stream: "stdout" });
        } catch (error) {
            const cause = messageOf(error);

            callbackError = new ExecutionError("callback_error", cause.message, cause);

            if (pid !== undefined) {
                signal(-pid, "SIGKILL");
            }
        }
    };

    const readAvailable = (end: number | undefined) => {
        if (readFd === undefined) {
            return;
        }

        const size = end ?? fileSize(outputFile);

        while (readOffset < size && callbackError === undefined) {
            const want = Math.min(READ_CHUNK, size - readOffset);
            const buffer = Buffer.allocUnsafe(want);
            let read = 0;

            try {
                read = readSync(readFd, buffer, 0, want, readOffset);
            } catch {
                break;
            }

            if (read <= 0) {
                break;
            }

            for (let index = 0; index < read; index++) {
                if (buffer[index] === 0x0a) {
                    newlineCount++;
                }
            }

            lastByte = buffer[read - 1] ?? -1;
            readOffset += read;

            if (options?.onOutput !== undefined) {
                const text = decoder.decode(buffer.subarray(0, read), { stream: true });

                if (text !== "") {
                    emit(text);
                }
            }
        }
    };

    const look =
        options?.onOutput === undefined
            ? undefined
            : setInterval(() => readAvailable(undefined), STREAM_INTERVAL_MS);

    look?.unref?.();

    const timer =
        timeout.value === undefined
            ? undefined
            : setTimeout(() => {
                  timedOut = true;
                  void stopIfPid();
              }, timeout.value);

    const onAbort = () => {
        if (exited || aborted) {
            return;
        }

        aborted = true;

        if (pid === undefined) {
            return;
        }

        const reason = context.abortSignal?.reason;
        const quiet = reason instanceof Error && reason.message === "quiet";

        if (quiet) {
            void stopIfPid();
        } else {
            signal(-pid, "SIGKILL");
        }
    };

    if (context.abortSignal !== undefined) {
        if (context.abortSignal.aborted) {
            onAbort();
        } else {
            context.abortSignal.addEventListener("abort", onAbort, { once: true });
        }
    }

    let code: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let spawnError: Error | undefined;

    try {
        const ended = await outcome;

        code = ended.code;
        exitSignal = ended.signal;
    } catch (error) {
        spawnError = messageOf(error);
    } finally {
        if (timer !== undefined) {
            clearTimeout(timer);
        }

        if (look !== undefined) {
            clearInterval(look);
        }

        context.abortSignal?.removeEventListener("abort", onAbort);

        if (activeRun !== undefined) {
            active.delete(activeRun);
        }
    }

    // Only what was written up to the moment the shell ended: a background job may keep appending.
    const size = fileSize(outputFile);

    if (spawnError === undefined) {
        readAvailable(size);

        if (options?.onOutput !== undefined && callbackError === undefined) {
            const rest = decoder.decode();

            if (rest !== "") {
                emit(rest);
            }
        }
    }

    if (readFd !== undefined) {
        try {
            closeSync(readFd);
        } catch {
            // Nothing to close.
        }
    }

    if (spawnError !== undefined) {
        await rm(outputFile, { force: true }).catch(() => {});

        return err(new ExecutionError("spawn_error", spawnError.message, spawnError));
    }

    if (callbackError !== undefined) {
        await rm(outputFile, { force: true }).catch(() => {});

        return err(callbackError);
    }

    let spilled = false;
    const spill = options?.spill;

    if (spill !== undefined) {
        if (size > spill.afterBytes) {
            spilled = true;
        } else {
            let newlines = newlineCount;
            let last = lastByte;

            if (options?.onOutput === undefined) {
                // Not streamed: count the lines of the small file now (it fits the byte threshold).
                newlines = 0;
                last = -1;

                try {
                    const small = readFileSync(outputFile);

                    for (const byte of small) {
                        if (byte === 0x0a) {
                            newlines++;
                        }
                    }

                    last = small[small.length - 1] ?? -1;
                } catch {
                    // Treated as empty.
                }
            }

            const lines = size === 0 ? 0 : newlines + (last === 0x0a ? 0 : 1);

            if (lines > spill.afterLines) {
                spilled = true;
            }
        }
    }

    if (spilled) {
        // Kept: it is the full output the result points to.
    } else {
        await rm(outputFile, { force: true }).catch(() => {});
    }

    if (timedOut) {
        const error = new ExecutionError("timeout", `timeout:${options?.timeout}`);

        if (spilled) {
            error.spillPath = outputFile;
        }

        return err(error);
    }

    if (aborted) {
        const error = new ExecutionError("aborted", "aborted");

        if (spilled) {
            error.spillPath = outputFile;
        }

        return err(error);
    }

    const exitCode =
        code ?? (exitSignal === null ? 1 : 128 + (osConstants.signals[exitSignal] ?? 0));

    return ok({ exitCode, ...(spilled ? { spillPath: outputFile } : {}) });
}

/**
 * `base` with local POSIX string commands run like Oppi's bash tool: output goes to a file (streamed as it grows),
 * timeouts and the quiet limit stop only the foreground command, and a Stop or cleanup kills the whole process
 * group. Everything else (files, watchers, argv commands, Windows, cleanup of base's own commands) is `base`.
 */
export function withLocalShell(
    base: ExecutionEnv,
    baseEnv: NodeJS.ProcessEnv | undefined = undefined,
): ExecutionEnv {
    const active = new Set<ActiveRun>();

    return new Proxy(base, {
        get(target, property) {
            if (property === "exec") {
                return (
                    command: string | readonly string[],
                    options: ShellExecOptions | undefined,
                    context: Context,
                ) =>
                    process.platform === "win32" || typeof command !== "string"
                        ? base.exec(command, options, context)
                        : runLocal(base, command, options, context, active, baseEnv);
            }

            if (property === "cleanup") {
                return async (context: Context) => {
                    await Promise.all([...active].map((run) => run.stopForeground()));
                    await base.cleanup(context);
                };
            }

            const value = Reflect.get(target, property, target) as unknown;

            return typeof value === "function"
                ? (value as (...args: unknown[]) => unknown).bind(target)
                : value;
        },
    });
}
