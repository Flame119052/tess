# Context in portable handoffs

Switching provider, resuming through a portable restart, or forking without native resume starts a new session with a selection of the saved conversation.

## What transfers

- A short history can transfer in full.
- For longer threads, Tess starts with the original request, recent messages and partial replies, and important activity such as command outcomes.
- The new request stays intact even if earlier history needs to be shortened.
- Codex can get historical messages directly. Other providers get context with speaker attribution.
- A handoff omits reasoning traces, raw tool-call state, and attachments.
- The agent gets references for omitted history and can ask the thread-reading tool to retrieve it. Repeat important constraints in the next prompt if needed.

## Context limits and configuration

When a session runs out of room, Tess can start a fresh one with less history and send the request without a manual `/compact`. If the prompt and attachments alone exceed capacity, shorten the message or select a larger-context model.

- Set `T3CODE_CONTEXT_HANDOFF_TOKEN_CAP` to change the initial allowance. The default is `16000`, the range is `1024` to `64000`, and imported history has a separate 64,000-byte limit.
- Without a reported capacity, Tess estimates a 128,000-token window. It reserves at least 16,000 tokens or 25% for instructions, tools, and agent work. It budgets 1 token per UTF-8 byte, 8,192 per image, and 4,096 per other attachment.
- Recovery leaves existing background work running. Wait or stop it before retrying.
