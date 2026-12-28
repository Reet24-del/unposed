# Unposed

**A photo booth that waits for the real you.**

Most self-timers fire on "3, 2, 1", which is exactly when people freeze, hold a fake smile and blink. Unposed has no countdown. You press the button, sit there being yourself for four seconds, and it keeps the one moment where you're smiling, your mouth is still and you're furthest from a blink. Your pulse goes on the polaroid.

It's built on the [Presage SmartSpectra SDK](https://smartspectra.presagetech.com/docs/nodejs), which reads blinks, talking, facial expressions and pulse from an ordinary webcam.

> For fun and wellbeing. The pulse on the photo is not a medical reading.

## How it uses the live signals

| Signal from SmartSpectra | What Unposed does with it |
| --- | --- |
| **Blinking** (`face.blinking`) | Rejects any frame within 200 ms of a detected blink. Frames 600 ms or more away get full marks. |
| **Expression** (`face.expression`, HAPPY score 0–100) | Prefers the frame with the biggest real smile. |
| **Talking** (`face.talking`) | Halves the score of frames where your mouth is moving, so you don't get mid-word faces. |
| **Validation status** | Rejects frames where the SDK says your face isn't clearly in view, and shows plain hints ("come a little closer", "too dark, add light"). |
| **Pulse rate** (`cardio.pulseRate`) | Printed on the polaroid, but only once the SDK marks it `stable`. Until then the chip says "measuring…" and the photo says "still settling". |

The trick that makes it work: Unposed records about 12 frames a second for 4 seconds, then **waits until the SDK's face readings have caught up past the end of that window** before choosing. Choosing early would mean judging the last frames without knowing whether you blinked a moment later. The scoring lives in [`src/signals.js`](src/signals.js) and has unit tests in [`test/`](test/).

## Run it

You need:

