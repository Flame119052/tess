# Mobile notifications

Use live activity and widgets to follow turns that finish, fail, or need your input on iOS or Android.

## Prerequisites

- Pair over LAN, Tailscale, or your HTTPS route. This fork has no background push delivery through an upstream account.
- On the host, enable **Publish agent activity** in **Settings → Sharing & access**.
- On the phone, enable **Device Notifications** in **Settings → Notifications**. Android requires 7.0 or later and Google Play services.

## Live updates and widgets

- Choose **Live Activity Updates** on iOS, **Agent Live Updates** on Android 16 or later, or **Ongoing Agent Activity** on older Android. Check Android's **Live Update Settings** if missing. Finished results can stay visible for 15 minutes.
- On Android 8 or later, keep **Ongoing agent activity** enabled and switch off **Agent alerts** in system settings for silent updates.
- Add **Agent Activity** to the iOS Home or Lock Screen. It refreshes when the app opens and marks unfinished work stale after 10 minutes.

## Notes

- Foreground mobile use mutes ordinary alerts. Viewing from another device does not mute the phone.
- After force-stopping the Android app in system settings, reopen it to resume supported notifications.
