import { EditorState, StateEffect, type Extension, type TransactionSpec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { App, Plugin } from "obsidian-test-mocks/obsidian";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { calcRequiredOffset, scrollOffset } from "./scroll-offset";

describe("calcRequiredOffset", () => {
  it("reads the offset as a percentage of the editor height", () => {
    expect(calcRequiredOffset(800, 20, { percentageMode: true, offset: 25 })).toBe(200);
  });

  it("reads the offset as pixels outside percentage mode", () => {
    expect(calcRequiredOffset(800, 20, { percentageMode: false, offset: 25 })).toBe(25);
  });

  it("caps the margin so the cursor line still fits between both margins", () => {
    expect(calcRequiredOffset(400, 20, { percentageMode: true, offset: 90 })).toBe(190);
    expect(calcRequiredOffset(400, 20, { percentageMode: false, offset: 1000 })).toBe(190);
  });

  it("never goes negative", () => {
    expect(calcRequiredOffset(10, 20, { percentageMode: false, offset: 25 })).toBe(0);
    expect(calcRequiredOffset(800, 20, { percentageMode: false, offset: -5 })).toBe(0);
  });
});

describe("scroll margin", () => {
  class TestPlugin extends Plugin {}
  let view: EditorView | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperties(Range.prototype, {
      getClientRects: { configurable: true, value: () => [] },
      getBoundingClientRect: { configurable: true, value: () => new DOMRect() },
    });
  });

  afterEach(() => {
    view?.destroy();
    Reflect.deleteProperty(Range.prototype, "getClientRects");
    Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
    vi.useRealTimers();
  });

  function editor(config: Record<string, unknown> = {}) {
    const plugin = new TestPlugin(App.createConfigured__(), {
      id: "test",
      name: "Test",
      author: "test",
      version: "0.0.0",
      minAppVersion: "0.0.0",
      description: "",
    });
    let enabled = true;
    const handle = scrollOffset.register(plugin.asOriginalType2__(), {
      isEnabled: () => enabled,
      getConfig: <T>(key: string, defaultValue: T) => (key in config ? (config[key] as T) : defaultValue),
      setConfig: () => Promise.resolve(),
    });
    const targets: Array<{ head: number; margin: number; y: string }> = [];
    // Observe the actual target chosen by CodeMirror, after scroll effects are
    // resolved. Stop before jsdom would have to scroll the virtual viewport.
    const record = EditorView.scrollHandler.of((_view, range, options) => {
      targets.push({ head: range.head, margin: options.yMargin, y: options.y });
      return true;
    });
    const extensions = [plugin.editorExtensions__ as Extension[], record];
    const editorView = new EditorView({
      state: EditorState.create({ doc: "a\nb\nc", extensions }),
      parent: document.body,
    });
    view = editorView;
    let height = 400;
    Object.defineProperty(editorView.scrollDOM, "clientHeight", { get: () => height });
    vi.spyOn(editorView, "defaultLineHeight", "get").mockReturnValue(20);
    const resize = (next: number) => {
      height = next;
    };
    const toggle = (on: boolean) => {
      enabled = on;
      handle.onToggle?.(on);
      editorView.dispatch({ effects: StateEffect.reconfigure.of(extensions) });
    };
    const reveal = async (spec: TransactionSpec = {}) => {
      targets.length = 0;
      editorView.dispatch({ scrollIntoView: true, ...spec });
      await vi.advanceTimersByTimeAsync(60);
      return targets[0];
    };
    const fire = (event: Event) => editorView.contentDOM.dispatchEvent(event);
    return { reveal, fire, editorView, resize, toggle, targets };
  }

  it("keeps all visible space available to tooltips at a 42% offset", async () => {
    const { editorView, reveal, resize } = editor({ offset: 42 });
    expect(editorView.state.facet(EditorView.scrollMargins)).toHaveLength(0);
    expect(await reveal({ selection: { anchor: 2 } })).toMatchObject({ margin: 168 });
    resize(500);
    expect(await reveal({ selection: { anchor: 4 } })).toMatchObject({ margin: 210 });
  });

  it("keeps the cursor at the new end of the document after a multiline paste", async () => {
    const { editorView, reveal } = editor();
    const from = editorView.state.doc.length;
    const insert = "\npasted".repeat(12);
    const head = from + insert.length;
    expect(await reveal({ changes: { from, insert }, selection: { anchor: head }, userEvent: "input.paste" })).toEqual({
      head,
      margin: 100,
      y: "nearest",
    });
  });

  it("does not measure cursor coordinates or issue extra transactions on arrow keys", async () => {
    const { editorView, reveal } = editor();
    const dispatch = vi.spyOn(editorView, "dispatch");
    const coords = vi.spyOn(editorView, "coordsAtPos");
    for (const pos of [4, 2, 0]) {
      expect(await reveal({ selection: { anchor: pos } })).toMatchObject({ head: pos, margin: 100 });
    }
    expect(dispatch).toHaveBeenCalledTimes(3);
    expect(coords).not.toHaveBeenCalled();
  });

  it("uses the pixel setting and respects zero and the height cap", async () => {
    const config = { percentageMode: false, offset: 40 };
    const { reveal } = editor(config);
    expect((await reveal())?.margin).toBe(40);
    config.offset = 800;
    expect((await reveal())?.margin).toBe(190);
    config.offset = 0;
    expect((await reveal())?.margin).toBe(5);
  });

  it("suspends on click until the next key, even if a child captures Shift+Arrow", async () => {
    const { editorView, reveal, fire, targets } = editor();
    fire(new MouseEvent("mousedown", { bubbles: true }));
    expect((await reveal({ selection: { anchor: 2 } }))?.margin).toBe(5);
    editorView.contentDOM.addEventListener(
      "keydown",
      (event) => {
        event.stopImmediatePropagation();
        editorView.dispatch({ selection: { anchor: 2, head: 0 }, scrollIntoView: true });
      },
      { capture: true, once: true },
    );
    fire(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowUp", shiftKey: true }));
    await vi.advanceTimersByTimeAsync(60);
    expect(targets[1]).toMatchObject({ head: 0, margin: 100 });
    expect(editorView.state.selection.main).toMatchObject({ anchor: 2, head: 0 });
  });

  it("applies on the first scroll after enabling and drops a suspended listener on disable", async () => {
    const { reveal, toggle, fire, editorView } = editor();
    const remove = vi.spyOn(editorView.dom, "removeEventListener");
    fire(new MouseEvent("mousedown", { bubbles: true }));
    toggle(false);
    expect(remove).toHaveBeenCalledWith("keydown", expect.any(Function), true);
    expect((await reveal({ selection: { anchor: 2 } }))?.margin).toBe(5);
    toggle(true);
    expect((await reveal({ selection: { anchor: 4 } }))?.margin).toBe(100);
  });

  it("does not mutate or capture another extension's reusable scroll effect", async () => {
    const { reveal, editorView } = editor();
    const target = EditorView.scrollIntoView(2);
    expect(await reveal({ selection: { anchor: 2 }, effects: target })).toMatchObject({ head: 2, margin: 5 });
    editorView.dispatch({ scrollIntoView: true });
    expect(await reveal({ scrollIntoView: false, effects: target })).toMatchObject({ head: 2, margin: 5 });
    expect(target.value).toMatchObject({ yMargin: 5 });
  });

  it("keeps unrelated effects and preserves explicit scroll targets", async () => {
    const { reveal } = editor();
    const effect = StateEffect.define<number>();
    expect(await reveal({ selection: { anchor: 4 }, effects: effect.of(1) })).toMatchObject({ head: 4, margin: 100 });
    expect(await reveal({ effects: EditorView.scrollIntoView(0, { y: "center" }) })).toMatchObject({
      head: 0,
      y: "center",
    });
    expect(await reveal({ effects: EditorView.scrollIntoView(4, { yMargin: 60 }) })).toMatchObject({
      head: 4,
      margin: 60,
    });
    expect(await reveal({ scrollIntoView: false, effects: EditorView.scrollIntoView(4) })).toMatchObject({
      head: 4,
      margin: 5,
    });
    expect(await reveal({ scrollIntoView: false, selection: { anchor: 2 } })).toBeUndefined();
  });
});
