import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  UiLensEngine,
  compareToVlmScreenshot,
  formatCompactSummary,
  formatJson,
  type Execution,
} from '@uilens/runtime';
import { z } from 'zod';

type Engine = Pick<UiLensEngine, 'manifest' | 'observe' | 'close'>;

export interface UiLensServerOptions {
  /** Lens used when a call does not pass `lensDir`. */
  lensDir?: string;
  /** What runs the lenses, `cpu` (default) or `coreml`. See `EngineOptions.execution`. */
  execution?: Execution;
  /** Replaces lens loading, e.g. with a mock in tests. */
  loadEngine?: (lensDir: string) => Promise<Engine>;
}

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
  threshold: z.number().min(0).max(1).optional().describe('Minimum score. Default: from the lens.'),
  lensDir: z.string().min(1).optional().describe('Use this lens instead of the default one.'),
};

/** Creates the MCP server. Closing it also releases every loaded lens. */
export function createUiLensServer(options: UiLensServerOptions = {}): McpServer {
  const { execution } = options;
  const loadEngine =
    options.loadEngine ?? ((dir: string) => UiLensEngine.load(dir, { execution }));
  const engines = new Map<string, Promise<Engine>>();

  function getEngine(lensDir = options.lensDir): Promise<Engine> {
    if (!lensDir) {
      throw new Error('No lens configured. Pass lensDir, --lens <dir> or UILENS_LENS_DIR.');
    }
    const dir = path.resolve(lensDir);
    let engine = engines.get(dir);
    if (!engine) {
      engine = loadEngine(dir);
      engines.set(dir, engine);
      // Forget a failed load so a later call can retry it.
      engine.catch(() => engines.delete(dir));
    }
    return engine;
  }

  const server = new McpServer({ name: 'uilens', version: '0.1.0' });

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
    async ({ imagePath, imageBase64, format, boxes, threshold, lensDir }): Promise<CallToolResult> => {
      if ((imagePath === undefined) === (imageBase64 === undefined)) {
        throw new Error('Pass exactly one of imagePath or imageBase64.');
      }
      const image = imagePath ?? decodeBase64Image(imageBase64!);
      const engine = await getEngine(lensDir);
      const observation = await engine.observe(image, { threshold });
      const text =
        format === 'json'
          ? formatJson(observation)
          : formatCompactSummary(observation, { boxes });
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
      const loaded = await Promise.all(engines.values());
      const lenses = loaded.map(({ manifest }) => ({
        name: manifest.name,
        version: manifest.version,
        roles: manifest.roles,
        screenStates: manifest.screenStates,
        subLenses: manifest.subLenses,
      }));
      return { content: [{ type: 'text', text: JSON.stringify({ lenses }) }] };
    },
  );

  server.server.onclose = () => {
    for (const engine of engines.values()) {
      engine.then((loaded) => loaded.close()).catch(() => {});
    }
    engines.clear();
  };
  return server;
}

function decodeBase64Image(value: string): Buffer {
  return Buffer.from(value.replace(/^data:[^,]*,/, ''), 'base64');
}
