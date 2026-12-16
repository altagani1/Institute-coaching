import net from "node:net";

/**
 * Latency-injecting TCP proxy for the integration rig — production-shaped
 * app→DB round trips over the local testcontainer.
 *
 * Why: locally the rig's Postgres answers in ~0 ms, so connection-pool
 * starvation NEVER reproduces (the pool queue drains in microseconds). In
 * production every statement of every interactive transaction pays a real
 * Supavisor round trip (~20–60 ms under load even with functions pinned
 * in-region, `sin1` ↔ Supabase `ap-southeast-1`; ~200 ms unpinned from
 * `iad1`). This proxy sits between `pg` and the container and delays each
 * client→server segment by `latencyMs`, which adds exactly one `latencyMs`
 * per protocol round trip — the dimension that starved the pool in the
 * first-login P2028 incident.
 *
 * It also counts frontend wire frames, giving ground-truth per-burst
 * measurements (no app instrumentation):
 * - `begins` / `commits` — interactive transactions started/committed
 *   (`@prisma/adapter-pg` issues BEGIN/COMMIT as simple-query `Q` frames);
 * - `simpleQueries` — `Q` frames (BEGIN/COMMIT/unparameterized SQL);
 * - `parses` — extended-protocol `P` frames (one per parameterized statement);
 * - `syncs` — extended-protocol `S` frames (≈ round trips beyond `Q` ones).
 *
 * Statements ≈ `simpleQueries + parses`; round trips ≈ `simpleQueries +
 * syncs` (node-postgres writes P/B/D/E/S as one segment).
 */

export interface ProxyStats {
  begins: number;
  commits: number;
  simpleQueries: number;
  parses: number;
  syncs: number;
  connections: number;
}

export interface LatencyProxy {
  port: number;
  /** Snapshot of counters since start/last reset. */
  stats(): ProxyStats;
  resetStats(): void;
  setLatency(ms: number): void;
  close(): Promise<void>;
}

function emptyStats(): ProxyStats {
  return { begins: 0, commits: 0, simpleQueries: 0, parses: 0, syncs: 0, connections: 0 };
}

/** Incremental frontend-frame parser (handles the untyped startup message). */
class FrontendFrameCounter {
  private buffer = Buffer.alloc(0);
  private sawStartup = false;

  constructor(private readonly stats: ProxyStats) {}

  push(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (!this.sawStartup) {
        // Startup / SSLRequest / CancelRequest: length(4) + payload, no type.
        if (this.buffer.length < 4) return;
        const len = this.buffer.readUInt32BE(0);
        if (this.buffer.length < len) return;
        // SSLRequest (80877103) is followed by ANOTHER untyped startup only
        // after the server's one-byte reply; the rig never negotiates TLS,
        // so treat any non-SSLRequest untyped frame as the real startup.
        const code = len >= 8 ? this.buffer.readUInt32BE(4) : 0;
        if (code !== 80877103) this.sawStartup = true;
        this.buffer = this.buffer.subarray(len);
        continue;
      }
      if (this.buffer.length < 5) return;
      const type = this.buffer[0];
      const len = this.buffer.readUInt32BE(1);
      if (this.buffer.length < 1 + len) return;
      const payload = this.buffer.subarray(5, 1 + len);
      if (type === 0x51 /* Q */) {
        this.stats.simpleQueries += 1;
        const sql = payload.toString("utf8").replace(/\0+$/, "").trimStart().toUpperCase();
        if (sql.startsWith("BEGIN")) this.stats.begins += 1;
        else if (sql.startsWith("COMMIT")) this.stats.commits += 1;
      } else if (type === 0x50 /* P */) {
        this.stats.parses += 1;
        // Parse payload: name\0 query\0 …
        const nameEnd = payload.indexOf(0);
        const queryEnd = payload.indexOf(0, nameEnd + 1);
        const sql = payload
          .subarray(nameEnd + 1, queryEnd === -1 ? payload.length : queryEnd)
          .toString("utf8")
          .trimStart()
          .toUpperCase();
        if (sql.startsWith("BEGIN")) this.stats.begins += 1;
        else if (sql.startsWith("COMMIT")) this.stats.commits += 1;
      } else if (type === 0x53 /* S */) {
        this.stats.syncs += 1;
      }
      this.buffer = this.buffer.subarray(1 + len);
    }
  }
}

/**
 * Start the proxy on an ephemeral local port. Latency is applied to
 * client→server segments only (order-preserving per connection), so each
 * request/response round trip costs `latencyMs` regardless of response size —
 * the same shape as a symmetric RTT/2+RTT/2 link for a request/reply protocol.
 */
export async function startLatencyProxy(options: {
  targetHost: string;
  targetPort: number;
  latencyMs: number;
}): Promise<LatencyProxy> {
  let { latencyMs } = options;
  // Mutated in place — per-connection frame counters hold a reference, and
  // pool connections outlive resetStats() calls.
  const stats = emptyStats();
  const sockets = new Set<net.Socket>();

  const server = net.createServer((client) => {
    stats.connections += 1;
    const upstream = net.connect(options.targetPort, options.targetHost);
    sockets.add(client);
    sockets.add(upstream);
    const counter = new FrontendFrameCounter(stats);

    // Order-preserving delayed forwarding: each segment is released
    // `latencyMs` after arrival, never before the previous segment.
    let lastRelease = 0;
    client.on("data", (chunk) => {
      counter.push(chunk);
      const release = Math.max(Date.now() + latencyMs, lastRelease);
      lastRelease = release;
      const delay = Math.max(release - Date.now(), 0);
      setTimeout(() => {
        if (!upstream.destroyed) upstream.write(chunk);
      }, delay);
    });
    upstream.on("data", (chunk) => {
      if (!client.destroyed) client.write(chunk);
    });

    const teardown = () => {
      sockets.delete(client);
      sockets.delete(upstream);
      client.destroy();
      upstream.destroy();
    };
    client.on("close", teardown);
    upstream.on("close", teardown);
    client.on("error", teardown);
    upstream.on("error", teardown);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("latency proxy failed to bind a local port");
  }

  return {
    port: address.port,
    stats: () => ({ ...stats }),
    resetStats: () => {
      stats.begins = 0;
      stats.commits = 0;
      stats.simpleQueries = 0;
      stats.parses = 0;
      stats.syncs = 0;
    },
    setLatency: (ms: number) => {
      latencyMs = ms;
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
