import { describe, expect, it } from "vitest";
import {
  commandEnabled,
  commandOptions,
  parseCommandInput,
  type CommandContext,
} from "../../src/presentation/commands.js";

const ready: CommandContext = {
  connected: true,
  synchronized: true,
  running: false,
  compacting: false,
  operationPending: false,
  approvalPending: false,
};

describe("Web commands", () => {
  it("parses aliases, modes and compaction focus", () => {
    expect(parseCommandInput("/quit")).toEqual({ kind: "command", name: "/quit" });
    expect(parseCommandInput("/mode full")).toEqual({ kind: "command", name: "/mode", mode: "full" });
    expect(parseCommandInput("/compact 保留最近结论")).toEqual({
      kind: "command",
      name: "/compact",
      focus: "保留最近结论",
    });
    expect(parseCommandInput("/model")).toEqual({ kind: "command", name: "/model" });
  });

  it("rejects invalid arguments without treating them as prompts", () => {
    expect(parseCommandInput("/mode admin")).toMatchObject({ kind: "invalid" });
    expect(parseCommandInput("/new now")).toMatchObject({ kind: "invalid" });
    expect(parseCommandInput("/model flash")).toMatchObject({ kind: "invalid" });
    expect(parseCommandInput("/effort high")).toMatchObject({ kind: "invalid" });
    expect(parseCommandInput("/missing")).toMatchObject({ kind: "invalid" });
    expect(parseCommandInput("ordinary /text")).toEqual({ kind: "prompt", skill: false });
    expect(parseCommandInput("/skill:review")).toEqual({ kind: "prompt", skill: true });
  });

  it("filters completion by prefix and availability", () => {
    expect(commandOptions("/m", ready).map((command) => command.name)).toEqual(["/mode", "/model"]);
    expect(commandOptions("/mode ", ready)).toEqual([]);
    expect(commandOptions("/c", { ...ready, running: true }).map((command) => command.name)).toEqual([
      "/cancel",
    ]);
  });

  it("gates commands during Run, compaction, operations and approvals", () => {
    for (const state of [
      { running: true },
      { compacting: true },
      { operationPending: true },
      { approvalPending: true },
    ]) {
      const context = { ...ready, ...state };
      expect(commandEnabled("/new", context)).toBe(false);
      expect(commandEnabled("/compact", context)).toBe(false);
      expect(commandEnabled("/exit", context)).toBe(true);
    }
    expect(commandEnabled("/cancel", { ...ready, running: true })).toBe(true);
    expect(commandEnabled("/cancel", ready)).toBe(false);
    expect(commandEnabled("/new", { ...ready, synchronized: false })).toBe(false);
  });
});
