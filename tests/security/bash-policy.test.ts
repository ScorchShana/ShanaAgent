import { execFileSync } from "node:child_process";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { analyzeBash } from "../../src/security/bash-policy.js";
import { createPathPolicy } from "../../src/security/path-policy.js";

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "shana-bash-policy-"));
  await fs.mkdir(path.join(root, "docs"));
  for (const file of ["a.txt", "b.txt", "docs/guide.md", "a b.md"])
    await fs.writeFile(path.join(root, file), "ok");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});
function analyze(command: string, mode: "confirm" | "auto" = "auto") {
  return analyzeBash(command, { mode, pathPolicy: createPathPolicy(root) });
}
describe("Bash 命令效果", () => {
  it.each([
    "pwd",
    "printf '%s\\n' hello",
    "cat 'a b.md'",
    "cat *.txt",
    "wc -l < a.txt",
    "ls docs",
    "grep -nF -- TODO a.txt",
    "grep -i optim",
    "ls -la | grep -i optim",
    "diff -u a.txt b.txt",
    "cmp a.txt b.txt",
    "sha256sum -- a.txt",
    "test -f absent",
    "cut -d , -f 1 a.txt",
    "tr -d '\\r' < a.txt",
    "uniq a.txt",
    "cat a.txt | wc -l",
    "head -n 5 a.txt",
    "head -n5 a.txt",
    "head -5 a.txt",
    "head -20 *.txt",
    "tail -20 a.txt",
    "tail -n 2 a.txt b.txt",
    "tail -n +2 a.txt",
    "tail -c 3 a.txt",
    "cat a.txt | head -n 1",
    "head",
    "ls docs; wc -l docs/guide.md",
    "cat a.txt; cat b.txt",
    "cat a.txt | wc -l; ls docs",
    "cd -- ./docs && wc -l guide.md",
  ])("只读 %s", async (command) => {
    expect((await analyze(command, "confirm")).decision).toBe("allow");
  });
  it.each([
    "mkdir -p out/a",
    "touch new",
    "cat a.txt > b.txt",
    "printf '%s\\n' hi >> new",
    "uniq a.txt b.txt",
    "cp -- a.txt docs/",
    "cp -- a.txt new",
    "printf '%s\\n' hi | tee -a -- new other",
    "truncate -s 0 -- new",
  ])("区内写入 %s", async (command) => {
    expect((await analyze(command)).decision).toBe("allow");
    expect((await analyze(command, "confirm")).decision).toBe("ask");
    expect(await fs.readFile(path.join(root, "b.txt"), "utf8")).toBe("ok");
  });
  it.each([
    "cat a.txt && git fetch",
    'cat "$HOME/a.txt"',
    "cat '",
    "rm a.txt",
    "mv a.txt b.txt",
    "cp -R docs out",
    "ls -R docs",
    "ln -s a.txt new",
    "sort a.txt",
    "cd docs || wc -l guide.md",
    "cat a.txt > ../out",
    "echo test &",
    "printf -v PATH new",
    "cd -- -",
    "tee --output-error=warn",
    "cat a.txt;",
    "cat a.txt | unknown",
    "grep -i",
    "grep -e pat a.txt",
    "cd docs; wc -l guide.md",
    "cd docs && cat a.txt; wc -l b.txt",
    "ls; cd docs",
    "sort a.txt; ls",
    "cat a.txt;; cat b.txt",
    "tail -f a.txt",
    "tail -F a.txt",
    "head -n",
    "head -n x a.txt",
    "head -q a.txt",
    "head ../a.txt",
    "head absent",
  ])("人工 %s", async (command) => {
    expect((await analyze(command)).decision).toBe("ask");
  });
  it("分析后重新检查目标类型", async () => {
    const result = await analyze("touch new");
    expect(result.decision).toBe("allow");
    await fs.mkdir(path.join(root, "new"));
    if (result.decision === "allow") await expect(result.revalidate()).rejects.toThrow("Path target changed");
  });
  it("继承启动脚本时询问", async () => {
    vi.stubEnv("BASH_ENV", "startup");
    expect((await analyze("pwd")).decision).toBe("ask");
  });
});

