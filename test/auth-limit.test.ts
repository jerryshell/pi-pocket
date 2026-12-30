import { cleanUp, loopback, openApp, owner, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { createServer } from "node:http";
import { test } from "node:test";
import { AuthLimits, parseTrustedProxies } from "../src/server/http/auth-limit.ts";
import { createHandler } from "../src/server/http.ts";

function request(
    remote: string | undefined,
    headers: Record<string, string> = {},
): IncomingMessage {
    return {
        socket: { remoteAddress: remote },
        headers,
    } as unknown as IncomingMessage;
}

test("failed credential buckets: per source, global, refill, IPv6 /64, and timing-safe source keys", () => {
    let now = 1_000_000;
    const limits = new AuthLimits(() => now);
    const source = request("203.0.113.4");

    // Five failed guesses pass, the sixth is stopped with a whole-second retry.
    for (let index = 0; index < 5; index++) {
        assert.equal(limits.fail("login", source), 0);
    }

    const retryAfter = limits.fail("login", source);

    assert.ok(retryAfter >= 1 && retryAfter <= 60, `retry-after ${retryAfter}`);

    // X-Forwarded-For is ignored from an untrusted direct peer: it does not get a fresh bucket.
    const spoofed = request("203.0.113.4", { "x-forwarded-for": "198.51.100.9" });

    assert.ok(limits.fail("login", spoofed) > 0);
    assert.equal(limits.fail("login", request("203.0.113.5")), 0, "another source still may guess");

    // After the refill interval one more guess is allowed.
    now += 6_000;
    assert.equal(limits.fail("login", source), 0);
    assert.ok(limits.fail("login", source) > 0);

    // IPv6 sources share a /64 bucket; a different /64 is separate.
    const v6a = request("2001:db8:1:2:aaaa::1");
    const v6b = request("2001:db8:1:2:bbbb::2");
    const v6c = request("2001:db8:1:3::1");

    for (let index = 0; index < 5; index++) {
        assert.equal(limits.fail("join", v6a), 0);
    }

    assert.ok(limits.fail("join", v6b) > 0);
    assert.equal(limits.fail("join", v6c), 0);

    // IPv4-mapped IPv6 is the same client as the IPv4 address.
    for (let index = 0; index < 30; index++) {
        assert.equal(limits.fail("api", request("198.51.100.20")), 0);
    }

    assert.ok(limits.fail("api", request("::ffff:198.51.100.20")) > 0);
});

test("failed credential buckets: global cap blocks distributed joins, and only failures spend them", () => {
    let now = 500;
    const limits = new AuthLimits(() => now);

    for (let index = 0; index < 30; index++) {
        assert.equal(
            limits.fail("join", request(`198.51.100.${index + 1}`)),
            0,
            `failure ${index + 1}`,
        );
    }

    assert.ok(limits.fail("join", request("198.51.100.200")) > 0, "global bucket exhausted");
    now += 2_000;
    assert.equal(limits.fail("join", request("198.51.100.201")), 0, "refilled globally");
});

test("trusted proxies: X-Forwarded-For walks right to left past trusted hops; other peers are direct", () => {
    const limits = new AuthLimits(() => 0, ["127.0.0.1", "10.0.0.0/8", "fc00::/7"]);

    assert.equal(
        limits.source(request("127.0.0.1", { "x-forwarded-for": "198.51.100.7, 10.0.0.2" })),
        "198.51.100.7",
    );
    // A client-supplied left entry cannot override the address the proxy appended.
    assert.equal(
        limits.source(request("127.0.0.1", { "x-forwarded-for": "192.0.2.99, 198.51.100.7" })),
        "198.51.100.7",
    );
    // An untrusted peer cannot name its own address.
    assert.equal(
        limits.source(request("203.0.113.9", { "x-forwarded-for": "198.51.100.7" })),
        "203.0.113.9",
    );
    // A Unix socket has no peer address, so its local proxy's header is used.
    assert.equal(
        limits.source(request(undefined, { "x-forwarded-for": "198.51.100.8" })),
        "198.51.100.8",
    );
});

test("trusted proxy configuration rejects malformed addresses and ranges", () => {
    assert.deepEqual(parseTrustedProxies("127.0.0.1, 10.0.0.0/8\nfc00::/7"), [
        "127.0.0.1",
        "10.0.0.0/8",
        "fc00::/7",
    ]);
    assert.deepEqual(parseTrustedProxies(undefined), []);

    for (const bad of ["not-an-ip", "1.2.3.4/33", "::1/129", "1.2.3.4/24/1"]) {
        assert.throws(() => parseTrustedProxies(bad), /not an IP|prefix longer/, bad);
    }
});

test("HTTP auth failures get 429 after the limit, while valid credentials still work", async (t) => {
    const app = await openApp(scriptedModel());
    const server = createServer(
        createHandler({
            app,
            listen: { host: loopback, port: 0 },
            trustedProxies: [loopback, "127.0.0.1"],
            restart: () => {},
        }),
    );

    await new Promise<void>((resolve) => server.listen(0, loopback, resolve));
    const base = `http://${loopback}:${(server.address() as { port: number }).port}`;
    const { Auth } = await import("../src/server/auth.ts");
    const auth = new Auth(app.config);

    t.after(async () => {
        server.closeAllConnections();
        server.close();
        await app.close();
        cleanUp();
    });

    const invite = auth.createInvite(owner(app), { role: "guest" }, 60);

    assert.match(invite.code, /^[abcdefghjkmnpqrstuvwxyz23456789]{16}$/);

    // /login: five failures pass, the sixth is 429 with a readable page and Retry-After.
    const login = (token: string, forwarded: string) =>
        fetch(`${base}/login?token=${encodeURIComponent(token)}`, {
            redirect: "manual",
            headers: { "x-forwarded-for": forwarded },
        });

    for (let index = 0; index < 5; index++) {
        assert.equal((await login("wrong-owner-token", "198.51.100.10")).status, 401);
    }

    const loginLimited = await login("wrong-owner-token", "198.51.100.10");

    assert.equal(loginLimited.status, 429);
    assert.match(loginLimited.headers.get("content-type") ?? "", /^text\/html/);
    assert.ok(Number(loginLimited.headers.get("retry-after")) >= 1);
    assert.match(await loginLimited.text(), /Too many attempts/);

    // A valid sign-in from the same source is never throttled or consumes a failed guess.
    const signedIn = await login(app.config.ownerToken, "198.51.100.10");

    assert.equal(signedIn.status, 303);

    // /join: invalid codes are throttled; a valid invite still opens and redeems under a full source bucket.
    const joinGet = (code: string, forwarded: string) =>
        fetch(`${base}/join/${code}`, { headers: { "x-forwarded-for": forwarded } });
    const joinPost = (code: string, forwarded: string) =>
        fetch(`${base}/join/${code}`, {
            method: "POST",
            redirect: "manual",
            body: "name=Invited",
            headers: {
                "content-type": "application/x-www-form-urlencoded",
                "x-forwarded-for": forwarded,
            },
        });

    for (let index = 0; index < 5; index++) {
        assert.equal((await joinGet("aaaaaaaaaaaaaaaa", "198.51.100.20")).status, 410);
    }

    const joinLimited = await joinGet("aaaaaaaaaaaaaaaa", "198.51.100.20");

    assert.equal(joinLimited.status, 429);
    assert.ok(Number(joinLimited.headers.get("retry-after")) >= 1);
    assert.match(await joinLimited.text(), /Too many attempts/);
    assert.equal((await joinGet(invite.code, "198.51.100.20")).status, 200);
    assert.equal((await joinPost(invite.code, "198.51.100.20")).status, 303);

    // The global invite bucket also stops a spread of sources, while a valid invite still passes.
    for (let index = 0; index < 30; index++) {
        const response = await joinGet("bbbbbbbbbbbbbbbb", `192.0.2.${index + 1}`);

        assert.ok([410, 429].includes(response.status), `status ${response.status}`);
    }

    const second = auth.createInvite(owner(app), { role: "viewer" }, 60);

    assert.equal((await joinGet(second.code, "192.0.2.200")).status, 200);

    // /api: invalid bearer/cookie attempts are throttled after 30; valid bearer and cookie still pass.
    const apiMe = (headers: Record<string, string>) =>
        fetch(`${base}/api/me`, { headers: { "x-forwarded-for": "198.51.100.30", ...headers } });

    for (let index = 0; index < 30; index++) {
        assert.equal((await apiMe({ authorization: "Bearer wrong-api-token" })).status, 401);
    }

    const apiLimited = await apiMe({ authorization: "Bearer wrong-api-token" });

    assert.equal(apiLimited.status, 429);
    assert.ok(Number(apiLimited.headers.get("retry-after")) >= 1);
    assert.match(
        String(((await apiLimited.json()) as { error?: unknown }).error),
        /Too many attempts/,
    );
    assert.equal((await apiMe({ authorization: `Bearer ${app.config.ownerToken}` })).status, 200);
    assert.equal((await apiMe({ cookie: `pocket_auth=${app.config.ownerToken}` })).status, 200);

    // The same source bucket covers cookie/bearer failures on signed-in pages and files.
    const pageWithBadToken = await fetch(`${base}/a/frame`, {
        headers: {
            authorization: "Bearer wrong-api-token",
            "x-forwarded-for": "198.51.100.30",
        },
    });

    assert.equal(pageWithBadToken.status, 429);
    assert.equal(
        String(((await pageWithBadToken.json()) as { error?: unknown }).error).includes(
            "Too many attempts",
        ),
        true,
    );
    assert.equal(
        (
            await fetch(`${base}/`, {
                headers: {
                    authorization: "Bearer wrong-api-token",
                    "x-forwarded-for": "198.51.100.30",
                },
            })
        ).status,
        429,
    );
    assert.equal(
        (
            await fetch(`${base}/`, {
                headers: {
                    cookie: `pocket_auth=${app.config.ownerToken}`,
                    "x-forwarded-for": "198.51.100.30",
                },
            })
        ).status,
        200,
    );
});
