import { useEffect, useRef, useState } from "react";
import { basename } from "../lib/paths";
import { usePersistedState } from "../lib/persist";
import { isStartAgent, START_AGENTS, type StartAgent } from "../lib/sessions";

interface Folder {
  name: string;
  path: string;
}

interface Props {
  /** the folder whose subfolders are on offer */
  parent: string;
  /** its subfolders that no session is in yet, in listing order */
  folders: Folder[];
  /** set when the folder could not be read at all */
  error?: string;
  onCancel: () => void;
  /** the folders the user kept ticked, and the agent to start in each (or none) */
  onOpen: (folders: Folder[], agent: StartAgent | null) => void;
}

/** What a button says; the command typed is `startCommand`'s, not this. */
const AGENT_LABEL: Record<StartAgent, string> = {
  claude: "claude",
  codex: "codex",
  agy: "antigravity",
};

/** What the "start in each" choice is stored as when it is "nothing". */
const NO_AGENT = "none";

/**
 * "Open subfolders as sessions": pick which of a folder's subfolders become
 * sessions, and what starts in them.
 *
 * It is a pick-list and not a yes/no because the folder this is used on is a
 * folder of projects, and such a folder holds more than anyone wants open at
 * once: nothing starts ticked, the user ticks what they need, and "All" ticks the lot in one click.
 *
 * The agent is a CHOICE because the app is not tied to one. It is offered from
 * the allowlist and nothing else (see `startCommand`): whatever is picked here
 * is later typed into a shell with nobody watching. The last pick is
 * remembered, so someone who always uses the same agent chooses it once.
 */
export default function SubfoldersModal({ parent, folders, error, onCancel, onOpen }: Props) {
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const [agent, setAgent] = usePersistedState<StartAgent | null>(
    "beecork.subfolderAgent",
    START_AGENTS[0],
    // Storage is untrusted: anything but a known agent or "nothing" is the default.
    (raw) => (isStartAgent(raw) ? raw : raw === NO_AGENT ? null : START_AGENTS[0]),
    (v) => v ?? NO_AGENT
  );

  const chosen = folders.filter((f) => picked.has(f.path));
  const all = chosen.length === folders.length;

  // A checkbox has no "some" attribute; the mixed state is a DOM property only.
  const allRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (allRef.current) allRef.current.indeterminate = chosen.length > 0 && !all;
  }, [chosen.length, all]);

  // Escape only, as in ConfirmModal (and for its reason): Enter belongs to
  // whichever button has focus.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        onCancel();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  function toggle(path: string) {
    setPicked((prev) => {
      const next = new Set(prev);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  }

  const name = basename(parent);
  const nothingToOffer = !!error || folders.length === 0;

  return (
    <div className="modal-overlay" onClick={onCancel}>
      <div className="modal subfolders" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span>Open subfolders as sessions</span>
        </div>
        <div className="modal-body">
          {error ? (
            <>
              <p className="confirm-msg">Could not read “{name}”.</p>
              <p className="modal-error">{error}</p>
            </>
          ) : folders.length === 0 ? (
            <p className="confirm-msg">
              “{name}” has no subfolder without a session. Folders whose name starts with a dot
              are not offered.
            </p>
          ) : (
            <>
              <div className="setting-row">
                <span className="setting-label">
                  Folders in “{name}” with no session yet — one new session for each ticked
                </span>
                <div className="subfolder-list">
                  {folders.length > 1 && (
                    <label className="subfolder-row subfolder-all">
                      <input
                        ref={allRef}
                        type="checkbox"
                        className="setting-check"
                        checked={all}
                        onChange={() =>
                          setPicked(all ? new Set() : new Set(folders.map((f) => f.path)))
                        }
                      />
                      <span>All {folders.length}</span>
                    </label>
                  )}
                  {folders.map((f) => (
                    <label key={f.path} className="subfolder-row" title={f.path}>
                      <input
                        type="checkbox"
                        className="setting-check"
                        checked={picked.has(f.path)}
                        onChange={() => toggle(f.path)}
                      />
                      <span className="subfolder-name">{f.name}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div className="setting-row">
                <span className="setting-label">
                  Start in each — by itself, the first time you open the session
                </span>
                <div className="folder-row">
                  <button
                    className={`btn ${agent === null ? "primary" : "ghost"}`}
                    aria-pressed={agent === null}
                    onClick={() => setAgent(null)}
                  >
                    Nothing
                  </button>
                  {START_AGENTS.map((a) => (
                    <button
                      key={a}
                      className={`btn ${agent === a ? "primary" : "ghost"}`}
                      aria-pressed={agent === a}
                      onClick={() => setAgent(a)}
                    >
                      {AGENT_LABEL[a]}
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}
        </div>
        <div className="modal-actions">
          {nothingToOffer ? (
            <button className="btn primary" autoFocus onClick={onCancel}>
              Close
            </button>
          ) : (
            <>
              <button className="btn ghost" onClick={onCancel}>
                Cancel
              </button>
              <button
                className="btn primary"
                autoFocus
                disabled={chosen.length === 0}
                onClick={() => onOpen(chosen, agent)}
              >
                {chosen.length === 1 ? "Open 1 session" : `Open ${chosen.length} sessions`}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