describe("扩展只读命令", () => {
  it.each([
    "nl -ba a.txt",
    "tac a.txt",
    "fold -w 20 a.txt",
    "fmt -w 20 a.txt",
    "paste -d , a.txt b.txt",
    "comm a.txt b.txt",
    "join a.txt b.txt",
    "basename docs/guide.md",
    "dirname docs/guide.md",
    "seq 1 5",
    "file a.txt",
    "stat a.txt",
    "stat -c %s a.txt",
    "realpath a.txt",
    "readlink a.txt",
    "od -An -tx1 a.txt",
    "xxd a.txt",
    "xxd -",
    "xxd a.txt -",
    "xxd - -",
    "base64 a.txt",
    "base64 -d a.txt",
    "md5sum a.txt",
    "sha1sum a.txt",
    "cksum a.txt",
    "cat -",
    "wc -",
    "head -",
    "tail -",
    "grep -nF -- TODO -",
    "nl -",
    "tac -",
    "paste -d , - -",
    "comm - -",
    "join - -",
    "file -",
    "stat -",
    "sed -n '1,5p' a.txt",
    "sed '1,5d' a.txt",
    "sed -n '1,5p'",
    "rg TODO a.txt",
    "rg -n -i TODO docs",
    "rg -g '*.txt' TODO .",
    "rg '--glob=*.txt' TODO .",
    "rg --max-depth 2 TODO docs",
    "rg --color never TODO docs",
    "rg -- TODO docs",
    "rg TODO -- docs",
    "rg TODO -",
  ])("只读 %s", async (command) => {
    expect((await analyze(command, "confirm")).decision).toBe("allow");
    expect((await analyze(command)).decision).toBe("allow");
  });

  it.each([
    "nl a.txt > out",
    "tac a.txt | tee out",
    "fold -w 20 a.txt >> out",
    "paste a.txt b.txt > out",
    "file a.txt > out",
    "stat -c %s a.txt > out",
    "base64 a.txt | tee out",
    "md5sum a.txt > out",
    "xxd a.txt out.bin",
    "xxd a.txt b.txt",
    "xxd - out.bin",
    "sed -n '1,5p' a.txt > out",
    "sed '1,5d' a.txt | tee out",
    "rg TODO a.txt > out",
    "sed -i '1,5d' a.txt",
    "sed -n -i '1,5p' a.txt",
    "sed -i '1,5d' a.txt > out",
    "sed -i '1,5d' a.txt | tee out",
    "printf '%s\\n' x > a.txt && cat a.txt",
    "cat a.txt; printf '%s\\n' x > a.txt",
  ])("区内写入 %s", async (command) => {
    expect((await analyze(command)).decision).toBe("allow");
    expect((await analyze(command, "confirm")).decision).toBe("ask");
  });

  it.each([
    "nl -n ln a.txt",
    "tac -b a.txt",
    "fold -w x a.txt",
    "fmt -w",
    "paste -d ab a.txt b.txt",
    "comm a.txt",
    "join a.txt",
    "seq 1 x",
    "file -m a.txt a.txt",
    "stat -L a.txt",
    "realpath ../a.txt",
    "readlink -f a.txt",
    "od -j 1 a.txt",
    "xxd -r a.txt",
    "xxd a.txt a.txt",
    "xxd a.txt b.txt c.bin",
    "xxd docs out.bin",
    "xxd ../a.txt out.bin",
    "xxd a.txt ../out.bin",
    "xxd absent",
    "base64 --wrap=0 a.txt",
    "sed -e '1,5d' a.txt",
    "sed -f script.sed a.txt",
    "sed -n '1,5p' ../a.txt",
    "sed -i.bak '1,5d' a.txt",
    "sed --in-place '1,5d' a.txt",
    "sed -i '1,5s/x/y/' a.txt",
    "sed -i '1,5w out' a.txt",
    "sed -i '1e touch pwned' a.txt",
    "sed -i '1r ../secret' a.txt",
    "sed -i '1,5d' absent",
    "sed -i '1,5d' a.txt b.txt",
    "sed -i '1,5d' ../a.txt",
    "cat a.txt > a.txt",
    "cat a.txt | tee a.txt",
    "cp a.txt a.txt",
    "sed -i '1,5d' a.txt > a.txt",
    "sed -i '1,5d' a.txt | tee a.txt",
    "rg --pre cat TODO a.txt",
    "rg -L TODO .",
    "rg --hidden TODO .",
    "rg --no-ignore TODO .",
    "rg --pager cat TODO a.txt",
    "rg -f patterns.txt TODO a.txt",
    "rg --files",
    "rg TODO ../a.txt",
    "rg --max-depth x TODO docs",
    "rg --color sometimes TODO docs",
    "rg -g",
  ])("人工 %s", async (command) => {
    expect((await analyze(command)).decision).toBe("ask");
  });
});

