import type { Database } from "bun:sqlite";
import { callDetail, deleteCall, operatorHangup, RingError, sweep } from "../core/index.ts";
import { deleteCallFiles } from "../specialists/supervisor.ts";
import { dashboardState, trackChanges } from "./changes.ts";
import { historyPage, searchCalls, transcriptMarkdown } from "./history.ts";
import { DASHBOARD_HTML } from "./page.ts";

/** Bun.serve, with a taken port reported plainly. */
function serve(options: Parameters<typeof Bun.serve>[0] & { port: number }) {
  try {
    return Bun.serve(options);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
    throw new RingError(
      `Port ${options.port} is already in use, perhaps by another ring dashboard. Pick another with: ring dashboard --port <port>`,
    );
  }
}

/**
 * Serve the live dashboard on localhost. A page gets a full snapshot over server-sent events when
 * it connects, then only what changed whenever any process commits to the database (detected via
 * PRAGMA data_version). Older history, search, single transcripts and exports are fetched on
 * demand. Reading never writes to the database.
 */
export function startDashboard(db: Database, port = 7777) {
  // Operator actions (hang up, delete) need this per-run secret, which only the
  // dashboard page itself carries; other pages can't read it, so they can't act.
  const token = crypto.getRandomValues(new Uint8Array(24)).reduce((s, b) => s + b.toString(16).padStart(2, "0"), "");
  const page = DASHBOARD_HTML.replace("__RING_TOKEN__", token);
  const encoder = new TextEncoder();
  const clients = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const versionStmt = db.query<{ data_version: number }, []>("PRAGMA data_version");
  let lastVersion = versionStmt.get()!.data_version;

  const send = (client: ReadableStreamDefaultController<Uint8Array>, chunk: string) => {
    try {
      client.enqueue(encoder.encode(chunk));
    } catch {
      clients.delete(client);
    }
  };
  const event = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
  const changes = trackChanges(db);

  const broadcast = (update = changes()) => {
    if (!update) return;
    const chunk = event(update);
    for (const c of clients) send(c, chunk);
  };

  // Before the timers below: if the port is taken, nothing is left running to keep the process alive.
  const server = serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 0, // SSE connections stay open indefinitely.
    async fetch(req, srv) {
      const response = await route(req, srv.port!);
      response.headers.set("Cache-Control", "no-store");
      response.headers.set("X-Content-Type-Options", "nosniff");
      response.headers.set("X-Frame-Options", "DENY");
      response.headers.set("Content-Security-Policy", "frame-ancestors 'none'");
      return response;
    },
  });

  // The dashboard is often the only long-running process, so it sweeps stuck calls too.
  // Its own writes don't change data_version, so push the result directly.
  // Timer callbacks must never throw: one busy database would otherwise kill the dashboard.
  const safely = (what: string, fn: () => void) => () => {
    try {
      fn();
    } catch (err) {
      console.error(`dashboard: ${what} failed: ${(err as Error).message}`);
    }
  };
  const sweepAndPush = safely("sweep", () => {
    if (sweep(db).length) broadcast();
  });
  const sweeper = setInterval(sweepAndPush, 30_000);
  sweepAndPush();

  const poll = setInterval(
    safely("update", () => {
      const version = versionStmt.get()!.data_version;
      if (version === lastVersion || clients.size === 0) {
        lastVersion = version;
        return;
      }
      broadcast();
      lastVersion = version; // Only once sent: after a failed read, the next tick tries again.
    }),
    300,
  );
  const heartbeat = setInterval(() => {
    for (const c of clients) send(c, ": ping\n\n");
  }, 8000);

  function route(req: Request, port: number) {
    // Only answer requests addressed to this machine by name, so a web page can't reach the
    // dashboard through DNS rebinding (its Host header would carry the attacker's domain).
    const allowed = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
    if (!allowed.has(req.headers.get("host") ?? "")) return new Response("Forbidden", { status: 403 });
    const { pathname } = new URL(req.url);
    const action = /^\/api\/calls\/(\d+)\/(hangup|delete)$/.exec(pathname);
    if (action) return operatorAction(req, action[1]!, action[2]!, allowed);
    const read = readApi(req, pathname);
    if (read) return read;
    if (pathname === "/") {
      return new Response(page, {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }
    if (pathname === "/api/snapshot") return Response.json(dashboardState(db));
    if (pathname === "/events") {
      let controller: ReadableStreamDefaultController<Uint8Array>;
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
          // Bring everyone else up to the same moment, so later updates continue from this snapshot.
          // One read transaction: a call that came and went between two reads would be missed.
          const { snapshot, update } = db.transaction(() => ({ snapshot: dashboardState(db), update: changes() }))();
          broadcast(update);
          send(c, event(snapshot));
          clients.add(c);
        },
        cancel() {
          clients.delete(controller);
        },
      });
      return new Response(stream, {
        headers: { "Content-Type": "text/event-stream", Connection: "keep-alive" },
      });
    }
    return new Response("Not found", { status: 404 });
  }

  /** Read-only endpoints, fetched as the operator navigates. */
  function readApi(req: Request, pathname: string): Response | null {
    const fail = (status: number, error: string) => Response.json({ error }, { status });
    const url = new URL(req.url);
    try {
      if (pathname === "/api/history") {
        return Response.json(
          historyPage(db, {
            before: url.searchParams.get("before") ?? undefined,
            limit: Number(url.searchParams.get("limit") ?? 50),
          }),
        );
      }
      if (pathname === "/api/search") return Response.json(searchCalls(db, url.searchParams.get("q") ?? ""));
      const one = /^\/api\/calls\/(\d+)(\/transcript\.md)?$/.exec(pathname);
      if (!one) return null;
      if (!one[2]) return Response.json(callDetail(db, one[1]!));
      const headers: Record<string, string> = {
        "Content-Type": "text/markdown; charset=utf-8",
      };
      if (url.searchParams.has("download"))
        headers["Content-Disposition"] = `attachment; filename="ring-call-${one[1]}.md"`;
      return new Response(transcriptMarkdown(db, one[1]!), { headers });
    } catch (err) {
      return err instanceof RingError ? fail(404, err.message) : fail(500, (err as Error).message);
    }
  }

  async function operatorAction(req: Request, callId: string, action: string, hosts: Set<string>): Promise<Response> {
    const fail = (status: number, error: string) => Response.json({ error }, { status });
    if (req.method !== "POST") return fail(405, "Use POST.");
    if (req.headers.get("x-ring-token") !== token) return fail(403, "Missing or wrong operator token.");
    const origin = req.headers.get("origin");
    if (origin && !hosts.has(origin.replace(/^https?:\/\//, ""))) return fail(403, "Cross-origin request refused.");
    let reason = "";
    let confirm = "";
    try {
      const body = (await req.json()) as { reason?: unknown; confirm?: unknown };
      if (typeof body.reason === "string") reason = body.reason.trim().slice(0, 500);
      if (typeof body.confirm === "string") confirm = body.confirm;
    } catch {
      // No body: no reason.
    }
    try {
      if (action === "delete") {
        // Deletion is permanent: the request must name the call it means to delete.
        if (confirm !== callId) return fail(400, `Confirm by sending {"confirm": "${callId}"}.`);
        deleteCall(db, callId);
        deleteCallFiles(callId, db.filename);
      } else operatorHangup(db, callId, reason);
      broadcast(); // Our own writes don't change data_version, so push the update directly.
      return Response.json({ ok: true });
    } catch (err) {
      return err instanceof RingError ? fail(409, err.message) : fail(500, (err as Error).message);
    }
  }

  return {
    url: `http://127.0.0.1:${server.port}`,
    server,
    stop() {
      clearInterval(poll);
      clearInterval(sweeper);
      clearInterval(heartbeat);
      server.stop(true);
    },
  };
}
