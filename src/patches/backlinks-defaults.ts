import { MarkdownView, Notice, setTooltip, type Plugin, type SearchComponent, type SettingGroupItem } from "obsidian";
import type { Patch, PatchContext, PatchHandle } from "../patch";

const INDICATOR_CLASS = "micropatches-backlinks-default-filter";
const INDICATOR_DOT_CLASS = "micropatches-backlinks-default-filter-dot";
const OVERRIDDEN_CLASS = "is-overridden";
const SEARCH_ICON = "lucide-search";

const SORT_OPTIONS = {
  alphabetical: "File name (A to Z)",
  alphabeticalReverse: "File name (Z to A)",
  byModifiedTime: "Modified time (new to old)",
  byModifiedTimeReverse: "Modified time (old to new)",
  byCreatedTime: "Created time (new to old)",
  byCreatedTimeReverse: "Created time (old to new)",
} as const;

type SortOrder = keyof typeof SORT_OPTIONS;

interface Config {
  collapseResults: boolean;
  showMoreContext: boolean;
  sortOrder: SortOrder;
  expandUnlinked: boolean;
  defaultFilter: string;
}

const DEFAULT_CONFIG: Config = {
  collapseResults: false,
  showMoreContext: false,
  sortOrder: "alphabetical",
  expandUnlinked: false,
  defaultFilter: "",
};

interface SearchComponentInternal extends SearchComponent {
  changeCallback: ((value: string) => unknown) | undefined;
}

interface BacklinksController {
  file?: { path?: string } | null;
  collapseAll: boolean;
  extraContext: boolean;
  sortOrder: string;
  unlinkedCollapsed: boolean;
  searchQuery?: { query?: string } | null;
  /** Obsidian 1.15 and earlier. */
  showSearchButtonEl?: unknown;
  /** Obsidian 1.16 and later keep header buttons in a map keyed by their action. */
  headerDom?: { actions?: { buttons?: unknown } } | null;
  searchComponent: SearchComponentInternal;
  /** The linked and unlinked mentions result lists. */
  backlinkDom?: unknown;
  unlinkedDom?: unknown;
  setCollapseAll(value: boolean): void;
  setExtraContext(value: boolean): void;
  setSortOrder(value: string): void;
  setUnlinkedCollapsed(value: boolean, animate: boolean): void | Promise<void>;
  updateSearch: () => void;
  /** Starts the searches for the controller's current file. */
  update?: () => void;
}

interface ResultList {
  collapseAll: boolean;
  setCollapseAll(value: boolean): void;
}

interface LeafViewWithBacklinks {
  backlink?: unknown;
  backlinks?: unknown;
}

interface HeaderAction {
  icon?: () => string;
  title?: () => string;
}

interface HeaderButton {
  el?: unknown;
}

interface SearchButton {
  el: HTMLElement;
  /** Obsidian 1.16 and later: the header action whose title each header redraw applies to the button. */
  action: HeaderAction | null;
}

/** A header action whose title is wrapped so header redraws keep the default filter status. */
interface WrappedTitle {
  action: HeaderAction;
  original: () => string;
  hadOwn: boolean;
  patched: () => string;
}

interface SearchIndicator {
  buttonEl: HTMLElement;
  dotEl: HTMLElement;
  originalTooltip: string;
  title: WrappedTitle | null;
}

const STATUS_TEXT = {
  set: "Default filter set in Micropatches",
  overridden: "Default filter overridden",
} as const;

type FilterStatus = keyof typeof STATUS_TEXT;

interface ManagedController {
  controller: BacklinksController;
  search: SearchComponentInternal;
  originalUpdateSearch: () => void;
  hadOwnUpdateSearch: boolean;
  patchedUpdateSearch: () => void;
  originalUpdate: (() => void) | undefined;
  hadOwnUpdate: boolean;
  patchedUpdate: () => void;
  originalChangeCallback: SearchComponentInternal["changeCallback"];
  hadOwnChangeCallback: boolean;
  patchedChangeCallback: (value: string) => void;
  indicator: SearchIndicator | null;
  cancelSearch: (() => void) | null;
  lastFilePath: string | null | undefined;
  hiddenDefaultActive: boolean;
  invalidFilterNotified: string | null;
}

