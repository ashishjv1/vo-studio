# VO Studio Desktop

Double-click `VO Studio Desktop.bat` or `VO-Studio-2.3.0-portable.exe`.

Version 2.3 shows the microphone input level. A microphone muted on the device
itself keeps streaming silence while Windows still reports it live and at
volume, so the studio now meters the input while recording, checks the level on
startup and whenever the microphone is changed, and says so plainly when there
is no signal. A take that cleans to nothing is reported as silent instead of
being marked done.

Version 2.2 adds smoother line navigation, non-jumping script browsing,
animated recording/status feedback, and eased dialogs and notifications.
Motion is automatically reduced when Windows' accessibility setting requests it.

The portable app uses the existing `projects/` folder when the executable is
next to this repository (or inside its `desktop-dist/` folder). If it is moved
somewhere unrelated, it stores data under `Documents/VO Studio`.

The original `VO Studio.bat` browser launcher remains available as a fallback.
Both launchers use the same project format.

## Audio dependencies

DeepFilterNet is bundled in the portable executable. `ffmpeg` and `ffprobe`
must still be available on `PATH`, as they were for the browser version.

## Security and data safety

- The recorder listens only on `127.0.0.1` and every write requires a random
  per-launch token.
- The Electron renderer is sandboxed with Node integration disabled.
- Deleted lines and take versions move to each project's `.trash/` folder.
- Finalization builds separately and replaces `final/` only after verification.
- Closing the desktop window stops an active recorder, drains background
  cleaning/finalization, and closes the local server.

## Rebuild

```powershell
npm install
npm run desktop:pack
```

The portable build is unsigned, so Windows may display a SmartScreen warning.
