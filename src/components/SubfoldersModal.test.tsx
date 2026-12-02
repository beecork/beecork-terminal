// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, cleanup, fireEvent } from "@testing-library/react";
import SubfoldersModal from "./SubfoldersModal";

const folders = [
  { name: "exp1", path: "C:\\Coding\\exp1" },
  { name: "exp2", path: "C:\\Coding\\exp2" },
  { name: "exp3", path: "C:\\Coding\\exp3" },
];
const AGENT_KEY = "beecork.subfolderAgent";

const show = (over: Partial<Parameters<typeof SubfoldersModal>[0]> = {}) => {
  const onOpen = vi.fn();
  const onCancel = vi.fn();
  const view = render(
    <SubfoldersModal
      parent="C:\Coding"
      folders={folders}
      onOpen={onOpen}
      onCancel={onCancel}
      {...over}
    />
  );
  const q = view.container;
  return {
    ...view,
    onOpen,
    onCancel,
    /** the tick box of one folder, by name */
    box: (name: string) =>
      [...q.querySelectorAll<HTMLLabelElement>(".subfolder-row")]
        .find((r) => r.textContent === name)!
        .querySelector("input")!,
    all: () => q.querySelector<HTMLInputElement>(".subfolder-all input")!,
    /** the "start in each" buttons, and the two at the bottom */
    button: (label: string | RegExp) =>
      [...q.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
        typeof label === "string" ? b.textContent === label : label.test(b.textContent ?? "")
      )!,
  };
};

describe("SubfoldersModal", () => {
  // Vitest runs without globals here, so RTL cannot auto-register its cleanup.
  beforeEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("offers every folder unticked, and will not open until one is ticked", () => {
    const m = show();
    expect(folders.some((f) => m.box(f.name).checked)).toBe(false);
    expect(m.all().checked).toBe(false);
    const open = m.button("Open 0 sessions");
    expect(open.disabled).toBe(true);
    fireEvent.click(open);
    expect(m.onOpen).not.toHaveBeenCalled();
  });

  it("opens only what was ticked, in listing order", () => {
    const m = show();
    fireEvent.click(m.box("exp3"));
    fireEvent.click(m.box("exp1"));
    expect(m.all().checked).toBe(false);
    expect(m.all().indeterminate).toBe(true); // some, not all
    fireEvent.click(m.button("Open 2 sessions"));
    expect(m.onOpen).toHaveBeenCalledWith([folders[0], folders[2]], "claude");
  });

  // The case the list exists for: a folder of thirty projects of which five are
  // wanted, and also the one where all of them are.
  it("ticks and clears everything from the All row", () => {
    const m = show();
    fireEvent.click(m.all());
    expect(folders.every((f) => m.box(f.name).checked)).toBe(true);
    fireEvent.click(m.button("Open 3 sessions"));
    expect(m.onOpen).toHaveBeenCalledWith(folders, "claude");

    fireEvent.click(m.all()); // all -> none
    expect(folders.some((f) => m.box(f.name).checked)).toBe(false);
  });

  it("has no All row for a single folder", () => {
    const m = show({ folders: [folders[0]] });
    expect(m.all()).toBeNull();
    fireEvent.click(m.box("exp1"));
    fireEvent.click(m.button("Open 1 session"));
    expect(m.onOpen).toHaveBeenCalledWith([folders[0]], "claude");
  });

  describe("what starts in each", () => {
    it("can be another agent, or nothing", () => {
      const m = show();
      fireEvent.click(m.all());
      fireEvent.click(m.button("codex"));
      expect(m.button("codex").getAttribute("aria-pressed")).toBe("true");
      expect(m.button("claude").getAttribute("aria-pressed")).toBe("false");
      fireEvent.click(m.button("Open 3 sessions"));
      expect(m.onOpen).toHaveBeenLastCalledWith(folders, "codex");

      fireEvent.click(m.button("Nothing"));
      fireEvent.click(m.button("Open 3 sessions"));
      expect(m.onOpen).toHaveBeenLastCalledWith(folders, null);
    });

    // The button says Antigravity; what is typed is its command, agy.
    it("labels agy as Antigravity but hands over the name agy", () => {
      const m = show();
      expect(m.button("agy")).toBeUndefined();
      fireEvent.click(m.all());
      fireEvent.click(m.button("Antigravity"));
      fireEvent.click(m.button("Open 3 sessions"));
      expect(m.onOpen).toHaveBeenCalledWith(folders, "agy");
    });

    it("is remembered for the next time", () => {
      const first = show();
      fireEvent.click(first.button("Nothing"));
      first.unmount();
      expect(localStorage.getItem(AGENT_KEY)).toBe("none");

      const again = show();
      expect(again.button("Nothing").getAttribute("aria-pressed")).toBe("true");
      fireEvent.click(again.all());
      fireEvent.click(again.button("Open 3 sessions"));
      expect(again.onOpen).toHaveBeenCalledWith(folders, null);
    });

    // The stored value ends up typed into a shell. Whatever it says, only an
    // agent on the allowlist (or nothing) can come out of this dialog.
    it("falls back to the first agent for a stored value it does not know", () => {
      localStorage.setItem(AGENT_KEY, "rm -rf ~");
      const m = show();
      expect(m.button("claude").getAttribute("aria-pressed")).toBe("true");
      fireEvent.click(m.all());
      fireEvent.click(m.button("Open 3 sessions"));
      expect(m.onOpen).toHaveBeenCalledWith(folders, "claude");
    });
  });

  it("says so, and offers nothing to open, when there is no folder left", () => {
    const m = show({ folders: [] });
    expect(m.container.textContent).toContain("“Coding” has no subfolder without a session");
    expect(m.button(/^Open/)).toBeUndefined();
    fireEvent.click(m.button("Close"));
    expect(m.onCancel).toHaveBeenCalled();
    expect(m.onOpen).not.toHaveBeenCalled();
  });

  // Not "no subfolders": the folder could not be read, and that is a different
  // thing to be told.
  it("shows why when the folder could not be read", () => {
    const m = show({ folders: [], error: "Access is denied. (os error 5)" });
    expect(m.container.textContent).toContain("Could not read “Coding”");
    expect(m.container.querySelector(".modal-error")!.textContent).toBe(
      "Access is denied. (os error 5)"
    );
    expect(m.button(/^Open/)).toBeUndefined();
  });

  it("closes on Escape and on a click outside, never on a click inside", () => {
    const m = show();
    fireEvent.click(m.container.querySelector(".modal")!);
    expect(m.onCancel).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(m.onCancel).toHaveBeenCalledTimes(1);
    fireEvent.click(m.container.querySelector(".modal-overlay")!);
    expect(m.onCancel).toHaveBeenCalledTimes(2);
  });
});
