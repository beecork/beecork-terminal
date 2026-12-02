/** An agent that starts by itself ("Open subfolders as sessions") is typed into
 *  its session's first shell only once the shell has settled (TerminalPane,
 *  `START_SETTLE_MS`). Until then anything else written to that shell goes in
 *  FRONT of it, and the name is then typed onto the end of that text and run
 *  with Enter: a paste of `git status` became `git statusclaude`. A key press
 *  is handled inside the pane (`onKey`), but text also reaches the shell without
 *  one, so every writer has to know.
 *
 *  - Inside the pane: a paste, an IME composition — `onData` without `onKey`
 *    (`isTypedText` tells them from the terminal's own replies).
 *  - Outside it, from App, straight to the backend: a file dropped on the window
 *    (`pty_insert_paths`) and the file panel's "open in terminal" (`pty_cd`).
 *    For those the pane registers the start it is holding (`holdStart`), and
 *    App asks before it writes. */

type Held = { typeNow: () => void };

const held = new Map<string, Held>();

/** The pane holds a start for `id`. Returns the release, which only removes
 *  this hold (a remounted pane may already hold a newer one). */
export function holdStart(id: string, typeNow: () => void): () => void {
  const h: Held = { typeNow };
  held.set(id, h);
  return () => {
    if (held.get(id) === h) held.delete(id);
  };
}

/** Is an agent still waiting to be typed into this session's shell? */
export function startPending(id: string): boolean {
  return held.has(id);
}

/** About to type text for the user into this session's shell: the waiting agent
 *  goes first, and the text follows it — as a key press does. */
export function startBeforeInput(id: string): void {
  held.get(id)?.typeNow();
}

/** Is this `onData` payload text the user is entering (and not the terminal
 *  answering a query)? xterm's replies — device attributes, cursor position,
 *  focus in/out, colour queries — all begin with ESC; text pasted or composed
 *  does not, except a paste wrapped for a shell that asked for bracketed
 *  paste, which begins with `ESC [200~`. */
export function isTypedText(data: string): boolean {
  return !data.startsWith("\x1b") || data.startsWith("\x1b[200~");
}
