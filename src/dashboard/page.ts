import html from "./page.html" with { type: "text" };

/** The dashboard page. `__RING_TOKEN__` is replaced per run with the operator token. */
// Bun types .html imports as bundles, but with { type: "text" } it is the file's text.
export const DASHBOARD_HTML = html as unknown as string;
