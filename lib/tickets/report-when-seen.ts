// Calls `report` once a reply has really been seen: its own element on screen,
// in a visible tab, for `delayMs` in total. Kept free of React so the rules can
// be tested on their own.

/** The DOM id the portal gives a reply, so the reporter can watch that element. */
export function replyElementId(commentId: string): string {
  return `reply-${commentId}`;
}

type ScreenEntry = {
  isIntersecting: boolean;
  intersectionRect: { height: number };
  boundingClientRect: { height: number };
  rootBounds: { height: number } | null;
};

/** At least half of the reply is showing, or, for a reply too tall for that, it
 * fills at least half the window. */
export function isFairlyOnScreen(entry: ScreenEntry): boolean {
  const visible = entry.intersectionRect.height;
  const windowHeight = entry.rootBounds?.height ?? window.innerHeight;
  return (
    entry.isIntersecting &&
    visible > 0 &&
    (visible >= entry.boundingClientRect.height / 2 ||
      visible >= windowHeight / 2)
  );
}

// The observer only calls back when the showing share of the element crosses a
// threshold, and a tall reply's share moves slowly, hence steps of half a percent.
const THRESHOLDS = Array.from({ length: 201 }, (_, step) => step / 200);

export function watchOnScreen(
  element: Element,
  onChange: (onScreen: boolean) => void
): () => void {
  // An IntersectionObserver also accounts for clipping by inner scrollers.
  const observer = new IntersectionObserver(
    (entries) => {
      const latest = entries.at(-1);
      if (latest) {
        onChange(isFairlyOnScreen(latest));
      }
    },
    { threshold: THRESHOLDS }
  );
  observer.observe(element);
  return () => observer.disconnect();
}

type VisibilityDocument = {
  readonly visibilityState: DocumentVisibilityState;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
};

export function reportWhenSeen({
  doc,
  watch,
  report,
  delayMs = 2000,
}: {
  doc: VisibilityDocument;
  /** Tells the listener whether the reply is on screen; returns a stop. */
  watch: (onChange: (onScreen: boolean) => void) => () => void;
  /** Resolve false (or throw) to try again the next time the reply comes back
   * on screen or the tab becomes visible. */
  report: () => Promise<boolean>;
  delayMs?: number;
}): () => void {
  let seenMs = 0;
  let seenSince: number | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onScreen = false;
  let done = false;
  let sending = false;

  function pause() {
    clearTimeout(timer);
    if (seenSince !== null) {
      seenMs += Date.now() - seenSince;
      seenSince = null;
    }
  }

  function resume() {
    if (
      done ||
      sending ||
      seenSince !== null ||
      !onScreen ||
      doc.visibilityState !== "visible"
    ) {
      return;
    }
    seenSince = Date.now();
    timer = setTimeout(send, Math.max(0, delayMs - seenMs));
  }

  async function send() {
    pause();
    sending = true;
    try {
      done = await report();
    } catch {
      // Silent: this is a background receipt the reader never asked for.
    } finally {
      sending = false;
    }
  }

  function onVisibilityChange() {
    if (doc.visibilityState === "visible") {
      resume();
    } else {
      pause();
    }
  }

  doc.addEventListener("visibilitychange", onVisibilityChange);
  const stopWatching = watch((next) => {
    // Only a change counts: scrolling repeats the same answer, and each repeat
    // would retry a failed request.
    if (next === onScreen) {
      return;
    }
    onScreen = next;
    if (next) {
      resume();
    } else {
      pause();
    }
  });

  return () => {
    done = true;
    pause();
    stopWatching();
    doc.removeEventListener("visibilitychange", onVisibilityChange);
  };
}
