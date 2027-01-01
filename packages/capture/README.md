# @uilens/capture

Turns the screens of your own app into a labeled dataset for a [uilens](https://github.com/ananjaemin/uilens) lens, without labeling by hand. Web labels come from the HTML tags and ARIA roles on the page, mobile labels from the accessibility tree. Each frame is a screenshot with the role, state, box and text of every visible control.

You need Node `20.9+`.

```bash
npm install @uilens/capture
npx playwright install chromium   # web captures only
```

## Playwright tests

Attach a collector to the page of an existing test and run it with one worker.

```js
import { createPlaywrightCollector } from "@uilens/capture";

const collector = createPlaywrightCollector({ out: "data/my-app" });
collector.attach(page);        // captures page loads, clicks and form changes
// ...your existing test, unchanged...
await collector.finish();      // writes data/my-app/dataset.jsonl
```

Call `await collector.capture(page)` to save one exact moment instead, such as an open menu. [Full recipe](https://github.com/ananjaemin/uilens/blob/main/examples/recipes/playwright-auto-capture.mjs).

## CLI

```bash
npx -y @uilens/capture record --url http://localhost:3000 --out data/my-app
npx -y @uilens/capture routes --url http://localhost:3000 --routes /,/settings,/billing --out data/my-app
npx -y @uilens/capture routes --storybook http://localhost:6006 --out data/my-app
npx -y @uilens/capture android --package com.example.app --out data/my-app
npx -y @uilens/capture ios --bundle com.example.app --out data/my-app
```

Once the package is installed, the command is `uilens-capture`:

| Command | What it captures | Needs |
|---|---|---|
| `record` | Your web app while you click around in a browser window | `--url` |
| `routes` | Many routes, or every story of a Storybook, at three sizes in light and dark | `--routes`, `--routes-file` or `--storybook` |
| `generic` | One page, at the same sizes and themes | `--url` |
| `android` | An app over `adb`, in light and dark theme | An emulator, or a device named with `--serial` |
| `ios` | An app in the iOS Simulator, in light and dark theme | Xcode and a booted simulator. Uses [`agent-device`](https://www.npmjs.com/package/agent-device), through `npx` when it is not installed |
| `webapp`, `canvas`, `studio` | The uilens demo apps | |

See `uilens-capture --help` for all options.

- **`routes` and `generic` never click or type,** so capture modals and menus with `record` or a collector. Give `routes` at least 3 routes, as each one goes whole into `train`, `val` or `test`.
- **`android` and `ios` open rows that look safe** and go back. They skip switches, buttons, and rows about accounts, passwords, payments or resets. Use `--no-explore` to stay on the current screen.
- **Dark frames** follow `prefers-color-scheme`. `routes` and `generic` warn when no page does. For an app with its own theme switch, use `record` or a collector.
- **Pages behind a login:** `routes --storage-state auth.json` uses a session saved with Playwright's `context.storageState({ path })`. Keep that file out of git.

## Output

`--out` holds `dataset.jsonl`, with one frame per line, and the PNG files in `images/`. An existing dataset is only replaced with `--overwrite`, once the new one is complete. [Train a lens on it](https://github.com/ananjaemin/uilens#quickstart) and run that with [`@uilens/runtime`](https://www.npmjs.com/package/@uilens/runtime).

**Screenshots are not redacted.** Whatever the screen shows is in the image, so capture with test data.

## Limits

- Labels are as good as the markup: a `<div>` with a click handler and no role is not labeled.
- A `<canvas>` needs a hook of yours, `window.__UILENS_CANVAS_GT__()`, that returns what it draws. See the [spec](https://github.com/ananjaemin/uilens/blob/main/docs/SPEC.md).
- On iOS, short text buttons in a bar, such as "Edit", are labeled `icon_button`. The accessibility tree does not tell them from icons.

## Links

- [Main repository and quickstart](https://github.com/ananjaemin/uilens#readme)
- [Spec: dataset format, roles and privacy](https://github.com/ananjaemin/uilens/blob/main/docs/SPEC.md)
- [`@uilens/mcp`](https://www.npmjs.com/package/@uilens/mcp): a lens as an MCP server

[Apache License 2.0](https://github.com/ananjaemin/uilens/blob/main/LICENSE)
