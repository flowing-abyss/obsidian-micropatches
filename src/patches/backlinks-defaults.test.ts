import type { PluginManifest } from "obsidian";
import { App, MarkdownView, Notice, Plugin, WorkspaceLeaf } from "obsidian-test-mocks/obsidian";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { PatchHandle } from "../patch";
import { backlinksDefaults, findSearchButton, isBacklinksController, normalizedSortOrder } from "./backlinks-defaults";

// Obsidian's setTooltip stores the text in aria-label; the mock's does nothing.
vi.mock("obsidian", async () => ({
  ...(await import("obsidian-test-mocks/obsidian")),
  setTooltip: (el: HTMLElement, text: string): void => {
    el.setAttribute("aria-label", text);
  },
}));

const manifest: PluginManifest = {
  id: "micropatches",
  name: "Micropatches",
  author: "test",
  version: "0.0.0",
  minAppVersion: "1.13.0",
  description: "test",
};

class TestPlugin extends Plugin {}

const INDICATOR = "micropatches-backlinks-default-filter";
const DOT = ".micropatches-backlinks-default-filter-dot";
const OVERRIDDEN = "is-overridden";
const INVALID = "bad(";

interface FakeSearch {
  inputEl: HTMLInputElement;
  getValue: () => string;
  setValue: (value: string) => FakeSearch;
  changeCallback?: (value: string) => unknown;
}

interface FakeHeaderAction {
  icon: () => string;
  title: () => string;
}

interface FakeResultList {
  collapseAll: boolean;
  setCollapseAll: Mock<(value: boolean) => void>;
}

interface FakeController {
  file: { path: string } | null;
  searchQuery: { query: string } | null;
  collapseAll: boolean;
  extraContext: boolean;
  showSearchButtonEl?: unknown;
  headerDom?: { actions: { buttons: Map<unknown, unknown>; update?: () => void } };
  searchComponent: FakeSearch;
  backlinkDom: FakeResultList;
  unlinkedDom: FakeResultList;
  setCollapseAll: Mock<(value: boolean) => void>;
  setExtraContext: Mock<(value: boolean) => void>;
  setSortOrder: Mock<(value: string) => void>;
  setUnlinkedCollapsed: Mock<(value: boolean, animate: boolean) => void>;
  updateSearch: () => void;
  update: () => void;
}

interface LeafView {
  containerEl?: HTMLElement;
  backlink?: unknown;
  backlinks?: unknown;
}

function fakeResultList(): FakeResultList {
  const list: FakeResultList = {
    collapseAll: false,
    setCollapseAll: vi.fn((value: boolean) => {
      list.collapseAll = value;
    }),
  };
  return list;
}

// Mirrors Obsidian's Backlinks controller: updateSearch parses whatever the field holds, and changing Collapse
// results or More context redraws the header. Collapse results also sets both result lists.
function fakeController(path = "a.md", tooltip: string | null = "Show search filter") {
  const showSearchButtonEl = createDiv();
  if (tooltip !== null) showSearchButtonEl.setAttribute("aria-label", tooltip);
  const inputEl = createEl("input");
  const search: FakeSearch = {
    inputEl,
    getValue: () => inputEl.value,
    setValue: (value) => {
      inputEl.value = value;
      return search;
    },
  };
  const native = vi.fn(() => {
    const query = search.getValue();
    controller.searchQuery = query === INVALID ? null : { query };
  });
  const nativeUpdate = vi.fn();
  const controller: FakeController = {
    file: { path },
    searchQuery: null,
    collapseAll: false,
    extraContext: false,
    showSearchButtonEl,
    searchComponent: search,
    backlinkDom: fakeResultList(),
    unlinkedDom: fakeResultList(),
    setCollapseAll: vi.fn((value: boolean) => {
      if (value === controller.collapseAll) return;
      controller.collapseAll = value;
      controller.headerDom?.actions.update?.();
      controller.backlinkDom.setCollapseAll(value);
      controller.unlinkedDom.setCollapseAll(value);
    }),
    setExtraContext: vi.fn((value: boolean) => {
      if (value === controller.extraContext) return;
      controller.extraContext = value;
      controller.headerDom?.actions.update?.();
    }),
    setSortOrder: vi.fn(),
    setUnlinkedCollapsed: vi.fn(),
    updateSearch: native,
    update: nativeUpdate,
  };
  return { controller, native, nativeUpdate, search, button: showSearchButtonEl };
}

