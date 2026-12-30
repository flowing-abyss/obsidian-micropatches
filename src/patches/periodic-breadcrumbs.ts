import {
  type App,
  type EventRef,
  MarkdownView,
  type moment,
  Notice,
  type Plugin,
  type TAbstractFile,
  TFile,
  type WorkspaceLeaf,
} from "obsidian";
import type { Patch, PatchContext, PatchHandle } from "../patch";

type Granularity = "day" | "week" | "month" | "quarter" | "year";
type Direction = "backwards" | "forwards";
// obsidian.d.ts imports moment as a namespace, so the callable is on `default`.
type PeriodDate = ReturnType<(typeof moment)["default"]>;

interface PeriodicNoteMetadata {
  calendarSet: string;
  filePath: string;
  date: PeriodDate;
  granularity: Granularity;
}

interface PeriodicNoteConfig {
  enabled?: boolean;
  folder?: string;
  format?: string;
}

type PeriodicCalendarSet = { id: string } & Partial<Record<Granularity, PeriodicNoteConfig>>;

interface PeriodicNotesCache {
  cachedFiles: Map<string, Map<string, PeriodicNoteMetadata>>;
  find(filePath: string, calendarSet?: string): PeriodicNoteMetadata | null;
}

interface PeriodicNotesApi {
  findInCache(filePath: string): PeriodicNoteMetadata | null;
  getPeriodicNote(granularity: Granularity, date: PeriodDate): TFile | null;
  createPeriodicNote(granularity: Granularity, date: PeriodDate): Promise<TFile>;
  cache: PeriodicNotesCache;
  calendarSetManager: {
    getActiveId?(): string;
    getActiveSet?(): string | PeriodicCalendarSet;
    getCalendarSets(): PeriodicCalendarSet[];
  };
}

interface AppWithCommunityPlugins extends App {
  plugins?: {
    getPlugin(id: string): unknown;
    on?(name: "changed", callback: () => void): EventRef;
  };
}

interface CustomWorkspaceEvents {
  on(name: "periodic-notes:resolve", callback: (granularity: Granularity, file: TFile) => void): EventRef;
  on(name: "periodic-notes:settings-updated", callback: () => void): EventRef;
}

const HOST_CLASS = "micropatches-periodic-breadcrumbs";
const BUTTON_CLASS = "micropatches-periodic-breadcrumb";
const PREVIOUS_CLASS = "is-previous";
const NEXT_CLASS = "is-next";
const CREATE_CLASS = "is-create";
const STATE_ATTRIBUTE = "data-micropatches-periodic-breadcrumbs-state";

const DEFAULT_FORMATS: Record<Granularity, string> = {
  day: "YYYY-MM-DD",
  week: "gggg-[W]ww",
  month: "YYYY-MM",
  quarter: "YYYY-[Q]Q",
  year: "YYYY",
};

const PERIOD_NAMES: Record<Granularity, string> = {
  day: "daily",
  week: "weekly",
  month: "monthly",
  quarter: "quarterly",
  year: "yearly",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function getPeriodicNotesApi(app: App): PeriodicNotesApi | null {
  const registry = (app as AppWithCommunityPlugins).plugins;
  const candidate = registry?.getPlugin("periodic-notes");
  if (!isRecord(candidate)) return null;
  const calendarSetManager = candidate["calendarSetManager"];
  const cache = candidate["cache"];
  if (
    typeof candidate["findInCache"] !== "function" ||
    typeof candidate["getPeriodicNote"] !== "function" ||
    typeof candidate["createPeriodicNote"] !== "function" ||
    !isRecord(cache) ||
    typeof cache["find"] !== "function" ||
    !(cache["cachedFiles"] instanceof Map) ||
    !isRecord(calendarSetManager) ||
    (typeof calendarSetManager["getActiveId"] !== "function" &&
      typeof calendarSetManager["getActiveSet"] !== "function") ||
    typeof calendarSetManager["getCalendarSets"] !== "function"
  ) {
    return null;
  }
  return candidate as unknown as PeriodicNotesApi;
}

function shiftedDate(metadata: PeriodicNoteMetadata, amount: -1 | 1): PeriodDate {
  return metadata.date.clone().add(amount, metadata.granularity).startOf(metadata.granularity);
}

export function basename(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return name.endsWith(".md") ? name.slice(0, -3) : name;
}

function configForMetadata(api: PeriodicNotesApi, metadata: PeriodicNoteMetadata): PeriodicNoteConfig | null {
  const calendarSet = api.calendarSetManager.getCalendarSets().find(({ id }) => id === metadata.calendarSet);
  return calendarSet?.[metadata.granularity] ?? null;
}

// A loop, as /\/+$/ backtracks.
export function trimSlashes(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === "/") start++;
  while (end > start && text[end - 1] === "/") end--;
  return text.slice(start, end);
}

