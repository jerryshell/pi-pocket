// Types for web/highlight.js, which the server imports to color code blocks in exported sessions.
export declare function langOf(name: string): string | undefined;
export declare function highlight(code: string, lang: string): string;
export declare function highlightLines(lines: readonly string[], lang: string): string[];
