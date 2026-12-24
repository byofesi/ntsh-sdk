// The folder listed in Claude's directory must be the plug-in being released.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { TOOLS } from "../dist/tools.js";

const plugin = fileURLToPath(new URL("../../claude-plugin/", import.meta.url));
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const { version } = json(fileURLToPath(new URL("../package.json", import.meta.url)));

test("the Claude plugin has this version (if not: npm run claude-plugin)", () => {
  assert.equal(json(join(plugin, ".claude-plugin/plugin.json")).version, version);
  assert.equal(json(join(plugin, "package.json")).version, version);
});

test("the Claude plugin starts on its own and offers the same tools", async () => {
  const { command, args } = json(join(plugin, ".mcp.json")).mcpServers.ntsh;
  assert.equal(command, "node");
  const home = mkdtempSync(join(tmpdir(), "ntsh-claude-plugin-"));
  const child = spawn(process.execPath, args.map((a) => a.replace("${CLAUDE_PLUGIN_ROOT}", plugin)), {
    cwd: home,
    env: { ...process.env, NTSH_HOME: home },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const ask = async (id, method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return JSON.parse((await lines.next()).value).result;
  };
  try {
    const hello = await ask(1, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    assert.equal(hello.serverInfo.version, version);
    const { tools } = await ask(2, "tools/list", {});
    assert.deepEqual(tools, JSON.parse(JSON.stringify(TOOLS.map((t) => t.definition))));
    const account = await ask(3, "tools/call", { name: "check_account", arguments: {} });
    assert.match(account.content[0].text, /not set up on this computer/);
  } finally {
    child.kill();
  }
});
