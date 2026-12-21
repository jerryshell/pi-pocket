// Exporting a conversation: Markdown for reading, an interactive HTML viewer, JSON for tools and backup, a Pi session
// JSONL file, or one ZIP bundle with Markdown, HTML, JSON, and the transcript's images.
import { closeSheet, store } from "../store.js";
import { html, Sheet } from "../ui.js";

const FORMATS = [
    {
        format: "markdown",
        label: "Markdown",
        hint: "Readable transcript; tool calls fold. Best for sharing.",
    },
    {
        format: "html",
        label: "HTML page",
        hint: "Interactive viewer: sidebar, search, thinking and tool toggles, images.",
    },
    {
        format: "json",
        label: "JSON",
        hint: "Structured entries, authors, and image data for tools or backup.",
    },
    {
        format: "jsonl",
        label: "JSONL",
        hint: "Pi session format (JSON Lines) for Pi and compatible tools.",
    },
    {
        format: "zip",
        label: "ZIP bundle",
        hint: "Markdown, HTML, JSON, and the images together.",
    },
];

export function ExportSheet() {
    const conversation = store.state.view.conversation;

    if (!conversation) {
        return null;
    }

    return html`<${Sheet} title="Export conversation" onClose=${closeSheet} size="form">
        <p class="muted small">
            The whole history, including inherited messages and tool calls. Images are included in HTML,
            JSON, and the ZIP bundle. HTML opens with a sidebar, search, and toggles for thinking and tools.
        </p>
        <div class="sheet-list" data-section="export-formats">
            ${FORMATS.map(
                (each) => html`<a
                    class="list-item"
                    href=${`/api/c/${conversation.id}/export?format=${each.format}`}
                    download
                >
                    <span>${each.label}</span>
                    <span class="muted small">${each.hint}</span>
                </a>`,
            )}
        </div>
        <p class="muted small">
            <code>/export markdown</code>, <code>/export html</code>, <code>/export json</code>,
            <code>/export jsonl</code>, or <code>/export zip</code> downloads one directly.
        </p>
    <//>`;
}
