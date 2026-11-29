/**
 * One commit deletes an artifact, or one of its versions, with its share links, saved state, and design comments, so a
 * restart finds it all there or all gone. Asset bytes are shared by content hash: the commit lists the artifact's hashes, and a
 * sweep, after each delete and at start, retires the bytes no artifact names. Pi's own messages stay, as history.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, Cursor, Tx } from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import {
    ArtifactAssetDoc,
    ArtifactBodyDoc,
    ArtifactSharesDoc,
    ArtifactStateDoc,
    ArtifactSweepDoc,
    ArtifactsDoc,
    DesignCommentsDoc,
} from "./docs.ts";
import { HttpError } from "./errors.ts";
import { snippet } from "./projection.ts";

const context = BACKGROUND_CONTEXT;

/** One past its newest, or past the highest number it ever had, so that a number never names two pages. */
export function nextVersion(
    doc: {
        items: Record<string, { versions: { version: number }[] }>;
        ended?: Record<string, number>;
    },
    id: string,
): number {
    const newest = Object.hasOwn(doc.items, id)
        ? (doc.items[id]!.versions.at(-1)?.version ?? 0)
        : 0;
    const ended = doc.ended !== undefined && Object.hasOwn(doc.ended, id) ? doc.ended[id]! : 0;

    return Math.max(newest, ended) + 1;
}

/**
 * For a commit that stores asset bytes for a new version: those hashes are in use again, so a sweep that read them as
 * unused before this commit leaves them.
 */
export async function keepAssets(tx: Tx, hashes: Iterable<string>): Promise<void> {
    const sweep = await tx.doc(ArtifactSweepDoc);

    for (const hash of hashes) {
        if (Object.hasOwn(sweep.hashes, hash)) {
            delete sweep.hashes[hash];
        }
    }
}

/** Ends after the delete answers. */
export let sweeping: Promise<unknown> = Promise.resolve();

/** Retires one artifact, or all artifacts of this conversation, in the caller's commit. */
export async function retireArtifacts(
    tx: Tx,
    conversation: ConversationId,
    only: string | null,
): Promise<number> {
    const index = await tx.doc(ArtifactsDoc, conversation);

    if (only !== null && !Object.hasOwn(index.items, only)) {
        throw new HttpError(404, "No such artifact");
    }

    const hashes = new Set<string>();
    let count = 0;

    for (const artifact of only === null ? Object.keys(index.items) : [only]) {
        const meta = index.items[artifact]!;
        const last = nextVersion(index, artifact) - 1;

        for (const each of meta.versions) {
            for (const asset of Object.values(each.assets ?? {})) {
                hashes.add(asset.hash);
            }

            await tx.retireDoc(ArtifactBodyDoc, conversation, `${artifact}@${each.version}`);
            count++;
        }

        delete index.items[artifact];
        // An own key of `items`, so a slug the tool made: never `__proto__`.
        index.ended ??= {};
        index.ended[artifact] = last;

        const state = await tx.doc(ArtifactStateDoc, conversation);
        const design = await tx.doc(DesignCommentsDoc, conversation);

        delete state.items[artifact];
        delete design.items[artifact];
    }

    const shares = await tx.doc(ArtifactSharesDoc);

    for (const [token, share] of Object.entries(shares.items)) {
        if (share.conversation === String(conversation) && (only === null || share.id === only)) {
            delete shares.items[token];
        }
    }

    if (hashes.size > 0) {
        const sweep = await tx.doc(ArtifactSweepDoc);

        for (const hash of hashes) {
            sweep.seq += 1;
            sweep.hashes[hash] = sweep.seq;
        }
    }

    return count;
}

/** After the commit: it reads every conversation's index, and it runs again at start if cut off. */
export function startAssetSweep(app: PocketApp): void {
    sweeping = sweepAssets(app).catch((error: unknown) => {
        console.error("Unused artifact assets could not be removed:", error);
    });
}

/** Anyone who sees the session and steers may: the API checked the seeing. */
export async function deleteArtifact(
    app: PocketApp,
    conversation: ConversationId,
    user: User,
    artifact: string,
): Promise<{ versions: number }> {
    app.requireSteer(user);

    // The removal names the artifact, and the commit that removes it leaves no title to read.
    const index = await app.harness.snapshot(ArtifactsDoc, conversation, context);
    const meta =
        index !== undefined && Object.hasOwn(index.items, artifact)
            ? index.items[artifact]
            : undefined;
    const versions = await app.harness.commit(
        (tx) => retireArtifacts(tx, conversation, artifact),
        context,
    );

    // People learn who changed what from the chat's activity lines, as they do for archiving a session or putting a
    // file back (`collab.ts`). A removal is worth a line, since the replies' cards only say it was deleted.
    await app.collab.activity(
        conversation,
        user,
        `removed the artifact “${snippet(meta?.title ?? artifact, 80)}”`,
    );

    startAssetSweep(app);

    return { versions };
}

