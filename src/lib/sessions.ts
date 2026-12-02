import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { basename } from "./paths";
import { lsGet, lsSet } from "./persist";

/** Only the primary ("main") window owns the persisted session layout. A ⌘N
 *  window loads the same origin — hence the same localStorage — so if it also
 *  restored these sessions it would re-open shells under their *same ids*, and
 *  `pty_spawn`'s same-id takeover would reap (SIGHUP) the main window's live
 *  shells out from under it. Secondary windows therefore start with their own
 *  fresh session and don't touch the shared layout. Defaults to `true` off-Tauri
 *  (tests) so the restore path stays exercised. */
const IS_MAIN_WINDOW: boolean = (() => {
  try {
    const label = getCurrentWindow().label;
    return !label || label === "main";
  } catch {
    return true;
  }
})();

/** The user's own colour marks. Their MEANING is the user's — "waiting for
 *  merge", "waiting for deploy", "want to close this" — so the app never names
 *  them, only carries them.
 *
 *  Deliberately NOT amber or blue: the rail's status dot already uses amber for
 *  "needs you" (pulsing — the most important signal in the app) and blue for
 *  "busy". A user mark in either colour would be misread at a glance, which is
 *  the one thing a marking system must not do. */
export const MARKS = ["red", "green", "purple", "teal"] as const;
export type Mark = (typeof MARKS)[number];

/** Storage is untrusted input, exactly like `resumeAgent` below: validate on
 *  READ, not only on write. Guarding the write alone would still surface a bad
 *  value on the very next launch, because restore runs first. */
export function isMark(v: unknown): v is Mark {
  return typeof v === "string" && (MARKS as readonly string[]).includes(v);
}

export interface Session {
  id: string;
  /** default base name, e.g. "Session 1" */
  name: string;
  /** live title from the terminal (OSC title escape), if any */
  dynamic?: string;
  /** user-chosen name, overrides everything */
  custom?: string;
  /** the session's current working directory (follows `cd`) */
  cwd?: string;
  /** the command running at the prompt, e.g. "claude" (undefined when idle) */
  running?: string;
  /** directory the shell should start in (inherited from the active session) */
  startCwd?: string;
  /** the session this one is paired with in split view (symmetric + remembered) */
  partner?: string;
  /** live conversation id of the running agent (from the status poll) — persisted
   *  so a relaunch can resume THIS chat, not whichever agent ran last */
  agentId?: string;
  /** on a restored session, the agent that was running — we offer to resume it */
  resumeAgent?: string;
  /** on a restored session, that agent's specific conversation id to resume */
  resumeSessionId?: string;
  /** the user's own colour marks — several at once, order-insensitive. Absent
   *  rather than `[]` when unmarked, so it costs nothing in storage. */
  marks?: Mark[];
  /** an agent to start in this session BY ITSELF, once, when its shell first
   *  comes up — set only by "Open subfolders as sessions", where the user chose
   *  it in the dialog. Cleared the moment the pane takes it (see `spawn` in
   *  TerminalPane). Persisted, because a pane starts its shell only when first
   *  shown: a session not opened yet must keep its promise across a relaunch. */
  startAgent?: StartAgent;
}

/** Toggle one mark on a session's set. Pure and order-preserving (marks render
 *  in `MARKS` order regardless, but a stable array keeps React keys stable). */
export function toggleMarkIn(marks: Mark[] | undefined, mark: Mark): Mark[] | undefined {
  const had = marks?.includes(mark) ?? false;
  const next = had ? (marks ?? []).filter((m) => m !== mark) : [...(marks ?? []), mark];
  // Absent, not empty — see the field's doc.
  return next.length ? next : undefined;
}

/** A named section divider in the rail — a `── name ──` line between sessions. */
export interface Divider {
  kind: "divider";
  id: string;
  /** section label; empty renders as a plain line */
  name: string;
}

