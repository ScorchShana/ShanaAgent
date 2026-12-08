import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { analyzeGitQuery } from "../../src/security/bash-git-policy.js";
import { createPathPolicy } from "../../src/security/path-policy.js";
import { detectShell } from "../../src/tools/shell.js";
import { cleanupTempDirs, tempDir } from "../tools/helpers.js";

// git 策略分析要求受控 git 环境：knownEnvironment() 会因任何非白名单 GIT_* 变量（harness/CI 常注入
// GIT_EDITOR、GIT_AUTHOR_* 等）拒绝，令所有只读查询降级 ask。逐用例清空环境保证跨环境确定性；用例自身
// 需要的 GIT_*（如 GIT_INDEX_FILE）由 vi.stubEnv 单独设置，afterEach 的 unstubAllEnvs 一并还原。
beforeEach(() => {
  for (const key of Object.keys(process.env)) if (/^GIT_/i.test(key)) vi.stubEnv(key, undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  cleanupTempDirs();
});

function repository() {
  const root = tempDir();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q");
  fs.writeFileSync(path.join(root, "file"), "content");
  git("add", "file");
  return { root, git, policy: createPathPolicy(root) };
}

it("checks the effective index and rechecks environment changes", async () => {
  const { root, policy } = repository();
  const args = ["ls-files", "--cached"];
  const result = await analyzeGitQuery(args, root, policy, "confirm");
  expect(result.decision).toBe("allow");
  vi.stubEnv("GIT_INDEX_FILE", path.join(root, ".git", "local-index"));
  expect((await analyzeGitQuery(args, root, policy, "auto")).decision).toBe("allow");
  vi.stubEnv("GIT_INDEX_FILE", path.join(tempDir(), "index"));
  expect((await analyzeGitQuery(args, root, policy, "auto")).decision).toBe("ask");
  if (result.decision === "allow") await expect(result.revalidate()).rejects.toThrow("Path target changed");
});

it("allows split index only in auto without freshening it during analysis", async () => {
  const { root, git, policy } = repository();
  git("update-index", "--split-index");
  const shared = fs.readdirSync(path.join(root, ".git")).find((name) => name.startsWith("sharedindex."))!;
  const target = path.join(root, ".git", shared);
  fs.utimesSync(target, 1000000, 1000000);
  const before = fs.statSync(target).mtimeMs;
  const args = ["ls-files", "--cached"];
  expect((await analyzeGitQuery(args, root, policy, "confirm")).decision).toBe("ask");
  const result = await analyzeGitQuery(args, root, policy, "auto");
  expect(result.decision).toBe("allow");
  if (result.decision === "allow") await result.revalidate();
  expect(fs.statSync(target).mtimeMs).toBe(before);
  const shell = detectShell();
  const listing = execFileSync(shell.executable, shell.argumentsFor("git ls-files --cached"), {
    cwd: root,
    encoding: "utf8",
  });
  expect(listing.trim()).toBe("file");
  expect(fs.statSync(target).mtimeMs).toBeGreaterThan(before);
  fs.linkSync(target, path.join(tempDir(), "external-name"));
  expect((await analyzeGitQuery(args, root, policy, "auto")).decision).toBe("ask");
});

it("checks both the per-worktree and common metadata directories", async () => {
  const { root, git, policy } = repository();
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
  const linked = path.join(root, "linked");
  git("worktree", "add", "--detach", linked, "HEAD");
  for (const args of [
    ["rev-parse", "--show-toplevel"],
    ["ls-files", "--cached"],
  ]) {
    expect((await analyzeGitQuery(args, linked, policy, "auto")).decision).toBe("allow");
    expect((await analyzeGitQuery(args, linked, createPathPolicy(linked), "auto")).decision).toBe("ask");
  }
  git("-C", linked, "update-index", "--split-index");
  expect((await analyzeGitQuery(["ls-files", "--cached"], linked, policy, "auto")).decision).toBe("allow");
});

it("recognizes index version 4 and does not treat a filename as a link extension", async () => {
  const { root, git, policy } = repository();
  fs.writeFileSync(path.join(root, "link"), "content");
  git("add", "link");
  git("update-index", "--index-version=4");
  expect((await analyzeGitQuery(["ls-files", "--cached"], root, policy, "confirm")).decision).toBe("allow");
});

describe("git 只读批次（分类器 + 本地配置黑名单）", () => {
  const readOnly: string[][] = [
    ["status"],
    ["status", "--short"],
    ["log"],
    ["log", "--oneline", "-5"],
    ["log", "-p"],
    ["show", "HEAD"],
    ["diff"],
    ["diff", "--cached"],
    ["diff", "--stat"],
    ["blame", "file"],
    ["shortlog"],
    ["branch"],
    ["branch", "-a"],
    ["branch", "-v"],
    ["tag", "-l"],
    ["tag", "--list"],
    ["remote"],
    ["remote", "-v"],
    ["ls-tree", "HEAD"],
    ["describe"],
    ["for-each-ref"],
    ["rev-list", "--all"],
    ["merge-base", "HEAD", "HEAD"],
    ["name-rev", "HEAD"],
    ["show-ref"],
    ["cat-file", "-p", "HEAD"],
    ["count-objects", "-v"],
    ["reflog", "show"],
    ["stash", "list"],
    ["ls-files", "--others"],
    ["ls-files", "--modified", "-z"],
    ["rev-parse", "--show-toplevel"],
  ];
  for (const args of readOnly) {
    it(`放行 git ${args.join(" ")}`, async () => {
      const { root, policy } = repository();
      expect((await analyzeGitQuery(args, root, policy, "auto")).decision).toBe("allow");
    });
  }

  const rejected: string[][] = [
    ["config", "--get", "user.name"],
    ["config", "--list"],
    ["commit", "-m", "x"],
    ["push"],
    ["push", "origin", "main"],
    ["pull"],
    ["fetch"],
    ["clone", "url"],
    ["checkout", "main"],
    ["switch", "main"],
    ["restore", "file"],
    ["add", "file"],
    ["rm", "file"],
    ["mv", "a", "b"],
    ["merge", "x"],
    ["rebase"],
    ["reset", "--hard"],
    ["clean", "-fdx"],
    ["gc"],
    ["prune"],
    ["log", "--output=evil.txt"],
    ["log", "-Oorderfile"],
    ["diff", "--no-index", "a", "b"],
    ["show", "--textconv"],
    ["log", "--ext-diff"],
    ["cat-file", "--filters", "--batch"],
    ["branch", "-d", "main"],
    ["branch", "newbranch"],
    ["tag", "v1"],
    ["tag", "-d", "v1"],
    ["remote", "show", "origin"],
    ["remote", "add", "x", "url"],
    ["stash"],
    ["stash", "drop"],
    ["reflog", "expire"],
    ["-c", "alias.x=log", "log"],
    ["-C", "/etc", "status"],
    ["--paginate", "log"],
  ];
  for (const args of rejected) {
    it(`拒绝 git ${args.join(" ")}`, async () => {
      const { root, policy } = repository();
      expect((await analyzeGitQuery(args, root, policy, "auto")).decision).toBe("ask");
    });
  }

  it("仓库本地配置含 textconv/external/pager/alias/filter 时整次询问", async () => {
    for (const [key, value] of [
      ["diff.foo.textconv", "cat"],
      ["diff.external", "evil"],
      ["pager.log", "evil"],
      ["core.pager", "evil"],
      ["alias.lg", "log --oneline"],
      ["filter.lfs.clean", "evil"],
    ]) {
      const { root, git, policy } = repository();
      git("config", key, value);
      expect((await analyzeGitQuery(["log"], root, policy, "auto")).decision).toBe("ask");
      expect((await analyzeGitQuery(["status"], root, policy, "auto")).decision).toBe("ask");
    }
  });

  it("blame + 本地 textconv driver 询问", async () => {
    const { root, git, policy } = repository();
    git("config", "diff.txt.textconv", "cat");
    expect((await analyzeGitQuery(["blame", "file"], root, policy, "auto")).decision).toBe("ask");
  });
});
