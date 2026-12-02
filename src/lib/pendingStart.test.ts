import { describe, it, expect, vi } from "vitest";
import { holdStart, isTypedText, startBeforeInput, startPending } from "./pendingStart";

describe("isTypedText", () => {
  it("is text the user enters: plain, pasted, composed", () => {
    expect(isTypedText("git status")).toBe(true);
    expect(isTypedText("ა")).toBe(true); // a composed / layout character
    expect(isTypedText("\r")).toBe(true);
    expect(isTypedText("\x1b[200~git status\x1b[201~")).toBe(true); // bracketed paste
  });

  it("is not the terminal answering a query", () => {
    expect(isTypedText("\x1b[?1;2c")).toBe(false); // device attributes
    expect(isTypedText("\x1b[>0;276;0c")).toBe(false); // secondary DA
    expect(isTypedText("\x1b[24;1R")).toBe(false); // cursor position
    expect(isTypedText("\x1b[I")).toBe(false); // focus in
    expect(isTypedText("\x1b[O")).toBe(false); // focus out
    expect(isTypedText("\x1b]11;rgb:0000/0000/0000\x1b\\")).toBe(false); // colour reply
  });
});

describe("holdStart", () => {
  it("types the held start when text is about to be written, and only then", () => {
    const typeNow = vi.fn();
    const release = holdStart("a", typeNow);
    expect(startPending("a")).toBe(true);
    expect(startPending("b")).toBe(false);
    startBeforeInput("b");
    expect(typeNow).not.toHaveBeenCalled();
    startBeforeInput("a");
    expect(typeNow).toHaveBeenCalledTimes(1);
    release();
    expect(startPending("a")).toBe(false);
    startBeforeInput("a");
    expect(typeNow).toHaveBeenCalledTimes(1);
  });

  // A remounted pane (HMR, the error boundary's "Try again") may hold a new
  // start before the old pane's cleanup runs: the old release must not take
  // the new one away.
  it("releases only its own hold", () => {
    const first = holdStart("a", () => {});
    const second = vi.fn();
    holdStart("a", second);
    first();
    expect(startPending("a")).toBe(true);
    startBeforeInput("a");
    expect(second).toHaveBeenCalledTimes(1);
  });
});
