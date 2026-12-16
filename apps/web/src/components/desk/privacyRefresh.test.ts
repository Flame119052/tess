import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { watchPrivacy } from "./privacyRefresh";

class FakeTab extends EventTarget {
  hidden = false;
  show(visible: boolean) {
    this.hidden = !visible;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

describe("privacy controls in the workbench", () => {
  afterEach(() => vi.useRealTimers());
  it("runs only while the page is visible and stops on exit", async () => {
    vi.useFakeTimers();
    const refresh = vi.fn(async () => {});
    const page = new FakeTab();
    const stop = watchPrivacy(refresh, page);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(refresh).toHaveBeenCalledTimes(2);
    page.show(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refresh).toHaveBeenCalledTimes(2);
    page.show(true);
    expect(refresh).toHaveBeenCalledTimes(3);
    stop();
    page.show(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it("never queues a second read behind a slow refresh, including when closed mid-read", async () => {
    vi.useFakeTimers();
    const pending = Promise.withResolvers<void>();
    const refresh = vi.fn(() => pending.promise);
    const page = new FakeTab();
    const stop = watchPrivacy(refresh, page);
    page.show(false);
    page.show(true);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    stop();
    pending.resolve();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
