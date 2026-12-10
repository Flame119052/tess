# Voice input

Use the microphone in the composer, a citation comment, a diff or file annotation, a PR comment, or a desktop browser annotation. Tess adds the transcript to your draft. The agent receives it when you submit.

## Choose where audio goes

<<<<<<< HEAD
- **Web and desktop.** Select a destination in **Settings → Voice → Transcribe with** before Tess records or sends audio.
  - **On this Mac (Apple Speech)** runs on macOS 26 or later. Apple Speech handles its own silence, filler removal is unavailable, and your dictionary only applies when cleanup is enabled.
  - **A connected environment** receives the audio on your authenticated connection, transcribes it locally, and discards it. Tess stays with the selected host if it fails.
  - For **OpenAI**, **Grok Voice Transcribe**, or **OpenRouter**, configure a key or [secret reference](./secrets.md) on an environment to forward the recording. Each OpenRouter user can choose from the live speech-to-text catalog. Tess requests zero data retention.
- **Mobile.** Default transcription stays on the device with iOS 26 or later, or Android 12 or later with compatible Google speech services. A speech model may download the first time and work offline afterward. To send audio to a host or cloud service, select it in **Settings → Voice → Transcribe on**. Keep Tess open when recording on Android.
=======
- **Web and desktop**: Nothing is recorded or sent until you choose a destination in **Settings → Voice → Transcribe with**:
  - **On this Mac (Apple Speech)** (macOS 26+ desktop): Transcribes locally on your Mac (silence filtering and filler removal unavailable; dictionary applies only with cleanup enabled).
  - **A connected environment**: Sends audio over your authenticated connection to transcribe locally on that host and discards the audio. Never silently fails over to another host.
  - **Cloud providers (OpenAI, Grok Voice Transcribe, OpenRouter, ElevenLabs)**: Configure an API key (or [secret reference](./secrets.md)) on an environment to forward recordings to that provider. For OpenRouter you can choose **Sign in with OpenRouter** instead of pasting a key. Dictation starts on a default OpenRouter model; each user can pick another from its live STT catalog in **Settings → Voice**, and T3 Code requests zero data retention.
- **Mobile (iOS and Android)**: Transcribes on-device by default (iOS 26+ or Android 12+ with compatible Google speech services; first use may download a speech model, then works offline). To transcribe on a paired environment or cloud provider instead, configure **Settings → Voice → Transcribe on**. Keep T3 Code open while dictating on Android.
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159

## Set up a local transcription model

Choose a language in **Settings → Voice → Transcription**, download a model, and select **Use model**. Tess can reuse files from Handy or the Hugging Face cache. Choose **Use existing** to link one. Core ML, ONNX, and MLX builds are unsupported.

- Under **Advanced**, select GPU or CPU, set the idle unload timeout, and control **Streaming transcription**. **Auto** retries with CPU once after a GPU error. Disable streaming if live preview lags.

## Dictate and shortcuts

- Start or stop with the microphone button or `mod+shift+d`. Discard a recording with `Esc`. The recording limit is five minutes.
- Choose **Auto**, **Hold**, or **Toggle** under **Settings → Voice → Dictation shortcut**, or remap its keys under [Keybindings](./keybindings.md).
- **Send**, Save, Comment, or Submit during recording finishes transcription and sends the result.

## Improve recognition and cleanup

- Pick a language or **Auto**. Turn on **Translate to English** if the model supports it.
- Add preferred spelling or aliases for custom words under **Settings → Voice**, or in the environment or project. Tess uses up to 100 entries together and prioritizes project entries.
- Silence filtering starts on. Enable filler removal to strip hesitation words.
- Transcript cleanup starts disabled. When enabled, it sends the transcript and nearby draft text to your [text model](./text-generation.md) or a separate **Cleanup model**. It omits the audio. Use a **Correction cue** such as `scratch that` for spoken corrections. The model can clean up punctuation, numbers, and self-corrections. **Skip** inserts the raw transcript.

## Microphones and testing

- In **Settings → Voice**, rank built-in, wired, Bluetooth, and iOS CarPlay inputs. Tess uses the first connected option.
- **Test microphone** checks the input with a local ten-second loopback. **Test model** previews transcription without cleanup.
- A browser needs HTTPS or `localhost` for recording. Use the desktop app for remote servers on plain HTTP.
