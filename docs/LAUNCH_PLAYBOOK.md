# uilens Launch Playbook

Two separate launches. **Track 1 is US / global and English only. Track 2 is Korea and starts two days later.** Do not mix languages or audiences in one post.

**Where numbers come from.** Every number must trace to a report in `runs/` made by a script in `benchmarks/`, or to the README. The demos are clean-room: `demos/*` and the stock Android Settings app. Never cite a proprietary app, screenshot or internal name.

**Who writes.** The drafts here are fact sheets. The founder writes the final words. On Hacker News and Reddit, do not paste LLM-written or LLM-polished text.

---

## 1. Pre-Launch Blockers & Checklist

### Blockers: do not post until all are done

- [x] **Make the repo public.** `github.com/ananjaemin/uilens` is public as of 2026-12-28.
- [x] **Merge the `Wayfare Clean` work**: the demo mode, `target.ts`, the `wayfare_clean` preset and `bench-vlm-map-booking-clean.mjs`. The README links to all of it.
- [x] **Render both X videos** with `benchmarks/record-x-2phone.mjs` (synchronized stereo AAC audio, `-14.1 LUFS`, `-2.0 dBTP`), then watch them once with sound on and once muted:
  - `runs/x-wayfare-2phone-16x9.mp4`: `1920×1080`, `15.50 s`, stereo AAC 48 kHz
  - `runs/x-wayfare-2phone-4x5.mp4`: `1080×1350`, `15.50 s`, stereo AAC 48 kHz
  - Both show `Wayfare Clean` seed `50001`, `claude-opus-5-6` `12.10 s` next to `uilens` `0.67 s`, both at 1×. While Opus is still running, the `uilens` phone replays its run once at `0.25×`. Check that the replay is labeled as slowed down and that nothing on screen highlights the next control.
- [x] **Add `map-booking-clean-lens` to the GitHub release.** Uploaded to `v0.1.0` alongside `map-booking-lens` and both X 2-phone MP4s.
- [x] **Add the color-shift stress script.** `benchmarks/bench-color-shift-fallback.mjs` reproduces `12/39 → 0/39` and exits with an error if the result changes.
- [x] **Add the MCP token script.** `benchmarks/bench-wayfare-mcp-tokens.mjs` reproduces `237` tokens per step and `1,659` per ride.
- [x] **Push everything the README links to:** pushed to `main` (`f5ac78b`) and tagged `v0.2.0` with all 9 clean root-owned lens tarballs (`ios-lens` and `rive-lens` included) and race MP4s.
- [x] **Publish `v0.2.0` to npm** (`@uilens/runtime@0.2.0`, `@uilens/mcp@0.2.0`, `@uilens/capture@0.2.0` all live under `@uilens`, verified via anonymous public `npm install` + CLI execution).
- [x] **Follow the README from a fresh clone and from npm,** starting with "Try a prebuilt lens in 60 seconds" (verified both fresh clone `webapp_00006.png` -> `modal_dimmed`, `suppressed_occluded: 33`, `40.4 ms` and anonymous `npm install @uilens/runtime@0.2.0 @uilens/mcp@0.2.0 @uilens/capture@0.2.0` + `uilens observe`).

### Checklist

- [ ] Send `@thymikee` the `agent-device` numbers and method first, and fix anything they say is unfair.
- [ ] Check the Hacker News account's age and history. A brand-new account may be limited, so do not create one on launch day.
- [ ] Read each subreddit's rules again on the day you post.
- [x] Set the repo's description, topics and social preview image.
- [ ] Keep 3 hours free after each post to answer comments.

### The numbers to use

**`Wayfare Clean`** (seeds `50000–50002`, Chromium, Apple Silicon, `runs/bench-vlm-map-booking-clean.json` & `runs/bench-vlm-map-booking-clean-high.json`):

| Player | Boards | Steps | Wrong taps | Seed `50001` | Tokens / board |
|---|---:|---:|---:|---:|---:|
| Color filter (`#F59E0B`) | `0/3` | `0/21` | `0` | stuck | `0` |
| Accessibility tree | `0/3` | `0/21` | – | stuck | – |
| `gpt-6.3-astra` (`effort: low`) | `3/3` | `21/21` | `0` | `20.84 s` | `4,023–4,030` |
| `gpt-6.3-astra` (`effort: high`) | `3/3` | `21/21` | `0` | `22.47 s` | `4,128–4,163` |
| `claude-opus-5-6` (`effort: low`) | `3/3` | `21/21` | `0` | `12.10 s` | `4,913` |
| `claude-opus-5-6` (`effort: high`) | `3/3` | `21/21` | `0` | `12.23 s` | `4,913` |
| **`uilens`** | `2/3` | `14/21` | **`0`** | **`0.67 s`** | **`0`** |

