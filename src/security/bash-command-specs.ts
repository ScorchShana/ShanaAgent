// 命令层声明式规格：把「选项解析 + 操作数核对」的同构命令收敛为数据表，
// 由 bash-policy.ts 的 applySpec 解释执行。仅承载纯数据与纯函数，不捕获分析器闭包状态。
// 安全核心（inspect/revalidate/provenance/冲突检测）仍在 bash-policy.ts，逐字保留。

export type Kind = "file" | "dir" | "missing";

export class Unsupported extends Error {}

export function check(condition: unknown): asserts condition {
  if (!condition) throw new Unsupported();
}

// 匹配空串以外任何内容都为 false：用于「不接受任何选项」的命令。
export const neverOption = /^(?!)$/;

// `--` 之前以 `-` 开头（除裸 `-`）的参数须匹配 options 正则，否则不支持；`--` 之后全部按操作数处理。
export function operands(args: string[], options: RegExp): string[] {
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

export type ValueOption = { flag: string; test: (value: string | undefined) => boolean };

// 位置式选项循环（无 `--` 支持）：带值选项消费下一个参数，布尔模式整词匹配，
// 裸 `-` 与非 `-` 参数按操作数收集，其余 `-x` 一律不支持。复刻 head/tail/fold/fmt/paste/stat 的既有行为。
export function parsePositional(args: string[], value: ValueOption[], bool: RegExp[]): string[] {
  const files: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const option = value.find((entry) => entry.flag === arg);
    if (option) {
      const next = args[++i];
      check(option.test(next));
      continue;
    }
    if (bool.some((pattern) => pattern.test(arg))) continue;
    check(arg === "-" || !arg.startsWith("-"));
    files.push(arg);
  }
  return files;
}

export type OptionParser =
  | { kind: "none" }
  | { kind: "raw" }
  | { kind: "operands"; regex: RegExp }
  | { kind: "positional"; value: ValueOption[]; bool: RegExp[] };

export type OperandHandling =
  | { mode: "none" }
  | { mode: "args"; min?: number; max?: number }
  | {
      mode: "paths";
      kinds: Kind[];
      write?: boolean;
      exact?: number;
      min?: number;
      max?: number;
      // stdin 占位 `-` 是否在核对路径前剔除；未设表示保留（交给 inspect 拒绝）。
      stdin?: boolean;
    };

export type CommandSpec = { options: OptionParser; operands: OperandHandling };

const numeric = (value: string | undefined): boolean => value !== undefined && /^\+?\d+$/.test(value);
const count = (value: string | undefined): boolean => value !== undefined && /^\d+$/.test(value);
const present = (value: string | undefined): boolean => value !== undefined;
const delimiter = (value: string | undefined): boolean =>
  value !== undefined && (value.length === 1 || value === "\\t" || value === "\\n");

// head/tail 共用：分离 -n N/-c N、合并 -n5/-c5 与 legacy -5。
const lineCounts: OptionParser = {
  kind: "positional",
  value: [
    { flag: "-n", test: numeric },
    { flag: "-c", test: numeric },
  ],
  bool: [/^-[nc]\d+$/, /^-\d+$/],
};
const width: OptionParser = { kind: "positional", value: [{ flag: "-w", test: count }], bool: [] };
const readOnlyFile: OperandHandling = { mode: "paths", kinds: ["file"], stdin: true };
const checksum: CommandSpec = { options: { kind: "operands", regex: neverOption }, operands: readOnlyFile };
const pathInfo: OperandHandling = { mode: "paths", kinds: ["file", "dir", "missing"], stdin: true };
// 纯查询：不接受任何选项与操作数；date -s／hostname X 等设置形式因此被拒（→ 询问）。
const bare: CommandSpec = { options: { kind: "none" }, operands: { mode: "none" } };

