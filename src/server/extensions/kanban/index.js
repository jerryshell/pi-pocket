// Kanban board's browser module: a page on the rail with the current session's four columns (Inbox, Todo, Doing,
// Done), quick adding, and a card sheet for editing, moving, ordering, and deleting cards. It uses only `pocket`; each
// session has its own `x.kanban.session-board` document on the server.
export const pocketApi = 1;

const COLUMNS = ["inbox", "todo", "doing", "done"];
const LABELS = {
    inbox: "Inbox",
    todo: "Todo",
    doing: "Doing",
    done: "Done",
};

/** A board rail icon: four columns of cards. */
const BOARD_PATH =
    "M4 4h4.5v16H4zM10.5 4h3.5v10h-3.5zM15.5 4h4.5v13h-4.5zM5.8 7h1M5.8 10h1M16.8 7h1.8M16.8 10h1.8M11.8 7h1";

function emptyBoard() {
    return { inbox: [], todo: [], doing: [], done: [] };
}

function normalize(answer) {
    const board = emptyBoard();
    const source = answer?.columns ?? {};

    for (const column of COLUMNS) {
        board[column] = Array.isArray(source[column]) ? source[column] : [];
    }

    return board;
}

function sizeText(bytes) {
    if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) {
        return "";
    }

    if (bytes < 1024) {
        return `${bytes} B`;
    }

    const units = ["KB", "MB", "GB"];
    let value = bytes;
    let unit = -1;

    do {
        value /= 1024;
        unit += 1;
    } while (value >= 1024 && unit < units.length - 1);

    return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** A file name's base and its extension, so a truncated name keeps its extension in view. */
function splitName(name) {
    const at = name.lastIndexOf(".");
    const ext = at > 0 ? name.slice(at) : "";

    if (ext.length < 2 || ext.length > 9 || /\s/.test(ext)) {
        return { base: name, ext: "" };
    }

    return { base: name.slice(0, at), ext };
}

