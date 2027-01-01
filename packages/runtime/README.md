# @uilens/runtime

Reads a UI screenshot with a [uilens](https://github.com/ananjaemin/uilens) lens, a small ONNX model trained on your own app. It returns the visible controls (role, state, click center, box) and the screen states, such as an open modal or toast. Inference runs on your machine, on the CPU by default.

You need Node `20.9+` and a lens: a folder with `model.onnx` and `lens.json`. [Compile one for your app](https://github.com/ananjaemin/uilens#quickstart), or try the prebuilt demo lens below.

```bash
npm install @uilens/runtime
```

## CLI

```bash
mkdir -p runs && curl -L https://github.com/ananjaemin/uilens/releases/download/v0.2.0/webapp-lens.tar.gz | tar xz -C runs
curl -L -o runs/sample.png https://raw.githubusercontent.com/ananjaemin/uilens/main/docs/assets/sample-pulseboard-modal.png
npx -y @uilens/runtime observe runs/sample.png --lens runs/webapp-lens --no-boxes
```

```yaml
lens: uilens-webapp@0.1.0
latency_ms: 34.9
screen: [modal_dimmed]
suppressed_occluded: 27
elements:
  - e1 checkbox_toggle [active_selected] @(336,505) 0.89
  - e2 text_input [disabled] @(195,462) 0.80
  ...
```

This lens only knows the demo app. Once the package is installed, the command is `uilens`:

| Command | What it does |
|---|---|
| `uilens observe <image>... --lens <dir>` | Reads one or more images and loads the lens once |
| `uilens observe --batch --lens <dir>` | Reads image paths from stdin, one per line |
| `uilens bench <image> --lens <dir>` | Measures latency |

Use `--format json` for the full result, and `uilens --help` for all options.

## API

```js
import { UiLensEngine, selectTarget } from "@uilens/runtime";

const lens = await UiLensEngine.load("runs/my-lens");        // load once, reuse every step
const role = "modal_close";

const seen = await lens.observe("screenshot.png", { requiredRoles: [role], uniqueRoles: [role] });
const { element, reason } = selectTarget(seen, { role });    // one match or a reason, never a substitute

if (!seen.needsFallback && element) console.log("click", element.center);
else console.log("ask a VLM", reason ?? seen.fallbackReasons);

await lens.close();
```

Check both: `selectTarget()` judges only the target, `needsFallback` the whole reading.

- **Input:** a file path, an encoded image in a `Buffer`, or raw pixels as `{ data, width, height, channels }`. Coordinates are pixels of that image. With Playwright, take screenshots with `scale: "css"` so they match `page.mouse`.
- **`UiLensEngine.load(dir, options)`:** `threads` (default `4`), `execution: "coreml"` for long loops on Apple Silicon, and `skipIdentical` to reuse the result of a repeated frame.
- **`observe(image, options)`:** `threshold`, `roi`, `requiredRoles`, `requiredStates`, `uniqueRoles` and more. All are typed and documented in the package.
- **Logs:** importing the package raises ONNX Runtime's log level from `warning` to `error`. For its warnings, set `env.logLevel` from `onnxruntime-node` after the import and before the first `load()`.

## Limits

A lens only knows the app it was trained on, and it does not read text. When `needsFallback` is `true`, look at the screenshot another way.

## Links

- [Main repository and quickstart](https://github.com/ananjaemin/uilens#readme)
- [Spec: lens format, outputs and fallback reasons](https://github.com/ananjaemin/uilens/blob/main/docs/SPEC.md)
- [Benchmarks](https://github.com/ananjaemin/uilens/blob/main/docs/BENCHMARKS.md)
- [`@uilens/mcp`](https://www.npmjs.com/package/@uilens/mcp): the same lens as an MCP server
- [`@uilens/capture`](https://www.npmjs.com/package/@uilens/capture): captures labeled training data from your app

[Apache License 2.0](https://github.com/ananjaemin/uilens/blob/main/LICENSE)
