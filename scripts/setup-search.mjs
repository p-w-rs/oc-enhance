// Downloads and checks the meaning-based search engine (about 290 MB, pinned checksums).
//   pixi run setup-search            into this checkout's .local/search (for tests)
//   pixi run setup-search --user     into your oc-enhance data folder (what the plugin uses; same as Settings → Enhance → Download)
// The archives are unpacked with the plugin's own bsdtar (tools/), set up first in the matching tools folder.
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { Backend } from "../plugin/backend.ts"
import { dataDirectory, PLUGIN_ID } from "../plugin/settings.ts"
import { ToolEnv } from "../plugin/toolenv.ts"

const root = resolve(fileURLToPath(new URL("..", import.meta.url)))
const user = process.argv.includes("--user")
const target = user ? join(dataDirectory(), "search") : join(root, ".local", "search")
const tools = new ToolEnv({ plugin: PLUGIN_ID, manifestDir: join(root, "tools"), dir: user ? join(dataDirectory(), "tools") : join(root, ".local", "test-tools") })
await tools.ensure(line => console.log(line))
const backend = new Backend(target, undefined, () => tools.bin("bsdtar"))
console.log(`Installing the search engine into ${target} ...`)
const timer = setInterval(async () => { const status = await backend.status(); if (status.installing) console.log(`  ${status.installing.step} (${status.installing.done + 1}/${status.installing.total})`) }, 5000)
try {
  await backend.install()
  const runtime = await backend.runtime()
  console.log(`Ready: ${runtime.colgrep}`)
} finally { clearInterval(timer) }
