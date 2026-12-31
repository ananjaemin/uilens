import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile, stat } from 'node:fs/promises';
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

type Engine = Pick<UiLensEngine, 'manifest' | 'observe' | 'close'>;

interface CachedLens {
  engine: Promise<Engine>;
  /** The lens files as they were just before loading, or null when they could not be read. */
  signature: string | null;
}

interface LensState {
  current?: CachedLens;
  reloading?: Promise<Engine>;
  checking?: Promise<string | null>;
  manifest?: { stamp: string; subFiles: string[] };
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

const observeScreenInput = {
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
  requiredRoles: names.optional().describe('Set needs_fallback when one of these roles is missing.'),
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
    .object({
      role: z.string().min(1).optional(),
      state: z.string().min(1).optional(),
      minScore: score.optional().describe('Default 0.5.'),
      allowMultiple: z.boolean().optional().describe('Take the best match instead of refusing.'),
      source: z.enum(['main', 'sub_lens']).optional().describe('Default main.'),
    })
    .optional()
    .describe('Pick the one element to act on. Refuses with a reason when missing or ambiguous.'),
  lensDir: z.string().min(1).optional().describe('Use this lens instead of the default one.'),
};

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
  const lenses = new Map<string, LensState>();
  const openEngines = new Set<Promise<Engine>>();

  function closeUnused(engine: Promise<Engine>): void {
    if (!openEngines.delete(engine)) return;
    // Calls that just acquired a replaced engine get to start their frame first.
    engine.then((loaded) => setImmediate(() => loaded.close().catch(() => {}))).catch(() => {});
  }

  /** Loads a lens once, and again after its files changed on disk, e.g. by retraining. */
  async function getEngine(lensDir: string, signal: AbortSignal): Promise<Engine> {
    signal.throwIfAborted();
    const dir = path.resolve(lensDir);
    let state = lenses.get(dir);
    if (!state) {
      state = {};
      lenses.set(dir, state);
    }
    if (state.reloading) return state.reloading;
    const signature = await lensSignature(dir, state);
    signal.throwIfAborted();
    if (state.reloading) return state.reloading;
    const previous = state.current;
    if (previous && (signature === null || previous.signature === signature)) {
      return previous.engine;
    }

    const engine = Promise.resolve().then(() => loadEngine(dir));
    const candidate = { engine, signature };
    openEngines.add(engine);
    engine.catch(() => openEngines.delete(engine));
    if (!previous) {
      state.current = candidate;
      try {
        return await engine;
      } catch (error) {
        if (state.current === candidate) state.current = undefined;
        if (!state.current && !state.reloading && lenses.get(dir) === state) lenses.delete(dir);
        throw error;
      }
    }

    // Keep the previous engine available until the replacement has loaded.
    state.reloading = engine.then(
      (loaded) => {
        state.current = candidate;
        closeUnused(previous.engine);
        return loaded;
      },
      () => previous.engine,
    );
    try {
      return await state.reloading;
    } finally {
      state.reloading = undefined;
      if (!state.current && lenses.get(dir) === state) lenses.delete(dir);
    }
  }

  const server = new McpServer({ name: 'uilens', version: '0.2.0' });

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
      const observation = await (cacheableFrame && Buffer.isBuffer(image)
        ? cacheableFrame.run(image.length <= MAX_CACHED_FRAME_BYTES, observe)
        : observe());
      if (readLatency) observation.totalLatencyMs += readLatency;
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
      description: 'Lists the loaded lenses with the roles and screen states each can detect.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (_args, { signal }): Promise<CallToolResult> => {
      const dirs = new Set(lenses.keys());
      if (options.lensDir) dirs.add(path.resolve(options.lensDir));
      const loaded = await Promise.all([...dirs].map((dir) => getEngine(dir, signal)));
      const listed = loaded.map(({ manifest }) => ({
        name: manifest.name,
        version: manifest.version,
        roles: manifest.roles,
        screenStates: manifest.screenStates,
        subLenses: manifest.subLenses,
      }));
      return { content: [{ type: 'text', text: JSON.stringify({ lenses: listed }) }] };
    },
  );

  server.server.onclose = () => {
    for (const engine of openEngines) closeUnused(engine);
    lenses.clear();
  };
  return server;
}

function decodeBase64Image(value: string): Buffer {
  const comma = value.startsWith('data:') ? value.indexOf(',') : -1;
  return Buffer.from(comma < 0 ? value : value.slice(comma + 1), 'base64');
}

function lensSignature(dir: string, state: LensState): Promise<string | null> {
  state.checking ??= readLensSignature(dir, state).finally(() => {
    state.checking = undefined;
  });
  return state.checking;
}

async function fileStamp(file: string): Promise<string> {
  const { mtimeMs, size } = await stat(file);
  return `${mtimeMs}:${size}`;
}

/** Changes when `model.onnx`, `lens.json`, or any referenced sub-lens files change on disk. */
async function readLensSignature(dir: string, state: LensState): Promise<string | null> {
  try {
    const manifestPath = path.join(dir, 'lens.json');
    const [modelStamp, manifestStamp] = await Promise.all([
      fileStamp(path.join(dir, 'model.onnx')),
      fileStamp(manifestPath),
    ]);
    if (state.manifest?.stamp !== manifestStamp) {
      try {
        const parsed = JSON.parse(await readFile(manifestPath, 'utf8')) as {
          subLenses?: { lensDir?: string }[];
        };
        const subFiles = new Set<string>();
        for (const rule of parsed.subLenses ?? []) {
          if (typeof rule?.lensDir !== 'string') continue;
          subFiles.add(path.resolve(dir, rule.lensDir, 'model.onnx'));
          subFiles.add(path.resolve(dir, rule.lensDir, 'lens.json'));
        }
        state.manifest = { stamp: manifestStamp, subFiles: [...subFiles] };
      } catch {
        // Retry parsing on the next check. The main files still carry the signature.
        return [modelStamp, manifestStamp].join('|');
      }
    }
    const subStats = await Promise.all(
      state.manifest.subFiles.map((file) => fileStamp(file).catch(() => 'missing')),
    );
    return [modelStamp, manifestStamp, ...subStats].join('|');
  } catch {
    return null;
  }
}

type Target = NonNullable<z.infer<typeof observeScreenInput.target>>;

function pickTarget(observation: ScreenObservation, { source, ...query }: Target): TargetSelection {
  const searched =
    source === 'sub_lens' ? (observation.subLensResult ?? { elements: [] }) : observation;
  return selectTarget(searched, query);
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
