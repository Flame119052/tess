import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { act, render, stubGlobal } from "../../../test/render";
import { useUsageHashLanding } from "./UsagePage";

function Harness({
  showingLimits,
  hash,
}: {
  readonly showingLimits: boolean;
  readonly hash: string;
}) {
  const ref = useUsageHashLanding(showingLimits, hash);
  return <div ref={ref} data-usage-page />;
}

function addAnchor(id: string): HTMLElement {
  const anchor = document.createElement("section");
  anchor.id = id;
  (document.querySelector("[data-usage-page]") ?? document.body).append(anchor);
  return anchor;
}

function limitAnchors(): Disposable {
  return {
    [Symbol.dispose]() {
      for (const anchor of document.querySelectorAll("[id^=usage-]")) anchor.remove();
    },
  };
}

function frameQueue(): Disposable & { flush(): void } {
  let nextId = 1;
  const frames = new Map<number, FrameRequestCallback>();
  const requestFrame = stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    const id = nextId++;
    frames.set(id, callback);
    return id;
  });
  const cancelFrame = stubGlobal("cancelAnimationFrame", (id: number) => {
    frames.delete(id);
  });
  return {
    flush() {
      const pending = [...frames.values()];
      frames.clear();
      for (const callback of pending) callback(0);
    },
    [Symbol.dispose]() {
      cancelFrame[Symbol.dispose]();
      requestFrame[Symbol.dispose]();
      frames.clear();
    },
  };
}

function spyScroll() {
  const spy = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
  return {
    spy,
    [Symbol.dispose]() {
      spy.mockRestore();
    },
  };
}

async function flushMutations() {
  await act(async () => {});
}

describe("useUsageHashLanding", () => {
  it("waits for a provider anchor that arrives after the first animation frame and scrolls once", async () => {
    using scroll = spyScroll();
    using frames = frameQueue();
    using _anchors = limitAnchors();
    await using _screen = await render(<Harness showingLimits hash="usage-codex" />);

    frames.flush();
    expect(scroll.spy).not.toHaveBeenCalled();

    const anchor = addAnchor("usage-codex");
    await flushMutations();
    frames.flush();
    expect(scroll.spy).toHaveBeenCalledTimes(1);
    expect(scroll.spy.mock.contexts[0]).toBe(anchor);
    expect(scroll.spy).toHaveBeenCalledWith({ block: "start", behavior: "smooth" });

    // Later updates to the provider row must not steal the user's scroll position.
    await _screen.rerender(<Harness showingLimits hash="usage-codex" />);
    anchor.append(document.createElement("span"));
    await flushMutations();
    frames.flush();
    expect(scroll.spy).toHaveBeenCalledTimes(1);
  });

  it("ignores an anchor from a previous hash while waiting for the new one", async () => {
    using scroll = spyScroll();
    using frames = frameQueue();
    using _anchors = limitAnchors();
    await using screen = await render(<Harness showingLimits hash="usage-codex" />);
    frames.flush();
    await screen.rerender(<Harness showingLimits hash="usage-qoder" />);
    frames.flush();

    addAnchor("usage-codex");
    await flushMutations();
    frames.flush();
    expect(scroll.spy).not.toHaveBeenCalled();

    const target = addAnchor("usage-qoder");
    await flushMutations();
    frames.flush();
    expect(scroll.spy).toHaveBeenCalledTimes(1);
    expect(scroll.spy.mock.contexts[0]).toBe(target);
  });

  it("ignores matching elements outside this Usage page", async () => {
    using scroll = spyScroll();
    using frames = frameQueue();
    using _anchors = limitAnchors();
    await using _screen = await render(<Harness showingLimits hash="usage-qoder" />);
    frames.flush();
    const unrelated = document.createElement("section");
    unrelated.id = "usage-qoder";
    document.body.append(unrelated);
    await flushMutations();
    frames.flush();
    expect(scroll.spy).not.toHaveBeenCalled();

    const target = addAnchor("usage-qoder");
    await flushMutations();
    frames.flush();
    expect(scroll.spy.mock.contexts).toEqual([target]);
  });

  it("stops waiting on unmount", async () => {
    using scroll = spyScroll();
    using frames = frameQueue();
    using _anchors = limitAnchors();
    const screen = await render(<Harness showingLimits hash="usage-codex" />);
    await screen.unmount();

    addAnchor("usage-codex");
    await flushMutations();
    frames.flush();
    expect(scroll.spy).not.toHaveBeenCalled();
  });

  it("does not scroll when limits are not showing", async () => {
    using scroll = spyScroll();
    using frames = frameQueue();
    using _anchors = limitAnchors();
    addAnchor("usage-codex");
    await using _screen = await render(<Harness showingLimits={false} hash="usage-codex" />);
    await flushMutations();
    frames.flush();
    expect(scroll.spy).not.toHaveBeenCalled();
  });
});