// Obsidian 1.16 dropped showSearchButtonEl and keeps header buttons in a map keyed by their action. Each header
// redraw applies every action's title to its button. Returns the search button's action.
function moveButtonToHeaderActions(controller: FakeController, button: HTMLElement): FakeHeaderAction {
  Reflect.deleteProperty(controller, "showSearchButtonEl");
  const searchAction: FakeHeaderAction = { icon: () => "lucide-search", title: () => "Show search filter" };
  const buttons = new Map<FakeHeaderAction, { el: HTMLElement; owned: boolean }>([
    [
      { icon: () => "lucide-list", title: () => "Collapse results" },
      { el: createDiv(), owned: false },
    ],
    [searchAction, { el: button, owned: false }],
  ]);
  controller.headerDom = {
    actions: {
      buttons,
      update: (): void => {
        for (const [action, { el }] of buttons) el.setAttribute("aria-label", action.title());
      },
    },
  };
  return searchAction;
}

function typeQuery(search: FakeSearch, value: string): void {
  search.setValue(value);
  search.changeCallback?.(value);
}

function setup(config: Record<string, unknown>, views: LeafView[]) {
  const app = App.createConfigured__();
  app.workspace.setLayoutReady__();
  const iterate = vi.spyOn(app.workspace, "iterateAllLeaves").mockImplementation((callback) => {
    for (const view of views) callback({ view } as unknown as WorkspaceLeaf);
  });
  const values = new Map(Object.entries(config));
  let enabled = true;
  const handle: PatchHandle = backlinksDefaults.register(new TestPlugin(app, manifest).asOriginalType2__(), {
    isEnabled: () => enabled,
    getConfig: <T>(key: string, fallback: T): T => (values.has(key) ? (values.get(key) as T) : fallback),
    setConfig: () => Promise.resolve(),
  });
  vi.advanceTimersByTime(0);
  return {
    handle,
    iterate,
    rescan: (): void => {
      app.workspace.trigger("layout-change");
      vi.advanceTimersByTime(0);
    },
    setEnabled: (value: boolean): void => {
      enabled = value;
      handle.onToggle?.(value);
    },
    configure: (key: string, value: unknown): void => {
      values.set(key, value);
      handle.onConfigChange?.(key, value);
    },
  };
}

