# Qwen3-TTS on Apple Silicon

Mac-specific follow-up to upstream PR #48. This change contains only TTS integration fixes.

## Setup

Use the Apple Silicon build on a Mac with Python 3.11 and FFmpeg available. Prepare the voice environment in Mac settings, then open Settings → TTS, select Qwen3-TTS, choose a mode and size, and download that model. Preview before pressing Save. Downloading a model does not select Qwen as the saved voice.

Start with Custom Voice 0.6B on an 8 GB Mac. The GPU budget is an estimate, not a live memory measurement or a guarantee that models fit. A local 7B chat model plus Qwen can exceed the unified-memory budget; the bar reflects this. Voice Design requires the 1.7B model. Each mode/size has a separate download.

Setup, offline readiness checks, worker playback and installed-parts inventory now use the same Mac speech cache: `~/Library/Application Support/Capri Desktop/speech-models/hub`, or the `whisper/hub` folder inside the requirements location you selected. The existing Mac storage move includes this cache. Preview/inference stays offline after the explicit download.

Models are downloaded as plain files into `hub/models--Qwen--Qwen3-TTS-…/capri-files` (with a `.capri-complete.json` list of every file and its size, written only when the download is whole), not into the Hugging Face cache's `blobs/` + `snapshots/` layout. That layout needs symbolic links, which exFAT and FAT32 disks (most external drives) do not have. Downloads made in the old layout keep working and are not downloaded again; a half-finished old one is removed after a good new download.

The voice environment is built with `--copies` (and a real `lib64` folder on 64-bit Linux) when the disk it goes on has no symbolic links.

Qwen is only reported ready when the Python packages qwen-tts declares are installed at the right versions and import, PyTorch uses the GPU the PC has (an NVIDIA GPU or Apple Silicon), and the model files are complete. The worker repeats the package and GPU check once before loading, and refuses to run on the CPU of a PC that has a GPU (that was unusably slow): the line is spoken with Edge-TTS and the reason is logged. `CAPRI_QWEN_ALLOW_CPU=1` overrides it (for older NVIDIA cards, such as Pascal or Maxwell, that the bundled PyTorch build cannot use; the "needs repair" message says so). PCs with no GPU at all still run on the CPU.

Whisper's models (tiny to large-v3) are fetched the same way, as plain files; one already in the cache's old layout is used as it is. Every Python process is started with an explicit `HF_HUB_CACHE`, so a user's own variable cannot move the models away from where the inventory, removal and move look. Before a Qwen download the free space is checked, and the Linux Ollama archive's symbolic links become copies on disks without them.

Everything the setup prints (pip, downloads, the checks above) is also written to the app's log, so it appears in the terminal of a dev run and in the bug report; progress bars are thinned to about one line per 10%.

The loader resolves the downloaded snapshot to a local path before calling qwen-tts; loading by repository ID caused a Hub API request to fail in the offline worker even after downloading.

MPS uses BF16 on macOS 14+ to avoid the FP16 generation-logit overflow seen in testing, and FP32 on older MPS runtimes, with PyTorch SDPA attention. FlashAttention is selected only for CUDA. Switching modes/sizes clears the previous MPS allocation cache as well as the previous model and clone prompt.

## Checks

- `npm run test:qwen-mac`: checks the shared Mac cache and storage plan, offline snapshot loading, MPS model replacement/cache release and a real FFmpeg 24 kHz pitch-filter duration regression, without downloading models.
- `npm run test:qwen-install`: symlink-free download (with `os.symlink` made to fail), completeness checks, old-layout compatibility, package/GPU preflight, setup log mirroring and the venv/symlink helpers, without downloading anything.
- `npm run test:gpu-budget`: existing budget/model-selection tests.
- `npm run typecheck`: main/preload and renderer type checks.

Runtime validation and its limits are recorded below.

### Runtime validation — 2026-11-24

On Apple A18 Pro, 8 GB unified memory, macOS 27.0, Python 3.11.18, qwen-tts 0.1.1 and PyTorch 2.15.0:

- Downloaded CustomVoice 0.6B and its speech tokenizer; both weight files passed their published SHA-256 checks. Offline readiness returned true.
- The real worker generated two English lines with `HF_HUB_OFFLINE=1`, strict Qwen mode and no fallback. Both responses reported `provider: qwen3-tts` and `device: mps`.
- The two-line run, including model loading, took 24.82 seconds. This is a local smoke-test measurement, not a latency guarantee. The decoded outputs were 1.51 and 1.98 seconds long, finite and non-silent; both used the +32 Hz pitch setting. The worker reused the loaded model and exited successfully after stdin closed.
- FP16 initially failed with non-finite generation probabilities; BF16 completed the same requests. Loading by repository ID initially failed offline; using the local snapshot resolved it.
- The independent packaged app reported the model ready and returned a successful preview through preload/IPC in 19.48 seconds, leaving the saved provider unchanged. Closing the app also stopped its Qwen worker.
- TypeScript checks, 11 GPU-budget tests and the standalone Mac cache/audio/MPS checks pass. Apple Silicon app and DMG packaging/signature checks pass.

The 1.7B, Voice Design and real voice-cloning models were not downloaded or runtime tested on this 8 GB Mac. MPS model replacement is tested with mocks, not a second live model. Older macOS/FP32 fallback, Intel, Windows/CUDA and Linux runtime were not tested. The build is locally development-signed and is not notarized.
