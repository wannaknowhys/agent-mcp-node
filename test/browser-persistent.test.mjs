import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { BROWSER_STATES, ERROR_CODES, isProfileLockError, listPersistentProfiles } from "../src/browser/lifecycle.mjs";
import { BrowserManager } from "../src/browser/manager.mjs";
import { parseLoginArgs, resolveLoginPlan, runBrowserLogin } from "../scripts/browser-login.mjs";

function makeTempDir(prefix = "pw06-persist-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakePlaywright({ launchPersistentContext } = {}) {
  const launches = [];
  const makeContext = () => {
    const ctx = new EventEmitter();
    ctx.pages = () => [];
    ctx.newPage = async () => {
      const page = new EventEmitter();
      page._url = "about:blank";
      page.mainFrame = () => page;
      page.url = () => page._url;
      page.title = async () => "";
      page.goto = async (url) => {
        page._url = url;
      };
      page.close = async () => {
        page.emit("close");
      };
      return page;
    };
    ctx.close = async () => {
      ctx.emit("close");
    };
    return ctx;
  };

  return {
    launches,
    playwright: {
      version: "1.66.1-fake",
      chromium: {
        executablePath: () => process.execPath,
        launchPersistentContext: async (profileDir, options) => {
          launches.push({ profileDir, options });
          if (typeof launchPersistentContext === "function") {
            return launchPersistentContext(profileDir, options);
          }
          return makeContext();
        },
        launch: async () => {
          throw new Error("ephemeral launch should not be called in persistent test");
        },
      },
    },
  };
}

test("isProfileLockError detects Chromium SingletonLock/ProcessSingleton and in-use messages", () => {
  assert.equal(isProfileLockError(new Error("Failed to create a ProcessSingleton for your profile directory.")), true);
  assert.equal(isProfileLockError(new Error("SingletonLock exists and process is still running")), true);
  assert.equal(isProfileLockError(new Error("The profile appears to be in use by another Chromium process.")), true);
  assert.equal(isProfileLockError(new Error("profile is already in use")), true);
  assert.equal(isProfileLockError(new Error("user data directory is already in use")), true);
  assert.equal(isProfileLockError(new Error("Opening in existing browser session.")), true);
  assert.equal(isProfileLockError(new Error("net::ERR_CONNECTION_REFUSED")), false);
  assert.equal(isProfileLockError(null), false);
});

