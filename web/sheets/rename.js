// Renaming a session, with a title the session's own model writes from the conversation (`titles.ts`).
import { useEffect, useRef, useState } from "preact/hooks";
import { actions, attempt, closeSheet, store } from "../store.js";
import { html, Icon, Sheet, Spinner } from "../ui.js";

export function RenameSheet({ id, initial = "" }) {
    const [value, setValue] = useState(initial);
    const [busy, setBusy] = useState(false);
    const [generating, setGenerating] = useState(false);
    const field = useRef(null);
    const alive = useRef(true);

    useEffect(() => {
        alive.current = true;

        const element = field.current;

        element?.focus({ preventScroll: true });

        if (typeof element?.select === "function") {
            element.select();
        }

        return () => {
            alive.current = false;
        };
    }, []);

    const locked = busy || generating;
    const empty = value.trim() === "";

    const save = () => {
        if (locked || empty) {
            return;
        }

        const opened = store.state.sheet;

        setBusy(true);

        return attempt(async () => {
            try {
                await actions.updateSession(id, { title: value });

                if (store.state.sheet === opened) {
                    closeSheet();
                }
            } finally {
                if (alive.current) {
                    setBusy(false);
                }
            }
        });
    };

    const generate = () => {
        if (locked) {
            return;
        }

        setGenerating(true);

        void attempt(async () => {
            try {
                const { title } = await actions.generateTitle(id);

                if (alive.current && typeof title === "string") {
                    setValue(title);
                    field.current?.focus({ preventScroll: true });
                }
            } finally {
                if (alive.current) {
                    setGenerating(false);
                }
            }
        });
    };

    return html`<${Sheet} title="Rename" onClose=${closeSheet} size="small">
        <div class="field">
            <div class="label">Session title</div>
            <input
                ref=${field}
                aria-label="Session title"
                value=${value}
                readonly=${locked}
                onInput=${(event) => setValue(event.currentTarget.value)}
                onKeyDown=${(event) => {
                    if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229) {
                        save();
                    }
                }}
            />
        </div>
        <button type="button" class="button ghost wide" disabled=${locked} onClick=${generate}>
            ${
                generating
                    ? html`<${Spinner} hidden=${true} /> Generating…`
                    : html`<${Icon} name="sparkle" size=${16} /> Generate with AI`
            }
        </button>
        <div class="sheet-actions dialog-bar">
            <button type="button" class="button" disabled=${busy} onClick=${closeSheet}>
                Cancel
            </button>
            <button type="button" class="button primary" disabled=${locked || empty} onClick=${save}>
                ${busy ? "Saving…" : "Save"}
            </button>
        </div>
    <//>`;
}
