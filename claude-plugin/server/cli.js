/** Terminal commands for the person: setup, status and recover. */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { ApiError, Client, ValidationError } from "./sdk/collection.js";
import { COMMAND, SETUP_COMMAND } from "./errors.js";
import { apiBaseUrl, KeysError, keyringPath, listRecoveryCopies, openRecoveryCopy, parseKeyringState, readKeyringState, writeKeyringState, } from "./store.js";
import { CONFIG_BY_TABLE, present, recordColumns } from "./tables.js";
import { credits } from "./tools.js";
export const CREATE_ACCOUNT_URL = "https://ntsh.fyi/create-account";
export const DOCS_URL = "https://ntsh.fyi/docs/mcp";
const say = (text = "") => process.stdout.write(`${text}\n`);
/** Reads answers from the terminal, or line by line from piped input. */
class Prompter {
    piped;
    async ask(question) {
        if (!process.stdin.isTTY)
            return this.nextPiped(question);
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try {
            return (await new Promise((resolve) => rl.question(question, resolve))).trim();
        }
        finally {
            rl.close();
        }
    }
    /** Reads without echoing. Pasted multi-line JSON is read until its braces close. */
    async askHidden(question) {
        if (!process.stdin.isTTY)
            return this.nextPiped(question);
        process.stdout.write(question);
        const stdin = process.stdin;
        return new Promise((resolve) => {
            let value = "";
            const open = () => (value.match(/{/g)?.length ?? 0) - (value.match(/}/g)?.length ?? 0);
            const finish = () => {
                stdin.removeListener("data", onData);
                stdin.setRawMode(false);
                stdin.pause();
                say(value ? `(received ${value.length} characters)` : "");
                resolve(value.trim());
            };
            const onData = (chunk) => {
                for (const ch of chunk.replace(/\x1b\[20[01]~/g, "")) {
                    if (ch === "\u0003") {
                        stdin.setRawMode(false);
                        say();
                        process.exit(130);
                    }
                    if (ch === "\r" || ch === "\n") {
                        if (value.trim() && open() <= 0)
                            return finish();
                        continue;
                    }
                    if (ch === "\u007f" || ch === "\b")
                        value = value.slice(0, -1);
                    else if (ch >= " ")
                        value += ch;
                }
            };
            stdin.setRawMode(true);
            stdin.setEncoding("utf8");
            stdin.resume();
            stdin.on("data", onData);
        });
    }
    async nextPiped(question) {
        process.stdout.write(question);
        if (!this.piped) {
            let text = "";
            for await (const chunk of process.stdin)
                text += chunk;
            this.piped = text.split(/\r?\n/);
        }
        say();
        return (this.piped.shift() ?? "").trim();
    }
}
/** Accepts keys text (JSON), a bare root key, or the path of a keys file. */
export function parseKeysInput(input) {
    let text = input.trim();
    const unquoted = text.replace(/^["']|["']$/g, "");
    if (!text.startsWith("{") && !/^[0-9a-fA-F]{64}$/.test(text)) {
        if (!unquoted || !existsSync(unquoted))
            throw new KeysError("that is neither NTSH keys nor the path of a keys file");
        text = readFileSync(unquoted, "utf8").replace(/^﻿/, "").trim();
    }
    if (/^[0-9a-fA-F]{64}$/.test(text))
        return { rootKey: text.toLowerCase(), authVersion: 1, encryptionVersion: 1 };
    let json;
    try {
        json = JSON.parse(text);
    }
    catch {
        throw new KeysError("the keys text is incomplete; copy all of it, from { to }");
    }
    return parseKeyringState(json);
}
async function checkKeys(state) {
    try {
        const client = await Client.fromState(state, { baseUrl: apiBaseUrl() });
        return { account: await client.account() };
    }
    catch (err) {
        if (err instanceof ApiError && err.code === "AU001")
            return { problem: "These keys do not match an NTSH account." };
        if (err instanceof ApiError)
            return { problem: `NTSH replied: ${err.message}.` };
        return { problem: "NTSH could not be reached. Check the internet connection and try again." };
    }
}
function openInBrowser(url) {
    const [command, args] = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
    try {
        spawn(command, args, { stdio: "ignore", detached: true, windowsHide: true }).on("error", () => { }).unref();
    }
    catch {
        // The address is printed as well.
    }
}
const sameKeys = (a, b) => a.rootKey === b.rootKey && a.authVersion === b.authVersion && a.encryptionVersion === b.encryptionVersion;
export async function setup(prompter = new Prompter()) {
    const path = keyringPath();
    say("NTSH setup");
    say(`Keys file on this computer: ${path}`);
    say();
    let existing;
    try {
        existing = readKeyringState(path);
    }
    catch (err) {
        say(`The keys file there cannot be used (${err instanceof Error ? err.message : String(err)}). If you continue, it is kept as a backup.`);
    }
    if (existing) {
        const check = await checkKeys(existing);
        if (check.account) {
            say(`This computer already uses NTSH account ${check.account.id} (balance ${credits(check.account.balance)} credits).`);
            const answer = await prompter.ask("Switch this computer to different keys? The current keys file is kept as a backup. [y/N] ");
            if (!/^y(es)?$/i.test(answer)) {
                say("Nothing changed.");
                return 0;
            }
        }
        else {
            say(`The keys file there did not work: ${check.problem} If you continue, it is kept as a backup.`);
        }
        say();
    }
    say("Do you already have NTSH keys?");
    say("  1  Yes, I have my keys");
    say(`  2  No, create an account first (opens ${CREATE_ACCOUNT_URL})`);
    let choice = "";
    for (let i = 0; i < 3 && choice !== "1" && choice !== "2"; i++)
        choice = await prompter.ask("Choose 1 or 2: ");
    if (choice !== "1" && choice !== "2") {
        say("Setup stopped; nothing was saved.");
        return 1;
    }
    if (choice === "2") {
        openInBrowser(CREATE_ACCOUNT_URL);
        say(`Your browser should now show ${CREATE_ACCOUNT_URL}`);
        say("Create your account there and save your keys, then come back here.");
    }
    say();
    for (let attempt = 0; attempt < 3; attempt++) {
        const input = await prompter.askHidden("Paste your keys, or the path of your keys file, then press Enter (hidden): ");
        if (!input)
            continue;
        let state;
        try {
            state = parseKeysInput(input);
        }
        catch (err) {
            say(`That did not work: ${err instanceof Error ? err.message : String(err)}.`);
            continue;
        }
        say("Checking with NTSH…");
        const check = await checkKeys(state);
        if (!check.account) {
            say(`${check.problem} Nothing was saved.`);
            continue;
        }
        if (existing && sameKeys(existing, state)) {
            say("These are the keys this computer already uses. Nothing changed.");
            return 0;
        }
        const backup = writeKeyringState(state, path);
        say();
        say(`Done. This computer now uses NTSH account ${check.account.id}.`);
        if (backup)
            say(`The previous keys file was kept as ${backup}`);
        say(`Balance: ${credits(check.account.balance)} credits. Add credits: ${check.account.payment_url}`);
        say();
        say("Keep a copy of your keys somewhere safe, such as a password manager. Anyone who has them can read your NTSH records, and without them nobody can recover your records.");
        say(`Next, add NTSH to your AI app: ${DOCS_URL}`);
        return 0;
    }
    say("Setup stopped; nothing was saved.");
    return 1;
}
async function clientOrExplain() {
    let state;
    try {
        state = readKeyringState();
    }
    catch (err) {
        say(`The keys file at ${keyringPath()} cannot be used: ${err instanceof Error ? err.message : String(err)}. Run: ${SETUP_COMMAND}`);
        return undefined;
    }
    if (!state) {
        say(`NTSH is not set up on this computer. Run: ${SETUP_COMMAND}`);
        return undefined;
    }
    return Client.fromState(state, { baseUrl: apiBaseUrl() });
}
export async function status() {
    say(`Keys file: ${keyringPath()}`);
    const client = await clientOrExplain();
    if (!client)
        return 1;
    const check = await checkKeys(client.keyring.toState());
    if (!check.account) {
        say(check.problem);
        return 1;
    }
    say(`Account: ${check.account.id}`);
    say(`Balance: ${credits(check.account.balance)} credits`);
    say(`Add credits: ${check.account.payment_url}`);
    return 0;
}
/** Every writable column the copy holds, so a restored record keeps them all. */
function copyColumns(copy) {
    const c = CONFIG_BY_TABLE.get(copy.table);
    const out = {};
    for (const column of recordColumns(c)) {
        const value = copy.columns[column];
        if (typeof value === "string")
            out[column] = value;
    }
    return out;
}
export async function recover(args, prompter = new Prompter()) {
    const client = await clientOrExplain();
    if (!client)
        return 1;
    const copies = listRecoveryCopies();
    if (!copies.length) {
        say("There are no recovery copies on this computer.");
        return 0;
    }
    const describe = async (copy) => {
        const c = CONFIG_BY_TABLE.get(copy.table);
        try {
            const payload = await openRecoveryCopy(client.keyring, copy);
            return { c, shown: present(c, { ...copy.columns, id: copy.id, created_at: copy.created_at, updated_at: copy.updated_at, payload }, new Map()), payload };
        }
        catch {
            return { c, shown: undefined, payload: undefined };
        }
    };
    if (!args.length) {
        say("Records the NTSH plug-in changed or deleted, newest first:");
        for (const [i, copy] of copies.entries()) {
            const { c, shown } = await describe(copy);
            const when = new Date(copy.saved_at).toLocaleString();
            say(`  ${i + 1}. ${when} · ${copy.reason} ${c.noun} · ${shown ? c.label(shown) : "(cannot be opened with these keys)"}`);
        }
        say();
        say(`To see one and restore it, run: ${COMMAND} recover <number>`);
        return 0;
    }
    const index = Number(args[0]) - 1;
    const copy = copies[index];
    if (!Number.isInteger(index) || !copy) {
        say(`There is no recovery copy number ${args[0]}. Run without a number to list them.`);
        return 1;
    }
    const { c, shown, payload } = await describe(copy);
    if (!shown || !payload) {
        say("This copy cannot be opened with the keys on this computer.");
        return 1;
    }
    say(`${copy.reason === "deleted" ? "Deleted" : "Earlier version of"} ${c.noun}, saved ${new Date(copy.saved_at).toLocaleString()}:`);
    say(JSON.stringify(shown, null, 2));
    say();
    const answer = await prompter.ask(`Save this as a new ${c.noun}? It gets a new id; nothing existing is changed. [y/N] `);
    if (!/^y(es)?$/i.test(answer)) {
        say("Nothing changed.");
        return 0;
    }
    const columns = copyColumns(copy);
    const collection = client.collection(copy.table);
    try {
        let ref;
        try {
            ref = await collection.create(payload, columns);
        }
        catch (err) {
            if (!(err instanceof ApiError && err.code === "FK001" && columns.profile_id))
                throw err;
            delete columns.profile_id;
            ref = await collection.create(payload, columns);
            say("Its profile no longer exists, so it was saved without one.");
        }
        say(`Saved as a new ${c.noun} with id ${ref.id}.`);
        return 0;
    }
    catch (err) {
        if (err instanceof ValidationError)
            say(`It could not be saved: ${err.problems.join("; ")}`);
        else if (err instanceof ApiError)
            say(`It could not be saved. NTSH replied: ${err.message}`);
        else
            say(`It could not be saved: ${err instanceof Error ? err.message : String(err)}`);
        return 1;
    }
}
