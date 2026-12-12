// A call of Pocket's own tools that is stopped before it acts (a Stop, a script that ended) changes nothing: watch_pr
// starts no watch.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import createTriggers from "../src/server/extensions/triggers.ts";
import type { PocketHost } from "../src/server/host.ts";

const stopped = withAbortSignal(AbortSignal.abort(), BACKGROUND_CONTEXT);
const api = {
    conversationId: 7,
    taskId: 3,
    callId: "call-1",
    agent: async () => ({ cwd: "/work" }),
} as never;

test("a stopped watch_pr call starts no watch", async () => {
    const started: unknown[] = [];
    const host = {
        text: { quoted: (text: string) => text },
        requesterOf: () => "alex",
        watches: {
            task: undefined,
            get: async () => undefined,
            stop: async () => undefined,
            start: async (...args: unknown[]) => {
                started.push(args);

                return { number: 1, title: "t", max: 10 };
            },
        },
    } as unknown as PocketHost;
    const tool = createTriggers(host).tools!.find((each) => each.name === "watch_pr")!;

    await assert.rejects(tool.execute({ action: "start" } as never, api, stopped), {
        name: "AbortError",
    });
    assert.deepEqual(started, []);
});
