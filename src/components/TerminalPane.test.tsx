// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act, cleanup } from "@testing-library/react";
import { startBeforeInput, startPending } from "../lib/pendingStart";

// xterm and the Tauri bridge are the two things a jsdom test cannot have: one
// wants a real canvas/GPU, the other a Rust backend. Both are mocked to the
// smallest surface this component actually touches, so the test is about OUR
// ordering logic and nothing else.
const terminals: { opened: number; disposed: number; refreshed: number; themeWrites: number }[] = [];

type TermPos = { x: number; y: number };
type TermLink = {
  text: string;
  range: { start: TermPos; end: TermPos };
  activate: (e: { metaKey: boolean; ctrlKey: boolean }) => void;
};
type LinkProvider = { provideLinks(y: number, cb: (links?: TermLink[]) => void): void };
let provider: LinkProvider | null = null;
// What the pane subscribed to xterm's title event with, so a test can fire it.
let titleChanged: ((title: string) => void) | null = null;
// …and to its key event: a real key press, as opposed to anything else that
// reaches the shell through onData.
let keyPressed: (() => void) | null = null;

// The link provider reads the BUFFER, not one string: a long path wraps and has
// to be rejoined across rows, so the fake buffer has to be able to wrap. Rows
// carry `isWrapped` the way xterm's do — the flag is on the CONTINUATION row,
// never on its head — and `translateToString` pads to `cols` and honours
// trimRight, because the rejoin depends on both.
const TEST_COLS = 80;
let bufferRows: { text: string; wrapped: boolean }[] = [];
/** Everything the pane wrote to its terminal itself (banners, notes). */
const termWrites: string[] = [];
const setLine = (text: string) => {
  bufferRows = [{ text, wrapped: false }];
};
/** Lay `text` into rows the way a pane `TEST_COLS` wide would. */
const setWrappedLine = (text: string) => {
  bufferRows = [];
  for (let i = 0; i < text.length; i += TEST_COLS) {
    bufferRows.push({ text: text.slice(i, i + TEST_COLS), wrapped: i > 0 });
  }
};

// jsdom has no ResizeObserver; the pane installs one to refit on resize.
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

vi.mock("@xterm/xterm", () => {
  class FakeTerminal {
    cols = TEST_COLS;
    rows = 24;
    options: Record<string, unknown> = {};
    buffer = {
      active: {
        type: "normal",
        get length() {
          return bufferRows.length;
        },
        getLine: (i: number) => {
          const row = bufferRows[i];
          if (!row) return undefined;
          return {
            isWrapped: row.wrapped,
            translateToString: (trimRight?: boolean, start = 0, end = TEST_COLS) => {
              const cells = row.text.padEnd(TEST_COLS, " ").slice(start, end);
              return trimRight ? cells.replace(/\s+$/, "") : cells;
            },
          };
        },
      },
    };
    parser = { registerOscHandler: () => ({ dispose: () => {} }) };
    private rec: { opened: number; disposed: number; refreshed: number; themeWrites: number };
    constructor() {
      this.rec = { opened: 0, disposed: 0, refreshed: 0, themeWrites: 0 };
      terminals.push(this.rec);
      // Writing `options.theme` is how the pane forces the WebGL renderer to
      // re-upload its atlas pages, so count the writes rather than the value.
      const rec = this.rec;
      Object.defineProperty(this.options, "theme", {
        get: () => undefined,
        set: () => {
          rec.themeWrites++;
        },
        configurable: true,
        enumerable: true,
      });
    }
    open() {
      this.rec.opened++;
    }
    dispose() {
      this.rec.disposed++;
    }
    refresh() {
      this.rec.refreshed++;
    }
    loadAddon() {}
    focus() {}
    write(data: string) {
      termWrites.push(data);
    }
    attachCustomKeyEventHandler() {}
    registerLinkProvider(p: LinkProvider) {
      provider = p;
      return { dispose: () => {} };
    }
    onBell() {
      return { dispose: () => {} };
    }
    onTitleChange(cb: (title: string) => void) {
      titleChanged = cb;
      return { dispose: () => {} };
    }
    onData() {
      return { dispose: () => {} };
    }
    onResize() {
      return { dispose: () => {} };
    }
    onKey(cb: () => void) {
      keyPressed = cb;
      return { dispose: () => {} };
    }
  }
  return { Terminal: FakeTerminal };
});
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: class {} }));
// The WebGL addon is where the texture-atlas events come from. The mock lets a
// test fire them, which is the only way to reach the re-sync path from jsdom.
let atlasPageAdded: (() => void) | null = null;
let atlasPageRemoved: (() => void) | null = null;
vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class {
    onContextLoss() {}
    onAddTextureAtlasCanvas(cb: () => void) {
      atlasPageAdded = cb;
    }
    onRemoveTextureAtlasCanvas(cb: () => void) {
      atlasPageRemoved = cb;
    }
    dispose() {}
  },
}));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

