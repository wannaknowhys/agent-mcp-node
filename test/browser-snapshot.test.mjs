import test from "node:test";
import assert from "node:assert/strict";
import { collectSnapshotInPage, findElements, snapshotPage } from "../src/browser/snapshot.mjs";
import { RefRegistry } from "../src/browser/refs.mjs";
import { dispatchPageAction } from "../src/browser/actions.mjs";

// --- Tiny DOM stub for the in-page collector ---
function domEl(tag, attrs = {}, text = "", children = []) {
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    id: attrs.id || "",
    type: attrs.type || null,
    value: attrs.value ?? "",
    checked: attrs.checked,
    disabled: Boolean(attrs.disabled),
    labels: [],
    children,
    shadowRoot: attrs.shadowRoot || null,
    parentElement: null,
    ownerDocument: { defaultView: { getComputedStyle: () => ({ display: "block", visibility: "visible" }) } },
    getAttribute(name) { return attrs[name] ?? null; },
    getBoundingClientRect() { return { width: attrs.hidden ? 0 : 10, height: attrs.hidden ? 0 : 10 }; },
    get textContent() {
      return text + children.map((c) => c.textContent).join("");
    },
    get previousElementSibling() {
      if (!this.parentElement) return null;
      const siblings = this.parentElement.children;
      const index = siblings.indexOf(this);
      return index > 0 ? siblings[index - 1] : null;
    },
  };
  for (const child of children) child.parentElement = el;
  return el;
}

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

test("collectSnapshotInPage: roles, names, password redaction, shadow DOM, basis priority", () => {
  const shadowButton = domEl("button", {}, "Shadow action");
  const host = domEl("div", {}, "", []);
  host.shadowRoot = { children: [shadowButton] };
  const root = domEl("html", {}, "", [
    domEl("body", {}, "", [
      domEl("h1", {}, "Sign in"),
      domEl("label", { for: "email" }, "Email"),
      domEl("input", { id: "email", type: "email", value: "a@example.test" }),
      domEl("label", { for: "pw" }, "Password"),
      domEl("input", { id: "pw", type: "password", value: "hunter2" }),
      domEl("button", { "data-testid": "submit", disabled: true }, "Submit"),
      domEl("input", { type: "checkbox", checked: true, "aria-label": "Remember me" }),
      domEl("iframe", { title: "Payment frame" }),
      host,
    ]),
  ]);
  globalThis.document = {
    documentElement: root, title: "Login", getElementById: () => null,
  };
  globalThis.location = { href: "https://example.test/login" };
  try {
    const raw = collectSnapshotInPage({ maxNodes: 500 });
    assert.equal(raw.title, "Login");
    const byName = new Map(raw.nodes.map((n) => [n.name, n]));
    assert.equal(byName.get("Sign in").role, "heading");
    assert.equal(byName.get("Sign in").actionable, false);
    const email = raw.nodes.find((n) => n.type === "email");
    assert.equal(email.name, "Email");
    assert.deepEqual(email.selector, { role: "textbox", name: "Email" });
    const password = raw.nodes.find((n) => n.type === "password");
    assert.equal(password.password, true);
    assert.equal(password.value, undefined, "password value must never be collected");
    const submit = byName.get("Submit");
    assert.deepEqual(submit.selector, { testId: "submit" }, "testId basis wins");
    assert.equal(submit.disabled, true);
    const remember = byName.get("Remember me");
    assert.equal(remember.role, "checkbox");
    assert.equal(remember.checked, true);
    assert.equal(byName.get("Payment frame").frame, true);
    const shadow = byName.get("Shadow action");
    assert.ok(shadow, "open shadow DOM is traversed");
    assert.equal(shadow.shadow, true);
    assert.deepEqual(shadow.selector, { role: "button", name: "Shadow action" });
  } finally {
    delete globalThis.document;
    delete globalThis.location;
  }
});

test("collectSnapshotInPage truncates at maxNodes", () => {
  const buttons = Array.from({ length: 10 }, (_, i) => domEl("button", {}, `B${i}`));
  const root = domEl("html", {}, "", [domEl("body", {}, "", buttons)]);
  globalThis.document = { documentElement: root, title: "T", getElementById: () => null };
  globalThis.location = { href: "about:blank" };
  try {
    const raw = collectSnapshotInPage({ maxNodes: 3 });
    assert.equal(raw.nodes.length, 3);
    assert.equal(raw.truncated, true);
  } finally {
    delete globalThis.document;
    delete globalThis.location;
  }
});

