// Handing a session's task to a background worker: the note its brief carries, a worktree, and whether this context
// starts fresh. The worker is an ordinary linked session (`linked-sessions.ts`), whose final answer comes back here.
import { useState } from "preact/hooks";
import { actions, attempt, closeSheet, notify, store } from "../store.js";
import { html, Sheet } from "../ui.js";

/** Hand the task over with these choices, and say what is under way (`handoff.ts`). */
export const handOff = (id, choice) =>
    attempt(async () => {
        await actions.handoff(id, choice.note, choice.worktree, choice.keep);
        notify(
            "info",
            choice.keep
                ? "A worker is starting with a brief of this task."
                : "Handing off: the worker takes the brief, and this context starts fresh.",
        );
    });

export function HandoffSheet({ id }) {
    const { view, sessions, conversationId } = store.state;
    const target = id ?? conversationId;
    const here = String(view.conversation?.id ?? "") === String(target);
    const agent = here ? view.agent : undefined;
    const [note, setNote] = useState("");
    const [worktree, setWorktree] = useState(false);
    const [keep, setKeep] = useState(false);
    const [busy, setBusy] = useState(false);
    const model = agent?.model
        ? `${agent.model.provider}/${agent.model.modelId}`
        : "the session's model";
    const busyNow = here && view.live?.busy === true;
    const queued = here ? (view.inbox?.length ?? 0) + (view.held?.length ?? 0) : 0;
    const jobs = sessions?.find((each) => each.id === target)?.background ?? 0;

    const running = Boolean(here && store.state.view.handoff);

    const go = () => {
        if (busy || running) {
            return;
        }

        setBusy(true);
        void handOff(target, { note, worktree, keep }).finally(() => {
            setBusy(false);
            closeSheet();
        });
    };

    return html`<${Sheet} title="Hand off this task" onClose=${closeSheet}>
        <p class="muted small">
            This session keeps its history. Pi starts a new context here, and a worker carries the task on in a
            session of its own. Its final answer comes back here by itself.
        </p>
        <div class="field">
            <div class="label">What the worker should know</div>
            <textarea
                rows="4"
                maxlength="4000"
                aria-label="What the worker should know"
                placeholder="Optional: what is next, anything not to touch, how to check the work."
                value=${note}
                onInput=${(event) => setNote(event.currentTarget.value)}
            ></textarea>
        </div>
        <div class="handoff-options">
            <label
                class="check"
                title="The worker gets a branch of its own, apart from this folder"
            >
                <input
                    type="checkbox"
                    checked=${worktree}
                    onChange=${(event) => setWorktree(event.currentTarget.checked)}
                />
                Own git worktree
            </label>
            <label class="check" title="Start the worker and keep this context: the run stops, and Pi still has the task here">
                <input
                    type="checkbox"
                    checked=${keep}
                    onChange=${(event) => setKeep(event.currentTarget.checked)}
                />
                Keep this context
            </label>
        </div>
        ${
            (here || jobs > 0) &&
            html`<p class="muted small">
                ${here ? `The worker runs on ${model}.` : ""}${busyNow ? " The run stops first." : ""}
                ${queued > 0 ? ` ${queued} queued ${queued === 1 ? "message stays" : "messages stay"} here.` : ""}
                ${jobs > 0 ? ` ${jobs} background ${jobs === 1 ? "job stays" : "jobs stay"} here.` : ""}
            </p>`
        }
        <div class="sheet-actions">
            <button type="button" class="button" disabled=${busy} onClick=${closeSheet}>
                Cancel
            </button>
            <button
                type="button"
                class="button primary"
                disabled=${busy || running}
                onClick=${go}
            >
                ${busy || running ? "Handing off…" : "Hand off"}
            </button>
        </div>
    <//>`;
}
