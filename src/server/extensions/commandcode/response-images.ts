/**
 * Command Code's Provider API takes only PNG and JPEG inline images on the Responses wire: a WebP or GIF data URL is
 * answered with 400 `invalid_request_error` ("The provider rejected this request"), and because the image stays in a
 * conversation's history every later request fails too. Pi's read tool and uploads can send either format, so the
 * payload is repaired here before it goes out: unsupported images become JPEG with Photon, resized to the same limits
 * Pi's read tool uses, and the converted data URL is kept in memory so the same image costs one conversion per server
 * process.
 */
import { createHash } from "node:crypto";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";

/** Formats the Provider API accepts on the Responses wire; anything else is converted. */
const ACCEPTED = new Set(["image/png", "image/jpeg"]);

/** Limits for a converted image: the same dimensions and byte limit Pi's read tool uses. */
const LIMITS = { maxWidth: 2000, maxHeight: 2000, maxBytes: 4.5 * 1024 * 1024 };
/** The smallest byte budget a converted image gets, so a tiny icon is not shrunk below readability. */
const MIN_BYTES = 64 * 1024;

/** How many converted images are kept, and their total characters of base64. */
const KEPT = 64;
const KEPT_CHARS = 32 * 1024 * 1024;

let processor: Promise<ImageProcessor> | undefined;
const converted = new Map<string, string>();
let convertedChars = 0;

function imageProcessor(): Promise<ImageProcessor> {
    return (processor ??= createNodePhotonImages());
}

function remember(key: string, url: string): void {
    const previous = converted.get(key);

    if (previous !== undefined) {
        convertedChars -= previous.length;
    }

    converted.delete(key);
    converted.set(key, url);
    convertedChars += url.length;

    while (converted.size > KEPT || convertedChars > KEPT_CHARS) {
        const oldest = converted.entries().next().value;

        if (oldest === undefined) {
            break;
        }

        converted.delete(oldest[0]);
        convertedChars -= oldest[1].length;
    }
}

const DATA_IMAGE = /^data:(image\/[^;,]+);base64,(.*)$/s;

/**
 * `url`, as a format Command Code accepts: PNG and JPEG pass through, other base64 images become JPEG (or PNG when
 * Photon finds it smaller within the byte limit). An unreadable image stays as it was, for the provider to report.
 */
async function convertImageUrl(url: string): Promise<string> {
    const match = DATA_IMAGE.exec(url);

    if (match === null) {
        return url;
    }

    const mimeType = match[1]!.toLowerCase();

    if (ACCEPTED.has(mimeType)) {
        return url;
    }

    const source = match[2]!;
    const key = `${mimeType}:${createHash("sha256").update(source).digest("hex")}`;
    const known = converted.get(key);

    if (known !== undefined) {
        // Refresh it in the map's insertion order.
        remember(key, known);

        return known;
    }

    let prepared;

    try {
        const images = await imageProcessor();
        // Keep the converted image no larger than the source when it can be: a long conversation already carries
        // every image, and Command Code's request size limit is 32 MB (`request-images.ts` drops older ones).
        const maxBytes = Math.min(LIMITS.maxBytes, Math.max(MIN_BYTES, source.length));

        prepared = await images.prepare(Buffer.from(source, "base64"), "image/jpeg", {
            ...LIMITS,
            maxBytes,
        });
    } catch {
        prepared = undefined;
    }

    if (prepared === undefined) {
        return url;
    }

    const next = `data:${prepared.mimeType};base64,${prepared.data}`;

    remember(key, next);

    return next;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function rewrite(value: unknown): Promise<unknown> {
    if (Array.isArray(value)) {
        const items = await Promise.all(value.map((item) => rewrite(item)));

        return items.some((item, index) => item !== value[index]) ? items : value;
    }

    if (!isRecord(value)) {
        return value;
    }

    if (value.type === "input_image" && typeof value.image_url === "string") {
        const imageUrl = await convertImageUrl(value.image_url);

        return imageUrl === value.image_url ? value : { ...value, image_url: imageUrl };
    }

    const keys = Object.keys(value);
    const replaced = await Promise.all(
        keys.map(async (key) => {
            const item = value[key];

            return typeof item === "object" && item !== null ? rewrite(item) : item;
        }),
    );
    let next: Record<string, unknown> | undefined;

    for (let index = 0; index < keys.length; index++) {
        if (replaced[index] !== value[keys[index]!]) {
            next ??= { ...value };
            next[keys[index]!] = replaced[index];
        }
    }

    return next ?? value;
}

/**
 * The Responses request payload with every GIF, WebP, or other unsupported inline image replaced by a PNG or JPEG.
 * Returns the payload itself when nothing changed.
 */
export async function normalizeResponsesImages(payload: unknown): Promise<unknown> {
    if (!isRecord(payload) || !Array.isArray(payload.input)) {
        return payload;
    }

    const input = await rewrite(payload.input);

    return input === payload.input ? payload : { ...payload, input };
}
