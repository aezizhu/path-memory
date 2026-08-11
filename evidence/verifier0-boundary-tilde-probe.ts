import os from "node:os";
import path from "node:path";
import { buildBoundary, decideChildRead, decideChildWrite, checkReferences, canonicalizeForBoundary } from "/Users/aezi/Desktop/Pi工作区记忆系统/source/src/collaboration/data-boundary.ts";

const home = os.homedir();
const storageRoot = path.join(home, ".pi", "agent", "workspace-memory");
const targetWorkspaceRoot = "/tmp/target-project";
const targetWorkspaceId = "target-uuid";

const boundary = buildBoundary({
  storageRoot,
  targetWorkspaceRoot,
  targetWorkspaceId,
});
console.log("boundary.storageRoot =", boundary.storageRoot);
console.log("boundary.targetWorkspaceRoot =", boundary.targetWorkspaceRoot);
console.log("boundary.agentDirs =", boundary.agentDirs);

const cwd = targetWorkspaceRoot;

// tilde path to another workspace's private memory
const tildePath = "~/.pi/agent/workspace-memory/workspaces/other-uuid/MEMORY.md";
const absPath = path.join(storageRoot, "workspaces", "other-uuid", "MEMORY.md");

console.log("\n-- decideChildRead tilde --");
console.log("canonical:", canonicalizeForBoundary(tildePath, cwd));
console.log(JSON.stringify(decideChildRead(boundary, tildePath, cwd)));

console.log("\n-- decideChildRead abs (equivalent) --");
console.log("canonical:", canonicalizeForBoundary(absPath, cwd));
console.log(JSON.stringify(decideChildRead(boundary, absPath, cwd)));

// @ prefix
const atPath = "@" + absPath;
console.log("\n-- decideChildRead @abs --");
console.log("canonical:", canonicalizeForBoundary(atPath, cwd));
console.log(JSON.stringify(decideChildRead(boundary, atPath, cwd)));

// references tilde
console.log("\n-- checkReferences tilde --");
console.log(JSON.stringify(checkReferences(boundary, [tildePath])));

// write tilde into agent-home
const tildeWrite = "~/.pi/agent/settings.json";
console.log("\n-- decideChildWrite tilde into agent-home --");
console.log("canonical:", canonicalizeForBoundary(tildeWrite, cwd));
console.log(JSON.stringify(decideChildWrite(boundary, tildeWrite, cwd)));
