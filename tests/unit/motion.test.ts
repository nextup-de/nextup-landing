// onFrameNear (berlin/motion.ts): a scroll job runs only while its element is near the screen, never
// twice, and nothing is left behind when the component goes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onFrameNear } from "@/components/berlin/motion";

let see: (near: boolean) => void;
let frames: (() => void)[];
const listeners = new Set<string>();
const disconnect = vi.fn();
const frame = () => frames.splice(0).forEach((f) => f());

beforeEach(() => {
  frames = [];
  listeners.clear();
  disconnect.mockClear();
  vi.stubGlobal("IntersectionObserver", class {
    constructor(cb: (e: { isIntersecting: boolean }[]) => void) { see = (isIntersecting) => cb([{ isIntersecting }]); }
    observe() {}
    disconnect = disconnect;
  });
  vi.stubGlobal("window", { addEventListener: (t: string) => listeners.add(t), removeEventListener: (t: string) => listeners.delete(t) });
  vi.stubGlobal("requestAnimationFrame", (f: () => void) => frames.push(f));
  vi.stubGlobal("cancelAnimationFrame", () => { frames = []; });
});
afterEach(() => vi.unstubAllGlobals());

describe("onFrameNear", () => {
  it("runs the job only while the element is near, once per frame", () => {
    const job = vi.fn();
    const stop = onFrameNear({} as Element, job);
    frame();
    expect(job).not.toHaveBeenCalled();
    see(true);
    see(true);
    frame();
    expect(job).toHaveBeenCalledTimes(1);
    see(false);
    expect(listeners.size).toBe(0);
    see(true);
    frame();
    expect(job).toHaveBeenCalledTimes(2);
    stop();
  });

  it("leaves nothing behind, whether the element was near or not", () => {
    for (const near of [true, false]) {
      const job = vi.fn();
      const stop = onFrameNear({} as Element, job);
      see(near);
      stop();
      frame();
      expect(job).not.toHaveBeenCalled();
      expect(listeners.size).toBe(0);
    }
    expect(disconnect).toHaveBeenCalledTimes(2);
  });
});
