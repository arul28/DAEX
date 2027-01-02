import { describe, expect, it } from "vitest";
import { AGENT_DOM_COLLECTOR_FUNCTION, compareAgentEffectFingerprints } from "./agentObservation";
import {
  agentActionEffect,
  agentActionTargetForTrace,
  agentDomEffectFingerprint,
  createAgentActionEffectTracker,
  noteAgentActionAfterInputState,
  noteAgentActionBaseline,
  agentElementLocatePayload,
  agentHasElementTarget,
  applyAgentObservationHandles,
  normalizeAgentDomSnapshot,
  normalizeAgentElementSnapshot,
  normalizeAgentFrame,
} from "./agentObservationNormalizers";

const frame = { x: 1, y: 2, width: 30, height: 40 };

describe("agent observation normalizers", () => {
  it("drops zero-area elements and derives a center from the frame", () => {
    expect(normalizeAgentElementSnapshot({ index: 1, frame: { ...frame, width: 0 } })).toBeNull();
    expect(normalizeAgentElementSnapshot({ index: 2, frame, selector: " button.save " })).toMatchObject({
      index: 2,
      selector: "button.save",
      center: { x: 16, y: 22 },
      disabled: null,
    });
  });

  it("coerces a hostile CDP payload into a well-formed snapshot", () => {
    expect(normalizeAgentFrame({ x: "nope", width: -5 })).toEqual({ x: 0, y: 0, width: 0, height: 0 });
    const dom = normalizeAgentDomSnapshot({
      url: "https://app.test/",
      elements: [
        { index: 1, frame, framePath: [0, -1, 2], shadowPath: ["", "host"] },
        "not an element",
      ],
    });
    expect(dom?.elementCount).toBe(1);
    expect(dom?.elements[0]).toMatchObject({ framePath: [0, 2], shadowPath: ["host"] });
    expect(normalizeAgentDomSnapshot("nope")).toBeNull();
  });

  it("stamps obs-…:e:N handles onto a fresh snapshot", () => {
    const dom = normalizeAgentDomSnapshot({ elements: [{ index: 1, frame }, { index: 2, frame }] })!;
    const stamped = applyAgentObservationHandles(dom, "obs-1-abc");
    expect(stamped.elements.map((element) => element.handle)).toEqual(["obs-1-abc:e:1", "obs-1-abc:e:2"]);
  });

  it("recognises every element-target form and forwards only the locator keys", () => {
    expect(agentHasElementTarget({})).toBe(false);
    expect(agentHasElementTarget({ handle: "obs-1:e:1" })).toBe(true);
    expect(agentHasElementTarget({ elementIndex: 0 })).toBe(false);
    expect(agentElementLocatePayload({ selector: "a", text: " hi ", handle: "obs-1:e:1", elementIndex: 3 }))
      .toEqual({ selector: "a", text: "hi", elementIndex: 3 });
  });
});

describe("agent trace target redaction", () => {
  // The forked copies keyed on different action names — `typeText` in the
  // browser, `type` in App Control — so typing an API key wrote a length on one
  // surface and the key itself on the other.
  it("reduces typed text to a length under either surface's action name", () => {
    for (const action of ["type", "typeText"]) {
      const target = agentActionTargetForTrace(action, { text: "sk-live-secret", selector: "#token" });
      expect(target).toEqual({ selector: "#token", textLength: 14 });
    }
  });

  it("keeps free text for actions that are not keystrokes, capped at 300 chars", () => {
    const target = agentActionTargetForTrace("click", { text: "x".repeat(400) });
    expect(target?.text).toHaveLength(300);
    expect(target?.textLength).toBeUndefined();
  });

  it("reduces a fill value to a length and never copies the value", () => {
    expect(agentActionTargetForTrace("fill", { value: "hunter2", selector: "#pw" }))
      .toEqual({ selector: "#pw", valueLength: 7 });
  });

  it("copies surface-specific keys and lets decorate have the last word", () => {
    const target = agentActionTargetForTrace("uploadFile", { paths: ["/a", "/b"], toX: 5, mobile: true }, {
      numberKeys: ["toX"],
      booleanKeys: ["mobile"],
      decorate: (bag, { input }) => {
        bag.pathCount = (input.paths as unknown[]).length;
      },
    });
    expect(target).toEqual({ toX: 5, mobile: true, pathCount: 2 });
  });

  it("returns null rather than an empty bag", () => {
    expect(agentActionTargetForTrace("wait", {})).toBeNull();
  });
});

