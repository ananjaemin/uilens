<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/readme-hero-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="./docs/assets/readme-hero-light.png">
  <img alt="uilens: 내 앱의 UI를 6.46 MB CPU 전용 ONNX 렌즈로 컴파일. 웹, 캔버스, iOS & Android." src="./docs/assets/readme-hero-dark.png" width="100%">
</picture>

<a href="./LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/License-Apache--2.0-F59E0B?style=flat-square&labelColor=18181B"></a>
<a href="#architecture"><img alt="Model: 6.46 MB ONNX" src="https://img.shields.io/badge/Model-6.46%20MB%20ONNX-F59E0B?style=flat-square&labelColor=18181B"></a>
<a href="#live-benchmarks"><img alt="Runtime: CPU-only" src="https://img.shields.io/badge/Runtime-CPU--only-F59E0B?style=flat-square&labelColor=18181B"></a>
<a href="#zero-hand-labeling"><img alt="Surfaces: Web, Canvas, iOS, Android" src="https://img.shields.io/badge/Surfaces-Web%20%C2%B7%20Canvas%20%C2%B7%20iOS%20%C2%B7%20Android-F59E0B?style=flat-square&labelColor=18181B"></a>
<a href="#quickstart"><img alt="Protocol: MCP Ready" src="https://img.shields.io/badge/Protocol-MCP%20Ready-F59E0B?style=flat-square&labelColor=18181B"></a>