/** A row in the session rail. Dividers live IN the ordered list, so grouping is
 *  emergent from order: the sessions between two dividers form a section, and
 *  dragging a session across a divider (or the divider itself) re-sections. */
export type RailItem = Session | Divider;

export function isDivider(item: RailItem): item is Divider {
  return "kind" in item && (item as Divider).kind === "divider";
}

/**
 * Agents we know how to resume — and the ONLY values the Resume pill may offer.
 *
 * `agent` is captured from the foreground process name, and `classify_command`
 * (pty.rs) returns the basename of whatever was running: `vim`, `htop`, `npm`.
 * Without this gate, quitting inside vim restored a "⟳ Resume vim" pill that
 * typed `vim --continue` into the shell and pressed Enter for you. It is also
 * the set whose conversation id the backend can resolve at all —
 * `resolve_agent_session` (agents.rs) has match arms for exactly these two.
 */
const RESUMABLE = ["claude", "codex"] as const;
export type ResumableAgent = (typeof RESUMABLE)[number];

export function isResumableAgent(agent: string | undefined): agent is ResumableAgent {
  return !!agent && (RESUMABLE as readonly string[]).includes(agent);
}

/** Set form, for the status poll's eager agent-id window. */
export const RESUMABLE_AGENTS: ReadonlySet<string> = new Set(RESUMABLE);

/**
 * The shell command that resumes an agent, or `null` when we don't know how —
 * which is also the signal not to offer a Resume pill at all. With a specific
 * `sessionId` we resume THAT conversation (`claude --resume <id>`) so each tab
 * reopens its own chat; without one we fall back to "continue the latest", the
 * best we can do when the id was never captured.
 *
 * There is deliberately no generic `<agent> --continue` fallback: this string is
 * written to the pty with a trailing Enter, so it may only ever be built from a
 * name on the allowlist. (`aider --continue` was never a real flag either — the
 * old fallback offered commands that don't exist.) The `Record<ResumableAgent, …>`
 * maps make adding an agent a compile error until both forms are spelled out.
 */
export function resumeCommand(agent: string, sessionId?: string): string | null {
  if (!isResumableAgent(agent)) return null;
  const withId: Record<ResumableAgent, (id: string) => string> = {
    claude: (id) => `claude --resume ${id}`,
    codex: (id) => `codex resume ${id}`,
  };
  const latest: Record<ResumableAgent, string> = {
    claude: "claude --continue",
    codex: "codex resume",
  };
  return sessionId ? withId[agent](sessionId) : latest[agent];
}

/** The agents "Open subfolders as sessions" can start, in the order its dialog
 *  offers them: an allowlist of its own (the resume one plus `agy`) —
 *  the only names this app will ever type into a shell and press Enter on. */
const STARTABLE = ["claude", "codex", "agy"] as const;
export type StartAgent = (typeof STARTABLE)[number];
export function isStartAgent(agent: string | undefined): agent is StartAgent {
  return !!agent && (STARTABLE as readonly string[]).includes(agent);
}
/** Can be STARTED but not resumed: `agy` (Antigravity) has no resolver in the
 *  backend, so it is deliberately absent from RESUMABLE. */
export const START_AGENTS: readonly StartAgent[] = STARTABLE;

/**
 * The line that starts an agent from scratch, or `null` for anything not on the
 * allowlist. Same rule as `resumeCommand`: the string is written to the pty
 * with a trailing Enter, and here nobody even clicks first, so a stored value
 * the allowlist does not know must come out as "type nothing".
 */
export function startCommand(agent: string | undefined): string | null {
  if (!isStartAgent(agent)) return null;
  const start: Record<StartAgent, string> = { claude: "claude", codex: "codex", agy: "agy" };
  return start[agent];
}

/** One folder, however it was spelled: either separator, no trailing one, any
 *  case. Case is ignored on every platform: Windows and a default macOS volume
 *  do, and there a shell reports its folder in whatever case `cd` was typed
 *  with. The price is on a case-sensitive volume, where a folder whose name
 *  differs from an open session's ONLY by case is left out of the offer. */
