import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import TerminalPane from "./components/TerminalPane";
import SidePanel from "./components/SidePanel";
import SettingsModal from "./components/SettingsModal";
import FirstRunModal from "./components/FirstRunModal";
import SessionRail from "./components/SessionRail";
import UpdateBanner from "./components/UpdateBanner";
import ConfirmModal from "./components/ConfirmModal";
import SubfoldersModal from "./components/SubfoldersModal";
import ErrorBoundary from "./components/ErrorBoundary";
import RenameInput from "./components/RenameInput";
import PaneHeader from "./components/PaneHeader";
import { Folder, Chevron, Pencil, Split } from "./components/icons";
import {
  useSessions,
  displayName,
  splitLayout,
  isResumableAgent,
  sameFolder,
  subfolderTargets,
  type Session,
} from "./lib/sessions";
import { useSessionStatus } from "./lib/useSessionStatus";
import { basename } from "./lib/paths";
import { listDir, ptyCd, ptyInsertPaths, setWatchRoot } from "./lib/api";
import { startBeforeInput, startPending } from "./lib/pendingStart";
import { usePersistedState } from "./lib/persist";
import { useDrag } from "./lib/useDrag";
import { useRailWidth, paneRoom } from "./lib/useRailWidth";
import { initNotifications } from "./lib/notify";
import * as sound from "./lib/sound";
import { useSettings, zoomFont, type Surface } from "./lib/settings";
import { noFocusSteal } from "./lib/keepFocus";
import "./App.css";

export interface OpenRequest {
  path: string;
  line?: number;
  n: number;
}

