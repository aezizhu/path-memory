/**
 * 目标 pi 可执行解析（AC-18：E2E 固定目标版本并记录，03 §7）。
 *
 * npm/npx 会把本仓库 node_modules/.bin 前置到 PATH——那里是 devDependency
 * 的 pi（0.80.x，仅用于类型），不是被测目标；测试必须跳过仓库内 .bin，
 * 取系统安装的 pi（0.84.1）。可用 PI_WSM_E2E_PI_BIN 显式覆盖。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_ROOT = path.resolve(HERE, "..", "..");

export function resolvePiBinary(): string {
  const override = process.env.PI_WSM_E2E_PI_BIN;
  if (override) return override;
  const entries = (process.env.PATH ?? "").split(path.delimiter);
  for (const entry of entries) {
    if (entry.includes(path.join(SOURCE_ROOT, "node_modules"))) continue;
    const candidate = path.join(entry, "pi");
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // 该 PATH 项无 pi，继续。
    }
  }
  return "pi";
}
