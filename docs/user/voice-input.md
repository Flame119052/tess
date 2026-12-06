# Voice input

Use the microphone in the composer to turn speech into a draft. You can also dictate into supported comment and annotation fields.

## Choose where audio goes

Open **Settings → Voice → Transcribe with** on desktop or web. Select Apple Speech on a supported Mac, a connected environment with a local model, or a cloud service. Cloud transcription requires a configured OpenAI, Grok, or OpenRouter credential. A connected environment receives audio over the authenticated connection and runs the selected local model.

On supported mobile devices, transcription defaults to the device. The operating system may need to download a speech model before offline use. Change the destination under **Settings → Voice → Transcribe on**.

## Dictate and review

1. For a local environment model, select or download one under **Settings → Voice → Transcription**.
2. Press the microphone or use `mod+shift+d` to start dictation. Stop to insert the transcript, or press `Esc` to discard it.
3. Review the draft before sending. If you press **Send** while recording, Tess finishes transcription and submits the result.

Add names or specialized terms to the dictionary. If you enable transcript cleanup, Tess sends the text and surrounding draft to your configured text generation model. [Text generation models](./text-generation.md)

In a browser, open Tess over HTTPS or use `localhost` for microphone access.
