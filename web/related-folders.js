// The related folders last read for each session, so the session menu can name them without asking again.
const known = new Map();

/** A folder's own name, the last part of its path. */
export const relatedNameOf = (path) => path.replace(/\/+$/, "").split("/").pop() || path;

/** Keep what a session's related folder list was when a view read it. */
export function rememberRelated(id, folders) {
    known.set(id, [...folders]);
}

/** What the session menu says under Related folders: their names, or how many, or the generic hint. */
export function relatedHint(id) {
    const folders = known.get(id);

    if (folders === undefined) {
        return "Pi's other folders";
    }

    if (folders.length === 0) {
        return "none yet";
    }

    const names = folders.slice(0, 2).map(relatedNameOf).join(", ");

    return folders.length > 2 || names.length > 44 ? `${folders.length} folders` : names;
}
