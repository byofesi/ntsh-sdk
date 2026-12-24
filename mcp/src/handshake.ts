/**
 * MCP versions from before 2026-07-28. Their apps agree on a version once, in
 * an `initialize` handshake, instead of naming it on every request.
 *
 * To drop one, delete it from HANDSHAKE_VERSIONS. To drop them all, delete this
 * file and its test, then the lines that use it in protocol.ts and
 * test/versions.mjs.
 */

import { ResourceNotFound, RpcError, SERVER_INFO_META, isObject, type Call, type Params, type Result } from "./rpc.js";

/** Newest first: an app that asks for a version not listed is offered the first. */
export const HANDSHAKE_VERSIONS = ["2025-11-25", "2025-06-18"];

const RESOURCE_NOT_FOUND = -32002;

async function initialize(call: Call, params: Params): Promise<Result> {
  const { capabilities, instructions, _meta: meta } = await call("server/discover", {});
  const asked = params.protocolVersion;
  return {
    protocolVersion: typeof asked === "string" && HANDSHAKE_VERSIONS.includes(asked) ? asked : HANDSHAKE_VERSIONS[0],
    capabilities,
    serverInfo: isObject(meta) ? meta[SERVER_INFO_META] : undefined,
    instructions,
  };
}

/** Turns a handler's answer, written for the newest version, into the older form. */
async function converted(answer: Promise<Result>): Promise<Result> {
  try {
    const { ttlMs: _ttlMs, cacheScope: _cacheScope, ...result } = await answer;
    return result;
  } catch (err) {
    if (err instanceof ResourceNotFound) throw new RpcError(RESOURCE_NOT_FOUND, err.message, err.data);
    throw err;
  }
}

/**
 * Serves one app's connection. The returned function answers a request that
 * names no version, or returns undefined when no handshake has opened the
 * connection.
 */
export function handshakeSession(call: Call): (method: string, params: Params) => Promise<Result> | undefined {
  let open = false;
  return (method, params) => {
    if (method === "initialize") {
      open = true;
      return initialize(call, params);
    }
    if (method === "ping") return Promise.resolve({});
    return open ? converted(call(method, params)) : undefined;
  };
}
