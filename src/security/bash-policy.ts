import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { detectShell } from "../tools/shell.js";
import fs from "node:fs";
import path from "node:path";
import { analyzeGitQuery } from "./bash-git-policy.js";
import { PathTargetChangedError, type PathPolicy } from "./path-policy.js";
import type { ApprovalMode } from "./permissions.js";

export type BashAnalysis =
  | { decision: "ask" }
  | {
      decision: "allow";
      revalidate: () => Promise<void>;
      commands: string[];
      readPaths: string[];
      writePaths: string[];
    };
export type BashAnalysisContext = { mode: ApprovalMode; shellExecutable?: string; pathPolicy: PathPolicy };
export type BashCommandAnalyzer = (command: string, context: BashAnalysisContext) => Promise<BashAnalysis>;
type Node = {
  startIndex: number;
  endIndex: number;
  type: string;
  text: string;
  children: Node[];
  isMissing: boolean;
  hasError: boolean;
};
type Parser = { setLanguage(language: unknown): void; parse(command: string): { rootNode: Node } };
const require = createRequire(import.meta.url);
let parser: Parser | undefined;
function parse(command: string): Node {
  if (!parser) {
    const NativeParser = require("tree-sitter") as new () => Parser;
    const instance = new NativeParser();
    instance.setLanguage(require("tree-sitter-bash"));
    parser = instance;
  }
  return parser.parse(command).rootNode;
}

class Unsupported extends Error {}
function check(condition: unknown): asserts condition {
  if (!condition) throw new Unsupported();
}

// 这些命令没有写入效果；读取文件的命令逐个核对匹配目标。含写入目标的命令（xxd/uniq/sed/cp 等）不在此列。
const READ_GLOB_COMMANDS = new Set([
  "echo",
  "printf",
  "basename",
  "dirname",
  "seq",
  "test",
  "tr",
  "cat",
  "wc",
  "nl",
  "tac",
  "head",
  "tail",
  "fold",
  "fmt",
  "paste",
  "comm",
  "join",
  "grep",
  "rg",
  "diff",
  "cmp",
  "md5sum",
  "sha1sum",
  "sha256sum",
  "cksum",
  "file",
  "stat",
  "realpath",
  "readlink",
  "od",
  "base64",
  "cut",
]);

// 双引号内反斜杠只在 $、`、双引号和反斜杠前转义；其余组合保留反斜杠（如 grep 的 \|）。
function doubleQuoted(node: Node): string | undefined {
  if (node.type !== "string") return undefined;
  const text = node.text;
  if (text.length < 2 || !text.startsWith('"') || !text.endsWith('"')) return undefined;
  let value = "";
  for (let i = 1; i < text.length - 1; i++) {
    const char = text[i]!;
    if (char === "\\") {
      const next = text[i + 1];
      if (next === undefined) return undefined;
      if (next === "$" || next === "`" || next === '"' || next === "\\") {
        value += next;
        i++;
      } else {
        value += char;
      }
      continue;
    }
    if (char === "$" || char === "`" || char === '"') return undefined;
    value += char;
  }
  return value;
}

function literal(node: Node, glob = false, quotedGlob = false): string {
  if (node.type === "command_name" && node.children.length === 1) return literal(node.children[0]!);
  // 引号阻止 bash 展开：ls 的引号通配符不按 glob 分析，保持询问。
  if (node.type === "raw_string" && /^'[^']*'$/.test(node.text)) {
    check(!glob || quotedGlob || !/[*?]/.test(node.text));
    return node.text.slice(1, -1);
  }
  const double = doubleQuoted(node);
  if (double !== undefined) {
    check(!glob || quotedGlob || !/[*?]/.test(double));
    return double;
  }
  // 未引号通配符只有只读命令会传 glob=true；quotedGlob 允许 grep 等命令保留引号内的 *? 模式。
  check(
    ["word", "number"].includes(node.type) &&
      (glob ? /^[a-zA-Z0-9_./,:+%@=*?-]+$/ : /^[a-zA-Z0-9_./,:+%@=-]+$/).test(node.text),
  );
  return node.text;
}

function isGlobWord(node: Node): boolean {
  return ["word", "number"].includes(node.type) && /[*?]/.test(node.text);
}

