#!/usr/bin/env node
/** Entry point: serves MCP over stdio, or runs a terminal command. */
import { createRequire } from "node:module";
import { DOCS_URL, recover, setup, status } from "./cli.js";
import { COMMAND } from "./errors.js";
import { serve } from "./protocol.js";
import { handlers } from "./server.js";
const { version } = createRequire(import.meta.url)("../package.json");
const HELP = `ntsh-mcp ${version}: NTSH for AI apps

  ${COMMAND} setup              connect this computer to your NTSH account
  ${COMMAND} status             show the account and balance this computer uses
  ${COMMAND} recover [number]   list or restore records the plug-in changed or deleted

AI apps start the server themselves. How to add it to yours: ${DOCS_URL}`;
const [command, ...args] = process.argv.slice(2);
switch (command) {
    case undefined:
        if (process.stdin.isTTY)
            console.log(HELP);
        else
            await serve(handlers(version));
        break;
    case "serve":
        await serve(handlers(version));
        break;
    case "setup":
        process.exitCode = await setup();
        break;
    case "status":
        process.exitCode = await status();
        break;
    case "recover":
        process.exitCode = await recover(args);
        break;
    case "--version":
    case "-v":
        console.log(version);
        break;
    case "help":
    case "--help":
    case "-h":
        console.log(HELP);
        break;
    default:
        console.error(`Unknown command: ${command}\n\n${HELP}`);
        process.exitCode = 1;
}
