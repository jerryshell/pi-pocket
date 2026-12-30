/**
 * Failed credential attempts: short in-memory token buckets for sign-in, invites, and the API. Only failed
 * validations spend tokens; a valid token or invite always passes, so guessing cannot lock out someone who holds
 * one. Limits are per source (an IPv4 address, or an IPv6 /64) and, for sign-in and invites, also global.
 */
import type { IncomingMessage } from "node:http";
import { HttpError } from "../errors.ts";

export type AuthScope = "login" | "join" | "api";

interface Rule {
    readonly burst: number;
    readonly perMinute: number;
}

interface Scope {
    readonly source: Rule;
    readonly global?: Rule;
}

/** How many failed guesses a source (and, for sign-in and invites, everyone) may make before a 429. */
const SCOPES: Readonly<Record<AuthScope, Scope>> = {
    login: {
        source: { burst: 5, perMinute: 10 },
        global: { burst: 20, perMinute: 60 },
    },
    join: {
        source: { burst: 5, perMinute: 10 },
        global: { burst: 30, perMinute: 120 },
    },
    api: {
        source: { burst: 30, perMinute: 60 },
    },
};

/** The most source and global buckets kept in memory. The global buckets stay newest, so they are never evicted. */
const MAX_BUCKETS = 4096;
const MINUTE = 60_000;

interface Bucket {
    tokens: number;
    at: number;
}

interface Ip {
    readonly family: 4 | 6;
    readonly bytes: readonly number[];
}

interface Range {
    readonly ip: Ip;
    readonly prefix: number;
}

function ipv4Bytes(text: string): number[] | undefined {
    const parts = text.split(".");

    if (parts.length !== 4) {
        return undefined;
    }

    const bytes: number[] = [];

    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part)) {
            return undefined;
        }

        const value = Number(part);

        if (value > 255) {
            return undefined;
        }

        bytes.push(value);
    }

    return bytes;
}

function ipv6Groups(text: string): number[] | undefined {
    let input = text.toLowerCase();

    if (input.includes(".")) {
        const colon = input.lastIndexOf(":");

        if (colon < 0) {
            return undefined;
        }

        const tail = ipv4Bytes(input.slice(colon + 1));

        if (tail === undefined) {
            return undefined;
        }

        const high = ((tail[0]! << 8) | tail[1]!).toString(16);
        const low = ((tail[2]! << 8) | tail[3]!).toString(16);

        input = `${input.slice(0, colon + 1)}${high}:${low}`;
    }

    const sides = input.split("::");

    if (sides.length > 2) {
        return undefined;
    }

    const parse = (part: string): number[] | undefined => {
        if (part === "") {
            return [];
        }

        const groups: number[] = [];

        for (const group of part.split(":")) {
            if (!/^[0-9a-f]{1,4}$/.test(group)) {
                return undefined;
            }

            groups.push(parseInt(group, 16));
        }

        return groups;
    };

    const left = parse(sides[0]!);
    const right = sides.length === 2 ? parse(sides[1]!) : [];

    if (left === undefined || right === undefined) {
        return undefined;
    }

    if (sides.length === 1) {
        return left.length === 8 ? left : undefined;
    }

    const missing = 8 - left.length - right.length;

    if (missing < 1) {
        return undefined;
    }

    return [...left, ...Array.from({ length: missing }, () => 0), ...right];
}

function ipBytes(address: string): Ip | undefined {
    let text = address.trim();

    if (text.startsWith("[") && text.endsWith("]")) {
        text = text.slice(1, -1);
    }

    const zone = text.indexOf("%");

    if (zone >= 0) {
        text = text.slice(0, zone);
    }

    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(text);

    if (mapped !== null) {
        const bytes = ipv4Bytes(mapped[1]!);

        return bytes === undefined ? undefined : { family: 4, bytes };
    }

    const v4 = ipv4Bytes(text);

    if (v4 !== undefined) {
        return { family: 4, bytes: v4 };
    }

    if (!text.includes(":")) {
        return undefined;
    }

    const groups = ipv6Groups(text);

    if (groups === undefined) {
        return undefined;
    }

    const bytes = groups.flatMap((group) => [(group >> 8) & 0xff, group & 0xff]);

    // IPv4-mapped addresses written in hex (`::ffff:7f00:1`) are the same client as `127.0.0.1`.
    if (
        bytes.slice(0, 10).every((byte) => byte === 0) &&
        bytes[10] === 0xff &&
        bytes[11] === 0xff
    ) {
        return { family: 4, bytes: bytes.slice(12) };
    }

    return { family: 6, bytes };
}

function parseRange(entry: string): Range {
    const [address, prefixText, extra] = entry.split("/");

    if (address === undefined || address === "" || extra !== undefined) {
        throw new Error(`"${entry}" is not an IP address or CIDR range.`);
    }

    const ip = ipBytes(address);

    if (ip === undefined) {
        throw new Error(`"${entry}" is not an IP address or CIDR range.`);
    }

    const most = ip.family === 4 ? 32 : 128;
    let prefix = most;

    if (prefixText !== undefined) {
        if (!/^\d{1,3}$/.test(prefixText) || Number(prefixText) > most) {
            throw new Error(`"${entry}" has a prefix longer than ${most}.`);
        }

        prefix = Number(prefixText);
    }

    return { ip, prefix };
}

