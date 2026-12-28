# Third-party notices for the Rive demo

The demo code and `assets/controls-*.riv` are part of uilens and use its Apache-2.0 license. The `controls-*.riv` files contain no third-party artwork, fonts or exported Rive projects. [`tools/build-controls.mjs`](tools/build-controls.mjs) writes them from scratch. It takes the type and property numbers of the format from the public MIT headers in [`rive-app/rive-runtime`](https://github.com/rive-app/rive-runtime/tree/9b33a769e8f1ce561fbc1a2f0099f9c1a3ec631d/include/rive/generated).

Everything below is by Rive and MIT licensed. The files are unmodified copies from Rive's own repositories. None of them were downloaded from the Rive Marketplace, whose community files use other licenses.

| File in this folder | Source | First commit | SHA-256 |
| --- | --- | --- | --- |
| `assets/rive-app/rating_animation.riv` | [rive-app/rive-wasm@cb470c79](https://github.com/rive-app/rive-wasm/blob/cb470c79e5daad878d2757ba82a6b0ab5e2ae6e4/js/examples/_frameworks/parcel_example_canvas/rating_animation.riv) | [3479035b](https://github.com/rive-app/rive-wasm/commit/3479035b161a494b8e55e24cd3ce415e2d8ae7a9) | `cb67c07896fa35da41a976b61499277ef2b009d6d8858c11bd671c0df5bc9630` |
| `assets/rive-app/switch_event_example.riv` | [rive-app/rive-wasm@cb470c79](https://github.com/rive-app/rive-wasm/blob/cb470c79e5daad878d2757ba82a6b0ab5e2ae6e4/js/examples/_frameworks/parcel_example_canvas/switch_event_example.riv) | [ab9fe2a6](https://github.com/rive-app/rive-wasm/commit/ab9fe2a6339b7bc2a49e0e28d6e5c488adc5740b) | `9b9c68b6319e5a186f99bb94ba5b3001f8a272cc3a4fd6a688e67b8bdf7310b4` |
| `assets/rive-app/play_button_event_example.riv` | [rive-app/rive-ios@89f26b9c](https://github.com/rive-app/rive-ios/blob/89f26b9c05db6cbadd4b123139ff6b16c5397ddd/Example-iOS/Assets/play_button_event_example.riv) | [9d9d1b97](https://github.com/rive-app/rive-ios/commit/9d9d1b979e0a877802b0915af573860861f820ab) | `a96502c8ea9d0beaa1b0177e31844eaceaa45c1aefc89dd5e549294e1eaa50ec` |

`@rive-app/canvas` 2.61.0 is installed from npm into `demos/rive-demo/node_modules` and is not copied into this repository. Its package metadata says MIT, and its source is [`rive-app/rive-wasm`](https://github.com/rive-app/rive-wasm).

Neither repository gives its example `.riv` files a separate license, so the repository's MIT license is the one that applies:

- [rive-wasm LICENSE](https://github.com/rive-app/rive-wasm/blob/cb470c79e5daad878d2757ba82a6b0ab5e2ae6e4/LICENSE): Copyright (c) 2020-2021 Rive
- [rive-ios LICENSE](https://github.com/rive-app/rive-ios/blob/89f26b9c05db6cbadd4b123139ff6b16c5397ddd/LICENSE): Copyright (c) 2020 Rive

```text
MIT License

Copyright (c) 2020-2021 Rive

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
