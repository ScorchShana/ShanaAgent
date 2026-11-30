export const COMMAND_NAMES = [
  "/new",
  "/resume",
  "/cancel",
  "/mode",
  "/model",
  "/effort",
  "/compact",
  "/exit",
  "/quit",
] as const;
export type CommandName = (typeof COMMAND_NAMES)[number];
export const APPROVAL_MODES = ["confirm", "auto", "full"] as const;
export const REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

export interface CommandContext {
  connected: boolean;
  synchronized: boolean;
  running: boolean;
  compacting: boolean;
  operationPending: boolean;
  approvalPending: boolean;
}

export interface CommandDefinition {
  name: CommandName;
  usage: string;
  description: string;
}

export const COMMANDS: readonly CommandDefinition[] = [
  { name: "/new", usage: "/new", description: "新建会话" },
  { name: "/resume", usage: "/resume", description: "选择并恢复历史会话" },
  { name: "/cancel", usage: "/cancel", description: "取消当前 Run 或压缩" },
  { name: "/mode", usage: "/mode [confirm|auto|full]", description: "查看或设置审批模式" },
  { name: "/model", usage: "/model", description: "选择模型" },
  { name: "/effort", usage: "/effort", description: "设置推理强度" },
  { name: "/compact", usage: "/compact [重点]", description: "压缩较早历史" },
  { name: "/exit", usage: "/exit", description: "退出本机服务" },
  { name: "/quit", usage: "/quit", description: "退出本机服务（别名）" },
];

export function commandEnabled(name: CommandName, context: CommandContext): boolean {
  if (!context.connected) return false;
  if (name === "/exit" || name === "/quit") return true;
  if (name === "/cancel") return context.synchronized && (context.running || context.compacting);
  return (
    context.synchronized &&
    !context.running &&
    !context.compacting &&
    !context.operationPending &&
    !context.approvalPending
  );
}

export function commandOptions(input: string, context: CommandContext): CommandDefinition[] {
  if (!input.startsWith("/") || input.includes(" ") || input.includes("\n")) return [];
  const query = input.toLowerCase();
  return COMMANDS.filter(
    (command) => command.name.startsWith(query) && commandEnabled(command.name, context),
  );
}

export type ParsedCommand =
  | { kind: "command"; name: CommandName; mode?: (typeof APPROVAL_MODES)[number]; focus?: string }
  | { kind: "invalid"; message: string }
  | { kind: "prompt"; skill: boolean };

export function parseCommandInput(input: string): ParsedCommand {
  const text = input.trim();
  if (!text.startsWith("/")) return { kind: "prompt", skill: false };
  if (text.startsWith("/skill:")) return { kind: "prompt", skill: true };
  const match = /^\/([a-z]+)(?:\s+([\s\S]*))?$/.exec(text);
  if (!match) return { kind: "invalid", message: "无法识别该命令" };
  const name = `/${match[1]}` as CommandName;
  if (!COMMANDS.some((command) => command.name === name))
    return { kind: "invalid", message: `未知命令：${name}` };
  const argument = match[2]?.trim();
  if (name === "/mode") {
    if (!argument) return { kind: "command", name };
    if (!APPROVAL_MODES.includes(argument as (typeof APPROVAL_MODES)[number])) {
      return { kind: "invalid", message: "模式必须是 confirm、auto 或 full" };
    }
    return { kind: "command", name, mode: argument as (typeof APPROVAL_MODES)[number] };
  }
  if (name === "/compact") return { kind: "command", name, ...(argument ? { focus: argument } : {}) };
  if (argument) return { kind: "invalid", message: `${name} 不接受参数` };
  return { kind: "command", name };
}
