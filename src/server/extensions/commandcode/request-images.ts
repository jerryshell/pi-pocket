/**
 * Command Code refuses any request whose JSON body is over 32 MiB (`413 request_too_large`). A conversation
 * resends every inline image in its history as base64, so enough images add up past that limit even when each
 * image is small. Before a request goes out, the oldest inline images are replaced with a short text note until
 * the serialized body fits under a budget below the limit; newer images stay. The same walk covers the Provider
 * API wires (Responses, Chat Completions, Anthropic Messages) and the `/alpha/generate` fallback body.
 */
import { Buffer } from "node:buffer";

/** Command Code's limit for one request body. */
export const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
/** What a request is kept under: room below Command Code's limit for its own handling. */
export const REQUEST_BUDGET_BYTES = MAX_REQUEST_BYTES - 2 * 1024 * 1024;
/** What an image that had to go becomes in the history the model reads. */
export const OMITTED_IMAGE_TEXT =
    "[Earlier image omitted to keep the request under Command Code's 32 MB limit]";

type ImageSite = {
    node: Record<string, unknown>;
    replacement: Record<string, unknown>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDataUrl(value: unknown): value is string {
    return typeof value === "string" && /^data:image\/[^;,]+;base64,/i.test(value);
}

function textBlock(node: Record<string, unknown>): Record<string, unknown> {
    return {
        type: "text",
        text: OMITTED_IMAGE_TEXT,
        ...(node.cache_control === undefined ? {} : { cache_control: node.cache_control }),
    };
}

function imageSite(value: Record<string, unknown>): ImageSite | undefined {
    if (value.type === "input_image" && isDataUrl(value.image_url)) {
        return { node: value, replacement: { type: "input_text", text: OMITTED_IMAGE_TEXT } };
    }

    if (value.type === "image_url") {
        const imageUrl = value.image_url;
        const url = isRecord(imageUrl) ? imageUrl.url : imageUrl;

        if (isDataUrl(url)) {
            return { node: value, replacement: textBlock(value) };
        }

        return undefined;
    }

    if (value.type !== "image") {
        return undefined;
    }

    const source = value.source;

    if (isRecord(source) && source.type === "base64" && typeof source.data === "string") {
        return { node: value, replacement: textBlock(value) };
    }

    // `/alpha/generate` writes a user image as `{ type: "image", image: "data:…", mimeType }`.
    if (isDataUrl(value.image)) {
        return { node: value, replacement: textBlock(value) };
    }

    return undefined;
}

function collectImages(value: unknown, sites: ImageSite[]): void {
    if (Array.isArray(value)) {
        for (const item of value) {
            collectImages(item, sites);
        }

        return;
    }

    if (!isRecord(value)) {
        return;
    }

    const site = imageSite(value);

    if (site !== undefined) {
        sites.push(site);

        return;
    }

    for (const item of Object.values(value)) {
        collectImages(item, sites);
    }
}

function encodedSize(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
}

function applyReplacements(
    value: unknown,
    replacements: ReadonlyMap<object, Record<string, unknown>>,
): unknown {
    if (Array.isArray(value)) {
        let changed = false;
        const next = value.map((item) => {
            if (typeof item !== "object" || item === null) {
                return item;
            }

            const replacement = replacements.get(item);

            if (replacement !== undefined) {
                changed = true;

                return replacement;
            }

            const child = applyReplacements(item, replacements);

            if (child !== item) {
                changed = true;
            }

            return child;
        });

        return changed ? next : value;
    }

    if (!isRecord(value)) {
        return value;
    }

    const replacement = replacements.get(value);

    if (replacement !== undefined) {
        return replacement;
    }

    let next: Record<string, unknown> | undefined;

    for (const [key, item] of Object.entries(value)) {
        if (typeof item !== "object" || item === null) {
            continue;
        }

        const child = applyReplacements(item, replacements);

        if (child !== item) {
            next ??= { ...value };
            next[key] = child;
        }
    }

    return next ?? value;
}

/**
 * `payload` with its oldest inline images replaced by text notes when its serialized body is over `budgetBytes`.
 * Returns `payload` itself when it already fits or holds no inline image.
 */
export function fitImagesToRequest(payload: unknown, budgetBytes = REQUEST_BUDGET_BYTES): unknown {
    const sites: ImageSite[] = [];

    collectImages(payload, sites);

    if (sites.length === 0) {
        return payload;
    }

    let remaining = encodedSize(payload);

    if (remaining <= budgetBytes) {
        return payload;
    }

    const replacements = new Map<object, Record<string, unknown>>();

    for (const site of sites) {
        if (remaining <= budgetBytes) {
            break;
        }

        const saved = encodedSize(site.node) - encodedSize(site.replacement);

        replacements.set(site.node, site.replacement);
        remaining -= Math.max(0, saved);
    }

    return replacements.size === 0 ? payload : applyReplacements(payload, replacements);
}
