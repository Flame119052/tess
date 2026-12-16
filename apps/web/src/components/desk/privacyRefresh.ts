// Four simultaneous event streams leave no HTTP/1.1 slots for navigation on a voice-enabled client.
export function watchPrivacy(
  refresh: () => Promise<void>,
  page: EventTarget & { readonly hidden: boolean } = document,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = true;
  let pending = false;
  const check = async () => {
    clearTimeout(timer);
    if (!active || pending || page.hidden) return;
    pending = true;
    try {
      await refresh();
    } finally {
      pending = false;
      if (active && !page.hidden) timer = setTimeout(check, 15_000);
    }
  };
  page.addEventListener("visibilitychange", check);
  void check();
  return () => {
    active = false;
    clearTimeout(timer);
    page.removeEventListener("visibilitychange", check);
  };
}
