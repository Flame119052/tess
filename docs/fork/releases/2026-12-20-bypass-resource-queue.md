## Tess updates

- **Bypass resource queue** Open a thread's actions menu (or click Bypass queue for thread while waiting) to let that thread and its jobs skip the resource queue until you turn it off.

## How to use the new controls

The agent running on your main thread can also turn on bypass when needed. Check the reason on the indicator and turn it off at any time.

- **Turn on for one thread:** Open the thread's title actions menu and choose **Bypass resource queue → On (bypass queue)**, or click **Bypass queue for thread** in the busy-machine notice while waiting.
- **Active indicator and turn off:** When active, the thread header shows **Bypassing queue** with a **Turn off** button; a thread that inherits the bypass shows **Bypassing queue (inherited)** and the switch stays on the thread that owns it. Turning it off returns remaining unstarted work to the normal queue without stopping running work.
- **Scope:** Off by default. Applies to that thread, its subagents and the threads its agent launches, and delegated jobs on supported linked machines — the grant follows live enable and disable across linked machines. Forks, side chats, workflow steps, and unrelated threads do not inherit it. Auth, provider quotas, approval waits, read-only links, and dedicated machine rules still apply, and a nearly-full disk still holds even bypassed work.
- **Older hosts:** If a host does not advertise support yet, the toggle is hidden and bypassed delegation refuses loudly instead of claiming success.
