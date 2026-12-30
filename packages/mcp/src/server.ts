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
  signature: Promise<string | null>;
}

export interface UiLensServerOptions {
  /** Lens used when a call does not pass `lensDir`. */
  lensDir?: string;
  /** What runs the lenses, `cpu` (default) or `coreml`. See `EngineOptions.execution`. */
  execution?: Execution;
  /** Replaces lens loading, e.g. with a mock in tests. */
  loadEngine?: (lensDir: string) => Promise<Engine>;
}

const score = z.number().min(0).max(1);
const names = z.array(z.string().min(1));
const bbox = z.array(z.number()).length(4);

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
  const { execution } = options;
  const loadEngine =
    options.loadEngine ?? ((dir: string) => UiLensEngine.load(dir, { execution }));
  const lenses = new Map<string, CachedLens>();

  function load(dir: string, previous?: CachedLens): CachedLens {
    const signature = lensSignature(dir);
    const engine = signature.then(() => loadEngine(dir));
    const lens = { engine, signature };
    lenses.set(dir, lens);
    if (previous) {
      engine.then(
        () => closeUnused(previous),
        () => {
          // Reload failed (e.g. mid-export): keep the previously loaded lens alive.
          if (lenses.get(dir) === lens) lenses.set(dir, previous);
        },
      );
    } else {
      // Forget a failed initial load so a later call can retry it.
      engine.catch(() => {
        if (lenses.get(dir) === lens) lenses.delete(dir);
      });
    }
    return lens;
  }

  /** Loads a lens once, and again after its files changed on disk, e.g. by retraining. */
  async function getEngine(lensDir = options.lensDir): Promise<Engine> {
    if (!lensDir) {
      throw new Error('No lens configured. Pass lensDir, --lens <dir> or UILENS_LENS_DIR.');
    }
    const dir = path.resolve(lensDir);
    const cached = lenses.get(dir);
    if (!cached) return load(dir).engine;

    const [before, now] = await Promise.all([cached.signature, lensSignature(dir)]);
    // A parallel call may have replaced it already.
    if (before && now && before !== now && lenses.get(dir) === cached) {
      load(dir, cached);
    }
    return (lenses.get(dir) ?? cached).engine;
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
      lensDir,
      target,
      roi,
      subLensRoi,
      ...requirements
    }): Promise<CallToolResult> => {
      if ((imagePath === undefined) === (imageBase64 === undefined)) {
        throw new Error('Pass exactly one of imagePath or imageBase64.');
      }
      const image = imagePath ?? decodeBase64Image(imageBase64!);
      const engine = await getEngine(lensDir);
      const observation = await engine.observe(image, {
        threshold,
        ...(roi && { roi: roi as BBox }),
        ...(subLensRoi && { subLensRoi: subLensRoi as BBox }),
        ...requirements,
      });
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
    async (): Promise<CallToolResult> => {
      if (options.lensDir) await getEngine();
      const loaded = await Promise.all([...lenses.keys()].map((dir) => getEngine(dir)));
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
    for (const { engine } of lenses.values()) {
      engine.then((loaded) => loaded.close()).catch(() => {});
    }
    lenses.clear();
  };
  return server;
}

function decodeBase64Image(value: string): Buffer {
  return Buffer.from(value.replace(/^data:[^,]*,/, ''), 'base64');
}

/** Changes when `model.onnx`, `lens.json`, or any referenced sub-lens files change on disk. */
async function lensSignature(dir: string): Promise<string | null> {
  try {
    const manifestPath = path.join(dir, 'lens.json');
    const [modelStat, manifestStat] = await Promise.all([
      stat(path.join(dir, 'model.onnx')),
      stat(manifestPath),
    ]);
    const parts = [
      `${modelStat.mtimeMs}:${modelStat.size}`,
      `${manifestStat.mtimeMs}:${manifestStat.size}`,
    ];
    try {
      const parsed = JSON.parse(await readFile(manifestPath, 'utf8')) as {
        subLenses?: { lensDir?: string }[];
      };
      for (const rule of parsed.subLenses ?? []) {
        if (typeof rule?.lensDir !== 'string') continue;
        const subDir = path.resolve(dir, rule.lensDir);
        const subStats = await Promise.all(
          ['model.onnx', 'lens.json'].map((name) =>
            stat(path.join(subDir, name))
              .then(({ mtimeMs, size }) => `${mtimeMs}:${size}`)
              .catch(() => 'missing'),
          ),
        );
        parts.push(`${subDir}:${subStats.join(',')}`);
      }
    } catch {
      // Malformed or minimal manifest in tests; main files still carry the signature.
    }
    return parts.join('|');
  } catch {
    return null;
  }
}

/** Closes a replaced lens. Calls that just received it get to start their frame first. */
function closeUnused({ engine }: CachedLens): void {
  engine.then((loaded) => setImmediate(() => loaded.close().catch(() => {}))).catch(() => {});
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
