#!/usr/bin/env node
/**
 * path-memory statusline launcher for Claude Code.
 *
 * Plugins cannot register a statusLine themselves; wire this file up once in
 * your user settings (~/.claude/settings.json):
 *
 *   "statusLine": {
 *     "type": "command",
 *     "command": "node \"<plugin-root>/bin/cc-statusline.js\""
 *   }
 *
 * It renders the same footer format as the Pi host:
 *   Agent: <name> · memory <layers> · rev <n> · <health>
 *
 * The statusline module is side-effect free on import (sandbox iron rule),
 * so this launcher calls its exported main() explicitly.
 */
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, "..", "dist", "src", "adapters", "claude-code", "statusline.js");
const statusline = await import(pathToFileURL(entry).href);
const code = await statusline.main();
process.exit(code);
