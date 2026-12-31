/** Dataset contract from docs/SPEC.md, section 2. */
import type { Browser } from "playwright";

export const WEBAPP_ROLES = [
  "button", "icon_button", "link", "text_input", "checkbox_toggle", "tab",
  "menu_item", "card", "modal_close", "badge_chip", "toast", "spinner",
] as const;

export const CANVAS_ROLES = [
  "node_1", "node_2", "node_3", "node_4", "node_5", "node_6", "node_7",
  "node_8", "node_9", "node_10", "node_visited", "action_button",
] as const;

export const ELEMENT_STATES = ["disabled", "active_selected", "loading_inline", "occluded_behind_modal"] as const;

export const SCREEN_STATES = [
  "modal_dimmed", "toast_visible", "loading_global", "error_banner", "embedded_canvas", "empty_state",
] as const;

export type WebappRole = (typeof WEBAPP_ROLES)[number];
export type CanvasRole = (typeof CANVAS_ROLES)[number];
export type ElementState = (typeof ELEMENT_STATES)[number];
export type ScreenState = (typeof SCREEN_STATES)[number];
export type Split = "train" | "val" | "test";

/** `[x1, y1, x2, y2]` in raw image pixels. */
export type BBox = [number, number, number, number];

export interface DatasetElement {
  bbox: BBox;
  /** One of the built-in roles, or a role of your own that the dataset was created with. */
  role: WebappRole | CanvasRole | (string & {});
  states: ElementState[];
  text: string;
}

export interface DatasetFrame {
  id: string;
  split: Split;
  /** Path relative to the dataset directory, always with forward slashes. */
  image: string;
  width: number;
  height: number;
  screen_states: ScreenState[];
  elements: DatasetElement[];
  /** Where the frame came from. The trainer ignores it. */
  meta?: FrameMeta;
}

export interface FrameMeta {
  /** Frames that show the same part of an app share a group, and a group never spans two splits. */
  screenGroup: string;
  /** Native captures also record where in the app they were. */
  package?: string;
  activity?: string;
  title?: string;
  theme?: "light" | "dark";
}

/** What an in-page ground-truth helper returns. */
export interface PageGroundTruth {
  screen_states: ScreenState[];
  elements: DatasetElement[];
}

export interface Viewport {
  width: number;
  height: number;
}

export interface CaptureOptions {
  /** Dataset directory to create. */
  out: string;
  /** Number of frames to capture. */
  count: number;
  /** First seed; seeds run upward from here. */
  seedStart: number;
  /** Page or server to capture. Demo captures start their own server without it. */
  url?: string;
  /** Replace a dataset that already exists in `out`, once the new one is complete. */
  overwrite?: boolean;
  /** Generic, routes and record only: every role the dataset may contain. Default `WEBAPP_ROLES`. */
  roles?: readonly string[];
  /**
   * Generic, routes and record only: on pages that define `window.__UILENS_CANVAS_GT__()`, keep the
   * labels from the HTML as well as those from the hook. A control that both describe is kept once,
   * as the hook labels it. Default false.
   */
  mergeCanvasHook?: boolean;
}

export interface AndroidCaptureOptions extends CaptureOptions {
  /** ADB serial. Without it only a running emulator is used, never a physical device. */
  serial?: string;
  /** App to capture. Default `com.android.settings`. */
  package?: string;
  /** Open rows and sub-screens. When false, only the current screen is captured and scrolled. Default true. */
  explore?: boolean;
  /** Receives progress messages. */
  log?: (message: string) => void;
}

export interface IosCaptureOptions extends CaptureOptions {
  /** Simulator UDID. Without it the first booted iOS simulator is used. Physical devices are not supported. */
  udid?: string;
  /** App to capture. Default `com.apple.Preferences`. */
  bundle?: string;
  /** Open rows and sub-screens. When false, only the current screen is captured and scrolled. Default true. */
  explore?: boolean;
  /** Path of the `agent-device` binary. Default `UILENS_AGENT_DEVICE`, then PATH, then the npx cache, then npx. */
  agentDevice?: string;
  /** Receives progress messages. */
  log?: (message: string) => void;
}

export interface RoutesCaptureOptions extends Omit<CaptureOptions, "count" | "seedStart"> {
  /** Frames to capture over all routes and stories. Default 120. */
  count?: number;
  /** Paths, resolved against `url`, or full URLs. */
  routes?: readonly string[];
  /** File with one path or URL per line. Blank lines and lines starting with `#` are skipped. */
  routesFile?: string;
  /** Storybook address. Every story in its index is captured; docs pages are not. */
  storybook?: string;
  /**
   * File written by Playwright's `context.storageState({ path })`, to capture pages behind a login.
   * The Storybook index itself is read without it.
   */
  storageState?: string;
  /** Receives progress messages. */
  log?: (message: string) => void;
}

export interface RecordCaptureOptions extends Omit<CaptureOptions, "count" | "seedStart"> {
  /** Stop after this many frames. Default 60. */
  count?: number;
  /** Default 1280x720. */
  viewport?: Viewport;
  /** Default false: a person has to see the window to click in it. */
  headless?: boolean;
  /** Record in this browser and leave it open afterwards, instead of launching one. */
  browser?: Browser;
  /** Aborting stops the recording and writes the dataset, like Ctrl+C. */
  signal?: AbortSignal;
  /** Receives progress messages. */
  log?: (message: string) => void;
}

export interface CaptureSummary {
  out: string;
  frames: number;
  splits: Record<Split, number>;
  roles: Record<string, number>;
  elementStates: Record<string, number>;
  screenStates: Record<string, number>;
}