const invoke = vi.fn((..._args: unknown[]): Promise<unknown> => Promise.resolve());
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invoke(...args),
  Channel: class {
    onmessage: unknown = null;
  },
}));
// Whether a folder "is there" is asked through listDir; a test can make it not be.
const listDir = vi.fn((..._args: unknown[]) => Promise.resolve({ entries: [] }));
vi.mock("../lib/api", () => ({
  getRoot: () => Promise.resolve("/repo"),
  listDir: (...args: unknown[]) => listDir(...args),
  revealPath: () => Promise.resolve(),
  openUrl: () => Promise.resolve(),
}));
vi.mock("../lib/sound", () => ({ exit: () => {}, send: () => {} }));

import TerminalPane from "./TerminalPane";
import { SettingsProvider } from "../lib/settings";
import { Terminal } from "@xterm/xterm";

const noop = () => {};
const props = {
  sessionId: "s1",
  active: false,
  onOpenPath: noop,
  onBell: noop,
  onSeen: noop,
  onTitle: noop,
  onCwd: noop,
  onStatusHint: noop,
  onActivity: noop,
  onFocusSurface: noop,
  focusSignal: 0,
  onNewSession: noop,
  onToggleSplit: noop,
  onCloseSession: noop,
  onResumeConsumed: noop,
  onStartConsumed: noop,
};

const spawns = () => invoke.mock.calls.filter((c) => c[0] === "pty_spawn");

/** Let the pending requestAnimationFrame callback run. */
async function flushFrame() {
  await act(async () => {
    await new Promise((r) => requestAnimationFrame(() => r(null)));
  });
}

const view = (visible: boolean) => (
  <SettingsProvider>
    <TerminalPane {...props} visible={visible} />
  </SettingsProvider>
);