export function isBacklinksController(value: unknown): value is BacklinksController {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<BacklinksController>;
  const search = candidate.searchComponent as Partial<SearchComponentInternal> | undefined;
  // Not necessarily a DOM node yet, so maybe without a window.
  const win = (search?.inputEl as Partial<HTMLInputElement> | undefined)?.win;
  return (
    typeof candidate.setCollapseAll === "function" &&
    typeof candidate.setExtraContext === "function" &&
    typeof candidate.setSortOrder === "function" &&
    typeof candidate.setUnlinkedCollapsed === "function" &&
    typeof candidate.updateSearch === "function" &&
    typeof search?.getValue === "function" &&
    typeof search.setValue === "function" &&
    typeof win?.setTimeout === "function" &&
    typeof win.clearTimeout === "function"
  );
}

function isResultList(value: unknown): value is ResultList {
  if (typeof value !== "object" || value === null) return false;
  const list = value as Partial<ResultList>;
  return typeof list.collapseAll === "boolean" && typeof list.setCollapseAll === "function";
}

function canHostIndicator(value: unknown): value is HTMLElement {
  if (typeof value !== "object" || value === null) return false;
  const el = value as Partial<HTMLElement>;
  return (
    typeof el.toggleClass === "function" &&
    typeof el.createSpan === "function" &&
    typeof el.getAttribute === "function" &&
    typeof el.removeClass === "function"
  );
}

/**
 * Finds the "Show search filter" button that carries the default filter
 * indicator. The indicator is optional: without the button, display defaults
 * and the default filter still apply. On Obsidian 1.16 the button is the header
 * action whose icon is `lucide-search`, which, unlike its title, is not
 * translated.
 */
export function findSearchButton(
  controller: Pick<BacklinksController, "showSearchButtonEl" | "headerDom">,
): SearchButton | null {
  if (canHostIndicator(controller.showSearchButtonEl)) return { el: controller.showSearchButtonEl, action: null };
  const buttons = controller.headerDom?.actions?.buttons;
  if (!(buttons instanceof Map)) return null;
  for (const [key, button] of buttons as Map<unknown, unknown>) {
    const action = key as HeaderAction | null;
    const el = (button as HeaderButton | null)?.el;
    if (typeof action?.icon === "function" && action.icon() === SEARCH_ICON && canHostIndicator(el)) {
      return { el, action };
    }
  }
  return null;
}

export function normalizedSortOrder(value: string): SortOrder {
  return Object.prototype.hasOwnProperty.call(SORT_OPTIONS, value) ? (value as SortOrder) : DEFAULT_CONFIG.sortOrder;
}

function controllerFilePath(controller: BacklinksController): string | null {
  return controller.file?.path ?? null;
}

/**
 * Brings both result lists to the Collapse results setting. The section's
 * setCollapseAll skips them when its own flag already matches, but
 * Mod+clicking a result's fold arrow changes only that list's flag.
 */
function setResultListsCollapsed(controller: BacklinksController, collapsed: boolean): void {
  for (const list of [controller.backlinkDom, controller.unlinkedDom]) {
    if (isResultList(list) && list.collapseAll !== collapsed) list.setCollapseAll(collapsed);
  }
}

/**
 * Sets the initial navigation state of Obsidian's Backlinks controller. The
 * controller's own methods update linked and unlinked result DOMs together;
 * the top-level Unlinked mentions section has a separate collapsed state.
 *
 * The Backlinks controller is an undocumented Obsidian API. Keep all access
 * structurally guarded and local to this file so an upstream change fails
 * closed instead of breaking unrelated views.
 */
