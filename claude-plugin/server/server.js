/** MCP request handlers. */
import { VERSIONS } from "./protocol.js";
import { INVALID_PARAMS, ResourceNotFound, RpcError, SERVER_INFO_META } from "./rpc.js";
import { readResource, RESOURCE_BY_URI, RESOURCES, Session, TOOL_BY_NAME, TOOLS } from "./tools.js";
const HOUR_MS = 3_600_000;
export const INSTRUCTIONS = [
    "NTSH holds the person's private, end-to-end encrypted records: profiles (the people in their household), contacts, journal entries, stays (trips and relocations), expenses, property maintenance, forecasts (verifiable predictions that agents make and track) and resources (household procedures, checklists, rules and other reference material). Only this plug-in, on the person's computer, can read them.",
    "Search before writing. To update or delete a record, pass its id and the updated_at from your latest search or write of it; never guess ids.",
    "Updates only add: fields you leave out stay as they are and list items are added. Stored values change only when named in overwrite; remove takes items out of lists; clear empties fields. When a call says nothing was saved, fix what it lists and call again.",
    "Dates are YYYY-MM-DD in the person's local calendar; if you are unsure of today's date, ask. Money amounts are in normal units (12.50) with a 3-letter currency code.",
    "Save what the person asks you to keep or clearly expects you to keep. Delete only when they ask. Tell them when a result says their balance has run out or NTSH needs setting up, because only they can fix it.",
].join("\n");
export function handlers(version, session = new Session()) {
    return {
        "server/discover": async () => ({
            supportedVersions: VERSIONS,
            capabilities: { tools: {}, resources: {} },
            instructions: INSTRUCTIONS,
            _meta: { [SERVER_INFO_META]: { name: "ntsh", title: "NTSH", version } },
            ttlMs: HOUR_MS,
            cacheScope: "public",
        }),
        "tools/list": async () => ({ tools: TOOLS.map((t) => t.definition), ttlMs: HOUR_MS, cacheScope: "public" }),
        "tools/call": async (params) => {
            const tool = typeof params.name === "string" ? TOOL_BY_NAME.get(params.name) : undefined;
            if (!tool)
                throw new RpcError(INVALID_PARAMS, `Unknown tool: ${String(params.name)}`);
            const args = params.arguments ?? {};
            if (typeof args !== "object" || args === null || Array.isArray(args))
                throw new RpcError(INVALID_PARAMS, "arguments must be an object");
            return { ...(await tool.run(session, args)) };
        },
        "resources/list": async () => ({
            resources: RESOURCES.map(({ uri, name, title, description }) => ({ uri, name, title, description, mimeType: "text/markdown" })),
            ttlMs: HOUR_MS,
            cacheScope: "public",
        }),
        "resources/templates/list": async () => ({ resourceTemplates: [], ttlMs: HOUR_MS, cacheScope: "public" }),
        "resources/read": async (params) => {
            const resource = typeof params.uri === "string" ? RESOURCE_BY_URI.get(params.uri) : undefined;
            if (!resource)
                throw new ResourceNotFound(params.uri);
            return {
                contents: [{ uri: resource.uri, mimeType: "text/markdown", text: await readResource(resource, session) }],
                ttlMs: 0,
                cacheScope: "private",
            };
        },
    };
}