describe("TerminalPane lazy build", () => {
  beforeEach(() => {
    invoke.mockClear();
    terminals.length = 0;
  });
  afterEach(() => vi.clearAllMocks());

  // The whole point of the lazy gate: every session renders a TerminalPane so
  // its shell keeps running, but an unopened one must cost nothing — no xterm,
  // no WebGL context, no pty.
  it("builds nothing and spawns nothing while the pane has never been visible", async () => {
    render(view(false));
    await flushFrame();
    expect(terminals).toHaveLength(0);
    expect(spawns()).toHaveLength(0);
  });

  it("builds the terminal and spawns exactly one shell once it becomes visible", async () => {
    const { rerender } = render(view(false));
    await flushFrame();
    expect(spawns()).toHaveLength(0);

    await act(async () => {
      rerender(view(true));
    });
    await flushFrame();

    expect(terminals.filter((t) => t.opened > 0)).toHaveLength(1);
    expect(spawns()).toHaveLength(1);
  });

  // Regression guard: hiding a pane must NOT kill its shell — that is the
  // feature (background sessions keep running), and showing it again must not
  // start a second one.
  it("keeps the one shell across hide/show cycles", async () => {
    const { rerender } = render(view(true));
    await flushFrame();
    expect(spawns()).toHaveLength(1);

    await act(async () => rerender(view(false)));
    await flushFrame();
    await act(async () => rerender(view(true)));
    await flushFrame();

    expect(spawns()).toHaveLength(1);
    expect(invoke.mock.calls.filter((c) => c[0] === "pty_kill")).toHaveLength(0);
  });

  it("spawns in the same pass a pane starts out visible", async () => {
    render(view(true));
    await flushFrame();
    expect(spawns()).toHaveLength(1);
  });

  // A remount (StrictMode, HMR, the error boundary's "Try again") kills the
  // session and spawns the same id again at once. The backend does not always
  // handle the two in the order they were sent, and a kill handled second took
  // the new shell. So the new pane's spawn waits for the kill to be answered.
  describe("a remount's spawn and the kill sent before it", () => {
    let answerKill: () => void = () => {};
    beforeEach(() => {
      invoke.mockImplementation((cmd: unknown) =>
        cmd === "pty_kill" ? new Promise<void>((r) => (answerKill = r)) : Promise.resolve()
      );
    });
    afterEach(async () => {
      // Leave no kill waiting for the next test.
      await act(async () => answerKill());
      invoke.mockImplementation(() => Promise.resolve());
    });

    it("waits until the kill is answered, then spawns", async () => {
      const first = render(view(true));
      await flushFrame();
      expect(spawns()).toHaveLength(1);
      first.unmount();

      render(view(true));
      await flushFrame();
      expect(spawns()).toHaveLength(1); // held: the kill is not answered yet
      await act(async () => answerKill());
      expect(spawns()).toHaveLength(2);
    });

    it("spawns anyway when the kill is never answered", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const first = render(view(true));
        await flushFrame();
        first.unmount();
        render(view(true));
        await flushFrame();
        expect(spawns()).toHaveLength(1);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1999);
        });
        expect(spawns()).toHaveLength(1);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1);
        });
        expect(spawns()).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("spawns nothing for a pane that was closed while it waited", async () => {
      const first = render(view(true));
      await flushFrame();
      first.unmount();
      const second = render(view(true));
      await flushFrame();
      second.unmount();
      await act(async () => answerKill());
      expect(spawns()).toHaveLength(1);
    });

    it("does not hold up a session the kill was not for", async () => {
      const first = render(view(true));
      await flushFrame();
      first.unmount();
      render(
        <SettingsProvider>
          <TerminalPane {...props} sessionId="s2" visible />
        </SettingsProvider>
      );
      await flushFrame();
      expect(spawns().map((c) => (c[1] as { id: string }).id)).toEqual(["s1", "s2"]);
    });
  });

  // The Windows shell choice reaches Rust as `pty_spawn`'s `shell`: null is the
  // platform default (PowerShell on Windows), "cmd" is Command Prompt. Rust owns
  // what those resolve to; the webview only forwards the user's pick.
  describe("shell choice", () => {
    const spawnShell = () => (spawns()[0][1] as { shell: unknown }).shell;
    afterEach(() => localStorage.removeItem("beecork.settings"));

    it("asks for the platform default when nothing was chosen", async () => {
      render(view(true));
      await flushFrame();
      expect(spawnShell()).toBeNull();
    });

    it("asks for cmd when Command Prompt was chosen in Settings", async () => {
      localStorage.setItem("beecork.settings", JSON.stringify({ windowsShell: "cmd" }));
      render(view(true));
      await flushFrame();
      expect(spawnShell()).toBe("cmd");
    });

    it("falls back to the default for a stored value it does not know", async () => {
      localStorage.setItem("beecork.settings", JSON.stringify({ windowsShell: "bash.exe" }));
      render(view(true));
      await flushFrame();
      expect(spawnShell()).toBeNull();
    });
  });

  // Coming back on screen must force a repaint. xterm parks its renderer while
  // the pane is display:none and, on resume, redraws only if a refresh was
  // requested while it was away — an idle background pane gets none, and the
  // canvas is not guaranteed to have kept its picture across the hide. Without
  // this the pane comes back blank until something else happens to draw.
  // `fit()` does not stand in for it: unchanged geometry means it does nothing.
  it("repaints the viewport when a hidden pane comes back on screen", async () => {
    const { rerender } = render(view(true));
    await flushFrame();
    const term = terminals[0];
    const atFirstShow = term.refreshed;

    await act(async () => rerender(view(false)));
    await flushFrame();
    expect(term.refreshed).toBe(atFirstShow); // hidden: nothing to draw

    await act(async () => rerender(view(true)));
    await flushFrame();
    const atShow = term.refreshed;
    expect(atShow).toBeGreaterThan(atFirstShow);

    // …and again once the webview has settled: the first repaint shares a frame
    // with the layer being rebuilt and can be wiped by it, which is what leaves
    // the pane showing only the rows redrawn afterwards.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400));
    });
    expect(term.refreshed).toBeGreaterThan(atShow);
  });

  // The window, not the pane, can be what was hidden (minimised, buried, display
  // asleep) — same lost canvas, but no prop changes, so the show path never runs.
  it("repaints an on-screen pane when the window itself wakes up", async () => {
    render(view(true));
    await flushFrame();
    const term = terminals[0];
    const before = term.refreshed;

    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await flushFrame();

    expect(term.refreshed).toBeGreaterThan(before);
  });
});

