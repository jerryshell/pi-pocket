// The Command Code provider's Responses image repair: the Provider API takes only PNG and JPEG inline images, so
// GIF and WebP are converted to JPEG before sending, including images already in a conversation's history.
import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeResponsesImages } from "../src/server/extensions/commandcode/response-images.ts";

const WEBP = "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";
const GIF = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const PNG =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

const dataUrl = (mime: string, data: string) => `data:${mime};base64,${data}`;

function payload(input: unknown): Record<string, unknown> {
    return { model: "deepseek/deepseek-v4.1-flash", input, stream: true };
}

function imageUrls(value: unknown): string[] {
    if (Array.isArray(value)) {
        return value.flatMap(imageUrls);
    }

    if (value === null || typeof value !== "object") {
        return [];
    }

    const record = value as Record<string, unknown>;
    const here =
        record.type === "input_image" && typeof record.image_url === "string"
            ? [record.image_url]
            : [];

    return [...here, ...Object.values(record).flatMap(imageUrls)];
}

test("GIF and WebP become PNG or JPEG, and PNG, JPEG, and other addresses stay unchanged", async () => {
    const body = payload([
        {
            type: "message",
            role: "user",
            content: [
                { type: "input_text", text: "look" },
                { type: "input_image", image_url: dataUrl("image/webp", WEBP) },
                { type: "input_image", image_url: dataUrl("image/gif", GIF) },
                { type: "input_image", image_url: dataUrl("image/png", PNG) },
                { type: "input_image", image_url: "https://example.test/image.webp" },
            ],
        },
    ]);
    const repaired = (await normalizeResponsesImages(body)) as ReturnType<typeof payload>;
    const urls = imageUrls(repaired);

    assert.equal(urls.length, 4);
    assert.match(urls[0]!, /^data:image\/jpeg;base64,/);
    assert.match(urls[1]!, /^data:image\/(?:jpeg|png);base64,/);
    assert.equal(urls[2], dataUrl("image/png", PNG));
    assert.equal(urls[3], "https://example.test/image.webp");

    const converted = await normalizeResponsesImages(repaired);

    assert.deepEqual(
        imageUrls(converted),
        urls,
        "a second pass changes nothing and the converted image is kept",
    );
});

test("tool results in a Responses input are converted too", async () => {
    const body = payload([
        {
            type: "function_call_output",
            call_id: "call_1",
            output: [
                { type: "input_text", text: "image" },
                { type: "input_image", image_url: dataUrl("image/webp", WEBP) },
            ],
        },
    ]);
    const repaired = (await normalizeResponsesImages(body)) as ReturnType<typeof payload>;
    const urls = imageUrls(repaired);

    assert.equal(urls.length, 1);
    assert.match(urls[0]!, /^data:image\/jpeg;base64,/);
});

test("a payload with nothing to convert, or not a Responses payload, passes through", async () => {
    const clean = payload([
        {
            type: "message",
            role: "user",
            content: [{ type: "input_image", image_url: dataUrl("image/png", PNG) }],
        },
    ]);

    assert.equal(await normalizeResponsesImages(clean), clean);
    assert.equal(await normalizeResponsesImages("not a payload"), "not a payload");
    assert.equal(await normalizeResponsesImages(null), null);
});
