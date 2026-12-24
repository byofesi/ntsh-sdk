/**
 * Turns failures into messages that say whether anything was saved, what is
 * wrong and what to do next.
 */
import { ApiError, ValidationError } from "./sdk/collection.js";
/**
 * How the person runs this plug-in in a terminal. PowerShell blocks plain npx
 * by default, and takes an unquoted @ntsh.fyi for syntax of its own.
 */
export const COMMAND = `${process.platform === "win32" ? "npx.cmd" : "npx"} -y "@ntsh.fyi/mcp"`;
export const SETUP_COMMAND = `${COMMAND} setup`;
/** A failure whose message is ready to show the model. */
export class ToolFailure extends Error {
}
export class NotSetUp extends ToolFailure {
    constructor(detail) {
        super(`NTSH is not set up on this computer${detail ? ` (${detail})` : ""}. Nothing was read or saved. ` +
            `Ask the person to run \`${SETUP_COMMAND}\` in a terminal; it connects this computer to their NTSH account.`);
    }
}
const NOT_DONE = { read: "Nothing was read.", write: "Nothing was saved.", delete: "Nothing was deleted." };
const UNCLEAR = {
    read: "Nothing was read.",
    write: "It is unclear whether this was saved. Search for it before trying again, so it is not saved twice.",
    delete: "It is unclear whether this was deleted. Search for it before trying again.",
};
/** Validation problems, with "payload." prefixes removed. */
export function validationProblems(err) {
    return err.problems.map((p) => p.replace(/^payload\.?/, "") || p);
}
/** The refusal for a record over the size limit. */
export function tooLarge(detail, action = "write") {
    return `${NOT_DONE[action]} It is too large (${detail}). Shorten the text.`;
}
export function problemsMessage(problems, action = "write") {
    return `${NOT_DONE[action]} Fix the following and call again:\n${problems.map((p) => `- ${p}`).join("\n")}`;
}
/** Message for any failure while talking to NTSH. */
export function describeFailure(err, action, noun) {
    if (err instanceof ToolFailure)
        return err.message;
    if (err instanceof ValidationError)
        return problemsMessage(validationProblems(err), action);
    if (err instanceof ApiError) {
        const detail = err.errors[0];
        const message = detail?.message ?? "";
        switch (err.code) {
            case "IN001":
                return `${NOT_DONE[action]} The NTSH balance has run out (${message}). Tell the person: they need to add credits before NTSH can read or save anything.`;
            case "AU001":
                return `${NOT_DONE[action]} The NTSH keys on this computer are not accepted any more; they may have been changed elsewhere or the account deleted. Ask the person to run \`${SETUP_COMMAND}\` again.`;
            case "NF001":
                return `${NOT_DONE[action]} There is no ${noun} with that id. Use an id from a search result; ids of other kinds of records do not work here.`;
            case "FK001":
                return action === "delete"
                    ? `${NOT_DONE[action]} This profile still has contacts, journal entries, expenses or predictions linked to it. Move them to another profile or delete them first.`
                    : `${NOT_DONE[action]} The linked profile does not exist. Use search_profiles to find the right one.`;
            case "IM001":
                return `${NOT_DONE[action]} Journal entries can only be changed within 14 days of being created. Create a new entry instead; it can have the same date.`;
            case "PF001":
                return `${NOT_DONE[action]} The ${noun} changed while saving. Search for it again and repeat the change if it still makes sense.`;
            case "PL001":
                return tooLarge(message, action);
            case "JE001":
                return problemsMessage([`${detail?.field ? `${detail.field}: ` : ""}${message}`], action);
            case "RL001":
                return `${NOT_DONE[action]} NTSH is receiving too many requests right now. Wait a minute, then try again.`;
            case "SV001":
                return `${NOT_DONE[action]} NTSH is temporarily unavailable. Try again in a minute.`;
            default:
                return `${UNCLEAR[action]} NTSH replied: ${err.message}`;
        }
    }
    const name = err instanceof Error ? err.name : "";
    if (name === "TypeError" || name === "TimeoutError" || name === "AbortError") {
        return `NTSH could not be reached; check the internet connection. ${UNCLEAR[action]}`;
    }
    process.stderr.write(`ntsh-mcp: ${err instanceof Error ? err.stack : String(err)}\n`);
    return `Something went wrong in the NTSH plug-in (${err instanceof Error ? err.message : String(err)}). ${UNCLEAR[action]}`;
}
