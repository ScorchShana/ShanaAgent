import { execFileSync } from "node:child_process";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { analyzeBash } from "../../src/security/bash-policy.js";
import { createPathPolicy } from "../../src/security/path-policy.js";
import { detectShell } from "../../src/tools/shell.js";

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
// 与分析器同源的出处探测：用 detectShell 选中的 bash 跑 `command -v`，按白名单目录核对。
// 缺少该二进制或出处越界的平台上跳过 allow 断言；reject 断言与出处无关，照常运行。
const probeShell = detectShell(process.platform).executable;
function binOk(name: string): boolean {
  try {
    const resolved = execFileSync(probeShell, ["-c", `command -v ${name}`], { encoding: "utf8" }).trim();
    return new RegExp(`^/(?:bin|usr/bin|mingw64/bin|ucrt64/bin)/${name}(?:\\.exe)?$`).test(resolved);
  } catch {
    return false;
  }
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
    "grep -r TODO docs",
    "grep -rn TODO .",
    "grep -R -n TODO docs",
    "grep -R --include=*.md TODO docs",
    "grep -r --exclude-dir docs TODO .",
    "grep -r TODO",
    "ls -la | grep -i optim",
    "diff -u a.txt b.txt",
    "cmp a.txt b.txt",
    "sha256sum -- a.txt",
    "sha384sum a.txt",
    "sha512sum a.txt",
    "b2sum a.txt",
    "b2sum -",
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
    "grep -r -e TODO docs",
    "grep -r TODO docs --include",
    "grep -r --exclude-from=patterns TODO docs",
    "grep -r --directories=recurse TODO docs",
    "grep -r -L TODO docs",
    "grep -r TODO ../",
    "grep -R TODO /",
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

describe("mv 移动/重命名", () => {
  it.each([
    "mv a.txt b.txt",
    "mv a.txt docs/",
    "mv -- a.txt new",
    "mv docs renamed",
  ])("区内 %s", async (command) => {
    expect((await analyze(command)).decision).toBe("allow");
    expect((await analyze(command, "confirm")).decision).toBe("ask");
  });
  it.each([
    "mv -R a.txt b.txt",
    "mv -f a.txt b.txt",
    "mv -t docs a.txt",
    "mv a.txt a.txt",
    "mv a.txt ../out",
    "mv a.txt /etc/passwd",
  ])("拒绝 %s", async (command) => {
    expect((await analyze(command)).decision).toBe("ask");
  });
  it("源与目标均为已存在目录（合并）询问", async () => {
    await fs.mkdir(path.join(root, "dir2"));
    expect((await analyze("mv docs dir2")).decision).toBe("ask");
  });
  it("拒绝 .git 落点", async () => {
    await fs.mkdir(path.join(root, ".git"));
    expect((await analyze("mv a.txt .git/x")).decision).toBe("ask");
  });
});

describe("只读系统/资源查询", () => {
  const allowed: [string, string][] = [
    ["date", "date"],
    ["uname", "uname -a"],
    ["id", "id"],
    ["hostname", "hostname"],
    ["nproc", "nproc"],
    ["arch", "arch"],
    ["locale", "locale"],
    ["ps", "ps -ef"],
    ["which", "which rg"],
    ["df", "df -h"],
    ["du", "du -sh docs"],
    ["getconf", "getconf PATH_MAX ."],
    ["uptime", "uptime"],
    ["cal", "cal"],
    ["free", "free -h"],
    ["lsblk", "lsblk"],
    ["lscpu", "lscpu"],
    ["pgrep", "pgrep -l node"],
    ["pidof", "pidof node"],
    ["pstree", "pstree"],
    ["ss", "ss -ltn"],
    ["netstat", "netstat -ltn"],
  ];
  for (const [bin, command] of allowed) {
    it.skipIf(!binOk(bin))(`放行 ${command}`, async () => {
      expect((await analyze(command)).decision).toBe("allow");
      expect((await analyze(command, "confirm")).decision).toBe("allow");
    });
  }
  it("放行 command -v 查询", async () => {
    expect((await analyze("command -v git")).decision).toBe("allow");
  });
  it.each([
    "date -s 2020-01-01",
    "hostname evil.example.com",
    "free -s 5",
    "du -L docs",
    "du -H docs",
    "du --dereference docs",
    "du ../outside",
    "df /etc",
    "getconf PATH_MAX /etc",
    "ps -o pid",
    "which",
    "pgrep -l node extra",
    "command",
    "command -v",
    "command ls -l",
  ])("拒绝 %s", async (command) => {
    expect((await analyze(command)).decision).toBe("ask");
  });
});

describe("文件信息/编码与归档列举", () => {
  // hexdump/strings/namei 在 Windows 缺失或出处越界：allow 断言按出处跳过，reject 断言与出处无关照常运行。
  const infoAllowed: [string, string][] = [
    ["hexdump", "hexdump -C a.txt"],
    ["strings", "strings a.txt"],
    ["namei", "namei docs/guide.md"],
  ];
  for (const [bin, command] of infoAllowed) {
    it.skipIf(!binOk(bin))(`放行 ${command}`, async () => {
      expect((await analyze(command)).decision).toBe("allow");
      expect((await analyze(command, "confirm")).decision).toBe("allow");
    });
  }
  it.each([
    "hexdump -e x a.txt",
    "hexdump -f fmt.txt a.txt",
    "strings -t z a.txt",
    "namei",
    "namei /etc/passwd",
    "file -m magic.mgc a.txt",
    "stat -L a.txt",
    "readlink -f a.txt",
  ])("拒绝 %s", async (command) => {
    expect((await analyze(command)).decision).toBe("ask");
  });

  describe("归档列举（仅 -t/-l 模式，归档须区内）", () => {
    beforeEach(async () => {
      for (const name of ["a.tar", "a.tgz", "a.zip", "a.gz"]) await fs.writeFile(path.join(root, name), "x");
    });
    const archives: [string, string][] = [
      ["tar", "tar -tf a.tar"],
      ["tar", "tar -tzf a.tgz"],
      ["unzip", "unzip -l a.zip"],
      ["gzip", "gzip -l a.gz"],
    ];
    for (const [bin, command] of archives) {
      it.skipIf(!binOk(bin))(`放行 ${command}`, async () => {
        expect((await analyze(command)).decision).toBe("allow");
        expect((await analyze(command, "confirm")).decision).toBe("allow");
      });
    }
    it.each([
      "tar -xf a.tar",
      "tar -cf out.tar a.txt",
      "tar -tzf a.tgz extra",
      "tar -zf a.tgz",
      "unzip a.zip",
      "unzip -l a.zip member",
      "gzip -d a.gz",
      "gzip a.txt",
      "tar -tf ../outside.tar",
      "tar -tf /etc/x.tar",
    ])("拒绝 %s", async (command) => {
      expect((await analyze(command)).decision).toBe("ask");
    });
  });
});

describe("受限 find/fd/tree 搜索", () => {
  // find 在 Windows 出处合规可跑 allow 断言；fd（出处越界）/tree（缺失）按出处跳过；reject 断言与出处无关。
  const allowed: [string, string][] = [
    ["find", "find docs -type f -name '*.md'"],
    ["find", "find . -maxdepth 2 -name guide.md"],
    ["find", "find docs -type f -print"],
    ["fd", "fd -e md TODO docs"],
    ["tree", "tree -L 2 docs"],
    ["tree", "tree -L 2 -a docs"],
  ];
  for (const [bin, command] of allowed) {
    it.skipIf(!binOk(bin))(`放行 ${command}`, async () => {
      expect((await analyze(command)).decision).toBe("allow");
      expect((await analyze(command, "confirm")).decision).toBe("allow");
    });
  }
  it.each([
    "find docs -delete",
    "find docs -exec rm",
    "find docs -execdir ls",
    "find docs -ok rm",
    "find docs -okdir rm",
    "find docs -fprint out.txt",
    "find docs -fprintf out.txt %p",
    "find docs -fls out.txt",
    "find /etc -name passwd",
    "find ../outside -name x",
    "fd --exec rm",
    "fd --exec-batch rm",
    "fd -x rm",
    "fd -X rm",
    "fd --delete",
    "fd TODO /etc",
    "tree -o out.html docs",
    "tree -H base docs",
    "tree /etc",
  ])("拒绝 %s", async (command) => {
    expect((await analyze(command)).decision).toBe("ask");
  });
  it("跟随形式遇符号链接询问，默认形式放行", async () => {
    const external = await fs.mkdtemp(path.join(os.tmpdir(), "shana-find-follow-"));
    try {
      await fs.writeFile(path.join(external, "secret.txt"), "x");
      await fs.symlink(external, path.join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
      if (binOk("find")) {
        expect((await analyze("find . -name secret.txt")).decision).toBe("allow");
        expect((await analyze("find -L . -name secret.txt")).decision).toBe("ask");
        expect((await analyze("find -H . -name secret.txt")).decision).toBe("ask");
      }
    } finally {
      await fs.rm(external, { recursive: true, force: true });
    }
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

describe("递归 grep", () => {
  it("原始递归 grep 命令放行", async () => {
    await fs.mkdir(path.join(root, "src"));
    await fs.mkdir(path.join(root, "test"));
    await fs.writeFile(path.join(root, "src", "pool.cpp"), "int x;");
    expect(
      (
        await analyze(
          'grep -R "disk_access_count\\|GetAccessCount\\|Flush()" -n src test --include=*.cpp --include=*.h | head -80',
        )
      ).decision,
    ).toBe("allow");
  });

  it("无符号链接时 -r/-R 均放行", async () => {
    expect((await analyze("grep -r needle docs")).decision).toBe("allow");
    expect((await analyze("grep -R -n needle docs")).decision).toBe("allow");
    expect((await analyze("grep -R needle")).decision).toBe("allow");
  });

  it("-r 跳过符号链接，-R 遇到符号链接询问", async () => {
    const external = await fs.mkdtemp(path.join(os.tmpdir(), "shana-grep-recursive-"));
    try {
      await fs.writeFile(path.join(external, "secret.txt"), "needle");
      await fs.symlink(
        external,
        path.join(root, "linked"),
        process.platform === "win32" ? "junction" : "dir",
      );
      expect((await analyze("grep -r needle .")).decision).toBe("allow");
      expect((await analyze("grep -R needle .")).decision).toBe("ask");
      expect((await analyze("grep -r needle linked")).decision).toBe("ask");
      expect((await analyze("grep -R needle linked")).decision).toBe("ask");
    } finally {
      await fs.rm(external, { recursive: true, force: true });
    }
  });

  it("revalidate 期间 -R 根下新增符号链接报路径错误", async () => {
    const result = await analyze("grep -R needle .");
    expect(result.decision).toBe("allow");
    const external = await fs.mkdtemp(path.join(os.tmpdir(), "shana-grep-recursive-race-"));
    try {
      await fs.symlink(
        external,
        path.join(root, "linked"),
        process.platform === "win32" ? "junction" : "dir",
      );
      if (result.decision === "allow") await expect(result.revalidate()).rejects.toThrow("Path target changed");
    } finally {
      await fs.rm(external, { recursive: true, force: true });
    }
  });

  it("revalidate 期间 -r 根下新增符号链接仍放行", async () => {
    const result = await analyze("grep -r needle .");
    expect(result.decision).toBe("allow");
    const external = await fs.mkdtemp(path.join(os.tmpdir(), "shana-grep-recursive-safe-"));
    try {
      await fs.symlink(
        external,
        path.join(root, "linked"),
        process.platform === "win32" ? "junction" : "dir",
      );
      if (result.decision === "allow") await expect(result.revalidate()).resolves.toBeUndefined();
    } finally {
      await fs.rm(external, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("根下特殊文件询问", async () => {
    execFileSync("mkfifo", [path.join(root, "pipe")]);
    expect((await analyze("grep -r needle .")).decision).toBe("ask");
    expect((await analyze("grep -R needle .")).decision).toBe("ask");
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
  // git 只读放行要求受控环境：清空 harness/CI 注入的非白名单 GIT_*（如 GIT_EDITOR），否则 knownEnvironment 拒绝 → ask。
  for (const key of Object.keys(process.env)) if (/^GIT_/i.test(key)) vi.stubEnv(key, undefined);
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
