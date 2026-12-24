// Speaks to the plug-in as an app on any MCP version it supports.
import { PassThrough } from "node:stream";
import { HANDSHAKE_VERSIONS } from "../dist/handshake.js";
import { serve, VERSIONS, VERSION_META } from "../dist/protocol.js";
import { handlers } from "../dist/server.js";

export const ALL_VERSIONS = [...VERSIONS, ...HANDSHAKE_VERSIONS];

/** What an app on this version sends first, and what it adds to each request. */
export function appOn(version) {
  if (HANDSHAKE_VERSIONS.includes(version)) {
    const clientInfo = { name: "test-app", version: "1.0.0" };
    return {
      opening: [
        { jsonrpc: "2.0", id: "open", method: "initialize", params: { protocolVersion: version, capabilities: {}, clientInfo } },
        { jsonrpc: "2.0", method: "notifications/initialized" },
      ],
      params: (params = {}) => params,
    };
  }
  const _meta = { [VERSION_META]: version, "io.modelcontextprotocol/clientCapabilities": {} };
  return {
    opening: [{ jsonrpc: "2.0", id: "open", method: "server/discover", params: { _meta } }],
    params: (params = {}) => ({ ...params, _meta }),
  };
}

/** Sends messages (or raw lines) and returns the answers by request id. */
export async function exchange(messages, using = handlers("0.0.0")) {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = "";
  output.on("data", (chunk) => (text += chunk));
  const done = serve(using, input, output);
  for (const m of messages) input.write(typeof m === "string" ? `${m}\n` : `${JSON.stringify(m)}\n`);
  input.end();
  await done;
  return Object.fromEntries(text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)).map((m) => [String(m.id), m]));
}

/** Opens as an app on this version, sends [method, params] pairs, and returns the opening answer followed by theirs. */
export async function ask(version, requests, using) {
  const app = appOn(version);
  const sent = requests.map(([method, params], id) => ({ jsonrpc: "2.0", id, method, params: app.params(params) }));
  const answers = await exchange([...app.opening, ...sent], using);
  return [answers.open, ...sent.map((m) => answers[m.id])];
}
