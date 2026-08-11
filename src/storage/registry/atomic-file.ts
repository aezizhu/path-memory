/**
 * Registry 层文件原语（02-架构方案 §9.2 原子写／§9.4 第 3 条审计追加）。
 *
 * 原子替换协议（§9.2 全 8 步）：
 * 0600 temp（同目录）→ 写入 → fsync(temp) → atomic rename → fsync(父目录)
 * → 回读校验 hash。fsync 不可用时不得静默降级：结果携带 `durability: "reduced"`。
 *
 * 审计（§9.4 第 3 条）：`audit/*.jsonl` 为多进程 append-only，禁止整文件
 * 重写＋rename；采用 O_APPEND 单次原子行写（单行不超过 PIPE_BUF）。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export function sha256Hex(content: string | Buffer): string {
  return `sha256:${crypto.createHash("sha256").update(content).digest("hex")}`;
}

/** Asia/Singapore（UTC+8，无夏令时）ISO 8601 时间戳；操作者可见时间统一用此格式。 */
export function nowSingaporeIso(epochMs: number = Date.now()): string {
  return new Date(epochMs + 8 * 3_600_000).toISOString().replace("Z", "+08:00");
}

/** 审计分片文件名用月份（Asia/Singapore 视角）。 */
export function singaporeMonth(epochMs: number = Date.now()): string {
  return new Date(epochMs + 8 * 3_600_000).toISOString().slice(0, 7);
}

export type Durability = "full" | "reduced";

export interface AtomicWriteResult {
  readonly durability: Durability;
  readonly sha256: string;
}

/** fsync 失败中"平台不支持"类错误（→ durability: reduced）；其余照常抛出。 */
function fsyncBestEffort(fd: number): boolean {
  try {
    fs.fsyncSync(fd);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EINVAL" || code === "ENOTSUP" || code === "EBADF" || code === "EISDIR") {
      return false;
    }
    throw error;
  }
}

function fsyncDirBestEffort(dirPath: string): boolean {
  let fd: number;
  try {
    fd = fs.openSync(dirPath, "r");
  } catch {
    return false;
  }
  try {
    return fsyncBestEffort(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * §9.2 原子写。写前由调用方完成 schema 校验；本函数负责字节层完整性：
 * temp 0600、双 fsync、rename、回读 hash 校验（失配抛错，绝不静默）。
 */
export function atomicWriteFileSync(targetPath: string, content: string): AtomicWriteResult {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
  );
  const expectedHash = sha256Hex(content);
  let durability: Durability = "full";

  const fd = fs.openSync(tempPath, "wx", 0o600);
  try {
    fs.writeFileSync(fd, content, "utf-8");
    if (!fsyncBestEffort(fd)) durability = "reduced";
  } catch (error) {
    fs.closeSync(fd);
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
  fs.closeSync(fd);

  try {
    fs.renameSync(tempPath, targetPath);
  } catch (error) {
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
  if (!fsyncDirBestEffort(dir)) durability = "reduced";

  const readBack = fs.readFileSync(targetPath, "utf-8");
  const actualHash = sha256Hex(readBack);
  if (actualHash !== expectedHash) {
    throw new Error(
      `atomic write read-back hash mismatch for ${targetPath}: expected ${expectedHash}, got ${actualHash}`,
    );
  }
  return { durability, sha256: expectedHash };
}

/** 审计事件行（附带进程与时间元数据后序列化为单行 JSON）。 */
export interface AuditEvent {
  readonly event: string;
  readonly [key: string]: unknown;
}

/**
 * O_APPEND 单次原子行写。单行超过 PIPE_BUF（POSIX 保证原子的下限 512，
 * macOS/Linux 实际 4096+）时截断 detail 以保持行原子性。
 */
export function appendAuditLineSync(auditDir: string, event: AuditEvent, epochMs: number = Date.now()): void {
  fs.mkdirSync(auditDir, { recursive: true });
  const filePath = path.join(auditDir, `${singaporeMonth(epochMs)}.jsonl`);
  const record = { ts: nowSingaporeIso(epochMs), pid: process.pid, ...event };
  let line = `${JSON.stringify(record)}\n`;
  const PIPE_BUF = 512;
  if (Buffer.byteLength(line) > PIPE_BUF) {
    line = `${JSON.stringify({ ts: record.ts, pid: record.pid, event: event.event, truncated: true })}\n`;
  }
  const fd = fs.openSync(filePath, "a", 0o600);
  try {
    fs.writeFileSync(fd, line, "utf-8");
  } finally {
    fs.closeSync(fd);
  }
}
