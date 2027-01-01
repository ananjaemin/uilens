import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  UiLensEngine,
  compareToVlmScreenshot,
  formatCompactSummary,
  formatJson,
  selectTarget,
  type BBox,
  type Execution,
  type ScreenObservation,
  type TargetSelection,
} from '@uilens/runtime';
import { z } from 'zod';

// The same path from src/ and from dist/.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };

type Engine = Pick<UiLensEngine, 'manifest' | 'observe' | 'close'>;

/** What the lens files looked like at one moment. */
interface LensSignature {
  /** Changes when any file of the lens or its sub-lenses does. */
  key: string;
  /** The part of each sub-lens, by directory. */
  subLenses: Map<string, string>;
}

/** One lens directory. */
interface LensSlot {
  /** The engine that serves calls. Only replaced once its successor has loaded. */
  active?: { engine: Engine; signature: LensSignature | null };
  /** The one load in progress, with the signature read just before it started. */
  pending?: { engine: Promise<Engine>; signature: LensSignature | null };
  /** The one check of the files in progress, shared by parallel calls. */
  checking?: Promise<LensSignature | null>;
  /** Sub-lens directories named by `lens.json`, read again only when its stamp changes. */
  manifest?: { stamp: string; subDirs: string[] };
}

export interface UiLensServerOptions {
  /** Lens used when a call does not pass `lensDir`. */
  lensDir?: string;
  /** What runs the lenses, `cpu` (default) or `coreml`. See `EngineOptions.execution`. */
  execution?: Execution;
  /** Reuse results for recent identical frames up to 8 MiB with the built-in engine. Default true. */
  skipIdentical?: boolean;
  /** Replaces lens loading, e.g. with a mock in tests. */
  loadEngine?: (lensDir: string) => Promise<Engine>;
}

const score = z.number().min(0).max(1);
const names = z.array(z.string().min(1));
const bbox = z.array(z.number()).length(4);
// The runtime retains up to four encoded frames per engine.
const MAX_CACHED_FRAME_BYTES = 8 * 1024 * 1024;

// Strict, so that a typo such as `minscore` is an error instead of a silently ignored check.
const observeScreenInput = z.strictObject({
  imagePath: z.string().min(1).optional().describe('Path to a screenshot file on this machine.'),
  imageBase64: z
    .string()
    .min(1)
    .optional()
    .describe('Base64 screenshot, with or without a data: URL prefix.'),
  format: z.enum(['compact', 'json']).default('compact').describe('compact is short text, json is the full result.'),
  boxes: z
    .boolean()
    .default(false)
    .describe('Include [x1,y1,x2,y2] boxes in compact output. Omit (default) to save tokens.'),
  threshold: score.optional().describe('Minimum score. Default: from the lens.'),
  requiredRoles: names.optional().describe(
      'Set needs_fallback when one of these roles is missing. With target.source sub_lens, this ' +
        'and the three checks below apply to the sub-lens only.',
    ),
  requiredStates: names.optional().describe('Same, for element states.'),
  uniqueRoles: names.optional().describe('Set needs_fallback when one of these roles matches twice.'),
  minTargetScore: score
    .optional()
    .describe('Minimum element score for these checks. Default: fallbackThreshold.'),
  fallbackThreshold: score
    .optional()
    .describe('Mean confidence below this sets needs_fallback. Default 0.5.'),
  roi: bbox
    .optional()
    .describe('Optional [x1, y1, x2, y2] crop region in image pixels; output stays in full-image pixels.'),
  subLensRoi: bbox
    .optional()
    .describe('Optional [x1, y1, x2, y2] crop applied only to a triggered sub-lens (e.g. embedded canvas).'),
  target: z
    .strictObject({
      role: z.string().min(1).optional(),
      state: z.string().min(1).optional(),
      minScore: score.optional().describe('Default 0.5.'),
      allowMultiple: z.boolean().optional().describe('Take the best match instead of refusing.'),
      rejectAmbiguousRivals: z
        .boolean()
        .optional()
        .describe('Refuse when another lower-score detection also matches the target criteria.'),
      source: z.enum(['main', 'sub_lens']).optional().describe(
          'Lens to pick from and to apply the role and state checks to. Default: pick from main, ' +
            'check every lens that ran.',
        ),
    })
    .optional()
    .describe('Pick the one element to act on. Refuses with a reason when missing or ambiguous.'),
  lensDir: z.string().min(1).optional().describe('Use this lens instead of the default one.'),
});

