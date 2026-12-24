// Refreshes ../claude-plugin, the folder Claude's directory lists. The directory
// wants a plugin to hold its own code instead of downloading it, so this copies
// the built plug-in and the SDK there and gives them this package's version.
// Run it with `npm run claude-plugin` for every release.

import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const { version } = JSON.parse(readFileSync(here("package.json"), "utf8"));
const plugin = "../claude-plugin/";

function copy(from, to) {
  mkdirSync(here(to), { recursive: true });
  for (const name of readdirSync(here(from)).filter((n) => n.endsWith(".js"))) {
    const code = readFileSync(here(from + name), "utf8")
      .replaceAll('"@ntsh.fyi/sdk"', '"./sdk/collection.js"')
      .replace(/\n\/\/# sourceMappingURL=.*\s*$/, "\n");
    writeFileSync(here(to + name), code);
  }
}

rmSync(here(`${plugin}server`), { recursive: true, force: true });
copy("dist/", `${plugin}server/`);
copy("node_modules/@ntsh.fyi/sdk/dist/", `${plugin}server/sdk/`);

for (const file of ["package.json", ".claude-plugin/plugin.json"]) {
  const json = JSON.parse(readFileSync(here(plugin + file), "utf8"));
  writeFileSync(here(plugin + file), `${JSON.stringify({ ...json, version }, null, 2)}\n`);
}
console.log(`claude-plugin/ now holds version ${version}`);
