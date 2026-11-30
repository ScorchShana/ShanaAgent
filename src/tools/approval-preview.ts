import fs from "node:fs/promises";
import { reconstructEdit } from "../presentation/diff.js";
import type { Settings } from "../llm/settings-store.js";
import { decodeUtf8Strict, readFileUpTo, WRITE_MAX_EXISTING_FILE_BYTES } from "./write.js";
export type ApprovalPreview =
  | { status: "loading" }
  | { status: "unavailable"; reason?: string }
  | { status: "ready"; before: string; after: string };
export async function loadApprovalPreview(
  approval: { toolName: string; summary?: { paths: string[]; parameters?: Record<string, unknown> } },
  settings: Pick<Settings, "editMaxFileBytes">,
): Promise<ApprovalPreview> {
  if (!["write", "edit"].includes(approval.toolName)) return { status: "unavailable" };
  try {
    const file = approval.summary?.paths[0],
      args = approval.summary?.parameters;
    if (!file || !args) return { status: "unavailable", reason: "缺少目标文件或调用参数" };
    const limit = approval.toolName === "edit" ? settings.editMaxFileBytes : WRITE_MAX_EXISTING_FILE_BYTES;
    let before = "";
    try {
      const stat = await fs.stat(file);
      if (!stat.isFile()) return { status: "unavailable", reason: "目标不是普通文件" };
      if (stat.size > limit) return { status: "unavailable", reason: "目标文件超过预览大小上限" };
      const bytes = await readFileUpTo(file, limit + 1);
      if (bytes.length > limit) return { status: "unavailable", reason: "目标文件超过预览大小上限" };
      try {
        before = decodeUtf8Strict(bytes);
      } catch {
        return { status: "unavailable", reason: "目标文件不是有效的 UTF-8 文本" };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        return { status: "unavailable", reason: "无法读取目标文件" };
    }
    const after = approval.toolName === "edit" ? reconstructEdit(before, args, limit) : args.content;
    if (typeof after === "string") return { status: "ready", before, after };
  } catch (error) {
    return { status: "unavailable", reason: error instanceof Error ? error.message : "无法生成 Diff" };
  }

  return { status: "unavailable" };
}
