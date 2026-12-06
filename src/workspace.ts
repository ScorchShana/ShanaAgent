import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const WORKSPACE_HASH_LENGTH = 12;
const SLUG_MAX_LENGTH = 24;

export interface WorkspaceIdentity {
  id: string;
  path: string;
  slug: string;
  hash: string;
}

// 模型可见路径统一为 MSYS 风格：Windows 显示 /d/...，Linux 原样。
// 纯词法转换，按默认 X: ↔ /x 映射，不查询挂载表（bash 策略另行逐次 cygpath 验证）。
export function toDisplayPath(value: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return value;
  const slashed = value.replace(/\\/g, "/");
  if (slashed.startsWith("//")) return slashed;
  const drive = /^([A-Za-z]):\//.exec(slashed);
  if (drive) return `/${drive[1]!.toLowerCase()}${slashed.slice(2)}`;
  const msys = /^\/([A-Za-z])(\/|$)/.exec(slashed);
  if (msys) return `/${msys[1]!.toLowerCase()}${slashed.slice(2)}`;
  return slashed;
}

// toDisplayPath 的逆转换；无盘符的 /tmp、/cygdrive/... 返回 undefined（文件工具拒绝）。
export function fromDisplayPath(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== "win32") return undefined;
  const slashed = value.replace(/\\/g, "/");
  const match = /^\/([A-Za-z])(\/|$)/.exec(slashed);
  if (!match) return undefined;
  const rest = slashed.slice(match[2] === "/" ? 3 : 2);
  return `${match[1]!.toUpperCase()}:/${rest}`;
}

function normalizeWindowsPath(p: string): string {
  let normalized = p.replace(/\\/g, "/").toLowerCase();
  normalized = normalized.replace(/\/+/g, "/");
  if (/^[a-z]:\/$/.test(normalized)) return normalized;
  return normalized.replace(/\/+$/, "");
}

function normalizePosixPath(p: string): string {
  if (p === "/") return p;
  return p.replace(/\/+$/, "");
}

export function normalizeWorkspacePath(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const pathModule = platform === "win32" ? path.win32 : path.posix;
  const resolved = pathModule.resolve(rawPath);
  let real = resolved;
  if (platform === process.platform) {
    try {
      real = fs.realpathSync.native(resolved);
    } catch {
      // 路径不存在（如纯字符串规范化测试）时退回 resolved
    }
  }
  return platform === "win32" ? normalizeWindowsPath(real) : normalizePosixPath(real);
}

export function slugifyWorkspacePath(normalizedPath: string): string {
  const base = normalizedPath.split("/").filter((segment) => segment.length > 0).pop() ?? "";
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_MAX_LENGTH)
    .replace(/-+$/g, "");
  return slug.length > 0 ? slug : "workspace";
}

export function deriveWorkspaceIdentity(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): WorkspaceIdentity {
  const normalized = normalizeWorkspacePath(rawPath, platform);
  const hash = createHash("sha256").update(normalized).digest("hex").slice(0, WORKSPACE_HASH_LENGTH);
  const slug = slugifyWorkspacePath(normalized);
  return { id: `${slug}-${hash}`, path: normalized, slug, hash };
}
