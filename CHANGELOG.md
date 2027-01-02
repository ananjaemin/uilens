# Changelog

All notable changes to uilens are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). `@uilens/runtime`, `@uilens/mcp`,
`@uilens/capture` and `uilens-trainer` share one version. The full contracts are in
[`docs/SPEC.md`](docs/SPEC.md).

## [Unreleased]

### Added

**Trainer**

- `uilens-pretrain` trains one shared set of starting weights, `UI-Base`, on the datasets of several
  apps.
- `uilens-train --init-from` starts a new lens from a `UI-Base` file, or from the `best.pt` or
  `last.pt` of another lens, whatever its roles. `--init-scope geometry` (default) loads the
  backbone, the FPN and the box heads. `trunk` leaves out the box heads. `metrics.json` and
  the checkpoints record the source in `init_from`, also after `--resume`.

`--init-from` is opt-in, and ImageNet weights stay the default. Mean strict F1 over 3 paired seeds on
apps the pretraining never saw:

- Android Settings, 20 frames and 300 steps: `0.3732` to `0.5295`.
- iOS Settings, 30 frames and 300 steps: `0.2790` to `0.7925`. With 45 frames and 600 steps ImageNet
  catches up: `0.8467` against `0.8514`.
- Excalidraw: between `-0.05` and `+1.29` points, which is close to no change.
- Carbon Storybook, 112 frames: worse, `0.2050` to `0.1365`.