- A computer with a webcam: **Windows 10/11 (x64)**, **a Mac with Apple Silicon (M1 or newer)**, or **Ubuntu 22.04 or newer (x64 or ARM64)**. Intel Macs aren't supported by the SDK.
- **Node.js 22.12 or newer** (Node 24 LTS is best).
- A free **SmartSpectra API key** from [physiology.presagetech.com](https://physiology.presagetech.com/).

`npm install` downloads the SDK's native runtime for every platform, a few hundred MB, so give it a few minutes.

### Windows (PowerShell)

```powershell
winget install OpenJS.NodeJS.LTS     # or use the installer from nodejs.org; skip if `node -v` shows 22.12+
cd path\to\unposed
npm install
Copy-Item .env.example .env
notepad .env                          # paste your key after SMARTSPECTRA_API_KEY=
npm start
```

### macOS (Apple Silicon)

```bash
brew install node                     # or use the installer from nodejs.org; skip if `node -v` shows 22.12+
cd path/to/unposed
npm install
cp .env.example .env
open -e .env                          # paste your key after SMARTSPECTRA_API_KEY=
npm start
```

The first time, macOS asks whether your terminal may use the camera. If you said no earlier, turn it on in **System Settings → Privacy & Security → Camera**.

### Ubuntu 22.04+

If `node -v` doesn't show 22.12 or newer, install Node.js 24 LTS first. The [Node.js download page](https://nodejs.org/en/download) gives the exact commands for Linux.

```bash
cd path/to/unposed
npm install
cp .env.example .env
nano .env                             # paste your key after SMARTSPECTRA_API_KEY=
npm start
```

### If something goes wrong

- **The app opens and closes straight away from the VS Code terminal:** VS Code sets `ELECTRON_RUN_AS_NODE=1`. Use a normal terminal, or run `env -u ELECTRON_RUN_AS_NODE npm start` (macOS and Linux).
- **"The API key was not accepted":** check there are no spaces or quotes around the key in `.env`, then restart.
- **"This API key cannot use face readings":** your key's plan doesn't include face metrics. The plain timer still works. Ask on the [Presage Discord](https://discord.com/invite/K7KNmuX7KT).
- **Smile or pulse stays on "measuring…":** the SDK only sends these while the Face chip says "in view". Sit back so your face is centred and your chest shows, be the only person in the frame, and use steady light. Pulse needs about 12 seconds of that.
- **"The video was too slow to read":** close other busy apps and add light, then turn the camera on again. Flickering light from a TV or a dim room makes readings unreliable.
- **Extra logging:** `SMARTSPECTRA_DIAGNOSTICS=1 npm start` opens DevTools with the SDK's IPC log.

### Tests

```bash
npm test
```

## Using it

1. Read the consent screen and press **Turn on the camera**.
2. Wait a few seconds for the chips on the right to fill in. **Take an Unposed photo** unlocks once face readings arrive. Pulse needs about 12 seconds to settle.
3. Press it and just be yourself for 4 seconds. Talk, laugh, look away and back. Unposed shows the moment it kept and says why.
4. Press **Save** to keep it, or **Discard**. Nothing is saved unless you press Save.
5. **Plain 3-second timer** is there as a fallback and for comparison.

### The 20 vs 20 blink test

Under **More → Run the 20 vs 20 blink test**, Unposed takes 40 photos in random order, 20 on the plain timer and 20 the Unposed way. Then it shows you every photo shuffled, with no captions, and you mark whether the eyes are open. Because you label blind, the app can't grade its own work. Results save as `results.csv` and `results.md` in `Pictures/Unposed/blink-test-…/`. See [docs/BLINK_TEST.md](docs/BLINK_TEST.md), and turn the CSV into a table for your post with:

```bash
npm run summarize -- "<path>/results.csv"
```

## Consent and Data Handling

**Camera consent.** The camera stays off until you press **Turn on the camera** on the consent screen, which explains what is read and where it goes. **Not now** keeps it off. **More → Turn the camera off** stops it at any time. The app only allows camera access (no microphone), and only for its own local page.

**What is processed, and where.** The SmartSpectra SDK reads blinking, talking, facial expression and pulse from the live video. Presage's documentation says these metrics are computed on the device. Unposed does not record video, and it never uploads video, frames or photos anywhere.

**What talks to Presage.** The SDK makes authenticated requests to Presage using your API key. Unposed sets `enableTelemetry: false`, which Presage's docs say turns off the SDK's usage telemetry completely. Unposed doesn't use Presage's optional LLM Insights feature, so no metric values are sent for AI analysis. See Presage's [Telemetry and Privacy](https://smartspectra.presagetech.com/docs/telemetry-and-privacy) page and privacy policy.

**Storage.** While you use the app, the last few seconds of frames sit in memory only long enough to choose one, and the rest are thrown away at once. A photo is written to disk only when you press **Save**, as a JPEG in your own `Pictures/Unposed` folder. Blink-test results (and, only if you tick the box, the test photos) are saved the same way.

**Sharing and retention.** Unposed shares nothing. Saved photos stay until you delete them. **More → Delete all my Unposed photos** removes the whole `Pictures/Unposed` folder, and you can also delete files yourself.

**Who it's for.** Only take photos of people who know about it and agree. It is not for monitoring anyone. The pulse on the polaroid is for fun and wellbeing and is not a medical reading. Nothing in Unposed diagnoses or treats anything.

**Your API key.** It lives in a local `.env` file that `.gitignore` keeps out of the repository.

## Project layout

```
main.js                 main process: .env key, window, camera-only permission, save/delete
preload.js              Presage's IPC bridge + Unposed's save/delete API (bundled by esbuild)
index.html, styles.css  the screens
src/renderer.js         SDK setup, live chips, frame buffer, shots, blink test
src/signals.js          timeline of SDK samples and the frame-scoring rules
src/polaroid.js         the polaroid frame and caption
scripts/summarize-blink-test.mjs   turns results.csv into a Markdown table
test/signals.test.js    unit tests for the scoring
docs/                   blink test guide, demo script
```

## Credits

- Built with the [Presage SmartSpectra SDK](https://github.com/Presage-Security/SmartSpectra) (`@smartspectra/node-sdk` 3.5.0), used under Presage's license.
- The window setup and camera-permission handler in `main.js`, and the esbuild bundling approach, follow Presage's [electron-quickstart sample](https://github.com/Presage-Security/SmartSpectra/tree/main/nodejs/samples/electron-quickstart).
- Unposed's own code is MIT licensed (see [LICENSE](LICENSE)).

## Limits worth knowing

- Unposed times each frame on the SDK's own clock, read from a private field of `@smartspectra/node-sdk` 3.5.0 (the version is pinned for that reason). If your blink test shows picks landing on blinks, adjust `CLOCK_OFFSET_MS` in `src/renderer.js`.
- Expressions get less reliable when your face turns away from the camera, and talking can disturb the pulse reading.
- One face at a time: the SDK reads a single person.
