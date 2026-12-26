import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG, loadConfig } from "../src/config.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-config-test-"));
  const rootDir = path.join(root, "agent-mcp-node");
  const configDir = path.join(rootDir, "config");
  fs.mkdirSync(configDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const load = (overrides = {}) => loadConfig({ rootDir, env: {}, ...overrides });
  const setFile = (contents) => fs.writeFileSync(path.join(configDir, "server.json"), contents);
  return { root, rootDir, load, setFile, setConfig: (obj) => setFile(JSON.stringify(obj)) };
}

test("configuration example matches effective defaults", (t) => {
  const { load, setFile, rootDir } = fixture(t);
  const example = fs.readFileSync(new URL("../config/server.example.json", import.meta.url), "utf8");
  const exampleConfig = JSON.parse(example);
  const defaults = load();
  setFile(example);
  assert.deepEqual(load(), defaults);
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    assert.ok(Object.hasOwn(exampleConfig, key), `Missing example key: ${key}`);
  }
  assert.equal(defaults.work_dir, rootDir);
  assert.equal(defaults.public_url, "");
  assert.equal(defaults.collaboration, false);
  assert.equal(defaults.browser_enabled, true);
});

test("rejects non-finite, out-of-range and fractional resource limits", (t) => {
  const { load, setConfig, setFile } = fixture(t);
  for (const [key, value] of [
    ["port", 65536],
    ["max_read_bytes", "NaN"],
    ["max_read_bytes", 0],
    ["max_read_bytes", 9007199254740992],
    ["audit_max_bytes", -1],
    ["audit_max_files", 0.5],
    ["audit_max_files", null],
    ["transfer_max_file_bytes", -1],
    ["transfer_max_bundle_bytes", "Infinity"],
    ["transfer_max_files", 0],
    ["transfer_min_rate_bps", true],
    ["transfer_idle_timeout_s", 0],
    ["transfer_ttl_base_s", -1],
    ["transfer_ttl_min_s", 0],
    ["transfer_ttl_max_s", 10.5],
    ["transfer_ttl_margin", 0],
    ["transfer_ttl_margin", "NaN"],
    ["transfer_ttl_margin", 1e308],
    ["transfer_ttl_margin", { toString: "sample" }],
    ["browser_max_sessions", 0],
    ["browser_max_tabs_per_session", 2.5],
    ["browser_max_in_flight", -1],
    ["browser_action_timeout_ms", 2 ** 31],
    ["browser_nav_timeout_ms", "NaN"],
    ["browser_drain_timeout_ms", ""],
    ["browser_max_download_bytes", -1],
  ]) {
    setConfig({ [key]: value });
    assert.throws(load, new RegExp(`Invalid ${key}:`));
  }
  setFile('{"audit_max_bytes":1e999}');
  assert.throws(load, /Invalid audit_max_bytes/);
  setConfig({});
  assert.throws(() => load({ argv: ["--max-read-bytes=NaN"] }), /Invalid max_read_bytes/);
  assert.throws(() => load({ env: { TRANSFER_MAX_FILES: "0" } }), /Invalid transfer_max_files/);
});

test("checks transfer relationships after applying overrides and preserves defined zero values", (t) => {
  const { load, setConfig } = fixture(t);
  setConfig({ transfer_max_file_bytes: 5, transfer_max_bundle_bytes: 4 });
  assert.throws(load, /transfer_max_file_bytes.*transfer_max_bundle_bytes/);
  setConfig({ transfer_ttl_min_s: 500 });
  assert.throws(() => load({ env: { TRANSFER_TTL_MAX_S: "400" } }), /transfer_ttl_max_s.*transfer_ttl_min_s/);
  setConfig({ transfer_ttl_base_s: 150, transfer_ttl_min_s: 10, transfer_ttl_max_s: 100 });
  assert.throws(load, /transfer_ttl_max_s.*transfer_ttl_base_s/);
  setConfig({
    transfer_max_file_bytes: 5, transfer_max_bundle_bytes: 5,
    transfer_ttl_base_s: 0, transfer_ttl_min_s: 10, transfer_ttl_max_s: 10,
    transfer_ttl_margin: 1.25, audit_max_bytes: 0, audit_max_files: 0, browser_max_download_bytes: 0,
  });
  const config = load();
  assert.equal(config.transfer_ttl_base_s, 0);
  assert.equal(config.transfer_ttl_margin, 1.25);
  assert.equal(config.audit_max_bytes, 0);
  assert.equal(config.audit_max_files, 0);
  assert.equal(config.browser_max_download_bytes, 0);
});

