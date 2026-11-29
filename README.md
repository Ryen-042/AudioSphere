# AudioSphere

Offline audio tools for Windows, built around a local **Voice Isolator**
([inworld-ai/voice-isolator](https://github.com/inworld-ai/voice-isolator), Apache-2.0).
One desktop app: a native WebView2 window hosting a React UI, backed by an in-process Python engine.
Nothing leaves the machine.

## Run

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e ".[dev]"
cd ui; npm install; npm run build; cd ..
.\.venv\Scripts\python.exe -m audiosphere
```

Needs `ffmpeg`/`ffprobe` on `PATH` (bundled in the package) and the model files in `models\` (see Package).

UI development: `cd ui; npm run dev`, then `AUDIOSPHERE_DEV_URL=http://localhost:5173 python -m audiosphere`
(or open the URL in a browser, where a built-in mock engine stands in for Python).

## Test

```powershell
.\.venv\Scripts\python.exe -m pytest tests               # engine; includes 11 slow tests that load the real model
.\.venv\Scripts\python.exe -m pytest tests -m "not slow" # fast subset
cd ui; npm test; npm run typecheck
```

## Layout

| Path | What |
|---|---|
| `audiosphere/engine/media.py` | ffprobe/ffmpeg: probe, mono decode (true channel average), waveform peaks |
| `audiosphere/engine/project.py` | Edit-list schema and validation (the UI → engine trust boundary) |
| `audiosphere/engine/render.py` | Streams clips (gain, join fades) into one ffmpeg encoder; WAV/FLAC/MP3/M4A/OGG |
| `audiosphere/engine/preview.py` | Live preview: the timeline as a seekable WAV over loopback HTTP (token + Host checks); same block generator as Export |
| `audiosphere/engine/isolate.py` | Voice Isolator wrapper: lazy model, per-window progress, cancel |
| `audiosphere/engine/separate.py` | Vocal/music separators (MelBand RoFormer, MDX-Net) via `audio-separator`, with progress and cancel |
| `audiosphere/engine/methods.py` | The isolation methods and what the UI tells people about each |
| `audiosphere/gpu.py`, `audiosphere/cli.py` | Optional GPU components (download, install, start-up) and the packaged app's entry |
| `audiosphere/engine/custom.py` | Models people add to the models folder, and their saved descriptions |
| `audiosphere/engine/benchmark.py` | Tests an added model; writes its description or an AI prompt for it |
| `audiosphere/engine/scan_numba.py` | Compiled CPU scan (~1.5x end to end on CPU; verified against the library's reference) |
| `audiosphere/engine/jobs.py` | Background jobs with progress, ETA, cancel |
| `audiosphere/api.py` | The object exposed to JavaScript; the UI never supplies file paths |
| `ui/src/edit.ts`, `state.ts`, `history.ts` | Pure editing logic: split, delete, insert, reorder, gain, undo/redo |
| `ui/src/player.ts` | Playback via an `<audio>` element on the preview URL; A/B swaps the stream and resumes in place |
| `ui/src/Timeline.tsx` | Timeline with waveforms (one viewport-sized canvas), drag-reorder, trim handles, zoom |
| `audiosphere/api.py` `_on_drop` | Files dropped on the window (audio, or a `.asproj`): read in Python, so paths never reach the UI |
| `ui/src/audition.ts` | Listen to a library file straight from the engine (own preview server), no timeline needed |
| `ui/src/Relink.tsx` | Dialog for project files that moved; one answer also finds files beside it |
| `spike/` | CPU benchmark and int8 experiment (kept as a record; not part of the app) |

## Isolation methods

The Isolate button opens a chooser that explains each method and estimates its time for the selection
(`audiosphere/engine/methods.py` holds the text and the measured CPU speeds):

| Method | For | CPU speed (i5-1135G7) |
|---|---|---|
| Clean voice (Voice Isolator) | Speech: removes noise and music, and a singer with it | ~9.7 s per second of audio |
| Separate vocals, best quality (MelBand RoFormer) | Songs: vocals and music as stereo files | ~4.9 s per second |
| Separate vocals, faster (MDX-Net Kim_Vocal_2) | Songs, smaller and quicker | ~2.9 s per second |

### Your own models

Copy a model into `models/separation/` (in the package: `_internal\models\separation\`) and open
**Isolate… → Add or test your own models…**:

- `.onnx` MDX-Net models whose settings are in the UVR list (`mdx_model_data.json`), and `.ckpt` models
  (RoFormer and similar) together with a `.yaml` settings file of the same name.
- The model must return vocals and music. Models that return other stems (drums, bass…) are refused with the
  names of what they returned. Demucs and VR models are not supported.
- **Test this model** runs it on 20 seconds from the middle of a library file and measures the speed on this
  computer, the file size, and whether the vocals and music add back up to the original. The description is
  written from those facts and saved next to the model as `<model file>.json`. It says nothing about audio quality.
- **Get an AI prompt** copies a prompt with the measurements to paste into any AI chat (online or local). Paste
  the chat's JSON reply back with **Use this description**; it is checked before it is saved. The prompt tells the
  AI to say nothing about quality when it does not recognise the model. Nothing about your audio files goes into it.

## Waveforms

- **Show original** (toolbar): draws the recording an isolated voice came from, in orange, behind the voice's waveform
  on the timeline, aligned to the right place in it (what isolation took out shows around the voice).
- The library's **Waveform** button can be pressed on several files. Their waveforms appear below the timeline, each in its
  own colour (up to six), on one time axis: **Overlaid** in a single panel (translucent fills with solid edges, so every
  file shows through the others) or **Stacked** one above another. Hiding one keeps the others' colours. The file being
  played from the library shows its playhead (also when paused); clicking the waveform moves it.

### Sync

With two or more waveforms shown, **Sync** gives them one playhead and one play button (**Space** plays and pauses them
while Sync is on):

- Each file has a **hear** tick. With one ticked, the others only follow its playhead ("sync the playhead to this one,
  only its audio plays"); with several ticked they all play together, added up (the engine mixes them into one stream, so
  they cannot drift apart, and a soft limiter keeps a loud sum from clipping). At least one stays ticked.
- Ticking or unticking, or changing an offset, carries on from the same moment.
- **starts at** shifts a file on the shared axis (seconds). An isolated part is placed where it was cut from when its
  original is shown too; set the others by hand to line unrelated files up.
- The speed control applies. Starting the timeline or a library file pauses the synced playback, and the other way round.

## Trim silence

The toolbar's **Trim silence** opens a panel above the timeline. It acts on the selected clips (or all of them) and
changes nothing until **Apply**:

- The silences are found from the waveform overview already in the UI, so the proposal follows the controls instantly.
  They are shaded on the waveform (red hatching) and the panel says how much would go ("Removes 3:12 of 14:20 (22%) in
  41 cuts").
- **Quieter than** (dB, after the clip's volume; **Auto** picks it from the recording's noise floor), **for at least**
  (pauses shorter than this stay) and **leave ... of each pause** (0 removes a pause completely; otherwise half of the
  chosen time stays on each side, so speech is not clipped and the result does not sound rushed).
- **Play the result** (on by default) plays what the cuts would leave, with the playhead following the real timeline, so
  the result can be heard before anything is cut. Nothing is rendered or processed; export is the only heavy step.
- **Apply** replaces each clip by its pieces in one step (Ctrl+Z puts everything back). A clip that is quiet from end to
  end is left alone. Isolate the voice first if music or noise fills the pauses; the cuts then apply to the voice and
  its original together.

## Speed

- **Playback speed** (toolbar, or **Q** slower / **E** faster): 0.5x to 3x in steps, same pitch. It applies to the timeline
  and to library files, and changes nothing in the project or the export.
- **Export speed** (next to the format): the exported file plays that much faster at the same pitch and is that much
  shorter (ffmpeg `atempo`, chained above 2x; the size estimate follows). It applies to the timeline export and to
  exporting a library file. Speech gets hard to follow above about 2x.
- Pausing a library file keeps its playhead on the waveform; clicking the waveform moves it, paused or not.

## Projects, history and tasks

- **History.** Every project is kept automatically as one entry (Open menu's arrow); opening an entry and editing keeps
  updating that same entry. Saving writes an `.asproj` file and links it to the entry; opening that file continues the
  entry (autosaved changes newer than the file win). Autosave, how many entries to keep and "clear history" are in Options.
  Nothing deletes an entry except an explicit delete and the limit.
- **Tasks.** Model jobs (isolation, model tests) wait in a queue, one at a time; export, combine and the GPU download
  start at once. The status bar shows the running task and "N more" opens the list with a cancel button for each. Editing
  carries on meanwhile; a result is applied only to clips that are still what the task was started for.
- **Library.** The panel can be hidden (Ctrl+B) and resized; files can be grouped (and ungrouped) without leaving the
  library, and a group can be collapsed.

## Fades

Each clip has a fade in and a fade out (a smooth S-curve). Drag the dots at the top of a clip, use the arrow keys on a
dot, or type seconds in the **Fade** boxes for the selected clips. Preview and export use the same code, so they match.
A fade at a seam makes it a real join (no longer seamless); fades that would overlap are shortened.

## Export

**Export…** opens a dialog:

- **What:** the timeline as one file, or every library file as its own file in a folder (a name already taken gets a number).
- **Preset** (Podcast, Voice small file, Streaming, Archive) or the format, quality (bitrate), speed, loudness and mono by hand.
  The last choices are remembered.
- **Loudness** is measured first (EBU R128 through ffmpeg's `loudnorm`) and then set to the target (−23, −16, −14 LUFS or
  your own) as a plain gain, so the sound is not squeezed; if the peak would go over −1.5 dBTP the filter limits it.
  **Measure the loudness** shows the timeline's integrated loudness, true peak and range without exporting.
- **Mono** is the plain average of both channels.

## Comparing isolation methods

In the Isolate chooser, **Compare several methods** runs two or more methods on the same file (or one selected part).
The timeline is not changed: the results join the library, named by method (for example `talk (vocals · RoFormer)`),
and the original and every result open side by side in the sync viewer, with a **hear** tick for each.

## Details (title, artist, cover art)

- **Taken from your file.** The first file you import gives the project its details: title, artist, album, album artist,
  year, track, genre, comment and the cover picture. Other files do not replace them; the Details dialog can take another
  library file's instead.
- **Edit and write.** Export… has **Edit details…** (the text, a cover picture you choose, remove cover) and a switch for
  writing them into the file. They are saved with the project and its history entry. Exporting every library file writes
  each file's own details (a file made by Isolate gets those of the file it was made from).
- **Without exporting.** The toolbar's **Details…** opens the project's details at any time. Each imported file's library
  row shows its title and artist and has a **tag button** that opens what the file itself says: change it and **Save into
  the file** (the audio is copied stream for stream, not re-encoded, through a temporary file that is checked before it
  replaces the original; the app asks first and names the file) or **Use for the export** (the file is not touched). MP3, M4A,
  FLAC, Ogg and WAV files can be changed in place; other kinds can only have their details used for exports. Details this
  app does not know (composer, ...) are kept.
- **Formats.** MP3 (ID3v2.3), M4A and FLAC carry text and cover; Ogg carries text and the cover as a picture comment; WAV
  keeps the text but has no place for a cover or the album artist. A cover is always stored as a JPEG of at most 1000 px, so
  project files stay small. `audiosphere/engine/tags.py` reads and builds all of this; an unreadable tag is left empty.

## Names, markers, loop and keys

- **Clip names:** double-click a clip (or select it and press F2) to give it a name; empty goes back to the file's name.
- **Markers:** press M (or the Marker button) to put a named point on the ruler. Click one to go there; double-click or Enter renames or deletes it. Markers stay at their time when you edit the clips. MP3 and M4A exports write them as chapters (other formats cannot hold chapters).
- **Loop:** the Loop button (L) repeats the highlighted part, else the selected clips, else everything.
- **Options:** theme, starting values for export and the silence trimmer, every keyboard shortcut (rebindable), and the data and model folders.
- **Keyboard:** Tab stays inside a dialog; ← → move between clips, and the ruler is a slider (← → 1 s, Shift 10 s).

## Package

```powershell
.\.venv\Scripts\python.exe -m pip install pyinstaller   # once
.\.venv\Scripts\python.exe packaging\build.py
```

Produces the portable folder `dist\AudioSphere\` (~2.2 GB); copy it to another Windows PC and run `AudioSphere.exe`.
No installer is needed (`--installer` still works if Inno Setup 6 is present). Nothing is downloaded: the build copies the
ffmpeg on `PATH` and everything in `models\`, the permanent model store that a build never touches:
`models\denoiser.safetensors` (Voice Isolator) and `models\separation\` (the two vocal models and their config files).
The app needs no Python, ffmpeg or network. Check a package with
`AudioSphere.exe --self-test clip.wav report.json` (runs all three methods and an export headlessly).
Needs the Edge WebView2 runtime (part of Windows 11).

### Updating a package without rebuilding

```powershell
.\.venv\Scripts\python.exe packaging\update.py [package folder ...]   # default: dist\AudioSphere
```

The app's own code ships as plain files in `_internal\audiosphere`, so an update copies those and the UI in seconds
(nothing downloaded, program and models untouched). Run `build.py` again only when a Python dependency changes.

### GPU acceleration (NVIDIA)

One package serves CPU-only and NVIDIA machines. It carries the CPU build of PyTorch; the GPU needs the CUDA build
*instead*, so **Options (gear) → GPU acceleration** downloads it once per computer:

- Needs an NVIDIA driver that supports CUDA 13.2 or newer (shown in the dialog, with the card and driver).
- Downloads ~2.3 GB (PyTorch, torchvision, torchaudio, ONNX Runtime GPU) from download.pytorch.org and pypi.org over
  HTTPS, resumable, each file checked against a SHA-256 pinned in `audiosphere/gpu.py`. It needs ~5.4 GB free while
  installing; ~3.1 GB stay in use afterwards. This is the only network use in the app.
- The files are unpacked into `%LOCALAPPDATA%\AudioSphere\gpu\torch-2.15.0-cu132` and tested in a separate process;
  from the next start `audiosphere.cli` puts them ahead of the bundled libraries. App updates never touch them.
- The wheels stay in `%LOCALAPPDATA%\AudioSphere\gpu\downloads`. Copy them to the same folder on another computer (or
  put files you downloaded elsewhere there) and press Install: nothing is downloaded again.
- Options can switch the GPU off, delete the downloaded wheels, or remove the installed files.
- `AudioSphere.exe --gpu-probe` prints what PyTorch and ONNX Runtime load; `--self-test` records the device, the ONNX
  Runtime providers and the seconds each step took. A different PyTorch version in a future build means a new download.

## Not built yet

GPU path testing (this development machine has no GPU). Open for release: the bundled ffmpeg is a GPL
build (see `packaging/THIRD-PARTY-NOTICES.txt`); an LGPL build would be a smaller, simpler licence.
