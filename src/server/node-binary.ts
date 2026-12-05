/**
 * Which node runs what Pi Pocket starts: the server child and a local model's engine. A process starts them with its
 * own (`process.execPath`), which is right until an update removes that file while Pi Pocket keeps running: a package
 * manager replacing Node, or a runtime manager switching versions (vite-plus, nvm, brew) deletes the path a running
 * process still reports. Spawning a path that is gone fails with ENOENT and the server never comes back, so the node on
 * `PATH` runs them instead (and its folder holds the npm that `npm-install.ts` and `onnx-runtime.ts` use).
 */
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";

/** The first `node` on `path` that this user can run, under Windows' own file name as well. */
function findNode(path: string, platform: NodeJS.Platform): string | undefined {
    const names = platform === "win32" ? ["node.exe", "node"] : ["node"];

    for (const directory of path.split(delimiter)) {
        if (directory === "") {
            continue;
        }

        for (const name of names) {
            const file = join(directory, name);

            try {
                accessSync(file, constants.X_OK);

                return file;
            } catch {
                // keep looking
            }
        }
    }

    return undefined;
}

/**
 * The process's own node while that file exists, else the one on `PATH`. With no node on either, its own path comes
 * back: the spawn fails as it did before, with the same message and the same retries.
 */
export function serverNode(
    execPath: string = process.execPath,
    path: string = process.env.PATH ?? "",
    platform: NodeJS.Platform = process.platform,
): string {
    try {
        accessSync(execPath, constants.X_OK);

        return execPath;
    } catch {
        // Removed while the launcher ran: the server starts with the node on PATH.
    }

    return findNode(path, platform) ?? execPath;
}
