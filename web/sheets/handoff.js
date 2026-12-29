// Starting a subagent on this session's work. The sheet holds what it should do, whether it gets a worktree, and
// whether the brief is a summary of the conversation. The subagent is an ordinary linked session
// (`linked-sessions.ts`), and its final answer comes back here. This session keeps its context and its run
// (`handoff.ts`).
import { useState } from "preact/hooks";
import { actions, attempt, closeSheet, notify, store } from "../store.js";
import { html, Sheet } from "../ui.js";

/** Start the subagent with these choices (`handoff.ts`). */
export const handOff = (id, choice) =>
    attempt(async () => {
        await actions.handoff(id, choice.note, choice.worktree, choice.summarize);
        notify("info", "Starting a subagent.");
    });

export function HandoffSheet({ id }) {
    const { view, conversationId } = store.state;
    const target = id ?? conversationId;
    const here = String(view.conversation?.id ?? "") === String(target);
    const [note, setNote] = useState("");
    const [worktree, setWorktree] = useState(false);
    const [summarize, setSummarize] = useState(true);
    const [busy, setBusy] = useState(false);
    const starting = Boolean(here && view.handoff);
    const ready = note.trim() !== "";

    const go = () => {
        if (busy || starting || !ready) {
            return;
        }

        setBusy(true);
        void handOff(target, { note, worktree, summarize }).finally(() => {
            setBusy(false);
            closeSheet();
        });
    };

    return html`<${Sheet} title="Start a subagent" onClose=${closeSheet}>
        <div class="field">
            <div class="label">What the subagent should do</div>
            <textarea
                rows="4"
                maxlength="4000"
                aria-label="What the subagent should do"
                value=${note}
                onInput=${(event) => setNote(event.currentTarget.value)}
            ></textarea>
        </div>
        <div class="handoff-options">
            <label class="check">
                <input
                    type="checkbox"
                    checked=${summarize}
                    onChange=${(event) => setSummarize(event.currentTarget.checked)}
                />
                Summarize this conversation first
            </label>
            <label class="check">
                <input
                    type="checkbox"
                    checked=${worktree}
                    onChange=${(event) => setWorktree(event.currentTarget.checked)}
                />
                Own git worktree
            </label>
        </div>
        <div class="sheet-actions">
            <button type="button" class="button" disabled=${busy} onClick=${closeSheet}>
                Cancel
            </button>
            <button type="button" class="button primary" disabled=${busy || starting || !ready} onClick=${go}>
                ${busy || starting ? "Starting…" : "Start it"}
            </button>
        </div>
    <//>`;
}
