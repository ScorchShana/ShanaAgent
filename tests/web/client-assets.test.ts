import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebServer } from "../../src/web/server.js";
import { makeRuntime } from "./helpers.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start() {
  const fixture = await makeRuntime();
  const assets = fs.mkdtempSync(path.join(os.tmpdir(), "shana web assets "));
  fs.mkdirSync(path.join(assets, "assets"));
  fs.writeFileSync(path.join(assets, "index.html"), '<script type="module" src="./assets/app.js"></script>');
  fs.writeFileSync(path.join(assets, "assets", "app.js"), "export const ready = true;");
  fs.writeFileSync(path.join(assets, "private.txt"), "not served");
  const server = new WebServer(fixture.runtime, {
    port: 0,
    token: "assets-test-token-0123456789abcdef",
    clientAssetsDirectory: assets,
    workspacePath: fixture.workspacePath,
  });
  cleanups.push(async () => {
    await fixture.cleanup(server);
    fs.rmSync(assets, { recursive: true, force: true });
  });
  await server.start();
  return { fixture, server, assets };
}

describe("Web client assets", () => {
  it("serves the built page and hashed assets without exposing the token", async () => {
    const { server } = await start();
    const page = await fetch(server.urlForBrowser);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("cache-control")).toBe("no-cache");
    expect(page.headers.get("content-security-policy")).not.toContain("unsafe-inline");
    expect(await page.text()).not.toContain(server.token);
    const script = await fetch(`${server.urlForBrowser}assets/app.js`);
    expect(script.status).toBe(200);
    expect(script.headers.get("content-type")).toContain("text/javascript");
    expect(script.headers.get("cache-control")).toContain("immutable");
    expect(await script.text()).toContain("ready = true");
  });

  it("serves only the index and asset allowlist", async () => {
    const { server } = await start();
    for (const url of [
      "private.txt",
      "assets/../private.txt",
      "assets/%2e%2e/private.txt",
      "package.json",
      "/?token=secret",
      "/index.html?x=1",
    ]) {
      const response = await fetch(new URL(url, server.urlForBrowser));
      expect(response.status, url).toBe(404);
      expect(await response.text()).not.toContain("not served");
    }
    expect((await fetch(`${server.urlForBrowser}index.html`, { method: "POST" })).status).toBe(404);
  });
});
