/** JSON-RPC pieces shared by every MCP version. */

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;

/** Key in a result's `_meta` that identifies this server. */
export const SERVER_INFO_META = "io.modelcontextprotocol/serverInfo";

/** A JSON-RPC error to return to the client. */
export class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
  }
}

export class ResourceNotFound extends RpcError {
  constructor(uri: unknown) {
    super(INVALID_PARAMS, "Resource not found", { uri });
  }
}

export type Params = Record<string, unknown>;
export type Result = Record<string, unknown>;
export type Handler = (params: Params) => Promise<Result>;
/** Runs the handler for a method. */
export type Call = (method: string, params: Params) => Promise<Result>;

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