function folderKey(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** Are these one folder, however spelled (`folderKey`)? Windows reports a
 *  shell's folder with a trailing separator (`C:\work\app\`) where the app
 *  stores it without one, so a plain `===` saw the folder "move" the moment the
 *  first status poll landed. */
export function sameFolder(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return a === b;
  return folderKey(a) === folderKey(b);
}

/**
 * The subfolders "Open subfolders as sessions" offers, in listing order: real
 * directories only (the listing does not follow links), no dot-folders, and
 * none that a session is already sitting in — so asking twice, or asking from
 * a folder some of whose projects are open, never offers a duplicate.
 * `sessionFolders` is every session's folder; a session with none is skipped.
 */
export function subfolderTargets(
  entries: { name: string; path: string; is_dir: boolean }[],
  sessionFolders: (string | undefined)[]
): { name: string; path: string }[] {
  const open = new Set(sessionFolders.filter((c): c is string => !!c).map(folderKey));
  return entries
    .filter((e) => e.is_dir && !e.name.startsWith(".") && !open.has(folderKey(e.path)))
    .map((e) => ({ name: e.name, path: e.path }));
}

/** The name a terminal title gives a session — "" when it gives none.
 *
 *  A Windows console is never untitled. Until a program sets a title it reports
 *  the path of the program it hosts (`C:\WINDOWS\system32\cmd.exe`, or
 *  PowerShell's), and cmd appends ` - <command>` to that while one runs. The
 *  path is a placeholder, not a title — but `displayName` ranks ANY title above
 *  the folder, so on Windows every tab was named after its shell and none after
 *  where it was. So the placeholder counts as no title, which lets the folder
 *  name the tab, and of cmd's form only the command is kept.
 *
 *  Everything else passes through untouched — including an elevated console's
 *  `Administrator: C:\…\cmd.exe`, where that prefix is the only sign on the tab
 *  that it is elevated.
 *
 *  The `s` flag is not decoration. A title is terminal output, so hostile
 *  input, and xterm lets one run to megabytes: without it `(.+)` stops at a
 *  U+2028, `$` fails, and a title built of repeated `.exe - x` is rescanned
 *  from every one of them — quadratic, on the UI thread. */
export function nameFromTitle(title: string): string {
  const placeholder = /^(?:[a-z]:[\\/]|\\\\).*?\.exe(?: - (.+))?$/is.exec(title.trim());
  return placeholder ? (placeholder[1] ?? "") : title;
}

/** Priority: your rename → terminal title → running tool → folder → base name. */
export function displayName(s: Session): string {
  return s.custom || s.dynamic || s.running || (s.cwd ? basename(s.cwd) : "") || s.name;
}

/**
 * Should a background session light its attention dot? True only when a command
 * that WAS running has now finished (running → idle) in a session you're not
 * looking at — "come look, it's done". The first observation (was === undefined)
 * and a command merely starting (idle → running) never trigger it.
 */
export function wantsAttention(
  was: string | undefined,
  now: string | undefined,
  isActive: boolean
): boolean {
  return !isActive && !!was && !now;
}

/** Which sessions the split view shows, and in which pane. */
export interface SplitLayout {
  /** the session in the left pane (always the focused one, or its partner) */
  leftId: string;
  /** the right pane's session, or null when not split */
  rightId: string | null;
  /** sessions on screen right now — both panes when split, else just the focused one */
  visibleIds: string[];
}

/**
 * Work out the split layout from the focused session and the pairing recorded on
 * it. A pair is symmetric and lives on the session (`partner`), so it survives a
 * relaunch, and left/right order follows RAIL POSITION rather than which pane you
 * happen to be focused on — otherwise the two panes would swap places every time
 * you clicked between them.
 *
 * A stale `partner` (self-pairing, or pointing at a session that has since
 * closed) degrades to "not split" rather than rendering an empty pane. Pure, so
 * it's unit-tested.
 */
export function splitLayout(sessions: Session[], activeId: string): SplitLayout {
  const active = sessions.find((s) => s.id === activeId);
  const partnerId =
    active?.partner && active.partner !== activeId && sessions.some((s) => s.id === active.partner)
      ? active.partner
      : null;
  if (!partnerId) return { leftId: activeId, rightId: null, visibleIds: [activeId] };
  const ai = sessions.findIndex((s) => s.id === activeId);
  const pi = sessions.findIndex((s) => s.id === partnerId);
  const [leftId, rightId] = ai <= pi ? [activeId, partnerId] : [partnerId, activeId];
  return { leftId, rightId, visibleIds: [leftId, rightId] };
}

function uid(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return "sid-" + Math.random().toString(36).slice(2) + Date.now();
  }
}

