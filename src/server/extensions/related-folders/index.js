// Related folders' browser module: a sheet that lists the folders Pi may work with besides the session's own, a folder
// picker to add one, a hold-menu action, a launcher item, and a top bar button while a session is open (the menu's places
// have one too, from core). It uses
// only `pocket`. The list itself is core's: the prompt, a fork, and a subagent read it on the server.
export const pocketApi = 2;

/** The most folders a session can work with besides its own, as the server enforces. */
const MAX_FOLDERS = 12;

/** A folder's own name: the last part of its path. */
export function nameOf(path) {
    return path.replace(/\/+$/, "").split("/").pop() || path;
}

/** A path as a person reads it: under their home it starts with `~`. */
export function shortPath(path, home) {
    return home !== null && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** What a menu says under the action: one or two names, a count for more, or nothing yet. */
export function hintOf(folders) {
    if (folders === undefined) {
        return "Pi's other folders";
    }

    if (folders.length === 0) {
        return "none yet";
    }

    const names = folders.slice(0, 2).map(nameOf).join(", ");

    return folders.length > 2 || names.length > 44 ? `${folders.length} folders` : names;
}

export default function setup(pocket) {
    const { html, useEffect, useState } = pocket;

    // An app from before 0.20.0 has no extension sheets or actions.
    if (typeof pocket.sheet !== "function" || typeof pocket.sessionAction !== "function") {
        return;
    }

    /** The lists last read, by session id: the launcher's hint and the top bar's badge come from here. */
    const known = new Map();
    /** The open sheet's redraw, when one is open. */
    let wake = null;
    let topbar = null;
    let launcher = null;

    /** The button is there while a session is open, as the menu's place is: its badge says how many it has, if any. */
    const syncTopbar = (id, count) => {
        if (id === null) {
            topbar?.remove();
            topbar = null;

            return;
        }

        const title = count === 0 ? "Related folders" : `${String(count)} related folders`;

        if (topbar !== null) {
            topbar.update({ badge: count, title });

            return;
        }

        topbar = pocket.topbar({
            id: "related",
            title,
            icon: "folder",
            badge: count,
            run: () => openFor(pocket.conversationId()),
        });
    };

    const syncLauncher = (folders) => {
        launcher?.update({ detail: hintOf(folders) });
    };

    const read = async (id) => {
        const answer = await pocket.api(`folders/${id}`);

        known.set(id, answer.folders);
        syncLauncher(answer.folders);

        return answer;
    };

    const openFor = (id) => {
        if (id !== null) {
            pocket.openSheet("related", { id });
        }
    };

    pocket.onConversation((id) => {
        if (id === null) {
            syncTopbar(null, 0);

            return;
        }

        read(id).then(
            (answer) => {
                if (pocket.conversationId() === id) {
                    syncTopbar(id, answer.folders.length);
                }
            },
            () => syncTopbar(null, 0),
        );
    });

    // Another tab, or this one's own write: every list that changed redraws.
    pocket.on("changed", (data) => {
        if (data === null || typeof data !== "object" || !Array.isArray(data.folders)) {
            return;
        }

        const id = Number(data.id);

        known.set(id, data.folders);

        if (pocket.conversationId() === id) {
            syncTopbar(id, data.folders.length);
            syncLauncher(data.folders);
        }

        wake?.(id, data.folders);
    });

    function RelatedSheet({ close, id: asked, sessions }) {
        const id = asked ?? (Array.isArray(sessions) ? sessions[0] : pocket.conversationId());
        const [folders, setFolders] = useState(() => known.get(id) ?? null);
        const [cwd, setCwd] = useState(null);
        const [start, setStart] = useState(null);
        const [problem, setProblem] = useState(null);
        const [busy, setBusy] = useState(false);
        const [adding, setAdding] = useState(false);
        const [browse, setBrowse] = useState(null);
        const [typed, setTyped] = useState("");

        useEffect(() => {
            let current = true;

            read(id).then(
                (answer) => {
                    if (current) {
                        setFolders(answer.folders);
                        setCwd(answer.cwd);
                    }
                },
                (error) => current && setProblem(error.message),
            );
            pocket.api("start").then(
                (answer) => current && setStart(answer),
                () => {},
            );

            const hear = (changed, next) => {
                if (Number(changed) === Number(id) && current) {
                    setFolders(next);
                }
            };

            wake = hear;

            return () => {
                current = false;
                wake = null;
            };
        }, [id]);

        const home = start?.home ?? null;
        const list = folders ?? [];
        const working = cwd === null ? "" : shortPath(cwd, home);

        const save = async (next) => {
            setBusy(true);
            setProblem(null);

            try {
                const answer = await pocket.api(
                    `folders/${id}`,
                    { folders: next },
                    { method: "PUT" },
                );

                known.set(id, answer.folders);
                setFolders(answer.folders);
            } catch (error) {
                setProblem(error.message);
            } finally {
                setBusy(false);
            }
        };

        const go = (path) => {
            setProblem(null);
            pocket.api(`browse?path=${encodeURIComponent(path)}`).then(setBrowse, (error) => {
                setProblem(error.message);
                setBrowse(null);
            });
        };

        const startAdding = () => {
            setAdding(true);
            setTyped("");
            setBrowse(null);

            if (cwd !== null) {
                go(cwd);
            }
        };

        const add = async (path) => {
            if (path === null || path === cwd || list.includes(path)) {
                return;
            }

            await save([...list, path]);
            setAdding(false);
            setBrowse(null);
        };

        const options = browse?.dirs ?? [];
        const picks = (start?.favorites ?? [])
            .filter((path) => path !== cwd && !list.includes(path))
            .slice(0, 6);
        const recent = (start?.recent ?? [])
            .filter(
                (path) => path !== cwd && !list.includes(path) && !start?.favorites?.includes(path),
            )
            .slice(0, 6);

        return html`<div class="rf-sheet">
            <div class="related-working">
                <${pocket.Icon} name="folder" size=${14} />
                <span class="related-label">Working folder</span>
                ${
                    cwd !== null &&
                    html`<span class="related-name">${nameOf(cwd)}</span>
                        <span class="related-path" title=${cwd}>${working}</span>`
                }
            </div>
            ${problem !== null && html`<div class="error-box small">${problem}</div>`}
            ${
                folders === null &&
                problem === null &&
                html`<p class="muted">Reading the related folders…</p>`
            }
            ${
                folders !== null &&
                list.length > 0 &&
                html`<p class="related-heading">Also works with</p>`
            }
            ${
                folders !== null &&
                list.length === 0 &&
                !adding &&
                html`<p class="muted">
                    No related folders yet. Add one to let Pi work with another project in this
                    session.
                </p>`
            }
            ${
                list.length > 0 &&
                html`<div class="related-list">
                    ${list.map(
                        (path) =>
                            html`<div class="related-row" key=${path}>
                                <${pocket.Icon} name="folder" size=${15} />
                                <span class="related-text">
                                    <span class="related-name">${nameOf(path)}</span>
                                    <span class="related-path" title=${path}>
                                        ${shortPath(path, home)}
                                    </span>
                                </span>
                                <button
                                    type="button"
                                    class="icon-button"
                                    aria-label=${`Remove ${shortPath(path, home)}`}
                                    title="Remove"
                                    disabled=${busy}
                                    onClick=${() => save(list.filter((each) => each !== path))}
                                >
                                    <${pocket.Icon} name="close" size=${14} />
                                </button>
                            </div>`,
                    )}
                </div>`
            }
            ${
                adding &&
                html`<div class="rf-picker">
                    <p class="related-heading">Add a related folder</p>
                    <form
                        class="rf-path"
                        onSubmit=${(event) => {
                            event.preventDefault();

                            if (typed.trim() !== "") {
                                go(typed.trim());
                            }
                        }}
                    >
                        <input
                            type="text"
                            class="rf-input"
                            aria-label="Folder path"
                            placeholder="A folder's path, such as ~/work/other"
                            value=${typed}
                            onInput=${(event) => setTyped(event.currentTarget.value)}
                        />
                        <button type="submit" class="button small">Go</button>
                    </form>
                    ${
                        browse !== null &&
                        html`<div class="rf-place">
                                <button
                                    type="button"
                                    class="rf-up"
                                    disabled=${browse.parent === null}
                                    onClick=${() => go(browse.parent ?? browse.path)}
                                >
                                    ↑ Up
                                </button>
                                <span class="related-path" title=${browse.path}>
                                    ${shortPath(browse.path, home)}
                                </span>
                            </div>
                            <div class="rf-dirs">
                                ${options.map(
                                    (dir) =>
                                        html`<button
                                            type="button"
                                            class="rf-dir"
                                            key=${dir.path}
                                            onClick=${() => go(dir.path)}
                                        >
                                            <${pocket.Icon} name="folder" size=${14} /> ${dir.name}
                                        </button>`,
                                )}
                                ${
                                    options.length === 0 &&
                                    html`<p class="muted small">No folders here.</p>`
                                }
                            </div>`
                    }
                    ${
                        (picks.length > 0 || recent.length > 0) &&
                        html`<div class="rf-shortcuts">
                            ${picks.map(
                                (path) =>
                                    html`<button
                                        type="button"
                                        class="rf-dir"
                                        key=${`favorite-${path}`}
                                        title=${path}
                                        onClick=${() => add(path)}
                                    >
                                        ${nameOf(path)}
                                    </button>`,
                            )}
                            ${recent.map(
                                (path) =>
                                    html`<button
                                        type="button"
                                        class="rf-dir"
                                        key=${`recent-${path}`}
                                        title=${path}
                                        onClick=${() => add(path)}
                                    >
                                        ${nameOf(path)}
                                    </button>`,
                            )}
                        </div>`
                    }
                    <div class="sheet-actions">
                        <button
                            type="button"
                            class="button"
                            onClick=${() => {
                                setAdding(false);
                                setBrowse(null);
                            }}
                        >
                            Cancel
                        </button>
                        <button
                            type="button"
                            class="button primary"
                            disabled=${
                                browse === null ||
                                busy ||
                                browse.path === cwd ||
                                list.includes(browse.path) ||
                                list.length >= MAX_FOLDERS
                            }
                            onClick=${() => add(browse?.path ?? null)}
                        >
                            ${
                                browse !== null && list.includes(browse.path)
                                    ? "Already added"
                                    : browse !== null && browse.path === cwd
                                      ? "The working folder"
                                      : "Add this folder"
                            }
                        </button>
                    </div>
                </div>`
            }
            ${
                !adding &&
                html`<p class="related-note muted small">
                        Pi can read and change these folders. Files and Changes show the working
                        folder, and a worktree covers it only.
                    </p>
                    <div class="sheet-actions">
                        <button
                            type="button"
                            class="button"
                            disabled=${folders === null || busy || list.length >= MAX_FOLDERS}
                            onClick=${startAdding}
                        >
                            Add folder
                        </button>
                        <button type="button" class="button primary" onClick=${close}>Done</button>
                    </div>`
            }
        </div>`;
    }

    pocket.style("style.css");
    pocket.sheet({ id: "related", title: "Related folders", component: RelatedSheet });
    pocket.sessionAction({
        id: "related",
        label: "Related folders",
        icon: "folder",
        sheet: "related",
    });
    launcher = pocket.launcher({
        id: "related",
        label: "Related folders",
        detail: hintOf(undefined),
        icon: "folder",
        keywords: ["other folders", "context", "workspace"],
        run: () => openFor(pocket.conversationId()),
    });
}