// A page merge renumbers xterm's texture slots, and its GlyphRenderer keys
// "does this slot still hold what I uploaded?" off a PER-PAGE counter — so a
// page that lands in a slot whose recorded counter happens to match is never
// re-uploaded, and every glyph on it draws from the previous page's picture.
// That is the garbled-letters-in-other-letters'-colours report, and the reason
// resizing the window (the only thing that otherwise resets the slots) fixes it.
describe("WebGL texture atlas re-sync", () => {
  beforeEach(() => {
    invoke.mockClear();
    terminals.length = 0;
    atlasPageAdded = null;
    atlasPageRemoved = null;
  });
  afterEach(() => vi.clearAllMocks());

  /** Run the pending re-sync timer. */
  async function flushResync() {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }

  it("costs nothing while the atlas has only ever grown", async () => {
    render(view(true));
    await flushFrame();
    const term = terminals[0];
    const before = term.themeWrites;

    // Pages 2..N of a fresh atlas: each one is the first ever to occupy its
    // slot, which is still at version -1 and therefore always uploads. Nothing
    // to repair, so nothing should happen.
    await act(async () => atlasPageAdded?.());
    await act(async () => atlasPageAdded?.());
    await flushResync();

    expect(term.themeWrites).toBe(before);
  });

  it("re-syncs once for a merge, not once per page it removed", async () => {
    render(view(true));
    await flushFrame();
    const term = terminals[0];
    const before = term.themeWrites;

    // What a merge actually emits: four pages spliced out, one merged page in.
    await act(async () => {
      atlasPageRemoved?.();
      atlasPageRemoved?.();
      atlasPageRemoved?.();
      atlasPageRemoved?.();
      atlasPageAdded?.();
    });
    await flushResync();

    expect(term.themeWrites).toBe(before + 1);
  });

  it("keeps re-syncing on later adds, which can now land in a reused slot", async () => {
    render(view(true));
    await flushFrame();
    const term = terminals[0];

    await act(async () => atlasPageRemoved?.());
    await flushResync();
    const afterMerge = term.themeWrites;

    // Same event as the first test, but the array has holes in it now.
    await act(async () => atlasPageAdded?.());
    await flushResync();

    expect(term.themeWrites).toBe(afterMerge + 1);
  });

  // The events fire from inside xterm's own model update, mid-frame. Re-entering
  // the renderer there clears the vertex array it is halfway through filling.
  it("defers the re-sync out of the frame the event fires in", async () => {
    render(view(true));
    await flushFrame();
    const term = terminals[0];

    await act(async () => atlasPageRemoved?.());
    const during = term.themeWrites;
    await flushResync();

    expect(term.themeWrites).toBe(during + 1);
  });
});