/** Creates the MCP server. Closing it also releases every loaded lens. */
export function createUiLensServer(options: UiLensServerOptions = {}): McpServer {
  const { execution, skipIdentical = true } = options;
  const cacheableFrame = skipIdentical && !options.loadEngine
    ? new AsyncLocalStorage<boolean>()
    : undefined;
  const loadEngine =
    options.loadEngine ?? ((dir: string) => UiLensEngine.load(dir, {
      execution,
      // The runtime reads this option per frame. Request-local state lets large inputs
      // use the same session without leaving an unbounded buffer in its recent frames.
      get skipIdentical() {
        return cacheableFrame?.getStore() ?? false;
      },
    }));
  // A check of files on disk needs no CoreML session and no frame cache.
  const loadProbe = options.loadEngine ?? ((dir: string) => UiLensEngine.load(dir));
  const slots = new Map<string, LensSlot>();

  /**
   * Loads a lens once, and again after its files changed on disk, e.g. by retraining. Each lens loads
   * one at a time. When a reload fails, the calls waiting for it fail too, so nobody acts on an
   * outdated lens unknowingly, but the previous engine stays open and serves again once the files are
   * back to what it was loaded from. The next call retries.
   */
  async function getEngine(lensDir: string, signal: AbortSignal): Promise<Engine> {
    const dir = path.resolve(lensDir);
    const slot = slots.get(dir) ?? {};
    slots.set(dir, slot);
    for (;;) {
      signal.throwIfAborted();
      const now = await lensSignature(dir, slot);
      signal.throwIfAborted();
      if (slots.get(dir) !== slot) throw new Error('The uilens server is closed');
      // No `await` between these checks and `startLoad`, so parallel calls cannot both start one.
      const { active, pending } = slot;
      if (pending) {
        if (pending.signature?.key === now?.key) return pending.engine;
        await pending.engine.catch(() => {}); // It may have read older files, so look again.
      } else if (active && isCurrent(active.signature, now)) {
        return active.engine;
      } else {
        return startLoad(dir, slot, now);
      }
    }
  }

  function startLoad(dir: string, slot: LensSlot, signature: LensSignature | null): Promise<Engine> {
    const engine = replaceActive(dir, slot, signature).finally(() => (slot.pending = undefined));
    slot.pending = { engine, signature };
    return engine;
  }

  async function replaceActive(
    dir: string,
    slot: LensSlot,
    signature: LensSignature | null,
  ): Promise<Engine> {
    const previous = slot.active;
    if (previous) await checkChangedSubLenses(previous.signature, signature);
    const engine = await loadEngine(dir);
    if (slots.get(dir) !== slot) {
      await engine.close();
      throw new Error('The uilens server is closed');
    }
    slot.active = { engine, signature };
    // Calls that just received the previous engine get to start their frame first.
    if (previous) setImmediate(() => closeQuietly(previous.engine));
    return engine;
  }

  /**
   * The engine loads a sub-lens only when its screen state fires, too late to keep the previous
   * engine. So load it here and read one blank frame, which also catches a model and manifest that do
   * not match. Unchanged sub-lenses are skipped: one that was never installed must not block a reload.
   */
  async function checkChangedSubLenses(
    before: LensSignature | null,
    now: LensSignature | null,
  ): Promise<void> {
    for (const [subDir, files] of now?.subLenses ?? []) {
      if (before?.subLenses.get(subDir) === files) continue;
      try {
        const probe = await loadProbe(subDir);
        try {
          await probe.observe({ data: Buffer.alloc(3), width: 1, height: 1, channels: 3 });
        } finally {
          await probe.close();
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`Lens not reloaded, sub-lens ${subDir} is not usable: ${reason}`, {
          cause: error,
        });
      }
    }
  }

  const server = new McpServer({ name: 'uilens', version });

  server.registerTool(
    'observe_screen',
    {
      title: 'Observe screen',
      description:
        'Reads a UI screenshot locally and returns its interactive elements (role, state, click ' +
        'center, box) and screen states as short text, instead of sending the image to a VLM. ' +
        'Coordinates are image pixels. If the result says needs_fallback, look at the image itself. ' +
        'Pass exactly one of imagePath or imageBase64.',
      inputSchema: observeScreenInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({
      imagePath,
      imageBase64,
      format,
      boxes,
      threshold,
      lensDir = options.lensDir,
      target,
      roi,
      subLensRoi,
      ...requirements
    }, { signal }): Promise<CallToolResult> => {
      if ((imagePath === undefined) === (imageBase64 === undefined)) {
        throw new Error('Pass exactly one of imagePath or imageBase64.');
      }
      if (!lensDir) {
        throw new Error('No lens configured. Pass lensDir, --lens <dir> or UILENS_LENS_DIR.');
      }
      // Read paths once so the cache decision uses the actual frame size.
      const start = performance.now();
      const image = imagePath === undefined
        ? decodeBase64Image(imageBase64!)
        : cacheableFrame ? await readFile(imagePath) : imagePath;
      const readLatency = imagePath !== undefined && cacheableFrame ? performance.now() - start : 0;
      const engine = await getEngine(lensDir, signal);
      signal.throwIfAborted();
      const observe = () => engine.observe(image, {
        threshold,
        ...(roi && { roi: roi as BBox }),
        ...(subLensRoi && { subLensRoi: subLensRoi as BBox }),
        ...requirements,
      });
      const observed = await (cacheableFrame && Buffer.isBuffer(image)
        ? cacheableFrame.run(image.length <= MAX_CACHED_FRAME_BYTES, observe)
        : observe());
      if (readLatency) observed.totalLatencyMs += readLatency;
      const observation =
        target?.source === 'sub_lens' ? scopeChecksToSubLens(observed, requirements) : observed;
      const selection = target && pickTarget(observation, target);
      const text =
        format === 'json'
          ? formatJson(withSelection(observation, selection))
          : [formatCompactSummary(observation, { boxes }), ...formatSelection(selection)].join('\n');
      const { tokens, vlmTokens, savedTokens } = compareToVlmScreenshot(text);
      return {
        content: [{ type: 'text', text }],
        // `_meta` reaches the client without spending the model's tokens.
        _meta: {
          'uilens/ortLatencyMs': observation.ortLatencyMs,
          'uilens/totalLatencyMs': observation.totalLatencyMs,
          'uilens/execution': observation.execution,
          'uilens/coremlError': observation.coremlError,
          'uilens/subLensExecution': observation.subLensResult?.execution,
          'uilens/subLensCoremlError': observation.subLensResult?.coremlError,
          'uilens/estimatedTokens': tokens,
          'uilens/typicalVlmScreenshotTokens': vlmTokens,
          'uilens/estimatedTokensSaved': savedTokens,
          ...(selection && {
            'uilens/targetConfident': selection.confident,
            'uilens/targetReason': selection.reason,
          }),
        },
      };
    },
  );

  server.registerTool(
    'list_lenses',
    {
      title: 'List lenses',
      description:
        'Lists the loaded lenses with the roles, element states and screen states each can detect. ' +
        'The one with default: true is used when observe_screen gets no lensDir.',
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (_args, { signal }): Promise<CallToolResult> => {
      const defaultDir = options.lensDir && path.resolve(options.lensDir);
      const dirs = new Set(defaultDir ? [defaultDir] : []);
      for (const [dir, { active, pending }] of slots) if (active || pending) dirs.add(dir);
      const listed = await Promise.all(
        [...dirs].map(async (dir) => {
          const { manifest } = await getEngine(dir, signal);
          return {
            name: manifest.name,
            version: manifest.version,
            path: dir,
            default: dir === defaultDir,
            roles: manifest.roles,
            elemStates: manifest.elemStates,
            screenStates: manifest.screenStates,
            subLenses: manifest.subLenses,
          };
        }),
      );
      return { content: [{ type: 'text', text: JSON.stringify({ lenses: listed }) }] };
    },
  );

  server.server.onclose = () => {
    for (const { active } of slots.values()) if (active) closeQuietly(active.engine);
    // An engine that is still loading finds its slot gone and closes itself.
    slots.clear();
  };
  return server;
}

function decodeBase64Image(value: string): Buffer {
  const comma = value.startsWith('data:') ? value.indexOf(',') : -1;
  return Buffer.from(comma < 0 ? value : value.slice(comma + 1), 'base64');
}

function lensSignature(dir: string, slot: LensSlot): Promise<LensSignature | null> {
  slot.checking ??= readLensSignature(dir, slot).finally(() => (slot.checking = undefined));
  return slot.checking;
}

const MISSING = 'missing';

/** Null when the lens's own files cannot be read, e.g. in the middle of an export. */
async function readLensSignature(dir: string, slot: LensSlot): Promise<LensSignature | null> {
  const main = await fileStamps(dir);
  if (main.includes(MISSING)) return null;
  const stamp = main[1];
  let subDirs: string[] = [];
  if (slot.manifest?.stamp === stamp) {
    ({ subDirs } = slot.manifest);
  } else {
    try {
      subDirs = await readSubLensDirs(dir);
      slot.manifest = { stamp, subDirs };
    } catch {
      // Loading the lens reports a malformed manifest. The next check reads it again.
    }
  }
  const subLenses = new Map(
    await Promise.all(
      subDirs.map(async (subDir) => [subDir, (await fileStamps(subDir)).join()] as const),
    ),
  );
  return { key: JSON.stringify([main, ...subLenses]), subLenses };
}

async function readSubLensDirs(dir: string): Promise<string[]> {
  const parsed = JSON.parse(await readFile(path.join(dir, 'lens.json'), 'utf8')) as {
    subLenses?: { lensDir?: string }[];
  };
  const subDirs = new Set<string>();
  for (const rule of parsed.subLenses ?? []) {
    if (typeof rule?.lensDir === 'string') subDirs.add(path.resolve(dir, rule.lensDir));
  }
  return [...subDirs];
}

/** Stamps of `model.onnx` and `lens.json`, in that order. */
function fileStamps(dir: string): Promise<string[]> {
  return Promise.all(
    ['model.onnx', 'lens.json'].map((name) =>
      stat(path.join(dir, name)).then(
        ({ mtimeMs, size }) => `${mtimeMs}:${size}`,
        () => MISSING,
      ),
    ),
  );
}

/** Without both signatures there is nothing to compare, so the loaded lens stays. */
function isCurrent(loaded: LensSignature | null, now: LensSignature | null): boolean {
  return !loaded || !now || loaded.key === now.key;
}

function closeQuietly(engine: Engine): void {
  engine.close().catch(() => {});
}

type ObserveScreenArgs = z.infer<typeof observeScreenInput>;
type Target = NonNullable<ObserveScreenArgs['target']>;
type Checks = Pick<ObserveScreenArgs, 'requiredRoles' | 'requiredStates' | 'uniqueRoles'>;

/**
 * The engine applies the role and state checks to every lens that ran. When the target is in the
 * sub-lens, the main lens cannot know its roles, so its verdict on them is dropped. If the sub-lens
 * did not run, the checks were never made, which needs a fallback too.
 */
function scopeChecksToSubLens(
  observation: ScreenObservation,
  { requiredRoles = [], requiredStates = [], uniqueRoles = [] }: Checks,
): ScreenObservation {
  const checks = new Set([
    ...requiredRoles.map((role) => `missing_role:${role}`),
    ...requiredStates.map((state) => `missing_state:${state}`),
    ...uniqueRoles.flatMap((role) => [`ambiguous_role:${role}`, `truncated_role:${role}`]),
  ]);
  if (checks.size === 0) return observation;
  const fallbackReasons = observation.fallbackReasons.filter((reason) => !checks.has(reason));
  const unavailable = subLensUnavailable(observation);
  if (unavailable) fallbackReasons.push(unavailable);
  return { ...observation, fallbackReasons, needsFallback: fallbackReasons.length > 0 };
}

/** Why there is no sub-lens result, or null when there is one. */
function subLensUnavailable({ subLensResult, subLensError }: ScreenObservation): string | null {
  if (subLensResult) return null;
  return subLensError === undefined ? 'sub_lens_not_triggered' : 'sub_lens_error';
}

function pickTarget(observation: ScreenObservation, { source, ...query }: Target): TargetSelection {
  if (source !== 'sub_lens') return selectTarget(observation, query);
  const { subLensResult } = observation;
  if (subLensResult) return selectTarget(subLensResult, query);
  return { element: null, confident: false, reason: subLensUnavailable(observation)! };
}

function withSelection(
  observation: ScreenObservation,
  targetSelection?: TargetSelection,
): ScreenObservation {
  return targetSelection ? Object.assign({ ...observation }, { targetSelection }) : observation;
}

function formatSelection(selection?: TargetSelection): string[] {
  if (!selection) return [];
  if (!selection.element) return [`target: none (${selection.reason})`];
  const { id, role, center, score } = selection.element;
  return [`target: ${id} ${role} @(${center.map(Math.round).join(',')}) ${score.toFixed(2)}`];
}
