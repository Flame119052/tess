# Import browser sessions

Copy cookies into a desktop [preview browser](./browser.md) profile to reuse site sign-ins.

## Import a profile

1. Quit the browser you want to copy.
2. In **Settings → Browser → Browser profiles**, choose **Add profile**, then select the source in **Import from**.
3. If the OS asks to unlock the keyring, approve the prompt.

Tess copies cookies once. Later changes to sign-ins stay in the browser where you make them. Some sites may ask you to sign in again.

## Platform notes

- **Safari on macOS.** Grant temporary **Full Disk Access** in System Settings. Quit and reopen Tess if macOS asks, then reopen the wizard. Revoke the permission afterward.
- **Windows.** Firefox, Zen, and Helium profiles can import standard-encrypted cookies. Chromium profiles with app-bound encryption cannot be imported.
- Tess skips partitioned cookies on every platform. Administrators can turn off imports with a [managed policy](./managed-policy.md#other-capabilities).