test("listPersistentProfiles lists only valid directory names sorted without reading contents", () => {
  const tmpDir = makeTempDir();
  const profilesDir = path.join(tmpDir, "profiles");
  fs.mkdirSync(path.join(profilesDir, "zeta"), { recursive: true });
  fs.mkdirSync(path.join(profilesDir, "alpha"), { recursive: true });
  fs.mkdirSync(path.join(profilesDir, "work.profile_1"), { recursive: true });
  fs.mkdirSync(path.join(profilesDir, "bad space name"), { recursive: true });
  fs.writeFileSync(path.join(profilesDir, "Cookies"), "should-never-be-read", "utf8");
  fs.writeFileSync(path.join(profilesDir, "zeta", "Cookies"), "secret-cookie", "utf8");

  try {
    const names = listPersistentProfiles(profilesDir);
    assert.deepEqual(names, ["alpha", "work.profile_1", "zeta"]);
    assert.deepEqual(listPersistentProfiles(path.join(tmpDir, "missing")), []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("browser-login parseLoginArgs validates flags and rejects unsafe arguments", () => {
  const parsed = parseLoginArgs([
    "--profile", "work",
    "--channel=msedge",
    "--url", "https://example.com/login",
    "--data-dir", "C:\\tmp\\browser-data",
    "--dry-run",
  ]);
  assert.equal(parsed.profile, "work");
  assert.equal(parsed.channel, "msedge");
  assert.equal(parsed.url, "https://example.com/login");
  assert.equal(parsed.dataDir, "C:\\tmp\\browser-data");
  assert.equal(parsed.dryRun, true);

  assert.throws(() => parseLoginArgs(["--user-data-dir", "C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\User Data"]), {
    code: ERROR_CODES.INVALID_ARGUMENT,
  });
  assert.throws(() => parseLoginArgs(["--unknown-flag"]), { code: ERROR_CODES.INVALID_ARGUMENT });
  assert.throws(() => parseLoginArgs(["--profile"]), { code: ERROR_CODES.INVALID_ARGUMENT });
  assert.throws(() => parseLoginArgs(["--profile", ""]), { code: ERROR_CODES.INVALID_ARGUMENT });
  assert.throws(() => parseLoginArgs(["--headless"]), { code: ERROR_CODES.INVALID_ARGUMENT });
});

test("browser-login resolveLoginPlan rejects path traversal, invalid channels, and unsafe URLs", () => {
  const tmpDir = makeTempDir();
  try {
    const dataDir = path.join(tmpDir, "bdata");
    for (const badProfile of ["../escape", "a/b", "a\\b", ".", "..", "has space", "x".repeat(65)]) {
      assert.throws(
        () => resolveLoginPlan({ profile: badProfile, dataDir }, { rootDir: tmpDir }),
        { code: ERROR_CODES.INVALID_ARGUMENT },
        `expected rejection for profile "${badProfile}"`,
      );
    }

    assert.throws(
      () => resolveLoginPlan({ profile: "ok", channel: "firefox", dataDir }, { rootDir: tmpDir }),
      { code: ERROR_CODES.INVALID_ARGUMENT },
    );

    assert.throws(
      () => resolveLoginPlan({ profile: "ok", url: "javascript:alert(1)", dataDir }, { rootDir: tmpDir }),
      { code: ERROR_CODES.INVALID_ARGUMENT },
    );

    assert.throws(
      () => resolveLoginPlan({ profile: "ok", url: "file:///C:/Windows/win.ini", dataDir }, { rootDir: tmpDir }),
      { code: ERROR_CODES.INVALID_ARGUMENT },
    );

    const cfgPath = path.join(tmpDir, "custom.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        browser_profile: "acct-1",
        browser_channel: "chrome",
        browser_data_dir: dataDir,
      }),
      "utf8",
    );

    const plan = resolveLoginPlan({ config: cfgPath }, { rootDir: tmpDir });
    assert.equal(plan.mode, "persistent");
    assert.equal(plan.headless, false);
    assert.equal(plan.profile, "acct-1");
    assert.equal(plan.channel, "chrome");
    assert.equal(plan.profileDir, path.join(dataDir, "profiles", "acct-1"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("browser-login --dry-run prints plan without creating directories or launching browser", async () => {
  const tmpDir = makeTempDir();
  const dataDir = path.join(tmpDir, "never-created");
  const output = [];
  const { playwright, launches } = createFakePlaywright();

  try {
    const res = await runBrowserLogin(
      ["--profile", "dry", "--data-dir", dataDir, "--url", "https://example.com", "--dry-run"],
      {
        rootDir: tmpDir,
        playwright,
        stdout: (line) => output.push(line),
      },
    );
    assert.equal(res.exitCode, 0);
    assert.equal(res.dryRun, true);
    assert.equal(launches.length, 0);
    assert.equal(fs.existsSync(dataDir), false);
    const parsed = JSON.parse(output.join("\n"));
    assert.equal(parsed.profile, "dry");
    assert.equal(parsed.mode, "persistent");
    assert.equal(parsed.headless, false);
    assert.equal(parsed.url, "https://example.com/");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("browser-login maps profile lock errors to actionable SESSION_CONFLICT", async () => {
  const tmpDir = makeTempDir();
  const dataDir = path.join(tmpDir, "bdata");
  const { playwright } = createFakePlaywright({
    launchPersistentContext: async () => {
      throw new Error("Failed to create a ProcessSingleton for your profile directory.");
    },
  });

  try {
    await assert.rejects(
      () => runBrowserLogin(["--profile", "locked-one", "--data-dir", dataDir], {
        rootDir: tmpDir,
        playwright,
        stdout: () => {},
        stderr: () => {},
      }),
      (err) => {
        assert.equal(err.code, ERROR_CODES.SESSION_CONFLICT);
        assert.match(err.message, /locked-one/);
        assert.match(err.message, /Close the process/i);
        return true;
      },
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("persistent mode reuses the same profile directory across manager close and restart (mock)", async () => {
  const tmpDir = makeTempDir();
  const { playwright, launches } = createFakePlaywright();
  const config = { work_dir: tmpDir, browser: { defaultMode: "persistent", defaultProfile: "shared-acct", defaultHeadless: true } };

  try {
    const m1 = new BrowserManager({ config, playwright });
    await m1.dispatchLifecycle("launch", { mode: "persistent", profile: "shared-acct", headless: true });
    await m1.close({ drain: true });

    const m2 = new BrowserManager({ config, playwright });
    await m2.dispatchLifecycle("launch", { mode: "persistent", profile: "shared-acct", headless: true });
    const st = m2.status();
    assert.equal(st.defaultProfile, "shared-acct");
    assert.deepEqual(st.profiles, ["shared-acct"]);
    await m2.close({ drain: true });

    assert.equal(launches.length, 2);
    assert.equal(launches[0].profileDir, launches[1].profileDir);
    assert.equal(launches[0].profileDir, path.join(tmpDir, "data", "browser", "profiles", "shared-acct"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("persistent mode preserves cookies and localStorage across close and restart (real browser)", async (t) => {
  const tmpDir = makeTempDir("pw06-real-");
  const baseConfig = { work_dir: tmpDir, browser: { defaultMode: "persistent", defaultProfile: "persist-test", defaultHeadless: true } };
  const probe = new BrowserManager({ config: baseConfig });
  const caps = probe.status().capabilities;

  let channel;
  if (caps.chromium.available) channel = undefined;
  else if (caps.channels.chrome.available) channel = "chrome";
  else if (caps.channels.msedge.available) channel = "msedge";
  else {
    t.skip("No Chromium/Chrome/Edge binary installed in this environment.");
    fs.rmSync(tmpDir, { recursive: true, force: true });
    return;
  }

  const server = http.createServer((req, res) => {
    if (req.url === "/set") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "set-cookie": "pw06_session=persisted_val; Path=/; Max-Age=3600",
      });
      res.end("<!doctype html><html><body><script>localStorage.setItem('pw06_key','hello');</script>SET</body></html>");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html><body>READ</body></html>");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const m1 = new BrowserManager({ config: baseConfig });
  let m2 = null;
  try {
    const l1 = await m1.dispatchLifecycle("launch", { mode: "persistent", profile: "persist-test", channel, headless: true });
    const t1 = await m1.dispatchLifecycle("new-tab", { sessionId: l1.sessionId, url: `${baseUrl}/set` });
    const before = await m1.withTab(t1.tabId, {}, async (ctx) => {
      return ctx.page.evaluate(() => ({ cookie: document.cookie, ls: localStorage.getItem("pw06_key") }));
    });
    assert.match(before.cookie, /pw06_session=persisted_val/);
    assert.equal(before.ls, "hello");
    await m1.close({ drain: true });

    m2 = new BrowserManager({ config: baseConfig });
    assert.ok(m2.status().profiles.includes("persist-test"));
    const l2 = await m2.dispatchLifecycle("launch", { mode: "persistent", profile: "persist-test", channel, headless: true });
    const t2 = await m2.dispatchLifecycle("new-tab", { sessionId: l2.sessionId, url: `${baseUrl}/read` });
    const after = await m2.withTab(t2.tabId, {}, async (ctx) => {
      return ctx.page.evaluate(() => ({ cookie: document.cookie, ls: localStorage.getItem("pw06_key") }));
    });
    assert.match(after.cookie, /pw06_session=persisted_val/);
    assert.equal(after.ls, "hello");
    const closed = await m2.close({ drain: true });
    assert.equal(closed.ok, true);
    assert.equal(m2.status().state, BROWSER_STATES.IDLE);
  } finally {
    await m1.close({ drain: false }).catch(() => {});
    if (m2) await m2.close({ drain: false }).catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
