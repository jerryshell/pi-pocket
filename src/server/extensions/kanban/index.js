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
/** A pointer must move this far before a card drags, and touch must hold still this long first so the column scrolls. */
const DRAG_PX = 6;
const LONG_PRESS_MS = 300;
const SCROLL_EDGE = 28;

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
    /** The card drag that is showing (its id and drop slot), the pointer gesture that drives it, and its click guard. */
    let drag = null;
    let gesture = null;
    let suppressClick = false;
    let suppressTimer = 0;

    function redraw() {
        for (const listener of [...listeners]) {
            listener();
        }
    }

    function changed() {
        syncRail();
        redraw();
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

    function armSuppressClick() {
        suppressClick = true;
        clearTimeout(suppressTimer);
        suppressTimer = setTimeout(() => {
            suppressClick = false;
        }, 300);
    }

    function swallowClick(event) {
        if (!suppressClick) {
            return false;
        }

        suppressClick = false;
        clearTimeout(suppressTimer);
        event?.preventDefault?.();
        event?.stopPropagation?.();

        return true;
    }

    /** The column and insertion index under a pointer, among the cards that are not the dragged one. */
    function targetAt(clientX, clientY, ignoreId) {
        const columns = [...document.querySelectorAll(".kanban-page .kanban-col")].filter(
            (each) => {
                const rect = each.getBoundingClientRect();

                return rect.width > 0 && rect.height > 0;
            },
        );

        if (columns.length === 0) {
            return null;
        }

        let best = null;
        let bestScore = Infinity;

        for (const each of columns) {
            const rect = each.getBoundingClientRect();
            const dx =
                clientX < rect.left
                    ? rect.left - clientX
                    : clientX > rect.right
                      ? clientX - rect.right
                      : 0;
            const dy =
                clientY < rect.top
                    ? rect.top - clientY
                    : clientY > rect.bottom
                      ? clientY - rect.bottom
                      : 0;
            const cx = (rect.left + rect.right) / 2;
            const cy = (rect.top + rect.bottom) / 2;
            const score = dx * 10000 + dy * 100 + Math.hypot(clientX - cx, clientY - cy) * 0.001;

            if (score < bestScore) {
                bestScore = score;
                best = each;
            }
        }

        if (best === null) {
            return null;
        }

        const column = best.dataset.column;

        if (typeof column !== "string" || !COLUMNS.includes(column)) {
            return null;
        }

        const list = best.querySelector(".kanban-cards");

        if (list === null) {
            return { column, index: 0 };
        }

        let index = 0;

        for (const child of list.children) {
            if (!child.classList.contains("kanban-card") || child.dataset.card === ignoreId) {
                continue;
            }

            const rect = child.getBoundingClientRect();

            if (clientY > rect.top + rect.height / 2) {
                index += 1;
            } else {
                break;
            }
        }

        return { column, index };
    }

    function placeGhost(current, clientX, clientY) {
        if (current.ghost === null) {
            return;
        }

        const x = clientX - current.grabX;
        const y = clientY - current.grabY;

        current.ghost.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    }

    function showTarget(current, clientX, clientY) {
        if (drag === null) {
            return;
        }

        const target = targetAt(clientX, clientY, current.cardId);

        if (
            target !== null &&
            (target.column !== drag.targetColumn || target.index !== drag.targetIndex)
        ) {
            drag = { ...drag, targetColumn: target.column, targetIndex: target.index };
            redraw();
        }
    }

    function updatePointer(current, clientX, clientY) {
        current.lastX = clientX;
        current.lastY = clientY;
        placeGhost(current, clientX, clientY);
        showTarget(current, clientX, clientY);
    }

    function autoScroll() {
        const current = gesture;

        if (current === null || !current.active || drag === null) {
            return;
        }

        const column = document.querySelector(`.kanban-col[data-column="${drag.targetColumn}"]`);
        const list = column?.querySelector(".kanban-cards") ?? null;

        if (list !== null) {
            const rect = list.getBoundingClientRect();
            const insideX = current.lastX >= rect.left - 16 && current.lastX <= rect.right + 16;
            let delta = 0;

            if (
                insideX &&
                current.lastY >= rect.top - 24 &&
                current.lastY < rect.top + SCROLL_EDGE
            ) {
                delta = -Math.min(12, Math.max(2, (rect.top + SCROLL_EDGE - current.lastY) / 2));
            } else if (
                insideX &&
                current.lastY > rect.bottom - SCROLL_EDGE &&
                current.lastY <= rect.bottom + 24
            ) {
                delta = Math.min(
                    12,
                    Math.max(2, (current.lastY - (rect.bottom - SCROLL_EDGE)) / 2),
                );
            }

            if (delta !== 0) {
                const before = list.scrollTop;
                const max = Math.max(0, list.scrollHeight - list.clientHeight);

                list.scrollTop = Math.max(0, Math.min(max, before + delta));

                if (list.scrollTop !== before) {
                    showTarget(current, current.lastX, current.lastY);
                }
            }
        }

        current.frame = requestAnimationFrame(autoScroll);
    }

    function activateGesture(current, event) {
        if (gesture !== current || current.active) {
            return;
        }

        if (!current.el.isConnected) {
            finishGesture(current, null);

            return;
        }

        if (event !== null && event !== undefined) {
            current.lastX = event.clientX;
            current.lastY = event.clientY;
        }

        current.active = true;

        if (current.timer !== 0) {
            clearTimeout(current.timer);
            current.timer = 0;
        }

        const rect = current.rect;
        const ghost = current.el.cloneNode(true);

        ghost.classList.add("kanban-drag-ghost", `kanban-${current.column}`);
        ghost.removeAttribute("title");
        ghost.removeAttribute("data-card");
        ghost.setAttribute("aria-hidden", "true");
        ghost.setAttribute("tabindex", "-1");
        ghost.style.width = `${rect.width}px`;
        ghost.style.height = `${rect.height}px`;
        document.body.appendChild(ghost);
        current.ghost = ghost;
        document.body.classList.add("kanban-dragging");

        if (current.surface !== null && typeof current.surface.setPointerCapture === "function") {
            try {
                current.surface.setPointerCapture(current.pointerId);
            } catch {
                // A synthetic pointer has no capture.
            }
        }

        drag = {
            id: current.cardId,
            fromColumn: current.column,
            fromIndex: current.index,
            targetColumn: current.column,
            targetIndex: current.index,
            width: rect.width,
            height: rect.height,
        };
        placeGhost(current, current.lastX, current.lastY);

        const target = targetAt(current.lastX, current.lastY, current.cardId);

        if (target !== null) {
            drag = { ...drag, targetColumn: target.column, targetIndex: target.index };
        }

        redraw();
        current.frame = requestAnimationFrame(autoScroll);
    }

    function finishGesture(current, result) {
        if (gesture !== current) {
            return;
        }

        if (current.timer !== 0) {
            clearTimeout(current.timer);
            current.timer = 0;
        }

        if (current.frame !== 0) {
            cancelAnimationFrame(current.frame);
            current.frame = 0;
        }

        window.removeEventListener("pointermove", current.onMove);
        window.removeEventListener("pointerup", current.onUp);
        window.removeEventListener("pointercancel", current.onCancel);
        window.removeEventListener("blur", current.onBlur);
        window.removeEventListener("keydown", current.onKey);

        if (current.touch) {
            window.removeEventListener("touchmove", current.onTouchMove);
            window.removeEventListener("contextmenu", current.onMenu);
        }

        if (
            current.surface !== null &&
            typeof current.surface.releasePointerCapture === "function"
        ) {
            try {
                if (
                    typeof current.surface.hasPointerCapture !== "function" ||
                    current.surface.hasPointerCapture(current.pointerId)
                ) {
                    current.surface.releasePointerCapture(current.pointerId);
                }
            } catch {
                // The pointer ended before its capture did.
            }
        }

        if (current.ghost !== null) {
            current.ghost.remove();
            current.ghost = null;
        }

        document.body.classList.remove("kanban-dragging");
        const active = current.active;

        gesture = null;

        if (active) {
            drag = null;
            redraw();

            if (result !== null) {
                void commitDrop(result);
            }
        }
    }

    function pressCard(event, card, column, at) {
        if (event.button !== 0 || gesture !== null || session === null) {
            return;
        }

        const el = event.currentTarget;
        const rect = el.getBoundingClientRect();

        if (rect.width === 0 || rect.height === 0) {
            return;
        }

        suppressClick = false;
        clearTimeout(suppressTimer);

        const current = {
            pointerId: event.pointerId,
            touch: event.pointerType === "touch",
            cardId: card.id,
            column,
            index: at,
            el,
            rect,
            startX: event.clientX,
            startY: event.clientY,
            lastX: event.clientX,
            lastY: event.clientY,
            grabX: event.clientX - rect.left,
            grabY: event.clientY - rect.top,
            active: false,
            ghost: null,
            frame: 0,
            timer: 0,
            surface: el.closest(".kanban-page"),
            onMove: null,
            onUp: null,
            onCancel: null,
            onBlur: null,
            onKey: null,
            onTouchMove: null,
            onMenu: null,
        };

        const onMove = (moveEvent) => {
            if (gesture !== current) {
                return;
            }

            if (moveEvent.pointerId !== undefined && moveEvent.pointerId !== current.pointerId) {
                return;
            }

            if (!current.active) {
                const dx = moveEvent.clientX - current.startX;
                const dy = moveEvent.clientY - current.startY;

                if (Math.hypot(dx, dy) <= DRAG_PX) {
                    return;
                }

                if (current.touch) {
                    finishGesture(current, null);
                    armSuppressClick();

                    return;
                }

                activateGesture(current, moveEvent);

                return;
            }

            moveEvent.preventDefault?.();
            updatePointer(current, moveEvent.clientX, moveEvent.clientY);
        };

        const onUp = (upEvent) => {
            if (gesture !== current) {
                return;
            }

            if (upEvent.pointerId !== undefined && upEvent.pointerId !== current.pointerId) {
                return;
            }

            if (!current.active) {
                finishGesture(current, null);

                return;
            }

            upEvent.preventDefault?.();
            updatePointer(current, upEvent.clientX, upEvent.clientY);

            const result =
                drag === null
                    ? null
                    : { id: current.cardId, column: drag.targetColumn, index: drag.targetIndex };

            finishGesture(current, result);
            armSuppressClick();
        };

        const onCancel = (cancelEvent) => {
            if (gesture !== current) {
                return;
            }

            if (
                cancelEvent.pointerId !== undefined &&
                cancelEvent.pointerId !== current.pointerId
            ) {
                return;
            }

            const active = current.active;

            finishGesture(current, null);

            if (active) {
                armSuppressClick();
            }
        };

        const onBlur = () => {
            if (gesture === current) {
                const active = current.active;

                finishGesture(current, null);

                if (active) {
                    armSuppressClick();
                }
            }
        };

        const onKey = (keyEvent) => {
            if (gesture !== current || keyEvent.key !== "Escape" || keyEvent.isComposing) {
                return;
            }

            keyEvent.preventDefault();
            const active = current.active;

            finishGesture(current, null);

            if (active) {
                armSuppressClick();
            }
        };

        const onTouchMove = (touchEvent) => {
            if (gesture === current && current.active) {
                touchEvent.preventDefault();
            }
        };

        const onMenu = (menuEvent) => {
            if (gesture === current) {
                menuEvent.preventDefault();
            }
        };

        current.onMove = onMove;
        current.onUp = onUp;
        current.onCancel = onCancel;
        current.onBlur = onBlur;
        current.onKey = onKey;
        current.onTouchMove = onTouchMove;
        current.onMenu = onMenu;
        gesture = current;
        window.addEventListener("pointermove", onMove, { passive: false });
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onCancel);
        window.addEventListener("blur", onBlur);
        window.addEventListener("keydown", onKey);

        if (current.touch) {
            window.addEventListener("touchmove", onTouchMove, { passive: false });
            window.addEventListener("contextmenu", onMenu);
            current.timer = setTimeout(() => {
                current.timer = 0;

                if (gesture === current && !current.active) {
                    activateGesture(current, null);
                }
            }, LONG_PRESS_MS);
        }
    }

    async function commitDrop({ id, column, index }) {
        if (session === null) {
            return;
        }

        const found = cardIn(id);

        if (found === null) {
            return;
        }

        if (found.column === column && found.at === index) {
            return;
        }

        const others = board[column].filter((card) => card.id !== id);
        const at = Math.max(0, Math.min(index, others.length));
        const position =
            at === 0 ? "top" : at >= others.length ? "bottom" : { before: others[at].id };
        const next = emptyBoard();

        for (const each of COLUMNS) {
            next[each] = board[each].filter((card) => card.id !== id);
        }

        const previous = board;

        next[column].splice(at, 0, { ...found.card, column });
        board = next;
        changed();

        try {
            await moveCard(id, found.column === column ? undefined : column, position);
        } catch (failure) {
            board = previous;
            changed();
            pocket.notify("warning", `Kanban: ${failure?.message ?? "Could not move the card"}`);
            await load().catch(() => {});
        }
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

        if (gesture !== null) {
            finishGesture(gesture, null);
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
    pocket.onDispose(() => {
        if (gesture !== null) {
            finishGesture(gesture, null);
        }
    });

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

    function CardRow({ card, column, at, canEdit }) {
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
            onPointerDown=${canEdit ? (event) => pressCard(event, card, column, at) : undefined}
            onClick=${(event) => {
                if (swallowClick(event)) {
                    return;
                }

                pocket.openSheet("task", { id: card.id });
            }}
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
        const shown = drag === null ? cards : cards.filter((card) => card.id !== drag.id);
        const dropAt = drag !== null && drag.targetColumn === column ? drag.targetIndex : -1;
        const rows = [];

        shown.forEach((card, at) => {
            if (at === dropAt) {
                rows.push(
                    html`<div
                        key=${`drop-${column}`}
                        class="kanban-drop-slot"
                        style=${`height:${drag.height}px`}
                        aria-hidden="true"
                    ></div>`,
                );
            }

            rows.push(
                html`<${CardRow}
                    key=${card.id}
                    card=${card}
                    column=${column}
                    at=${at}
                    canEdit=${canEdit}
                />`,
            );
        });

        if (dropAt >= shown.length && dropAt >= 0) {
            rows.push(
                html`<div
                    key=${`drop-${column}`}
                    class="kanban-drop-slot"
                    style=${`height:${drag.height}px`}
                    aria-hidden="true"
                ></div>`,
            );
        }

        return html`<section
            class=${`kanban-col kanban-${column}`}
            data-column=${column}
            aria-label=${LABELS[column]}
        >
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
            <div class="kanban-cards">${rows}</div>
        </section>`;
    }

    function BoardPage() {
        useBoard();
        const [active, setActive] = useState("inbox");

        useEffect(() => {
            return () => {
                if (gesture !== null) {
                    finishGesture(gesture, null);
                }
            };
        }, []);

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