export default function setup(pocket) {
    const { html, useEffect, useRef, useState } = pocket;

    /** The session this tab shows, its board as last read, whether it came, any load failure, and who to redraw. */
    let session = null;
    let board = emptyBoard();
    let loaded = false;
    let loadError = null;
    let loads = 0;
    let told = false;
    const listeners = new Set();
    let railButton = null;

    function changed() {
        syncRail();

        for (const listener of [...listeners]) {
            listener();
        }
    }

    function pendingCount() {
        return board.inbox.length + board.todo.length + board.doing.length;
    }

    function syncRail() {
        if (railButton === null) {
            return;
        }

        const pending = session !== null && loaded ? pendingCount() : 0;

        railButton.update({ badge: pending > 0 ? pending : null });
    }

    async function load() {
        if (session === null) {
            return;
        }

        const asked = session;
        const mine = ++loads;

        try {
            const answer = await pocket.api(`board?conversation=${encodeURIComponent(asked)}`);

            if (mine !== loads || asked !== session) {
                return;
            }

            board = normalize(answer);
            loaded = true;
            loadError = null;
            told = false;
        } catch (failure) {
            if (mine !== loads || asked !== session) {
                return;
            }

            loadError = failure?.message ?? "Could not load the board";

            if (!told) {
                told = true;
                pocket.notify("warning", `Kanban: ${loadError}`);
            }
        }

        changed();
    }

    async function write(path, body, method = "POST") {
        if (session === null) {
            throw new Error("Open a session first");
        }

        const target = session;
        const targetPath =
            method === "DELETE" ? `${path}?conversation=${encodeURIComponent(target)}` : path;
        const targetBody =
            method === "DELETE" ? undefined : { ...(body ?? {}), conversation: target };
        const answer = await pocket.api(targetPath, targetBody, { method });

        if (target === session) {
            await load();
        }

        return answer;
    }

    const addCard = async (column, title) => {
        const answer = await write("cards", { title, column });

        return answer.card;
    };

    const updateCard = async (id, patch) => {
        const answer = await write(`cards/${encodeURIComponent(id)}`, patch, "PATCH");

        return answer.card;
    };

    const moveCard = async (id, column, position) => {
        const answer = await write(
            `cards/${encodeURIComponent(id)}`,
            {
                ...(column === undefined ? {} : { column }),
                ...(position === undefined ? {} : { position }),
            },
            "PATCH",
        );

        return answer.card;
    };

    const removeCard = async (id) => {
        await write(`cards/${encodeURIComponent(id)}`, undefined, "DELETE");
    };

    function cardIn(id) {
        for (const column of COLUMNS) {
            const at = board[column].findIndex((card) => card.id === id);

            if (at !== -1) {
                return { card: board[column][at], column, at, count: board[column].length };
            }
        }

        return null;
    }

    function useBoard() {
        const [, bump] = useState(0);

        useEffect(() => {
            const listener = () => bump((n) => n + 1);

            listeners.add(listener);

            return () => listeners.delete(listener);
        }, []);
    }

    // Each tab follows the session it shows: its own board, its own badge, and only its own change events.
    pocket.onConversation((id) => {
        if (id === session) {
            return;
        }

        session = id;
        board = emptyBoard();
        loaded = false;
        loadError = null;
        loads += 1;
        told = false;
        changed();

        if (id !== null) {
            void load();
        }
    });

    pocket.onDispose(
        pocket.on("changed", (data) => {
            if (session !== null && Number(data?.conversation) === Number(session)) {
                void load();
            }
        }),
    );

    const back = () => {
        if (document.visibilityState === "visible" && session !== null) {
            void load();
        }
    };

    document.addEventListener("visibilitychange", back);
    pocket.onDispose(() => document.removeEventListener("visibilitychange", back));

    const copy = (card) => ({ ...card });

    // The form stays open after a card is added, so a list of cards can be typed in one go; a click outside
    // it closes it, and so does Escape.
    function AddCard({ column, onDone }) {
        const [text, setText] = useState("");
        const [saving, setSaving] = useState(false);
        const form = useRef(null);
        const input = useRef(null);

        useEffect(() => {
            if (!saving) {
                input.current?.focus();
            }
        }, [saving]);

        useEffect(() => {
            const away = (event) => {
                if (form.current !== null && !form.current.contains(event.target)) {
                    onDone();
                }
            };

            // In the bubble phase, after a click on a card or another control has done its work: the form
            // goes and the cards below it move up only once that click has landed.
            document.addEventListener("click", away);

            return () => document.removeEventListener("click", away);
        }, []);

        const submit = async (event) => {
            event.preventDefault();

            const title = text.trim();

            if (title === "" || saving) {
                return;
            }

            setSaving(true);

            try {
                await addCard(column, title);
                setText("");
            } catch (failure) {
                pocket.notify("warning", `Kanban: ${failure?.message ?? "Could not add the card"}`);
            } finally {
                setSaving(false);
            }
        };

        return html`<form ref=${form} class="kanban-new" onSubmit=${submit}>
            <input
                ref=${input}
                class="kanban-input kanban-new-input"
                type="text"
                placeholder=${`Add to ${LABELS[column]}…`}
                aria-label=${`New card title in ${LABELS[column]}`}
                maxlength=${200}
                value=${text}
                disabled=${saving}
                onInput=${(event) => setText(event.currentTarget.value)}
                onKeyDown=${(event) => {
                    if (event.key === "Escape" && !event.isComposing) {
                        onDone();
                    }
                }}
            />
            <button class="button primary" type="submit" disabled=${saving || text.trim() === ""}>
                ${saving ? "Adding…" : "Add"}
            </button>
        </form>`;
    }

    function CardRow({ card }) {
        const files = card.attachments?.length ?? 0;
        const notes = [...(card.notes ?? "")];
        const preview =
            notes.length > 200 ? `${notes.slice(0, 200).join("").trimEnd()}…` : notes.join("");
        const tip = `${card.title}${preview === "" ? "" : `\n\n${preview}`}${files > 0 ? `\n\n${files} ${files === 1 ? "attachment" : "attachments"}` : ""}`;

        return html`<button
            class="kanban-card"
            type="button"
            data-card=${card.id}
            title=${tip}
            onClick=${() => pocket.openSheet("task", { id: card.id })}
        >
            <span class="kanban-card-title" dir="auto">${card.title}</span>
            ${
                files > 0 &&
                html`<span class="kanban-card-files"
                    ><${pocket.Icon} name="clip" size=${13} />${files > 1 ? files : ""}</span
                >`
            }
        </button>`;
    }

    function Column({ column }) {
        const canEdit = pocket.me()?.role !== "viewer";
        const cards = board[column];
        const [adding, setAdding] = useState(false);

        return html`<section class=${`kanban-col kanban-${column}`} aria-label=${LABELS[column]}>
            <header class="kanban-col-head">
                <h3>${LABELS[column]}</h3>
                ${cards.length > 0 && html`<span class="kanban-count">${cards.length}</span>`}
                ${
                    canEdit &&
                    !adding &&
                    html`<button
                        class="kanban-add"
                        type="button"
                        title=${`Add to ${LABELS[column]}`}
                        aria-label=${`Add to ${LABELS[column]}`}
                        onClick=${() => setAdding(true)}
                    >
                        <${pocket.Icon} name="plus" size=${16} />
                    </button>`
                }
            </header>
            ${
                canEdit &&
                adding &&
                html`<${AddCard} column=${column} onDone=${() => setAdding(false)} />`
            }
            <div class="kanban-cards">
                ${cards.map((card) => html`<${CardRow} key=${card.id} card=${card} />`)}
            </div>
        </section>`;
    }

    function BoardPage() {
        useBoard();
        const [active, setActive] = useState("inbox");

        if (session === null) {
            return html`<div class="kanban-page kanban-empty-state">
                <p class="muted">Open a session to see its board.</p>
            </div>`;
        }

        if (!loaded && loadError !== null) {
            return html`<div class="kanban-page">
                <div class="error-box">${loadError}</div>
                <button class="button" type="button" onClick=${() => void load()}>Try again</button>
            </div>`;
        }

        if (!loaded) {
            return html`<div class="kanban-page kanban-loading">
                <${pocket.Loader} label="Loading the board" />
            </div>`;
        }

        return html`<div class="kanban-page">
            <div class="kanban-tabs" role="tablist" aria-label="Kanban columns">
                ${COLUMNS.map(
                    (column) =>
                        html`<button
                            key=${column}
                            class=${`kanban-tab ${active === column ? "on" : ""}`}
                            type="button"
                            role="tab"
                            aria-selected=${active === column}
                            data-column=${column}
                            onClick=${() => setActive(column)}
                        >
                            <span>${LABELS[column]}</span>
                            ${board[column].length > 0 && html`<span class="kanban-count">${board[column].length}</span>`}
                        </button>`,
                )}
            </div>
            <div class="kanban-columns-view">
                ${COLUMNS.map(
                    (column) =>
                        html`<div
                            key=${column}
                            class=${`kanban-col-wrap ${active === column ? "on" : ""}`}
                        >
                            <${Column} column=${column} />
                        </div>`,
                )}
            </div>
        </div>`;
    }

    function TaskSheet({ close, id }) {
        useBoard();

        const cardId = typeof id === "string" ? id : undefined;
        const found = cardId === undefined ? null : cardIn(cardId);
        const card = found?.card ?? null;
        const canEdit = pocket.me()?.role !== "viewer";
        const [title, setTitle] = useState(card?.title ?? "");
        const [notes, setNotes] = useState(card?.notes ?? "");
        const [busy, setBusy] = useState(false);
        const [uploading, setUploading] = useState(false);
        const [problem, setProblem] = useState(null);
        const [confirming, setConfirming] = useState(false);
        const fileInput = useRef(null);

        useEffect(() => {
            setTitle(card?.title ?? "");
            setNotes(card?.notes ?? "");
            setProblem(null);
            setConfirming(false);
        }, [cardId]);

        if (card === null) {
            return html`<div class="kanban-sheet">
                <p class="muted">This card was deleted or is no longer here.</p>
                <div class="kanban-sheet-actions dialog-bar">
                    <button class="button" type="button" onClick=${close}>Close</button>
                </div>
            </div>`;
        }

        const savedTitle = card.title;
        const savedNotes = card.notes ?? "";
        const dirty = title.trim() !== savedTitle || notes.trim() !== savedNotes;

        const act = async (work) => {
            if (busy) {
                return;
            }

            setBusy(true);
            setProblem(null);

            try {
                await work();
            } catch (failure) {
                setProblem(failure?.message ?? "Something went wrong");
            } finally {
                setBusy(false);
            }
        };

        const save = () =>
            act(async () => {
                const nextTitle = title.trim();

                if (nextTitle === "") {
                    setProblem("Give the card a title.");

                    return;
                }

                const nextNotes = notes.trim();
                const answer = await updateCard(card.id, {
                    title: nextTitle,
                    notes: nextNotes === "" ? null : nextNotes,
                });
                const saved = copy(answer);

                setTitle(saved.title);
                setNotes(saved.notes ?? "");
            });

        const move = (column, position) => act(() => moveCard(card.id, column, position));

        const uploadFiles = async (input) => {
            const picked = [...(input?.files ?? [])];

            if (picked.length === 0 || uploading) {
                return;
            }

            setUploading(true);
            setProblem(null);

            try {
                if (session === null) {
                    throw new Error("Open a session first");
                }

                for (const file of picked) {
                    const response = await fetch(
                        `/api/c/${encodeURIComponent(session)}/upload?name=${encodeURIComponent(file.name)}`,
                        {
                            method: "POST",
                            headers: {
                                "X-Pocket": "1",
                                "content-type": file.type || "application/octet-stream",
                            },
                            body: file,
                        },
                    );
                    const text = await response.text();
                    let data;

                    try {
                        data = text ? JSON.parse(text) : {};
                    } catch {
                        data = { error: text };
                    }

                    if (!response.ok) {
                        throw new Error(data.error || `HTTP ${response.status}`);
                    }

                    await write(`cards/${encodeURIComponent(card.id)}/attachments`, {
                        attachment: data,
                    });
                }
            } catch (failure) {
                setProblem(failure?.message || "Could not upload the file");
            } finally {
                setUploading(false);

                if (input) {
                    input.value = "";
                }
            }
        };

        const detach = (attachmentId) =>
            act(() =>
                write(
                    `cards/${encodeURIComponent(card.id)}/attachments/${encodeURIComponent(attachmentId)}`,
                    undefined,
                    "DELETE",
                ),
            );

        const attachments = card.attachments ?? [];
        const downloadUrl = (file) =>
            `/api/c/${encodeURIComponent(session)}/download?path=${encodeURIComponent(file.path)}`;

        const remove = () =>
            act(async () => {
                if (!confirming) {
                    setConfirming(true);

                    return;
                }

                await removeCard(card.id);
                close();
            });

        const ago =
            typeof pocket.formatAgo === "function"
                ? (at) => pocket.formatAgo(at)
                : (at) => new Date(at).toLocaleString();
        const claimed =
            card.claimedBy === undefined
                ? ""
                : `Claimed by ${card.claimedBy}${card.session === undefined ? "" : ` in session #${card.session}`}${card.claimedAt === undefined ? "" : ` (${ago(card.claimedAt)})`}`;
        const completed = card.doneAt === undefined ? "" : `Completed ${ago(card.doneAt)}`;

        return html`<div class="kanban-sheet">
            <label class="kanban-field">
                <span class="kanban-field-label">Title</span>
                <input
                    class="kanban-input"
                    type="text"
                    dir="auto"
                    maxlength=${200}
                    value=${title}
                    disabled=${!canEdit || busy}
                    onInput=${(event) => setTitle(event.currentTarget.value)}
                    onKeyDown=${(event) => {
                        if (
                            event.key === "Enter" &&
                            !event.isComposing &&
                            dirty &&
                            title.trim() !== "" &&
                            !busy
                        ) {
                            event.preventDefault();
                            void save();
                        }
                    }}
                />
            </label>
            <label class="kanban-field">
                <span class="kanban-field-label">Notes</span>
                <textarea
                    class="kanban-input kanban-notes"
                    dir="auto"
                    rows=${4}
                    maxlength=${8000}
                    value=${notes}
                    disabled=${!canEdit || busy}
                    onInput=${(event) => setNotes(event.currentTarget.value)}
                ></textarea>
            </label>
            <div class="kanban-field">
                <span class="kanban-field-label">Attachments</span>
                ${
                    attachments.length > 0 &&
                    html`<div class="kanban-attachments">
                        ${attachments.map((file) => {
                            const parts = splitName(file.name);
                            const label = html`<span class="kanban-attachment-base" dir="auto"
                                    >${parts.base}</span
                                >${
                                    parts.ext === ""
                                        ? ""
                                        : html`<span class="kanban-attachment-ext"
                                              >${parts.ext}</span
                                          >`
                                }`;

                            return html`<div class="kanban-attachment" key=${file.id}>
                                <${pocket.Icon} name="clip" size=${14} />
                                ${
                                    canEdit
                                        ? html`<a
                                              class="kanban-attachment-name"
                                              href=${downloadUrl(file)}
                                              title=${file.name}
                                              >${label}</a
                                          >`
                                        : html`<span
                                              class="kanban-attachment-name"
                                              title=${file.name}
                                              >${label}</span
                                          >`
                                }
                                <span class="kanban-attachment-size muted small"
                                    >${sizeText(file.size)}</span
                                >
                                ${
                                    canEdit &&
                                    html`<button
                                        type="button"
                                        class="icon-button kanban-attachment-remove"
                                        title=${`Remove ${file.name}`}
                                        aria-label=${`Remove ${file.name}`}
                                        disabled=${busy || uploading}
                                        onClick=${() => detach(file.id)}
                                    >
                                        <${pocket.Icon} name="close" size=${13} />
                                    </button>`
                                }
                            </div>`;
                        })}
                    </div>`
                }
                ${
                    canEdit &&
                    html`<label class=${`button kanban-upload ${uploading ? "disabled" : ""}`}>
                        <input
                            ref=${fileInput}
                            type="file"
                            multiple
                            hidden
                            disabled=${busy || uploading}
                            onChange=${(event) => void uploadFiles(event.currentTarget)}
                        />
                        ${uploading ? "Uploading…" : "Upload files"}
                    </label>`
                }
            </div>
            <div class="kanban-field">
                <span class="kanban-field-label">Column</span>
                <div class="kanban-moves" role="group" aria-label="Move to column">
                    ${COLUMNS.map(
                        (column) =>
                            html`<button
                                key=${column}
                                class=${`kanban-move ${card.column === column ? "on" : ""}`}
                                type="button"
                                data-column=${column}
                                aria-pressed=${card.column === column}
                                disabled=${!canEdit || busy || card.column === column}
                                onClick=${() => move(column)}
                            >
                                ${LABELS[column]}
                            </button>`,
                    )}
                </div>
            </div>
            ${
                found.count > 1 &&
                html`<div class="kanban-field">
                    <span class="kanban-field-label">Order</span>
                    <div class="kanban-order">
                        <button
                            class="button"
                            type="button"
                            data-position="top"
                            title="Move to top"
                            disabled=${!canEdit || busy || found.at === 0}
                            onClick=${() => move(undefined, "top")}
                        >
                            Top
                        </button>
                        <button
                            class="button"
                            type="button"
                            data-position="up"
                            title="Move up"
                            disabled=${!canEdit || busy || found.at === 0}
                            onClick=${() => move(undefined, "up")}
                        >
                            Up
                        </button>
                        <button
                            class="button"
                            type="button"
                            data-position="down"
                            title="Move down"
                            disabled=${!canEdit || busy || found.at === found.count - 1}
                            onClick=${() => move(undefined, "down")}
                        >
                            Down
                        </button>
                    </div>
                </div>`
            }
            ${
                (claimed !== "" || completed !== "") &&
                html`<div class="kanban-meta muted small">
                    ${claimed !== "" && html`<span>${claimed}</span>`}
                    ${completed !== "" && html`<span>${completed}</span>`}
                    ${
                        card.session !== undefined &&
                        typeof pocket.openConversation === "function" &&
                        html`<button
                            class="kanban-link"
                            type="button"
                            onClick=${() => {
                                pocket.closeSheet?.();
                                pocket.openConversation(card.session);
                            }}
                        >
                            Open session
                        </button>`
                    }
                </div>`
            }
            ${problem !== null && html`<div class="error-box">${problem}</div>`}
            <div class="kanban-sheet-actions dialog-bar">
                ${
                    canEdit &&
                    html`<button
                        class="button kanban-delete"
                        type="button"
                        disabled=${busy}
                        onClick=${remove}
                    >
                        ${confirming ? "Delete again" : "Delete"}
                    </button>`
                }
                <button class="button" type="button" onClick=${close}>Close</button>
                ${
                    canEdit &&
                    html`<button
                        class="button primary"
                        type="button"
                        disabled=${busy || !dirty || title.trim() === ""}
                        onClick=${save}
                    >
                        ${busy ? "Saving…" : "Save"}
                    </button>`
                }
            </div>
        </div>`;
    }

    const usePanel = typeof pocket.panel === "function";
    const target = usePanel ? { panel: "board" } : { page: "board" };

    pocket.style("style.css");

    if (usePanel) {
        pocket.panel({
            id: "board",
            title: "Kanban",
            iconPath: BOARD_PATH,
            component: BoardPage,
            wide: true,
        });
    } else {
        pocket.page({ id: "board", title: "Kanban", component: BoardPage });
    }

    pocket.sheet({ id: "task", title: "Card", component: TaskSheet, size: "form" });
    railButton = pocket.rail({
        id: "board",
        title: "Kanban",
        iconPath: BOARD_PATH,
        ...target,
    });
    syncRail();
    pocket.launcher({
        id: "board",
        label: "Kanban",
        iconPath: BOARD_PATH,
        keywords: ["kanban", "board", "tasks", "cards"],
        ...target,
    });
    // Session menu and message box buttons, so the board is one tap away in a session.
    pocket.menu({
        id: "board",
        label: "Kanban",
        iconPath: BOARD_PATH,
        group: "session",
        ...target,
    });

    if (!usePanel && typeof pocket.topbar === "function") {
        pocket.topbar({ id: "board", title: "Kanban", iconPath: BOARD_PATH, page: "board" });
    }

    if (typeof pocket.composerButton === "function") {
        pocket.composerButton({
            id: "board",
            title: "Kanban",
            iconPath: BOARD_PATH,
            ...target,
        });
    }
}
