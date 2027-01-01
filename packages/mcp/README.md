# @uilens/mcp

An MCP server that reads UI screenshots for your agent with a [uilens](https://github.com/ananjaemin/uilens) lens, a small ONNX model trained on your own app. The agent gets a short text with the visible controls and screen states instead of an image. Inference runs on your machine, on the CPU by default.

## Setup

You need Node `20.9+` and a lens: a folder with `model.onnx` and `lens.json`. [Compile one for your app](https://github.com/ananjaemin/uilens#quickstart), or download the demo lens, which only knows the `PulseBoard` demo app:

```bash
mkdir -p runs && curl -L https://github.com/ananjaemin/uilens/releases/download/v0.2.0/webapp-lens.tar.gz | tar xz -C runs
```

Add the server to `.mcp.json` (Claude Code), `.cursor/mcp.json` (Cursor) or the Codex equivalent. Use an absolute path, because many clients start servers outside your project.

```json
{
  "mcpServers": {
    "uilens": { "command": "npx", "args": ["-y", "@uilens/mcp", "--lens", "/absolute/path/to/my-app/runs/my-lens"] }
  }
}
```

| Option | Environment variable | Meaning |
|---|---|---|
| `--lens <dir>` | `UILENS_LENS_DIR` | Lens to use when a call does not pass `lensDir` |
| `--execution cpu\|coreml` | `UILENS_EXECUTION` | `cpu` (default), or `coreml` for long sessions on Apple Silicon |

The server picks up a recompiled lens without a restart.

## Tools

**`observe_screen`** reads one screenshot, given as `imagePath` or `imageBase64`:

```yaml
lens: uilens-webapp@0.1.0
latency_ms: 32.9
screen: [modal_dimmed, error_banner]
suppressed_occluded: 41
elements:
  - e1 button @(727,491) 0.88
  - e2 checkbox_toggle [active_selected] @(861,433) 0.86
  - e3 modal_close @(867,234) 0.84
  ...
```

`@(x,y)` is the click center in image pixels. Useful arguments:

- `target: { role, state }` picks the one matching element, or gives the reason there is none.
- `requiredRoles`, `requiredStates` and `uniqueRoles` say what the screen must contain.
- `format: "json"` returns the full result, and `boxes: true` adds boxes to the text.

If the result says `needs_fallback`, the agent should look at the image itself.

**`list_lenses`** lists the loaded lenses with the roles and states each can detect.

## Limits

A lens only knows the app it was trained on, and it does not read text. Keep Playwright or `agent-device` for labels and stable selectors.

## Embedding

```js
import { createUiLensServer } from "@uilens/mcp";

const server = createUiLensServer({ lensDir: "/absolute/path/to/runs/my-lens" });
await server.connect(transport); // any transport of @modelcontextprotocol/sdk
```

## Links

- [Main repository and quickstart](https://github.com/ananjaemin/uilens#readme)
- [Spec: all tool arguments and outputs](https://github.com/ananjaemin/uilens/blob/main/docs/SPEC.md)
- [Benchmarks, including token counts](https://github.com/ananjaemin/uilens/blob/main/docs/BENCHMARKS.md)
- [`@uilens/runtime`](https://www.npmjs.com/package/@uilens/runtime): the same lens as a CLI and Node API

[Apache License 2.0](https://github.com/ananjaemin/uilens/blob/main/LICENSE)
