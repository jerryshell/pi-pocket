// The Command Code request-size cap (`commandcode/request-images.ts`): `413 request_too_large` when resending
// base64 images in history crosses the 32 MiB body limit, so the oldest inline images are dropped first.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
    fitImagesToRequest,
    OMITTED_IMAGE_TEXT,
} from "../src/server/extensions/commandcode/request-images.ts";

const dataUrl = (fill: string, repeat = 200) => `data:image/png;base64,${fill.repeat(repeat)}`;

function size(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function imageUrls(value: unknown): string[] {
    if (Array.isArray(value)) {
        return value.flatMap(imageUrls);
    }

    if (value === null || typeof value !== "object") {
        return [];
    }

    const record = value as Record<string, unknown>;
    const here: string[] = [];

    if (record.type === "input_image" && typeof record.image_url === "string") {
        here.push(record.image_url);
    }

    if (record.type === "image_url" && typeof record.image_url === "object") {
        const url = (record.image_url as { url?: unknown }).url;

        if (typeof url === "string") {
            here.push(url);
        }
    }

    if (record.type === "image" && typeof record.image === "string") {
        here.push(record.image);
    }

    if (record.type === "image" && typeof record.source === "object") {
        const source = record.source as { data?: unknown };

        if (typeof source.data === "string") {
            here.push(source.data);
        }
    }

    return [...here, ...Object.values(record).flatMap(imageUrls)];
}

test("a payload that fits, or has no inline image, passes through unchanged", () => {
    const body = {
        model: "deepseek/deepseek-v4.1-flash",
        input: [
            {
                role: "user",
                content: [
                    { type: "input_text", text: "look" },
                    { type: "input_image", image_url: dataUrl("A", 20) },
                ],
            },
        ],
    };

    assert.equal(fitImagesToRequest(body), body, "under the default 30 MiB budget");
    assert.equal(fitImagesToRequest(body, size(body) + 1), body, "under the given budget");

    const remote = {
        input: [
            {
                role: "user",
                content: [{ type: "input_image", image_url: "https://example.test/image.png" }],
            },
        ],
    };

    assert.equal(
        fitImagesToRequest(remote, 1),
        remote,
        "remote image URLs take no request bytes, so they are not dropped",
    );
    assert.equal(fitImagesToRequest("not a payload", 1), "not a payload");
    assert.equal(fitImagesToRequest(null, 1), null);
});

test("Responses input and tool-result items lose their oldest inline images first", async () => {
    const oldImage = { type: "input_image", image_url: dataUrl("A") };
    const toolImage = { type: "input_image", image_url: dataUrl("B") };
    const newImage = { type: "input_image", image_url: dataUrl("C") };
    const body = {
        model: "deepseek/deepseek-v4.1-flash",
        input: [
            {
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: "old" }, oldImage],
            },
            {
                type: "function_call_output",
                call_id: "call_1",
                output: [{ type: "input_text", text: "tool" }, toolImage],
            },
            {
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: "new" }, newImage],
            },
        ],
    };
    const before = structuredClone(body);
    // Just below the full size: dropping the first image is enough to fit.
    const fitted = fitImagesToRequest(body, size(body) - 10) as typeof body;

    assert.deepEqual(body, before, "the caller's payload is not mutated");
    assert.deepEqual(fitted.input[0]!.content![1], {
        type: "input_text",
        text: OMITTED_IMAGE_TEXT,
    });
    assert.equal(
        fitted.input[1]!.output![1],
        toolImage,
        "the second-oldest image fits once the first is gone",
    );
    assert.equal(fitted.input[2]!.content![1], newImage, "the newest image stays");
    assert.equal(fitImagesToRequest(fitted, size(body) - 10), fitted, "a second pass is a no-op");
});

test("Chat Completions image_url parts become text parts, keeping the newest", () => {
    const oldImage = { type: "image_url", image_url: { url: dataUrl("A") } };
    const newImage = { type: "image_url", image_url: { url: dataUrl("B") } };
    const body = {
        model: "deepseek/deepseek-v4.1-flash",
        messages: [
            { role: "user", content: [{ type: "text", text: "old" }, oldImage] },
            { role: "user", content: [{ type: "text", text: "new" }, newImage] },
        ],
    };
    const fitted = fitImagesToRequest(body, size(body) - 10) as typeof body;

    assert.deepEqual(fitted.messages[0]!.content![1], {
        type: "text",
        text: OMITTED_IMAGE_TEXT,
    });
    assert.equal(fitted.messages[1]!.content![1], newImage);
    assert.equal(imageUrls(fitted).length, 1);
});

test("Anthropic image blocks become text blocks, keeping cache_control and newer images", () => {
    const cacheControl = { type: "ephemeral" };
    const oldImage = {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "A".repeat(200) },
        cache_control: cacheControl,
    };
    const toolImage = {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "B".repeat(200) },
    };
    const newImage = {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "C".repeat(200) },
    };
    const body = {
        model: "claude-sonnet-5-5",
        messages: [
            { role: "user", content: [oldImage, { type: "text", text: "look" }] },
            {
                role: "user",
                content: [
                    { type: "tool_result", tool_use_id: "tool_1", content: [toolImage] },
                    newImage,
                ],
            },
        ],
    };
    const fitted = fitImagesToRequest(body, size(body) - 10) as typeof body;

    assert.deepEqual(fitted.messages[0]!.content![0], {
        type: "text",
        text: OMITTED_IMAGE_TEXT,
        cache_control: cacheControl,
    });
    assert.equal(fitted.messages[1]!.content![0], body.messages[1]!.content[0]);
    assert.equal(fitted.messages[1]!.content![1], newImage);
});

test("the /alpha/generate body drops oldest image parts too", () => {
    const oldImage = { type: "image", image: dataUrl("A"), mimeType: "image/png" };
    const newImage = { type: "image", image: dataUrl("B"), mimeType: "image/png" };
    const body = {
        params: {
            model: "deepseek/deepseek-v4.1-flash",
            messages: [
                { role: "user", content: [{ type: "text", text: "old" }, oldImage] },
                { role: "user", content: [{ type: "text", text: "new" }, newImage] },
            ],
        },
    };
    const fitted = fitImagesToRequest(body, size(body) - 10) as typeof body;

    assert.deepEqual(fitted.params.messages[0]!.content![1], {
        type: "text",
        text: OMITTED_IMAGE_TEXT,
    });
    assert.equal(fitted.params.messages[1]!.content![1], newImage);
});