export function isInConfiguredFolder(filePath: string, configuredFolder: string): boolean {
  const folder = trimSlashes(configuredFolder);
  if (folder === "") return true;
  const separator = filePath.lastIndexOf("/");
  const fileFolder = separator === -1 ? "" : filePath.slice(0, separator);
  return fileFolder === folder || fileFolder.startsWith(`${folder}/`);
}

function isConfiguredMetadata(api: PeriodicNotesApi, metadata: PeriodicNoteMetadata): boolean {
  const config = configForMetadata(api, metadata);
  return config?.enabled === true && isInConfiguredFolder(metadata.filePath, config.folder ?? "");
}

function activeCalendarSetId(api: PeriodicNotesApi): string | null {
  const manager = api.calendarSetManager;
  if (manager.getActiveId !== undefined) return manager.getActiveId();
  const activeSet = manager.getActiveSet?.();
  return typeof activeSet === "string" ? activeSet : (activeSet?.id ?? null);
}

export function findAllConfiguredMetadata(api: PeriodicNotesApi, filePath: string): PeriodicNoteMetadata[] {
  const calendarSets = api.calendarSetManager.getCalendarSets();
  const activeSet = activeCalendarSetId(api);
  const orderedSets = [
    ...calendarSets.filter(({ id }) => id === activeSet),
    ...calendarSets.filter(({ id }) => id !== activeSet),
  ];
  return orderedSets.flatMap(({ id }) => {
    const metadata = api.cache.find(filePath, id);
    return metadata !== null && isConfiguredMetadata(api, metadata) ? [metadata] : [];
  });
}

function findConfiguredMetadata(api: PeriodicNotesApi, filePath: string): PeriodicNoteMetadata | null {
  return findAllConfiguredMetadata(api, filePath)[0] ?? null;
}

export function labelForDate(api: PeriodicNotesApi, metadata: PeriodicNoteMetadata, date: PeriodDate): string {
  const configured = configForMetadata(api, metadata)?.format;
  const format =
    typeof configured === "string" && configured !== "" ? configured : DEFAULT_FORMATS[metadata.granularity];
  return basename(date.format(format));
}

function periodKey(note: PeriodicNoteMetadata): string {
  return [note.filePath, note.calendarSet, note.granularity, note.date.valueOf()].join("\n");
}

function periodName(metadata: PeriodicNoteMetadata): string {
  return PERIOD_NAMES[metadata.granularity];
}

function removeControls(view: MarkdownView): void {
  const container = view.containerEl.querySelector<HTMLElement>(".view-header-title-container");
  if (container === null) return;
  for (const button of Array.from(container.querySelectorAll<HTMLElement>(`.${BUTTON_CLASS}`))) button.remove();
  container.classList.remove(HOST_CLASS);
  container.removeAttribute(STATE_ATTRIBUTE);
}

function makeButton(
  container: HTMLElement,
  label: string,
  className: string,
  ariaLabel: string,
  disabled: boolean,
  onClick: () => void,
): HTMLButtonElement {
  const button = container.createEl("button", {
    cls: `${BUTTON_CLASS} ${className}`,
    text: label,
    attr: { type: "button", "aria-label": ariaLabel },
  });
  button.disabled = disabled;
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    onClick();
  });
  return button;
}