**Always say these alongside the speed:**

1. **It does not finish every ride.** `2/3` boards here, and **`19/45`** over the full test split, with `0` wrong taps (`runs/bench-wayfare-clean-45.json`). The other `26` stop safely. The VLMs finish `3/3`.
2. **A color filter solves guided mode.** It scores `39/39` on guided frames and `0/21` on clean boards. Never use a guided result as proof that the lens understands a screen.
3. **`18.1×` (Opus `low`, `18.3×` at `high`) and `31.2×` (GPT `low`, `33.6×` at `high`) are for seed `50001` only.** Do not call them medians: the third `uilens` board ended early.
4. **The setup favors `uilens`.** It trained on other seeds of this app and gets a role name. The VLMs are zero-shot over the network through a custom endpoint; main claims use `effort: low` (the faster VLM baseline), and `effort: high` (`--max-output-tokens 8192`) is measured alongside it (`12.23 s` Opus / `23.56 s` GPT 3-board medians).
5. **`0.67 s` is Chromium on a laptop,** never a phone time. Clean mode has not been run on Android.

**Fallback fix:** repainting the guided highlight blue caused `12/39` silent wrong taps before and `0/39` after, with `27` hits and `12` safe fallbacks. The lens did not get more accurate. It stopped guessing.

### New verified facts since `v0.1.0`

Each one comes with the caveat to say next to it. Details are in the [full benchmarks](./BENCHMARKS.md).

