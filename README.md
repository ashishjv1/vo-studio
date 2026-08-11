# VO Studio

Record a voiceover script line by line. Each take gets cleaned in the background while you keep reading, so when you finish the last line the whole voiceover is already denoised, EQ'd, compressed, trimmed and loudness matched. There is no separate cleanup step.

![VO Studio](docs/screenshot.png)

I built this because I record narration for my own videos and got tired of the routine. Record everything, export, drag it through a denoiser, trim every clip, normalize, re-export. Now I read the script once and I'm done.

## How it works

The app is a single Node file that runs a local server and opens a page in your browser. Your script shows up as a teleprompter with a sidebar listing every line. Press space, read the line, press space again. The take is saved and a background worker starts cleaning it while you move on to the next line.

When every line has a take, press Finalize. It matches the takes against each other, puts the whole read on -16 LUFS, and writes the final clips plus a manifest with the exact duration of each one.

The raw captures are never touched. If you ever want to reprocess with different settings, they're all still there.

Script revisions are safe. Importing a revised Markdown, text, or JSON script merges it into the current project by normalized narration text. Matching lines retain their permanent recording addresses even if a section is renamed, reordered, or given a new number. New or edited lines are left unrecorded. Lines removed from the script become recoverable orphans; their WAV files are not deleted. Every import first writes a timestamped copy under `projects/<name>/history/`.

## The cleaning chain

Per take, in order:

| Stage | Purpose |
|---|---|
| DeepFilterNet | deep learning denoise and dereverb |
| Anchor to -20 dBFS | put every take at one level before anything judges it |
| High-pass at 70 Hz | rumble, desk thumps |
| De-esser | sibilance |
| EQ | cut 300 Hz boxiness, small presence lift at 4.2 kHz, air above 9 kHz |
| Compressor 3:1 | evens the performance out |
| Silence trim | clean head and tail |

The anchor is there because everything under it keys off an absolute threshold. An unanchored take is not just quieter, it is different material: at -27 dBFS the compressor never reaches its -20 dB threshold and does nothing, at -13 dBFS it rides the whole line, and the limiter at the end then clamps the loud takes and leaves the quiet ones alone. That is how a level difference at the microphone turns into a *tone* difference in the export, which no amount of gain riding afterwards will undo. The sidebar shows the lift whenever it exceeds a decibel, which reads as "you drifted off the microphone" while a retake is still one keypress away.

## Matching the takes to each other

Anchoring fixes a take against a number. Finalize fixes the takes against each other, which is the part you actually hear — a sentence is never wrong on its own, only wrong next to the one before it.

It measures every take, splits the result into slow drift and per-take deviation, and corrects them separately. The **level match** slider says how much of the per-take part to remove. At 0% only the drift goes: a section recorded on a different day is brought into line while every deliberate emphasis inside it survives. At 100% every take lands on the same level. The default sits high, because the spread that actually turns up is capture gain and microphone distance rather than performance — nobody intends seven decibels of sentence-to-sentence variation.

The **tone match** slider does the same for timbre, in eight bands against the median of the whole read, as peaking bells so no take changes length. It defaults gentler and is clamped at 4 dB, because part of a take's band shape is the recording and part is just the sentence: a line with four sibilants really does carry more 10 kHz than one with none. Takes with under a second of speech in them are left alone entirely — "Zero." is one syllable, and its spectrum is that syllable's, not the microphone's.

Both are applied at Finalize, so changing them costs a re-finalize and never a re-clean.

Then it measures what it actually wrote and puts the numbers in `final/consistency.json`, along with the takes still out of line afterwards. Those are the useful ones: a take that survives the matching is one to re-record, not one to EQ harder.

