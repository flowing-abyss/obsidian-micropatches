import { type Extension, Prec } from "@codemirror/state";
import { EditorView, type PluginValue, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import type { Plugin, SettingGroupItem } from "obsidian";
import type { Patch, PatchContext, PatchHandle } from "../patch";

interface Config {
  percentageMode: boolean;
  offset: number;
}

const DEFAULT_CONFIG: Config = { percentageMode: true, offset: 25 };

export function calcRequiredOffset(containerHeight: number, cursorHeight: number, config: Config): number {
  const maxOffset = (containerHeight - cursorHeight) / 2;
  const requiredOffset = config.percentageMode ? (containerHeight * config.offset) / 100 : config.offset;
  return Math.max(0, Math.min(requiredOffset, maxOffset));
}

// scrollMargins marks parts of the editor as covered, hiding tooltips there.
// Adjust only the vertical margin of a native cursor reveal in the scroll
// phase. CodeMirror keeps its own target, including after a paste at EOF.
function createExtension(ctx: PatchContext): Extension {
  const cursor = ViewPlugin.fromClass(
    class implements PluginValue {
      suspended = false;
      reveal = false;
      readonly explicit = new WeakSet<object>();
      constructor(readonly view: EditorView) {}

      update(update: ViewUpdate): void {
        for (const tr of update.transactions) {
          if (tr.scrollIntoView) this.reveal = true;
          // An explicit effect can replace a pending native reveal before the
          // frame is drawn. Its options belong to the extension that sent it.
          if (this.reveal) {
            for (const effect of tr.effects) {
              const value: unknown = effect.value;
              if (value !== null && typeof value === "object") this.explicit.add(value);
            }
          }
        }
      }

      readonly resume = (event: KeyboardEvent): void => {
        if (event.target !== this.view.contentDOM) return;
        this.suspended = false;
        this.detach();
      };

      detach(): void {
        this.view.dom.removeEventListener("keydown", this.resume, true);
      }

      destroy(): void {
        this.detach();
      }
    },
    {
      eventHandlers: {
        mousedown(): void {
          this.suspended = true;
          // Listen above the editor content, where Shift+Arrow may be consumed.
          this.view.dom.addEventListener("keydown", this.resume, true);
        },
      },
    },
  );

  const scroll = EditorView.scrollHandler.of((view, range, options) => {
    const current = view.plugin(cursor);
    const reveal = current?.reveal === true;
    if (current) current.reveal = false;
    if (
      reveal &&
      !current.suspended &&
      !current.explicit.has(options) &&
      ctx.isEnabled() &&
      range.empty &&
      range.head === view.state.selection.main.head &&
      options.y === "nearest" &&
      // Respect any nonstandard margin set by the editor or another plugin.
      options.yMargin === 5 &&
      !Object.isFrozen(options)
    ) {
      const margin = calcRequiredOffset(view.scrollDOM.clientHeight, view.defaultLineHeight, {
        percentageMode: ctx.getConfig("percentageMode", DEFAULT_CONFIG.percentageMode),
        offset: ctx.getConfig("offset", DEFAULT_CONFIG.offset),
      });
      if (margin > 0) options.yMargin = margin;
    }
    return false;
  });
  return Prec.highest([cursor, scroll]);
}

export const scrollOffset: Patch = {
  id: "scroll-offset",
  name: "Scroll offset",
  description:
    "Keeps a minimum distance between the cursor and the top/bottom of the editor. Suspended right after a mouse click so clicking doesn't yank the view; resumes on the next keypress.",

  register(plugin: Plugin, ctx: PatchContext): PatchHandle {
    const extension = createExtension(ctx);
    const extensions = ctx.isEnabled() ? [extension] : [];
    plugin.registerEditorExtension(extensions);
    return {
      onToggle(enabled): void {
        extensions.length = 0;
        if (enabled) extensions.push(extension);
        plugin.app.workspace.updateOptions();
      },
      cleanup(): void {},
    };
  },

  settingDefinitions(_ctx: PatchContext, key: (configKey: string) => string): SettingGroupItem[] {
    return [
      {
        name: "Use percentage",
        desc: "On, distance is a percentage of the editor's height. Off, a fixed number of pixels.",
        control: {
          type: "toggle",
          key: key("percentageMode"),
          defaultValue: DEFAULT_CONFIG.percentageMode,
        },
      },
      {
        name: "Distance",
        desc: "Percent of editor height, or pixels if percentage mode is off. 0 disables the margin.",
        control: {
          type: "number",
          key: key("offset"),
          defaultValue: DEFAULT_CONFIG.offset,
          min: 0,
        },
      },
    ];
  },
};
