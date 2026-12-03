/**
 * Related folders: the local folders Pi may read and change besides a session's working folder, with a sheet, a session
 * menu action, and a top bar button. The stored list is core's (`docs.ts`: `pocket.context-folders`), because the system
 * prompt, a fork, and a subagent read it in core (`extensions/prompt.ts`, `commands.ts`, `extensions/subagents.ts`);
 * this module is the only writer.
 */
import { readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { ContextFoldersDoc } from "../docs.ts";
import type { ConversationWebRequest, ExtensionWeb, PocketHost, WebRequest } from "../host.ts";

/** The most folders a session can work with besides its own. */
const MAX_CONTEXT_FOLDERS = 12;
/** The folders a picker lists at most. */
const MAX_LISTED = 1000;

/**
 * A folder as asked, as an absolute path: `~` is the server's home, a relative path is under `base`. Undefined when it
 * is not a folder that this machine has.
 */
function folderAt(asked: string, base: string): string | undefined {
    const text = asked.trim();

    if (text === "" || text.includes("://")) {
        return undefined;
    }

    const named =
        text === "~"
            ? homedir()
            : text.startsWith("~/")
              ? join(homedir(), text.slice(2))
              : isAbsolute(text)
                ? text
                : resolve(base, text);

    try {
        const real = realpathSync(named);
        const info = statSync(real);

        return info.isDirectory() ? real : undefined;
    } catch {
        return undefined;
    }
}

/** A session's list as asked: resolved, deduplicated, and without the working folder itself. A local folder only. */
function resolveFolders(
    asked: unknown,
    working: string,
    fail: (message: string) => never,
): string[] {
    if (!Array.isArray(asked)) {
        fail("A related folder is a folder, not a list of anything else.");
    }

    if (asked.length > MAX_CONTEXT_FOLDERS) {
        fail(`Name at most ${String(MAX_CONTEXT_FOLDERS)} related folders.`);
    }

    const base = (() => {
        try {
            return realpathSync(working);
        } catch {
            return working;
        }
    })();
    const folders: string[] = [];

    for (const each of asked) {
        if (typeof each !== "string" || each.trim() === "") {
            fail("A related folder is a path.");
        }

        if (each.includes("://")) {
            fail("Related folders must be local folders.");
        }

        const folder = folderAt(each, base);

        if (folder === undefined) {
            fail(`${each} is not a folder on the server.`);
        }

        if (folder !== base && !folders.includes(folder)) {
            folders.push(folder);
        }
    }

    return folders;
}

export default function createRelatedFolders(host: PocketHost, web?: ExtensionWeb) {
    if (web === undefined) {
        return;
    }

    web.client("related-folders");

    const foldersOf = (request: ConversationWebRequest) =>
        request.snapshot(ContextFoldersDoc, request.conversation.id, request.context);

    // What the session works with, and its working folder: the sheet shows both.
    web.conversationRoute(
        "GET",
        "folders/:id",
        async (request) => {
            const doc = await foldersOf(request);

            return { folders: doc?.folders ?? [], cwd: request.conversation.cwd };
        },
        { conversation: "id" },
    );

    // The whole list at once: a remove and an add are both a list. The route checks that the person can drive it.
    web.conversationRoute(
        "PUT",
        "folders/:id",
        async (request) => {
            const before = (await foldersOf(request))?.folders ?? [];
            const folders = resolveFolders(
                request.body.folders,
                request.conversation.cwd,
                (message) => {
                    throw web.error(400, message);
                },
            );

            await request.commit(async (tx) => {
                (await tx.doc(ContextFoldersDoc, request.conversation.id)).folders = folders;
            });

            // Every open tab shows the new count and list at once.
            web.send("changed", { id: Number(request.conversation.id), folders });

            if (
                folders.length !== before.length ||
                folders.some((each, index) => each !== before[index])
            ) {
                host.notice(
                    "info",
                    folders.length === 0
                        ? "Removed the related folders."
                        : "Changed the related folders.",
                    request.conversation.id,
                );
            }

            return { folders };
        },
        { conversation: "id" },
    );

    // The picker's folders: the home folder, the owner's favorites, and the session folders this person can see.
    web.route(
        "GET",
        "start",
        async (request: WebRequest) => {
            const folders = await request.folders?.();

            return {
                home: homedir(),
                defaultCwd: folders?.defaultCwd ?? homedir(),
                favorites: folders?.favorites ?? [],
                recent: [
                    ...new Set(
                        request
                            .sessions()
                            .map((session) => session.cwd)
                            .filter((cwd) => !cwd.includes("://")),
                    ),
                ].slice(0, 8),
            };
        },
        { access: "steer" },
    );

    // One folder's folders, for the picker: not the hidden ones unless asked, and never a workspace URI.
    web.route(
        "GET",
        "browse",
        async (request: WebRequest) => {
            const asked = request.query.get("path") ?? "~";
            const path = folderAt(asked, homedir());

            if (path === undefined) {
                throw web.error(400, `${asked} is not a folder on the server.`);
            }

            const showHidden = request.query.get("hidden") === "1";
            const dirs: { name: string; path: string }[] = [];
            let entries;

            try {
                entries = readdirSync(path, { withFileTypes: true });
            } catch (error) {
                const code = (error as NodeJS.ErrnoException).code;

                if (code === "EACCES" || code === "EPERM") {
                    throw web.error(403, `Pi Pocket cannot read ${path}.`);
                }

                throw error;
            }

            for (const entry of entries) {
                if (!showHidden && entry.name.startsWith(".")) {
                    continue;
                }

                let isDir = entry.isDirectory();

                if (entry.isSymbolicLink()) {
                    try {
                        isDir = statSync(join(path, entry.name)).isDirectory();
                    } catch {
                        isDir = false;
                    }
                }

                if (isDir) {
                    dirs.push({ name: entry.name, path: join(path, entry.name) });
                }
            }

            dirs.sort((a, b) => a.name.localeCompare(b.name));

            return {
                path,
                parent: dirname(path) === path ? null : dirname(path),
                home: homedir(),
                dirs: dirs.slice(0, MAX_LISTED),
            };
        },
        { access: "steer" },
    );
}