All of this is tunable from the settings panel in the app: how much noise to remove (DeepFilterNet's attenuation limit, so you can keep some natural room instead of full suppression), an optional post-filter for the gaps between words, de-esser strength, presence EQ, compression on or off, the loudness target, and the level and tone match strengths. Because raw takes are never modified, changing settings comes with a re-clean button that reprocesses everything you've already recorded.

DeepFilterNet is a hard requirement. The app downloads the binary automatically on first start (about 26 MB, one time) and won't run without it, so every take gets the real model rather than silently degrading to a worse denoiser.

## Setup

Windows only for now, since recording uses ffmpeg's DirectShow capture.

Grab the repo (git clone, or Code, Download ZIP, extract), then double-click **`Install VO Studio.bat`**. It checks for Node and FFmpeg and installs them with winget if they're missing, downloads the DeepFilterNet binary into the app folder automatically, and puts a VO Studio shortcut on your Desktop. That's the whole install.

If you already have Node 22+ and ffmpeg on your PATH you can skip the installer and just run it directly; the app fetches deep-filter by itself on first start:

```
node vo-studio.mjs
```

or double-click `VO Studio.bat`. The browser opens and asks for your script. Paste it in, or drop a `.txt` or `.md` file on the window. No special format needed, just write it the way you'd write any script:

```
# Intro
Welcome to the show. Today we go deep under the hood.

Chapter 1
Every big system is built from small parts. Let's look at the first one.
```

Headings (`# Intro`, `Chapter 2`, `OUTRO`) become parts, and paragraphs are split into one take per sentence with decimal-aware sentence segmentation. Generated production scripts whose headings begin with `PART N` import only those narration sections; preambles, Shorts tables, sourcing, and production notes are ignored. Re-import the file whenever the narration changes—the merge preserves the recordings that still match.

If you'd rather manage the file yourself, `script.json` is a plain list of entries (see `script.example.json`). VO Studio adds `n` and, when a visible section has moved, `takePart`. Those fields are the stable recording address and should be retained.

Part names are shown the way you wrote them, punctuation and all. Only the folder a take records into is reduced to a filesystem-safe form, so `## PART 3 — The Turn (10 beats)` reads properly in the sidebar.

## Projects

The sidebar picks the project. **+** starts an empty one and **↓** continues an existing project from its `script.json` — pick that file and load it into a new project or merge it into one you already have. Because the file carries each line's permanent address, dropping the matching `takes/` folder next to it reconnects every recording, which makes a project portable between machines and recoverable from a backup.

After the script loads you pick a microphone once (it's remembered), and you read. Use the **microphone** button if the device changes. **+ line** adds narration to any part and drops it in right after the line you're on; **+ scene** starts a new part. Pressing Record only records or retakes the line currently on screen. Close the app any time; on relaunch it puts you back on the first unrecorded line.

Order is editable in place. Drag a line in the sidebar to wherever it belongs — onto a part heading to put it at the top of that part, into the empty space below the list to send it to the end — or nudge the line you're on with <kbd>alt</kbd> + <kbd>↑</kbd>/<kbd>↓</kbd>. Dropping a line inside another part's block moves it into that part; it keeps its recordings either way, because takes are addressed by their permanent `takePart`/`n` rather than by position.

Close the browser tab to quit. The studio notices the window is gone and shuts the server down with it, so there is no terminal left to clean up — and because the page is built into the process at startup, a stale server can never serve you an old copy of the app. A take still recording when you close is saved and cleaned first. Pass `--keep-alive` to leave the server running headless instead.

Only one VO Studio server may use the default port. Launching it again opens the existing studio instead of silently starting another process against the same project data.

## Output

Each project lives in its own folder:

```
projects/<name>/script.json                     the lines/scenes
projects/<name>/takes/<Part>/<NN>/raw_tK.wav    raw captures, never modified
projects/<name>/takes/<Part>/<NN>/clean_tK.wav  cleaned takes
projects/<name>/final/NNN.wav                    finalized, matched clips
projects/<name>/final/vo-manifest.json           per-clip durations and text
projects/<name>/final/consistency.json           what was measured, corrected and flagged
```

The `takes/` folder is your working set — every take you record and clean. The `final/` folder is only written when you press Finalize, and holds the finished, loudness-matched clips ready to drop into an edit.

The manifest is the reason takes are per line. I feed it into a [Remotion](https://www.remotion.dev) project where every scene re-times itself to the actual read, but it's plain JSON and WAV so it fits any editor or pipeline.

## Options

```
node vo-studio.mjs [--script my-script.json] [--port 4321] [--df path/to/deep-filter.exe] [--no-open] [--keep-alive]
```

## Credits

The denoising is [DeepFilterNet](https://github.com/Rikorose/DeepFilterNet) by Hendrik Schroeter and contributors. It's an excellent open source speech enhancement model and it does the heaviest lifting in this chain, so go star it. Capture, filtering and loudness measurement are [FFmpeg](https://ffmpeg.org). The recording workflow, background pipeline, UI and finishing chain are mine.

## License

[MIT](LICENSE)
