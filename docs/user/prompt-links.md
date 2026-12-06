# Prompt links

A prompt link puts text into a draft for the recipient to inspect and send. Encode query values so spaces and punctuation survive the URL.

```text
tess://new?prompt=Explain%20the%20failing%20check
tess://new?repo=owner/name&prompt=Review%20the%20tests
tess://new?pr=owner/name/123&prompt=Summarize%20this%20change
```

The `repo` parameter names a GitHub repository. Use `pr` to point to a pull request, or `provider` and `model` to suggest an agent for a new draft. The recipient needs access to the referenced repository or pull request.

Use **Copy thread** to share a link to an existing conversation. The recipient must be connected to the environment that holds the thread.