[데모 영상](#demo-video) · [빠른 시작](#quickstart) · [벤치마크](#live-benchmarks) · [수동 라벨링 0건](#zero-hand-labeling) · [모바일](#mobile) · [아키텍처](#architecture) · [전체 벤치마크](./docs/BENCHMARKS.md) · [English](./README.md)

</div>

**내 앱 화면 하나 확인하려고 100B+ VLM을 부르거나 2,000토큰짜리 접근성 트리를 덤프하지 마세요.**

`uilens`는 화면이 많고 개발·QA 플로우가 반복되는 프로덕션 앱을 위한 로컬 눈입니다. 내 앱 하나를 작은 모델로 컴파일하면, 이 모델이 스크린샷만 보고 역할, 상태, 모달, 토스트를 읽습니다. 웹, iOS, Android에서 쓸 수 있고, 이미 쓰는 에이전트와 테스트 도구에 MCP나 SDK로 연결됩니다.

<a id="demo-video"></a>

https://github.com/user-attachments/assets/3444c5e4-c1e8-4a12-bd1f-880c0de914cf

<sub>극단적 예시 — DOM도 시각적 힌트도 없는 `<canvas>` 화면(`Wayfare Clean`, 시드 `50001`): `claude-opus-5-6` (`12.10초`) vs `uilens` (`0.67초`, `6.46 MB` CPU ONNX), 양쪽 모두 1배속 실행 후 `uilens`만 0.25배속 슬로우 리플레이(사운드 포함). [상세 수치·한계 및 `19/45` 완주율 보기 →](#wayfare-clean)</sub>

**왜 내 앱을 컴파일하나요?** 수동 라벨링 없이 `1.8–4.4분` 동안 한 번 컴파일하면, `수정 → 확인 → 재수정` 루프와 E2E 테스트의 모든 스텝에서 같은 렌즈를 다시 씁니다. 앱이 크고 돌리는 플로우가 많을수록 이득이 커집니다. 이후 웹 화면 확인은 CPU에서 `~25 ms`, VLM 토큰은 `0`이고, MCP 텍스트는 Playwright MCP보다 `2.57×–12.74×` 작습니다. 열린 모달, 토스트, 비활성 컨트롤처럼 실제로 보이는 상태를 읽고, ARIA 덤프에 섞여 나오는 모달 뒤 컨트롤은 뺍니다.

**DOM도 접근성 트리도 없다면?** `<canvas>`, Rive, WebGL, 지도, 커스텀 뷰에서는 표준 도구가 컨트롤을 `0`개로 볼 수 있습니다. `6.46 MB` 렌즈는 픽셀만 있으면 되므로 이런 화면에서도 동작합니다.

| 레이어 | 도구 | 맡는 일 | 일반적인 비용 |
|---|---|---|---|
| **1. DOM / 접근성 우선** | Playwright · Maestro · `agent-device` | 안정적인 셀렉터와 읽을 수 있는 라벨 (웹, iOS, Android) | 웹 클릭 `~45 ms` · 모바일 스냅샷 `~200–280 ms`<br>`0–357`토큰 |
| **2. 로컬 눈, `uilens`** | CPU에서 도는 `6.46 MB` ONNX | 셀렉터가 없는 화면, 모달 뒤 가림, `<canvas>`, 커스텀 뷰 | `~25 ms` · VLM 토큰 `0`<br>SDK `0`토큰 · MCP `154–625`토큰 |
| **3. Frontier VLM** | Claude · GPT · Gemini | 계획, 판단, `needsFallback: true` 예외 | 스텝당 `~1.7–3.4초` |

<sub>아래 벤치마크의 중앙값입니다. 웹은 Chromium, 모바일은 Android 16과 iOS 27.3에서 측정했습니다.</sub>

**조합해서 쓰세요.** 쓰던 도구는 그대로 두고, 부족한 곳에만 눈을 더합니다.

- **개발 루프 (Claude Code, Codex, Cursor + MCP):** 수정할 때마다 UI 상태, 모달, 토스트, 회귀를 로컬에서 확인합니다. 컨텍스트 창을 채우지 않습니다.
- **웹 QA (Playwright + `uilens`):** 텍스트와 일반 클릭은 DOM과 ARIA에 맡깁니다. `uilens`로는 모달 뒤 컨트롤을 빼고(노출 `0/141`) 모달 화면의 컨텍스트를 `12.74×` 줄입니다.
- **모바일 개발·QA (`agent-device`, Maestro, 가벼운 에뮬레이터·시뮬레이터 실행 도구 + `uilens`):** 표준 iOS·Android 화면은 접근성 트리로 읽습니다. 커스텀 뷰, 오버레이, 빠른 프레임 스트림은 `uilens`에 넘깁니다.
- **DOM이 없는 UI (`<canvas>`, Rive, WebGL, 지도, 커스텀 뷰):** 작은 개발용 정답 훅 `window.__UILENS_CANVAS_GT__()`으로 학습하고, 실행할 때는 픽셀만 읽습니다. 확신이 없는 화면은 `needsFallback: true`로 넘깁니다. 아래에서 `<canvas>`와 Rive로 벤치마크했습니다.

> [!TIP]
> **[AetherUI (`minpeter/aether`)](https://github.com/minpeter/aether)**([HuggingFace](https://huggingface.co/minpeter/aether), Apache-2.0)에서 영감을 받았습니다. 처음 보는 앱을 OS에 상관없이 제로샷으로 감지하려면 **AetherUI**를 쓰세요. 내 앱 전용 역할, 상태, 모달 뒤 가림, `<canvas>` 컨트롤을 컴파일하려면 **uilens**를 쓰세요. 둘을 함께 써도 됩니다.

---

<a id="live-benchmarks"></a><a id="라이브-벤치마크"></a>

## 벤치마크

웹과 캔버스는 모두 Apple Silicon CPU 4스레드에서, 렌즈가 학습하지 않은 시드로 측정했습니다.

> [!IMPORTANT]
> **렌즈는 테스트하는 앱의 다른 시드로 학습했고, VLM은 그 앱을 처음 봅니다.** `uilens`가 선택한 트레이드오프이며 VLM의 결함이 아닙니다. VLM 시간에는 네트워크와 별도 API 엔드포인트가 포함됩니다.

### 플로우가 많은 웹앱: 모달, 가림, 컨텍스트 크기

SaaS 데모 앱 `PulseBoard`에서 잰 `o200k_base` 토큰 중앙값입니다. ARIA AI 모드는 Playwright MCP가 에이전트에게 보내는 형식입니다. 모두 화면당 수치입니다. 에이전트는 거의 매 스텝 화면을 다시 읽으므로, 20–50스텝짜리 개발·QA 플로우에서는 이 차이가 계속 쌓입니다.

| 에이전트가 받는 것 | Playwright MCP (ARIA AI 모드) | `uilens` | 차이 |
|---|---:|---:|---:|
| 모달 화면 (6) | `1,962`토큰 | **`154`토큰** | **`12.74×` 작음** |
| 처음 보는 화면 전체 (40) | `1,604`토큰 | **`625`토큰** | `2.57×` 작음 |
| 모달 뒤 컨트롤 노출 | `139/141` | **`0/141`** | 가려진 컨트롤 제외 |
| `<canvas>` 노드 감지 | `0/40` | **`40/40`** | 읽을 DOM이 없음 |

웹 렌즈의 Control F1은 `96.30%`, 프레임당 `24.6 ms`(CPU, Node 전체 구간), 모달 뒤 오탐은 `1/186`입니다. **둘을 함께 쓰세요.** 텍스트와 빠른 일반 클릭에는 ARIA와 DOM이 낫습니다. [정확도, 4-Layer QA 루프, 일반 Playwright가 더 나은 경우](./docs/BENCHMARKS.md#pulseboard)

- **[24스텝 QA 세션](./docs/BENCHMARKS.md#multiflow-qa):** Playwright ARIA AI 모드는 토큰이 `33,961`까지 쌓이고 모달 뒤 컨트롤을 `108/108` 노출합니다. `uilens` MCP는 **`15,457`토큰**(`54.5%` 절감, `2.20×` 작음)에 노출은 **`0/108`건**입니다. SDK로 쓰면 `0`토큰이고, 대상과 화면 상태를 모두 정확히 맞힌 스텝은 `18/24`입니다. 워밍업 후 MCP로 24번 읽는 데 CPU `1,260 ms`, CoreML `565 ms`가 걸립니다(스크린샷 시간 제외). DOM만 읽으면 `113 ms`이므로 셀렉터로 충분한 곳에는 셀렉터를 쓰세요.
- **[전면 리뉴얼 후 `--resume`](./docs/BENCHMARKS.md#drift-resume) (`v0.2.0` 측정):** `PulseBoard v2`는 색상이 바뀌고, 사이드바 대신 상단 내비게이션을 쓰며, 카드·모달·토스트도 새로 디자인했습니다. `v1` 렌즈의 F1은 `0.963`에서 `0.646`으로 떨어집니다. `v2` 60장과 `v1` 24장으로 증분 학습하면 Apple Silicon MPS에서 **`51.5초`** 만에 `v2` F1이 **`0.880`까지** 회복됩니다(역할 정확도 `98.0%`, 화면 상태 F1 `1.000`). `v1`은 `0.939`를 유지하고, ONNX 파일도 그대로 `6.46 MB`입니다.

<a id="mobile"></a><a id="native-android"></a><a id="네이티브-android"></a><a id="standard-native-ui-vs-custom-canvas-ui"></a>

### 네이티브 모바일 스택: iOS 27.3과 Android 16

표준 화면에서는 접근성 트리로 충분합니다. 토큰 차이는 앱이 UI를 직접 그릴 때 벌어집니다.

| 모바일 스택 | 지연 | LLM 토큰 | 텍스트 라벨 | `<canvas>` |
|---|---:|---:|:---:|:---:|
| **표준 UI: Android 설정**, 라이브 5화면, 중앙값 | | *화면당* | | |
| `Maestro 2.11.0` | `3,134 ms` | `4,766` | ✅ | ❌ |
| `adb uiautomator dump` | `2,030 ms` | 원본 `7,249` · 컨트롤 `205` | ✅ | ❌ |
| **`agent-device 0.22.0`** (`snapshot -i`), **여기서는 최선** | `278 ms` | **`234`** | ✅ | ❌ |
| `adb screencap` + `uilens` | `258 ms` | **`186`** | ❌ | ✅ |
| `scrcpy` 스트림 + `uilens` | **`18.4 ms`** | 측정 안 함 | ❌ | ✅ |
| **표준 UI: iOS 27.3 설정**, 라이브 5화면, 중앙값 | | *화면당* | | |
| **`agent-device 0.22.0`** (`snapshot -i`), **여기서는 최선** | **`199 ms`** | **`357`** | ✅ | ❌ |
| `xcrun simctl` + `uilens` | `500 ms` (ONNX `35 ms`) | **`237`** | ❌ | ✅ |
| **커스텀 `<canvas>`: `Wayfare`**, 7번 탭, 시드 `50001` | | *예약당* | | |
| `agent-device snapshot -i`만 사용 | 진행 불가 | 컨트롤 `0/7` 감지 | – | ❌ |
| ↳ `agent-device screenshot` + Frontier VLM | Opus `12.10초` · GPT `20.84초` | Opus `4,913` · GPT `4,023–4,163` | ✅ | ✅ |
| ↳ `agent-device screenshot` + `uilens` MCP 텍스트 | 측정 안 함 | **`1,659`** (스텝당 `237`) | ❌ | ✅ |
| **`uilens` 로컬 SDK** (`selectTarget`) | **`0.67초`** | **`0`** | ❌ | ✅ |

**표준 네이티브 UI에서는 Android와 iOS 모두 `agent-device`부터 쓰세요.** 스냅샷 한 번에 Android는 `278 ms`·`234`토큰, iOS는 `199 ms`·`357`토큰이 들고 텍스트 라벨이 남습니다. `uilens` 텍스트는 더 작지만(`186`, `237`) 라벨이 없습니다. 커스텀·`<canvas>` 화면에서는 `uilens`로 폴백하세요. 이때 MCP 텍스트는 스크린샷을 VLM에 보낼 때보다 `2.4×–3.0×` 작습니다.

> [!NOTE]
> - **설정 앱**은 Android 16 에뮬레이터와 `iPhone 17` 시뮬레이터에서 측정했고, 학습에 쓴 섹션과 겹치는 화면이 있습니다. `18.4 ms`는 메모리에 이미 디코딩된 프레임을 읽는 시간입니다. 탭한 뒤 새 상태를 확인하기까지는 `274–440 ms`가 걸렸습니다.
> - **Wayfare**의 시간과 토큰은 Chromium에서 실행한 [`Wayfare Clean`](#wayfare-clean) 결과입니다. VLM 시간은 `effort: low` 기준이고 `agent-device` 자체 시간은 빠져 있습니다. `0/7`은 Android 16의 가이드 모드 `Wayfare`에서 나온 값이며, 같은 조건에서 `uilens`는 7번의 탭을 `3.80초`에 마쳤습니다.
> - **MCP 텍스트**는 도구 결과만 센 값이고(`boxes: false`, `o200k_base`) 에이전트 자신의 턴은 빠져 있습니다. VLM 토큰은 입력과 출력 전체입니다. [측정 방법](./docs/BENCHMARKS.md#mcp-text-tokens)
> - **iOS 27.3 Safari 라이브**(`iPhone 17` 시뮬레이터, 가이드 모드 `Wayfare`, 시드 `50001`): `agent-device snapshot -i`는 `680 ms`에 노드 `15`개를 반환했지만 `<canvas>` 컨트롤은 `0/7`이었습니다. `xcrun simctl` + `uilens` + `agent-device press`는 **`7/7` 탭을 `7.71초`** 만에 마쳤습니다. 잘못된 탭은 `0`회, ONNX 관찰 중앙값은 `55.7 ms`입니다. 토큰은 SDK로 `0`, MCP 텍스트로 `1,715`(스텝당 `245`)입니다. [iOS 전체 결과](./docs/BENCHMARKS.md#native-ios)
> - **iOS 렌즈 정확도**(학습하지 않은 설정 섹션의 테스트 화면 11장): F1 `0.785`, 정밀도 `94.7%`, 재현율 `67.0%`, 역할 정확도 `100%`, ONNX 중앙값 `17.8 ms`. 컨트롤의 약 3분의 1을 놓치고, 텍스트 입력창은 `2/20`개만 찾습니다. 나머지 `18`개는 `v0.2.0`이 읽기 전용 값을 입력창으로 잘못 라벨링한 것입니다. [원인 분석](./docs/BENCHMARKS.md#ios-text-input)

<a id="wayfare-clean"></a>

### DOM이 없는 UI: `<canvas>`와 Rive

#### `Wayfare Clean`: `<canvas>` 하나, 시각적 힌트 없음

`Wayfare Clean`은 `<canvas>` 하나에 그린 차량 호출 지도이며, 다음 컨트롤을 알려주는 표시가 없습니다. 예약까지 7번 탭합니다. 차량과 경유 핀은 서로 비슷하게 생겼고, 카드와 칩의 순서는 시드마다 섞입니다. 시드 `50000–50002`, 보드 3개의 결과입니다.

| 플레이어 | 완주 | 통과 스텝 | 잘못된 탭 | 시드 `50001` | 보드당 토큰 |
|---|---:|---:|---:|---:|---:|
| 색상 필터 (`#F59E0B` 중심점) | `0/3` | `0/21` | `0` | 진행 불가 | `0` |
| 접근성 트리 (`ariaSnapshot`) | `0/3` | `0/21` | – | 진행 불가, 컨트롤 `0`개 | – |
| `gpt-6.3-astra` (`effort: low` / `high`) | **`3/3`** | **`21/21`** | `0` | `20.84초` (`31.2×`) / `22.47초` (`33.6×`) | `4,023–4,163` |
| `claude-opus-5-6` (`effort: low` / `high`) | **`3/3`** | **`21/21`** | `0` | `12.10초` (`18.1×`) / `12.23초` (`18.3×`) | `4,913` |
| **`uilens`** (`6.46 MB` CPU ONNX) | `2/3` | `14/21` | **`0`** | **`0.67초`** | **`0`** |

색상 필터는 대조군입니다. 다음 컨트롤이 호박색인 가이드 모드에서는 `39/39`를 맞히지만 여기서는 `0/21`입니다.

- **완주율은 VLM이 더 높습니다.** 처음 보는 테스트 시드 45개(`50000–50044`) 전체에서 `uilens`는 **`19/45` 완주**에 **잘못된 탭 `0`회**를 기록했습니다. 나머지 `26`개에서는 안전하게 멈췄고, 그중 25개가 작은 지도 핀이었습니다. 확신하는 스텝만 처리하고 나머지는 VLM에 넘기는 방식이며, 위 시간에 그 비용은 들어 있지 않습니다.
- <a id="needs-fallback"></a>**추측하지 않고 멈춥니다.** 가이드 모드의 강조색을 학습하지 않은 파란색으로 바꿔 봤습니다(`#F59E0B → #0B9EF5`). `needsFallback` 검사와 `selectTarget()`을 쓰자 조용히 잘못 누르는 탭이 줄었습니다(**`12/39` → `0/39`**). 나머지는 정답 `27`, 안전한 폴백 `12`입니다. 초록, 마젠타, 회색에서도 잘못된 탭은 `0`회였습니다.
- **학습은 `111초`** 걸렸습니다. Apple Silicon MPS에서 `360`장으로 학습했습니다(검증 F1 `0.993`, 테스트 F1 `0.991`).

[상단의 2-phone 레이스 영상](#demo-video)을 보거나 [Release `v0.2.0`](https://github.com/ananjaemin/uilens/releases/tag/v0.2.0)에서 원본 MP4를 받을 수 있습니다. [전체 벤치마크](./docs/BENCHMARKS.md)(영문)에는 [`OpticFlow`와 `NodeTrail`](./docs/BENCHMARKS.md#opticflow), Android 16 라이브로 측정한 [가이드 모드 `Wayfare`와 `PulseFlow Mobile`](./docs/BENCHMARKS.md#guided-wayfare)도 있습니다.

<a id="rive"></a>

#### `Harborlight`: 조작 가능한 Rive 상태 머신

이 데모의 모든 컨트롤은 실제 `@rive-app/canvas` 상태 머신입니다. 처음 보는 화면 40장과 7스텝짜리 라이브 작업 10개로 측정했습니다.

| | 찾은 컨트롤 | F1 | ONNX, p50 | 화면당 토큰 |
|---|---:|---:|---:|---:|
| `ariaSnapshot` | `0/373` | – | – | `67` |
| **`uilens`** | **`371/373`** | **`0.991`** | CPU `20.4 ms` · CoreML **`3.9 ms`** | SDK **`0`** · MCP `277` |

- **정확도:** 역할 `100%`, 상태 `98.7%`입니다. `0.991`은 검증 화면으로 고른 임계값 `0.2`의 결과이고, 기본값 `0.35`에서는 `0.984`입니다.
- **라이브 클릭:** Rive 상태 머신으로 확인한 스텝은 `65/70`이지만, 7스텝을 모두 통과한 작업은 `5/10`입니다.
- **Rive에도 접근성 옵션이 있습니다.** `semanticsMode`는 기본으로 꺼져 있고, 시맨틱 정보를 넣어 만든 파일에서만 효과가 있습니다. 이 데모 파일에는 그 정보가 없어서 옵션을 켜도 노출된 컨트롤은 `0`개였습니다. 파일에 시맨틱 정보가 있다면 이 옵션을 쓰세요. [측정 방법과 실패 사례](./docs/BENCHMARKS.md#rive-harborlight)

---

<a id="v021"></a>

### `v0.2.1`에서 달라진 점

Apple Silicon CPU 4스레드에서 측정했습니다. [전체 표와 한계](./docs/BENCHMARKS.md#v021-upgrades) · [변경 이력](./CHANGELOG.md)

- **페이지 안의 `<canvas>`:** `subLensRoi`는 서브 렌즈가 캔버스 영역만 보게 하고, `subLensRoiMinSize`는 학습할 때의 배율을 유지합니다. 둘을 함께 쓰면 처음 보는 `PulseBoard` 시드 24개에서 찾은 노드가 `70/148`에서 `134/148`로 늘어납니다(`90.5%`, 중심 오차 중앙값 `0.41 px`). 시드 `9009`에서는 `subLensRoi`만 써도 `2/30`에서 `30/30`이 되고, 최소 크기까지 지정하면 `27/30`입니다.
- **INT8 내보내기:** `--quantize int8 --quantize-level balanced`로 렌즈가 `6.46`에서 `2.24 MB`로 줄어듭니다(`-65%`). CPU에서 모델 실행은 약 `1.5×` 빨라지고(웹 `18.7 → 12.2 ms`, Rive `19.9 → 13.3 ms`), 측정한 두 데모 렌즈(`webapp`, `rive`, 테스트 프레임 각 40장)에서 테스트 F1 차이는 `±0.004` 이내였습니다. 내 렌즈의 결과는 내보내기 리포트에서 확인하세요. INT8 렌즈는 CoreML을 요청해도 항상 CPU에서 실행됩니다.
- **원본 픽셀 입력:** 이미 디코딩된 프레임이 있다면 RGB를 그대로 넘기세요. 4K `observe()`가 PNG보다 `2.01×` 빠릅니다(RGBA는 `1.17×`).
- **반복 프레임:** `skipIdentical`을 켜면 같은 `1024×640` 프레임은 `0.2 ms` 안에 돌아오고(중앙값), 같은 프레임 8개를 동시에 넣으면 `6.74×` 빨리 끝납니다.
- **긴 세션:** `uilens observe`에 이미지를 여러 장 넘기거나 `--batch`를 쓰면 렌즈를 한 번만 로드합니다. MCP 서버는 렌즈를 다시 컴파일하면 자동으로 새로 불러옵니다.
- **리뉴얼 적응:** `--resume`에 `--adapt-schedule local --reset-optimizer`를 더하면 학습 시드 3개 평균 `v2` F1이 `0.880`에서 `0.916`으로 오릅니다(약 `44초`). 대신 이전 디자인인 `v1` F1은 `0.939`에서 `0.909`로 떨어집니다.

---

<a id="quick-start"></a><a id="quickstart"></a>

## 빠른 시작

이 문서는 `0.2.1` 버전을 기준으로 합니다([변경 이력](./CHANGELOG.md), [스펙](./docs/SPEC.md)). Node `20.9` 이상이 필요하고, 이 저장소의 테스트를 돌리려면 `20.19` 이상이어야 합니다. npm에서 패키지를 설치하거나(`@uilens/runtime`, `@uilens/mcp`, `@uilens/capture`) `npx`로 바로 실행할 수 있습니다.

```bash
npm install @uilens/runtime @uilens/capture
npx playwright install chromium   # 웹 캡처에 필요
```

### 0. 미리 학습된 렌즈를 60초 만에 써 보기

Python도, 클론도, 학습도 필요 없습니다. [Release `v0.2.0`](https://github.com/ananjaemin/uilens/releases/tag/v0.2.0)에서 `PulseBoard` 렌즈를 받아 샘플 스크린샷을 읽어 보세요. 렌즈가 학습하지 않은 테스트 분할의 `PulseBoard` 대화상자 화면입니다.

```bash
mkdir -p runs && curl -L https://github.com/ananjaemin/uilens/releases/download/v0.2.0/webapp-lens.tar.gz | tar xz -C runs
curl -L -o runs/sample.png https://raw.githubusercontent.com/ananjaemin/uilens/main/docs/assets/sample-pulseboard-modal.png
npx -y @uilens/runtime observe runs/sample.png --lens runs/webapp-lens --no-boxes
```

대화상자 안의 컨트롤 6개를 찾고, 그 뒤에 가린 27개는 뺍니다. 지연 시간은 기기마다 다릅니다.

```yaml
lens: uilens-webapp@0.1.0
latency_ms: 34.9
screen: [modal_dimmed]
suppressed_occluded: 27
elements:
  - e1 checkbox_toggle [active_selected] @(336,505) 0.89
  - e2 text_input [disabled] @(195,462) 0.80
  - e3 button @(204,564) 0.80
  - e4 button @(301,564) 0.75
  - e5 modal_close @(341,286) 0.65
  - e6 text_input @(195,389) 0.54
```

<sub>저장소를 클론했다면 샘플은 [`docs/assets/sample-pulseboard-modal.png`](./docs/assets/sample-pulseboard-modal.png)에 있습니다. 이 렌즈는 `PulseBoard`만 압니다. 내 앱의 스크린샷을 읽으려면 2단계에서 렌즈를 컴파일하세요.</sub>

### 1. 에이전트에 연결

아래 내용을 `.mcp.json`(Claude Code), `.cursor/mcp.json`(Cursor) 또는 Codex 설정에 추가하세요. 프로젝트 밖에서 서버를 시작하는 클라이언트가 많으므로 절대 경로를 쓰세요. `runs/my-lens`는 2단계에서 만들어지며, 그전에는 `runs/webapp-lens`로 데모를 읽어 볼 수 있습니다.

```json
{
  "mcpServers": {
    "uilens": { "command": "npx", "args": ["-y", "@uilens/mcp", "--lens", "/absolute/path/to/my-app/runs/my-lens"] }
  }
}
```

### 2. 내 앱을 캡처하고 렌즈 컴파일

상황에 맞는 캡처 방법을 고르세요. 라벨은 모두 자동으로 만들어집니다.

1. **Playwright 테스트가 있다면:** 수집기를 붙이고 워커 하나로 실행하세요. [전체 레시피](./examples/recipes/playwright-auto-capture.mjs)를 참고하세요.
2. **내 앱에 바로 써 보고 싶다면:** `record`가 브라우저 창을 엽니다. 모달까지 포함해 2분 정도 눌러 보세요.
3. **라우트가 많거나 Storybook, 모바일 앱이라면:** `routes`는 모든 페이지를 열고 스크롤하지만 클릭은 하지 않습니다. 모달은 1번이나 2번으로 캡처하세요. `ios`에는 Xcode, 부팅된 시뮬레이터, `agent-device`가 필요합니다.

이 단계의 명령은 모두 내 앱 폴더에서 실행하세요.

```js
import { createPlaywrightCollector } from "@uilens/capture";
const collector = createPlaywrightCollector({ out: "data/my-app" });   // 방법 1
collector.attach(page);                                                // 페이지 로드, 클릭, 폼 변경을 캡처
// ...기존 테스트 그대로...
await collector.finish();                                              // data/my-app/dataset.jsonl 저장
```

```bash
npx -y @uilens/capture record --url http://localhost:3000 --out data/my-app                          # 방법 2
npx -y @uilens/capture routes --url http://localhost:3000 --routes /,/settings,/billing --out data/my-app   # 방법 3: 웹 라우트
npx -y @uilens/capture routes --storybook http://localhost:6006 --out data/my-app                    # Storybook
npx -y @uilens/capture android --package com.example.app --out data/my-app --count 60                # Android
npx -y @uilens/capture ios --bundle com.apple.Preferences --out data/my-app --count 60               # iOS Simulator

# 내 앱 옆에 이 저장소를 클론하고, 그 안의 trainer/로 MPS, CUDA, CPU 중 하나에서 컴파일 (uv 필요: docs.astral.sh/uv).
# <canvas>, Rive, Android, iOS에는 --no-rare-aug를 추가하세요.
git clone https://github.com/ananjaemin/uilens.git ../uilens
uv sync --project ../uilens/trainer --python 3.12
uv run --project ../uilens/trainer python -m uilens_trainer.train --dataset data/my-app --out runs/my-lens --preset webapp
uv run --project ../uilens/trainer python -m uilens_trainer.eval --lens runs/my-lens --dataset data/my-app   # test 분할 채점
```

- **`routes`에는 라우트를 3개 이상 넣으세요.** 라우트 하나는 통째로 `train`, `val`, `test` 중 한 곳에 들어갑니다. 2개뿐이면 `test` 분할이 없으므로 마지막 명령에 `--split val`을 추가하세요.
- **로그인이 필요한 페이지:** `routes --storage-state auth.json`은 Playwright의 `context.storageState({ path })`로 저장한 세션을 씁니다. 쿠키가 들어 있으니 git에 올리지 마세요.
- **직접 정한 역할 이름:** 캡처와 학습에 같은 `--roles a,b,c`를 넘기세요. 데이터셋에 나올 수 있는 역할을 모두 적어야 합니다.
- **일반 페이지 안의 `<canvas>`:** `--merge-canvas-hook`을 쓰면 캔버스 훅의 라벨과 HTML 라벨을 함께 저장합니다.

### 3. 내 루프에서 사용

```js
import { UiLensEngine, selectTarget } from "@uilens/runtime";

const lens = await UiLensEngine.load("runs/my-lens");                 // 한 번만 로드해 매 스텝 재사용
const role = "modal_close";

const png = await page.screenshot({ scale: "css" });
const seen = await lens.observe(png, { requiredRoles: [role], uniqueRoles: [role] });
console.log(seen.activeScreenStates, seen.needsFallback);             // ["modal_dimmed"] false

const { element, reason } = selectTarget(seen, { role });             // 요소 하나 또는 거절 이유. 다른 요소로 대신하지 않음
if (!seen.needsFallback && element) await page.mouse.click(...element.center);
else console.log(reason ?? seen.fallbackReasons);                     // "missing_role:modal_close": VLM에 넘기세요
```

둘 다 확인하세요. `selectTarget()`은 대상 하나만 판단합니다. 낮은 신뢰도, 잘못된 모델 출력, 필수로 지정한 역할처럼 화면 전체에 대한 검사는 `needsFallback`에 담깁니다.

기본은 CPU 실행입니다. Apple Silicon에서 같은 화면을 오래 반복해서 읽는다면 `UiLensEngine.load(dir, { execution: "coreml" })`로 모델 실행을 약 `4–5×` 빠르게 할 수 있습니다. 처음에 약 `0.5초`가 더 걸려 31–43프레임은 돌려야 이득입니다. [언제 쓰면 좋은지](./docs/BENCHMARKS.md#coreml)

실행 예제: [Playwright 자동 캡처](./examples/recipes/playwright-auto-capture.mjs) · [Playwright 하이브리드](./examples/recipes/playwright-hybrid.mjs) · [Playwright DOM 라벨](./examples/recipes/playwright-dom-labels.mjs) · [Playwright 픽스처](./examples/recipes/playwright-fixture.mjs) · [`agent-device` 루프](./examples/recipes/agent-device-loop.sh) · [Playwright + uilens MCP 설정](./examples/recipes/mcp-config.json) · [캔버스 버튼을 글자로 찾아 누르는 iOS 앱](./examples/ios-text/README.md) · [4-Layer QA 루프](./examples/hybrid-qa-loop/run.mjs) · [전체 레시피](./examples/recipes/README.md)

<details>
<summary><b>에이전트가 MCP로 받는 결과: 실제 모달 화면의 압축 텍스트</b></summary>

```yaml
lens: uilens-webapp@0.1.0
latency_ms: 32.9
screen: [modal_dimmed, error_banner]
suppressed_occluded: 41
elements:
  - e1 button @(727,491) 0.88
  - e2 checkbox_toggle [active_selected] @(861,433) 0.86
  - e3 modal_close @(867,234) 0.84
  - e4 button @(826,492) 0.82
  - e5 text_input [disabled] @(640,391) 0.76
  - e6 text_input @(640,317) 0.74
```

</details>

---

<a id="zero-hand-labeling"></a>

## 수동 라벨링 0건

*"스크린샷 400장에 직접 박스를 그려야 하나요?"* **아닙니다.** 개발 환경의 앱은 컨트롤 위치를 이미 알고 있습니다. `uilens`는 Playwright 테스트가 도는 동안, 앱을 직접 눌러 보는 동안, 또는 라우트를 하나씩 열면서 그 정보를 라벨로 바꿉니다. 실행할 때는 픽셀만 읽습니다.

![자동 라벨링 파이프라인: DOM, 캔버스 훅, adb, simctl에서 dataset.jsonl 생성](./docs/assets/labeling-pipeline.png)

| 화면 | 라벨 출처 | 앱 수정 |
|---|---|---|
| **웹앱, Storybook** | DOM과 ARIA 역할 + 25포인트 가시성 판정 (Playwright `attach()`, `record`, `routes`) | 없음 |
| **`<canvas>`, Rive, 커스텀 UI** | 개발용 정답 훅 `window.__UILENS_CANVAS_GT__()`. VLM 실행 기록으로 라벨을 만드는 기능은 계획 단계이며 아직 없음 | 약 10줄 ([예제](./demos/canvas-bench/public/app.js)) |
| **네이티브 Android** | `adb screencap` + `adb uiautomator dump` | 없음, SDK 불필요 |
| **네이티브 iOS (시뮬레이터)** | `xcrun simctl io screenshot` + `agent-device` 접근성 JSON | 없음, SDK 불필요 |

웹 렌즈를 학습할 때는 모달, 토스트, 버튼 스피너를 합성해서 더합니다. 에러 배너는 합성하지 않으므로 직접 캡처하세요. 렌즈가 새로운 예외 화면을 만나면 그 화면을 저장하고 라벨을 확인한 뒤 `--resume`으로 증분 학습하세요. `PulseBoard v1 → v2` 회복은 84장으로 **`51.5초`** 걸렸습니다. [캡처 규칙과 데이터셋 형식](./docs/BENCHMARKS.md#formats)

---

<a id="architecture"></a><a id="아키텍처"></a>

## 아키텍처와 한계

![아키텍처: DOM 패스트패스, uilens 렌즈, 프론티어 LLM, 자기 개선 플라이휠](./docs/assets/architecture-hybrid-stack.png)

- **눈:** `uilens`가 웹, `<canvas>`, iOS, Android 스크린샷을 역할, 상태, 좌표로 바꾸고 모달에 가린 것은 뺍니다.
- **손:** Playwright, Maestro, `agent-device`나 직접 만든 규칙이 클릭, 입력, 검증을 합니다.
- **두뇌:** 프론티어 모델이 계획과 판정을 맡고 `needsFallback: true` 화면을 처리합니다.

모델은 `MobileNetV4-Small + FPN + CenterNet`에 요소 상태와 화면 상태 헤드를 더한 구조입니다. [스펙](./docs/SPEC.md)과 [방식별 비교표](./docs/BENCHMARKS.md#decision-matrix)를 참고하세요.

### 솔직한 한계

- **학습하지 않은 앱:** [AetherUI](https://github.com/minpeter/aether)나 Frontier VLM을 쓰세요.
- **전면 리뉴얼:** 다시 캡처해 `--resume`으로 증분 학습하세요. [리뉴얼 테스트](./docs/BENCHMARKS.md#drift-resume)에서 F1은 `0.880`까지, [`v0.2.1` 옵션](./docs/BENCHMARKS.md#v021-resume)을 쓰면 `0.916`까지 회복됐고, 원래의 `0.963`에는 미치지 못했습니다.
- **작고 비슷한 지도 핀:** `Wayfare Clean`에서 `19/45`만 완주하고 나머지는 안전하게 폴백합니다. 그 스텝은 VLM에 맡기세요.
- **텍스트 읽기:** OCR이 없습니다. [DOM, `agent-device`, OCR과 함께 쓰세요](./examples/recipes/README.md#reading-text-and-pairing-with-other-tools).
- **비즈니스 로직 판단:** 카피나 가격이 맞는지는 여전히 프론티어 LLM의 몫입니다.

---

## 크레딧 및 영감

- **[AetherUI (`minpeter/aether`)](https://github.com/minpeter/aether)** ([HuggingFace](https://huggingface.co/minpeter/aether), Apache-2.0, 제작: [`minpeter`](https://github.com/minpeter)): 이 프로젝트에 직접 영감을 준 모델입니다. GPU 서버나 AGPL 가중치 없이, 순수 Apache-2.0 CPU 전용 ONNX 모델만으로 GUI를 빠르게 읽을 수 있음을 증명했습니다. AetherUI는 범용 제로샷 감지(`aether-v6-nano` 12.8 MiB, CPU `38.6 ms`)를 해결하고, `uilens`는 앱 하나에 특화해 독립 구현한 상호보완 레이어입니다. [`benchmarks/compare-aether.py`](./benchmarks/compare-aether.py)로 둘을 비교할 수 있습니다.
- **MobileNetV4**(`timm`), **CenterNet**, **ONNX Runtime**, **Playwright**를 기반으로 만들었습니다. 이 프로젝트들을 관리하는 모든 분들께 감사드립니다.

수치를 직접 확인하고 싶다면 [모든 재현 명령](./docs/BENCHMARKS.md#reproduce)을 참고하세요.

## 라이선스

[Apache License 2.0](./LICENSE)
