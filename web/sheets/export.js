// Exporting a conversation: Markdown for reading, an interactive HTML viewer, JSON for tools and backup, a Pi session
// JSONL file, or one ZIP bundle with Markdown, HTML, JSON, and the transcript's images.
import { closeSheet, store } from "../store.js";
import { html, Sheet } from "../ui.js";

const FORMATS = [
    { format: "markdown", label: "Markdown" },
    { format: "html", label: "HTML page" },
    { format: "json", label: "JSON" },
    { format: "jsonl", label: "JSONL" },
    { format: "zip", label: "ZIP bundle" },
];

export function ExportSheet() {
    const conversation = store.state.view.conversation;

    if (!conversation) {
        return null;
    }

    return html`<${Sheet} title="Export conversation" onClose=${closeSheet} size="form">
        <div class="sheet-list" data-section="export-formats">
            ${FORMATS.map(
                (each) => html`<a
                    class="list-item"
                    href=${`/api/c/${conversation.id}/export?format=${each.format}`}
                    download
                >
                    <span>${each.label}</span>
                </a>`,
            )}
        </div>
    <//>`;
}
