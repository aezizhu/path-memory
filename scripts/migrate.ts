/**
 * 通用迁移 CLI（02-架构方案 §15.3；Phase 8 工作项 3–7）。
 *
 * 用法（storage-root 必填，绝不默认真实 ~/.pi/agent）：
 *   dry-run（零写入，inventory 打到 stdout，由用户落盘保存）：
 *     tsx scripts/migrate.ts dry-run --storage-root <dir> --source <importerId>:<dir> [--source ...]
 *   apply（须携带 dry-run inventory＋用户确认映射文件；缺任一即 fail closed）：
 *     tsx scripts/migrate.ts apply --storage-root <dir> --inventory <file> --confirm <file>
 *   verify／revert：
 *     tsx scripts/migrate.ts verify --storage-root <dir> --migration-id <id>
 *     tsx scripts/migrate.ts revert --storage-root <dir> --migration-id <id>
 *
 * importerId ∈ { zhafron-pi-memory, pi-hermes-memory, generic-markdown }。
 */
import fs from "node:fs";
import {
  applyToStaging,
  buildInventory,
  revertStaging,
  verifyStaging,
} from "../src/storage/migration/migrator.js";
import type {
  MigrationConfirmation,
  MigrationInventory,
  MigrationSourceRef,
} from "../src/storage/migration/migrator.js";
import { ZhafronPiMemoryImporter } from "../src/storage/migration/zhafron-importer.js";
import { HermesMemoryImporter } from "../src/storage/migration/hermes-importer.js";
import { GenericMarkdownImporter } from "../src/storage/migration/generic-importer.js";

const IMPORTERS = [
  new ZhafronPiMemoryImporter(),
  new HermesMemoryImporter(),
  new GenericMarkdownImporter(),
];

interface ParsedArgs {
  readonly command: string;
  readonly options: Map<string, string[]>;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const [command, ...rest] = argv;
  if (command === undefined) usage("missing command");
  const options = new Map<string, string[]>();
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i]!;
    const value = rest[i + 1];
    if (!flag.startsWith("--") || value === undefined) usage(`bad option pair near: ${flag}`);
    const key = flag.slice(2);
    options.set(key, [...(options.get(key) ?? []), value]);
  }
  return { command, options };
}

function usage(problem: string): never {
  console.error(`migrate: ${problem}`);
  console.error(
    "usage:\n" +
      "  migrate.ts dry-run --storage-root <dir> --source <importerId>:<dir> [--source ...]\n" +
      "  migrate.ts apply   --storage-root <dir> --inventory <file> --confirm <file>\n" +
      "  migrate.ts verify  --storage-root <dir> --migration-id <id>\n" +
      "  migrate.ts revert  --storage-root <dir> --migration-id <id>",
  );
  process.exit(2);
}

function requireOne(args: ParsedArgs, key: string): string {
  const values = args.options.get(key);
  if (values === undefined || values.length !== 1) usage(`--${key} is required exactly once`);
  return values[0]!;
}

function parseSources(args: ParsedArgs): MigrationSourceRef[] {
  const raw = args.options.get("source");
  if (raw === undefined || raw.length === 0) usage("at least one --source <importerId>:<dir> required");
  return raw.map((value) => {
    const sep = value.indexOf(":");
    if (sep <= 0 || sep === value.length - 1) usage(`bad --source (want <importerId>:<dir>): ${value}`);
    return { importerId: value.slice(0, sep), sourceDir: value.slice(sep + 1) };
  });
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const storageRoot = requireOne(args, "storage-root");

  switch (args.command) {
    case "dry-run": {
      // 零写入：inventory 仅打 stdout；保存位置由用户决定。
      const inventory = buildInventory(parseSources(args), IMPORTERS);
      process.stdout.write(`${JSON.stringify(inventory, null, 2)}\n`);
      console.error(
        `dry-run: ${inventory.entries.length} entries, ${inventory.skipped.length} skipped, ` +
          `${inventory.conflicts.length} conflicts, planHash=${inventory.planHash}`,
      );
      return;
    }
    case "apply": {
      // fail closed：没有用户确认文件绝不写入（§11.4 非交互确认不可绕过）。
      const inventory = JSON.parse(
        fs.readFileSync(requireOne(args, "inventory"), "utf-8"),
      ) as MigrationInventory;
      const confirmation = JSON.parse(
        fs.readFileSync(requireOne(args, "confirm"), "utf-8"),
      ) as MigrationConfirmation;
      const result = applyToStaging(storageRoot, inventory, confirmation);
      console.log(
        `staged migration ${result.migrationId} at ${result.migrationDir}: ` +
          `${result.stagedCount} staged, ${result.quarantinedCount} quarantined, ` +
          `${result.written} written, ${result.alreadyStaged} already staged`,
      );
      return;
    }
    case "verify": {
      const result = verifyStaging(storageRoot, requireOne(args, "migration-id"));
      if (result.ok) {
        console.log("verify: OK");
        return;
      }
      for (const issue of result.issues) console.error(`verify: ${issue}`);
      process.exit(1);
    }
    // eslint 风格穿透保护：verify 分支已 return/exit。
    case "revert": {
      const result = revertStaging(storageRoot, requireOne(args, "migration-id"));
      console.log(`reverted: removed ${result.removed} staged file(s)`);
      return;
    }
    default:
      usage(`unknown command: ${args.command}`);
  }
}

main();
