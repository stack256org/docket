import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isFairlyOnScreen,
  reportWhenSeen,
  watchOnScreen,
} from "@/lib/tickets/report-when-seen";

// "Seen" means the reply itself was on screen, in a visible tab, long enough.

function fakeDocument(initial: DocumentVisibilityState = "visible") {
  const listeners = new Set<() => void>();
  const doc = {
    visibilityState: initial,
    addEventListener: (_type: string, listener: () => void) => {
      listeners.add(listener);
    },
    removeEventListener: (_type: string, listener: () => void) => {
      listeners.delete(listener);
    },
    set(state: DocumentVisibilityState) {
      doc.visibilityState = state;
      for (const listener of listeners) {
        listener();
      }
    },
    listeners,
  };
  return doc;
}

function fakeScreen() {
  let onChange: ((onScreen: boolean) => void) | undefined;
  const screen = {
    stopped: false,
    watch: (listener: (onScreen: boolean) => void) => {
      onChange = listener;
      return () => {
        screen.stopped = true;
      };
    },
    show: () => onChange?.(true),
    hide: () => onChange?.(false),
  };
  return screen;
}

const entry = ({
  visible,
  element,
  window = 920,
}: {
  visible: number;
  element: number;
  window?: number;
}) => ({
  isIntersecting: visible > 0,
  intersectionRect: { height: visible },
  boundingClientRect: { height: element },
  rootBounds: { height: window },
});

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("isFairlyOnScreen", () => {
  it.each([
    ["all of a short reply", { visible: 120, element: 120 }, true],
    ["half of a short reply", { visible: 60, element: 120 }, true],
    ["a sliver of a short reply", { visible: 30, element: 120 }, false],
    ["nothing", { visible: 0, element: 120 }, false],
    [
      "a tall reply filling half the window",
      { visible: 460, element: 5000 },
      true,
    ],
    ["a tall reply just appearing", { visible: 300, element: 5000 }, false],
  ])("%s", (_name, sizes, expected) => {
    expect(isFairlyOnScreen(entry(sizes))).toBe(expected);
  });

  it("falls back to the window height without root bounds", () => {
    vi.stubGlobal("window", { innerHeight: 600 });
    expect(
      isFairlyOnScreen({
        ...entry({ visible: 300, element: 5000 }),
        rootBounds: null,
      })
    ).toBe(true);
  });
});

describe("watchOnScreen", () => {
  it("observes the element closely enough for a tall one and disconnects", () => {
    let callback: (entries: unknown[]) => void = () => undefined;
    let options: { threshold: number[] } | undefined;
    const observe = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(cb: typeof callback, init: typeof options) {
          callback = cb;
          options = init;
        }
        observe = observe;
        disconnect = disconnect;
      }
    );
    const element = {} as Element;
    const seen: boolean[] = [];

    const stop = watchOnScreen(element, (onScreen) => seen.push(onScreen));
    callback([entry({ visible: 0, element: 120 })]);
    callback([entry({ visible: 120, element: 120 })]);
    stop();

    expect(observe).toHaveBeenCalledWith(element);
    expect(options?.threshold.length).toBeGreaterThan(100);
    expect(seen).toEqual([false, true]);
    expect(disconnect).toHaveBeenCalled();
  });
});

describe("reportWhenSeen", () => {
  const start = (
    doc = fakeDocument(),
    report = vi.fn().mockResolvedValue(true)
  ) => {
    const screen = fakeScreen();
    const stop = reportWhenSeen({ doc, watch: screen.watch, report });
    return { doc, screen, report, stop };
  };

  it("never reports a reply that stays off screen", async () => {
    const { screen, report } = start();
    screen.hide();

    await wait(60_000);

    expect(report).not.toHaveBeenCalled();
  });

  it("reports once after two seconds on screen", async () => {
    const { doc, screen, report } = start();
    await wait(5000);
    screen.show();

    await wait(1999);
    expect(report).not.toHaveBeenCalled();
    await wait(1);
    expect(report).toHaveBeenCalledTimes(1);

    screen.hide();
    screen.show();
    doc.set("hidden");
    doc.set("visible");
    await wait(10_000);
    expect(report).toHaveBeenCalledTimes(1);
  });

  it("does not count time in a hidden tab", async () => {
    const { doc, screen, report } = start(fakeDocument("hidden"));
    screen.show();

    await wait(60_000);
    expect(report).not.toHaveBeenCalled();

    doc.set("visible");
    await wait(2000);
    expect(report).toHaveBeenCalledTimes(1);
  });

  it("adds up time across scrolling away and switching tabs", async () => {
    const { doc, screen, report } = start();
    screen.show();
    await wait(800);
    screen.hide();
    await wait(60_000);
    screen.show();
    await wait(700);
    doc.set("hidden");
    await wait(60_000);
    doc.set("visible");

    await wait(499);
    expect(report).not.toHaveBeenCalled();
    await wait(1);
    expect(report).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["answers false", () => Promise.resolve(false)],
    ["throws", () => Promise.reject(new Error("offline"))],
  ])(
    "retries when the request %s, only once something changes",
    async (_name, fail) => {
      const report = vi
        .fn()
        .mockImplementationOnce(fail)
        .mockResolvedValue(true);
      const { screen } = start(fakeDocument(), report);
      screen.show();

      await wait(2000);
      // Scrolling keeps reporting "still on screen"; that must not hammer.
      screen.show();
      screen.show();
      await wait(60_000);
      expect(report).toHaveBeenCalledTimes(1);

      screen.hide();
      screen.show();
      await wait(0);
      expect(report).toHaveBeenCalledTimes(2);
    }
  );

  it("retries on the next visibility change", async () => {
    const report = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const { doc, screen } = start(fakeDocument(), report);
    screen.show();
    await wait(2000);

    doc.set("hidden");
    doc.set("visible");
    await wait(0);

    expect(report).toHaveBeenCalledTimes(2);
  });

  it("reports nothing after it is stopped", async () => {
    const { doc, screen, report, stop } = start();
    screen.show();

    await wait(1000);
    stop();
    await wait(10_000);

    expect(report).not.toHaveBeenCalled();
    expect(doc.listeners.size).toBe(0);
    expect(screen.stopped).toBe(true);
  });
});