See [Cross-app pretraining](docs/BENCHMARKS.md#ui-base) for every table and caveat.

### Fixed

**Capture**

- `--routes` and `--storybook` no longer stop the whole run when Chromium refuses or never finishes a
  screenshot, which happens on Linux when a page is replaced at that moment. The page is reported and
  left out, after 2 seconds instead of 30 when it is navigating.

## [0.2.1] - 2027-01-02

### Added

**Runtime and CLI**

- Raw RGB or RGBA pixels as input (`RawImageInput`), so a frame needs no PNG or JPEG round trip.
- `roi` and `roiMinSize` look at one region at its training scale. `subLensRoi`,
  `subLensRoiMinSize` and `roiMinSize` in a `lens.json` sub-lens rule do the same for a sub-lens.
- `skipIdentical` returns the earlier result for a byte-identical frame. It remembers 4 frames, at
  most `maxRecentBytes` (32 MiB) of input.
- `truncated` lists what `maxDetections` cut off. Unique-target checks then refuse with
  `truncated_role:*` or `truncated_state:*` instead of trusting the one match they can see.
- `non_finite_output` asks for a fallback when a model returns NaN or infinite values.
- Compact output prints `fallback_reasons` below `needs_fallback: true`.
- `selectTarget` has `rejectAmbiguousRivals` (default `false`). It also refuses when a detection
  below `minScore` matches the target. On PulseBoard after a redesign the lens had never seen,
  unsafe clicks on a seemingly unique target fell from 63 to 13, and correct ones from 10 to 8.
- `uilens observe` accepts several images, or paths on stdin with `--batch`, and has `--roi`,
  `--target-role` and `--skip-identical`. `uilens bench` has `--roi`.

**MCP server**

- `observe_screen` has `target`, `requiredRoles`, `requiredStates`, `uniqueRoles`,
  `minTargetScore`, `fallbackThreshold`, `roi` and `subLensRoi`. `target` accepts
  `rejectAmbiguousRivals`.
- A lens is reloaded after its files, or those of a sub-lens, change on disk. The new one must load
  before it replaces the old one, and changed sub-lenses are test-run first.
- `list_lenses` also returns each lens's path, element states and whether it is the default.
- `uilens-mcp --help`.

**Capture**

- `--roles` for your own role names and `--merge-canvas-hook` to label the HTML around a canvas, in
  `generic`, `routes` and `record`.
- `routes --storage-state` captures pages behind a login with a saved Playwright session.

**Trainer**

- `--roles` overrides the roles of a preset.
- `uilens-export --quantize int8` writes a mixed-precision INT8 model (`balanced` or `accurate`),
  calibrates it on a stratified sample and reports its accuracy next to FP32. `lens.json` records
  this in `quantization`.
- `--adapt-schedule {global,local}` and `--reset-optimizer` for resumed runs.
- `--sub-lens STATE=DIR@WxH` writes `roiMinSize`.
- `uilens-eval` reports how far an agent can rely on a lens: `strict_control_f1` (box and role),
  `iou75_f1`, `strict_center_hit`, `false_occluded`, `high_conf_fp`, `calibration` and
  `target_safety`. It adds 95% bootstrap intervals over screen groups, and `split_overlap` lists
  screens and images that are also in `train`.
- `--geom-aug` zooms and shifts training frames, to prepare a lens for layout changes. It is off by
  default, because it lowered the score on an app that had not changed.

**Project**

- GitHub Actions CI for the packages, the benchmark helpers and the trainer.
- A Playwright fixture recipe in `examples/recipes`.
- A README for each npm package. `pnpm pack` and `pnpm publish` build the package first (`prepack`).

### Changed

- New training defaults: `--giou-weight 1.0` adds a GIoU box loss, `--focal-denom batch` keeps
  nearly empty batches from dominating the heatmap loss, `--selection-metric strict` picks the
  checkpoint by strict F1, and `--calibrate-threshold` sets `defaultThreshold` from the `val` split.
  Switch them off with `--giou-weight 0 --focal-denom pos --selection-metric legacy
  --no-calibrate-threshold`.
  - PulseBoard, 1200 steps, one seed: strict F1 0.930 → 0.957, F1 at IoU 0.75 0.648 → 0.765,
    `false_occluded` 48 → 15. After the unseen redesign, strict F1 0.591 → 0.663.
  - Mean strict F1 over 3 seeds: +2.7 points on Excalidraw, +22.8 points on Carbon's Storybook.
- Web, Android and iOS captures share one split planner, `planStratifiedGroups`. It keeps the frames
  of a screen together, spreads roles across `train`, `val` and `test` where enough screens show
  them, and gives the same split for the same screens.
- `--overwrite` writes images to a new `images/<prefix>-gen-<id>/` folder and then replaces
  `dataset.jsonl` in one step. A run that fails or is interrupted leaves the old dataset as it was.
- `--resume` scores the starting checkpoint and an existing `best.pt` again on the current `val`
  split. The better one is exported when no later step matches it.
- Training checks its options, its device and every `train` and `val` image before it starts. This
  includes `--workers` (0 or more), `--fpn-channels` (1 or more) and `--max-side` (64 or more).
- MCP tools reject unknown arguments, so a typo can no longer switch off a check silently.
- `routes --storybook` interleaves stories evenly across components and keeps all stories of a
  component in one split, instead of taking stories in alphabetical order.
- `capture` warns when a run leaves `val` or `test` empty, captures 0-element frames, or finds no
  distinct dark frames.
- `generic` skips frames whose labels changed while the picture was taken, and fails when it
  captured none.
- INT8 lenses run on the CPU when `coreml` is requested, because CoreML leaves most of their
  operators to the CPU anyway.

### Fixed

- Detections centered in the canvas padding are dropped, and `center` is always a pixel inside the
  image. The Python and TypeScript decoders apply the same rules.
- A NaN state score no longer passes for "not occluded".
- Android trees 5,000 levels deep no longer overflow the call stack.
- Android capture restores scheduled dark theme modes, and says so when it could not read the
  original mode.
- `routes` leaves out a page that never stops navigating. Its screenshot could block for 30 seconds
  and then end the whole run.
- Web captures skip a screenshot taken while the page navigates, because its labels may belong to
  another page.
- `routes` no longer reloads a page to look for a dark theme when none of its dark frames could be
  read.
- iOS text that only looks like a field (row values, role-less XCTest paragraph or link `TextView`s,
  and disabled row-title fields) is no longer labelled `text_input`; duplicate switch-row boxes and
  `HeaderFooter` section rows are deduplicated, choice-list selection propagates from descendant
  controls so auto-explore does not mutate radio settings, and system permission alerts no longer
  report a false portrait error.
- The web labeller handles `inert`, faded and top-layer elements correctly, ignores inline
  non-blocking `aria-modal` widgets, supports `<button role="switch">` and hidden `<input>` label
  fallbacks with `<label title>` text, and recognizes prefixed badge/loading classes such as
  `cds--tag` and `cds--loading`.
- Python preprocessing passes `reducing_gap=2.0` on PIL `BILINEAR` downscales to match
  `sharp`/libvips on 3× mobile and 4K screenshots (reducing high-DPI Python↔TS parity score drift
  by >5×).
- A failed ONNX or INT8 export no longer replaces the previous `model.onnx`.
- `dataset.jsonl` and `lens.json` files that start with a UTF-8 byte order mark can be read.
- A `lens.json` that is not valid JSON is reported with its path, and one that repeats a role or state
  is rejected.
- ONNX Runtime no longer prints harmless warnings on Linux, such as for a GPU without a PCI bus ID.
  Importing `@uilens/runtime` changes `ort.env.logLevel` from `'warning'`, its default, to `'error'`.
  Any other level set before the import is kept, and so is any level set after it.
- The warning about missing dark frames also works for runs with several routes.
- Turned spinners are labelled at their real size, not with the larger box around the rotated square.
- An iOS row and the button that fills it are labelled once, and controls that are mostly cut off or
  blurred behind a navigation bar are left out.
- Synthetic spinners no longer share an output cell with their button, which replaced the button's
  size and `loading_inline` state in the training targets. This holds for every `--max-side`.
- Synthetic modals and toasts are skipped on frames too small or narrow for them, instead of failing
  or adding invalid boxes, and `toast_visible` is cleared when a modal hides the only toast.
- Validation uses all `--eval-limit` frames. With 201 frames and a limit of 200, it used 101.
- Training stops at the first non-finite loss or gradient, before it reaches the weights.

### Security

- Credentials in URLs are redacted in capture logs, page errors and the screen groups of `routes`.
- Text of iOS password fields stays out of datasets, also when another node repeats it.
- Mobile exploration does not tap rows that contain a slider, picker or other adjustable control,
  or iOS controls that cannot be hit.
- A padded `roi` is limited to 2^26 pixels, so a bad `roiMinSize` cannot exhaust memory.
- Errors about an invalid `--storage-state` file never quote its contents.

### Performance

Measured in each pull request against `216de74` on Apple Silicon machines that were shared with
other work, so treat the times as indicative. For valid input, outputs matched the base in the parity
checks of each pull request.

| PR | Area | Result |
| --- | --- | --- |
| [#1](https://github.com/ananjaemin/uilens/pull/1) | iOS and Android trees | Synthetic iOS list with 5,000 nodes: 409 → 3.5 ms. Android, 2,000 nodes 1,000 deep: 290 → 8.3 ms. Flat Android trees: about the same |
| [#2](https://github.com/ananjaemin/uilens/pull/2) | Runtime | 8 identical concurrent PNGs with `skipIdentical`: 165 → 25 ms. One decode per frame for a lens and its sub-lens |
| [#3](https://github.com/ananjaemin/uilens/pull/3) | MCP | Repeated frame, p50: 33 → 0.65 ms. Different frames: 36 → 30 ms |
| [#4](https://github.com/ananjaemin/uilens/pull/4) | `routes` capture | Loads up to 4 pages ahead: 1.7x to 4.5x faster |
| [#5](https://github.com/ananjaemin/uilens/pull/5) | Web labeller | 3.0x to 10.3x faster, no differences on 20,000 fuzzed pages |
| [#6](https://github.com/ananjaemin/uilens/pull/6) | Android MJPEG benchmark stream | 256-byte chunks: 2.7 → 0.32 ms. 64 KiB chunks: about the same. A damaged stream buffers at most 4 MiB |
| [#7](https://github.com/ananjaemin/uilens/pull/7) | Trainer | Six validation rounds on MPS: 3.9x to 4.4x faster. INT8 export: 2.2x to 2.6x faster |
| [#8](https://github.com/ananjaemin/uilens/pull/8) | Collector and capture CLI | `--help`: 1,180 → 58 ms. Overwriting 5,000 images: 1.40 → 0.56 s. Closed tabs are released |
| [#9](https://github.com/ananjaemin/uilens/pull/9) | Benchmark scripts | Visibility count of 49 controls: 39 → 1.7 ms. JPEG stream in 4 KiB chunks, one 1.57 MB frame: 38 → 0.38 ms |
| [#10](https://github.com/ananjaemin/uilens/pull/10) | MCP stdio | 7 MiB image over a normal pipe: 304 → 130 ms. 1 MiB requests were slower in that run: 95 → 111 ms |
| [#11](https://github.com/ananjaemin/uilens/pull/11) | Runtime CLI | 20 images in one process: 3.6 → 0.8 s on the CPU, 16.4 → 2.6 s with CoreML |

## [0.2.0] - 2026-12-28

### Added

- `uilens-capture ios` labels an app in a booted iOS Simulator.
- `uilens-capture routes` captures a list of routes or a whole Storybook, and `record` captures
  while you click through your app.
- `createPlaywrightCollector` collects frames from existing Playwright tests.
- Optional CoreML execution on Apple Silicon: `--execution coreml` or `UILENS_EXECUTION`. New
  sessions are checked against the CPU, and frames run on the CPU when CoreML is missing, fails or
  returns bad values.
- Benchmarks for iOS, CoreML, UI drift with `--resume`, a 24-step QA flow and a Rive canvas, and the
  Rive demo.
- A quickstart that uses the published npm packages.

### Changed

- `close()` waits for frames in progress before it releases a lens.

## [0.1.0] - 2026-12-26

First release.

- `@uilens/runtime`: CPU-first ONNX engine and `uilens` CLI with compact text output, modal
  occlusion, one level of sub-lenses, target selection and fallback reasons.
- `@uilens/mcp`: stdio MCP server with `observe_screen` and `list_lenses`.
- `@uilens/capture`: labelled datasets from the PulseBoard, NodeTrail and OpticFlow demos, public
  web pages and Android apps.
- `uilens-trainer`: training, ONNX export with a parity check, and evaluation.
- Clean-room demos, benchmarks and recipes.

[0.2.1]: https://github.com/ananjaemin/uilens/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/ananjaemin/uilens/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/ananjaemin/uilens/releases/tag/v0.1.0