describe("clicked-path resolution", () => {
  beforeEach(() => {
    invoke.mockClear();
    terminals.length = 0;
    provider = null;
    bufferRows = [];
  });

  const pane = (onOpenPath: () => void, currentCwd?: string) => (
    <SettingsProvider>
      <TerminalPane
        {...props}
        visible
        onOpenPath={onOpenPath}
        startCwd="/repo"
        currentCwd={currentCwd}
      />
    </SettingsProvider>
  );

  function linksOn(row: number) {
    let links: TermLink[] = [];
    provider!.provideLinks(row, (l) => {
      links = l ?? [];
    });
    return links;
  }

  function clickFirstLink(row = 1) {
    linksOn(row)[0].activate({ metaKey: false, ctrlKey: false });
  }

  // A default zsh/bash never emits OSC 7, so the poll-derived cwd is the only
  // thing that follows `cd` — resolving against startCwd opens the wrong file.
  // This also pins the REF: read `currentCwd` as a plain prop inside openToken
  // and it freezes at the mount render, so this test goes red.
  it("resolves a relative path against the session's CURRENT cwd, not its start cwd", async () => {
    const onOpenPath = vi.fn();
    const { rerender } = render(pane(onOpenPath, "/repo"));
    await flushFrame();
    await act(async () => rerender(pane(onOpenPath, "/repo/packages/api")));

    setLine("src/App.tsx:12");
    clickFirstLink();
    expect(onOpenPath).toHaveBeenCalledWith("/repo/packages/api/src/App.tsx", 12);
  });

  it("falls back to startCwd before the first status poll lands", async () => {
    const onOpenPath = vi.fn();
    render(pane(onOpenPath, undefined));
    await flushFrame();
    setLine("src/App.tsx:12");
    clickFirstLink();
    expect(onOpenPath).toHaveBeenCalledWith("/repo/src/App.tsx", 12);
  });

  // An absolute path must be opened as written. Drop its leading separator and
  // it reads as relative, and the line above re-roots it under the session cwd.
  it("opens an absolute path as-is, not re-rooted at the cwd", async () => {
    const onOpenPath = vi.fn();
    render(pane(onOpenPath, "/repo"));
    await flushFrame();
    setLine("edited /Users/me/other/src/App.tsx:12");
    clickFirstLink();
    expect(onOpenPath).toHaveBeenCalledWith("/Users/me/other/src/App.tsx", 12);
  });

  // The reported bug: a screenshot path too long for the pane. Per ROW the head
  // has no extension (no link at all) and the tail links as a relative path, so
  // the click opened `<cwd>/hrome-…/shot.jpg` — "No preview available".
  const WRAPPED =
    "shut (/var/folders/v0/98f2gj3j4y54_m34wntqpd8c0000gn/T/claude-chrome-screenshots-lUHh5e/screenshot-1789918353418-3.jpg)";
  const WRAPPED_PATH = WRAPPED.slice("shut (".length, -1);

  it("rejoins a path that WRAPPED across rows, from either row", async () => {
    const onOpenPath = vi.fn();
    render(pane(onOpenPath, "/repo"));
    await flushFrame();
    setWrappedLine(WRAPPED);
    expect(bufferRows.length).toBeGreaterThan(1); // the wrap is the point

    clickFirstLink(bufferRows.length); // hovering the tail row, as the user did
    expect(onOpenPath).toHaveBeenCalledWith(WRAPPED_PATH, undefined);

    onOpenPath.mockClear();
    clickFirstLink(1); // and the head row gives the same link
    expect(onOpenPath).toHaveBeenCalledWith(WRAPPED_PATH, undefined);
  });

  // xterm hit-tests and underlines a link by its RANGE, so a rejoined token
  // whose range stayed on one row would highlight (and be clickable on) only
  // the row it was asked about.
  it("gives the rejoined link a range that spans the wrap", async () => {
    const onOpenPath = vi.fn();
    render(pane(onOpenPath, "/repo"));
    await flushFrame();
    setWrappedLine(WRAPPED);

    const [link] = linksOn(1);
    expect(link.text).toBe(WRAPPED_PATH);
    // 1-based, inclusive: starts after "shut (" on row 1, ends before the ")".
    expect(link.range.start).toEqual({ x: "shut (".length + 1, y: 1 });
    expect(link.range.end).toEqual({
      x: ((WRAPPED.length - 1 - 1) % TEST_COLS) + 1,
      y: bufferRows.length,
    });
  });
});