**`v0.2.1` is released.** `@uilens/runtime`, `@uilens/mcp` and `@uilens/capture` are on npm at `0.2.1`, and the GitHub release is [`v0.2.1`](https://github.com/ananjaemin/uilens/releases/tag/v0.2.1). The [changelog](../CHANGELOG.md) lists what is in it. The `v0.2.1` rows below can be posted.

| Topic | Say this | And this |
|---|---|---|
| **[24-step QA session](./BENCHMARKS.md#multiflow-qa)** | Playwright ARIA AI mode adds up to `33,961` tokens. `uilens` over MCP uses `15,457` (`54.5%` less, `2.20×` smaller). Behind-modal controls leaked: `108/108` vs `0/108`. | Plain DOM reads take `113 ms`; the lens takes `1,260 ms` on CPU or `565 ms` on CoreML, without screenshots. The SDK got `18/24` steps exactly right. Only `2/30` embedded canvas nodes were found. |
| **[Redesign and `--resume`](./BENCHMARKS.md#drift-resume)** | `PulseBoard v1 → v2` drops F1 from `0.963` to `0.646`. A `51.5 s` warm start on `84` frames brings it to `0.880` and keeps `v1` at `0.939`. | It does not get back to `0.963`. The time leaves out capturing and checking the new frames. One redesign, one run. |
| **[Rive, `Harborlight`](./BENCHMARKS.md#rive-harborlight)** | `ariaSnapshot` finds `0/373` controls, `uilens` finds `371/373` (F1 `0.991`), in `3.9 ms` ONNX on CoreML or `20.4 ms` on CPU. | Threshold `0.2`; it is `0.984` at the default. Live, `65/70` steps and `5/10` full tasks. Rive's own `semanticsMode` can expose controls in files authored for it. |
| **[iOS 27.3 Simulator](./BENCHMARKS.md#native-ios)** | Guided `Wayfare` in Safari: `7/7` taps in `7.71 s`, `0` wrong. On stock Settings, `agent-device` is the better choice: `199 ms`, `357` tokens, with labels. | Never on a physical iPhone. The iOS lens scores F1 `0.785` on 11 test frames, misses about a third of the controls and finds `2/20` text inputs. The lens found both real search bars; the other `18` were read-only values that the `v0.2.0` capture mislabeled. Fixed in `v0.2.1`, but not captured or scored again. |
| **[CoreML](./BENCHMARKS.md#coreml)** | Optional on Apple Silicon. The model runs about `4–5×` faster. | About `0.5 s` of setup, so it needs 31–43 frames to pay off. The CPU stays the default. |
| **[`v0.2.1`: embedded `<canvas>`](./BENCHMARKS.md#v021-roi)** | `subLensRoi` with `subLensRoiMinSize` finds `134/148` nodes (`90.5%`) on 24 unseen seeds, up from `70/148`. | Without the minimum size it is `119/148`, and phone screens get worse (`44/50 → 36/50`). `2/30 → 30/30` is seed `9009` only, with `subLensRoi` alone. |
| **[`v0.2.1`: INT8](./BENCHMARKS.md#v021-int8)** | `6.46 → 2.24 MB` (`-65%`), and the model runs about `1.5×` faster on the CPU. | F1 is equivalent (`±0.004`), not better. The whole `observe()` gains about `1.3×`. No CoreML. |
| **[`v0.2.1`: raw pixels, `skipIdentical`](./BENCHMARKS.md#v021-input)** | Raw RGB at 4K: `2.01×` faster than PNG. 8 identical frames at once: `6.74×` faster. | Only if frames are already decoded; RGBA gains `1.17×`. A hit needs identical bytes. |
| **[`v0.2.1`: local `--resume`](./BENCHMARKS.md#v021-resume)** | Mean `v2` F1 over 3 training seeds goes from `0.880` to `0.916`, in about `44 s`. | `v1` drops from `0.939` to `0.909`. One redesign. The shorter time comes from faster validation, not from the schedule. |
| **[Capture](../README.md#quickstart)** | Three ways to get labels without drawing boxes: `attach()` in existing Playwright tests, `record` while you click around, `routes` for route lists and Storybook. | `routes` never clicks, so it does not open modals. Do not quote a capture time: none was measured. |

<details>
<summary><b>Older results and videos, for replies only</b></summary>

<br>

`Wayfare` here means **guided** mode. `PulseFlow Mobile` and `OpticFlow` also highlight the next control, so say that when you share them.

| Asset | Shows | Numbers |
|---|---|---|
| `runs/race-wayfare-4phone.mp4` | Guided `Wayfare`, seed `50001` | `uilens` `0.68 s`, Opus fallback `11.52 s`, GPT fallback `21.42 s`, `Maestro` `0/7` |
| `runs/race-wayfare-standard-vs-custom.mp4` | Stock Settings, then guided `Wayfare` | `scrcpy` + `uilens` `0.10 s` vs `agent-device` `1.41 s` for 5 screens, then the row above |
| `runs/race-mobile-custom-4phone.mp4` | `PulseFlow Mobile`, seed `50001` | `uilens` `0.63 s`, Opus fallback `13.12 s`, GPT fallback `22.74 s` |
| `runs/race-standard-vs-custom.mp4` | Stock Settings, then `PulseFlow Mobile` | The Settings row and the row above |
| `runs/race-android-stack-4phone.mp4` | Reading 5 stock Settings screens | `Maestro` `15.67 s`, `uiautomator` `10.52 s`, `agent-device` `1.41 s`, `scrcpy` + `uilens` `0.10 s` |
| `runs/race-android-native-4phone.mp4` | Finding a control on 5 Settings screens | GPT `16.32 s`, Opus `11.70 s`, `adb` + `uilens` `1.26 s` |
| `runs/uilens-vs-vlm-side-by-side.mp4` | `OpticFlow`, seed `40001` | `uilens` `1.29 s`, Opus `13.56 s` |
| `runs/uilens-launch-promo.mp4` | 26 s brand film | – |
| `docs/assets/labeling-pipeline.png` | How labels are made without drawing boxes | – |
| `docs/assets/android-lens-demo.png` | Stock Settings, Android 15 emulator | `204 ms` vs `2,221 ms` for a cold `uiautomator dump`, F1 `87.8%` |

- **Fallback totals are composites:** a `0.278 s` `agent-device` snapshot from Settings plus the VLM's Chromium run. `agent-device` has no VLM of its own. The agent driving it makes that call.
- **On the Android 16 emulator** guided `Wayfare` took `3.80 s` for `7/7` taps, in one run. No VLM ran there. Say "emulator", never just "a Pixel".
- **`18.4 ms` reads a frame already in memory.** After a tap, seeing the next state took a further `274–440 ms`.
- **`0/7` and `0/8` mean the canvas exposes no controls,** not that the tools are broken. On stock Settings they work and return text, which `uilens` cannot do.
- **The Android labels came from `uiautomator`,** so F1 shows how well pixels reproduce the dump.
- **The native race is not one task:** the VLMs matched a label, while `uilens` followed a role rule.
- Say "Uber-style" about the screen. Never show or imply a link to Uber or Airbnb.
- Flutter, games and ordinary WebView pages have not been tested.

</details>

---

## 2. Track 1: 🇺🇸 US / Global Launch (Primary, English Only)

### X

**When:** Monday `23:00 KST` = `09:00 ET`. This holds until US clocks change on 2027-03-14. After that it is `22:00 KST`.

**Rules**
- Write for US English readers. No Korean in the thread or in replies to it.
- **Put the GitHub link in the body of Tweet 1.** Our check of the 2026 algorithm found no reason to hide it in a reply.
- **0 hashtags.** No @mentions in Tweet 1, and never tag a competitor to provoke them.
- Main video: `runs/x-wayfare-2phone-16x9.mp4`. On D4, post `runs/x-wayfare-2phone-4x5.mp4` with a different first line, then compare the two.

**Thread draft** (rewrite in your own voice)

**1.** Attach `runs/x-wayfare-2phone-16x9.mp4`
> Same screen, same 7 taps.
>
> Claude Opus 5.6: 12.10 s
> A 6.5 MB model on my laptop's CPU: 0.67 s, no LLM calls
>
> The whole app is one `<canvas>`, so the accessibility tree has nothing to tap.
>
> https://github.com/ananjaemin/uilens

**2.**
> The catch: it doesn't always finish.
>
> On 45 rides it had never seen, it finished 19 and made 0 wrong taps. On the other 26 it wasn't sure, so it stopped and said why. Opus finished all 3 of the rides I gave it.
>
> The idea is to use the small model when it's sure and the big one when it isn't.

**3.**
> My first version of this benchmark was too easy. It painted the next button amber, and a plain color filter scored 39/39.
>
> So I removed the highlight, made every car the same color and shuffled the cards. The color filter now gets 0/21.

**4.** Attach `docs/assets/labeling-pipeline.png`
> It's small because it only knows one app: yours.
>
> Your app already knows where its buttons are in development, so the labels write themselves. This one trained on 360 screenshots in under 2 minutes on a Mac.
>
> It can't read text, and it won't work on apps it hasn't seen.

**5.**
> Apache-2.0, with every benchmark script in the repo.
>
> Big shout-out to AetherUI (`github.com/minpeter/aether`), which inspired this with pure Apache-2.0 sub-40 ms CPU UI detection. Use AetherUI for zero-shot unseen apps; use uilens when you want a tiny lens compiled for your own app.
>
> If you have a map, chart or editor that your tests or agents can't see, tell me about it. I'd like to train the first few with you.

**Who to contact.** One personal message or useful reply each. Never paste the same text twice.

| Tier A: builds tools next to this one | Why they might care |
|---|---|
| `@thymikee` (**before launch**), `@callstackio` | `agent-device`, and what to do when its tree is empty |
| `@playwrightweb`, `@debs_obrien` | `<canvas>` and behind-modal controls in Playwright |
| `@Stagehanddev`, `@browserbase`, `@browser_use` | Fewer VLM calls in a browser agent |
| `@midscene_ai`, `@trycua`, `@mobilenexthq` | A local first pass for vision-driven agents |

**Never send a comparison video to `@maestro__dev`.** The older race videos show their tool stopping on a canvas it was not built for.

**Tier B, shares or reviews new tools:** `@skalskip92`, `@tom_doerr`, `@_akhaliq`, `@DataChaz`, `@Saboo_Shubham_`, `@akshay_pachaar`, `@simonw`, `@swyx`. Lead with the color-filter story for `@simonw` and `@swyx`, and with the model for `@skalskip92`.

**Newsletters:** submit to `Console.dev` (the tool) and `Android Weekly` (the Android path) on D7, once the first bugs are fixed.

### Show HN

**When:** Monday `09:00 KST` = Sunday `19:00 ET`. Check the account first (see the checklist).

**Title** (68 characters):

```text
Show HN: uilens – A 6.5 MB CPU model that reads your own app screens
```

**URL:** the GitHub repo. Do not ask anyone for upvotes or comments.

**Author's first comment: points to cover, in your own words.** Start with why you built it, credit AetherUI (`github.com/minpeter/aether`, Apache-2.0) for inspiring CPU-first ONNX UI perception (and note it's the better choice for zero-shot unseen apps), then state what `uilens` does in two sentences. Then answer these six before anyone asks:

| They will say | Say this first |
|---|---|
| "Isn't it just finding the highlighted color?" | In guided mode, a color filter does score `39/39`. So I built a mode with no highlight, where the filter gets `0/21`. |
| "Does it work without the highlight?" | Partly. `2/3` boards in the comparison, with 1 safe fallback, and `19/45` over all test seeds. `0` wrong taps in both. Opus and GPT finished `3/3`. |
| "Can it read text?" | No, there is no OCR. If the label decides the action, use the DOM, `agent-device` or OCR with it. |
| "You trained on the test app." | Yes, on other seeds of it. It is one lens per app by design. A full redesign took F1 from `0.963` to `0.646`, and a `51.5 s` warm start brought it back to `0.880`, not all the way. |
| "Is that on a phone?" | No. `0.67 s` is Chromium on an Apple Silicon laptop. An Android 16 emulator took `3.80 s` in one guided run. |
| "The VLM comparison is unfair." | The VLMs were zero-shot at low effort, over the network. They also work on apps they have never seen, which `uilens` cannot. |

End with a question you want answered, such as which custom-drawn screens break people's tests.

**In the thread:** answer every technical question, admit what is untested, and turn each good objection into an issue. If someone finds a real mistake, fix the README and say so in the thread.

### Reddit

One subreddit per day, with a post written for that community. Say you are the author.

| Order | Subreddit | Angle | Condition |
|---:|---|---|---|
| 1 | `r/computervision` | MobileNetV4-Small + CenterNet, labels generated by the app, and how the color baseline exposed a weak benchmark | None |
| 2 | `r/ClaudeAI` | Cutting context when Claude Code checks your own UI over MCP: `33,961 → 15,457` tokens over 24 steps | None |
| 3 | `r/androiddev` | Labels from `adb`, no SDK, and where `agent-device` is the better choice | Only if self-promotion rules allow it |
| 4 | `r/LocalLLaMA` | A `6.5 MB` CPU model as a first pass before a VLM | Only if a non-LLM project fits the rules that day |

**Do not post:**
- `r/QualityAssurance` and `r/softwaretesting`
- `r/programming` with a bare repo link
- `r/gamedev` and `r/FlutterDev` until there is a benchmark for games or Flutter

---

## 3. Track 2: 🇰🇷 Korea Launch (Separate, D2+)

미국 발행이 끝난 뒤 D2부터 시작합니다. 영어 스레드를 번역하지 말고 한국어로 새로 쓰세요. 아래 글은 사실 확인용 초안이며, 최종 문장은 직접 씁니다.

### 1순위: GeekNews (`Show GN`)

- **제목:** `uilens - 내 앱 화면을 읽는 6.5MB CPU 모델`
- 제목에는 성능 수치나 만든 동기를 넣지 않습니다. `6.5MB`는 무엇인지 설명하는 말이라 괜찮습니다.
- **본문 수치는 최대 3개입니다.** 나머지는 README 링크로 대신합니다.
- 링크는 GitHub 저장소로 걸고, 한국어 README가 있다고 알립니다.

**본문 초안** (수치 3개: `0.67초`, `12.10초`, `19/45`)

> 지도나 에디터처럼 `<canvas>`에 직접 그린 화면은 접근성 트리가 비어 있어서, 테스트 도구나 AI 에이전트가 누를 대상을 찾지 못합니다. 그때마다 큰 비전 모델에 스크린샷을 보내는 대신, 내 앱만 학습한 작은 모델이 먼저 화면을 읽게 해 봤습니다.
>
> 차량 호출 데모에서 같은 예약을 Claude Opus 5.6은 12.10초, uilens는 0.67초에 끝냈습니다. 다만 항상 끝까지 가지는 못합니다. 처음 보는 예약 45건 중 19건을 완주했고, 나머지는 잘못 누르지 않고 멈췄습니다.
>
> 글자는 읽지 못하고, 앱마다 따로 학습해야 합니다. 학습용 라벨은 앱에서 자동으로 뽑습니다. Apache-2.0이고 벤치마크도 직접 돌려 볼 수 있습니다. 테스트하기 어려운 화면이 있다면 알려 주세요.

**댓글로 먼저 밝힐 내용:**
- 순수 Apache-2.0 CPU 전용 ONNX UI 감지를 증명한 **AetherUI**(`github.com/minpeter/aether`)에서 큰 영감을 받았습니다. 처음 보는 임의의 앱을 제로샷으로 읽는 용도라면 AetherUI가 더 잘 맞고, `uilens`는 내 앱 하나에 특화해 컴파일하는 상호보완 방향입니다.
- 처음 만든 벤치마크는 다음 버튼을 호박색으로 칠해서 색상 필터만으로도 다 풀렸습니다. 그래서 강조 표시를 없앤 버전으로 다시 측정했습니다.

**댓글 답변용 최신 수치** (본문에는 넣지 않습니다. 괄호 안의 한계도 함께 적습니다):
- **24스텝 QA 세션:** Playwright ARIA AI 모드 `33,961`토큰, `uilens` MCP `15,457`토큰. 모달 뒤 컨트롤 노출은 `108/108`과 `0/108`. (DOM만 읽으면 `113 ms`로 훨씬 빠릅니다.)
- **전면 리뉴얼:** F1이 `0.963`에서 `0.646`으로 떨어졌고, `--resume` `51.5초` 만에 `0.880`까지 회복. (원래 수준까지는 아니며, 새 화면을 캡처하고 라벨을 확인하는 시간은 빠져 있습니다.)
- **Rive `Harborlight`:** `ariaSnapshot` `0/373`, `uilens` `371/373`. CoreML에서 ONNX `3.9 ms`. (라이브 작업은 `5/10`만 끝까지 통과했습니다.)
- **iOS 27.3 시뮬레이터:** Safari `Wayfare` `7/7` 탭, `7.71초`. (실제 iPhone에서는 측정하지 않았습니다.)
- **CoreML:** Apple Silicon에서 모델 실행이 약 `4–5×` 빠름. (준비에 약 `0.5초`가 더 걸립니다.)
- **캡처:** 기존 Playwright 테스트에 `attach()`, 직접 눌러 보는 `record`, 라우트와 Storybook용 `routes`. (`routes`는 모달을 열지 않습니다.)

### 2순위: Threads와 LinkedIn

- 영상: 영문 원본 `runs/x-wayfare-2phone-4x5.mp4`를 그대로 사용하고, 포스트 본문만 한국어로 작성합니다.
- **Threads:** 두세 문장과 영상. "AI가 지도 위 버튼을 못 누르는 이유"처럼 상황으로 시작합니다.
- **LinkedIn:** 색상 필터에 진 첫 벤치마크를 어떻게 고쳤는지 씁니다. 숫자 자랑보다 과정이 읽힙니다.
- 둘 다 완주율 `19/45`를 함께 적습니다.

### 연락할 곳

- `@GeekNewsHada`, `@xguru`: GeekNews에 글이 올라간 뒤 한 번만 알립니다. 추천을 부탁하지 않습니다.
- **Disquiet은 제외합니다.** 2027년 1월에 종료됩니다.

---

## 4. 14-Day Split Timeline

D0 is a Monday. All times are KST.

| Day | 🇺🇸 US / Global | 🇰🇷 Korea |
|---|---|---|
| D-3 to D-1 | Clear every blocker. Message `@thymikee`. | Prepare Korean copy (reuse English 4:5 video) |
| **D0 Mon** | `09:00` Show HN. `23:00` X thread with the 16:9 video. | – |
| D1 Tue | Answer comments. Post in `r/computervision`. | – |
| **D2 Wed** | Fix what people reported | GeekNews `Show GN` in the morning |
| D3 Thu | Post in `r/ClaudeAI`. Message Tier A. | Threads |
| **D4 Fri** | `23:00` X, 4:5 video with a new first line | LinkedIn |
| D5–D6 | Bug fixes only | Answer comments |
| D7 Mon | Submit to `Console.dev` and `Android Weekly`. Message Tier B. | – |
| D8–D10 | `r/androiddev` and `r/LocalLLaMA`, if their conditions are met | Help interested teams train a lens |
| D11–D13 | Help the first users train a lens. Post what broke. | Same |
| **D14 Mon** | Review the metric below and decide what to build | Same |

If Show HN gets no traction, do not repost that week. Fix what readers misunderstood first.

### North-star metric

**3 lenses trained by people outside this project, on their own apps, by D14.**

A lens counts when its owner runs it in a real loop and says what it got right and wrong. Stars, views and upvotes show reach. They do not show that the idea works for anyone else.

| Result on D14 | Next step |
|---|---|
| 3 or more | Build the roadmap item below with those users |
| 1–2 | Remove whatever slowed them down, usually capture or labels |
| 0 | Interview the people who tried and stopped before building anything |

### Next phase: compile a lens from VLM traces (not built yet)

Today a `<canvas>` app needs a small dev hook to produce labels. The next step is to let a VLM do the task a few times, check which taps worked, and turn those traces into training labels. The same path would take each `needsFallback` frame that a VLM solved and feed it to the next lens. It should also help with the map pins behind most of today's safe stops.

Talk about this as a plan. Do not put it in a launch post as a feature.