/**
 * Move `id` to just before `beforeId` (or to the end when `beforeId` is null) —
 * the drag-to-reorder primitive, shared by sessions and dividers. Returns the
 * SAME array (no re-render) when already in place or an id is unknown.
 */
export function moveBefore<T extends { id: string }>(
  list: T[],
  id: string,
  beforeId: string | null
): T[] {
  if (id === beforeId) return list;
  const from = list.findIndex((x) => x.id === id);
  if (from < 0) return list;
  const inPlace = beforeId === null ? from === list.length - 1 : list[from + 1]?.id === beforeId;
  if (inPlace) return list;
  const without = [...list.slice(0, from), ...list.slice(from + 1)];
  const idx = beforeId === null ? without.length : without.findIndex((x) => x.id === beforeId);
  if (idx < 0) return list;
  return [...without.slice(0, idx), list[from], ...without.slice(idx)];
}

const isSession = (i: RailItem): i is Session => !isDivider(i);

/**
 * Update one rail item's fields, returning the SAME array (referentially) when
 * every field already holds that value — so React can bail out of the render.
 * The frequent poll-driven setters (cwd/running) would otherwise allocate a
 * fresh array every tick and re-render the whole app for no change.
 *
 * Generic over the row type so sessions and dividers share one implementation:
 * the two hand-rolled copies had to be kept in step by hand, and only the
 * session one had the bail-out.
 */
function patchItem<T extends RailItem>(
  prev: RailItem[],
  id: string,
  is: (i: RailItem) => i is T,
  patch: Partial<T>
): RailItem[] {
  const i = prev.findIndex((x) => x.id === id && is(x));
  if (i < 0) return prev;
  const cur = prev[i] as T;
  const keys = Object.keys(patch) as (keyof T)[];
  if (keys.every((k) => cur[k] === patch[k])) return prev;
  const next = [...prev];
  next[i] = { ...cur, ...patch };
  return next;
}

const patchSession = (prev: RailItem[], id: string, patch: Partial<Session>) =>
  patchItem(prev, id, isSession, patch);

const patchDivider = (prev: RailItem[], id: string, patch: Partial<Divider>) =>
  patchItem(prev, id, isDivider, patch);

const PERSIST_KEY = "beecork.sessions.v1";

interface PersistedSession {
  id: string;
  name: string;
  custom?: string;
  cwd?: string;
  partner?: string;
  /** the agent detected running when we saved — used later to offer "Resume". */
  agent?: string;
  /** that agent's conversation id when we saved — so Resume reopens this chat. */
  agentSession?: string;
  /** the user's colour marks. Filtered through `isMark` on read. */
  marks?: string[];
  /** an agent still waiting to be started in a session not opened yet (see
   *  `startAgent`). Filtered through the allowlist on read. */
  start?: string;
}
interface PersistedDivider {
  kind: "divider";
  id: string;
  name: string;
}
/** Divider rows carry `kind: "divider"`; pre-divider saves have no `kind` field
 *  and load unchanged as sessions, so the storage key doesn't need bumping. */