// A title reaches the session through one handler, and what happens to it there
// happens in an order that matters: control characters out, the console's
// placeholder dropped, and only THEN the cap.
describe("terminal title", () => {
  beforeEach(() => {
    invoke.mockClear();
    terminals.length = 0;
    titleChanged = null;
  });

  /** What the session is told when the terminal reports `raw` as its title. */
  async function named(raw: string) {
    const onTitle = vi.fn();
    render(
      <SettingsProvider>
        <TerminalPane {...props} visible onTitle={onTitle} />
      </SettingsProvider>
    );
    await flushFrame();
    titleChanged!(raw);
    return onTitle.mock.calls[onTitle.mock.calls.length - 1];
  }

  // On Windows every tab was named `C:\WINDOWS\system32\cmd.exe`.
  it("reports a console's placeholder title as no title at all", async () => {
    expect(await named("C:\\WINDOWS\\system32\\cmd.exe")).toEqual(["s1", ""]);
  });

  // The placeholder is known by how it ends. Capped first, a path this long has
  // lost its ending, and the tab is named after 120 characters of AppData.
  it("recognises a placeholder that is longer than the cap", async () => {
    const long = `C:\\Users\\${"a".repeat(120)}\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe`;
    expect(await named(long)).toEqual(["s1", ""]);
  });

  it("still strips control characters from, and caps, a title a program chose", async () => {
    expect(await named(`build\u0007 ${"x".repeat(200)}`)).toEqual(["s1", `build ${"x".repeat(114)}`]);
  });
});

