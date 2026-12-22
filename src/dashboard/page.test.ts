import { expect, test } from "bun:test";
import { DASHBOARD_HTML } from "./page.ts";

// Runs the page's own script against a minimal stand-in for the browser, enough for its data handling.

type Row = { id: string; updated_at: string; state: string; parties: never[]; message_count: number; preview: string };
type Message = { seq: number; kind: string; body: string; from_handle: null; created_at: string };
type Live = Row & { messages: Message[] };
type Update = { calls: Live[]; gone?: string[]; history?: { calls: Row[]; next: string | null } | null };
type Fetch = (url: string) => Promise<unknown>;

function loadPage(fetch: Fetch, hash = "") {
  const inserted: string[] = [];
  const element = (): Record<string, unknown> => ({
    dataset: {},
    addEventListener() {},
    querySelector: () => null,
    contains: () => false,
    insertAdjacentHTML(_where: string, html: string) {
      inserted.push(html);
    },
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
  });
  const elements = new Map<string, ReturnType<typeof element>>();
  const getElementById = (id: string) => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  const document = {
    getElementById,
    querySelector: () => ({ content: "token" }),
    querySelectorAll: () => [],
    addEventListener() {},
    body: element(),
  };
  const window = { matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {} };
  const globals = {
    document,
    window,
    location: { hash },
    localStorage: { getItem: () => null, setItem() {} },
    history: { replaceState() {} },
    EventSource: class {},
    setInterval() {},
    fetch,
  };
  const script = /<script>([\s\S]*)<\/script>/.exec(DASHBOARD_HTML)![1]!;
  const page = new Function(
    ...Object.keys(globals),
    `${script}\nreturn { es, loadMore, finishedCalls, currentCall, active: () => data.active };`,
  )(...Object.values(globals)) as {
    es: { onmessage(e: { data: string }): void };
    loadMore(): Promise<void>;
    finishedCalls(): Row[];
    currentCall(): Live | null;
    active(): Live[];
  };
  return {
    push: (calls: Row[], next: string | null, active: Live[] = []) =>
      page.es.onmessage({ data: JSON.stringify({ type: "snapshot", active, history: { calls, next } }) }),
    update: (u: Update) =>
      page.es.onmessage({ data: JSON.stringify({ type: "update", gone: [], history: null, ...u }) }),
    current: page.currentCall,
    active: page.active,
    inserted,
    loadMore: page.loadMore,
    ids: () => page.finishedCalls().map((c) => c.id),
  };
}

const row = (n: number): Row => ({
  id: String(n),
  updated_at: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString(),
  state: "ended",
  parties: [],
  message_count: 1,
  preview: "",
});
const rows = (...ns: number[]) => ns.map(row);

test("an unreachable server is asked once per event, not in a loop", async () => {
  let requests = 0;
  const page = loadPage(async () => {
    if (++requests > 20) return new Promise(() => {}); // Let a looping page settle so the test can fail.
    throw new Error("connection refused");
  }, "#1234");
  page.push([], null);
  await Bun.sleep(20);
  expect(requests).toBe(1);
  page.push([], null);
  await Bun.sleep(20);
  expect(requests).toBe(2);
});

test("calls pushed off the first page stay listed once older ones are loaded", async () => {
  const page = loadPage(async (url) => ({
    ok: true,
    json: async () =>
      url.startsWith("/api/history") ? { calls: rows(3, 2, 1), next: null } : { ...row(6), messages: [] },
  }));
  page.push(rows(6, 5, 4), "4");
  await page.loadMore();
  expect(page.ids()).toEqual(["6", "5", "4", "3", "2", "1"]);
  page.push(rows(7, 6, 5), "5");
  expect(page.ids()).toEqual(["7", "6", "5", "4", "3", "2", "1"]);
  // 6 was deleted elsewhere: the page moves up, and 6 isn't kept.
  page.push(rows(7, 5, 4), "4");
  expect(page.ids()).toEqual(["7", "5", "4", "3", "2", "1"]);
  // Nothing in common with the last page (a long disconnect): start over rather than hide a gap.
  page.push(rows(20, 19, 18), "18");
  expect(page.ids()).toEqual(["20", "19", "18"]);
});

const live = (n: number, state: string, ...bodies: string[]): Live => ({
  ...row(n),
  state,
  messages: bodies.map((body) => ({
    seq: Number(/\d+/.exec(body)![0]),
    kind: "system",
    body,
    from_handle: null,
    created_at: row(n).updated_at,
  })),
});
const noFetch = async () => {
  throw new Error("nothing should be fetched");
};

test("updates add new messages once, in place, and keep calls in order", () => {
  const page = loadPage(noFetch, "#1");
  page.push([], null, [live(2, "connected", "m1"), live(1, "connected", "m1", "m2")]);
  expect(page.inserted).toHaveLength(1);
  // m2 repeats, as it can after a reconnect.
  page.update({ calls: [{ ...live(1, "connected", "m2", "m3"), updated_at: row(9).updated_at }] });
  expect(page.current()!.messages.map((m) => m.body)).toEqual(["m1", "m2", "m3"]);
  expect(page.active().map((c) => c.id)).toEqual(["1", "2"]); // most recently updated first
  expect(page.inserted).toHaveLength(2); // the open transcript grew instead of being rebuilt
  expect(page.inserted[1]).toContain("m3");
  expect(page.inserted[1]).not.toContain("m2");
  page.update({ calls: [live(2, "connected", "m2")] });
  expect(page.inserted).toHaveLength(2); // another call's news leaves this transcript alone
});

test("a call that finishes while being read keeps its transcript without fetching it", () => {
  const page = loadPage(noFetch, "#1");
  page.push([], null, [live(1, "connected", "m1")]);
  page.update({ calls: [live(1, "ended", "m2")], history: { calls: rows(1), next: null } });
  expect(page.active()).toEqual([]);
  expect(page.current()).toMatchObject({ state: "ended" });
  expect(page.current()!.messages.map((m) => m.body)).toEqual(["m1", "m2"]);
  expect(page.ids()).toEqual(["1"]);
});

test("a call deleted before the page heard it finished disappears", () => {
  const page = loadPage(noFetch, "#2");
  page.push([], null, [live(2, "connected", "m1"), live(1, "connected", "m1")]);
  page.update({ calls: [], gone: ["1"] });
  expect(page.active().map((c) => c.id)).toEqual(["2"]);
});