describe("action effect", () => {
  const button = { index: 1, tagName: "button", role: "button", label: "Save", text: "Save", frame };
  const field = {
    index: 2,
    tagName: "input",
    role: "textbox",
    label: "Name",
    value: "Ada",
    frame: { x: 1, y: 60, width: 120, height: 24 },
  };
  const snapshot = (overrides: Record<string, unknown> = {}) => normalizeAgentDomSnapshot({
    url: "https://app.test/",
    title: "App",
    capturedAt: "2026-09-24T00:00:00.000Z",
    scroll: { x: 0, y: 0 },
    elementCount: 2,
    elements: [button, field],
    focusKey: null,
    ...overrides,
  });
  const compare = (before: ReturnType<typeof snapshot>, after: ReturnType<typeof snapshot>) =>
    compareAgentEffectFingerprints(agentDomEffectFingerprint(before), agentDomEffectFingerprint(after));

  it("answers unconfirmed when nothing an agent can see changed", () => {
    expect(compare(snapshot(), snapshot({ capturedAt: "2026-09-24T00:00:09.000Z" })))
      .toEqual({ status: "unconfirmed", reason: "nothing on screen changed" });
  });

  it("names the first visible change, in a fixed order", () => {
    expect(compare(snapshot(), snapshot({ url: "https://app.test/saved", title: "Saved" })))
      .toEqual({ status: "observed", reason: "the URL changed" });
    expect(compare(snapshot(), snapshot({ elements: [button, { ...field, value: "Grace" }] })))
      .toEqual({ status: "observed", reason: '1 element changed (textbox "Name")' });
    expect(compare(snapshot(), snapshot({ focusKey: "input|textbox|name||input#name" })))
      .toEqual({ status: "observed", reason: "the focused element changed" });
    expect(compare(snapshot(), snapshot({ scroll: { x: 0, y: 400 } })))
      .toEqual({ status: "observed", reason: "the view scrolled" });
    // The element list holds only interactive elements: a click that changes
    // a heading ("Count: 1") is seen through the page text.
    expect(compare(snapshot({ textKey: "a1:8" }), snapshot({ textKey: "b2:8" })))
      .toEqual({ status: "observed", reason: "the page text changed" });
  });

  it("ignores noise: reordering, sub-grid jitter, whitespace, and a spinner's value", () => {
    const spinner = { index: 3, role: "progressbar", label: "Loading", value: "10", frame };
    const before = snapshot({ elements: [button, field, spinner], elementCount: 3 });
    const after = snapshot({
      elementCount: 3,
      elements: [
        { ...spinner, value: "70" },
        { ...field, frame: { ...field.frame, x: 1.6 } },
        { ...button, text: "  Save " },
      ],
    });
    expect(compare(before, after).status).toBe("unconfirmed");
  });

  it("compares only the shared prefix of a capped list, and the totals separately", () => {
    const capped = snapshot({ elementCount: 40, elements: [button] });
    expect(compare(capped, snapshot({ elementCount: 40 })).status).toBe("unconfirmed");
    expect(compare(capped, snapshot({ elementCount: 41 })))
      .toEqual({ status: "observed", reason: "the element count changed from 40 to 41" });
  });

  it("does not count the locate's own focus or scroll-into-view as the action's effect", () => {
    const tracker = createAgentActionEffectTracker();
    noteAgentActionBaseline(tracker, {
      snapshot: { ...snapshot(), focusKey: null },
      focusKeyAfterLocate: "button|button|||button.save",
      scrolledIntoView: true,
    });
    const after = snapshot({
      focusKey: "button|button|||button.save",
      scroll: { x: 0, y: 300 },
      elements: [{ ...button, frame: { ...frame, y: 200 } }, field],
    });
    expect(agentActionEffect(tracker, { action: "click", observed: true, after }))
      .toEqual({ status: "unconfirmed", reason: "nothing on screen changed" });
  });

  it("says why it did not compare", () => {
    const tracker = createAgentActionEffectTracker();
    expect(agentActionEffect(tracker, { action: "wait", observed: true, after: snapshot() }).status).toBe("not_checked");
    expect(agentActionEffect(tracker, { action: "click", observed: false, after: null }))
      .toEqual({ status: "not_checked", reason: "no observation was taken after the action" });
    expect(agentActionEffect(tracker, { action: "click", observed: true, after: snapshot() }))
      .toEqual({ status: "not_checked", reason: "DAEX could not read the page before the action" });
  });

  it("confirms redacted/isolated input changes via private before/after comparison without leaking values or digests", () => {
    const passwordField = {
      index: 1,
      tagName: "input",
      role: "textbox",
      label: "Password",
      value: null,
      selector: "input#pw",
      frame,
    };
    const dom = {
      url: "https://app.test/login",
      title: "Sign in",
      capturedAt: "2026-09-24T00:00:00.000Z",
      viewport: { x: 0, y: 0, width: 1280, height: 800 },
      scroll: { x: 0, y: 0 },
      elementCount: 1,
      elements: [passwordField],
      focusKey: "input|||Password|input#pw",
      textKey: "deadbeef:7",
    };

    const tracker = createAgentActionEffectTracker({ inputProbeSalt: "salt-1" });
    noteAgentActionBaseline(tracker, {
      snapshot: dom,
      inputState: { elementKey: "input|||Password|input#pw", valueDigest: "aaaabbbb11112222" },
    });
    expect(tracker.beforeInputState).toEqual({
      elementKey: "input|||Password|input#pw",
      valueDigest: "aaaabbbb11112222",
    });

    const changed = noteAgentActionAfterInputState(tracker, {
      snapshot: dom,
      inputState: { elementKey: "input|||Password|input#pw", valueDigest: "ccccdddd33334444" },
    });
    expect(changed).toBe(true);
    // Ephemeral digest is cleared immediately after the boolean comparison.
    expect(tracker.beforeInputState).toBeNull();

    const normalizedAfter = normalizeAgentDomSnapshot(dom)!;
    expect("inputState" in normalizedAfter).toBe(false);
    const effect = agentActionEffect(tracker, { action: "typeText", observed: true, after: normalizedAfter });
    expect(effect).toEqual({ status: "observed", reason: "the input value changed" });

    // Unchanged digest or mismatched elementKey must NOT produce a false positive.
    const sameTracker = createAgentActionEffectTracker({ inputProbeSalt: "salt-2" });
    noteAgentActionBaseline(sameTracker, {
      snapshot: dom,
      inputState: { elementKey: "input|||Password|input#pw", valueDigest: "aaaabbbb11112222" },
    });
    expect(noteAgentActionAfterInputState(sameTracker, {
      snapshot: dom,
      inputState: { elementKey: "input|||Password|input#pw", valueDigest: "aaaabbbb11112222" },
    })).toBe(false);
    expect(agentActionEffect(sameTracker, { action: "typeText", observed: true, after: normalizedAfter }))
      .toEqual({ status: "unconfirmed", reason: "nothing on screen changed" });

    const mismatchTracker = createAgentActionEffectTracker({ inputProbeSalt: "salt-3" });
    noteAgentActionBaseline(mismatchTracker, {
      snapshot: dom,
      inputState: { elementKey: "shadow:x-field#a>>input||||input", valueDigest: "aaaabbbb11112222" },
    });
    expect(noteAgentActionAfterInputState(mismatchTracker, {
      snapshot: dom,
      inputState: { elementKey: "shadow:x-field#b>>input||||input", valueDigest: "ccccdddd33334444" },
    })).toBe(false);
  });

  type FakeNode = {
    nodeType: number;
    tagName: string;
    localName: string;
    id?: string;
    type?: string;
    value?: string;
    checked?: boolean;
    isContentEditable?: boolean;
    textContent: string;
    innerText: string;
    parentElement: FakeNode | null;
    children: FakeNode[];
    ownerDocument?: unknown;
    shadowRoot?: { activeElement: FakeNode | null; querySelectorAll: () => FakeNode[]; host?: FakeNode };
    attrs: Record<string, string>;
    getAttribute: (name: string) => string | null;
    hasAttribute: (name: string) => boolean;
    matches: () => boolean;
    closest: () => FakeNode | null;
    getBoundingClientRect: () => { x: number; y: number; left: number; top: number; right: number; bottom: number; width: number; height: number };
    getRootNode: () => unknown;
    focus?: () => void;
    select?: () => void;
    dispatchEvent: () => boolean;
  };

  const runCollector = (
    activeNode: FakeNode,
    payload: Record<string, unknown>,
    extraNodes: FakeNode[] = [],
    controls: FakeNode[] = [activeNode],
    scrollY = 0,
    frames: FakeNode[] = [],
  ) => {
    const body = { innerText: "Sign in", nodeType: 1, tagName: "BODY" };
    const documentElement = { nodeType: 1, tagName: "HTML" };
    const fakeDoc = {
      readyState: "complete",
      title: "Sign in",
      body,
      documentElement,
      activeElement: activeNode,
      querySelectorAll: (sel: string) => (sel === "*" ? extraNodes : sel.startsWith("iframe") ? frames : sel.includes("input") ? controls : []),
      querySelector: () => activeNode,
      getElementById: () => null,
      elementFromPoint: () => activeNode,
    };
    activeNode.ownerDocument = fakeDoc;
    for (const n of [...extraNodes, ...controls, ...frames]) n.ownerDocument = fakeDoc;
    const fakeWin = {
      innerWidth: 1280,
      innerHeight: 800,
      scrollX: 0,
      scrollY,
      getComputedStyle: () => ({ display: "block", visibility: "visible", pointerEvents: "auto", opacity: "1" }),
    };
    const fakeLocation = { href: "https://app.test/login" };
    const fakeNodeCtor = { ELEMENT_NODE: 1, TEXT_NODE: 3 };
    const fakeElementCtor = class {};
    const fakeEventCtor = class { constructor(public type: string) {} };
    const runner = new Function(
      "document",
      "window",
      "location",
      "Node",
      "Element",
      "InputEvent",
      "Event",
      "NodeFilter",
      "arg",
      `return (${AGENT_DOM_COLLECTOR_FUNCTION})(arg);`,
    );
    return runner(fakeDoc, fakeWin, fakeLocation, fakeNodeCtor, fakeElementCtor, fakeEventCtor, fakeEventCtor, {}, payload) as Record<string, unknown>;
  };

  const makeEl = (overrides: Partial<FakeNode> & { tagName: string; attrs?: Record<string, string> }): FakeNode => {
    const attrs = overrides.attrs ?? {};
    const node: FakeNode = {
      nodeType: 1,
      localName: overrides.tagName.toLowerCase(),
      textContent: "",
      innerText: "",
      parentElement: null,
      children: [],
      attrs,
      getAttribute: (name: string) => (name in attrs ? attrs[name]! : null),
      hasAttribute: (name: string) => name in attrs,
      matches: () => true,
      closest: () => null,
      getBoundingClientRect: () => ({ x: 10, y: 20, left: 10, top: 20, right: 210, bottom: 52, width: 200, height: 32 }),
      getRootNode: () => node.ownerDocument,
      dispatchEvent: () => true,
      ...overrides,
    };
    return node;
  };

  it("numbers the whole page from what is in view, so a number names one control in both lists", () => {
    const at = (label: string, y: number) => Object.assign(makeEl({
      tagName: "BUTTON",
      attrs: { "aria-label": label },
      getBoundingClientRect: () => ({ x: 0, y, left: 0, top: y, right: 100, bottom: y + 20, width: 100, height: 20 }),
    }), { contains: () => true });
    const controls = [at("above", -500), at("first", 40), at("second", 80), at("below", 2_000)];
    // Drawn where the window is, but its frame has scrolled away.
    const framed = at("framed", 660);
    const frameDocument = {
      documentElement: {}, elementFromPoint: () => framed,
      querySelectorAll: (sel: string) => (sel.includes("input") ? [framed] : []),
    };
    framed.ownerDocument = frameDocument;
    const scrolledAway = Object.assign(at("frame", -600), { contentDocument: frameDocument });
    const labels = (payload: Record<string, unknown>) =>
      normalizeAgentDomSnapshot(runCollector(controls[1]!, payload, [], controls, 500, [scrolledAway]).snapshot)!.elements.map((element) => element.label);
    expect(labels({ maxElements: 10 })).toEqual(["first", "second"]);
    expect(labels({ maxElements: 10, wholePage: true })).toEqual(["first", "second", "above", "framed", "below"]);
    // A long page never cuts off what is on screen.
    expect(labels({ maxElements: 2, wholePage: true })).toEqual(["first", "second"]);
  });

  it("evaluates the in-page collector privately for password, vault-filled, contenteditable, and shadow-DOM inputs", () => {
    // 1. Password input: snapshot redacts value, private digest reflects transition without leaking value.
    const typedValue = "example-passphrase";
    const pw = makeEl({ tagName: "INPUT", id: "pw", type: "password", value: "", attrs: { "aria-label": "Password" } });
    const salt = "ephemeral-salt-abc";
    const beforePw = runCollector(pw, { inputProbeSalt: salt });
    pw.value = typedValue;
    const afterPw = runCollector(pw, { inputProbeSalt: salt });

    expect(JSON.stringify(beforePw)).not.toContain(typedValue);
    expect(JSON.stringify(afterPw)).not.toContain(typedValue);
    const snapAfter = normalizeAgentDomSnapshot(afterPw.snapshot)!;
    expect(snapAfter.elements[0]?.value).toBeNull();
    expect("inputState" in snapAfter).toBe(false);

    const tracker = createAgentActionEffectTracker({ inputProbeSalt: salt });
    noteAgentActionBaseline(tracker, beforePw);
    expect(noteAgentActionAfterInputState(tracker, afterPw)).toBe(true);
    expect(agentActionEffect(tracker, { action: "typeText", observed: true, after: snapAfter }))
      .toEqual({ status: "observed", reason: "the input value changed" });

    // 2. Contenteditable child resolves to its editable root and detects edits.
    const editorRoot = makeEl({ tagName: "DIV", id: "composer", isContentEditable: true, textContent: "Hello" });
    const editorChild = makeEl({ tagName: "SPAN", isContentEditable: true, textContent: "Hello", parentElement: editorRoot });
    const beforeCe = runCollector(editorChild, { inputProbeSalt: salt });
    editorRoot.textContent = "Hello world";
    const afterCe = runCollector(editorChild, { inputProbeSalt: salt });
    const ceTracker = createAgentActionEffectTracker({ inputProbeSalt: salt });
    noteAgentActionBaseline(ceTracker, beforeCe);
    expect(noteAgentActionAfterInputState(ceTracker, afterCe)).toBe(true);

    // 3. Sibling shadow-DOM hosts disambiguate identical inner password inputs.
    const shadowInputA = makeEl({ tagName: "INPUT", type: "password", value: "a" });
    const hostA = makeEl({ tagName: "X-FIELD", id: "first" });
    const shadowRootA = { activeElement: shadowInputA, querySelectorAll: () => [], host: hostA };
    hostA.shadowRoot = shadowRootA;
    shadowInputA.getRootNode = () => shadowRootA;

    const shadowInputB = makeEl({ tagName: "INPUT", type: "password", value: "b" });
    const hostB = makeEl({ tagName: "X-FIELD", id: "second" });
    const shadowRootB = { activeElement: shadowInputB, querySelectorAll: () => [], host: hostB };
    hostB.shadowRoot = shadowRootB;
    shadowInputB.getRootNode = () => shadowRootB;

    const stateA = runCollector(hostA, { inputProbeSalt: salt });
    const stateB = runCollector(hostB, { inputProbeSalt: salt });
    expect((stateA.inputState as { elementKey: string }).elementKey).toContain("shadow:x-field#first>>");
    expect((stateB.inputState as { elementKey: string }).elementKey).toContain("shadow:x-field#second>>");
    expect((stateA.inputState as { elementKey: string }).elementKey)
      .not.toBe((stateB.inputState as { elementKey: string }).elementKey);
  });

  it("prefers visible text over aria-label-only icon buttons and searches the whole page in findByText", () => {
    const rect = (y: number) => ({ x: 10, y, left: 10, top: y, right: 150, bottom: y + 32, width: 140, height: 32 });
    const makeControl = (opts: { id: string; tagName: string; text?: string; ariaLabel?: string; y: number; clickable?: boolean; cursor?: string }) => {
      const attrs: Record<string, string> = { id: opts.id };
      if (opts.ariaLabel) attrs["aria-label"] = opts.ariaLabel;
      const node = makeEl({
        tagName: opts.tagName,
        id: opts.id,
        textContent: opts.text ?? "",
        innerText: opts.text ?? "",
        attrs,
        matches: (sel?: string) => (opts.clickable !== false ? Boolean(sel) : false),
        getBoundingClientRect: () => rect(opts.y),
      });
      return Object.assign(node, {
        childElementCount: 0,
        childNodes: opts.text ? [{ nodeType: 3, textContent: opts.text }] : [],
        contains: (other: unknown) => other === node,
        querySelectorAll: () => [],
        _cursor: opts.cursor ?? "auto",
      });
    };

    const runTextLocate = (controls: FakeNode[], allNodes: FakeNode[], text: string, visibilityOnly = false) => {
      const body = { innerText: "", nodeType: 1, tagName: "BODY" };
      const documentElement = { nodeType: 1, tagName: "HTML" };
      const fakeDoc = {
        nodeType: 9,
        readyState: "complete",
        title: "Test",
        body,
        documentElement,
        activeElement: body,
        querySelectorAll: (sel: string) => {
          if (sel === "body *" || sel === "*") return allNodes;
          if (sel.startsWith("iframe")) return [];
          if (sel.includes("button") || sel.includes("input")) return controls;
          return [];
        },
        querySelector: () => null,
        getElementById: () => null,
        elementFromPoint: (x: number, y: number) => allNodes.find((n) => {
          const r = n.getBoundingClientRect();
          return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
        }) ?? controls[0] ?? body,
      };
      for (const n of allNodes) n.ownerDocument = fakeDoc;
      const fakeWin = {
        innerWidth: 1280,
        innerHeight: 800,
        scrollX: 0,
        scrollY: 0,
        getComputedStyle: (n: { _cursor?: string }) => ({
          display: "block",
          visibility: "visible",
          pointerEvents: "auto",
          opacity: "1",
          cursor: n?._cursor ?? "auto",
        }),
      };
      const runner = new Function(
        "document", "window", "location", "Node", "Element", "InputEvent", "Event", "NodeFilter", "arg",
        `return (${AGENT_DOM_COLLECTOR_FUNCTION})(arg);`,
      );
      return runner(
        fakeDoc,
        fakeWin,
        { href: "https://app.test/" },
        { ELEMENT_NODE: 1, TEXT_NODE: 3, DOCUMENT_NODE: 9, DOCUMENT_FRAGMENT_NODE: 11 },
        class {},
        class { constructor(public type: string) {} },
        class { constructor(public type: string) {} },
        {},
        { locate: { text }, visibilityOnly },
      ) as { target?: { selector?: string; label?: string; text?: string } | null; error?: string };
    };

    // 1. aria-label-only icon button (empty ownText) must NOT outscore a visible-text button.
    const iconBtn = makeControl({ id: "icon-save", tagName: "BUTTON", text: "", ariaLabel: "Save settings", y: 20 });
    const textBtn = makeControl({ id: "text-save", tagName: "BUTTON", text: "Save draft", y: 80 });
    const res1 = runTextLocate([iconBtn, textBtn], [iconBtn, textBtn], "Save");
    expect(res1.error).toBeFalsy();
    expect(res1.target?.selector).toBe("button#text-save");

    // 2. aria-label-only icon button must NOT short-circuit smallestShownText from finding visible text elsewhere on the page.
    const filterIcon = makeControl({ id: "icon-filter", tagName: "BUTTON", text: "", ariaLabel: "Filter items", y: 20 });
    const pointerRow = makeControl({ id: "row-items", tagName: "DIV", text: "Items", y: 120, clickable: false, cursor: "pointer" });
    const res2 = runTextLocate([filterIcon], [filterIcon, pointerRow], "Items");
    expect(res2.error).toBeFalsy();
    expect(res2.target?.selector).toBe("div#row-items");

    // 3. visibilityOnly (browser wait --text-match) finds visible heading text instead of returning an aria-label-only icon button.
    const heading = makeControl({ id: "heading-items", tagName: "H2", text: "Items ready", y: 160, clickable: false });
    const res3 = runTextLocate([filterIcon], [filterIcon, heading], "Items", true);
    expect(res3.error).toBeFalsy();
    expect(res3.target?.selector).toBe("h2#heading-items");

    // 4. When ONLY the aria-label-only icon button matches, it still resolves cleanly.
    const res4 = runTextLocate([filterIcon], [filterIcon], "Filter");
    expect(res4.error).toBeFalsy();
    expect(res4.target?.selector).toBe("button#icon-filter");
  });
});
