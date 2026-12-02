// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, cleanup, fireEvent } from "@testing-library/react";
import SessionRail from "./SessionRail";
import { RAIL_MIN_WIDTH } from "../lib/useRailWidth";

const noop = () => {};
const props = {
  items: [{ id: "s1", name: "Session 1" }],
  activeId: "s1",
  wantsYou: new Set<string>(),
  busy: new Set<string>(),
  onSelect: noop,
  onCreate: noop,
  onClose: noop,
  onToggleMark: noop,
  onClearMarks: noop,
  onToggleExpand: noop,
  onRename: noop,
  onOpenSettings: noop,
  onCreateIn: noop,
  onOpenSubfolders: noop,
  onSplitWith: noop,
  onUnsplit: noop,
  onCloseOthers: noop,
  onReorder: noop,
  onAddDivider: () => "d1",
  onRenameDivider: noop,
  onRemoveDivider: noop,
};

const rail = (container: HTMLElement) => container.querySelector<HTMLElement>(".session-rail")!;

describe("SessionRail width", () => {
  // Vitest runs without globals here, so RTL cannot auto-register its cleanup.
  beforeEach(() => cleanup());

  it("is as wide as the user dragged it while expanded", () => {
    const { container } = render(<SessionRail {...props} expanded width={412} />);
    expect(rail(container).style.width).toBe("412px");
  });

  // A small window may squeeze the rail (it is the one pane that shrinks), but
  // never past the point where a row's hover buttons stop fitting.
  it("carries its minimum with it", () => {
    const { container } = render(<SessionRail {...props} expanded width={412} />);
    expect(rail(container).style.minWidth).toBe(`${RAIL_MIN_WIDTH}px`);
  });

  // The collapsed rail is a fixed strip (CSS). A dragged width leaking into it
  // would make "collapse" stop collapsing.
  it("ignores the dragged width while collapsed", () => {
    const { container } = render(<SessionRail {...props} expanded={false} width={412} />);
    expect(rail(container).style.width).toBe("");
    expect(rail(container).style.minWidth).toBe("");
    expect(rail(container).classList.contains("collapsed")).toBe(true);
  });

  it("applies the width again when it is expanded", () => {
    const { container, rerender } = render(
      <SessionRail {...props} expanded={false} width={412} />
    );
    rerender(<SessionRail {...props} expanded width={412} />);
    expect(rail(container).style.width).toBe("412px");
  });
});

// Right-click → "Open subfolders as sessions…". The rail only ASKS: the caller
// lists the folder and shows the dialog, so all there is to pin here is that the
// item hands over the right folder and row, and is dead where there is no folder.
describe("SessionRail: open subfolders as sessions", () => {
  beforeEach(() => cleanup());

  const item = (container: HTMLElement) => {
    fireEvent.contextMenu(container.querySelector(".rail-item")!);
    return [...document.querySelectorAll<HTMLButtonElement>(".ctx-item")].find((b) =>
      b.textContent?.startsWith("Open subfolders as sessions")
    )!;
  };

  it("asks for the session's own folder, to be opened below that session", () => {
    const onOpenSubfolders = vi.fn();
    const { container } = render(
      <SessionRail
        {...props}
        items={[{ id: "s1", name: "Session 1", cwd: "C:\\Coding" }]}
        onOpenSubfolders={onOpenSubfolders}
        expanded
        width={300}
      />
    );
    fireEvent.click(item(container));
    expect(onOpenSubfolders).toHaveBeenCalledWith("C:\\Coding", "s1");
  });

  // A session whose folder is not known yet has nothing to list.
  it("is unavailable for a session with no folder", () => {
    const onOpenSubfolders = vi.fn();
    const { container } = render(
      <SessionRail {...props} onOpenSubfolders={onOpenSubfolders} expanded width={300} />
    );
    const button = item(container);
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(onOpenSubfolders).not.toHaveBeenCalled();
  });
});
