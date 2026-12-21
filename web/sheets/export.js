// Exporting a conversation: Markdown for reading, HTML for a browser, JSON for tools and backup, or one ZIP bundle
// with all three and the transcript's images.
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
        hint: "Styled page that opens in any browser, images included.",
    },
    {
        format: "json",
        label: "JSON",
        hint: "Structured entries, authors, and image data for tools or backup.",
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
            JSON, and the ZIP bundle.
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
            <code>/export markdown</code>, <code>/export html</code>, <code>/export json</code>, or
            <code>/export zip</code> downloads one directly.
        </p>
    <//>`;
}
