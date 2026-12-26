import test from "node:test";
import assert from "node:assert/strict";
import {
  buildLocator, describeSelector, normalizeSelector, resolveTarget, resolveTargetDetailed,
} from "../src/browser/locator.mjs";
import { RefRegistry } from "../src/browser/refs.mjs";
import { dispatchPageAction } from "../src/browser/actions.mjs";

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

test("normalizeSelector accepts one semantic kind and rejects guessing", () => {
  assert.deepEqual(normalizeSelector("button.primary"), { css: "button.primary" });
  assert.deepEqual(normalizeSelector({ role: "button", name: "Save" }), { role: "button", name: "Save" });
  assert.deepEqual(normalizeSelector({ testid: "save" }), { testId: "save" });
  assert.throws(() => normalizeSelector({}), /needs one of/);
  assert.throws(() => normalizeSelector({ role: "button", css: "#x" }), /exactly one kind/);
  assert.throws(() => normalizeSelector("  "), /must not be empty/);
  assert.equal(describeSelector({ role: "button", name: "Save" }), 'role=button name="Save"');
});

test("resolveTarget resolves role/name, label, placeholder, text, testId and CSS", async () => {
  const save = makeElement({ tag: "button", role: "button", name: "Save", text: "Save", id: "save", classes: ["primary"] });
  const email = makeElement({ tag: "input", role: "textbox", name: "Email", label: "Email", placeholder: "you@example.test", type: "email" });
  const page = makePage([save, email]);
  const ctx = makeContext(page);
  for (const params of [
    { selector: { role: "button", name: "Save" } },
    { selector: { label: "Email" } },
    { selector: { placeholder: "you@example.test" } },
    { selector: { text: "Save" } },
    { selector: "#save" },
    { selector: { css: "button.primary" } },
    { role: "button", name: "Save" },
  ]) {
    const locator = await resolveTarget(params, ctx);
    assert.equal(await locator.count(), 1, JSON.stringify(params));
  }
  const detailed = await resolveTargetDetailed({ selector: { role: "button", name: "Save" } }, ctx);
  assert.equal(detailed.count, 1);
  assert.equal(detailed.ref, null);
});

test("ambiguous write target fails with candidates and never clicks the first", async () => {
  const a = makeElement({ tag: "button", role: "button", name: "Delete", text: "Delete" });
  const b = makeElement({ tag: "button", role: "button", name: "Delete", text: "Delete" });
  const ctx = makeContext(makePage([a, b]));
  await assert.rejects(
    dispatchPageAction("click", { selector: { role: "button", name: "Delete" } }, ctx),
    (error) => error.code === "AMBIGUOUS_TARGET" && error.candidates.length === 2,
  );
  assert.equal(a.calls.length + b.calls.length, 0);
  // An explicit caller-chosen nth is not guessing.
  const result = await dispatchPageAction("click", { selector: { role: "button", name: "Delete" }, nth: 1 }, ctx);
  assert.equal(result.clicked, true);
  assert.equal(b.calls.length, 1);
  assert.equal(a.calls.length, 0);
});

test("missing target times out as TARGET_NOT_FOUND; late-rendered element resolves", async () => {
  const page = makePage([]);
  const ctx = makeContext(page);
  await assert.rejects(
    resolveTarget({ selector: { role: "button", name: "Nope" }, resolveTimeoutMs: 60 }, ctx),
    (error) => error.code === "TARGET_NOT_FOUND",
  );
  setTimeout(() => page.elements.push(makeElement({ tag: "button", role: "button", name: "Late", text: "Late" })), 80);
  const locator = await resolveTarget({ selector: { role: "button", name: "Late" }, resolveTimeoutMs: 2000 }, ctx);
  assert.equal(await locator.count(), 1);
});

test("frame selector resolves inside the iframe scope", async () => {
  const inside = makeElement({ tag: "button", role: "button", name: "Pay", text: "Pay" });
  const outside = makeElement({ tag: "button", role: "button", name: "Pay", text: "Pay" });
  const page = makePage([outside]);
  page.frames["iframe#pay"] = [inside];
  const ctx = makeContext(page);
  await dispatchPageAction("click", { selector: { role: "button", name: "Pay", frame: "iframe#pay" } }, ctx);
  assert.equal(inside.calls.length, 1);
  assert.equal(outside.calls.length, 0);
});

test("refs are bound to tab and generation; unknown/other-tab/old-generation refs are stale", async () => {
  const page = makePage([makeElement({ tag: "button", role: "button", name: "Save", text: "Save" })]);
  const ctx = { ...makeContext(page), refRegistry: new RefRegistry() };
  const snap = await dispatchPageAction("snapshot", {}, ctx);
  const ref = snap.nodes[0].ref;
  assert.match(ref, /^e\d+$/);
  assert.equal(snap.generation, 1);
  await assert.rejects(
    resolveTarget({ ref: "e999" }, ctx),
    (error) => error.code === "STALE_REF",
  );
  await assert.rejects(
    resolveTarget({ ref: { ref, tabId: "tab-other" } }, ctx),
    (error) => error.code === "STALE_REF",
  );
  await assert.rejects(
    resolveTarget({ ref, generation: 99 }, ctx),
    (error) => error.code === "STALE_REF",
  );
  page.generation = 2; // manager bumped the document generation
  await assert.rejects(
    resolveTarget({ ref }, ctx),
    (error) => error.code === "STALE_REF",
  );
});

test("ref identity pinning: match-count change and descriptor change are stale", async () => {
  const first = makeElement({ tag: "button", role: "button", name: "Delete", text: "Delete" });
  const second = makeElement({ tag: "button", role: "button", name: "Delete", text: "Delete" });
  const page = makePage([first, second]);
  const ctx = { ...makeContext(page), refRegistry: new RefRegistry() };
  const snap = await dispatchPageAction("snapshot", {}, ctx);
  assert.equal(snap.nodes.length, 2);
  // Same structure re-render: ref still resolves to the replacement node.
  const replacement = makeElement({ tag: "button", role: "button", name: "Delete", text: "Delete" });
  page.elements = [replacement, second];
  await dispatchPageAction("click", { ref: snap.nodes[0].ref }, ctx);
  assert.equal(replacement.calls.length, 1);
  // One row disappears: identity unprovable.
  page.elements = [replacement];
  await assert.rejects(
    dispatchPageAction("click", { ref: snap.nodes[1].ref }, ctx),
    (error) => error.code === "STALE_REF",
  );
});

test("buildLocator requires a scope with the Playwright surface", () => {
  assert.throws(() => buildLocator(null, { css: "#x" }), /No page\/scope/);
});