test("parses explicit booleans with precedence and keeps collaboration file-only", (t) => {
  const { load, setConfig, root } = fixture(t);
  setConfig({
    browser: { enabled: "on", maxSessions: 2, defaultHeadless: "on" },
    browser_enabled: "off",
    dangerous_confirm: "yes",
  });
  assert.equal(load().browser_enabled, false);
  assert.equal(load().browser_max_sessions, 2);
  assert.equal(load().browser_headless, true);
  const config = load({
    env: { DANGEROUS_CONFIRM: " Off ", BROWSER_ENABLED: "on", BROWSER_MAX_SESSIONS: "4" },
    argv: ["--browser-enabled", "OFF", "--dangerous-confirm-popup=on", "--browser-max-sessions=5"],
  });
  assert.equal(config.browser_enabled, false);
  assert.equal(config.browser_max_sessions, 5);
  assert.equal(config.dangerous_confirm, false);
  assert.equal(config.dangerous_confirm_popup, true);
  assert.throws(() => load({ env: { BROWSER_ENABLED: "mistyped" } }), /Invalid browser_enabled/);
  assert.throws(() => load({ argv: ["--dangerous-confirm=2"] }), /Invalid dangerous_confirm/);
  setConfig({ browser: { enabled: "mistyped" } });
  assert.throws(load, /Invalid browser_enabled/);
  setConfig({ require_pin: "off", audit_rotate_daily: 1 });
  assert.throws(load, /Invalid audit_rotate_daily/);
  setConfig({ collaboration: "on" });
  assert.throws(load, /Invalid collaboration/);
  setConfig({ collaboration: true, require_pin: "on" });
  assert.equal(load().collaboration, true);
  assert.equal(load().require_pin, true);
  assert.equal(load({ rootDir: root }).collaboration, false);
  assert.throws(() => load({ argv: ["--collaboration"] }), /Unknown CLI configuration key "collaboration"/);
});

test("audit_log accepts boolean switches and file paths", (t) => {
  const { load, setConfig, rootDir } = fixture(t);
  assert.equal(load({ env: { AUDIT_LOG: " off " } }).audit_log_path, null);
  assert.equal(load({ env: { AUDIT_LOG: "ON" } }).audit_log_path, path.join(rootDir, "data", "logs", "audit.jsonl"));
  setConfig({ audit_log: "./audit" });
  assert.equal(load().audit_log_path, path.join(rootDir, "audit"));
  setConfig({ audit_log: "audit.jsonl" });
  assert.equal(load().audit_log_path, path.join(rootDir, "audit.jsonl"));
  setConfig({ audit_log: "mistyped" });
  assert.throws(load, /Invalid audit_log/);
});

test("configuration errors identify settings without echoing supplied values", (t) => {
  const { load, setConfig, setFile } = fixture(t);
  const sample = "sample-private-value";
  const rejects = (fn, expected) => assert.throws(fn, ({ message }) => {
    assert.match(message, expected);
    assert.ok(!message.includes(sample));
    return true;
  });
  setConfig({ unexpected: sample });
  rejects(load, /Unknown file configuration key "unexpected"/);
  setConfig({ browser: { unexpected: sample } });
  rejects(load, /Unknown browser configuration key "unexpected"/);
  setFile(`{"port":${sample}}`);
  rejects(load, /parse the server configuration file as JSON/);
  setConfig({});
  rejects(() => load({ argv: [`--unknown-setting=${sample}`] }), /Unknown CLI configuration key "unknown_setting"/);
  rejects(() => load({ argv: [`--public-url=${sample}`] }), /Invalid public_url/);
  rejects(() => load({ argv: [`--port=${sample}`] }), /Invalid port/);
  rejects(() => load({ env: { BROWSER_ENABLED: sample } }), /Invalid browser_enabled/);
  rejects(() => load({ argv: [`--config=${sample}.json`] }), /Could not read the server configuration file/);
  for (const [key, value] of [
    ["browser_mode", sample],
    ["browser_channel", sample],
    ["browser_profile", `../${sample}`],
  ]) {
    setConfig({ [key]: value });
    rejects(load, new RegExp(`Invalid ${key}`));
  }
});

test("deprecated transport options report their actual behavior without printing inputs", (t) => {
  const { load, setConfig } = fixture(t);
  setConfig({ stateless: "off", trusted_proxies: ["sample-private-value"] });
  const warnings = t.mock.method(process, "emitWarning", () => {});
  const config = load({ argv: ["--muse-instance=fixture", "--admin-controller"] });
  assert.equal(config.stateless, true);
  const messages = warnings.mock.calls.map(({ arguments: [message] }) => message);
  assert.deepEqual(messages, [
    "stateless is deprecated. HTTP transport always runs in stateless mode.",
    "trusted_proxies is deprecated and ignored.",
  ]);
});
