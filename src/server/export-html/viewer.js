// The exported session page's controls: sidebar search, filters, resizing, toggles, copy links, image preview, and
// JSONL download. The transcript is rendered in the HTML; this script only changes what is shown.
(function () {
    "use strict";

    const body = document.body;
    const sidebar = document.getElementById("sidebar");
    const overlay = document.getElementById("sidebar-overlay");
    const hamburger = document.getElementById("hamburger");
    const resizer = document.getElementById("sidebar-resizer");
    const searchInput = document.getElementById("tree-search");
    const status = document.getElementById("tree-status");
    const modal = document.getElementById("image-modal");
    const modalImage = document.getElementById("modal-image");
    const nodes = Array.from(document.querySelectorAll(".tree-node"));
    const root = document.documentElement;

    let filterMode = "default";
    let searchQuery = "";
    let thinkingExpanded = true;
    let toolOutputsExpanded = false;
    let hiddenMessagesShown = false;

    function isMobileLayout() {
        return window.matchMedia("(max-width: 900px)").matches;
    }

    function openSidebar() {
        sidebar.classList.add("open");
        overlay.classList.add("open");

        if (hamburger) {
            hamburger.style.display = "none";
        }
    }

    function closeSidebar() {
        sidebar.classList.remove("open");
        overlay.classList.remove("open");

        if (hamburger) {
            hamburger.style.display = "";
        }
    }

    function filterTree() {
        const tokens = searchQuery.toLowerCase().split(/\s+/).filter(Boolean);
        let shown = 0;

        for (const node of nodes) {
            const data = node.dataset;
            let visible = true;

            if (data.hidden === "true") {
                visible = false;
            }

            if (visible && filterMode === "default" && data.quiet === "true") {
                visible = false;
            }

            if (
                visible &&
                filterMode === "no-tools" &&
                (data.tool === "true" || data.quiet === "true")
            ) {
                visible = false;
            }

            if (visible && filterMode === "user-only" && data.role !== "user") {
                visible = false;
            }

            if (visible && tokens.length > 0) {
                const haystack = data.search || "";

                visible = tokens.every((token) => haystack.includes(token));
            }

            node.hidden = !visible;

            if (visible) {
                shown++;
            }
        }

        if (status) {
            status.textContent = shown + " / " + nodes.length + " entries";
        }
    }

    function selectNode(node) {
        const targetId = node.dataset.target;

        if (!targetId) {
            return;
        }

        const target = document.getElementById(targetId);

        if (!target) {
            return;
        }

        for (const active of document.querySelectorAll(".tree-node.active")) {
            active.classList.remove("active");
        }

        node.classList.add("active");
        target.scrollIntoView({ block: "center", behavior: "smooth" });
        target.classList.add("highlight");
        setTimeout(() => target.classList.remove("highlight"), 2000);

        if (isMobileLayout()) {
            closeSidebar();
        }
    }

    function setThinkingExpanded(expanded) {
        thinkingExpanded = expanded;
        body.classList.toggle("hide-thinking", !expanded);

        const button = document.querySelector('[data-action="toggle-thinking"]');

        if (button) {
            button.setAttribute("aria-pressed", String(expanded));
        }
    }

    function setToolOutputsExpanded(expanded) {
        toolOutputsExpanded = expanded;

        for (const element of document.querySelectorAll(".expandable")) {
            element.classList.toggle("expanded", expanded);
        }

        const button = document.querySelector('[data-action="toggle-tools"]');

        if (button) {
            button.setAttribute("aria-pressed", String(expanded));
        }
    }

    function setHiddenMessagesVisible(visible) {
        hiddenMessagesShown = visible;
        body.classList.toggle("show-hidden-messages", visible);

        const button = document.querySelector('[data-action="toggle-hidden-messages"]');

        if (button) {
            button.setAttribute("aria-pressed", String(visible));
            button.textContent = visible ? "Hide hidden messages" : "Show hidden messages";
        }
    }

    async function copyText(text) {
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(text);

                return true;
            }
        } catch {
            // Clipboard API failed; use the fallback below.
        }

        try {
            const textarea = document.createElement("textarea");

            textarea.value = text;
            textarea.style.position = "fixed";
            textarea.style.opacity = "0";
            document.body.appendChild(textarea);
            textarea.select();
            const copied = document.execCommand("copy");

            document.body.removeChild(textarea);

            return copied;
        } catch {
            return false;
        }
    }

    function openImage(image) {
        if (!modal || !modalImage) {
            return;
        }

        modalImage.src = image.src;
        modalImage.alt = image.alt || "";
        modal.classList.add("open");
    }

    function downloadJsonl() {
        const holder = document.getElementById("session-jsonl");

        if (!holder) {
            return;
        }

        const binary = atob((holder.textContent || "").trim());
        const bytes = new Uint8Array(binary.length);

        for (let index = 0; index < binary.length; index++) {
            bytes[index] = binary.charCodeAt(index);
        }

        const text = new TextDecoder("utf-8").decode(bytes);
        const blob = new Blob([text], { type: "application/x-ndjson" });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");

        anchor.href = url;
        anchor.download = (holder.dataset.name || "session") + ".jsonl";
        document.body.appendChild(anchor);
        anchor.click();
        document.body.removeChild(anchor);
        URL.revokeObjectURL(url);
    }

    function focusTarget(targetId, highlight) {
        const target = document.getElementById(targetId);

        if (!target) {
            return;
        }

        for (const active of document.querySelectorAll(".tree-node.active")) {
            active.classList.remove("active");
        }

        const node = nodes.find((each) => each.dataset.target === targetId);

        if (node) {
            node.classList.add("active");
        }

        target.scrollIntoView({ block: "center" });

        if (highlight) {
            target.classList.add("highlight");
            setTimeout(() => target.classList.remove("highlight"), 2000);
        }
    }

    // Fit the sidebar to the viewport, and keep a dragged width across visits.
    const WIDTH_KEY = "pocket-export:sidebar-width";

    function clampSidebarWidth(width) {
        const minWidth = 240;
        const maxWidth = Math.max(minWidth, Math.min(840, window.innerWidth - 320));

        return Math.max(minWidth, Math.min(maxWidth, width));
    }

    function applySidebarWidth(width) {
        root.style.setProperty("--sidebar-width", Math.round(clampSidebarWidth(width)) + "px");
    }

    function saveSidebarWidth() {
        try {
            localStorage.setItem(
                WIDTH_KEY,
                String(Math.round(sidebar.getBoundingClientRect().width)),
            );
        } catch {
            // Storage may be unavailable (private browsing).
        }
    }

    try {
        const saved = localStorage.getItem(WIDTH_KEY);

        if (saved !== null) {
            const width = Number(saved);

            if (Number.isFinite(width)) {
                applySidebarWidth(width);
            }
        }
    } catch {
        // Ignore storage failures.
    }

    if (resizer && sidebar) {
        resizer.addEventListener("pointerdown", (event) => {
            if (isMobileLayout()) {
                return;
            }

            event.preventDefault();
            const startX = event.clientX;
            const startWidth = sidebar.getBoundingClientRect().width;

            body.classList.add("sidebar-resizing");
            resizer.setPointerCapture?.(event.pointerId);

            const onMove = (moveEvent) => {
                applySidebarWidth(startWidth + (moveEvent.clientX - startX));
            };

            const onUp = (upEvent) => {
                body.classList.remove("sidebar-resizing");
                resizer.releasePointerCapture?.(upEvent.pointerId);
                window.removeEventListener("pointermove", onMove);
                window.removeEventListener("pointerup", onUp);
                window.removeEventListener("pointercancel", onUp);
                saveSidebarWidth();
            };

            window.addEventListener("pointermove", onMove);
            window.addEventListener("pointerup", onUp);
            window.addEventListener("pointercancel", onUp);
        });

        resizer.addEventListener("dblclick", () => {
            if (isMobileLayout()) {
                return;
            }

            applySidebarWidth(360);
            saveSidebarWidth();
        });

        window.addEventListener("resize", () => {
            if (!isMobileLayout()) {
                applySidebarWidth(sidebar.getBoundingClientRect().width);
            }
        });
    }

    if (hamburger) {
        hamburger.addEventListener("click", openSidebar);
    }

    if (overlay) {
        overlay.addEventListener("click", closeSidebar);
    }

    const closeButton = document.getElementById("sidebar-close");

    if (closeButton) {
        closeButton.addEventListener("click", closeSidebar);
    }

    if (searchInput) {
        searchInput.addEventListener("input", () => {
            searchQuery = searchInput.value;
            filterTree();
        });
    }

    for (const button of document.querySelectorAll(".filter-btn")) {
        button.addEventListener("click", () => {
            for (const active of document.querySelectorAll(".filter-btn")) {
                active.classList.remove("active");
            }

            button.classList.add("active");
            filterMode = button.dataset.filter || "default";
            filterTree();
        });
    }

    for (const node of nodes) {
        node.addEventListener("click", () => selectNode(node));
        node.addEventListener("keydown", (event) => {
            if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                selectNode(node);
            }
        });
    }

    document.addEventListener("click", (event) => {
        const target = event.target instanceof Element ? event.target : null;

        if (target === null) {
            return;
        }

        const copy = target.closest(".copy-link-btn");

        if (copy) {
            const entryId = copy.dataset.entryId;
            const url = location.href.split("#")[0] + "#entry-" + entryId;
            const original = copy.innerHTML;

            void copyText(url).then((copied) => {
                if (!copied) {
                    return;
                }

                copy.innerHTML = "✓";
                copy.classList.add("copied");
                setTimeout(() => {
                    copy.innerHTML = original;
                    copy.classList.remove("copied");
                }, 1500);
            });

            return;
        }

        const image = target.closest("img.message-image, img.tool-image");

        if (image) {
            openImage(image);

            return;
        }

        const expandable = target.closest(".tool-output.expandable, .compaction.expandable");

        if (expandable && !target.closest("a") && String(window.getSelection()) === "") {
            expandable.classList.toggle("expanded");
        }
    });

    if (modal) {
        modal.addEventListener("click", () => modal.classList.remove("open"));
    }

    for (const button of document.querySelectorAll("[data-action]")) {
        const action = button.dataset.action;

        if (action === "toggle-thinking") {
            button.addEventListener("click", () => setThinkingExpanded(!thinkingExpanded));
        } else if (action === "toggle-tools") {
            button.addEventListener("click", () => setToolOutputsExpanded(!toolOutputsExpanded));
        } else if (action === "toggle-hidden-messages") {
            button.addEventListener("click", () => setHiddenMessagesVisible(!hiddenMessagesShown));
        } else if (action === "download-jsonl") {
            button.addEventListener("click", downloadJsonl);
        }
    }

    function isEditable(element) {
        if (!(element instanceof Element)) {
            return false;
        }

        const tag = element.tagName;

        return (
            tag === "INPUT" ||
            tag === "TEXTAREA" ||
            tag === "SELECT" ||
            tag === "BUTTON" ||
            element.isContentEditable ||
            element.closest?.('[contenteditable="true"]') !== null
        );
    }

    document.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
            if (modal && modal.classList.contains("open")) {
                modal.classList.remove("open");

                return;
            }

            if (searchInput && searchInput.value !== "") {
                searchInput.value = "";
                searchQuery = "";
                filterTree();
            }

            return;
        }

        if (event.ctrlKey || event.metaKey || event.altKey || isEditable(event.target)) {
            return;
        }

        const key = event.key.toLowerCase();

        if (key === "t") {
            event.preventDefault();
            setThinkingExpanded(!thinkingExpanded);
        } else if (key === "o") {
            event.preventDefault();
            setToolOutputsExpanded(!toolOutputsExpanded);
        } else if (key === "h") {
            event.preventDefault();
            setHiddenMessagesVisible(!hiddenMessagesShown);
        }
    });

    // Open a deep link (`#entry-12` or `?targetId=tool-call-c1`) after layout.
    const params = new URLSearchParams(window.location.search);
    const queryTarget = params.get("targetId");
    const hash = window.location.hash.startsWith("#")
        ? decodeURIComponent(window.location.hash.slice(1))
        : "";
    const initialTarget = queryTarget || hash;

    if (initialTarget !== "") {
        setTimeout(() => focusTarget(initialTarget, true), 0);
    }

    // Keep the sidebar status and filter state in sync.
    filterTree();

    if (thinkingExpanded === false) {
        setThinkingExpanded(false);
    }
})();