test("snapshotPage issues refs with tab/generation, readable text and truncation flags", async () => {
  const page = makePage([
    makeElement({ tag: "button", role: "button", name: "Sign in", text: "Sign in" }),
    makeElement({ tag: "input", role: "textbox", name: "Password", label: "Password", type: "password", value: "secret" }),
  ]);
  const ctx = { ...makeContext(page), refRegistry: new RefRegistry() };
  const snap = await snapshotPage({}, ctx);
  assert.equal(snap.tabId, "tab-1");
  assert.equal(snap.generation, 1);
  assert.equal(snap.truncated, false);
  assert.match(snap.text, /- button "Sign in" \[e1\]/);
  assert.match(snap.text, /password/);
  assert.ok(!JSON.stringify(snap).includes("secret"));
  assert.equal(snap.support.closedShadowDom.includes("unsupported"), true);

  const small = await snapshotPage({ maxChars: 30 }, ctx);
  assert.equal(small.truncated, true);
  assert.ok(small.text.length <= 30);
  await assert.rejects(snapshotPage({ maxNodes: 0 }, ctx), /maxNodes/);
});

test("scoped (local) and frame snapshots register refs in their scope", async () => {
  const inner = makeElement({ tag: "button", role: "button", name: "Inside", text: "Inside" });
  const panel = makeElement({
    tag: "section", id: "panel", childrenElements: [inner],
    snapshotNodes: [{ tag: "button", role: "button", name: "Inside", depth: 0, actionable: true, selector: { role: "button", name: "Inside" } }],
  });
  const page = makePage([panel]);
  page.frameSnapshotNodes = [{ tag: "button", role: "button", name: "Pay", depth: 0, actionable: true, selector: { role: "button", name: "Pay" } }];
  const pay = makeElement({ tag: "button", role: "button", name: "Pay", text: "Pay" });
  page.frames["iframe#pay"] = [pay];
  const ctx = { ...makeContext(page), refRegistry: new RefRegistry() };

  const scoped = await snapshotPage({ scope: "#panel" }, ctx);
  assert.equal(scoped.scope, 'css="#panel"');
  await dispatchPageAction("click", { ref: scoped.nodes[0].ref }, ctx);
  assert.equal(inner.calls.length, 1);

  const framed = await snapshotPage({ frame: "iframe#pay" }, ctx);
  assert.equal(framed.frame, "iframe#pay");
  await dispatchPageAction("click", { ref: framed.nodes[0].ref }, ctx);
  assert.equal(pay.calls.length, 1);
});

test("find lists multiple candidates with refs; acting on a chosen ref is unambiguous", async () => {
  const a = makeElement({ tag: "button", role: "button", name: "Delete", text: "Delete" });
  const b = makeElement({ tag: "button", role: "button", name: "Delete", text: "Delete" });
  const c = makeElement({ tag: "button", role: "button", name: "Delete", text: "Delete" });
  const ctx = { ...makeContext(makePage([a, b, c])), refRegistry: new RefRegistry() };
  const found = await findElements({ selector: { role: "button", name: "Delete" }, maxResults: 2 }, ctx);
  assert.equal(found.count, 3);
  assert.equal(found.matches.length, 2);
  assert.equal(found.truncated, true);
  assert.ok(found.matches.every((m) => /^e\d+$/.test(m.ref)));
  await dispatchPageAction("click", { ref: found.matches[1].ref }, ctx);
  assert.equal(b.calls.length, 1);
  assert.equal(a.calls.length + c.calls.length, 0);
  const none = await findElements({ selector: { role: "button", name: "Missing" } }, ctx);
  assert.equal(none.count, 0);
  assert.deepEqual(none.matches, []);
});

test("snapshot ref whose basis matches extra hidden elements is ambiguous, not guessed", async () => {
  const a = makeElement({ tag: "button", role: "button", name: "Delete", text: "Delete" });
  const hidden = makeElement({ tag: "button", role: "button", name: "Delete", text: "Delete" });
  const page = makePage([a, hidden]);
  page.snapshotData = {
    title: "T", url: "about:blank", scanned: 2, truncated: false,
    nodes: [{ tag: "button", role: "button", name: "Delete", depth: 1, actionable: true, selector: { role: "button", name: "Delete" } }],
  };
  const ctx = { ...makeContext(page), refRegistry: new RefRegistry() };
  const snap = await snapshotPage({}, ctx);
  await assert.rejects(
    dispatchPageAction("click", { ref: snap.nodes[0].ref }, ctx),
    (error) => error.code === "AMBIGUOUS_TARGET",
  );
  assert.equal(a.calls.length + hidden.calls.length, 0);
});
