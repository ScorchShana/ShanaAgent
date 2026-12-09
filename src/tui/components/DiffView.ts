import { buildDiff, reconstructEdit } from "../../presentation/diff.js";
import { theme } from "../theme.js";
import type { ConversationItem, TuiStore } from "../store.js";
import { wrapTextWithAnsi, visibleWidth, type Component, type TuiMouseEvent } from "../framework/index.js";
import { graphemes, sanitizeDisplayText } from "../store.js";

export { cellWidth } from "../store.js";

export function wrapDisplay(text: string, width?: number, softWrapMarkers = false): string[] {
  if (!width || width < 1) return [text];
  return softWrapMarkers
    ? wrapTextWithAnsi(text, width, { softWrapMarkers: true })
    : wrapTextWithAnsi(text, width);
}
export function diffDisplayRows(
  before: string,
  after: string,
  foldLines: number,
  foldChars: number,
  expanded: boolean,
): { rows: { text: string; color: string }[]; folded: boolean } {
  const source = buildDiff(before, after);
  const rows: { text: string; color: string }[] = [];
  let size = 0;
  for (const row of source) {
    const text = sanitizeDisplayText(
      `${row.oldLine ?? row.newLine} ${row.kind === "add" ? "+" : "-"} ${row.text}`,
    );
    if (!expanded && rows.length >= foldLines) break;
    let shown = text;
    if (!expanded) {
      let remaining = foldChars - size;
      shown = "";
      for (const point of graphemes(text)) {
        const count = Array.from(point).length;
        if (count > remaining) break;
        shown += point;
        remaining -= count;
      }
    }
    if (!shown && text) break;
    rows.push({ text: shown, color: row.kind === "add" ? "green" : "red" });
    size += Array.from(shown).length + 1;
    if (shown !== text) break;
  }
  return {
    rows,
    folded:
      rows.length !== source.length ||
      rows.some(
        (row, index) =>
          row.text !==
          `${source[index]!.oldLine ?? source[index]!.newLine} ${source[index]!.kind === "add" ? "+" : "-"} ${source[index]!.text}`,
      ),
  };
}
export function diffViewRows(
  before: string,
  after: string,
  foldLines: number,
  foldChars: number,
  expanded: boolean,
  width?: number,
): { rows: { text: string; color: string }[]; folded: boolean } {
  const display = diffDisplayRows(before, after, foldLines, foldChars, expanded);
  return {
    rows: display.rows.flatMap((row) =>
      wrapDisplay(row.text, width, true).map((text) => ({ ...row, text })),
    ),
    folded: display.folded,
  };
}

export function styleDiffRow(row: { text: string; color: string }): string {
  const match = /^(\d+)( ?)(.*)$/u.exec(row.text);
  const color = row.color === "green" ? theme.success : theme.error;
  return match ? theme.muted(match[1]!) + match[2] + color(match[3]!) : color(row.text);
}
export class HistoricalDiff implements Component {
  private item?: ConversationItem;
  private rows: { text: string; color: string }[] = [];
  private folded = false;
  private available = false;
  private expanded = false;
  private width = 80;
  private height = 0;
  constructor(private store: TuiStore) {}
  update(item: ConversationItem) {
    const expanded = this.store.getSnapshot().expandedDiffs?.has(item.id) ?? false;
    if (this.item?.call === item.call && this.item?.result === item.result && expanded === this.expanded) {
      this.item = item;
      return;
    }
    this.item = item;
    this.expanded = expanded;
    this.available = false;
    const before = item.result?.priorContent,
      args = item.call?.parse.status === "parsed" ? item.call.parse.arguments : undefined;
    if (before === undefined || !args) return;
    try {
      const after =
        item.call?.name === "edit"
          ? reconstructEdit(before, args)
          : typeof args.content === "string"
            ? args.content
            : undefined;
      if (after === undefined) return;
      const diff = diffDisplayRows(
        before,
        after,
        this.store.settings.diffFoldLines,
        this.store.settings.diffFoldChars,
        expanded,
      );
      this.rows = diff.rows;
      this.folded = diff.folded;
      this.available = true;
    } catch {
      this.available = false;
    }
  }
  render(width: number) {
    this.width = width;
    const rows = !this.available
      ? wrapDisplay("Diff unavailable", width, true)
      : [
          ...this.rows.flatMap((row) => wrapDisplay(styleDiffRow(row), width, true)),
          ...(this.folded || this.expanded
            ? wrapDisplay(theme.dim(this.expanded ? "点击折叠 Diff" : "点击展开全部 Diff"), width, true)
            : []),
        ];
    this.height = rows.length;
    return rows;
  }
  handleMouse(event: TuiMouseEvent) {
    if (
      event.type === "click" &&
      this.available &&
      (this.folded || this.expanded) &&
      event.y === this.height - 1 &&
      event.x < Math.min(this.width, visibleWidth(this.expanded ? "点击折叠 Diff" : "点击展开全部 Diff")) &&
      this.item
    ) {
      this.store.toggleDiff(this.item.id);
      return { handled: true };
    }
    return undefined;
  }
  invalidate() {}
}