/**
 * Delete one version, leaving the artifact's other versions: its page, the comments made on it, and the links pinned
 * to it go in one commit. The last version takes the artifact with it. Its number is never used again, and a card in a
 * reply that names it says it was deleted (`ended`).
 */
export async function deleteArtifactVersion(
    app: PocketApp,
    conversation: ConversationId,
    user: User,
    artifact: string,
    version: number,
): Promise<{ versions: 1; version: number; remaining: number }> {
    app.requireSteer(user);

    if (!Number.isSafeInteger(version) || version <= 0) {
        throw new HttpError(400, "A version is a positive whole number");
    }

    const removed = await app.harness.commit(async (tx) => {
        const index = await tx.doc(ArtifactsDoc, conversation);
        const meta = Object.hasOwn(index.items, artifact) ? index.items[artifact] : undefined;

        if (meta === undefined) {
            throw new HttpError(404, "No such artifact");
        }

        const at = meta.versions.findIndex((each) => each.version === version);

        if (at < 0) {
            throw new HttpError(404, "No such version");
        }

        const gone = meta.versions.splice(at, 1)[0]!;
        const hashes = new Set(Object.values(gone.assets ?? {}).map((asset) => asset.hash));
        const last = meta.versions.length === 0;

        await tx.retireDoc(ArtifactBodyDoc, conversation, `${artifact}@${version}`);

        // An own key of `items`, so a slug the tool made: never `__proto__`.
        index.ended ??= {};
        index.ended[artifact] = Math.max(index.ended[artifact] ?? 0, version);

        if (last) {
            delete index.items[artifact];
        }

        const shares = await tx.doc(ArtifactSharesDoc);

        for (const [token, share] of Object.entries(shares.items)) {
            if (
                share.conversation === String(conversation) &&
                share.id === artifact &&
                (last || share.version === version)
            ) {
                delete shares.items[token];
            }
        }

        const design = await tx.doc(DesignCommentsDoc, conversation);
        const item = Object.hasOwn(design.items, artifact) ? design.items[artifact] : undefined;

        if (item !== undefined) {
            if (last) {
                delete design.items[artifact];
            } else {
                item.comments = item.comments.filter((comment) => comment.version !== version);

                if (item.restores !== undefined) {
                    for (const [made, from] of Object.entries(item.restores)) {
                        if (Number(made) === version || from === version) {
                            delete item.restores[made];
                        }
                    }

                    if (Object.keys(item.restores).length === 0) {
                        delete item.restores;
                    }
                }
            }
        }

        if (last) {
            const state = await tx.doc(ArtifactStateDoc, conversation);

            if (Object.hasOwn(state.items, artifact)) {
                delete state.items[artifact];
            }
        }

        if (hashes.size > 0) {
            const sweep = await tx.doc(ArtifactSweepDoc);

            for (const hash of hashes) {
                sweep.seq += 1;
                sweep.hashes[hash] = sweep.seq;
            }
        }

        return { title: meta.title, remaining: meta.versions.length };
    }, context);

    await app.collab.activity(
        conversation,
        user,
        removed.remaining === 0
            ? `removed the artifact “${snippet(removed.title, 80)}”`
            : `removed version ${version} of the artifact “${snippet(removed.title, 80)}”`,
    );

    startAssetSweep(app);

    return { versions: 1, version, remaining: removed.remaining };
}

/**
 * Reads every conversation's index, archived ones and subagents' too. A hash that a commit stored or listed again
 * during this read keeps its bytes, or waits for the next sweep.
 */
export async function sweepAssets(app: PocketApp): Promise<number> {
    const listed = {
        ...((await app.harness.snapshot(ArtifactSweepDoc, context))?.hashes ?? {}),
    };

    if (Object.keys(listed).length === 0) {
        return 0;
    }

    const used = new Set<string>();
    let cursor: Cursor | undefined;

    do {
        const page = await app.harness.commit(
            (tx) => tx.scanConversations({}, 256, cursor),
            context,
        );

        for (const { id } of page.items) {
            const index = await app.harness.snapshot(ArtifactsDoc, id, context);

            for (const meta of Object.values(index?.items ?? {})) {
                for (const version of meta.versions) {
                    for (const asset of Object.values(version.assets ?? {})) {
                        if (Object.hasOwn(listed, asset.hash)) {
                            used.add(asset.hash);
                        }
                    }
                }
            }
        }

        cursor = page.next;
    } while (cursor !== undefined);

    return app.harness.commit(async (tx) => {
        const sweep = await tx.doc(ArtifactSweepDoc);
        let gone = 0;

        for (const [hash, seq] of Object.entries(listed)) {
            if (!Object.hasOwn(sweep.hashes, hash) || sweep.hashes[hash] !== seq) {
                continue;
            }

            if (!used.has(hash)) {
                await tx.retireDoc(ArtifactAssetDoc, hash);
                gone += 1;
            }

            delete sweep.hashes[hash];
        }

        return gone;
    }, context);
}
