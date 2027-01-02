# Press a canvas button by its text, inside an iOS app

The lens says where the buttons are, and not what they say. This demo adds Apple Vision to it, all inside one iOS app: type `Comfort`, and the app finds the button with that text on its screen and presses it. Nothing leaves the device.

The screen is [Wayfare](../../demos/map-booking), which draws everything on one `<canvas>`. iOS accessibility sees no buttons in it. The lens sees three `card`s and six `badge_chip`s, so only the text tells them apart.

1. **Find:** [`Lens.swift`](./Sources/Lens.swift) runs the lens on Core ML.
2. **Read:** [`Labels.swift`](./Sources/Labels.swift) reads the screen once with Vision and gives each piece of text to the smallest button that holds it. Text behind a modal is dropped.
3. **Choose:** exactly one button must say the words. None, or more than one, and the app presses nothing and says why.
4. **Press:** only if the button still looks the same as when it was read.

`Lens.swift` and `Labels.swift` do not depend on the demo. Copy them into your app.

## Results

Every button was asked for by its text, on 70 screens (10 boards, 7 steps each) that were used neither for training nor while writing this code. iPhone 17 Simulator, iOS 27.3, M1 Max, on 2027-01-03.

| Interface | Right button | Refused | Wrong button |
|---|---:|---:|---:|
| English | 767 of 770 | 3 | **0** |
| Korean | 695 of 770 | 75 | **0** |

Of each 770, 630 share their role with another button on the screen, so the lens alone could not pick them.

- **68 of the 75 Korean refusals are buttons the lens did not find.** It was only trained on English screens. Train on the languages your app shows.
- **Finding took about 65 ms and reading about 710 ms** (medians). The Simulator runs Core ML on the CPU only, and other programs were running. We have not measured a real iPhone.
- The app is 3.7 MB, of which the model is 3.2 MB. Core ML and Vision are part of iOS.

## Limits

- **Reading is slow.** Do it only when the text decides, not on every frame.
- **Set the language.** Vision follows the first one in `languages`. With English first it read none of the Korean buttons. With Korean first it sometimes adds a Korean syllable to an English word, which ends in a refusal.
- **Icons without text** cannot be asked for.
- **Simulator only.** `build.sh` makes no signed app for a real device.
- The demo presses by sending a click to its own web view. An app cannot tap in other apps.

## Run it

You need Xcode, a booted iOS 18 or later Simulator, and a Wayfare lens with its `best.pt` ([how to train one](../../docs/BENCHMARKS.md)). From the repository root:

```bash
uv run --project trainer --with coremltools==9.0 --with torch==2.7.0 --with torchvision==0.22.0 \
  examples/ios-text/export_coreml.py runs/map-booking-lens runs/Wayfare.mlpackage data/map-booking/images/map_0036*.png
bash examples/ios-text/build.sh runs/Wayfare.mlpackage runs/map-booking-lens
xcrun simctl install booted runs/UiLensText.app
xcrun simctl launch booted com.uilens.textdemo             # the demo
xcrun simctl launch booted com.uilens.textdemo --eval 10   # the table above, in about 2 minutes
cat "$(xcrun simctl get_app_container booted com.uilens.textdemo data)/Documents/evaluation.json"
```

`export_coreml.py` compares the result with `model.onnx` on the images you pass, and fails if they differ too much. Its input is fixed to 320x640, which fits portrait iPhones without a home button.
