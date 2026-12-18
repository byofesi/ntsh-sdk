/**
 * Files on the person's computer: the keys file and recovery copies of
 * records before they are changed or deleted.
 */

import { randomBytes } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_BASE_URL, open, seal, type Keyring, type KeyringState, type RecordTable, type StoredRecord } from "@ntsh.fyi/sdk";

export function keyringPath(): string {
  return process.env.NTSH_KEYRING || join(process.env.NTSH_HOME || join(homedir(), ".ntsh"), "keyring.json");
}

export function recoveryDir(): string {
  return join(dirname(keyringPath()), "recovery");
}

export function apiBaseUrl(): string {
  return process.env.NTSH_API_URL || DEFAULT_BASE_URL;
}

/** Sortable local-independent timestamp for file names. */
function stamp(): string {
  return new Date().toISOString().replace(/[-:]/g, "");
}

/** A keys file or keys text that cannot be used. */
export class KeysError extends Error {}

export function parseKeyringState(value: unknown): KeyringState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new KeysError("it is not NTSH keys");
  const v = value as Record<string, unknown>;
  if (typeof v.rootKey !== "string" || !/^[0-9a-fA-F]{64}$/.test(v.rootKey)) {
    throw new KeysError("its rootKey is missing or is not 64 hexadecimal characters");
  }
  for (const key of ["authVersion", "encryptionVersion"]) {
    const n = v[key];
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1) throw new KeysError(`its ${key} is not a whole number of 1 or more`);
  }
  return { rootKey: v.rootKey.toLowerCase(), authVersion: v.authVersion as number, encryptionVersion: v.encryptionVersion as number };
}

/** Reads the keys file; undefined when there is none. */
export function readKeyringState(path = keyringPath()): KeyringState | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  let json: unknown;
  try {
    json = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    throw new KeysError("it is not valid JSON");
  }
  return parseKeyringState(json);
}

/**
 * Writes the keys file readable only by the current user. An existing file is
 * first copied to a timestamped backup, which is never removed. Returns the
 * backup's path.
 */
export function writeKeyringState(state: KeyringState, path = keyringPath()): string | undefined {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let backup: string | undefined;
  if (existsSync(path)) {
    backup = `${path}.${stamp()}.bak`;
    copyFileSync(path, backup, constants.COPYFILE_EXCL);
  }
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(temp, path);
  return backup;
}

/** A record as it was before the plug-in changed or deleted it, still encrypted. */
export interface RecoveryCopy {
  file: string;
  format: 1;
  table: RecordTable;
  id: string;
  reason: "deleted" | "changed";
  saved_at: string;
  created_at: string;
  updated_at: string;
  columns: Record<string, unknown>;
  payload: string;
  wrapped_dek: string;
}

/**
 * Seals a copy of a record for this account's key and writes it before the
 * record is changed or deleted. Throws if the copy cannot be written, so the
 * change does not go ahead without it.
 */
export async function saveRecoveryCopy(
  keyring: Keyring,
  table: RecordTable,
  record: StoredRecord<unknown>,
  reason: RecoveryCopy["reason"],
): Promise<string> {
  const { payload, metadata: _metadata, id, created_at, updated_at, ...columns } = record;
  const envelope = await seal(payload, [keyring.publicKey]);
  const dir = join(recoveryDir(), table);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The random part keeps copies of one record made in the same millisecond apart.
  const file = join(dir, `${stamp()}-${id}-${randomBytes(4).toString("hex")}.json`);
  const copy: Omit<RecoveryCopy, "file"> = {
    format: 1,
    table,
    id,
    reason,
    saved_at: new Date().toISOString(),
    created_at,
    updated_at,
    columns,
    payload: envelope.payload,
    wrapped_dek: envelope.wrappedDeks[0],
  };
  writeFileSync(file, `${JSON.stringify(copy, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  return file;
}

/** Recovery copies, newest first. Unreadable files are skipped. */
export function listRecoveryCopies(): RecoveryCopy[] {
  const out: RecoveryCopy[] = [];
  let tables: string[];
  try {
    tables = readdirSync(recoveryDir());
  } catch {
    return out;
  }
  for (const table of tables) {
    let files: string[];
    try {
      files = readdirSync(join(recoveryDir(), table)).filter((f) => f.endsWith(".json"));
    } catch {
      continue;
    }
    for (const name of files) {
      const file = join(recoveryDir(), table, name);
      try {
        const copy = JSON.parse(readFileSync(file, "utf8")) as RecoveryCopy;
        if (copy.format === 1 && copy.table === table) out.push({ ...copy, file });
      } catch {
        // Not a recovery copy.
      }
    }
  }
  return out.sort((a, b) => b.saved_at.localeCompare(a.saved_at));
}

export async function openRecoveryCopy(keyring: Keyring, copy: RecoveryCopy): Promise<Record<string, unknown>> {
  return open<Record<string, unknown>>(copy.payload, copy.wrapped_dek, await keyring.privateKeys());
}
