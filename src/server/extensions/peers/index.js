// Session peers: a status line item while other sessions work in this folder, and a sheet that lists them and lets a
// person hide this session from other sessions' peer lists. It uses only `pocket`; the server checks access.
export const pocketApi = 1;

export default function setup(pocket) {
    const { html, useEffect, useState } = pocket;

    // An app from before 0.19.0 has no status line or sheets for modules.
    if (typeof pocket.status !== "function" || typeof pocket.onConversation !== "function") {
        return;
    }

    const role = pocket.me?.()?.role;
    const ago = (at) => (typeof pocket.formatAgo === "function" ? pocket.formatAgo(at) : "");
    const duration = (ms) =>
        typeof pocket.formatDuration === "function" ? pocket.formatDuration(ms) : "";

    /** One peer's state in words. */
    const stateOf = (peer) => {
        const parts = [];

        if (peer.busy) {
            const elapsed =
                peer.since === undefined ? "" : duration(Math.max(0, Date.now() - peer.since));

            parts.push(
                `Working${elapsed === "" ? "" : ` ${elapsed}`}${peer.doing === undefined ? "" : ` on ${peer.doing}`}${peer.waiting ? " · waiting for a person" : ""}`,
            );
        } else if (peer.waiting) {
            parts.push("Waiting for a person");
        } else if (peer.failed !== undefined) {
            parts.push(`Failed: ${peer.failed}`);
        } else if (peer.stopped !== undefined) {
            parts.push("Stopped after its last run");
        } else {
            parts.push("Idle");
        }

        if (peer.queued) {
            parts.push(`${peer.queued} queued`);
        }

        if (peer.jobs) {
            parts.push(`${peer.jobs} ${peer.jobs === 1 ? "job" : "jobs"}`);
        }

        if (peer.step?.text && peer.busy) {
            parts.push(peer.step.text);
        }

        if (Array.isArray(peer.recentFiles) && peer.recentFiles.length > 0) {
            parts.push(`Files: ${peer.recentFiles.join(", ")}`);
        }

        if (peer.branch) {
            parts.push(peer.branch);
        }

        if (peer.updatedAt) {
            parts.push(ago(peer.updatedAt));
        }

        return parts.join(" · ");
    };

    let session = null;
    let view = null;
    let item = null;
    let asked = 0;
    let loading = false;
    let queued = false;

    const draw = () => {
        const peers = view?.peers ?? [];
        const eligible = view?.self?.eligible === true;

        if (session === null || !eligible || peers.length === 0) {
            item?.remove();
            item = null;

            return;
        }

        const working = peers.filter((peer) => peer.busy).length;
        const waiting = peers.filter((peer) => peer.waiting && !peer.busy).length;
        const count = peers.length;
        const text = `${count} ${count === 1 ? "peer" : "peers"}${working > 0 ? ` · ${working} working` : ""}${waiting > 0 ? ` · ${waiting} waiting` : ""}`;
        const short = `${count} ${count === 1 ? "peer" : "peers"}`;
        const title = `Other sessions in this folder: ${peers.map((peer) => peer.title ?? "New session").join(", ")}`;

        if (item === null) {
            item = pocket.status({
                id: "peers",
                text,
                short,
                title,
                label: "Folder peers",
                sheet: "peers",
            });
        } else {
            item.update({ text, short, title });
        }
    };

    const read = async (id) => {
        const answer = await pocket.api(`view?conversation=${encodeURIComponent(id)}`);

        return answer;
    };

    const refresh = async () => {
        if (session === null) {
            return;
        }

        if (loading) {
            queued = true;

            return;
        }

        loading = true;
        const mine = ++asked;
        const target = session;

        try {
            const answer = await read(target);

            if (mine === asked && target === session) {
                view = answer;
                draw();
            }
        } catch {
            // A session this tab may not see, or one that went: there is nothing to show.
        } finally {
            loading = false;

            if (queued) {
                queued = false;
                void refresh();
            }
        }
    };

    pocket.onConversation((id) => {
        session = id;
        view = null;
        asked += 1;
        draw();

        if (id !== null) {
            void refresh();
        }
    });

    pocket.on("changed", () => {
        if (session !== null) {
            void refresh();
        }
    });

    // A working peer's elapsed time and state move between events: look again while any works.
    const tick = setInterval(() => {
        if (session !== null && view?.peers?.some((peer) => peer.busy)) {
            void refresh();
        }
    }, 5_000);

    pocket.onDispose(() => clearInterval(tick));

    function PeersSheet({ close, sessions }) {
        const fixed =
            Array.isArray(sessions) && sessions[0] !== undefined ? Number(sessions[0]) : null;
        const id = fixed ?? pocket.conversationId();
        const [data, setData] = useState(null);
        const [problem, setProblem] = useState("");
        const [saving, setSaving] = useState(false);

        useEffect(() => {
            if (id === null) {
                return;
            }

            let live = true;
            let busy = false;

            const load = async () => {
                if (busy) {
                    return;
                }

                busy = true;

                try {
                    const answer = await read(id);

                    if (live) {
                        setData(answer);
                        setProblem("");

                        if (id === session) {
                            view = answer;
                            draw();
                        }
                    }
                } catch (failure) {
                    if (live) {
                        setProblem(failure?.message ?? "Could not load peers.");
                    }
                } finally {
                    busy = false;
                }
            };

            void load();
            const timer = setInterval(() => void load(), 4_000);
            const stop = pocket.on("changed", () => void load());

            return () => {
                live = false;
                clearInterval(timer);

                if (typeof stop === "function") {
                    stop();
                }
            };
        }, [id]);

        const toggle = async (next) => {
            if (id === null || saving) {
                return;
            }

            setSaving(true);
            setProblem("");

            try {
                const answer = await pocket.api("hidden", {
                    conversation: id,
                    hidden: next,
                });

                setData((current) =>
                    current === null
                        ? current
                        : { ...current, self: { ...current.self, hidden: answer.hidden } },
                );

                if (id === session && view !== null) {
                    view = { ...view, self: { ...view.self, hidden: answer.hidden } };
                    draw();
                }
            } catch (failure) {
                setProblem(failure?.message ?? "Could not change who can see this session.");
            } finally {
                setSaving(false);
            }
        };

        if (id === null) {
            return html`<p class="muted small">Open a session to see its peers.</p>`;
        }

        if (problem !== "" && data === null) {
            return html`<div class="error-box">${problem}</div>`;
        }

        if (data === null) {
            return html`<${pocket.Loader} label="Loading peers" />`;
        }

        if (!data.self.eligible) {
            return html`<p class="muted small">
                This session does not take part in folder peers. Folder peers are top-level sessions
                in a local project folder, not linked workers, subagents, PiP, or sandbox sessions.
            </p>`;
        }

        const peers = data.peers ?? [];
        const hidden = data.self.hidden === true;

        return html`<div class="peers-sheet">
            ${problem === "" ? null : html`<div class="error-box">${problem}</div>`}
            ${
                peers.length === 0
                    ? html`<p class="muted small">
                          No other sessions are working in this folder now.
                      </p>`
                    : html`<div class="peers-list">
                          ${peers.map(
                              (peer) =>
                                  html`<button
                                      key=${peer.id}
                                      class="peers-row"
                                      title=${`Open ${peer.title ?? "New session"}`}
                                      onClick=${() => {
                                          close();
                                          pocket.openConversation(peer.id);
                                      }}
                                  >
                                      <span class="peers-row-head">
                                          <strong class="peers-title"
                                              >${peer.title ?? "New session"}</strong
                                          >
                                          <span class="peers-go" aria-hidden="true">Open</span>
                                      </span>
                                      <span class="peers-state">${stateOf(peer)}</span>
                                  </button>`,
                          )}
                      </div>`
            }
            ${
                role === "viewer"
                    ? null
                    : html`<div class="peers-setting">
                          <div class="peers-setting-text">
                              <span>Visible to other sessions in this folder</span>
                              <span class="muted small">
                                  Hidden sessions do not appear in other sessions' peer lists, and
                                  cannot be read by them. Sessions that already know its address can
                                  still message it.
                              </span>
                          </div>
                          <${pocket.Switch}
                              on=${!hidden}
                              disabled=${saving}
                              label="Visible to other sessions in this folder"
                              onChange=${() => void toggle(!hidden)}
                          />
                      </div>`
            }
        </div>`;
    }

    pocket.style("style.css");
    pocket.sheet({
        id: "peers",
        title: "Folder peers",
        component: PeersSheet,
        size: "list",
    });

    if (typeof pocket.menu === "function") {
        pocket.menu({
            id: "peers",
            label: "Folder peers",
            group: "session",
            sheet: "peers",
        });
    }

    if (typeof pocket.sessionAction === "function") {
        pocket.sessionAction({
            id: "peers",
            label: "Folder peers",
            sheet: "peers",
            access: "view",
        });
    }
}
