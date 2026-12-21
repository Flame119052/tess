# MiniMax Code status now matches its sign-in

## Tess updates

- **Same region everywhere** MiniMax Code's status check now uses the region you chose
  (International or China) and the same account as sign-in and chat, so it no longer
  reports a different account than the one a turn would use.
- **Sign-in means sign-in** Settings only says MiniMax Code needs a sign-in when MiniMax
  itself reports you signed out. A slow or failed status check keeps its own message
  (for example a timeout asking you to refresh) instead of looking like a sign-in problem.
- **No placeholder models** A status check that finds no real MiniMax model no longer
  shows ready with a placeholder. It shows a warning to refresh, without claiming
  anything about your sign-in.

## How to use

Open **Settings → Providers → MiniMax Code**, choose International or China under
**Account region** to match where you signed up, then sign in there. Refresh checks
the same account your chats use.