export const backlinksDefaults: Patch = {
  id: "backlinks-defaults",
  name: "Backlinks defaults",
  description: "Sets consistent default display and filter behavior for linked and unlinked mentions.",

  register(plugin: Plugin, ctx: PatchContext): PatchHandle {
    const managed = new Map<BacklinksController, ManagedController>();
    const observers = new Map<HTMLElement, MutationObserver>();
    let pendingScan: number | null = null;
    let defaultFilterTimer: number | null = null;
    let disposed = false;
    let internalErrorReported = false;

    const getConfig = (): Config => {
      const collapseResults = ctx.getConfig<unknown>("collapseResults", DEFAULT_CONFIG.collapseResults);
      const showMoreContext = ctx.getConfig<unknown>("showMoreContext", DEFAULT_CONFIG.showMoreContext);
      const configuredSortOrder = ctx.getConfig<unknown>("sortOrder", DEFAULT_CONFIG.sortOrder);
      const expandUnlinked = ctx.getConfig<unknown>("expandUnlinked", DEFAULT_CONFIG.expandUnlinked);
      const defaultFilter = ctx.getConfig<unknown>("defaultFilter", DEFAULT_CONFIG.defaultFilter);
      return {
        collapseResults: typeof collapseResults === "boolean" ? collapseResults : DEFAULT_CONFIG.collapseResults,
        showMoreContext: typeof showMoreContext === "boolean" ? showMoreContext : DEFAULT_CONFIG.showMoreContext,
        sortOrder:
          typeof configuredSortOrder === "string" ? normalizedSortOrder(configuredSortOrder) : DEFAULT_CONFIG.sortOrder,
        expandUnlinked: typeof expandUnlinked === "boolean" ? expandUnlinked : DEFAULT_CONFIG.expandUnlinked,
        defaultFilter: typeof defaultFilter === "string" ? defaultFilter.trim() : DEFAULT_CONFIG.defaultFilter,
      };
    };

    const reportInternalError = (operation: string, error: unknown): void => {
      if (disposed || internalErrorReported) return;
      internalErrorReported = true;
      console.error(`Micropatches (backlinks-defaults): ${operation} failed`, error);
    };

    /** The default filter's status on a Backlinks view, or null when no default filter is set. */
    const filterStatus = (record: ManagedController): FilterStatus | null => {
      if (getConfig().defaultFilter.length === 0) return null;
      return record.search.getValue().length > 0 ? "overridden" : "set";
    };

    const tooltipWithStatus = (base: string, status: FilterStatus | null): string => {
      if (status === null) return base;
      // Trailing periods and spaces go; a loop, as /[.\s]+$/ backtracks.
      let end = base.length;
      while (end > 0 && /[.\s]/u.test(base.charAt(end - 1))) end--;
      return `${base.slice(0, end)}. ${STATUS_TEXT[status]}`;
    };

    const updateIndicator = (record: ManagedController): void => {
      if (record.indicator === null) return;
      const { buttonEl, dotEl, originalTooltip } = record.indicator;
      const status = filterStatus(record);
      buttonEl.toggleClass(INDICATOR_CLASS, status !== null);
      buttonEl.toggleClass(OVERRIDDEN_CLASS, status === "overridden");
      dotEl.toggle(status !== null);
      setTooltip(buttonEl, tooltipWithStatus(originalTooltip, status));
    };

    const clearSearchTimer = (record: ManagedController): void => {
      record.cancelSearch?.();
      record.cancelSearch = null;
    };

    const runNativeSearch = (record: ManagedController): void => {
      record.originalUpdateSearch.call(record.controller);
    };

    const runEffectiveSearch = (record: ManagedController): void => {
      clearSearchTimer(record);
      const visibleQuery = record.search.getValue();
      const defaultFilter = ctx.isEnabled() ? getConfig().defaultFilter : "";
      const effectiveQuery = visibleQuery !== "" ? visibleQuery : defaultFilter;

      if (visibleQuery !== "" || defaultFilter === "") {
        runNativeSearch(record);
        record.hiddenDefaultActive = false;
        record.invalidFilterNotified = null;
        updateIndicator(record);
        return;
      }

      // Obsidian's parser reads directly from SearchComponent. Let the native
      // controller parse and apply the default synchronously, then blank only
      // the visible input without dispatching another input event.
      record.search.setValue(effectiveQuery);
      runNativeSearch(record);
      const applied = record.controller.searchQuery?.query === effectiveQuery;

      if (!applied) {
        // Never leave a stale hidden filter behind when a configured query is
        // invalid. The native parser may also show its own syntax error.
        record.search.setValue("");
        runNativeSearch(record);
        if (record.invalidFilterNotified !== effectiveQuery) {
          record.invalidFilterNotified = effectiveQuery;
          new Notice("Micropatches: the default backlinks filter is invalid.");
        }
      } else {
        record.invalidFilterNotified = null;
      }

      record.search.setValue("");
      record.hiddenDefaultActive = applied;
      updateIndicator(record);
    };

    const setUnlinkedExpanded = (controller: BacklinksController, expanded: boolean): void => {
      try {
        const result = controller.setUnlinkedCollapsed(!expanded, false);
        void Promise.resolve(result).catch((error: unknown) => {
          reportInternalError("setting the Unlinked mentions section", error);
        });
      } catch (error) {
        reportInternalError("setting the Unlinked mentions section", error);
      }
    };

    const applyDisplayDefaults = (controller: BacklinksController): void => {
      const config = getConfig();
      controller.setCollapseAll(config.collapseResults);
      setResultListsCollapsed(controller, config.collapseResults);
      controller.setExtraContext(config.showMoreContext);
      controller.setSortOrder(config.sortOrder);
      setUnlinkedExpanded(controller, config.expandUnlinked);
    };

    /** Applies display defaults once per file. Returns whether the file changed. */
    const applyFileDefaults = (record: ManagedController): boolean => {
      const filePath = controllerFilePath(record.controller);
      if (record.lastFilePath === filePath) return false;
      record.lastFilePath = filePath;
      applyDisplayDefaults(record.controller);
      return true;
    };

    /**
     * Restores Obsidian's own handlers and title, removes the indicator and
     * forgets the controller, without running a search.
     */
    const release = (record: ManagedController): void => {
      clearSearchTimer(record);
      if (record.controller.updateSearch === record.patchedUpdateSearch) {
        if (record.hadOwnUpdateSearch) {
          record.controller.updateSearch = record.originalUpdateSearch;
        } else {
          delete (record.controller as unknown as Record<string, unknown>)["updateSearch"];
        }
      }
      if (record.originalUpdate !== undefined && record.controller.update === record.patchedUpdate) {
        if (record.hadOwnUpdate) {
          record.controller.update = record.originalUpdate;
        } else {
          delete record.controller.update;
        }
      }
      if (record.search.changeCallback === record.patchedChangeCallback) {
        if (record.hadOwnChangeCallback) {
          record.search.changeCallback = record.originalChangeCallback;
        } else {
          delete (record.search as unknown as Record<string, unknown>)["changeCallback"];
        }
      }
      if (record.indicator !== null) {
        const { buttonEl, dotEl, originalTooltip, title } = record.indicator;
        if (title !== null && title.action.title === title.patched) {
          if (title.hadOwn) {
            title.action.title = title.original;
          } else {
            delete title.action.title;
          }
        }
        buttonEl.removeClass(INDICATOR_CLASS, OVERRIDDEN_CLASS);
        setTooltip(buttonEl, originalTooltip);
        dotEl.remove();
      }
      managed.delete(record.controller);
    };

    /** Releases a controller that stays on screen, leaving Obsidian's own results in it. */
    const detach = (record: ManagedController): void => {
      // Flush a pending visible query, or clear the hidden default, before
      // restoring Obsidian's own handlers.
      if (record.hiddenDefaultActive || record.search.getValue() !== (record.controller.searchQuery?.query ?? "")) {
        runNativeSearch(record);
      }
      release(record);
    };

    const attach = (controller: BacklinksController): ManagedController => {
      const search = controller.searchComponent;
      const searchButton = findSearchButton(controller);
      let indicator: SearchIndicator | null = null;
      if (searchButton !== null) {
        const { el: buttonEl, action } = searchButton;
        const dotEl = buttonEl.createSpan({ cls: INDICATOR_DOT_CLASS });
        dotEl.setAttribute("aria-hidden", "true");
        // Each Obsidian 1.16 header redraw applies the action's title to the
        // button, so the title carries the status too.
        const originalTitle = action?.title;
        const title: WrappedTitle | null =
          action === null || typeof originalTitle !== "function"
            ? null
            : {
                action,
                original: originalTitle,
                hadOwn: Object.prototype.hasOwnProperty.call(action, "title"),
                patched: (): string => {
                  // Obsidian resolves property access on translated titles, including .call, as a translation key.
                  const base = Reflect.apply(originalTitle, action, []);
                  if (disposed || !ctx.isEnabled() || managed.get(controller) !== record) return base;
                  return tooltipWithStatus(base, filterStatus(record));
                },
              };
        indicator = {
          buttonEl,
          dotEl,
          originalTooltip: buttonEl.getAttribute("aria-label") ?? "Show search filter",
          title,
        };
      }

      const originalUpdateSearch = controller.updateSearch;
      const originalUpdate = controller.update;
      const originalChangeCallback = search.changeCallback;
      const patchedUpdateSearch = (): void => {
        if (disposed || !ctx.isEnabled() || managed.get(controller) !== record) {
          originalUpdateSearch.call(controller);
          return;
        }
        runEffectiveSearch(record);
      };
      // Obsidian starts a new file's searches in update(), so its defaults,
      // such as a collapsed Unlinked mentions section, apply first.
      const patchedUpdate = (): void => {
        if (!disposed && ctx.isEnabled() && managed.get(controller) === record) {
          try {
            applyFileDefaults(record);
          } catch (error) {
            reportInternalError("applying Backlinks defaults", error);
          }
        }
        originalUpdate?.call(controller);
      };
      const patchedChangeCallback = (value: string): void => {
        if (disposed || !ctx.isEnabled() || managed.get(controller) !== record) {
          originalChangeCallback?.call(search, value);
          return;
        }
        clearSearchTimer(record);
        updateIndicator(record);
        const win = search.inputEl.win;
        const timer = win.setTimeout(() => {
          record.cancelSearch = null;
          runEffectiveSearch(record);
        }, 300);
        record.cancelSearch = () => {
          win.clearTimeout(timer);
        };
      };

      const record: ManagedController = {
        controller,
        search,
        originalUpdateSearch,
        hadOwnUpdateSearch: Object.prototype.hasOwnProperty.call(controller, "updateSearch"),
        patchedUpdateSearch,
        originalUpdate,
        hadOwnUpdate: Object.prototype.hasOwnProperty.call(controller, "update"),
        patchedUpdate,
        originalChangeCallback,
        hadOwnChangeCallback: Object.prototype.hasOwnProperty.call(search, "changeCallback"),
        patchedChangeCallback,
        indicator,
        cancelSearch: null,
        lastFilePath: undefined,
        hiddenDefaultActive: false,
        invalidFilterNotified: null,
      };

      controller.updateSearch = patchedUpdateSearch;
      if (typeof originalUpdate === "function") controller.update = patchedUpdate;
      search.changeCallback = patchedChangeCallback;
      if (indicator?.title) Reflect.set(indicator.title.action, "title", indicator.title.patched);
      managed.set(controller, record);
      updateIndicator(record);
      return record;
    };

    const visitController = (value: unknown, seen: Set<BacklinksController>): void => {
      if (!isBacklinksController(value)) return;
      seen.add(value);
      try {
        const record = managed.get(value) ?? attach(value);
        if (applyFileDefaults(record)) runEffectiveSearch(record);
      } catch (error) {
        reportInternalError("attaching to a Backlinks view", error);
      }
    };

    const observeEmbeddedRoot = (root: HTMLElement): void => {
      if (observers.has(root)) return;
      // Obsidian keeps this root when Backlinks in document is hidden, then
      // adds/removes its direct panes without emitting a workspace event.
      const observer = new MutationObserver(queueScan);
      observer.observe(root, { childList: true });
      observers.set(root, observer);
    };

    const scan = (): void => {
      if (disposed || !ctx.isEnabled()) return;

      const seenControllers = new Set<BacklinksController>();
      const seenRoots = new Set<HTMLElement>();

      plugin.app.workspace.iterateAllLeaves((leaf) => {
        // Only Markdown views hold Backlinks in document.
        if (leaf.view instanceof MarkdownView) {
          for (const root of Array.from(leaf.view.containerEl.querySelectorAll<HTMLElement>(".embedded-backlinks"))) {
            seenRoots.add(root);
            observeEmbeddedRoot(root);
          }
        }
        const view = leaf.view as unknown as LeafViewWithBacklinks;
        visitController(view.backlink, seenControllers);
        visitController(view.backlinks, seenControllers);
      });

      // A controller that left the workspace shows nothing, so it needs no
      // search to restore Obsidian's own results.
      for (const record of Array.from(managed.values())) {
        if (!seenControllers.has(record.controller)) release(record);
      }
      for (const [root, observer] of observers) {
        if (seenRoots.has(root)) continue;
        observer.disconnect();
        observers.delete(root);
      }
    };

    function queueScan(): void {
      if (disposed || !ctx.isEnabled() || pendingScan !== null) return;
      pendingScan = window.setTimeout(() => {
        pendingScan = null;
        scan();
      });
    }

    const clearDefaultFilterTimer = (): void => {
      if (defaultFilterTimer === null) return;
      window.clearTimeout(defaultFilterTimer);
      defaultFilterTimer = null;
    };

    const disconnectObservers = (): void => {
      for (const observer of observers.values()) observer.disconnect();
      observers.clear();
    };

    plugin.registerEvent(plugin.app.workspace.on("layout-change", queueScan));
    plugin.registerEvent(plugin.app.workspace.on("active-leaf-change", queueScan));
    plugin.registerEvent(plugin.app.workspace.on("file-open", queueScan));
    plugin.app.workspace.onLayoutReady(queueScan);

    return {
      cleanup: (): void => {
        disposed = true;
        if (pendingScan !== null) window.clearTimeout(pendingScan);
        pendingScan = null;
        clearDefaultFilterTimer();
        disconnectObservers();
        for (const record of Array.from(managed.values())) detach(record);
      },
      onToggle: (enabled: boolean): void => {
        if (enabled) {
          queueScan();
        } else {
          if (pendingScan !== null) window.clearTimeout(pendingScan);
          pendingScan = null;
          clearDefaultFilterTimer();
          disconnectObservers();
          for (const record of Array.from(managed.values())) detach(record);
        }
      },
      onConfigChange: (key: string): void => {
        if (!ctx.isEnabled()) return;
        const config = getConfig();
        if (key === "defaultFilter") {
          for (const record of managed.values()) updateIndicator(record);
          clearDefaultFilterTimer();
          defaultFilterTimer = window.setTimeout(() => {
            defaultFilterTimer = null;
            for (const record of managed.values()) runEffectiveSearch(record);
          }, 300);
          return;
        }

        for (const record of managed.values()) {
          switch (key) {
            case "collapseResults":
              record.controller.setCollapseAll(config.collapseResults);
              setResultListsCollapsed(record.controller, config.collapseResults);
              break;
            case "showMoreContext":
              record.controller.setExtraContext(config.showMoreContext);
              break;
            case "sortOrder":
              record.controller.setSortOrder(config.sortOrder);
              break;
            case "expandUnlinked":
              setUnlinkedExpanded(record.controller, config.expandUnlinked);
              break;
          }
          updateIndicator(record);
        }
      },
    };
  },

  settingDefinitions(_ctx: PatchContext, key: (configKey: string) => string): SettingGroupItem[] {
    return [
      {
        name: "Collapse results",
        desc: "Collapses individual result files in both linked and unlinked mentions when a Backlinks view opens.",
        control: {
          type: "toggle",
          key: key("collapseResults"),
          defaultValue: DEFAULT_CONFIG.collapseResults,
        },
      },
      {
        name: "Show more context",
        desc: "Shows additional context in both linked and unlinked results by default.",
        control: {
          type: "toggle",
          key: key("showMoreContext"),
          defaultValue: DEFAULT_CONFIG.showMoreContext,
        },
      },
      {
        name: "Sort order",
        desc: "Default order for linked and unlinked results.",
        control: {
          type: "dropdown",
          key: key("sortOrder"),
          defaultValue: DEFAULT_CONFIG.sortOrder,
          options: SORT_OPTIONS,
        },
      },
      {
        name: "Expand Unlinked mentions section",
        desc: "Opens the whole Unlinked mentions section by default. This is independent of result files inside it.",
        control: {
          type: "toggle",
          key: key("expandUnlinked"),
          defaultValue: DEFAULT_CONFIG.expandUnlinked,
        },
      },
      {
        name: "Default search filter",
        desc: "Used for linked and unlinked mentions while the search field is empty. The default remains hidden in the field.",
        control: {
          type: "text",
          key: key("defaultFilter"),
          defaultValue: DEFAULT_CONFIG.defaultFilter,
          placeholder: "For example, -path:Diary",
        },
      },
    ];
  },
};
