// How messages that wait for Pi go in at its next pause or after its run: all together, or one at a time.
import { useEffect, useRef, useState } from "preact/hooks";
import { api, closeSheet, helloRevision, store } from "../store.js";
import { html, Sheet } from "../ui.js";

const MODES = [
    ["all", "All at once"],
    ["one-at-a-time", "One at a time"],
];

const modeOf = (value) => (value === "one-at-a-time" ? "one-at-a-time" : "all");

function ModeRow({ setting, label, description, value, disabled, onChoose }) {
    return html`<div class="setting-row" data-setting=${setting}>
        <div class="setting-text">
            <span>${label}</span>
            <span>${description}</span>
        </div>
        <div class="segmented" role="group" aria-label=${label}>
            ${MODES.map(
                ([mode, text]) => html`<button
                    type="button"
                    class=${value === mode ? "on" : ""}
                    aria-pressed=${value === mode}
                    disabled=${disabled}
                    onClick=${() => {
                        if (value !== mode) {
                            onChoose(mode);
                        }
                    }}
                >
                    ${text}
                </button>`,
            )}
        </div>
    </div>`;
}

export function QueueSheet() {
    const { server, me } = store.state;
    const owner = me?.role === "owner";
    const steering = modeOf(server?.steeringMode);
    const followUp = modeOf(server?.followUpMode);
    const [saving, setSaving] = useState(null);
    const [error, setError] = useState(null);
    const alive = useRef(true);

    useEffect(() => {
        alive.current = true;

        return () => {
            alive.current = false;
        };
    }, []);

    const save = async (key, value) => {
        if (!owner || saving !== null) {
            return;
        }

        const beforeHello = helloRevision();
        const streamId = store.state.streamId;

        setSaving(key);
        setError(null);

        try {
            await api("settings", { [key]: value });

            // Keep an accepted server hello authoritative; only fall back if none arrived on this stream during save.
            if (helloRevision() === beforeHello && store.state.streamId === streamId) {
                store.set((state) => ({
                    server: state.server ? { ...state.server, [key]: value } : state.server,
                }));
            }
        } catch (failure) {
            if (alive.current) {
                setError(failure?.message ?? "Could not save the queue setting.");
            }
        } finally {
            if (alive.current) {
                setSaving(null);
            }
        }
    };

    return html`<${Sheet} title="Queue" onClose=${closeSheet} size="form">
        <p class="muted small">
            ${"When messages wait for Pi, they can go in together at the next pause, or one at a time."}
        </p>
        <div class="sheet-list" data-section="queue-settings">
            <${ModeRow}
                setting="queue-follow-up-mode"
                label="Queued messages"
                description="Wait for the current run to end; one at a time sends the next after each answer."
                value=${followUp}
                disabled=${!owner || saving !== null}
                onChoose=${(mode) => void save("followUpMode", mode)}
            />
            <${ModeRow}
                setting="queue-steering-mode"
                label="Steered messages"
                description="Join the run at its next tool round; one at a time sends only the first at each pause."
                value=${steering}
                disabled=${!owner || saving !== null}
                onChoose=${(mode) => void save("steeringMode", mode)}
            />
        </div>
        ${saving && html`<p class="muted small" role="status">Saving…</p>`}
        ${error && html`<div class="error-box small" role="alert">${error}</div>`}
        <p class="muted small">
            ${"A choice here overrides Pi's settings.json. Without one, Pi's setting is used, or all at once."}
        </p>
    <//>`;
}