/** Parse `PI_POCKET_TRUSTED_PROXIES` (comma- or space-separated IPs or CIDR ranges), failing on a bad entry. */
export function parseTrustedProxies(text: string | undefined): string[] {
    const entries = (text ?? "").split(/[\s,]+/).filter((entry) => entry !== "");

    for (const entry of entries) {
        parseRange(entry);
    }

    return entries;
}

function within(ip: Ip, range: Range): boolean {
    if (ip.family !== range.ip.family) {
        return false;
    }

    let bits = range.prefix;

    for (let index = 0; bits > 0; index++) {
        const take = Math.min(8, bits);
        const mask = (0xff << (8 - take)) & 0xff;

        if ((ip.bytes[index]! & mask) !== (range.ip.bytes[index]! & mask)) {
            return false;
        }

        bits -= take;
    }

    return true;
}

function sourceKey(ip: Ip): string {
    if (ip.family === 4) {
        return ip.bytes.join(".");
    }

    return `${ip.bytes
        .slice(0, 8)
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("")}::/64`;
}

function retryAfterSeconds(bucket: Bucket, rule: Rule): number {
    if (bucket.tokens >= 1) {
        return 0;
    }

    const flow = rule.perMinute / MINUTE;
    const milliseconds = (1 - bucket.tokens) / flow;

    return Math.max(1, Math.ceil(milliseconds / 1000));
}

/** The 429 for an exhausted failure bucket, with Retry-After. */
export function rateLimitError(retryAfter: number): HttpError {
    return new HttpError(
        429,
        `Too many attempts. Try again in ${retryAfter} second${retryAfter === 1 ? "" : "s"}.`,
        { "retry-after": String(retryAfter) },
    );
}

export class AuthLimits {
    readonly #now: () => number;
    readonly #trusted: readonly Range[];
    readonly #buckets = new Map<string, Bucket>();

    constructor(now: () => number, trustedProxies: readonly string[] = []) {
        this.#now = now;
        this.#trusted = trustedProxies.map(parseRange);
    }

    /**
     * Obtain a failed attempt's slot: 0 when the failure may be answered normally, or the seconds to wait when the
     * scope has no tokens left. Call only after the credential was found invalid, on each invalid request.
     */
    fail(scopeName: AuthScope, request: IncomingMessage): number {
        const scope = SCOPES[scopeName];
        const source = this.source(request);
        const now = this.#now();
        const buckets: { key: string; rule: Rule; bucket: Bucket }[] = [
            {
                key: `${scopeName}:source:${source}`,
                rule: scope.source,
                bucket: this.#bucket(`${scopeName}:source:${source}`, scope.source, now),
            },
        ];

        if (scope.global !== undefined) {
            const key = `${scopeName}:global`;

            buckets.push({
                key,
                rule: scope.global,
                bucket: this.#bucket(key, scope.global, now),
            });
        }

        const wait = Math.max(...buckets.map((each) => retryAfterSeconds(each.bucket, each.rule)));

        if (wait > 0) {
            return wait;
        }

        for (const each of buckets) {
            each.bucket.tokens -= 1;
            this.#touch(each.key, each.bucket);
        }

        return 0;
    }

    /** The normalized client address for a request: direct peer, or X-Forwarded-For through a trusted proxy. */
    source(request: IncomingMessage): string {
        const raw = request.socket.remoteAddress;
        const peer = raw === undefined ? undefined : ipBytes(raw);
        // A Unix socket has no peer address: every request came through the local proxy meant to use it.
        const peerTrusted = peer === undefined || this.#isTrusted(peer);
        let current = peer;

        if (peerTrusted) {
            const header = request.headers["x-forwarded-for"];
            const text = Array.isArray(header) ? header.join(",") : header;

            if (text !== undefined) {
                const chain = text
                    .split(",")
                    .map((part) => part.trim())
                    .filter((part) => part !== "");

                for (let index = chain.length - 1; index >= 0; index--) {
                    const ip = ipBytes(chain[index]!);

                    if (ip === undefined) {
                        break;
                    }

                    current = ip;

                    if (!this.#isTrusted(ip)) {
                        return sourceKey(ip);
                    }
                }
            }
        }

        return current === undefined ? "unix" : sourceKey(current);
    }

    #isTrusted(ip: Ip): boolean {
        return this.#trusted.some((range) => within(ip, range));
    }

    #bucket(key: string, rule: Rule, now: number): Bucket {
        let bucket = this.#buckets.get(key);

        if (bucket === undefined) {
            if (this.#buckets.size >= MAX_BUCKETS) {
                const oldest = this.#buckets.keys().next().value;

                if (oldest !== undefined) {
                    this.#buckets.delete(oldest);
                }
            }

            bucket = { tokens: rule.burst, at: now };
            this.#buckets.set(key, bucket);

            return bucket;
        }

        const elapsed = Math.max(0, now - bucket.at);

        bucket.tokens = Math.min(rule.burst, bucket.tokens + (elapsed * rule.perMinute) / MINUTE);
        bucket.at = now;
        this.#touch(key, bucket);

        return bucket;
    }

    #touch(key: string, bucket: Bucket): void {
        this.#buckets.delete(key);
        this.#buckets.set(key, bucket);
    }
}