export default function App() {
  const [panelOpen, setPanelOpen] = useState(true);
  const [panelWidth, setPanelWidth] = useState(380);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [openRequest, setOpenRequest] = useState<OpenRequest | null>(null);
  const [confirmClose, setConfirmClose] = useState<Session | null>(null);
  const [confirmCloseOthers, setConfirmCloseOthers] = useState<string | null>(null);
  // "Open subfolders as sessions": what the folder holds, waiting for the user
  // to choose. `error` instead when the folder could not be read at all.
  const [subfolders, setSubfolders] = useState<{
    parent: string;
    afterId: string;
    folders: { name: string; path: string }[];
    error?: string;
  } | null>(null);
  const subfoldersAsk = useRef(0);
  const [railExpanded, setRailExpanded] = usePersistedState(
    "beecork.railExpanded",
    false,
    (r) => r === "1",
    (v) => (v ? "1" : "0")
  );
  const [editingTop, setEditingTop] = useState(false);
  // Set only when the file browser has been steered somewhere WITHOUT cd-ing the
  // terminal (an agent owns the prompt — see openInTerminal). It records WHICH
  // session and cwd it was taken against, so it expires by derivation the moment
  // either moves rather than needing an effect to clear it.
  const [browse, setBrowse] = useState<{
    dir: string;
    againstCwd: string | null;
    sessionId: string;
  } | null>(null);
  const [splitPct, setSplitPct] = usePersistedState(
    "beecork.splitPct",
    50,
    (r) => {
      const n = Number(r);
      return n >= 20 && n <= 80 ? n : 50;
    },
    (v) => String(Math.round(v))
  );

  const reqN = useRef(0);
  const zoomTargetRef = useRef<Surface>("terminal");
  const terminalsRef = useRef<HTMLDivElement>(null);

  // Bump to pull keyboard focus back to the active terminal (after an overlay closes).
  const [focusNonce, setFocusNonce] = useState(0);
  const focusTerminal = useCallback(() => setFocusNonce((n) => n + 1), []);

  const { settings, update } = useSettings();
  const {
    items,
    sessions,
    activeId,
    setActiveId,
    create,
    createMany,
    close,
    rename,
    toggleMark,
    clearMarks,
    setDynamic,
    setCwd,
    setRunning,
    setAgentId,
    clearResume,
    clearStart,
    pairSessions,
    unpairSession,
    reorder,
    addDivider,
    renameDivider,
    removeDivider,
  } = useSessions();

  // First run (or a user who never set one): ask for a default startup folder.
  const needsDefaultFolder = settings.defaultCwd === undefined;

  const active = sessions.find((s) => s.id === activeId);
  // Which sessions are on screen and where — derived, not stored (see
  // `splitLayout`, which is unit-tested).
  const { leftId, rightId, visibleIds } = splitLayout(sessions, activeId);
  const partnerId = rightId ? (leftId === activeId ? rightId : leftId) : null;
  const split = rightId != null;
  // Live session ids, for pruning per-session memory (e.g. the panel's editor
  // state) when a session closes. Recomputed only when the session set changes.
  const sessionIds = useMemo(() => sessions.map((s) => s.id), [sessions]);
  // Terminal panes render in a STABLE order (by id), independent of the rail's
  // display order. Layout is driven by CSS (order/display), not DOM order, so this
  // is invisible — but it means reordering tabs never moves a pane's DOM node,
  // which would otherwise blank its xterm WebGL canvas until the next repaint.
  const terminalOrder = useMemo(
    () => [...sessions].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    [sessions]
  );

  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;

  // cwd / running-command / attention-dot state machine + polling.
  const { terminalCwd, wantsYou, busy, onCwd, onStatusHint, onActivity, onBell, onSeen, markClosed } =
    useSessionStatus(
      sessions,
      activeId,
      visibleIds,
      setCwd,
      setRunning,
      setAgentId,
      settings.defaultCwd
    );

  const terminalCwdRef = useRef(terminalCwd);
  terminalCwdRef.current = terminalCwd;

  // The attention chime lives inside useSessionStatus (flagWants): it fires the
  // instant a session newly needs you, and only there is the CAUSE known — a
  // precise signal (bell, command exit) always chimes, while the quiet-inferred
  // proxy rate-limits repeats. A set-diff here couldn't tell those apart.

  const onFocusSurface = useCallback((s: Surface) => {
    zoomTargetRef.current = s;
  }, []);

  const activeName = active ? displayName(active) : "Beecork Terminal";
  const cwdName = terminalCwd ? basename(terminalCwd) : "";

  // A new session inherits the focused session's cwd and opens right below it —
  // so it lands in the same rail section. (Action before sound, so a throwing
  // sound call can never swallow the action — same rule as the send path.)
  const newSession = useCallback(() => {
    const cur = activeIdRef.current;
    create(sessionsRef.current.find((s) => s.id === cur)?.cwd, true, cur);
    sound.create();
  }, [create]);

  // Drag the split divider — updates the left pane's width %.
  const startSplitDrag = useDrag({
    cursor: "col-resize",
    onMove: (e) => {
      const el = terminalsRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const pct = ((e.clientX - r.left) / r.width) * 100;
      setSplitPct(Math.min(80, Math.max(20, pct)));
    },
  });

  // Replace one pane's session with `id`, keeping the other pane and re-pairing.
  // Focus moves to `id` only if you edited the pane you were focused on.
  function setPaneSession(paneSessionId: string, id: string) {
    if (!rightId) return;
    const otherShown = paneSessionId === leftId ? rightId : leftId;
    if (id === otherShown || id === paneSessionId) return;
    pairSessions(otherShown, id);
    if (paneSessionId === activeId) setActiveId(id);
  }

  // A split folds the file panel to give the two terminals its room — unless
  // Settings says to leave it ("Keep the file panel open when splitting").
  // Folding stays the default: in a default-size window the panel would leave
  // them 250px each. It is a switch and not a rule about how much room there is,
  // because a rule like that depends on four things nobody is looking at (the
  // window, both side panes, where the split divider was left) and so looks
  // like the panel closing at random.
  function foldPanelForSplit() {
    if (!settings.splitKeepsPanel) setPanelOpen(false);
  }

  // Split the active session with its neighbour (or a new one), or unsplit it.
  // Sound trails the action so a throwing sound call can't drop the split/unsplit.
  function toggleSplit() {
    if (partnerId) {
      unpairSession(activeId);
      sound.panelClose(); // collapsing back to a single pane
      return;
    }
    const idx = sessions.findIndex((s) => s.id === activeId);
    const next = sessions[idx + 1] ?? sessions.find((s) => s.id !== activeId);
    const partner = next?.id ?? create(active?.cwd, false, activeId);
    pairSessions(activeId, partner);
    foldPanelForSplit();
    sound.split();
  }
  const toggleSplitRef = useRef(toggleSplit);
  toggleSplitRef.current = toggleSplit;

  // Right-click → "Open subfolders as sessions…": read the session's folder, then
  // let the user choose in a dialog. Nothing is created here. Folders a session
  // is already in are left out (see `subfolderTargets`), judged against the
  // sessions as they are when the listing comes back, not when it was asked for.
  function requestOpenSubfolders(parent: string, afterId: string) {
    const ask = ++subfoldersAsk.current;
    listDir(parent)
      .then((listing) => {
        if (ask !== subfoldersAsk.current) return; // asked again since: that one wins
        const folders = subfolderTargets(
          listing.entries,
          sessionsRef.current.map((s) => s.cwd ?? s.startCwd)
        );
        setSubfolders({ parent, afterId, folders });
      })
      .catch((e) => {
        if (ask !== subfoldersAsk.current) return;
        // Say why (a folder that has gone, no permission), not "no subfolders".
        setSubfolders({ parent, afterId, folders: [], error: String(e).replace(/^Error:\s*/, "") });
      });
  }

  // Closing always goes through the confirmation modal.
  function requestClose(id: string) {
    const s = sessions.find((x) => x.id === id);
    if (s) setConfirmClose(s);
  }

  // Right-click → "Split with active": pair the clicked session with the focused
  // one (or plain split-toggle when you right-click the active one itself).
  function splitWith(id: string) {
    if (id === activeIdRef.current) {
      toggleSplitRef.current();
      return;
    }
    pairSessions(activeIdRef.current, id);
    foldPanelForSplit();
  }

  // Right-click → "Close others": tear down every session but `keepId`.
  function closeOthers(keepId: string) {
    for (const s of sessionsRef.current) {
      if (s.id !== keepId) {
        close(s.id);
        markClosed(s.id);
      }
    }
    setActiveId(keepId);
  }

  const onOpenPath = useCallback((path: string, line?: number) => {
    setOpenRequest({ path, line, n: ++reqN.current });
    setPanelOpen(true);
    sound.blip(); // a file was opened into the editor (sound after the open)
  }, []);

  // Navigate the file browser to `dir` — which normally means `cd`-ing the active
  // session there, since the browser deliberately follows the terminal.
  //
  // …but not while an agent owns the prompt. `cd …` written to a session running
  // Claude Code isn't a command, it's a MESSAGE: you click a folder to look at it
  // and instead say "cd /some/path" to your agent. So when a known agent is
  // running we re-root the browser view alone and leave the pty untouched. The
  // same while an agent is still WAITING to be typed into a new session's shell
  // (lib/pendingStart): the cd would land first, the agent would then start in
  // the folder clicked, not the one the session was opened for.
  // Quoting and the Enter byte are the backend's job otherwise — it knows which
  // shell this session actually runs (see api.ptyCd).
  const openInTerminal = useCallback(
    (dir: string) => {
      const s = sessionsRef.current.find((x) => x.id === activeIdRef.current);
      if (isResumableAgent(s?.running) || startPending(activeIdRef.current)) {
        // Look, don't type. Tagged with the cwd/session it was taken against so a
        // real `cd` or a tab switch puts the browser back in step automatically.
        setBrowse({ dir, againstCwd: terminalCwdRef.current, sessionId: activeIdRef.current });
        return;
      }
      ptyCd(activeIdRef.current, dir).catch(() => {});
      focusTerminal();
    },
    [focusTerminal]
  );

  function newWindow() {
    const label = "win-" + Date.now();
    new WebviewWindow(label, {
      url: "index.html",
      title: "Beecork Terminal",
      width: 1100,
      height: 720,
    });
  }

  // Ask for notification permission once so background-agent pings can fire.
  useEffect(() => {
    initNotifications();
  }, []);

  // Keep the (context-free) sound engine in sync with the user's preferences.
  // Lives here rather than in settings.tsx so that editing sound.ts doesn't force
  // a full page reload (settings.tsx can't Fast-Refresh; App.tsx can).
  useEffect(() => {
    sound.setSoundConfig({
      enabled: settings.sound,
      volume: settings.soundVolume,
      uiSounds: settings.uiSounds,
      keyClicks: settings.keyClicks,
    });
  }, [settings.sound, settings.soundVolume, settings.uiSounds, settings.keyClicks]);

  // (Sound needs no warm-up anymore — it's played natively by the Rust backend,
  // which has no webview AudioContext to keep alive or resume. See lib/sound.ts.)

  // Keep the terminal focused — the terminal is "home". Keyboard focus should live
  // there unless a real input legitimately holds it (the editor, a rename field,
  // search, a modal). Whenever focus lands on nothing — the window regains OS
  // focus with nothing selected (back from Finder/another app), an inline rename
  // commits, a file prompt closes, or you click a non-input surface like a file
  // row or chrome — pull it back to the active terminal. We never steal focus from
  // a modal or a genuine input: those keep it until you're done, then this returns
  // it. This is why selecting a file leaves you typing in the terminal, and why
  // finishing a rename drops you straight back into it.
  useEffect(() => {
    let raf = 0;
    const rescue = () => {
      if (document.querySelector(".modal-overlay")) return; // a dialog owns focus
      const el = document.activeElement;
      // Only rescue when nothing meaningful is focused (body/root). An input,
      // textarea, contenteditable (the editor), a button, or a menu keeps focus.
      if (el && el !== document.body && el !== document.documentElement) return;
      focusTerminal();
    };
    // focusout fires *before* focus settles on the next target, so defer a frame
    // and re-check activeElement — reading it during the event sees the element
    // being left, not the one being entered.
    const onFocusOut = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(rescue);
    };
    window.addEventListener("focus", rescue);
    window.addEventListener("focusout", onFocusOut);
    return () => {
      window.removeEventListener("focus", rescue);
      window.removeEventListener("focusout", onFocusOut);
      cancelAnimationFrame(raf);
    };
  }, [focusTerminal]);

  // Drop a file / screenshot onto the window → paste its (shell-quoted) path into
  // the active terminal, like dropping onto a native terminal (hand an agent an
  // image by dragging it in). Tauri intercepts the OS drop — native HTML drop
  // never fires — so we handle its drag-drop event and write to the PTY ourselves.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    getCurrentWebview()
      .onDragDropEvent((event) => {
        if (event.payload.type !== "drop") return;
        const paths = event.payload.paths;
        if (!paths.length) return;
        // An agent waiting to start in this session goes first, as for a key
        // press: the paths then land in its input, not in front of its name.
        startBeforeInput(activeIdRef.current);
        ptyInsertPaths(activeIdRef.current, paths).catch(() => {});
        focusTerminal();
      })
      .then((u) => {
        if (cancelled) u();
        else unlisten = u;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [focusTerminal]);

  /** False when the watcher refuses this folder — correct, but not self-updating. */
  const [watchLive, setWatchLive] = useState(true);
  // Keep the file watcher on the active terminal's directory, so the live diff
  // keeps updating after the terminal cd's outside the launch folder — and
  // remember when that folder is one the watcher refuses (`/`, home, an ancestor
  // of home), so the panel can say "not live" instead of silently freezing.
  // See watcher.rs.
  useEffect(() => {
    if (!terminalCwd) return;
    let cancelled = false;
    setWatchRoot(terminalCwd)
      .then((live) => {
        if (!cancelled) setWatchLive(live);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [terminalCwd]);

  // ⌘T new session (inherits cwd), ⌘N new window, ⌘D toggle split view.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (!(e.metaKey || e.ctrlKey)) return;
      const k = e.key.toLowerCase();
      if (k === "t") {
        e.preventDefault();
        newSession();
      } else if (k === "n") {
        e.preventDefault();
        newWindow();
      } else if (k === "d") {
        e.preventDefault();
        toggleSplitRef.current();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [newSession]);

  // Zoom the focused surface with ⌘+ / ⌘- / ⌘0.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (!(e.metaKey || e.ctrlKey)) return;
      const isPlus = e.key === "+" || e.key === "=";
      const isMinus = e.key === "-" || e.key === "_";
      const isZero = e.key === "0";
      if (!isPlus && !isMinus && !isZero) return;
      e.preventDefault();
      zoomFont(update, zoomTargetRef.current, isZero ? "reset" : isPlus ? 1 : -1);
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [update]);

  useEffect(() => {
    getCurrentWindow().setTitle(`${activeName} — Beecork`).catch(() => {});
  }, [activeName]);

  // The override survives only while the terminal hasn't moved and you haven't
  // switched tabs; otherwise the browser follows the terminal as usual. "Moved"
  // by folder, not by spelling: the first status poll reports the same folder
  // with a trailing separator on Windows, which used to end the override at once.
  const browseCwd =
    browse && sameFolder(browse.againstCwd, terminalCwd) && browse.sessionId === activeId
      ? browse.dir
      : null;

  const startPanelDrag = useDrag({
    cursor: "col-resize",
    onMove: (e) => {
      const w = window.innerWidth - e.clientX;
      // Never wider than the terminal can pay for. The fixed 360 below only
      // covers a COLLAPSED rail: with the rail expanded, the panel could be
      // dragged until the terminal hit its min-width, the row overflowed, and
      // the panel's own right edge — its Refresh and Collapse buttons — left
      // the window. `panelWidth` and the measured terminal come from the same
      // committed render, so their sum is the fixed stretch the two share.
      const terminals = terminalsRef.current?.getBoundingClientRect().width;
      const room = terminals === undefined ? Infinity : paneRoom(panelWidth, terminals);
      setPanelWidth(Math.min(Math.max(w, 240), window.innerWidth - 360, room));
    },
  });

  // The expanded rail is as wide as the user drags it (remembered; the collapsed
  // rail stays a fixed strip). Same divider as the file panel's, mirrored.
  const [railWidth, startRailDrag] = useRailWidth(terminalsRef);

  return (
    <div className="app-root">
      {/* The window's title bar: native chrome is transparent (titleBarStyle:
          Overlay), so the traffic lights float over this strip. Empty areas drag
          the window; the folder name stays double-click-to-rename. */}
      <div className="titlebar" data-tauri-drag-region>
        <span className="tb-crumb">
          <span className="tb-icon">
            <Folder size={14} />
          </span>
          {editingTop ? (
            <RenameInput
              className="tb-edit"
              initialValue={activeName}
              onCommit={(v) => {
                rename(activeId, v);
                setEditingTop(false);
              }}
              onCancel={() => setEditingTop(false)}
            />
          ) : (
            <span
              className="tb-name"
              title="Double-click to rename"
              onDoubleClick={() => setEditingTop(true)}
            >
              {activeName}
            </span>
          )}
          {!editingTop && cwdName && cwdName !== activeName && (
            <span className="tb-path">— {cwdName}</span>
          )}
        </span>
        <button
          className={`tb-action${split ? " on" : ""}`}
          title={split ? "Unsplit (⌘D)" : "Split — pair with another session (⌘D)"}
          onClick={toggleSplit}
          {...noFocusSteal}
        >
          <Split size={15} />
        </button>
      </div>

      <UpdateBanner />

      <div className="workspace">
        <SessionRail
          items={items}
          activeId={activeId}
          wantsYou={wantsYou}
          busy={busy}
          expanded={railExpanded}
          width={railWidth}
          onSelect={(id) => {
            const switching = id !== activeId;
            setActiveId(id);
            if (switching) sound.blip();
          }}
          onCreate={newSession}
          onClose={requestClose}
          onToggleMark={toggleMark}
          onClearMarks={clearMarks}
          onToggleExpand={() => {
            // Run the visual first, so a throwing sound can't drop the toggle.
            sound.withVisual(() => setRailExpanded((e) => !e));
            if (railExpanded) sound.panelClose();
            else sound.panelOpen();
          }}
          onRename={rename}
          onOpenSettings={() => setSettingsOpen(true)}
          onCreateIn={(cwd, afterId) => create(cwd, true, afterId)}
          onOpenSubfolders={requestOpenSubfolders}
          onSplitWith={splitWith}
          onUnsplit={unpairSession}
          onCloseOthers={(id) => setConfirmCloseOthers(id)}
          onReorder={reorder}
          onAddDivider={addDivider}
          onRenameDivider={renameDivider}
          onRemoveDivider={removeDivider}
        />
        {/* Directly after the rail: the drag measures the element before it. */}
        {railExpanded && (
          <div className="divider" onMouseDown={startRailDrag}>
            <span className="divider-grip" />
          </div>
        )}

        <div className={`terminals${split ? " split" : ""}`} ref={terminalsRef}>
          {terminalOrder.map((s) => {
            const isLeftPane = s.id === leftId;
            const isRightPane = split && s.id === rightId;
            const visible = split ? isLeftPane || isRightPane : s.id === activeId;
            const isFocused = s.id === activeId;
            return (
              <div
                key={s.id}
                className={`terminal-slot${split && visible && isFocused ? " focused" : ""}`}
                style={
                  split && visible
                    ? {
                        display: "flex",
                        order: isRightPane ? 2 : 0,
                        flex: isLeftPane ? `0 0 ${splitPct}%` : "1 1 0",
                      }
                    : { display: visible ? "block" : "none" }
                }
                onMouseDown={() => {
                  if (split && s.id !== activeId) {
                    setActiveId(s.id);
                    sound.blip();
                  }
                }}
              >
                {split && visible && (
                  <PaneHeader
                    sessions={sessions}
                    currentId={s.id}
                    otherId={isRightPane ? leftId : rightId}
                    focused={isFocused}
                    onPick={(id) => setPaneSession(s.id, id)}
                    onClose={() => requestClose(s.id)}
                  />
                )}
                <TerminalPane
                  sessionId={s.id}
                  visible={visible}
                  active={isFocused && visible}
                  startCwd={s.startCwd}
                  currentCwd={s.cwd}
                  onOpenPath={onOpenPath}
                  onBell={onBell}
                  onSeen={onSeen}
                  onTitle={setDynamic}
                  onCwd={onCwd}
                  onStatusHint={onStatusHint}
                  onActivity={onActivity}
                  onFocusSurface={onFocusSurface}
                  focusSignal={focusNonce}
                  onNewSession={newSession}
                  onToggleSplit={() => toggleSplitRef.current()}
                  onCloseSession={() => requestClose(s.id)}
                  onRequestClose={!split && isFocused ? () => requestClose(s.id) : undefined}
                  resumeAgent={s.resumeAgent}
                  resumeSessionId={s.resumeSessionId}
                  onResumeConsumed={clearResume}
                  startAgent={s.startAgent}
                  onStartConsumed={clearStart}
                />
              </div>
            );
          })}
          {split && (
            <div className="term-divider" style={{ order: 1 }} onMouseDown={startSplitDrag} />
          )}
        </div>

        {panelOpen ? (
          <>
            <div className="divider" onMouseDown={startPanelDrag}>
              <span className="divider-grip" />
            </div>
            <div className="side-panel" style={{ width: panelWidth }}>
              {/* The panel renders arbitrary file content through CodeMirror —
                  the likeliest thing in the app to throw. Boundary it so a bad
                  file can never take the terminal down with it. */}
              <ErrorBoundary what="The file panel" inline>
              <SidePanel
                liveUpdates={watchLive}
                openRequest={openRequest}
                root={browseCwd ?? terminalCwd}
                sessionId={activeId}
                liveSessionIds={sessionIds}
                onFocusSurface={onFocusSurface}
                onOpenInTerminal={openInTerminal}
                onCollapse={() => {
                  sound.withVisual(() => {
                    setPanelOpen(false);
                    focusTerminal();
                  });
                  sound.panelClose();
                }}
              />
              </ErrorBoundary>
            </div>
          </>
        ) : (
          <div className="panel-strip">
            <button
              className="panel-strip-btn expand"
              title="Expand panel"
              onClick={() => {
                sound.withVisual(() => setPanelOpen(true));
                sound.panelOpen();
              }}
              {...noFocusSteal}
            >
              <Chevron size={16} />
            </button>
            <button
              className="panel-strip-btn"
              title="Files"
              onClick={() => {
                sound.withVisual(() => setPanelOpen(true));
                sound.panelOpen();
              }}
              {...noFocusSteal}
            >
              <Folder size={16} />
            </button>
            <button
              className="panel-strip-btn"
              title="Editor"
              onClick={() => {
                sound.withVisual(() => setPanelOpen(true));
                sound.panelOpen();
                onFocusSurface("editor");
              }}
              {...noFocusSteal}
            >
              <Pencil size={15} />
            </button>
          </div>
        )}
      </div>

      {needsDefaultFolder && (
        <FirstRunModal
          onChoose={(path) => {
            update({ defaultCwd: path });
            // Move the already-spawned first shell there right away (fresh prompt).
            ptyCd(activeId, path).catch(() => {});
            focusTerminal();
          }}
        />
      )}
      {settingsOpen && (
        <SettingsModal
          onClose={() => {
            setSettingsOpen(false);
            focusTerminal();
          }}
        />
      )}
      {confirmClose && (
        <ConfirmModal
          title="Close session?"
          message={`“${displayName(confirmClose)}” and its running process will be terminated.`}
          confirmLabel="Close session"
          danger
          onCancel={() => {
            setConfirmClose(null);
            focusTerminal();
          }}
          onConfirm={() => {
            close(confirmClose.id);
            markClosed(confirmClose.id);
            setConfirmClose(null);
            focusTerminal();
            sound.closeSession();
          }}
        />
      )}
      {subfolders && (
        <SubfoldersModal
          parent={subfolders.parent}
          folders={subfolders.folders}
          error={subfolders.error}
          onCancel={() => {
            setSubfolders(null);
            focusTerminal();
          }}
          onOpen={(chosen, agent) => {
            createMany(
              chosen.map((f) => ({ cwd: f.path, name: f.name, startAgent: agent ?? undefined })),
              subfolders.afterId
            );
            setSubfolders(null);
            focusTerminal();
            sound.create(); // after the action, like every other sound here
          }}
        />
      )}
      {confirmCloseOthers && (
        <ConfirmModal
          title="Close other sessions?"
          message={`Every session except this one — and their running processes — will be terminated.`}
          confirmLabel="Close others"
          danger
          onCancel={() => {
            setConfirmCloseOthers(null);
            focusTerminal();
          }}
          onConfirm={() => {
            closeOthers(confirmCloseOthers);
            setConfirmCloseOthers(null);
            focusTerminal();
            sound.closeSession();
          }}
        />
      )}
    </div>
  );
}
