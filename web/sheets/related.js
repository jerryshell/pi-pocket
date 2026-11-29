/**
 * Related folders: the local folders Pi can read and change besides the session's working folder. Files and Changes
 * stay on the working folder, and a worktree covers it only.
 */
import { useEffect, useState } from "preact/hooks";
import { rememberRelated, relatedNameOf } from "../related-folders.js";
import { actions, attempt, closeSheet, openSheet, store } from "../store.js";
import { html, Icon, Sheet, shortPath } from "../ui.js";

export function RelatedSheet({ id }) {
    const { server, view } = store.state;
    const session = store.state.sessions.find((each) => each.id === id);
    // The sheet can open for a session this tab has open, or one row's menu names: both know its folder.
    const working = session?.cwd ?? (store.state.conversationId === id ? view.agent?.cwd : null);
    const workingPath = working ? shortPath(working, server?.home) : "";
    const [folders, setFolders] = useState(null);
    const [problem, setProblem] = useState(null);

    useEffect(() => {
        let current = true;

        actions.contextFolders(id).then(
            (result) => {
                rememberRelated(id, result.folders);

                if (current) {
                    setFolders(result.folders);
                }
            },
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
            rememberRelated(id, next);
            setFolders(next);
            dispatchEvent(new Event("pocket:related"));
        });

    const add = () => openSheet({ type: "cwd", mode: "related", id });

    return html`<${Sheet} title="Related folders" onClose=${closeSheet}>
        <div class="related-working">
            <${Icon} name="folder" size=${14} />
            <span class="related-label">Working folder</span>
            ${
                working &&
                html`<span class="related-name">${relatedNameOf(working)}</span>
                    <span class="related-path" title=${working}>${workingPath}</span>`
            }
        </div>
        ${problem && html`<div class="error-box small">${problem}</div>`}
        ${folders === null && !problem && html`<p class="muted">Reading the related folders…</p>`}
        ${
            folders !== null &&
            folders.length > 0 &&
            html`<p class="related-heading">Also works with</p>`
        }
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
                            <span class="related-name">${relatedNameOf(path)}</span>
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
        <p class="related-note muted small">
            Pi can read and change these folders. Files and Changes show the working folder, and a worktree covers it
            only.
        </p>
        <div class="sheet-actions">
            <button type="button" class="button" disabled=${folders === null} onClick=${add}>
                Add folder
            </button>
            <button type="button" class="button primary" onClick=${closeSheet}>Done</button>
        </div>
    <//>`;
}
