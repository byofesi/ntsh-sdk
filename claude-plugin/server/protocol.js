/**
 * Model Context Protocol over stdio: newline-delimited JSON-RPC 2.0 where every
 * request names its protocol version in `_meta`. Apps on versions from before
 * that open with a handshake instead; handshake.ts serves those.
 *
 * To support a new version, add it to VERSIONS and have the handlers answer in
 * its form. Where an older version differs, convert the answer for that version.
 */
import { createInterface } from "node:readline";
import { handshakeSession } from "./handshake.js";
import { INTERNAL_ERROR, INVALID_PARAMS, INVALID_REQUEST, METHOD_NOT_FOUND, PARSE_ERROR, RpcError, isObject, } from "./rpc.js";
/** Newest first. */
export const VERSIONS = ["2026-07-28"];
export const VERSION_META = "io.modelcontextprotocol/protocolVersion";
export const UNSUPPORTED_PROTOCOL_VERSION = -32022;
/** The version a request names, if any. */
function namedVersion(params) {
    return isObject(params._meta) ? params._meta[VERSION_META] : undefined;
}
/** Rejects requests that do not name a supported protocol version. */
function checkVersion(params) {
    const requested = namedVersion(params);
    if (typeof requested !== "string") {
        throw new RpcError(INVALID_PARAMS, `Each request must name its protocol version in _meta["${VERSION_META}"]. Supported: ${VERSIONS.join(", ")}`);
    }
    if (!VERSIONS.includes(requested)) {
        throw new RpcError(UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", { supported: VERSIONS, requested });
    }
}
/**
 * Serves requests from `input` until it closes. Requests run concurrently and
 * each response is written as one line once its handler finishes.
 */
export function serve(handlers, input = process.stdin, output = process.stdout) {
    const write = (message) => output.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    const inFlight = new Set();
    /** Requests the app still wants answered. */
    const awaited = new Set();
    const call = async (method, params) => {
        const handler = Object.hasOwn(handlers, method) ? handlers[method] : undefined;
        if (!handler)
            throw new RpcError(METHOD_NOT_FOUND, `Method not found: ${method}`);
        return handler(params);
    };
    const current = async (method, params) => {
        checkVersion(params);
        return { resultType: "complete", ...(await call(method, params)) };
    };
    const older = handshakeSession(call);
    const answer = (method, params) => (namedVersion(params) === undefined ? older(method, params) : undefined) ?? current(method, params);
    async function handle(line) {
        let message;
        try {
            message = JSON.parse(line);
        }
        catch {
            write({ id: null, error: { code: PARSE_ERROR, message: "Parse error" } });
            return;
        }
        if (!isObject(message)) {
            write({ id: null, error: { code: INVALID_REQUEST, message: "Invalid Request" } });
            return;
        }
        const { id, method } = message;
        const params = isObject(message.params) ? message.params : {};
        // Notifications and responses need no reply.
        if (typeof method !== "string" || id === undefined) {
            if (method === "notifications/cancelled")
                awaited.delete(params.requestId);
            return;
        }
        if (typeof id !== "string" && typeof id !== "number") {
            write({ id: null, error: { code: INVALID_REQUEST, message: "Invalid Request" } });
            return;
        }
        awaited.add(id);
        // A cancelled request still finishes, but some apps take an answer to it as a fault.
        const reply = (outcome) => {
            if (awaited.delete(id))
                write({ id, ...outcome });
        };
        try {
            reply({ result: await answer(method, params) });
        }
        catch (err) {
            const error = err instanceof RpcError ? err : new RpcError(INTERNAL_ERROR, "Internal error");
            if (!(err instanceof RpcError))
                process.stderr.write(`ntsh-mcp: ${err instanceof Error ? err.stack : String(err)}\n`);
            reply({ error: { code: error.code, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) } });
        }
    }
    return new Promise((resolve) => {
        const lines = createInterface({ input, crlfDelay: Infinity });
        lines.on("line", (line) => {
            if (!line.trim())
                return;
            const task = handle(line).finally(() => inFlight.delete(task));
            inFlight.add(task);
        });
        lines.on("close", () => {
            void Promise.allSettled([...inFlight]).then(() => resolve());
        });
    });
}
