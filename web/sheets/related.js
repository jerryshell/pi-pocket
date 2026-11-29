/**
 * Related folders: the local folders Pi can read and change besides the session's working folder. Files and Changes
 * stay on the working folder, and a worktree covers it only.
 */
import { useEffect, useState } from "preact/hooks";
import { actions, attempt, closeSheet, openSheet, store } from "../store.js";
import { html, Icon, Sheet, shortPath } from "../ui.js";

/** A folder's own name, the last part of its path. */
const nameOf = (path) => path.replace(/\/+$/, "").split("/").pop() || path;

export function RelatedSheet({ id }) {
    const { server } = store.state;
    const session = store.state.sessions.find((each) => each.id === id);
    const [folders, setFolders] = useState(null);
    const [problem, setProblem] = useState(null);

    useEffect(() => {
        let current = true;

        actions.contextFolders(id).then(
            (result) => current && setFolders(result.folders),
            (error) => current && setProblem(error.message),
        );

        return () => {
            current = false;
        };
    }, [id]);

    const remove = (path) =>
        attempt(async () => {
            const next = (folders ?? []).filter((each) => each !== path);

            await actions.configureFor(id, { contextFolders: next });
            setFolders(next);
            dispatchEvent(new Event("pocket:related"));
        });

    const add = () => openSheet({ type: "cwd", mode: "related", id });

    return html`<${Sheet} title="Related folders" onClose=${closeSheet}>
        <p class="muted small">
            Working folder: <span class="mono">${shortPath(session?.cwd, server?.home)}</span>
        </p>
        <p class="muted small">
            Pi can read and change these folders. Files and Changes show the working folder, and a worktree covers it
            only.
        </p>
        ${problem && html`<div class="error-box small">${problem}</div>`}
        ${folders === null && !problem && html`<p class="muted">Reading the related folders…</p>`}
        ${
            folders?.length === 0 &&
            html`<p class="muted">
                No related folders yet. Add one to let Pi work with another project in this session.
            </p>`
        }
        ${
            folders !== null &&
            folders.length > 0 &&
            html`<div class="related-list">
                ${folders.map(
                    (path) => html`<div class="related-row" key=${path}>
                        <${Icon} name="folder" size=${15} />
                        <span class="related-text">
                            <span class="related-name">${nameOf(path)}</span>
                            <span class="related-path" title=${path}>
                                ${shortPath(path, server?.home)}
                            </span>
                        </span>
                        <button
                            type="button"
                            class="icon-button"
                            aria-label=${`Remove ${shortPath(path, server?.home)}`}
                            title="Remove"
                            onClick=${() => remove(path)}
                        >
                            <${Icon} name="close" size=${14} />
                        </button>
                    </div>`,
                )}
            </div>`
        }
        <div class="sheet-actions">
            <button type="button" class="button" disabled=${folders === null} onClick=${add}>
                Add folder
            </button>
            <button type="button" class="button primary" onClick=${closeSheet}>Done</button>
        </div>
    <//>`;
}