type PersistedItem = PersistedSession | PersistedDivider;
interface PersistedState {
  sessions: PersistedItem[];
  activeId: string;
  nextNum: number;
}

function isPersistedDivider(i: PersistedItem): i is PersistedDivider {
  return "kind" in i && (i as PersistedDivider).kind === "divider";
}

/** Read the saved session layout (null on first run / disabled / corrupt storage
 *  / a secondary window, which never adopts the shared layout). */
function loadSessions(): PersistedState | null {
  if (!IS_MAIN_WINDOW) return null;
  const raw = lsGet(PERSIST_KEY);
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as PersistedState;
    if (
      p &&
      Array.isArray(p.sessions) &&
      p.sessions.some((s) => !isPersistedDivider(s)) &&
      typeof p.activeId === "string"
    ) {
      return p;
    }
  } catch {
    /* corrupt — ignore and start fresh */
  }
  return null;
}

export function useSessions() {
  // Restore the previous layout once (sessions, names, cwds, split pairing,
  // dividers); each pane re-opens its shell in the saved cwd via startCwd.
  // `running`/`dynamic` are live-only and intentionally not restored.
  const [initial] = useState(() => {
    const restored = loadSessions();
    if (restored) {
      const items: RailItem[] = restored.sessions.map((s) => {
        if (isPersistedDivider(s)) return { kind: "divider" as const, id: s.id, name: s.name };
        return {
          id: s.id,
          name: s.name,
          custom: s.custom,
          cwd: s.cwd,
          startCwd: s.cwd,
          partner: s.partner,
          // Only trust a saved `agent` we know how to resume. Older saves (and
          // any future backend relabelling) can hold a plain foreground command
          // like "vim" — and guarding only the WRITE would leave those offering a
          // bogus pill on the very next launch, since restore runs first. The
          // conversation id goes with it: it means nothing without its agent.
          // Same rule as `resumeAgent`: storage is untrusted, so keep only marks
          // this build knows. A value from a future build (or a hand-edited
          // localStorage) is dropped rather than rendered as a stray colour.
          marks: s.marks?.filter(isMark).length ? s.marks.filter(isMark) : undefined,
          resumeAgent: isResumableAgent(s.agent) ? s.agent : undefined,
          resumeSessionId: isResumableAgent(s.agent) ? s.agentSession : undefined,
          // And the same again: this one is typed with nobody clicking, so a
          // stored name the allowlist does not know must never survive the read.
          startAgent: isStartAgent(s.start) ? s.start : undefined,
        };
      });
      const first = items.find((i) => !isDivider(i)) as Session;
      const activeId = items.some((i) => !isDivider(i) && i.id === restored.activeId)
        ? restored.activeId
        : first.id;
      return { items, activeId, nextNum: restored.nextNum ?? 2 };
    }
    const id = uid();
    return { items: [{ id, name: "Session 1" }] as RailItem[], activeId: id, nextNum: 2 };
  });

  const nextNum = useRef(initial.nextNum);
  const [items, setItems] = useState<RailItem[]>(initial.items);
  const [activeId, setActiveId] = useState<string>(initial.activeId);

  // The sessions in display order, dividers stripped — what everything outside
  // the rail consumes. Stable (same array) as long as `items` doesn't change.
  const sessions = useMemo(() => items.filter((i): i is Session => !isDivider(i)), [items]);

  useEffect(() => {
    if (sessions.length && !sessions.some((s) => s.id === activeId)) {
      setActiveId(sessions[0].id);
    }
  }, [sessions, activeId]);

  // Persist the layout so a relaunch restores your sessions. Runs only on real
  // changes (patchSession keeps the poll from churning the list). Secondary
  // windows never write it — their sessions are ephemeral and must not clobber
  // the main window's saved layout.
  useEffect(() => {
    if (!IS_MAIN_WINDOW) return;
    lsSet(
      PERSIST_KEY,
      JSON.stringify({
        sessions: items.map((i) =>
          isDivider(i)
            ? { kind: "divider" as const, id: i.id, name: i.name }
            : {
                id: i.id,
                name: i.name,
                custom: i.custom,
                cwd: i.cwd,
                partner: i.partner,
                // Never persist a non-agent foreground command as something to
                // resume (JSON.stringify drops the undefined key entirely).
                agent: isResumableAgent(i.running ?? i.resumeAgent)
                  ? (i.running ?? i.resumeAgent)
                  : undefined,
                agentSession: i.agentId ?? i.resumeSessionId,
                marks: i.marks,
                start: i.startAgent,
              }
        ),
        activeId,
        nextNum: nextNum.current,
      } satisfies PersistedState)
    );
  }, [items, activeId]);

  // Returns the new session's id. `activate` (default true) also switches to it;
  // pass false to create a session without stealing focus (e.g. a split pane).
  // `afterId` inserts the session right below that rail item (so a session spawned
  // from another lands in the same section) instead of at the end of the list.
  const create = useCallback((startCwd?: string, activate = true, afterId?: string): string => {
    const s: Session = { id: uid(), name: `Session ${nextNum.current++}`, startCwd };
    setItems((prev) => {
      const at = afterId ? prev.findIndex((i) => i.id === afterId) : -1;
      return at < 0 ? [...prev, s] : [...prev.slice(0, at + 1), s, ...prev.slice(at + 1)];
    });
    if (activate) setActiveId(s.id);
    return s.id;
  }, []);

  // Several sessions at once, one per folder, in order, right below `afterId`
  // ("Open subfolders as sessions"). Nothing is activated: the user stays where
  // they are, and each pane starts its shell when first shown, like any other.
  //
  // Each is named after its folder (`custom`): they exist to be told apart, and
  // a terminal title would otherwise name them all after the agent. And each is
  // given its `cwd` straight away, not only `startCwd`. Until a pane is shown no
  // shell exists to report a folder, and the layout saves `cwd`, so without it
  // a session not opened before a relaunch came back in the default folder.
  const createMany = useCallback(
    (
      specs: { cwd: string; name: string; startAgent?: StartAgent }[],
      afterId?: string
    ): string[] => {
      const made: Session[] = specs.map((sp) => ({
        id: uid(),
        name: `Session ${nextNum.current++}`,
        custom: sp.name,
        cwd: sp.cwd,
        startCwd: sp.cwd,
        startAgent: sp.startAgent,
      }));
      if (!made.length) return [];
      setItems((prev) => {
        const at = afterId ? prev.findIndex((i) => i.id === afterId) : -1;
        return at < 0
          ? [...prev, ...made]
          : [...prev.slice(0, at + 1), ...made, ...prev.slice(at + 1)];
      });
      return made.map((s) => s.id);
    },
    []
  );

  const close = useCallback((id: string) => {
    setItems((prev) => {
      const next = prev
        .filter((i) => i.id !== id)
        // dissolve any pair that included the closed session (keeps it symmetric)
        .map((i) => (!isDivider(i) && i.partner === id ? { ...i, partner: undefined } : i));
      // dividers may remain, but there must always be at least one session
      return next.some((i) => !isDivider(i))
        ? next
        : [...next, { id: uid(), name: `Session ${nextNum.current++}` }];
    });
  }, []);

  const rename = useCallback((id: string, custom: string) => {
    setItems((prev) => patchSession(prev, id, { custom: custom.trim() || undefined }));
  }, []);

  /** Toggle one of the user's colour marks on a session. Several can be set at
   *  once — they are independent flags whose meaning is the user's, not ours. */
  const toggleMark = useCallback((id: string, mark: Mark) => {
    setItems((prev) =>
      prev.map((i) =>
        !isDivider(i) && i.id === id ? { ...i, marks: toggleMarkIn(i.marks, mark) } : i
      )
    );
  }, []);

  /** Clear every mark on a session (the context menu's "Clear marks"). */
  const clearMarks = useCallback((id: string) => {
    setItems((prev) => patchSession(prev, id, { marks: undefined }));
  }, []);

  const setDynamic = useCallback((id: string, dynamic: string) => {
    setItems((prev) => patchSession(prev, id, { dynamic: dynamic.trim() || undefined }));
  }, []);

  const setCwd = useCallback((id: string, cwd: string) => {
    setItems((prev) => patchSession(prev, id, { cwd }));
  }, []);

  const setRunning = useCallback((id: string, running: string | undefined) => {
    setItems((prev) => patchSession(prev, id, { running }));
  }, []);

  // The running agent's conversation id (from the status poll), persisted so a
  // relaunch resumes this tab's own chat.
  const setAgentId = useCallback((id: string, agentId: string | undefined) => {
    setItems((prev) => patchSession(prev, id, { agentId }));
  }, []);

  // Dismiss a restored session's "Resume" offer (they resumed it, or started
  // typing their own thing) — clears both the agent and its saved conversation id.
  const clearResume = useCallback((id: string) => {
    setItems((prev) =>
      patchSession(prev, id, { resumeAgent: undefined, resumeSessionId: undefined })
    );
  }, []);

  // The pane has taken the session's start-by-itself agent (it is about to type
  // it, or has given up on it): drop it, so nothing can start it a second time.
  const clearStart = useCallback((id: string) => {
    setItems((prev) => patchSession(prev, id, { startAgent: undefined }));
  }, []);

  // Pair two sessions for split view. Symmetric and degree-≤1: each session has
  // at most one partner, so pairing a or b dissolves whatever they were paired
  // with before.
  const pairSessions = useCallback((a: string, b: string) => {
    if (a === b) return;
    setItems((prev) => {
      const oldA = (prev.find((i) => i.id === a) as Session | undefined)?.partner;
      const oldB = (prev.find((i) => i.id === b) as Session | undefined)?.partner;
      return prev.map((i) => {
        if (isDivider(i)) return i;
        if (i.id === a) return { ...i, partner: b };
        if (i.id === b) return { ...i, partner: a };
        if (i.id === oldA || i.id === oldB) return { ...i, partner: undefined };
        return i;
      });
    });
  }, []);

  // Drag-to-reorder in the rail: move an item (session OR divider) to just before
  // `beforeId` (or to the end when `beforeId` is null). The array order IS the
  // display order and the collapsed number, and it's persisted, so reordering
  // renumbers and survives relaunch.
  const reorder = useCallback((id: string, beforeId: string | null) => {
    setItems((prev) => moveBefore(prev, id, beforeId));
  }, []);

  // Dissolve `id`'s pair (clears both sides).
  const unpairSession = useCallback((id: string) => {
    setItems((prev) => {
      const other = (prev.find((i) => i.id === id) as Session | undefined)?.partner;
      return prev.map((i) =>
        !isDivider(i) && (i.id === id || i.id === other) ? { ...i, partner: undefined } : i
      );
    });
  }, []);

  // Insert a new divider before `beforeId` (null = at the end of the list).
  // Returns its id so the rail can drop straight into rename mode.
  const addDivider = useCallback((beforeId: string | null): string => {
    const d: Divider = { kind: "divider", id: uid(), name: "" };
    setItems((prev) => {
      const idx = beforeId === null ? prev.length : prev.findIndex((i) => i.id === beforeId);
      return idx < 0 ? [...prev, d] : [...prev.slice(0, idx), d, ...prev.slice(idx)];
    });
    return d.id;
  }, []);

  const renameDivider = useCallback((id: string, name: string) => {
    setItems((prev) => patchDivider(prev, id, { name: name.trim() }));
  }, []);

  // Removing a divider destroys nothing — its sections just merge.
  const removeDivider = useCallback((id: string) => {
    setItems((prev) =>
      prev.some((i) => isDivider(i) && i.id === id) ? prev.filter((i) => i.id !== id) : prev
    );
  }, []);

  return {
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
  };
}
