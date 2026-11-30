export interface DiffRow {
  kind: "add" | "remove";
  text: string;
  oldLine?: number;
  newLine?: number;
}
export function buildDiff(before: string, after: string): DiffRow[] {
  const lines = (text: string): string[] => text.match(/[^\r\n]*(?:\r\n|\r|\n|$)/g)?.filter(Boolean) ?? [];
  const oldLines = lines(before);
  const newLines = lines(after);
  let prefix = 0;
  let suffix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix])
    prefix++;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  )
    suffix++;
  const text = (line: string): string => line.replace(/\r\n$|[\r\n]$/g, "");
  return [
    ...oldLines
      .slice(prefix, oldLines.length - suffix)
      .map((line, index) => ({ kind: "remove" as const, oldLine: prefix + index + 1, text: text(line) })),
    ...newLines
      .slice(prefix, newLines.length - suffix)
      .map((line, index) => ({ kind: "add" as const, newLine: prefix + index + 1, text: text(line) })),
  ];
}
export function reconstructEdit(before: string, args: Record<string, unknown>, maxBytes?: number): string {
  if (typeof args.old_string !== "string" || !args.old_string || typeof args.new_string !== "string")
    throw new Error("缺少有效的替换参数");
  const normalize = (text: string): string => text.replace(/\r\n?/g, "\n");
  const content = normalize(before.replace(/^\uFEFF/, ""));
  const oldText = normalize(args.old_string);
  const newText = normalize(args.new_string);
  if (oldText === newText) throw new Error("替换内容相同");
  let count = 0;
  let position = 0;
  let previousEnd = 0;
  let firstCharacter: string | undefined;
  while ((position = content.indexOf(oldText, position)) !== -1) {
    if (firstCharacter === undefined) {
      if (position > previousEnd) firstCharacter = content[previousEnd];
      else if (newText.length > 0) firstCharacter = newText[0];
    }
    count++;
    position += oldText.length;
    previousEnd = position;
    if (count > 1 && !args.replace_all) throw new Error("替换内容存在多处匹配");
  }
  if (count === 0) throw new Error("未找到替换内容");
  firstCharacter ??= content[previousEnd];
  const encoder = new TextEncoder();
  const resultBytes =
    encoder.encode(content).byteLength +
    count * (encoder.encode(newText).byteLength - encoder.encode(oldText).byteLength) -
    (firstCharacter === "\uFEFF" ? 3 : 0);
  if (maxBytes !== undefined && resultBytes > maxBytes) throw new Error("结果内容超限");
  return (
    args.replace_all ? content.replaceAll(oldText, () => newText) : content.replace(oldText, () => newText)
  ).replace(/^\uFEFF/, "");
}