// "Open subfolders as sessions" gives a session an agent to start by itself.
// The pane types the agent's name into the session's FIRST shell, once, when
// that shell's start-up output has paused, and only if the shell really is in
// the folder the session was opened for.
describe("an agent that starts by itself", () => {
  const FOLDER = "C:\\Coding\\exp1";
  type Chan = { onmessage: ((m: { event: string; data: string | number }) => void) | null };
  // What the pane listens to xterm's onData with: everything the terminal sends
  // towards the shell. In a pane whose shell has died, that is what restarts it.
  let dataSent: ((data: string) => void) | null = null;
  let onData: { mockRestore: () => void };

  beforeEach(() => {
    dataSent = null;
    onData = vi.spyOn(Terminal.prototype, "onData").mockImplementation((listener) => {
      dataSent = listener;
      return { dispose: () => {} };
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    invoke.mockReset();
    invoke.mockImplementation(() => Promise.resolve());
    listDir.mockReset();
    listDir.mockImplementation(() => Promise.resolve({ entries: [] }));
    terminals.length = 0;
    keyPressed = null;
  });
  afterEach(() => {
    vi.useRealTimers();
    onData.mockRestore();
    invoke.mockReset();
    invoke.mockImplementation(() => Promise.resolve());
  });

  const pane = (extra: Record<string, unknown> = {}) => (
    <SettingsProvider>
      <TerminalPane
        {...props}
        visible
        startCwd={FOLDER}
        currentCwd={FOLDER}
        startAgent="claude"
        {...extra}
      />
    </SettingsProvider>
  );
  /** Everything typed into the shell so far. */
  const written = () => termWrites.join("");
  const typed = () =>
    invoke.mock.calls.filter((c) => c[0] === "pty_write").map((c) => (c[1] as { data: string }).data);
  /** The channel of the most recent spawn: the shell's voice. */
  const shell = () => (spawns()[spawns().length - 1][1] as { onEvent: Chan }).onEvent;
  const says = async (text = "PS C:\\Coding\\exp1> ") => {
    await act(async () => shell().onmessage?.({ event: "output", data: btoa(text) }));
  };
  const wait = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };
  /** Mount, let the first spawn and the folder check finish. */
  const open = async (extra: Record<string, unknown> = {}) => {
    const view = render(pane(extra));
    await flushFrame();
    await wait(0);
    return view;
  };

  it("types the agent's name, with Enter, once the shell's output has paused", async () => {
    const onStartConsumed = vi.fn();
    await open({ onStartConsumed });
    expect(spawns()).toHaveLength(1);
    // The session is told as soon as the pane takes it, not when it is typed.
    expect(onStartConsumed).toHaveBeenCalledWith("s1");
    expect(listDir).toHaveBeenCalledWith(FOLDER);

    await says();
    await wait(399);
    expect(typed()).toEqual([]); // still within the pause
    await wait(1);
    expect(typed()).toEqual(["claude\r"]);

    await wait(10_000);
    expect(typed()).toEqual(["claude\r"]); // the long-stop timer did not type it again
  });

  // The prompt is the LAST thing a shell prints while starting. Output that is
  // still coming means it is not there yet.
  it("waits for the output to stop, not for the first of it", async () => {
    await open();
    await says("Loading personal and system profiles took 912ms.\r\n");
    await wait(300);
    await says();
    await wait(300);
    expect(typed()).toEqual([]);
    await wait(100);
    expect(typed()).toEqual(["claude\r"]);
  });

  it("types it anyway after a few seconds of a shell that prints nothing", async () => {
    await open();
    await wait(3999);
    expect(typed()).toEqual([]);
    await wait(1);
    expect(typed()).toEqual(["claude\r"]);
  });

  it("…or of one that never stops printing", async () => {
    await open();
    for (let t = 0; t < 4000; t += 200) {
      await says(".");
      await wait(200);
    }
    expect(typed()).toEqual(["claude\r"]);
  });

  // Output can beat the reply to pty_spawn (they travel separately). It still
  // counts as the shell having spoken.
  it("counts output that arrived before the spawn was confirmed", async () => {
    let confirm: () => void = () => {};
    invoke.mockImplementation((cmd: unknown) =>
      cmd === "pty_spawn" ? new Promise<void>((r) => (confirm = r)) : Promise.resolve()
    );
    render(pane());
    await flushFrame();
    await says();
    await wait(1000);
    expect(typed()).toEqual([]); // not armed: the spawn is not confirmed yet
    await act(async () => confirm());
    await wait(400);
    expect(typed()).toEqual(["claude\r"]);
  });

  it("lets a key pressed meanwhile go in behind it, not in front", async () => {
    await open();
    await says();
    await wait(100);
    await act(async () => keyPressed?.());
    expect(typed()).toEqual(["claude\r"]);
    await wait(10_000);
    expect(typed()).toEqual(["claude\r"]);
  });

  // Text can reach the shell with no key press at all: a paste (Ctrl+V, the
  // menu's Paste), an IME composition. Typed in front of the name, a paste of
  // `git status` became `git statusclaude` and ran.
  it("lets text pasted meanwhile go in behind it too", async () => {
    await open();
    await says();
    await wait(100);
    await act(async () => dataSent?.("git status"));
    expect(typed()).toEqual(["claude\r", "git status"]);
    await wait(10_000);
    expect(typed()).toEqual(["claude\r", "git status"]);
  });

  it("…a paste wrapped for bracketed paste included", async () => {
    await open();
    await says();
    await act(async () => dataSent?.("\x1b[200~git status\x1b[201~"));
    expect(typed()).toEqual(["claude\r", "\x1b[200~git status\x1b[201~"]);
  });

  // The terminal answers a starting shell's queries through the same onData.
  // Those are not the user, and must not end the wait early.
  it("does not count the terminal's own replies as the user's text", async () => {
    await open();
    await act(async () => dataSent?.("\x1b[?1;2c")); // device attributes
    await act(async () => dataSent?.("\x1b[24;1R")); // cursor position
    await act(async () => dataSent?.("\x1b[I")); // focus in
    expect(typed()).toEqual(["\x1b[?1;2c", "\x1b[24;1R", "\x1b[I"]);
    await says();
    await wait(400);
    expect(typed()).toEqual(["\x1b[?1;2c", "\x1b[24;1R", "\x1b[I", "claude\r"]);
  });

  // App writes to the shell too (a dropped file, the file panel's cd), and
  // asks the pane first — see lib/pendingStart.
  it("tells the rest of the app that a start is waiting, and types it when asked", async () => {
    expect(startPending("s1")).toBe(false);
    await open();
    await says();
    expect(startPending("s1")).toBe(true);
    startBeforeInput("s1");
    expect(typed()).toEqual(["claude\r"]);
    expect(startPending("s1")).toBe(false);
    await wait(10_000);
    expect(typed()).toEqual(["claude\r"]);
  });

  it("stops saying so once it has been typed, dropped, or the pane is gone", async () => {
    await open();
    await says();
    await wait(400);
    expect(typed()).toEqual(["claude\r"]);
    expect(startPending("s1")).toBe(false);
    cleanup();

    invoke.mockClear();
    await open();
    await act(async () => shell().onmessage?.({ event: "exit", data: -1 }));
    expect(startPending("s1")).toBe(false);
    cleanup();

    const view = await open();
    expect(startPending("s1")).toBe(true);
    view.unmount();
    expect(startPending("s1")).toBe(false);
    startBeforeInput("s1"); // nothing left to type
    expect(typed()).toEqual([]);
  });

  // A folder that has gone does not fail the spawn: the shell quietly opens in
  // the home folder instead. An agent must not be started there.
  it("types nothing when the folder is no longer there", async () => {
    listDir.mockImplementation(() => Promise.reject("The system cannot find the path specified."));
    const onStartConsumed = vi.fn();
    await open({ onStartConsumed });
    await says();
    await wait(10_000);
    expect(typed()).toEqual([]);
    expect(onStartConsumed).toHaveBeenCalledWith("s1"); // and it will not be tried again
  });

  it("types nothing when the shell would not start", async () => {
    invoke.mockImplementation((cmd: unknown) =>
      cmd === "pty_spawn" ? Promise.reject("no shell") : Promise.resolve()
    );
    await open();
    await wait(10_000);
    expect(typed()).toEqual([]);
  });

  // cmd runs a `claude.bat` from the CURRENT folder before looking on PATH, so
  // typing the name there would run whatever the project folder holds. Rust
  // says which shell actually started; into cmd, nothing is typed.
  it("types nothing into Command Prompt, and says why", async () => {
    invoke.mockImplementation((cmd: unknown) =>
      Promise.resolve(cmd === "pty_spawn" ? "cmd" : undefined)
    );
    termWrites.length = 0;
    await open();
    await says();
    await wait(10_000);
    expect(typed()).toEqual([]);
    expect(written()).toContain("claude was not started: Command Prompt");
  });

  it("types it into PowerShell", async () => {
    invoke.mockImplementation((cmd: unknown) =>
      Promise.resolve(cmd === "pty_spawn" ? "powershell" : undefined)
    );
    await open();
    await says();
    await wait(400);
    expect(typed()).toEqual(["claude\r"]);
  });

  it("types nothing for a session opened without a folder of its own", async () => {
    await open({ startCwd: undefined, currentCwd: undefined });
    await says();
    await wait(10_000);
    expect(typed()).toEqual([]);
  });

  // Whatever is in storage, only an agent on the allowlist is ever typed.
  it("types nothing for a name that is not a known agent", async () => {
    const onStartConsumed = vi.fn();
    await open({ startAgent: "rm -rf ~", onStartConsumed });
    await says();
    await wait(10_000);
    expect(typed()).toEqual([]);
    expect(listDir).not.toHaveBeenCalled();
    expect(onStartConsumed).not.toHaveBeenCalled();
  });

  it("drops it when the shell dies first, and does not hand it to the next shell", async () => {
    await open();
    await says();
    await wait(100);
    await act(async () => shell().onmessage?.({ event: "exit", data: -1 }));
    await wait(10_000);
    expect(typed()).toEqual([]);

    // Any key restarts a dead pane. The prop still says "claude" here (this
    // test's parent never re-renders); even so the second shell is not the
    // first one, and gets nothing.
    await act(async () => dataSent?.("x"));
    await wait(0);
    expect(spawns()).toHaveLength(2);
    await says();
    await wait(10_000);
    expect(typed()).toEqual([]);
  });

  it("types nothing into a pane that was closed while it waited", async () => {
    const view = await open();
    await says();
    await wait(100);
    view.unmount();
    await wait(10_000);
    expect(typed()).toEqual([]);
  });

  it("does nothing at all for an ordinary session", async () => {
    const onStartConsumed = vi.fn();
    await open({ startAgent: undefined, onStartConsumed });
    await says();
    await wait(10_000);
    expect(typed()).toEqual([]);
    expect(listDir).not.toHaveBeenCalled();
    expect(onStartConsumed).not.toHaveBeenCalled();
  });
});