describe("auto/confirm 不自动放行删除与 Git 变更", () => {
  it.each([
    "rm a.txt",
    "rm -rf docs",
    "rmdir docs",
    "unlink a.txt",
    "mv a.txt b.txt",
    "git rm a.txt",
    "git clean -fdx",
    "git checkout -- a.txt",
    "git reset --hard",
    "git restore a.txt",
    "git commit -m x",
    "git push",
    "git push origin main",
  ])("%s", async (command) => {
    expect((await analyze(command)).decision).toBe("ask");
    expect((await analyze(command, "confirm")).decision).toBe("ask");
  });
});

describe("sed 受限 in-place 替换", () => {
  it("拒绝 .git 目标", async () => {
    await fs.mkdir(path.join(root, ".git"));
    await fs.writeFile(path.join(root, ".git", "config"), "x");
    expect((await analyze("sed -i '1,5d' .git/config")).decision).toBe("ask");
  });

  it("拒绝指向区内目录的 .git 别名", async () => {
    const inside = path.join(root, "inside");
    await fs.mkdir(inside);
    await fs.symlink(inside, path.join(root, ".git"), process.platform === "win32" ? "junction" : "dir");
    expect((await analyze("touch .git/config")).decision).toBe("ask");
  });

  it("拒绝硬链接目标", async () => {
    await fs.link(path.join(root, "a.txt"), path.join(root, "hard.txt"));
    expect((await analyze("sed -i '1,5d' hard.txt")).decision).toBe("ask");
  });

  it.skipIf(process.platform === "win32")("拒绝符号链接目标", async () => {
    await fs.symlink(path.join(root, "b.txt"), path.join(root, "link.txt"));
    expect((await analyze("sed -i '1,5d' link.txt")).decision).toBe("ask");
  });

  it("复验 in-place 目标文件身份", async () => {
    const result = await analyze("sed -i '1,5d' a.txt");
    expect(result.decision).toBe("allow");
    await fs.rename(path.join(root, "a.txt"), path.join(root, "old.txt"));
    await fs.writeFile(path.join(root, "a.txt"), "replacement");
    if (result.decision === "allow") await expect(result.revalidate()).rejects.toThrow("Path target changed");
  });

  it("复验 in-place 目标硬链接数", async () => {
    const result = await analyze("sed -i '1,5d' a.txt");
    expect(result.decision).toBe("allow");
    await fs.link(path.join(root, "a.txt"), path.join(root, "hard.txt"));
    if (result.decision === "allow") await expect(result.revalidate()).rejects.toThrow("Path target changed");
  });

  it.skipIf(process.platform === "win32")("复验 in-place 目标未变成符号链接", async () => {
    const result = await analyze("sed -i '1,5d' a.txt");
    expect(result.decision).toBe("allow");
    await fs.rename(path.join(root, "a.txt"), path.join(root, "b.txt"));
    await fs.symlink(path.join(root, "b.txt"), path.join(root, "a.txt"));
    if (result.decision === "allow") await expect(result.revalidate()).rejects.toThrow("Path target changed");
  });
});

