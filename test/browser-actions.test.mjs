import test from "node:test";
import assert from "node:assert/strict";
import { dispatchPageAction, PAGE_ACTION_OPS } from "../src/browser/actions.mjs";
import { RefRegistry } from "../src/browser/refs.mjs";

// --- Minimal fake Playwright Page/Locator (injected; no real browser) ---
function elProxy(el) {
  return {
    nodeType: 1,
    tagName: (el.tag || "div").toUpperCase(),
    id: el.id || "",
    type: el.type || null,
    value: el.value ?? "",
    checked: el.checked,
    disabled: Boolean(el.disabled),
    textContent: el.text ?? el.name ?? "",
    labels: el.label ? [{ textContent: el.label }] : [],
    getAttribute(name) {
      const map = {
        role: el.role ?? null, "aria-label": el.ariaLabel ?? null,
        placeholder: el.placeholder ?? null, type: el.type ?? null,
        href: el.href ?? null, "data-testid": el.testId ?? null,
        name: el.nameAttr ?? null, title: el.title ?? null, alt: el.alt ?? null,
      };
      return map[name] ?? null;
    },
  };
}
function matchCss(el, css) {
  if (css.startsWith("text=")) return (el.text ?? el.name) === css.slice(5);
  if (css.startsWith("#")) return el.id === css.slice(1);
  if (css.startsWith(".")) return (el.classes || []).includes(css.slice(1));
  const attr = css.match(/^(\w+)\[name="([^"]+)"\]$/);
  if (attr) return el.tag === attr[1] && el.nameAttr === attr[2];
  const tagClass = css.match(/^(\w+)\.([\w-]+)$/);
  if (tagClass) return el.tag === tagClass[1] && (el.classes || []).includes(tagClass[2]);
  return el.tag === css;
}
class FakeLocator {
  // Like a real Playwright Locator, queries are lazy: count() re-evaluates.
  constructor(page, source) { this.page = page; this.source = source; }
  get elements() { return typeof this.source === "function" ? this.source() : this.source; }
  async count() { return this.elements.length; }
  nth(i) { return new FakeLocator(this.page, () => this.elements[i] ? [this.elements[i]] : []); }
  first() { return this.nth(0); }
  #one() {
    if (this.elements.length !== 1) {
      throw new Error(`strict mode violation: locator resolved to ${this.elements.length} elements`);
    }
    return this.elements[0];
  }
  async evaluate(fn, arg) {
    const el = this.#one();
    if (fn.name === "collectSnapshotInPage") return el.snapshotData ?? { title: null, url: null, nodes: el.snapshotNodes ?? [], scanned: 0, truncated: false };
    if (fn.name === "extractInPage") return el.extractData ?? { text: el.text ?? "", markdown: el.text ?? "", links: el.links ?? [] };
    return fn(elProxy(el), arg);
  }
  getByRole(role, opts = {}) { return new FakeLocator(this.page, () => filterRole(this.#one().childrenElements || [], role, opts)); }
  getByLabel(label) { return new FakeLocator(this.page, () => (this.#one().childrenElements || []).filter((e) => e.label === label)); }
  getByPlaceholder(p) { return new FakeLocator(this.page, () => (this.#one().childrenElements || []).filter((e) => e.placeholder === p)); }
  getByText(t) { return new FakeLocator(this.page, (this.#one().childrenElements || []).filter((e) => (e.text ?? e.name) === t)); }
  getByTestId(id) { return new FakeLocator(this.page, () => (this.#one().childrenElements || []).filter((e) => e.testId === id)); }
  locator(css) { return new FakeLocator(this.page, () => (this.#one().childrenElements || []).filter((e) => matchCss(e, css))); }
  async click(opts) { const el = this.#one(); el.calls.push(["click", opts]); if (el.onClick) return el.onClick(opts); }
  async fill(value, opts) { const el = this.#one(); el.calls.push(["fill", value, opts]); el.value = value; if (el.onFill) return el.onFill(value, opts); }
  async pressSequentially(value, opts) { const el = this.#one(); el.calls.push(["type", value, opts]); el.value = (el.value || "") + value; }
  async press(key, opts) { this.#one().calls.push(["press", key, opts]); }
  async selectOption(option, opts) {
    const el = this.#one(); el.calls.push(["select", option, opts]);
    const value = typeof option === "string" ? option : option.label ?? String(option.index);
    el.value = value; return [value];
  }
  async hover(opts) { this.#one().calls.push(["hover", opts]); }
  async check(opts) { const el = this.#one(); el.checked = true; el.calls.push(["check", opts]); }
  async uncheck(opts) { const el = this.#one(); el.checked = false; el.calls.push(["uncheck", opts]); }
  async scrollIntoViewIfNeeded(opts) { this.#one().calls.push(["scrollIntoView", opts]); }
  async waitFor(opts) {
    if (this.elements.length > 1) throw new Error(`strict mode violation: locator resolved to ${this.elements.length} elements`);
    if (this.elements.length === 0) { const e = new Error("Timeout 100ms exceeded"); e.name = "TimeoutError"; throw e; }
    this.elements[0].calls.push(["waitFor", opts]);
  }
}
function filterRole(elements, role, opts = {}) {
  return elements.filter((e) => e.role === role
    && (opts.name === undefined || (opts.exact ? e.name === opts.name : (e.name || "").includes(opts.name))));
}
function scopeFor(page, getElements) {
  return {
    getByRole: (role, opts) => new FakeLocator(page, () => filterRole(getElements(), role, opts)),
    getByLabel: (label) => new FakeLocator(page, () => getElements().filter((e) => e.label === label)),
    getByPlaceholder: (p) => new FakeLocator(page, () => getElements().filter((e) => e.placeholder === p)),
    getByText: (t) => new FakeLocator(page, () => getElements().filter((e) => (e.text ?? e.name) === t)),
    getByTestId: (id) => new FakeLocator(page, () => getElements().filter((e) => e.testId === id)),
    locator: (css) => new FakeLocator(page, () => getElements().filter((e) => matchCss(e, css))),
  };
}
function makeElement(spec) { return { calls: [], ...spec }; }
function makePage(elements = []) {
  const page = {
    elements, frames: {}, history: [], historyIndex: -1,
    _url: "about:blank", _title: "Fixture",
    snapshotData: null, extractData: null, generation: 1, bumps: [],
    keyboardCalls: [], wheelCalls: [], waitedMs: [],
    url() { return this._url; },
    async title() { return this._title; },
    async goto(url) { this._url = url; this.history = this.history.slice(0, this.historyIndex + 1); this.history.push(url); this.historyIndex += 1; return {}; },
    async goBack() { if (this.historyIndex <= 0) return null; this.historyIndex -= 1; this._url = this.history[this.historyIndex]; return {}; },
    async goForward() { if (this.historyIndex >= this.history.length - 1) return null; this.historyIndex += 1; this._url = this.history[this.historyIndex]; return {}; },
    async reload() { return {}; },
    async evaluate(fn, arg) {
      if (fn.name === "collectSnapshotInPage") {
        if (this.snapshotData) return this.snapshotData;
        const nodes = this.elements.map((el, i) => ({
          tag: el.tag, role: el.role ?? null, name: el.name ?? null, depth: 1,
          actionable: true,
          selector: el.testId ? { testId: el.testId }
            : el.role && el.name ? { role: el.role, name: el.name }
            : el.label ? { label: el.label } : { css: el.id ? `#${el.id}` : el.tag },
          ...(el.type ? { type: el.type } : {}),
          ...(el.type === "password" ? { password: true } : {}),
        }));
        return { title: this._title, url: this._url, nodes, scanned: nodes.length, truncated: false };
      }
      if (fn.name === "extractInPage") return this.extractData ?? { text: "", markdown: "", links: [] };
      return fn(arg);
    },
    frameLocator(css) {
      const frameElements = () => this.frames[css] || [];
      const scope = scopeFor(this, frameElements);
      const baseLocator = scope.locator;
      scope.locator = (inner) => inner === "body"
        ? new FakeLocator(this, [{ tag: "body", calls: [], snapshotData: this.frameSnapshotData ?? null, snapshotNodes: this.frameSnapshotNodes ?? [], extractData: this.extractData }])
        : baseLocator(inner);
      return scope;
    },
    async waitForURL(pattern) { this._url = typeof pattern === "string" && pattern.startsWith("http") ? pattern : this._url; },
    async waitForTimeout(ms) { this.waitedMs.push(ms); },
  };
  Object.assign(page, scopeFor(page, () => page.elements));
  page.keyboard = { press: async (key) => { page.keyboardCalls.push(key); } };
  page.mouse = { wheel: async (dx, dy) => { page.wheelCalls.push([dx, dy]); } };
  return page;
}
function makeContext(page, tabId = "tab-1") {
  return {
    page, tabId, sessionId: "session-1",
    getGeneration: () => page.generation,
    bumpGeneration: (reason) => { page.bumps.push(reason); page.generation += 1; return page.generation; },
  };
}

test("navigation bumps generation, invalidates refs, reports url/title", async () => {
  const page = makePage([makeElement({ tag: "button", role: "button", name: "Go", text: "Go" })]);
  const ctx = { ...makeContext(page), refRegistry: new RefRegistry() };
  const snap = await dispatchPageAction("snapshot", {}, ctx);
  const nav = await dispatchPageAction("navigate", { url: "https://example.test/a" }, ctx);
  assert.equal(nav.url, "https://example.test/a");
  assert.equal(nav.generation, 2);
  assert.deepEqual(page.bumps, ["navigate"]);
  await assert.rejects(
    dispatchPageAction("click", { ref: snap.nodes[0].ref }, ctx),
    (error) => error.code === "STALE_REF",
  );
  await dispatchPageAction("navigate", { url: "https://example.test/b" }, ctx);
  const back = await dispatchPageAction("back", {}, ctx);
  assert.equal(back.url, "https://example.test/a");
  assert.equal(back.navigated, true);
  const forward = await dispatchPageAction("forward", {}, ctx);
  assert.equal(forward.url, "https://example.test/b");
  const reload = await dispatchPageAction("reload", {}, ctx);
  assert.equal(reload.navigated, true);
  const noForward = await dispatchPageAction("forward", {}, ctx);
  assert.equal(noForward.navigated, false);
  await assert.rejects(dispatchPageAction("navigate", { url: "javascript:alert(1)" }, ctx), /protocol/);
  await assert.rejects(dispatchPageAction("navigate", {}, ctx), /requires a url/);
});

test("form interactions: fill (no password echo), type, select, press, hover, check, scroll", async () => {
  const email = makeElement({ tag: "input", role: "textbox", name: "Email", label: "Email", type: "email" });
  const password = makeElement({ tag: "input", role: "textbox", name: "Password", label: "Password", type: "password" });
  const country = makeElement({ tag: "select", role: "combobox", name: "Country", label: "Country" });
  const agree = makeElement({ tag: "input", role: "checkbox", name: "Agree", label: "Agree", type: "checkbox", checked: false });
  const submit = makeElement({ tag: "button", role: "button", name: "Submit", text: "Submit" });
  const page = makePage([email, password, country, agree, submit]);
  const ctx = { ...makeContext(page), refRegistry: new RefRegistry() };

  const filled = await dispatchPageAction("fill", { selector: { label: "Password" }, value: "hunter2" }, ctx);
  assert.equal(filled.filled, true);
  assert.ok(!JSON.stringify(filled).includes("hunter2"), "password value must not be echoed");
  assert.equal(password.value, "hunter2");

  await dispatchPageAction("type", { selector: { label: "Email" }, value: "a@example.test" }, ctx);
  assert.equal(email.value, "a@example.test");
  assert.equal(email.calls[0][0], "type");

  const selected = await dispatchPageAction("select", { selector: { label: "Country" }, label: "Canada" }, ctx);
  assert.deepEqual(selected.selected, ["Canada"]);
  await assert.rejects(
    dispatchPageAction("select", { selector: { label: "Country" }, value: "CA", label: "Canada" }, ctx),
    /exactly one/,
  );

  await dispatchPageAction("press", { selector: { label: "Email" }, key: "Enter" }, ctx);
  assert.equal(email.calls.at(-1)[0], "press");
  await dispatchPageAction("press", { key: "Escape" }, ctx);
  assert.deepEqual(page.keyboardCalls, ["Escape"]);

  await dispatchPageAction("hover", { selector: { role: "button", name: "Submit" } }, ctx);
  assert.equal(submit.calls.at(-1)[0], "hover");
  const checked = await dispatchPageAction("check", { selector: { label: "Agree" } }, ctx);
  assert.equal(checked.checked, true);
  assert.equal(agree.checked, true);

  await dispatchPageAction("scroll", { dy: 600 }, ctx);
  assert.deepEqual(page.wheelCalls, [[0, 600]]);
  await dispatchPageAction("scroll", { selector: { role: "button", name: "Submit" } }, ctx);
  assert.equal(submit.calls.at(-1)[0], "scrollIntoView");
});

test("wait: selector state, url, explicit timeout; ambiguous wait is explicit", async () => {
  const a = makeElement({ tag: "button", role: "button", name: "Delete", text: "Delete" });
  const b = makeElement({ tag: "button", role: "button", name: "Delete", text: "Delete" });
  const page = makePage([a, b]);
  const ctx = { ...makeContext(page), refRegistry: new RefRegistry() };
  const waited = await dispatchPageAction("wait", { selector: { role: "button", name: "Delete" }, nth: undefined, state: "visible" }, ctx).catch((e) => e);
  assert.equal(waited.code, "AMBIGUOUS_TARGET");
  page.elements = [a];
  const ok = await dispatchPageAction("wait", { selector: { role: "button", name: "Delete" } }, ctx);
  assert.equal(ok.waitedFor, "visible");
  const byUrl = await dispatchPageAction("wait", { url: "https://example.test/done" }, ctx);
  assert.equal(byUrl.waitedFor, "url");
  const byTime = await dispatchPageAction("wait", { timeoutMs: 25 }, ctx);
  assert.equal(byTime.waitedMs, 25);
  await assert.rejects(dispatchPageAction("wait", {}, ctx), /wait requires/);
});

test("extract paginates text/markdown/links and concatenates multi-match selectors", async () => {
  const page = makePage([]);
  page.extractData = {
    text: "0123456789".repeat(5),
    markdown: "# Title\n\nBody",
    links: [{ text: "A", href: "/a" }, { text: "B", href: "/b" }, { text: "C", href: "/c" }],
  };
  const ctx = { ...makeContext(page), refRegistry: new RefRegistry() };
  const first = await dispatchPageAction("extract", { limit: 20 }, ctx);
  assert.equal(first.content.length, 20);
  assert.equal(first.totalChars, 50);
  assert.equal(first.nextOffset, 20);
  assert.equal(first.truncated, true);
  const rest = await dispatchPageAction("extract", { offset: 20, limit: 100 }, ctx);
  assert.equal(rest.content.length, 30);
  assert.equal(rest.nextOffset, null);
  const md = await dispatchPageAction("extract", { format: "markdown" }, ctx);
  assert.match(md.content, /^# Title/);
  const links = await dispatchPageAction("extract", { format: "links", limit: 2 }, ctx);
  assert.equal(links.links.length, 2);
  assert.equal(links.total, 3);
  assert.equal(links.nextOffset, 2);

  const p1 = makeElement({ tag: "p", text: "one", extractData: { text: "one", markdown: "one", links: [] } });
  const p2 = makeElement({ tag: "p", text: "two", extractData: { text: "two", markdown: "two", links: [] } });
  page.elements = [p1, p2];
  const multi = await dispatchPageAction("extract", { selector: { css: "p" } }, ctx);
  assert.equal(multi.content, "one\n\ntwo");
  assert.equal(multi.matched, 2);
  await assert.rejects(
    dispatchPageAction("extract", { selector: { css: "article" } }, ctx),
    (error) => error.code === "TARGET_NOT_FOUND",
  );
});

test("batch runs serially, stops at first failure, reports per-step results", async () => {
  const email = makeElement({ tag: "input", role: "textbox", name: "Email", label: "Email", type: "email" });
  const submit = makeElement({ tag: "button", role: "button", name: "Sign in", text: "Sign in" });
  const page = makePage([email, submit]);
  const ctx = { ...makeContext(page), refRegistry: new RefRegistry() };
  const ok = await dispatchPageAction("batch", {
    actions: [
      { op: "fill", selector: { label: "Email" }, value: "a@example.test" },
      { op: "click", selector: { role: "button", name: "Sign in" } },
      { op: "snapshot" },
    ],
  }, ctx);
  assert.equal(ok.ok, true);
  assert.equal(ok.completed, 3);
  assert.equal(ok.failedIndex, null);
  assert.equal(email.value, "a@example.test");
  assert.equal(submit.calls.length, 1);

  const failed = await dispatchPageAction("batch", {
    actions: [
      { op: "fill", selector: { label: "Email" }, value: "b@example.test" },
      { op: "click", selector: { role: "button", name: "Missing" }, resolveTimeoutMs: 30 },
      { op: "click", selector: { role: "button", name: "Sign in" } },
    ],
  }, ctx);
  assert.equal(failed.ok, false);
  assert.equal(failed.failedIndex, 1);
  assert.equal(failed.results[1].error.code, "TARGET_NOT_FOUND");
  assert.equal(failed.results[2].skipped, true);
  assert.equal(submit.calls.length, 1, "steps after a failure must not run");
});

test("batch enforces step/time limits, allowed ops and same-tab", async () => {
  const ctx = { ...makeContext(makePage([])), refRegistry: new RefRegistry() };
  const thirteen = Array.from({ length: 13 }, () => ({ op: "snapshot" }));
  await assert.rejects(
    dispatchPageAction("batch", { actions: thirteen }, ctx),
    (error) => error.code === "RESOURCE_LIMIT",
  );
  await assert.rejects(dispatchPageAction("batch", { actions: [] }, ctx), /non-empty/);
  await assert.rejects(dispatchPageAction("batch", { actions: [{ op: "snapshot" }], timeoutMs: 999999 }, ctx), /timeoutMs/);
  const nested = await dispatchPageAction("batch", { actions: [{ op: "batch", actions: [] }] }, ctx);
  assert.equal(nested.results[0].error.code, "UNSUPPORTED");
  const otherTab = await dispatchPageAction("batch", {
    actions: [{ op: "snapshot", tabId: "tab-2" }],
  }, ctx);
  assert.equal(otherTab.results[0].error.code, "INVALID_ARGUMENT");
});

test("write timeout maps to TIMEOUT with unknown outcome and is not replayed", async () => {
  let attempts = 0;
  const button = makeElement({
    tag: "button", role: "button", name: "Pay", text: "Pay",
    onClick: () => { attempts += 1; const e = new Error("Timeout 30000ms exceeded"); e.name = "TimeoutError"; throw e; },
  });
  const ctx = { ...makeContext(makePage([button])), refRegistry: new RefRegistry() };
  await assert.rejects(
    dispatchPageAction("click", { selector: { role: "button", name: "Pay" } }, ctx),
    (error) => error.code === "TIMEOUT" && error.outcomeUnknown === true && error.retryable === false,
  );
  assert.equal(attempts, 1);
});

test("dispatch rejects lifecycle/artifact ops and tab mismatches", async () => {
  const ctx = { ...makeContext(makePage([])), refRegistry: new RefRegistry() };
  for (const op of ["launch", "screenshot", "evaluate", "close-tab", "nope"]) {
    await assert.rejects(dispatchPageAction(op, {}, ctx), (error) => error.code === "UNSUPPORTED");
  }
  await assert.rejects(
    dispatchPageAction("snapshot", { tabId: "tab-2" }, ctx),
    /refusing to guess a tab/,
  );
  assert.ok(PAGE_ACTION_OPS.includes("batch"));
});