export const periodicBreadcrumbs: Patch = {
  id: "periodic-breadcrumbs",
  name: "Periodic note breadcrumbs",
  description:
    "Adds the previous and next existing period to a periodic note's breadcrumb. At the newest note, the muted next period creates it. Requires Periodic Notes 1.0.0 or newer.",

  register(plugin: Plugin, ctx: PatchContext): PatchHandle {
    interface NavigationState {
      expectedPath: string;
      generation: number;
      tail: Promise<void>;
    }

    const navigation = new WeakMap<WorkspaceLeaf, NavigationState>();
    const configuredIndexes = new Map<string, PeriodicNoteMetadata[]>();
    const pendingLeaves = new Set<WorkspaceLeaf>();
    let refreshFrame: number | null = null;
    let refreshAllPending = false;
    let navigationGeneration = 0;
    let disposed = false;

    const isCurrentNavigation = (leaf: WorkspaceLeaf, state: NavigationState): boolean =>
      !disposed && ctx.isEnabled() && state.generation === navigationGeneration && navigation.get(leaf) === state;

    const findExistingAdjacent = (
      api: PeriodicNotesApi,
      current: PeriodicNoteMetadata,
      direction: Direction,
    ): PeriodicNoteMetadata | null => {
      const key = `${current.calendarSet}\n${current.granularity}`;
      let notes = configuredIndexes.get(key);
      if (notes === undefined) {
        const cachedFiles = api.cache.cachedFiles.get(current.calendarSet);
        notes = Array.from(cachedFiles?.values() ?? [])
          .filter(
            (metadata) =>
              metadata.granularity === current.granularity &&
              isConfiguredMetadata(api, metadata) &&
              plugin.app.vault.getFileByPath(metadata.filePath) !== null,
          )
          .sort((left, right) => {
            const byDate = left.date.valueOf() - right.date.valueOf();
            if (byDate !== 0 && !Number.isNaN(byDate)) return byDate;
            return left.filePath.localeCompare(right.filePath);
          });
        configuredIndexes.set(key, notes);
      }
      const currentIndex = notes.findIndex(({ filePath }) => filePath === current.filePath);
      if (currentIndex === -1) return null;
      return notes[currentIndex + (direction === "forwards" ? 1 : -1)] ?? null;
    };

    const navigate = async (
      leaf: WorkspaceLeaf,
      state: NavigationState,
      direction: Direction,
      createFrom?: string,
    ): Promise<void> => {
      if (!isCurrentNavigation(leaf, state)) return;
      const api = getPeriodicNotesApi(plugin.app);
      const view = leaf.view;
      if (api === null || !(view instanceof MarkdownView) || view.file?.path !== state.expectedPath) {
        navigation.delete(leaf);
        return;
      }

      const current = findConfiguredMetadata(api, view.file.path);
      if (current === null) {
        navigation.delete(leaf);
        return;
      }

      // A stale Create must not act on a different file, calendar or period.
      if (createFrom !== undefined && createFrom !== periodKey(current)) return;
      const adjacent = findExistingAdjacent(api, current, direction);
      let target: TFile | null = adjacent === null ? null : plugin.app.vault.getFileByPath(adjacent.filePath);

      // An Open button must never turn into Create between render and click.
      if (target === null && createFrom !== undefined) {
        if (activeCalendarSetId(api) !== current.calendarSet) return;
        const nextDate = shiftedDate(current, 1);
        target = api.getPeriodicNote(current.granularity, nextDate);
        target ??= await api.createPeriodicNote(current.granularity, nextDate);
      }

      const liveView = leaf.view;
      if (
        !isCurrentNavigation(leaf, state) ||
        api !== getPeriodicNotesApi(plugin.app) ||
        !(liveView instanceof MarkdownView) ||
        liveView.file?.path !== state.expectedPath ||
        target === null
      ) {
        return;
      }
      const targetMetadata = findConfiguredMetadata(api, target.path);
      if (targetMetadata?.calendarSet !== current.calendarSet || targetMetadata.granularity !== current.granularity) {
        return;
      }
      await leaf.openFile(target, { active: true });
      if (!isCurrentNavigation(leaf, state)) return;
      state.expectedPath = target.path;
    };

    const enqueueNavigation = (
      leaf: WorkspaceLeaf,
      sourcePath: string,
      direction: Direction,
      createFrom?: string,
    ): void => {
      if (disposed || !ctx.isEnabled()) return;
      let state = navigation.get(leaf);
      const livePath = leaf.view instanceof MarkdownView ? leaf.view.file?.path : undefined;
      if (
        state?.generation !== navigationGeneration ||
        (sourcePath !== state.expectedPath && livePath === sourcePath)
      ) {
        state = { expectedPath: sourcePath, generation: navigationGeneration, tail: Promise.resolve() };
        navigation.set(leaf, state);
      }

      const currentState = state;
      const next: Promise<void> = currentState.tail
        .then(() => navigate(leaf, currentState, direction, createFrom))
        .catch((error: unknown) => {
          if (!isCurrentNavigation(leaf, currentState)) return;
          console.error("Micropatches (periodic-breadcrumbs): navigation failed", error);
          new Notice("Couldn't open the periodic note.");
        })
        .then(() => {
          // Done, unless another navigation was queued behind this one.
          if (navigation.get(leaf) === currentState && currentState.tail === next) navigation.delete(leaf);
        });
      currentState.tail = next;
    };

    const renderLeaf = (leaf: WorkspaceLeaf): void => {
      const view = leaf.view;
      if (!(view instanceof MarkdownView)) return;
      if (!ctx.isEnabled() || view.file === null) {
        removeControls(view);
        return;
      }

      const api = getPeriodicNotesApi(plugin.app);
      const current = api === null ? null : findConfiguredMetadata(api, view.file.path);
      if (api === null || current === null) {
        removeControls(view);
        return;
      }

      const container = view.containerEl.querySelector<HTMLElement>(".view-header-title-container");
      if (container === null) return;

      const previous = findExistingAdjacent(api, current, "backwards");
      const next = findExistingAdjacent(api, current, "forwards");
      const previousLabel =
        previous === null
          ? labelForDate(api, current, shiftedDate(current, -1))
          : labelForDate(api, current, previous.date);
      const nextLabel =
        next === null ? labelForDate(api, current, shiftedDate(current, 1)) : labelForDate(api, current, next.date);
      const kind = periodName(current);
      const canCreate = activeCalendarSetId(api) === current.calendarSet;
      const source = periodKey(current);
      const renderState = [source, previousLabel, previous === null, nextLabel, next === null, canCreate].join("\n");
      if (
        container.getAttribute(STATE_ATTRIBUTE) === renderState &&
        container.querySelectorAll(`.${BUTTON_CLASS}`).length === 2
      ) {
        return;
      }

      removeControls(view);
      container.classList.add(HOST_CLASS);
      container.setAttribute(STATE_ATTRIBUTE, renderState);

      const previousButton = makeButton(
        container,
        previousLabel,
        PREVIOUS_CLASS,
        previous === null ? `No previous ${kind} note` : `Open ${previousLabel}`,
        previous === null,
        () => {
          enqueueNavigation(leaf, current.filePath, "backwards");
        },
      );
      container.prepend(previousButton);

      let nextTooltip = `Open ${nextLabel}`;
      if (next === null) nextTooltip = canCreate ? `Create ${nextLabel}` : `No next ${kind} note`;
      makeButton(
        container,
        nextLabel,
        next === null && canCreate ? `${NEXT_CLASS} ${CREATE_CLASS}` : NEXT_CLASS,
        nextTooltip,
        next === null && !canCreate,
        () => {
          enqueueNavigation(leaf, current.filePath, "forwards", next === null && canCreate ? source : undefined);
        },
      );
    };

    const refreshAll = (): void => {
      if (disposed) return;
      plugin.app.workspace.iterateAllLeaves(renderLeaf);
    };

    const scheduleRefresh = (leaf?: WorkspaceLeaf | null): void => {
      if (disposed || !ctx.isEnabled()) return;
      if (leaf === undefined || leaf === null) refreshAllPending = true;
      else pendingLeaves.add(leaf);
      if (refreshFrame !== null) return;
      const ownerWindow = plugin.app.workspace.containerEl.ownerDocument.defaultView ?? window;
      refreshFrame = ownerWindow.requestAnimationFrame(() => {
        // file-open fires before MarkdownView.file and the managed breadcrumb
        // finish switching. Waiting one additional paint keeps labels tied to
        // the file that is actually visible, without delaying navigation.
        refreshFrame = ownerWindow.requestAnimationFrame(() => {
          refreshFrame = null;
          if (refreshAllPending) refreshAll();
          else for (const pendingLeaf of pendingLeaves) renderLeaf(pendingLeaf);
          refreshAllPending = false;
          pendingLeaves.clear();
        });
      });
    };

    const scheduleActiveLeaf = (): void => {
      if (disposed || !ctx.isEnabled()) return;
      const activeView = plugin.app.workspace.getActiveViewOfType(MarkdownView);
      if (activeView !== null) scheduleRefresh(activeView.leaf);
    };
    // A resolve can remove a match or change its granularity. The new cache
    // cannot tell us which old neighbor to drop. Coalesce bursts (including
    // initial indexing) and rebuild only the indexes used by visible notes.
    const invalidate = (): void => {
      if (disposed || !ctx.isEnabled()) return;
      configuredIndexes.clear();
      scheduleRefresh();
    };

    // Upstream may omit resolve on removal. Check our snapshot, since the
    // provider can already have discarded the old path by the time we run.
    const invalidateRemoved = (file: TAbstractFile, oldPath = file.path): void => {
      if (!(file instanceof TFile)) {
        invalidate();
        return;
      }
      for (const notes of configuredIndexes.values()) {
        if (notes.some((note) => note.filePath === oldPath)) {
          invalidate();
          return;
        }
      }
    };

    plugin.registerEvent(plugin.app.workspace.on("file-open", scheduleActiveLeaf));
    plugin.registerEvent(plugin.app.workspace.on("active-leaf-change", scheduleRefresh));
    plugin.registerEvent(
      plugin.app.workspace.on("layout-change", () => {
        scheduleRefresh();
      }),
    );
    plugin.registerEvent(plugin.app.vault.on("delete", invalidateRemoved));
    plugin.registerEvent(plugin.app.vault.on("rename", invalidateRemoved));

    const customEvents = plugin.app.workspace as unknown as CustomWorkspaceEvents;
    plugin.registerEvent(customEvents.on("periodic-notes:resolve", invalidate));
    plugin.registerEvent(customEvents.on("periodic-notes:settings-updated", invalidate));
    const registry = (plugin.app as AppWithCommunityPlugins).plugins;
    const providerChange = registry?.on?.("changed", invalidate);
    if (providerChange) plugin.registerEvent(providerChange);

    plugin.app.workspace.onLayoutReady(() => {
      scheduleRefresh();
    });
    scheduleRefresh();

    return {
      cleanup: (): void => {
        disposed = true;
        configuredIndexes.clear();
        refreshAllPending = false;
        pendingLeaves.clear();
        if (refreshFrame !== null) {
          const ownerWindow = plugin.app.workspace.containerEl.ownerDocument.defaultView ?? window;
          ownerWindow.cancelAnimationFrame(refreshFrame);
          refreshFrame = null;
        }
        plugin.app.workspace.iterateAllLeaves((leaf) => {
          if (leaf.view instanceof MarkdownView) removeControls(leaf.view);
        });
      },
      onToggle: (): void => {
        navigationGeneration += 1;
        configuredIndexes.clear();
        refreshAll();
      },
    };
  },
};
