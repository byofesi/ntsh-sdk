/**
 * Model Context Protocol over stdio, revision 2026-07-28: newline-delimited
 * JSON-RPC 2.0 where every request names its protocol version in `_meta`.
 */

import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

export const PROTOCOL_VERSION = "2026-07-28";
export const VERSION_META = "io.modelcontextprotocol/protocolVersion";

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;
export const UNSUPPORTED_PROTOCOL_VERSION = -32022;

/** A JSON-RPC error to return to the client. */
export class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
  }
}

export type Params = Record<string, unknown>;
export type Handler = (params: Params) => Promise<Record<string, unknown>>;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Rejects requests that do not carry a supported protocol version. */
function checkVersion(params: Params): void {
  const requested = isObject(params._meta) ? params._meta[VERSION_META] : undefined;
  if (requested !== PROTOCOL_VERSION) {
    throw new RpcError(UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", {
      supported: [PROTOCOL_VERSION],
      requested: typeof requested === "string" ? requested : "",
    });
  }
}

/**
 * Serves requests from `input` until it closes. Requests run concurrently and
 * each response is written as one line once its handler finishes.
 */
export function serve(
  handlers: Record<string, Handler>,
  input: Readable = process.stdin,
  output: Writable = process.stdout,
): Promise<void> {
  const write = (message: Record<string, unknown>) => output.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const inFlight = new Set<Promise<void>>();

  async function handle(line: string): Promise<void> {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      write({ id: null, error: { code: PARSE_ERROR, message: "Parse error" } });
      return;
    }
    if (!isObject(message)) {
      write({ id: null, error: { code: INVALID_REQUEST, message: "Invalid Request" } });
      return;
    }
    const { id, method } = message;
    // Notifications and responses need no reply.
    if (typeof method !== "string" || id === undefined) return;
    if (typeof id !== "string" && typeof id !== "number") {
      write({ id: null, error: { code: INVALID_REQUEST, message: "Invalid Request" } });
      return;
    }
    try {
      const params = isObject(message.params) ? message.params : {};
      checkVersion(params);
      const handler = Object.hasOwn(handlers, method) ? handlers[method] : undefined;
      if (!handler) throw new RpcError(METHOD_NOT_FOUND, `Method not found: ${method}`);
      write({ id, result: { resultType: "complete", ...(await handler(params)) } });
    } catch (err) {
      const error = err instanceof RpcError ? err : new RpcError(INTERNAL_ERROR, "Internal error");
      if (!(err instanceof RpcError)) process.stderr.write(`ntsh-mcp: ${err instanceof Error ? err.stack : String(err)}\n`);
      write({ id, error: { code: error.code, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) } });
    }
  }

  return new Promise((resolve) => {
    const lines = createInterface({ input, crlfDelay: Infinity });
    lines.on("line", (line) => {
      if (!line.trim()) return;
      const task = handle(line).finally(() => inFlight.delete(task));
      inFlight.add(task);
    });
    lines.on("close", () => {
      void Promise.allSettled([...inFlight]).then(() => resolve());
    });
  });
}
