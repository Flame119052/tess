# Context in portable handoffs

Tess starts a new provider session when you switch providers or fork where native resume is unavailable. It gives the new session a selection of the saved conversation. Short histories can fit in full. For longer threads, Tess prioritizes the original request, recent messages, and important tool outcomes.

Your new prompt keeps its full text. A handoff omits prior attachments and hidden reasoning. The agent can use its thread-reading tool to fetch omitted messages, or you can repeat a constraint in the new prompt.

Operators can adjust the initial handoff budget with `T3CODE_CONTEXT_HANDOFF_TOKEN_CAP`. If a request and its attachments fill the model's window on their own, shorten the request or choose a model with more room.
