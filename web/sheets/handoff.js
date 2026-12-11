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
        notify(
            "info",
            choice.summarize === false
                ? "Starting a subagent with a brief written from this conversation."
                : "Starting a subagent. The brief is a summary of this conversation.",
        );
    });

export function HandoffSheet({ id }) {
    const { view, sessions, conversationId } = store.state;
    const target = id ?? conversationId;
    const here = String(view.conversation?.id ?? "") === String(target);
    const agent = here ? view.agent : undefined;
    const [note, setNote] = useState("");
    const [worktree, setWorktree] = useState(false);
    const [summarize, setSummarize] = useState(true);
    const [busy, setBusy] = useState(false);
    const model = agent?.model
        ? `${agent.model.provider}/${agent.model.modelId}`
        : "the session's model";
    const busyNow = here && view.live?.busy === true;
    const queued = here ? (view.inbox?.length ?? 0) + (view.held?.length ?? 0) : 0;
    const jobs = sessions?.find((each) => each.id === target)?.background ?? 0;
    const starting = Boolean(here && store.state.view.handoff);
    const ready = note.trim() !== "";

    const go = () => {
        if (busy || !ready) {
            return;
        }

        setBusy(true);
        void handOff(target, { note, worktree, summarize }).finally(() => {
            setBusy(false);
            closeSheet();
        });
    };

    return html`<${Sheet} title="Start a subagent" onClose=${closeSheet}>
        <p class="muted small">
            This session keeps its context and its run. The subagent answers here by itself.
        </p>
        <div class="field">
            <div class="label">What the subagent should do</div>
            <textarea
                rows="4"
                maxlength="4000"
                aria-label="What the subagent should do"
                placeholder="What to build, what to find out, and the paths and limits it needs."
                value=${note}
                onInput=${(event) => setNote(event.currentTarget.value)}
            ></textarea>
        </div>
        <div class="handoff-options">
            <label
                class="check"
                title="The brief is a summary of this conversation, read from the provider's cache. Without it the brief is written from the newest messages here, so nothing is paid for twice."
            >
                <input
                    type="checkbox"
                    checked=${summarize}
                    onChange=${(event) => setSummarize(event.currentTarget.checked)}
                />
                Summarize this conversation first
            </label>
            <label
                class="check"
                title="The subagent gets a branch of its own, apart from this folder"
            >
                <input
                    type="checkbox"
                    checked=${worktree}
                    onChange=${(event) => setWorktree(event.currentTarget.checked)}
                />
                Own git worktree
            </label>
        </div>
        ${
            (here || jobs > 0) &&
            html`<p class="muted small">
                ${here ? `The subagent runs on ${model}.` : ""}${busyNow ? " This session keeps working meanwhile." : ""}
                ${queued > 0 ? ` ${queued} queued ${queued === 1 ? "message stays" : "messages stay"} here.` : ""}
                ${jobs > 0 ? ` ${jobs} background ${jobs === 1 ? "job stays" : "jobs stay"} here.` : ""}
                ${starting ? " A subagent is already starting here." : ""}
            </p>`
        }
        <div class="sheet-actions">
            <button type="button" class="button" disabled=${busy} onClick=${closeSheet}>
                Cancel
            </button>
            <button type="button" class="button primary" disabled=${busy || !ready} onClick=${go}>
                ${busy ? "Starting…" : "Start it"}
            </button>
        </div>
    <//>`;
}