export const COMMAND_SPECS: Record<string, CommandSpec> = {
  true: bare,
  false: bare,
  pwd: bare,
  whoami: bare,
  echo: { options: { kind: "raw" }, operands: { mode: "args" } },
  basename: { options: { kind: "operands", regex: neverOption }, operands: { mode: "args", min: 1 } },
  dirname: { options: { kind: "operands", regex: neverOption }, operands: { mode: "args", min: 1 } },
  cat: { options: { kind: "operands", regex: /^-[nb]+$/ }, operands: readOnlyFile },
  wc: { options: { kind: "operands", regex: /^-[lcwm]+$/ }, operands: readOnlyFile },
  nl: { options: { kind: "operands", regex: /^-ba$/ }, operands: readOnlyFile },
  tac: { options: { kind: "operands", regex: neverOption }, operands: readOnlyFile },
  head: { options: lineCounts, operands: readOnlyFile },
  tail: { options: lineCounts, operands: readOnlyFile },
  fold: { options: { kind: "positional", value: [{ flag: "-w", test: count }], bool: [/^-s$/] }, operands: readOnlyFile },
  fmt: { options: width, operands: readOnlyFile },
  paste: {
    options: { kind: "positional", value: [{ flag: "-d", test: delimiter }], bool: [/^-s$/] },
    operands: readOnlyFile,
  },
  comm: { options: { kind: "operands", regex: /^-[123]+$/ }, operands: { mode: "paths", kinds: ["file"], exact: 2, stdin: true } },
  join: { options: { kind: "operands", regex: neverOption }, operands: { mode: "paths", kinds: ["file"], exact: 2, stdin: true } },
  // diff/cmp 不剔除 `-`：`diff - a.txt` 经 inspect 拒绝，与既有行为一致。
  diff: { options: { kind: "operands", regex: /^-u$/ }, operands: { mode: "paths", kinds: ["file"], exact: 2 } },
  cmp: { options: { kind: "operands", regex: neverOption }, operands: { mode: "paths", kinds: ["file"], exact: 2 } },
  md5sum: checksum,
  sha1sum: checksum,
  sha256sum: checksum,
  cksum: checksum,
  sha384sum: checksum,
  sha512sum: checksum,
  b2sum: checksum,
  file: { options: { kind: "operands", regex: /^-b$/ }, operands: { mode: "paths", kinds: ["file", "dir"], stdin: true } },
  od: { options: { kind: "operands", regex: /^(?:-An|-tx1|-v)$/ }, operands: readOnlyFile },
  base64: { options: { kind: "operands", regex: /^-d$/ }, operands: readOnlyFile },
  hexdump: { options: { kind: "operands", regex: /^-[Ccxdobv]+$/ }, operands: readOnlyFile },
  strings: {
    options: {
      kind: "positional",
      value: [{ flag: "-n", test: count }],
      bool: [/^-a$/, /^-[nN]\d+$/, /^-t[dox]$/, /^-e[sSbBlL]$/],
    },
    operands: readOnlyFile,
  },
  realpath: { options: { kind: "operands", regex: neverOption }, operands: pathInfo },
  readlink: { options: { kind: "operands", regex: neverOption }, operands: pathInfo },
  stat: { options: { kind: "positional", value: [{ flag: "-c", test: present }], bool: [] }, operands: pathInfo },
  namei: {
    options: { kind: "operands", regex: /^-[lmovnx]+$/ },
    operands: { mode: "paths", kinds: ["file", "dir", "missing"], min: 1 },
  },
  touch: {
    options: { kind: "operands", regex: neverOption },
    operands: { mode: "paths", kinds: ["file", "missing"], write: true },
  },
  tee: {
    options: { kind: "operands", regex: /^-a$/ },
    operands: { mode: "paths", kinds: ["file", "missing"], write: true },
  },
  mkdir: {
    options: { kind: "operands", regex: /^-p$/ },
    operands: { mode: "paths", kinds: ["missing", "dir"], write: true },
  },
  // 只读系统/资源查询：仅放行查询形式；设置/写入/循环（free -s、vmstat 1）等形式不匹配 → 询问。
  date: bare,
  uptime: bare,
  arch: bare,
  nproc: bare,
  hostname: bare,
  pstree: bare,
  lscpu: bare,
  lsblk: bare,
  id: bare,
  locale: bare,
  cal: bare,
  uname: { options: { kind: "operands", regex: /^-(?:[asnrvmpio]+|-all)$/ }, operands: { mode: "none" } },
  // free 排除 -s/-c（间隔/循环）；ss/netstat 只读列举标志。
  free: { options: { kind: "operands", regex: /^-[hmgkbwtl]+$/ }, operands: { mode: "none" } },
  ss: { options: { kind: "operands", regex: /^-[ltunapw46]+$/ }, operands: { mode: "none" } },
  netstat: { options: { kind: "operands", regex: /^-[ltunapw46]+$/ }, operands: { mode: "none" } },
  ps: { options: { kind: "operands", regex: /^-[eflaxHuwWC]+$/ }, operands: { mode: "args" } },
  pgrep: { options: { kind: "operands", regex: /^-[lfaxv]+$/ }, operands: { mode: "args", max: 1 } },
  pidof: { options: { kind: "operands", regex: neverOption }, operands: { mode: "args", min: 1, max: 1 } },
  which: { options: { kind: "operands", regex: /^-a$/ }, operands: { mode: "args", min: 1 } },
  // 带路径操作数的查询：操作数须解析到区内（getconf 的配置名按相对路径核对，落在区内即可）。
  df: { options: { kind: "operands", regex: /^-[hHkmaPTi]+$/ }, operands: { mode: "paths", kinds: ["file", "dir", "missing"] } },
  getconf: { options: { kind: "operands", regex: neverOption }, operands: { mode: "paths", kinds: ["file", "dir", "missing"], min: 1 } },
};