describe("xxd 输出目标", () => {
  it("拒绝 .git 目标", async () => {
    await fs.mkdir(path.join(root, ".git"));
    await fs.writeFile(path.join(root, ".git", "config"), "x");
    expect((await analyze("xxd a.txt .git/config")).decision).toBe("ask");
  });

  it("拒绝硬链接目标", async () => {
    await fs.link(path.join(root, "a.txt"), path.join(root, "hard.txt"));
    expect((await analyze("xxd a.txt hard.txt")).decision).toBe("ask");
  });

  it("复验输出目标", async () => {
    const result = await analyze("xxd a.txt new.bin");
    expect(result.decision).toBe("allow");
    await fs.mkdir(path.join(root, "new.bin"));
    if (result.decision === "allow") await expect(result.revalidate()).rejects.toThrow("Path target changed");
  });
});

describe("rg 边界", () => {
  it("允许当前 PATH 中工作区外的 rg", async () => {
    expect((await analyze("rg TODO a.txt")).decision).toBe("allow");
  });

  it.skipIf(process.platform === "win32")("拒绝工作区内的同名可执行文件", async () => {
    await fs.writeFile(path.join(root, "rg"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    vi.stubEnv("PATH", root + path.delimiter + process.env.PATH);
    expect((await analyze("rg TODO a.txt")).decision).toBe("ask");
  });

  it("拒绝外部配置注入", async () => {
    vi.stubEnv("RIPGREP_CONFIG_PATH", path.join(root, "rgconfig"));
    expect((await analyze("rg TODO a.txt")).decision).toBe("ask");
    vi.stubEnv("MAGIC", path.join(root, "magic"));
    expect((await analyze("file a.txt")).decision).toBe("ask");
  });
});

describe("ls 通配符（仅列名字/元数据）", () => {
  it.each(["ls *.md", "ls docs/*", "ls .*", "ls docs/*.md", "ls *.nomatch", "ls a?b"])(
    "只读放行 %s",
    async (command) => {
      expect((await analyze(command, "confirm")).decision).toBe("allow");
      expect((await analyze(command)).decision).toBe("allow");
    },
  );
  it.each(["ls ../*", "ls */x", "ls {a,b}", "ls /*", "ls -R *", 'ls "*.md"', "ls '*.md'"])(
    "询问 %s",
    async (command) => {
      expect((await analyze(command)).decision).toBe("ask");
    },
  );
  it("前缀目录含 - 开头目录项时询问（选项注入缓解）", async () => {
    await fs.writeFile(path.join(root, "-R"), "x");
    expect((await analyze("ls *")).decision).toBe("ask");
    await fs.writeFile(path.join(root, "docs", "-L"), "x");
    expect((await analyze("ls docs/*")).decision).toBe("ask");
  });
  it("revalidate 期间新增 - 开头目录项报路径错误", async () => {
    const result = await analyze("ls *");
    expect(result.decision).toBe("allow");
    await fs.writeFile(path.join(root, "-R"), "x");
    if (result.decision === "allow") await expect(result.revalidate()).rejects.toThrow("Path target changed");
  });
  it("匹配项是指向区外的符号链接时放行（ls 只读链接本体）", async () => {
    const external = await fs.mkdtemp(path.join(os.tmpdir(), "shana-bash-glob-external-"));
    try {
      await fs.symlink(
        external,
        path.join(root, "linked"),
        process.platform === "win32" ? "junction" : "dir",
      );
      expect((await analyze("ls *")).decision).toBe("allow");
    } finally {
      await fs.rm(external, { recursive: true, force: true });
    }
  });
});

describe("只读命令通配符（单层展开并逐项核对）", () => {
  it.each([
    "echo *.md",
    "printf '%s\\n' *.txt",
    "basename *.txt",
    "dirname docs/*.md",
    "test -f a*.txt",
    "tr -d a*.txt",
    "cat *.txt",
    "cat *.md",
    "cat a?txt",
    "cat docs/*.md",
    "cat ./docs/*.md",
    "wc -l *.txt",
    "nl -ba *.txt",
    "tac *.txt",
    "head -20 *.txt",
    "head -n 1 *.txt",
    "tail -5 *.txt",
    "fold -w 20 *.txt",
    "fmt -w 20 *.txt",
    "paste -d , *.txt",
    "comm *.txt",
    "join *.txt",
    "grep -n TODO *.txt",
    "grep -n 'a*' *.txt",
    'grep -n "a\\|b" *.md',
    "rg TODO *.txt",
    "diff -u *.txt",
    "cmp *.txt",
    "md5sum *.txt",
    "sha1sum *.txt",
    "sha256sum *.txt",
    "cksum *.txt",
    "file *.txt",
    "stat -c %s *.txt",
    "realpath *.txt",
    "readlink *.txt",
    "od -An -tx1 *.txt",
    "base64 *.txt",
    "cut -d , -f 1 *.txt",
  ])("只读放行 %s", async (command) => {
    expect((await analyze(command, "confirm")).decision).toBe("allow");
    expect((await analyze(command)).decision).toBe("allow");
  });

  it.each([
    "cat '*.txt'",
    'cat "*.txt"',
    "cat docs/*/*.md",
    "cat ../*.txt",
    "cat /*",
    "cat {a,b}.txt",
    "cat $HOME/*.txt",
    "cat ~/*.txt",
    "cat [ab].txt",
    "cat *.nomatch",
    "cat *",
    "touch *.txt",
    "rm *.txt",
    "cp *.txt out",
    "xxd a.txt *.txt",
    "uniq *.txt",
    "sed -i '1d' *.txt",
  ])("询问 %s", async (command) => {
    expect((await analyze(command)).decision).toBe("ask");
  });

  it("匹配项以 - 开头时询问（选项注入缓解）", async () => {
    await fs.writeFile(path.join(root, "-R.txt"), "x");
    expect((await analyze("cat *.txt")).decision).toBe("ask");
  });

  it("只读通配符与旧式计数组合的原始搜索命令放行", async () => {
    await fs.writeFile(path.join(root, "config.toml"), "x");
    expect(
      (
        await analyze(
          'grep -n "shutdown_grace_s\\|shutdown" docs/*.md config.toml | head -20',
        )
      ).decision,
    ).toBe("allow");
  });

  it("默认不匹配隐藏项，模式以 . 开头时才纳入", async () => {
    const external = await fs.mkdtemp(path.join(os.tmpdir(), "shana-read-glob-hidden-"));
    try {
      await fs.symlink(
        external,
        path.join(root, ".hidden.txt"),
        process.platform === "win32" ? "junction" : "dir",
      );
      expect((await analyze("cat *.txt")).decision).toBe("allow");
      expect((await analyze("stat .*.txt")).decision).toBe("ask");
    } finally {
      await fs.rm(external, { recursive: true, force: true });
    }
  });

  it("匹配数量超过上限时询问", async () => {
    await Promise.all(
      Array.from({ length: 257 }, (_, index) =>
        fs.writeFile(path.join(root, `f${String(index).padStart(3, "0")}.txt`), "x"),
      ),
    );
    expect((await analyze("cat *.txt")).decision).toBe("ask");
  });

  it("前缀目录经符号链接指向区外时询问", async () => {
    const external = await fs.mkdtemp(path.join(os.tmpdir(), "shana-read-glob-external-"));
    try {
      await fs.writeFile(path.join(external, "data.md"), "outside");
      await fs.symlink(
        external,
        path.join(root, "linked"),
        process.platform === "win32" ? "junction" : "dir",
      );
      expect((await analyze("cat linked/*.md")).decision).toBe("ask");
    } finally {
      await fs.rm(external, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("匹配项是指向区外的文件链接时询问", async () => {
    const external = await fs.mkdtemp(path.join(os.tmpdir(), "shana-read-glob-file-"));
    try {
      await fs.writeFile(path.join(external, "data.txt"), "outside");
      await fs.symlink(path.join(external, "data.txt"), path.join(root, "linked.txt"));
      expect((await analyze("cat *.txt")).decision).toBe("ask");
    } finally {
      await fs.rm(external, { recursive: true, force: true });
    }
  });

  it("revalidate 期间新增匹配项报路径错误", async () => {
    const result = await analyze("cat *.txt");
    expect(result.decision).toBe("allow");
    await fs.writeFile(path.join(root, "c.txt"), "x");
    if (result.decision === "allow") await expect(result.revalidate()).rejects.toThrow("Path target changed");
  });

  it.skipIf(process.platform === "win32")("revalidate 期间匹配项变成区外链接报路径错误", async () => {
    const external = await fs.mkdtemp(path.join(os.tmpdir(), "shana-read-glob-swap-"));
    try {
      const result = await analyze("cat *.txt");
      expect(result.decision).toBe("allow");
      await fs.rm(path.join(root, "a.txt"));
      await fs.writeFile(path.join(external, "a.txt"), "outside");
      await fs.symlink(path.join(external, "a.txt"), path.join(root, "a.txt"));
      if (result.decision === "allow")
        await expect(result.revalidate()).rejects.toThrow("Path target changed");
    } finally {
      await fs.rm(external, { recursive: true, force: true });
    }
  });
});

it("checks the final copy destination and every tee operand", async () => {
  expect((await analyze("printf '%s' hi | tee -- new ../other")).decision).toBe("ask");
  await fs.mkdir(path.join(root, "docs", "a.txt"));
  expect((await analyze("cp -- a.txt docs/")).decision).toBe("ask");
});

it("requires approval for an external directory reached through a workspace link", async () => {
  const external = await fs.mkdtemp(path.join(os.tmpdir(), "shana-bash-external-"));
  try {
    await fs.writeFile(path.join(external, "data"), "outside");
    await fs.symlink(external, path.join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
    expect((await analyze("cat linked/data")).decision).toBe("ask");
    expect((await analyze("touch linked/new")).decision).toBe("ask");
  } finally {
    await fs.rm(external, { recursive: true, force: true });
  }
});

it("revalidates the directory used by cd", async () => {
  const result = await analyze("cd docs && wc -l guide.md");
  expect(result.decision).toBe("allow");
  const old = path.join(root, "docs");
  await fs.rename(old, path.join(root, "moved"));
  await fs.writeFile(old, "file");
  if (result.decision === "allow") await expect(result.revalidate()).rejects.toThrow("Path target changed");
});

it.each(["pwd\u00a0", "cat\u000b a.txt", "cat\\ a.txt"])(
  "rejects unsupported token separators",
  async (command) => {
    expect((await analyze(command)).decision).toBe("ask");
  },
);

it("records validated forms and real targets for a pipeline", async () => {
  const result = await analyze("cat a.txt | tee -- new");
  expect(result).toMatchObject({
    decision: "allow",
    commands: ["cat a.txt", "tee -- new"],
    readPaths: [path.join(root, "a.txt")],
    writePaths: [path.join(root, "new")],
  });
});

it("asks for compound writes when a workspace directory participates in command lookup", async () => {
  vi.stubEnv("PATH", path.join(root, "docs") + path.delimiter + process.env.PATH);
  expect((await analyze("touch new && wc -l a.txt")).decision).toBe("ask");
});

it.skipIf(process.platform === "win32")("accepts a verified absolute Bash for probes after cd", async () => {
  vi.stubEnv("PATH", ".:/usr/bin:/bin");
  await fs.writeFile(path.join(root, "docs", "bash"), "", { mode: 0o755 });
  expect((await analyze("cd docs && wc -l guide.md", "confirm")).decision).toBe("allow");
});

it("resolves Git through the actual Bash command path", async () => {
  execFileSync("git", ["init", "-q"], { cwd: root });
  for (const command of ["git rev-parse --show-toplevel", "git ls-files --cached"]) {
    const result = await analyze(command);
    expect(result.decision).toBe("allow");
    if (result.decision === "allow") await result.revalidate();
  }
});

it.runIf(process.platform !== "win32")("接受区内绝对路径", async () => {
  expect((await analyze(`cat "${root}/a.txt"`, "confirm")).decision).toBe("allow");
  expect((await analyze(`cd "${root}" && wc -l a.txt`, "confirm")).decision).toBe("allow");
});

describe.skipIf(process.platform !== "win32")("工作区内绝对路径", () => {
  const nativeRoot = () => root.replaceAll("\\", "/");
  // cygpath -u 可能返回 /tmp 等挂载别名；测试固定使用可复核的盘符形式。
  const msysRoot = () => `/${nativeRoot()[0]!.toLowerCase()}${nativeRoot().slice(2)}`;

  it("原生盘符形式只读放行", async () => {
    expect((await analyze(`cat "${nativeRoot()}/a.txt"`, "confirm")).decision).toBe("allow");
    expect((await analyze(`sed -n '1,5p' "${nativeRoot()}/a.txt"`, "confirm")).decision).toBe("allow");
  });

  it("MSYS 盘符形式只读放行", async () => {
    expect((await analyze(`cat "${msysRoot()}/a.txt"`, "confirm")).decision).toBe("allow");
    expect((await analyze(`sed -n '1,5p' "${msysRoot()}/a.txt"`, "confirm")).decision).toBe("allow");
  });

  it("绝对路径 cd 后按新目录解析相对路径", async () => {
    expect((await analyze(`cd "${nativeRoot()}" && wc -l a.txt`, "confirm")).decision).toBe("allow");
    expect((await analyze(`cd "${msysRoot()}" && wc -l a.txt`, "confirm")).decision).toBe("allow");
  });

  it("区内绝对路径写入", async () => {
    expect((await analyze(`printf '%s\\n' hi > "${nativeRoot()}/new"`)).decision).toBe("allow");
    expect((await analyze(`printf '%s\\n' hi > "${msysRoot()}/new"`)).decision).toBe("allow");
    expect((await analyze(`printf '%s\\n' hi > "${nativeRoot()}/new"`, "confirm")).decision).toBe("ask");
  });

  it("拒绝有歧义或越界的绝对形式", async () => {
    const native = nativeRoot();
    for (const command of [
      'cat "C:/Windows/win.ini"',
      'cat "/c/Windows/win.ini"',
      'cat "C:a.txt"',
      `cat "${native}/a.txt:stream"`,
      'cat "//server/share/a.txt"',
      `cat "${native}/../a.txt"`,
      `cat "${native}/con"`,
      `cat "${native}/a."`,
      "cat 'D:\\a.txt'",
    ])
      expect((await analyze(command)).decision).toBe("ask");
  });

  it("绝对通配符仍未放行", async () => {
    const native = nativeRoot();
    if (native.includes(" ")) return;
    expect((await analyze(`ls ${native}/*.md`)).decision).toBe("ask");
  });

  it("复验绝对目标类型", async () => {
    const result = await analyze(`cat "${nativeRoot()}/a.txt"`);
    expect(result.decision).toBe("allow");
    await fs.rename(path.join(root, "a.txt"), path.join(root, "old.txt"));
    await fs.mkdir(path.join(root, "a.txt"));
    if (result.decision === "allow") await expect(result.revalidate()).rejects.toThrow("Path target changed");
  });

  it("绝对路径经 junction 指向区外时询问", async () => {
    const external = await fs.mkdtemp(path.join(os.tmpdir(), "shana-abs-external-"));
    try {
      await fs.symlink(external, path.join(root, "linked"), "junction");
      expect((await analyze(`cat "${nativeRoot()}/linked/data"`)).decision).toBe("ask");
    } finally {
      await fs.rm(external, { recursive: true, force: true });
    }
  });
});