function hasOwn(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

describe("isBacklinksController", () => {
  it("accepts a controller with every piece it uses", () => {
    // No changeCallback: Obsidian only sets it once a listener is attached.
    expect(isBacklinksController(fakeController().controller)).toBe(true);
  });

  it("accepts a controller without a search button", () => {
    const { controller } = fakeController();
    Reflect.deleteProperty(controller, "showSearchButtonEl");
    expect(isBacklinksController(controller)).toBe(true);
  });

  it("rejects non-objects", () => {
    for (const value of [null, undefined, "backlinks", 1]) expect(isBacklinksController(value)).toBe(false);
  });

  it("rejects a controller missing any piece", () => {
    const breakers: Array<(controller: FakeController) => void> = [
      (c) => Reflect.deleteProperty(c, "setCollapseAll"),
      (c) => Reflect.deleteProperty(c, "setExtraContext"),
      (c) => Reflect.deleteProperty(c, "setSortOrder"),
      (c) => Reflect.deleteProperty(c, "setUnlinkedCollapsed"),
      (c) => Reflect.deleteProperty(c, "updateSearch"),
      (c) => Reflect.deleteProperty(c, "searchComponent"),
      (c) => Reflect.deleteProperty(c.searchComponent, "getValue"),
      (c) => Reflect.deleteProperty(c.searchComponent, "setValue"),
      (c) => Reflect.deleteProperty(c.searchComponent, "inputEl"),
      (c) => Object.assign(c.searchComponent, { inputEl: {} }),
      (c) => Object.assign(c.searchComponent, { inputEl: { win: {} } }),
      (c) => Object.assign(c.searchComponent, { inputEl: { win: { setTimeout: vi.fn() } } }),
    ];
    for (const [index, breakController] of breakers.entries()) {
      const { controller } = fakeController();
      breakController(controller);
      expect(isBacklinksController(controller), `breaker ${index}`).toBe(false);
    }
  });
});

describe("findSearchButton", () => {
  it("finds the button on Obsidian 1.15 and earlier", () => {
    const { controller, button } = fakeController();
    const found = findSearchButton(controller);
    expect(found?.el).toBe(button);
    expect(found?.action).toBeNull();
  });

  it("finds the button among Obsidian 1.16 header actions", () => {
    const { controller, button } = fakeController();
    const action = moveButtonToHeaderActions(controller, button);
    const found = findSearchButton(controller);
    expect(found?.el).toBe(button);
    expect(found?.action).toBe(action);
  });

  it("returns null without a usable button", () => {
    const breakers: Array<(controller: FakeController) => void> = [
      (c) => Reflect.deleteProperty(c, "showSearchButtonEl"),
      (c) => Object.assign(c, { showSearchButtonEl: {} }),
      (c) => Object.assign(c, { showSearchButtonEl: undefined, headerDom: null }),
      (c) => Object.assign(c, { showSearchButtonEl: undefined, headerDom: { actions: { buttons: [] } } }),
      (c) => {
        moveButtonToHeaderActions(c, createDiv());
        c.headerDom?.actions.buttons.clear();
      },
      (c) => {
        Reflect.deleteProperty(c, "showSearchButtonEl");
        c.headerDom = { actions: { buttons: new Map([[{ icon: () => "lucide-search" }, { el: {} }]]) } };
      },
    ];
    for (const [index, breakController] of breakers.entries()) {
      const { controller } = fakeController();
      breakController(controller);
      expect(findSearchButton(controller), `breaker ${index}`).toBeNull();
    }
  });
});

describe("normalizedSortOrder", () => {
  it("keeps known orders", () => {
    for (const order of ["alphabetical", "alphabeticalReverse", "byModifiedTime", "byCreatedTimeReverse"]) {
      expect(normalizedSortOrder(order)).toBe(order);
    }
  });

  it("falls back to alphabetical for unknown and inherited names", () => {
    for (const order of ["", "byName", "toString", "constructor", "__proto__"]) {
      expect(normalizedSortOrder(order)).toBe("alphabetical");
    }
  });
});

describe("Backlinks defaults", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("applies display defaults once per file", () => {
    const { controller } = fakeController("a.md");
    const config = { collapseResults: true, showMoreContext: true, sortOrder: "byModifiedTime", expandUnlinked: true };
    const { rescan, handle } = setup(config, [{ backlink: controller }]);

    expect(controller.setCollapseAll).toHaveBeenCalledExactlyOnceWith(true);
    expect(controller.setExtraContext).toHaveBeenCalledExactlyOnceWith(true);
    expect(controller.setSortOrder).toHaveBeenCalledExactlyOnceWith("byModifiedTime");
    expect(controller.setUnlinkedCollapsed).toHaveBeenCalledExactlyOnceWith(false, false);

    rescan();
    expect(controller.setSortOrder).toHaveBeenCalledOnce();

    controller.file = { path: "b.md" };
    rescan();
    expect(controller.setSortOrder).toHaveBeenCalledTimes(2);
    handle.cleanup();
  });

  it("applies defaults to Obsidian 1.16 Backlinks and marks their search button", () => {
    const { controller, button } = fakeController();
    moveButtonToHeaderActions(controller, button);
    const { handle } = setup({ collapseResults: true, defaultFilter: "-path:Diary" }, [{ backlink: controller }]);

    expect(controller.setCollapseAll).toHaveBeenCalledExactlyOnceWith(true);
    expect(controller.searchQuery).toEqual({ query: "-path:Diary" });
    expect(button.hasClass(INDICATOR)).toBe(true);
    expect(button.querySelector(DOT)).not.toBeNull();
    expect(button.getAttribute("aria-label")).toBe("Show search filter. Default filter set in Micropatches");

    handle.cleanup();
    expect(button.querySelector(DOT)).toBeNull();
    expect(button.hasClass(INDICATOR)).toBe(false);
    expect(button.getAttribute("aria-label")).toBe("Show search filter");
  });

  it("keeps the translated title when Obsidian resolves property access as a translation key", () => {
    const { controller, button } = fakeController();
    const action = moveButtonToHeaderActions(controller, button);
    action.title = new Proxy(() => "Suchfilter anzeigen", {
      get: (_target, key) => () => `plugins.backlinks.label-show-search.${String(key)}`,
    });
    const { handle } = setup({ defaultFilter: "-path:Diary" }, [{ backlink: controller }]);

    controller.setExtraContext(true);
    expect(button.getAttribute("aria-label")).toBe("Suchfilter anzeigen. Default filter set in Micropatches");
    handle.cleanup();
  });

  it("keeps the status and the dot when the Obsidian 1.16 header redraws", () => {
    const { controller, search, button } = fakeController();
    const action = moveButtonToHeaderActions(controller, button);
    const originalTitle = action.title;
    const { handle } = setup({ defaultFilter: "-path:Diary" }, [{ backlink: controller }]);

    controller.setExtraContext(true);
    expect(button.getAttribute("aria-label")).toBe("Show search filter. Default filter set in Micropatches");
    expect(button.querySelector(DOT)).not.toBeNull();

    typeQuery(search, "tag:#idea");
    controller.setExtraContext(false);
    expect(button.getAttribute("aria-label")).toBe("Show search filter. Default filter overridden");

    handle.cleanup();
    expect(action.title).toBe(originalTitle);
    controller.setExtraContext(true);
    expect(button.getAttribute("aria-label")).toBe("Show search filter");
  });

  it("collapses a result list again on the next file after it was expanded on its own", () => {
    const { controller } = fakeController("a.md");
    const { handle } = setup({ collapseResults: true }, [{ backlink: controller }]);
    expect(controller.backlinkDom.collapseAll).toBe(true);

    // Mod+clicking a result's fold arrow expands its whole list, leaving the section's flag on.
    controller.backlinkDom.setCollapseAll(false);
    controller.file = { path: "b.md" };
    controller.update();
    expect(controller.collapseAll).toBe(true);
    expect(controller.backlinkDom.collapseAll).toBe(true);
    expect(controller.unlinkedDom.setCollapseAll).toHaveBeenCalledOnce();
    handle.cleanup();
  });

  it("brings every result list to a changed Collapse results setting", () => {
    const { controller } = fakeController();
    const { handle, configure } = setup({}, [{ backlink: controller }]);

    // The view's own Collapse results button sets the section's flag, then Mod+clicking a result's fold arrow
    // expands only its list. The section's flag already matches the new setting.
    controller.setCollapseAll(true);
    controller.backlinkDom.setCollapseAll(false);
    configure("collapseResults", true);
    expect(controller.backlinkDom.collapseAll).toBe(true);
    expect(controller.unlinkedDom.collapseAll).toBe(true);
    handle.cleanup();
  });

  it("applies a new file's defaults before Obsidian searches it", () => {
    const { controller, nativeUpdate } = fakeController("a.md");
    const { handle, rescan } = setup({}, [{ backlink: controller }]);
    controller.setUnlinkedCollapsed.mockClear();

    // Obsidian sets the file, then starts its searches in update().
    controller.file = { path: "b.md" };
    controller.update();
    expect(controller.setUnlinkedCollapsed).toHaveBeenCalledExactlyOnceWith(true, false);
    expect(controller.setUnlinkedCollapsed).toHaveBeenCalledBefore(nativeUpdate);
    expect(nativeUpdate).toHaveBeenCalledOnce();

    rescan();
    expect(controller.setUnlinkedCollapsed).toHaveBeenCalledOnce();
    handle.cleanup();
  });

  it("applies defaults when no search button can be found", () => {
    const { controller, native } = fakeController();
    Reflect.deleteProperty(controller, "showSearchButtonEl");
    const config = { collapseResults: true, defaultFilter: "-path:Diary" };
    const { handle, configure } = setup(config, [{ backlink: controller }]);

    expect(controller.setCollapseAll).toHaveBeenCalledExactlyOnceWith(true);
    expect(controller.searchQuery).toEqual({ query: "-path:Diary" });
    configure("collapseResults", false);
    expect(controller.setCollapseAll).toHaveBeenLastCalledWith(false);

    handle.cleanup();
    expect(controller.updateSearch).toBe(native);
  });

  it("falls back to defaults for malformed settings", () => {
    const { controller, button } = fakeController();
    const config = { collapseResults: "yes", showMoreContext: 1, sortOrder: "byName", expandUnlinked: null };
    const { handle } = setup({ ...config, defaultFilter: 42 }, [{ backlinks: controller }]);

    expect(controller.setCollapseAll).toHaveBeenCalledWith(false);
    expect(controller.setExtraContext).toHaveBeenCalledWith(false);
    expect(controller.setSortOrder).toHaveBeenCalledWith("alphabetical");
    expect(controller.setUnlinkedCollapsed).toHaveBeenCalledWith(true, false);
    expect(controller.searchQuery).toEqual({ query: "" });
    expect(button.hasClass(INDICATOR)).toBe(false);
    handle.cleanup();
  });

  it("applies the trimmed default filter while the field is empty, without showing it", () => {
    const { controller, search } = fakeController();
    const { handle } = setup({ defaultFilter: "  -path:Diary  " }, [{ backlink: controller }]);

    expect(controller.searchQuery).toEqual({ query: "-path:Diary" });
    expect(search.getValue()).toBe("");

    // Obsidian re-runs its own search, e.g. when results refresh.
    controller.searchQuery = null;
    controller.updateSearch();
    expect(controller.searchQuery).toEqual({ query: "-path:Diary" });
    handle.cleanup();
  });

  it("lets a typed query win after a pause, and restores the default when cleared", () => {
    const { controller, search } = fakeController();
    const { handle } = setup({ defaultFilter: "-path:Diary" }, [{ backlink: controller }]);

    typeQuery(search, "tag:#idea");
    vi.advanceTimersByTime(299);
    expect(controller.searchQuery).toEqual({ query: "-path:Diary" });
    vi.advanceTimersByTime(1);
    expect(controller.searchQuery).toEqual({ query: "tag:#idea" });

    typeQuery(search, "");
    vi.advanceTimersByTime(300);
    expect(controller.searchQuery).toEqual({ query: "-path:Diary" });
    expect(search.getValue()).toBe("");
    handle.cleanup();
  });

  it("warns once about an invalid default filter and leaves no hidden filter", () => {
    const notice = vi.spyOn(Notice.prototype, "constructor__");
    const { controller, search } = fakeController();
    const { handle } = setup({ defaultFilter: INVALID }, [{ backlink: controller }]);

    expect(controller.searchQuery).toEqual({ query: "" });
    expect(search.getValue()).toBe("");
    controller.updateSearch();
    expect(notice).toHaveBeenCalledOnce();
    expect(notice.mock.calls[0]?.[0]).toBe("Micropatches: the default backlinks filter is invalid.");
    handle.cleanup();
  });

  it("marks the search button while a default filter is set", () => {
    const { controller, search, button } = fakeController();
    const { handle } = setup({ defaultFilter: "-path:Diary" }, [{ backlink: controller }]);
    const dot = button.querySelector<HTMLElement>(DOT);

    expect(button.hasClass(INDICATOR)).toBe(true);
    expect(button.hasClass(OVERRIDDEN)).toBe(false);
    expect(dot?.style.display).toBe("");
    expect(button.getAttribute("aria-label")).toBe("Show search filter. Default filter set in Micropatches");

    typeQuery(search, "tag:#idea");
    expect(button.hasClass(OVERRIDDEN)).toBe(true);
    expect(button.getAttribute("aria-label")).toBe("Show search filter. Default filter overridden");
    handle.cleanup();
  });

  it("leaves the search button plain without a default filter", () => {
    const { controller, button } = fakeController();
    const { handle } = setup({}, [{ backlink: controller }]);

    expect(button.hasClass(INDICATOR)).toBe(false);
    expect(button.querySelector<HTMLElement>(DOT)?.style.display).toBe("none");
    expect(button.getAttribute("aria-label")).toBe("Show search filter");
    handle.cleanup();
  });

  it("keeps one period between the original tooltip and the status", () => {
    for (const tooltip of ["Show search filter", "Show search filter.", "Show search filter . ", null]) {
      const { controller, button } = fakeController("a.md", tooltip);
      const { handle } = setup({ defaultFilter: "-path:Diary" }, [{ backlink: controller }]);

      expect(button.getAttribute("aria-label")).toBe("Show search filter. Default filter set in Micropatches");
      handle.cleanup();
      expect(button.getAttribute("aria-label")).toBe(tooltip ?? "Show search filter");
    }
  });

  it("applies changed settings to open Backlinks", () => {
    const { controller, button } = fakeController();
    const { handle, configure } = setup({}, [{ backlink: controller }]);

    configure("sortOrder", "byCreatedTime");
    expect(controller.setSortOrder).toHaveBeenLastCalledWith("byCreatedTime");

    configure("defaultFilter", "-path:Diary");
    expect(button.hasClass(INDICATOR)).toBe(true);
    expect(controller.searchQuery).toEqual({ query: "" });
    vi.advanceTimersByTime(300);
    expect(controller.searchQuery).toEqual({ query: "-path:Diary" });
    handle.cleanup();
  });

  it("restores own handlers, clears the hidden filter and removes the dot when disabled", () => {
    const { controller, native, nativeUpdate, search, button } = fakeController();
    const change = vi.fn();
    search.changeCallback = change;
    const { setEnabled } = setup({ defaultFilter: "-path:Diary" }, [{ backlink: controller }]);
    expect(controller.updateSearch).not.toBe(native);
    expect(controller.update).not.toBe(nativeUpdate);

    setEnabled(false);
    expect(controller.updateSearch).toBe(native);
    expect(controller.update).toBe(nativeUpdate);
    expect(search.changeCallback).toBe(change);
    expect(controller.searchQuery).toEqual({ query: "" });
    expect(button.querySelector(DOT)).toBeNull();
    expect(button.hasClass(INDICATOR)).toBe(false);
    expect(button.getAttribute("aria-label")).toBe("Show search filter");
  });

  it("runs a query still waiting for its pause when disabled", () => {
    const { controller, search } = fakeController();
    const { setEnabled } = setup({}, [{ backlink: controller }]);

    typeQuery(search, "tag:#idea");
    setEnabled(false);
    expect(controller.searchQuery).toEqual({ query: "tag:#idea" });
  });

  it("removes its own properties from controllers whose handlers are inherited", () => {
    const { controller, native, nativeUpdate, search } = fakeController();
    Reflect.deleteProperty(controller, "updateSearch");
    Reflect.deleteProperty(controller, "update");
    Object.setPrototypeOf(controller, { updateSearch: native, update: nativeUpdate });
    const { handle } = setup({}, [{ backlink: controller }]);
    expect(hasOwn(controller, "updateSearch")).toBe(true);
    expect(hasOwn(controller, "update")).toBe(true);
    expect(hasOwn(search, "changeCallback")).toBe(true);

    handle.cleanup();
    expect(hasOwn(controller, "updateSearch")).toBe(false);
    expect(controller.updateSearch).toBe(native);
    expect(hasOwn(controller, "update")).toBe(false);
    expect(controller.update).toBe(nativeUpdate);
    expect(hasOwn(search, "changeCallback")).toBe(false);
  });

  it("lets go of Backlinks that leave the workspace without searching them again", () => {
    const { controller, native } = fakeController();
    const views: LeafView[] = [{ backlink: controller }];
    const { handle, rescan } = setup({ defaultFilter: "-path:Diary" }, views);
    native.mockClear();

    views.length = 0;
    rescan();
    expect(native).not.toHaveBeenCalled();
    expect(controller.updateSearch).toBe(native);
    handle.cleanup();
  });

  it("applies defaults once and releases the indicator when the header action is frozen", () => {
    const { controller, native, button } = fakeController();
    Object.freeze(moveButtonToHeaderActions(controller, button));
    const { handle, rescan } = setup({ collapseResults: true, defaultFilter: "-path:Diary" }, [
      { backlink: controller },
    ]);

    rescan();
    expect(controller.setCollapseAll).toHaveBeenCalledExactlyOnceWith(true);
    expect(controller.searchQuery).toEqual({ query: "-path:Diary" });
    expect(button.querySelectorAll(DOT)).toHaveLength(1);
    handle.cleanup();
    expect(button.querySelector(DOT)).toBeNull();
    expect(controller.updateSearch).toBe(native);
  });

  it("cancels the pending search in its original window when a pane moves and closes", () => {
    const { controller, search, button, native } = fakeController();
    const views: LeafView[] = [{ backlink: controller }];
    const { handle, rescan } = setup({ defaultFilter: "-path:Diary" }, views);
    typeQuery(search, "tag:#idea");
    native.mockClear();

    // A window can only cancel its own timers.
    const popout = { setTimeout: vi.fn(), clearTimeout: vi.fn() };
    Object.defineProperty(search.inputEl, "win", { value: popout });
    views.length = 0;
    rescan();
    vi.advanceTimersByTime(300);

    expect(popout.clearTimeout).not.toHaveBeenCalled();
    expect(native).not.toHaveBeenCalled();
    expect(button.hasClass(INDICATOR)).toBe(false);
    handle.cleanup();
  });

  it("finds Backlinks in document added without a workspace event", async () => {
    const markdownView = MarkdownView.create2__(WorkspaceLeaf.create2__(App.createConfigured__()));
    const root = markdownView.containerEl.createDiv("embedded-backlinks");
    // The mock throws on reading a property it does not define.
    const view: LeafView = Object.assign(markdownView, { backlink: undefined, backlinks: undefined });
    const { handle, rescan, iterate } = setup({}, [view]);
    const { controller } = fakeController();

    view.backlinks = controller;
    root.createDiv();
    await Promise.resolve(); // MutationObserver callbacks run as a microtask.
    vi.advanceTimersByTime(0);
    expect(controller.setSortOrder).toHaveBeenCalledOnce();

    // Once the root leaves the note, its changes no longer trigger scans.
    root.detach();
    rescan();
    const scans = iterate.mock.calls.length;
    root.createDiv();
    await Promise.resolve();
    vi.advanceTimersByTime(0);
    expect(iterate).toHaveBeenCalledTimes(scans);
    handle.cleanup();
  });

  it("looks for Backlinks in document only in Markdown views", async () => {
    const containerEl = createDiv();
    const root = containerEl.createDiv("embedded-backlinks");
    const { handle, iterate } = setup({}, [{ containerEl }]);
    const scans = iterate.mock.calls.length;

    // Changes to an observed root would trigger a scan.
    root.createDiv();
    await Promise.resolve(); // MutationObserver callbacks run as a microtask.
    vi.advanceTimersByTime(0);
    expect(iterate).toHaveBeenCalledTimes(scans);
    handle.cleanup();
  });
});