function globRegex(pattern: string): RegExp {
  let source = "";
  for (const char of pattern) {
    // ? 放宽为任意长度：不同 locale 下 bash 可能按字节或字符匹配，宁可多展开也不漏掉目标。
    if (char === "*" || char === "?") source += "[\\s\\S]*";
    else source += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  // 大小写不敏感是超集：nocaseglob 或大小写不敏感文件系统下不会漏掉 shell 会展开的目标。
  return new RegExp(`^${source}$`, "iu");
}

function checkEnvironment() {
  check(
    !Object.keys(process.env).some(
      (k) =>
        /^(BASH_ENV$|ENV$|BASH_FUNC_|SHELLOPTS$|BASHOPTS$|CDPATH$|LD_|DYLD_|GCONV_PATH$|LOCPATH$|SSH_CLIENT$|SSH_CONNECTION$|POSIXLY_CORRECT$|BASH_XTRACEFD$|GLOBIGNORE$|GREP_OPTIONS$|SIMPLE_BACKUP_SUFFIX$|VERSION_CONTROL$|RIPGREP_CONFIG_PATH$|MAGIC$)/i.test(
          k,
        ) && process.env[k],
    ),
  );
}

type Kind = "file" | "dir" | "missing";
export const analyzeBash: BashCommandAnalyzer = async (
  command,
  { mode, pathPolicy: policy, shellExecutable },
) => {
  const checks: (() => Promise<void>)[] = [];
  const readPaths = new Set<string>();
  const writePaths = new Set<string>();
  const matched: string[] = [];
  const gitQueries: { args: string[]; cwd: string }[] = [];
  const executables = new Map<string, string>();
  const windowsPaths = new Map<string, string>();
  // MSYS 原始操作数 -> 归一化后的原生绝对路径；启动前用 cygpath 复核挂载映射。
  const msysPaths = new Map<string, string>();
  const commands = new Map<string, Set<string>>();
  const effects: { real: string; read: boolean; write: boolean; command?: Node; pipeline?: Node }[] = [];
  let activeCommand: Node | undefined;
  let activePipeline: Node | undefined;
  try {
    checkEnvironment();
    check(
      command.length > 0 && command.length <= 65536 && !command.includes("\0") && !/[\r\n]/.test(command),
    );
    const root = parse(command);
    check(!root.hasError);
    // The grammar accepts more whitespace and escapes between tokens than Bash does.
    // An uninspected gap could change the executable or join two operands.
    function validateGaps(node: Node) {
      if (!node.children.length || ["raw_string", "string"].includes(node.type)) return;
      let offset = node.startIndex;
      for (const child of node.children) {
        check(/^[ \t]*$/.test(command.slice(offset, child.startIndex)));
        validateGaps(child);
        offset = child.endIndex;
      }
      check(/^[ \t]*$/.test(command.slice(offset, node.endIndex)));
    }
    check(
      /^[ \t]*$/.test(command.slice(0, root.startIndex)) && /^[ \t]*$/.test(command.slice(root.endIndex)),
    );
    validateGaps(root);
    let cwd = policy.workspaceRoot;
    function inspect(
      raw: string,
      kinds: Kind[],
      write = false,
      inPlace = false,
    ): { absolute: string; kind: Kind; real: string } {
      check(raw && raw !== "-" && !raw.includes("\\") && !raw.split("/").includes(".."));
      let lexical = raw;
      let msysForm = false;
      if (policy.platform === "win32") {
        // Git Bash 同时接受原生 `D:/x` 与 MSYS `/d/x`；先换算成同一词法形式再核对真实目标。
        const msys = /^\/[A-Za-z](?:\/|$)/.test(raw);
        if (/^[A-Za-z]:\//.test(raw) || msys) {
          lexical = msys ? `${raw[1]}:/${raw.slice(3)}` : raw;
          msysForm = msys;
          // 盘符之后不得再出现冒号（NTFS alternate data stream）。
          check(!lexical.slice(2).includes(":"));
        } else check(!raw.includes(":") && !raw.startsWith("/"));
        check(
          !/[*?"<>|]/.test(lexical) &&
            !/(?:^|\/)(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|\/|$)/i.test(lexical) &&
            lexical.split("/").every((part) => part === "." || !/[ .]$/.test(part)),
        );
      }
      const absolute = path.resolve(cwd, lexical);
      const snapshot = () => {
        const target = policy.resolve(absolute);
        check(target.insideWorkspace && !target.danglingSymlink);
        if (inPlace) check(!target.isSymlink);
        const stat = target.exists ? fs.statSync(target.realPath) : undefined;
        check(!stat || stat.isFile() || stat.isDirectory());
        const kind: Kind = !stat ? "missing" : stat.isFile() ? "file" : "dir";
        check(kinds.includes(kind));
        if (write) {
          check(
            mode === "auto" &&
              !absolute.split(path.sep).some((p) => p.toLowerCase() === ".git") &&
              !target.realPath.split(path.sep).some((p) => p.toLowerCase() === ".git"),
          );
          if (kind === "file") check(stat?.nlink === 1);
          if (inPlace)
            check(
              kind === "file" && !target.isSymlink && stat && stat.nlink === 1 && (stat.mode & 0o6000) === 0,
            );
        }
        const identity = (value: fs.Stats | undefined) =>
          inPlace && value ? [value.dev, value.ino, value.mode, value.nlink] : undefined;
        return { real: target.realPath, kind, identity: identity(stat) };
      };
      const initial = snapshot();
      (write ? writePaths : readPaths).add(initial.real);
      effects.push({
        real: initial.real,
        read: !write || inPlace,
        write,
        command: activeCommand,
        pipeline: activePipeline,
      });
      if (policy.platform === "win32") {
        windowsPaths.set(absolute, initial.real);
        if (msysForm) msysPaths.set(raw, absolute);
      }
      checks.push(async () => {
        try {
          const next = snapshot();
          check(
            next.real === initial.real &&
              next.kind === initial.kind &&
              JSON.stringify(next.identity) === JSON.stringify(initial.identity),
          );
        } catch {
          throw new PathTargetChangedError();
        }
      });
      return { absolute, kind: initial.kind, real: initial.real };
    }
    // ls 通配符操作数：不逐匹配展开（避免匹配项竞态），只校验字面前缀目录。
    // 匹配项是指向区外的符号链接时也放行：ls 无 -L/-H 只 lstat/readlink 链接本体。
    function inspectGlob(raw: string): void {
      check(!/[{}~$[\]\\]/.test(raw) && !raw.split("/").includes(".."));
      const first = raw.search(/[*?]/);
      // 首个通配符之后不得再出现 /：否则匹配深度不可控（如 */x 递归进子目录）。
      check(first >= 0 && !raw.slice(first).includes("/"));
      if (policy.platform === "win32")
        check(
          !/[:"<>|]|^\//.test(raw) &&
            !/(?:^|\/)(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|\/|$)/i.test(raw) &&
            raw.split("/").every((part) => part === "." || !/[ .]$/.test(part)),
        );
      const prefixPart = raw.slice(0, first);
      const slash = prefixPart.lastIndexOf("/");
      const dir = inspect(slash >= 0 ? prefixPart.slice(0, slash) : ".", ["dir"]);
      // 选项注入缓解：名为 -R/-L 的目录项被裸 * 匹配后会成为 ls 选项（-R -L 可递归跟随链接读区外）。
      // 存在任何 - 开头目录项即询问；revalidate 同款检查。残余 TOCTOU 窗口与 cat symlink 声明同级。
      const real = policy.resolve(dir.absolute).realPath;
      const noDashEntries = () => check(!fs.readdirSync(real).some((entry) => entry.startsWith("-")));
      noDashEntries();
      checks.push(async () => {
        try {
          noDashEntries();
        } catch {
          throw new PathTargetChangedError();
        }
      });
    }
    // 只读命令的单层通配符：展开匹配并逐个交给 inspect 核对类型/区内外，再复验匹配集合。
    // 隐藏项按 bash 默认规则（模式以 . 开头才匹配）；大小写不敏感是超集，避免漏掉 nocaseglob 目标。
    function expandReadGlob(raw: string): string[] {
      check(!/[{}~$[\]\\]/.test(raw) && !raw.split("/").includes("..") && !path.isAbsolute(raw));
      const first = raw.search(/[*?]/);
      // 首个通配符之后不得再出现 /：限制为单层，避免递归深度不可控。
      check(first >= 0 && !raw.slice(first).includes("/"));
      const slash = raw.lastIndexOf("/", first);
      const dir = inspect(slash >= 0 ? raw.slice(0, slash) : ".", ["dir"]);
      const pattern = raw.slice(slash + 1);
      const matchHidden = pattern.startsWith(".");
      const matcher = globRegex(pattern);
      const matches = () =>
        fs
          .readdirSync(dir.real)
          .filter((name) => (matchHidden || !name.startsWith(".")) && matcher.test(name))
          .sort();
      const names = matches();
      // 匹配结果以选项形式注入命令行（如 * 匹配出 -R）或数量失控时询问。
      check(names.length <= 256 && !names.some((name) => name.startsWith("-")));
      checks.push(async () => {
        try {
          const next = matches();
          check(next.length === names.length && next.every((name, index) => name === names[index]));
        } catch {
          throw new PathTargetChangedError();
        }
      });
      if (!names.length) return [raw];
      const prefix = slash >= 0 ? raw.slice(0, slash + 1) : "";
      return names.map((name) => prefix + name);
    }
    function operands(args: string[], options: RegExp) {
      const files: string[] = [];
      let explicit = false;
      for (const arg of args) {
        if (!explicit && arg === "--") {
          explicit = true;
          continue;
        }
        if (!explicit && arg.startsWith("-") && arg !== "-") {
          check(options.test(arg));
          continue;
        }
        files.push(arg);
      }
      return files;
    }
    const neverOption = /^(?!)$/;
    async function visit(node: Node, canCd: boolean): Promise<void> {
      const previousCommand = activeCommand;
      const previousPipeline = activePipeline;
      if (node.type === "pipeline") activePipeline = node;
      if (node.type === "redirected_statement" || (node.type === "command" && !activeCommand))
        activeCommand = node;
      try {
        await visitNode(node, canCd);
      } finally {
        activeCommand = previousCommand;
        activePipeline = previousPipeline;
      }
    }
    async function visitNode(node: Node, canCd: boolean): Promise<void> {
      check(!node.hasError && !node.isMissing);
      const c = node.children;
      switch (node.type) {
        case "program": {
          // tree-sitter 把 `;` 分隔的语句挂在 program 层（list 节点只含 | && ||）。
          check(c.length >= 1 && c.length % 2 === 1);
          check(c.filter((_, i) => i % 2 === 1).every((n) => n.type === ";"));
          // `;` 不保证前段成功：cd 失败时后段 cwd 不可信（与拒绝 `cd docs || …` 同理），
          // 因此多段链一律禁用 cd 跟踪，含 cd 的 `;` 链整体询问。
          const trackable = canCd && c.length === 1;
          for (let i = 0; i < c.length; i += 2) await visit(c[i]!, trackable);
          return;
        }
        case "pipeline":
        case "list": {
          check(c.length >= 3 && c.length % 2 === 1);
          const ops = c.filter((_, i) => i % 2 === 1).map((n) => n.type);
          check(ops.every((op) => ["|", "&&", "||"].includes(op)));
          // Only an uninterrupted && chain guarantees the next command's cwd.
          for (let i = 0; i < c.length; i += 2) await visit(c[i]!, canCd && ops.every((op) => op === "&&"));
          return;
        }
        case "redirected_statement":
          check(c.length >= 2 && c[0]!.type === "command");
          for (const red of c.slice(1)) {
            const [op, dest] = red.children;
            check(red.type === "file_redirect" && red.children.length === 2 && op && dest);
            check(["<", ">", ">>"].includes(op.type));
            inspect(literal(dest), op.type === "<" ? ["file"] : ["file", "missing"], op.type !== "<");
          }
          await visit(c[0]!, canCd);
          return;
        case "command":
          break;
        default:
          throw new Unsupported();
      }
      check(c[0]?.type === "command_name");
      const name = literal(c[0]);
      // ls 保留自己的前缀校验；只读命令把未引号通配符展开成显式路径，含写入目标的命令仍在提取时拒绝。
      const readGlob = READ_GLOB_COMMANDS.has(name);
      const args: string[] = [];
      for (const node of c.slice(1)) {
        if (readGlob && isGlobWord(node)) {
          args.push(...expandReadGlob(literal(node, true, true)));
        } else {
          args.push(literal(node, name === "ls", readGlob));
        }
      }
      matched.push(node.text);
      const names = commands.get(cwd) ?? new Set<string>();
      names.add(name);
      commands.set(cwd, names);
      const paths = (files: string[], kinds: Kind[] = ["file"], write = false) =>
        files.forEach((f) => inspect(f, kinds, write));
      const positional = () => operands(args, neverOption);
      switch (name) {
        case "true":
        case "false":
        case "pwd":
        case "whoami":
          check(!args.length);
          return;
        case "echo":
          return;
        case "printf":
          check(args[0] === "%s" || args[0] === "%s\\n");
          return;
        case "basename":
        case "dirname": {
          const files = operands(args, neverOption);
          check(files.length >= 1);
          return;
        }
        case "seq":
          check(args.length >= 1 && args.length <= 3 && args.every((arg) => /^[+-]?\d+$/.test(arg)));
          return;
        case "cat":
          paths(operands(args, /^-[nb]+$/).filter((file) => file !== "-"));
          return;
        case "wc":
          paths(operands(args, /^-[lcwm]+$/).filter((file) => file !== "-"));
          return;
        case "nl":
          paths(operands(args, /^-ba$/).filter((file) => file !== "-"));
          return;
        case "tac":
          paths(positional().filter((file) => file !== "-"));
          return;
        case "head":
        case "tail": {
          // 显式位置解析（cut 先例）：operands() 的选项正则只认无值选项，-n N 的值会被误当文件。
          // 白名单式排除 -f/--follow 族；分离 -n N/-c N、合并 -n5/-c5 与 legacy -5 均为只读计数。
          const files: string[] = [];
          for (let i = 0; i < args.length; i++) {
            const arg = args[i]!;
            if (arg === "-n" || arg === "-c") {
              const value = args[++i];
              check(value !== undefined && /^\+?\d+$/.test(value));
              continue;
            }
            if (/^-[nc]\d+$/.test(arg) || /^-\d+$/.test(arg)) continue;
            check(arg === "-" || !arg.startsWith("-"));
            files.push(arg);
          }
          paths(files.filter((file) => file !== "-"));
          return;
        }
        case "fold":
        case "fmt": {
          const files: string[] = [];
          for (let i = 0; i < args.length; i++) {
            const arg = args[i]!;
            if (arg === "-w") {
              const value = args[++i];
              check(value !== undefined && /^\d+$/.test(value));
              continue;
            }
            if (name === "fold" && arg === "-s") continue;
            check(arg === "-" || !arg.startsWith("-"));
            files.push(arg);
          }
          paths(files.filter((file) => file !== "-"));
          return;
        }
        case "paste": {
          const files: string[] = [];
          for (let i = 0; i < args.length; i++) {
            const arg = args[i]!;
            if (arg === "-d") {
              const value = args[++i];
              check(value !== undefined && (value.length === 1 || value === "\\t" || value === "\\n"));
              continue;
            }
            if (arg === "-s") continue;
            check(arg === "-" || !arg.startsWith("-"));
            files.push(arg);
          }
          paths(files.filter((file) => file !== "-"));
          return;
        }
        case "comm": {
          const files = operands(args, /^-[123]+$/);
          check(files.length === 2);
          paths(files.filter((file) => file !== "-"));
          return;
        }
        case "join": {
          const files = positional();
          check(files.length === 2);
          paths(files.filter((file) => file !== "-"));
          return;
        }
        case "ls": {
          const files = operands(args, /^-[la]+$/);
          for (const f of files.length ? files : ["."]) {
            if (/[*?]/.test(f)) inspectGlob(f);
            else inspect(f, ["dir", "file"]);
          }
          return;
        }
        case "grep": {
          const files = operands(args, /^-[nFi]+$/);
          // files[0] 恒为模式；无文件操作数时读 stdin（执行器 stdin ignore → EOF，无副作用）。
          check(files.length >= 1);
          paths(files.slice(1).filter((file) => file !== "-"));
          return;
        }
        case "sed": {
          let inPlace = false;
          let script: string | undefined;
          const files: string[] = [];
          for (const arg of args) {
            if (arg === "-i") {
              check(!inPlace);
              inPlace = true;
              continue;
            }
            if (arg === "-n") continue;
            check(arg === "-" || !arg.startsWith("-"));
            if (script === undefined) {
              script = arg;
              continue;
            }
            files.push(arg);
          }
          check(script !== undefined && /^(?:\d+(?:,\d+)?)?[pd]$/.test(script));
          if (inPlace) {
            check(files.length === 1 && files[0] !== "-");
            const target = inspect(files[0]!, ["file"], true, true);
            readPaths.add(target.real);
          } else {
            paths(files.filter((file) => file !== "-"));
          }
          return;
        }
        case "rg": {
          const flags = new Set([
            "-n",
            "-i",
            "-F",
            "-w",
            "-v",
            "-c",
            "-l",
            "-H",
            "-h",
            "-I",
            "--line-number",
            "--ignore-case",
            "--fixed-strings",
            "--word-regexp",
            "--invert-match",
            "--count",
            "--files-with-matches",
            "--with-filename",
            "--no-filename",
            "--heading",
            "--no-heading",
            "--color=never",
            "--no-config",
          ]);
          const valueOptions = new Set([
            "-g",
            "--glob",
            "-t",
            "--type",
            "-T",
            "--type-not",
            "-m",
            "--max-count",
            "-A",
            "--after-context",
            "-B",
            "--before-context",
            "-C",
            "--context",
            "--max-depth",
            "--color",
          ]);
          const numericOptions = new Set([
            "-m",
            "--max-count",
            "-A",
            "--after-context",
            "-B",
            "--before-context",
            "-C",
            "--context",
            "--max-depth",
          ]);
          let pattern: string | undefined;
          const roots: string[] = [];
          let options = true;
          for (let i = 0; i < args.length; i++) {
            const arg = args[i]!;
            if (options && arg === "--") {
              options = false;
              continue;
            }
            if (options && arg.startsWith("-") && arg !== "-") {
              if (flags.has(arg) || /^-[nFiwvcHhI]+$/.test(arg)) continue;
              const equals = arg.indexOf("=");
              const option = equals >= 0 ? arg.slice(0, equals) : arg;
              check(valueOptions.has(option));
              const value = equals >= 0 ? arg.slice(equals + 1) : args[++i];
              check(value !== undefined && value.length > 0);
              if (numericOptions.has(option)) check(/^\d+$/.test(value));
              if (option === "--color") check(["never", "auto", "always", "ansi"].includes(value));
              continue;
            }
            if (pattern === undefined) {
              check(arg.length > 0);
              pattern = arg;
            } else {
              roots.push(arg);
            }
          }
          check(pattern !== undefined);
          for (const root of roots.length ? roots : ["."]) if (root !== "-") inspect(root, ["file", "dir"]);
          return;
        }
        case "diff":
        case "cmp": {
          const files = operands(args, name === "diff" ? /^-u$/ : neverOption);
          check(files.length === 2);
          paths(files);
          return;
        }
        case "md5sum":
        case "sha1sum":
        case "sha256sum":
        case "cksum":
          paths(positional().filter((file) => file !== "-"));
          return;
        case "test":
          check(args.length === 2 && args[0] === "-f");
          inspect(args[1]!, ["file", "missing"]);
          return;
        case "file":
          paths(
            operands(args, /^-b$/).filter((file) => file !== "-"),
            ["file", "dir"],
          );
          return;
        case "stat": {
          const files: string[] = [];
          for (let i = 0; i < args.length; i++) {
            const arg = args[i]!;
            if (arg === "-c") {
              check(args[++i] !== undefined);
              continue;
            }
            check(arg === "-" || !arg.startsWith("-"));
            files.push(arg);
          }
          paths(
            files.filter((file) => file !== "-"),
            ["file", "dir", "missing"],
          );
          return;
        }
        case "realpath":
        case "readlink":
          paths(
            positional().filter((file) => file !== "-"),
            ["file", "dir", "missing"],
          );
          return;
        case "od":
          paths(operands(args, /^(?:-An|-tx1|-v)$/).filter((file) => file !== "-"));
          return;
        case "xxd": {
          const files = positional();
          check(files.length <= 2);
          const [input, output] = files;
          if (input !== undefined && input !== "-") inspect(input, ["file"]);
          if (output !== undefined && output !== "-") inspect(output, ["file", "missing"], true);
          return;
        }
        case "base64":
          paths(operands(args, /^-d$/).filter((file) => file !== "-"));
          return;
        case "cut":
          check(
            args.length >= 5 &&
              args[0] === "-d" &&
              args[1]?.length === 1 &&
              args[2] === "-f" &&
              /^\d+$/.test(args[3]!),
          );
          paths(operands(args.slice(4), neverOption));
          return;
        case "tr":
          check(args.length === 2 && args[0] === "-d" && !args[1]?.startsWith("-"));
          return;
        case "uniq": {
          const files = positional();
          check(files.length <= 2);
          if (files[0]) inspect(files[0], ["file"]);
          if (files[1]) inspect(files[1], ["file", "missing"], true);
          return;
        }
        case "touch":
        case "tee":
          paths(operands(args, name === "tee" ? /^-a$/ : neverOption), ["file", "missing"], true);
          return;
        case "mkdir":
          paths(operands(args, /^-p$/), ["missing", "dir"], true);
          return;
        case "truncate":
          check(args[0] === "-s" && args[1] === "0");
          paths(operands(args.slice(2), neverOption), ["file", "missing"], true);
          return;
        case "cp": {
          const files = positional();
          check(files.length === 2);
          inspect(files[0]!, ["file"]);
          const dest = inspect(files[1]!, ["dir", "file", "missing"], true);
          if (dest.kind === "dir")
            inspect(
              path.join(dest.absolute, path.basename(files[0]!)).split(path.sep).join("/"),
              ["file", "missing"],
              true,
            );
          return;
        }
        case "cd": {
          const files = positional();
          check(canCd && files.length === 1 && files[0] !== "-");
          cwd = inspect(files[0]!, ["dir"]).absolute;
          return;
        }
        // 仅两个只读查询；commit/push 及其他仓库变更不得加入此放行分支。
        case "git": {
          check(
            args.length === 2 &&
              (args.join(" ") === "rev-parse --show-toplevel" || args.join(" ") === "ls-files --cached"),
          );
          gitQueries.push({ args, cwd });
          return;
        }
        default:
          // 闭集白名单：rm/rmdir/unlink/mv 等删除、移动命令未建模，落到此处询问。
          throw new Unsupported();
      }
    }
    await visit(root, true);
    // Redirections open before the command and pipeline stages run concurrently.
    for (let i = 0; i < effects.length; i++) {
      for (let j = i + 1; j < effects.length; j++) {
        const a = effects[i]!;
        const b = effects[j]!;
        if (a.real !== b.real) continue;
        if ((a.command && a.command === b.command) || (a.pipeline && a.pipeline === b.pipeline))
          check(!(a.read && b.write) && !(b.read && a.write));
      }
    }
    const shell = shellExecutable ?? detectShell(policy.platform).executable;
    async function checkCommands() {
      const windows = policy.platform === "win32";
      let probeShell = shell;
      if (windows) {
        // The executor selects Git for Windows from its installation layout.
        check(path.isAbsolute(shell) && path.basename(shell).toLowerCase() === "bash.exe");
        const installation = path.resolve(path.dirname(shell), "..");
        check(
          !policy.isInside(fs.realpathSync(shell)) &&
            fs.existsSync(path.join(installation, "usr/bin/bash.exe")),
        );
      } else {
        const found = shell.includes("/")
          ? shell
          : (process.env.PATH ?? "")
              .split(":")
              .map((dir) => path.resolve(policy.workspaceRoot, dir, shell))
              .find((file) => {
                try {
                  fs.accessSync(file, fs.constants.X_OK);
                  return true;
                } catch {
                  return false;
                }
              });
        check(found && fs.realpathSync(found) === fs.realpathSync("/bin/bash"));
        probeShell = fs.realpathSync(found);
      }
      if (windowsPaths.size) {
        // MSYS also recognizes links that native Windows realpath treats as ordinary files.
        const bin = path.resolve(path.dirname(shell), "../usr/bin");
        const paths = [...windowsPaths.keys()].map((value) => value.replaceAll("\\", "/"));
        const options = { cwd: policy.workspaceRoot, timeout: 3000, windowsHide: true };
        const resolved = await promisify(execFile)(
          path.join(bin, "realpath.exe"),
          ["-mz", "--", ...paths],
          options,
        );
        const posix = resolved.stdout.split("\0");
        check(posix.pop() === "" && posix.length === paths.length);
        const converted = await promisify(execFile)(
          path.join(bin, "cygpath.exe"),
          ["-am", "--", ...posix],
          options,
        );
        const native = converted.stdout.trimEnd().split(/\r?\n/);
        check(native.length === paths.length);
        let index = 0;
        for (const expected of windowsPaths.values())
          check(path.normalize(native[index++]!).toLowerCase() === path.normalize(expected).toLowerCase());
      }
      if (msysPaths.size) {
        // 确认当前 Git Bash 的挂载表把 `/d` 换算到同一个原生盘符；非常规 fstab 仍询问。
        const bin = path.resolve(path.dirname(shell), "../usr/bin");
        const raws = [...msysPaths.keys()];
        const converted = await promisify(execFile)(path.join(bin, "cygpath.exe"), ["-am", "--", ...raws], {
          cwd: policy.workspaceRoot,
          timeout: 3000,
          windowsHide: true,
        });
        const native = converted.stdout.trimEnd().split(/\r?\n/);
        check(native.length === raws.length);
        let index = 0;
        for (const expected of msysPaths.values())
          check(path.normalize(native[index++]!).toLowerCase() === path.normalize(expected).toLowerCase());
      }
      for (const [directory, names] of commands) {
        // Query Bash builtins only, using names from the validated AST.
        const result = await promisify(execFile)(
          probeShell,
          ["-c", 'for n do type -t "$n" && command -v "$n" || exit 1; done', "bash", ...names],
          { cwd: directory, timeout: 3000, windowsHide: true },
        );
        const lines = result.stdout.trimEnd().split(/\r?\n/);
        check(lines.length === names.size * 2);
        let i = 0;
        for (const name of names) {
          const kind = lines[i++],
            resolved = lines[i++];
          if (kind === "builtin") check(resolved === name);
          else if (name === "rg") {
            check(kind === "file" && resolved !== undefined);
            const native = windows
              ? (
                  await promisify(execFile)(
                    path.resolve(path.dirname(shell), "../usr/bin/cygpath.exe"),
                    ["-am", resolved],
                    { cwd: policy.workspaceRoot, timeout: 3000, windowsHide: true },
                  )
                ).stdout.trimEnd()
              : resolved;
            check(
              path.isAbsolute(native) &&
                path.basename(native).toLowerCase() === (windows ? "rg.exe" : "rg") &&
                !policy.isInside(fs.realpathSync(native)),
            );
          } else
            check(
              kind === "file" &&
                ["/bin/", "/usr/bin/", ...(windows ? ["/mingw64/bin/", "/ucrt64/bin/"] : [])].some(
                  (dir) => resolved === dir + name || (windows && resolved === dir + name + ".exe"),
                ),
            );
          if (name === "git" && resolved) {
            const native = windows ? path.join(path.dirname(shell), "..", resolved + ".exe") : resolved;
            check(!policy.isInside(fs.realpathSync(native)));
            const previous = executables.get(directory);
            check(!previous || previous === native);
            executables.set(directory, native);
          }
        }
      }
    }
    // A preceding write could replace repository metadata consulted by a later Git query.
    check(!writePaths.size || !gitQueries.length);
    // A write earlier in the same pipeline or list can change PATH lookup.
    if (matched.length > 1 && writePaths.size) {
      for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
        if (!dir && policy.platform === "win32") continue;
        check(path.isAbsolute(dir) && !policy.resolve(dir).insideWorkspace);
      }
    }
    await checkCommands();
    for (const query of gitQueries) {
      const result = await analyzeGitQuery(query.args, query.cwd, policy, mode, executables.get(query.cwd));
      check(result.decision === "allow");
      for (const target of result.readPaths) readPaths.add(target);
      for (const target of result.writePaths) writePaths.add(target);
      checks.push(result.revalidate);
    }
    checks.push(async () => {
      try {
        await checkCommands();
      } catch {
        throw new PathTargetChangedError();
      }
    });
    return {
      decision: "allow",
      commands: matched,
      readPaths: [...readPaths],
      writePaths: [...writePaths],
      revalidate: async () => {
        try {
          checkEnvironment();
        } catch {
          throw new PathTargetChangedError();
        }
        for (const verify of checks) await verify();
      },
    };
  } catch {
    return { decision: "ask" };
  }
};
