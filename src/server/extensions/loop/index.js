// Loop's status line: while a loop is on in the session this tab shows, an item there says which round it is on and
// what is left of its time budget, and its sheet shows the aim and ends the loop. It uses only `pocket`.
export const pocketApi = 1;

/** What is left of a budget under this many milliseconds is the item's warning. */
const WARN_MS = 10 * 60_000;
/** How often the item counts its budget down; the server sends a new loop only when the loop changes. */
const TICK_MS = 15_000;

export default function setup(pocket) {
    const { html, useEffect, useState } = pocket;

    // An app from before 0.19.0 has no status line or sheet for modules.
    if (typeof pocket.status !== "function") {
        return;
    }

    /** The session this tab shows, its loop, the status item, and the sheets that draw it. */
    let session = null;
    let loop = null;
    let item = null;
    /** Counts the asks, so that a slow answer for a session this tab left is dropped. */
    let asked = 0;
    const listeners = new Set();

    const told = () => {
        for (const run of listeners) {
            run();
        }
    };

    /** What is left of a budget: `1h30m`, `28m`, `45s`. */
    const leftWords = (ms) => {
        const total = Math.max(0, Math.ceil(ms / 1000));
        const days = Math.floor(total / 86400);
        const hours = Math.floor((total % 86400) / 3600);
        const minutes = Math.floor((total % 3600) / 60);

        if (days > 0) {
            return hours > 0 ? `${days}d${hours}h` : `${days}d`;
        }

        if (hours > 0) {
            return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`;
        }

        return minutes > 0 ? `${minutes}m` : `${total}s`;
    };

    /** What the status line says of the loop, and in which tone: the round, and the budget when it has one. */
    const words = () => {
        const label = loop.round ? `∞ loop #${loop.round}` : "∞ loop";
        const left = loop.deadline === undefined ? undefined : loop.deadline - Date.now();
        const note = loop.report
            ? " · report"
            : left === undefined
              ? ""
              : left > 0
                ? ` · ${leftWords(left)} left`
                : " · budget out";
        const tone = loop.report || (left !== undefined && left <= WARN_MS) ? "warn" : undefined;

        return {
            text: label + note,
            short: loop.round ? `∞ #${loop.round}` : "∞",
            tone,
        };
    };

    /** The status line says that a loop is on, or nothing. */
    const draw = () => {
        if (loop === null) {
            item?.remove();
            item = null;

            return;
        }

        const title = `Pi keeps going on its own: ${loop.goal}. Tap for the loop.`;
        const { text, short, tone } = words();

        if (item === null) {
            item = pocket.status({
                id: "loop",
                text,
                short,
                title,
                ...(tone === undefined ? {} : { tone }),
                sheet: "loop",
            });
        } else {
            item.update({ text, short, title, tone });
        }
    };

    /** Ask the server for the loop of `id`: a tab that opens gets it at once, then follows the events. */
    const load = async (id) => {
        const mine = ++asked;

        try {
            const state = await pocket.api(`loop?conversation=${id}`);

            if (mine !== asked || id !== session) {
                return;
            }

            loop = state.on;
            draw();
            told();
        } catch {
            // A session this tab may not see, or one that went: there is nothing to show.
        }
    };

    pocket.onConversation((id) => {
        session = id;
        loop = null;
        asked += 1;
        draw();
        told();

        if (id !== null) {
            void load(id);
        }
    });

    pocket.on("loop", ({ conversation, on }) => {
        if (conversation !== session) {
            return;
        }

        loop = on;
        draw();
        told();
    });

    // The budget counts down between the server's news: a minute left shows within a look.
    const tick = setInterval(() => {
        if (loop !== null) {
            draw();
            told();
        }
    }, TICK_MS);

    pocket.onDispose(() => clearInterval(tick));

    /** The hour and minute on this device, for when the loop began. */
    const began = (at) =>
        new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

    /** The loop's budget in a line: what it was, and what is left or what is next. */
    const budgetLine = () => {
        if (loop.deadline === undefined || loop.budgetMs === undefined) {
            return "No time budget: it goes on until someone stops it.";
        }

        const budget = leftWords(loop.budgetMs);

        if (loop.report) {
            return `Time budget ${budget}: used up, and the closing report is being written.`;
        }

        const left = loop.deadline - Date.now();

        return left > 0
            ? `Time budget ${budget}: ${leftWords(left)} left, then a closing report.`
            : `Time budget ${budget}: used up, and the closing report comes next.`;
    };

    /** The loop of this session: what it works toward, when it began, and how it ends. */
    function LoopSheet({ close }) {
        const [, setDrawn] = useState(0);
        const [stopping, setStopping] = useState(false);
        const [problem, setProblem] = useState("");

        useEffect(() => {
            const run = () => setDrawn((drawn) => drawn + 1);

            listeners.add(run);

            return () => listeners.delete(run);
        }, []);

        const stop = async () => {
            setStopping(true);
            setProblem("");

            try {
                await pocket.api("loop/stop", { conversation: session, off: true });
                loop = null;
                draw();
                told();
                close();
            } catch (failure) {
                setProblem(failure?.message ?? "The loop could not be stopped.");
            } finally {
                setStopping(false);
            }
        };

        if (loop === null) {
            return html`<p class="muted small">No loop is on in this session.</p>`;
        }

        return html`<div class="loop-sheet">
            <p class="loop-sheet-goal">${loop.goal}</p>
            <p class="loop-sheet-meta muted small">
                ${loop.round ? `Round ${loop.round}. ` : ""}Running since ${began(loop.at)}.
            </p>
            <p class="loop-sheet-budget muted small">${budgetLine()}</p>
            ${
                loop.judge && loop.judge !== "off"
                    ? html`<p class="loop-sheet-meta muted small">
                          A judge model reads the aim and the session after each answer, and decides
                          whether Pi goes on. A judge that cannot answer lets the loop go on.
                      </p>`
                    : html`<p class="loop-sheet-meta muted small">
                          Every round is a message and model calls.
                      </p>`
            }
            ${problem === "" ? null : html`<p class="loop-sheet-problem">${problem}</p>`}
            ${
                pocket.me()?.role === "viewer"
                    ? null
                    : html`<button class="button" disabled=${stopping} onClick=${stop}>
                          ${stopping ? "Stopping…" : "Stop the loop"}
                      </button>`
            }
            <p class="loop-sheet-what">
                <strong>Pi keeps going.</strong> After each of its answers it takes the next step
                toward the aim, checks its own work, and goes on until you stop it or its budget
                runs out.
            </p>
            <p class="muted small">
                Stop, by the message box, ends Pi's run now. <code>/loop-off</code> ends the loop
                after its next answer, and a failed round is tried again.
            </p>
        </div>`;
    }

    pocket.style("style.css");
    pocket.sheet({ id: "loop", title: "Loop", component: LoopSheet });
}