// git 只读查询分类器：闭集白名单子命令 + 危险旗标拒绝。安全依赖三层：
// ① bash-git-policy 的配置黑名单阻断 textconv/external/pager/alias/filter 等配置驱动的执行；
// ② 子命令前仅放行无害全局选项，拒绝 -c/-C/--git-dir/--work-tree/--exec-path/-p/--paginate（配置注入、
//    改写仓库定位、强制分页）；③ 任意位置拒绝写文件（--output/-O）、显式启用驱动（--textconv/--ext-diff/
//    --filters）与脱离仓库读任意文件（--no-index）。index=true 表示该查询读取索引，需校验索引路径与完整性。
const GIT_GLOBAL_OK = new Set([
  "--no-pager",
  "-P",
  "--no-replace-objects",
  "--no-optional-locks",
  "--literal-pathspecs",
  "--no-literal-pathspecs",
  "--glob-pathspecs",
  "--no-glob-pathspecs",
  "--icase-pathspecs",
  "--no-icase-pathspecs",
]);
const GIT_ARG_REJECT = /^(?:--output(?:=.*)?|-O.*|--textconv|--ext-diff|--filters|--no-index)$/;
const GIT_BRANCH_LIST_FLAGS = new Set([
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-v",
  "-vv",
  "--verbose",
  "-l",
  "--list",
  "--color",
  "--no-color",
]);

export function classifyGitQuery(args: string[]): { index: boolean } | undefined {
  let i = 0;
  for (; i < args.length && args[i]!.startsWith("-"); i++) if (!GIT_GLOBAL_OK.has(args[i]!)) return undefined;
  const sub = args[i];
  if (sub === undefined) return undefined;
  const rest = args.slice(i + 1);
  if (rest.some((a) => GIT_ARG_REJECT.test(a))) return undefined;
  switch (sub) {
    // 读取索引：校验索引路径在区内且完整（覆盖 GIT_INDEX_FILE 指向区外、split-index 共享文件）。
    case "status":
    case "diff":
    case "ls-files":
      return { index: true };
    // 只读对象/refs/工作树，旗标面庞大：配置执行向量由黑名单阻断，命令自带危险旗标已在上方拒绝。
    case "log":
    case "shortlog":
    case "rev-list":
    case "show":
    case "blame":
    case "ls-tree":
    case "describe":
    case "merge-base":
    case "name-rev":
    case "show-ref":
    case "count-objects":
    case "for-each-ref":
    case "cat-file":
    case "rev-parse":
      return { index: false };
    case "branch":
      // 仅列举：任何位置参数（创建/重命名）或写旗标 -d/-D/-m/-M/-c/-C/-f 都不在白名单 → 拒绝。
      return rest.every((a) => GIT_BRANCH_LIST_FLAGS.has(a)) ? { index: false } : undefined;
    case "tag": {
      // 仅列举：必须含 -l/--list；拒绝 -d/-a/-s/-u/-f/-m/-F 等创建/删除/签名形式。
      if (!rest.some((a) => a === "-l" || a === "--list")) return undefined;
      return rest.some(
        (a) => /^-[dasufmF]$/.test(a) || /^--(?:delete|annotate|sign|force|file|message|local-user|cleanup)$/.test(a),
      )
        ? undefined
        : { index: false };
    }
    case "remote": {
      // 仅列举/查看 URL；show 会联网，add/remove/rename/set-url/prune 改写 → 拒绝。
      if (rest.length === 0 || rest.every((a) => a === "-v" || a === "--verbose")) return { index: false };
      if (rest[0] === "get-url" && rest.slice(1).every((a) => a === "--push" || !a.startsWith("-")))
        return { index: false };
      return undefined;
    }
    case "stash":
      // 仅 stash list；push/pop/apply/drop/clear/save/store/branch/create 改写 → 拒绝。
      return rest[0] === "list" ? { index: false } : undefined;
    case "reflog":
      // 仅 reflog [show]；expire/delete 改写 → 拒绝。
      return rest.length === 0 || rest[0] === "show" ? { index: false } : undefined;
    default:
      // commit/push/fetch/clone/checkout/switch/restore/add/rm/mv/merge/rebase/reset/clean/gc/prune/
      // config/worktree/submodule/init/apply/am/cherry-pick/revert/bisect 等改写或未知子命令 → 拒绝。
      return undefined;
  }
}
