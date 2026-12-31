#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
// Types only: loading the engine pulls in ONNX Runtime and sharp, which `main` does once it needs them.
import type { UiLensEngine } from './engine.js';
import { compareToVlmScreenshot, formatCompactSummary, formatJson } from './format.js';
import type { TargetSelection } from './target.js';
import type { BBox, ObserveOptions, ScreenObservation } from './types.js';

const USAGE = `Usage:
  uilens observe <imagePath> --lens <lensDir> [--format compact|json] [--threshold 0.35] [--threads 4] [--execution cpu|coreml] [--roi x1,y1,x2,y2] [--target-role <role>] [--no-boxes]
  uilens observe <imagePath> <imagePath>... --lens <lensDir> [--skip-identical] [same options]
  uilens observe --batch --lens <lensDir> [--skip-identical] [same options] < imagePaths.txt
  uilens bench <imagePath> --lens <lensDir> [--runs 50] [--warmup 5] [--threshold 0.35] [--threads 4] [--execution cpu|coreml] [--roi x1,y1,x2,y2]

Options:
  --format       compact (default) or json
  --threshold    minimum score, 0 to 1 (default: from lens.json)
  --threads      CPU threads (default: 4)
  --execution    cpu (default) or coreml. CoreML needs Apple Silicon and about 0.5 s to start, so it
                 pays off in bench or a long-lived process, not for one image
  --roi          look only at this part of the image, in image pixels
  --target-role  observe only: also print the one element with this role, or why there is none
  --batch        observe the image paths on stdin, one per line, as they arrive. Blank lines are skipped
  --skip-identical
                 reuse the result of a recent image with exactly the same bytes (default: off)
  --no-boxes     compact only: print click centers without bounding boxes
  --runs         measured runs (default: 50)
  --warmup       unmeasured runs first (default: 5)
  -h, --help     show this help

Several images or --batch load the lens once and write one result per image, in order:
  json         one line per image: {"imagePath": ..., <observation>} or {"imagePath": ..., "error": ...}
  compact      "image: <path>", then the summary or "error: ...", then a blank line
An image that fails does not stop the rest, but the exit code is then 1.`;

class UsageError extends Error {}

async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseCliArgs(argv);
  if (values.help) {
    console.log(USAGE);
    return;
  }
  const [command, ...imagePaths] = positionals;
  if (command !== 'observe' && command !== 'bench') {
    throw new UsageError(command ? `Unknown command: ${command}` : 'Missing command');
  }
  const { batch = false, 'skip-identical': skipIdentical = false } = values;
  if (command === 'bench') {
    if (batch || skipIdentical) {
      throw new UsageError('--batch and --skip-identical only work with observe');
    }
    if (imagePaths.length !== 1 || !imagePaths[0]) {
      throw new UsageError('Expected exactly one image path');
    }
  } else if (batch) {
    if (imagePaths.length > 0) throw new UsageError('--batch reads image paths from stdin only');
  } else if (imagePaths.length === 0 || imagePaths.includes('')) {
    throw new UsageError('Expected at least one image path');
  }
  if (!values.lens) throw new UsageError('Missing --lens <lensDir>');
  const format = values.format ?? 'compact';
  if (format !== 'compact' && format !== 'json') {
    throw new UsageError('--format must be compact or json');
  }
  const threshold = values.threshold === undefined ? undefined : Number(values.threshold);
  if (threshold !== undefined && !(threshold >= 0 && threshold <= 1)) {
    throw new UsageError('--threshold must be between 0 and 1');
  }
  const observeOptions: ObserveOptions = { threshold, roi: parseRoi(values.roi) };
  const threads = parseCount('threads', values.threads, 4, 1);
  const runs = parseCount('runs', values.runs, 50, 1);
  const warmup = parseCount('warmup', values.warmup, 5, 0);

  const execution = values.execution ?? 'cpu';
  if (execution !== 'cpu' && execution !== 'coreml') {
    throw new UsageError('--execution must be cpu or coreml');
  }

  if (execution === 'coreml') {
    // CoreML's temporary models are deleted on exit, which dying from a signal would skip.
    for (const [signal, code] of [['SIGHUP', 129], ['SIGINT', 130], ['SIGTERM', 143]] as const) {
      process.once(signal, () => process.exit(code));
    }
  }

  const { UiLensEngine } = await import('./engine.js');
  const { selectTarget } = await import('./target.js');
  const engine = await UiLensEngine.load(values.lens, { threads, execution, skipIdentical });
  try {
    if (command === 'bench') {
      await bench(engine, await readFile(imagePaths[0]), { runs, warmup, threads, observeOptions });
      return;
    }
    const role = values['target-role'];
    const print = (observation: ScreenObservation): string => {
      const targetSelection = role === undefined ? undefined : selectTarget(observation, { role });
      if (format === 'json') {
        // Same shape as the MCP server's JSON.
        return formatJson(Object.assign(observation, targetSelection && { targetSelection }));
      }
      const summary = formatCompactSummary(observation, { boxes: !values['no-boxes'] });
      return targetSelection ? `${summary}\n${formatTarget(targetSelection)}` : summary;
    };
    if (batch || imagePaths.length > 1) {
      const paths = batch ? stdinLines() : imagePaths;
      const allRead = await observeEach(engine, paths, { format, print, observeOptions });
      if (!allRead) process.exitCode = 1;
      return;
    }
    const observation = await engine.observe(imagePaths[0], observeOptions);
    for (const warning of coreMlFallbacks(observation)) console.error(warning);
    console.log(print(observation));
  } finally {
    await engine.close();
  }
}

/**
 * Writes one result per image as soon as it is ready. Returns false when an image failed. Stops
 * early, without an error, when nothing reads stdout any more, as with `| head`.
 */
async function observeEach(
  engine: UiLensEngine,
  imagePaths: Iterable<string> | AsyncIterable<string>,
  opts: {
    format: 'compact' | 'json';
    /** The observation in that format. */
    print: (observation: ScreenObservation) => string;
    observeOptions: ObserveOptions;
  },
): Promise<boolean> {
  const { format, print, observeOptions } = opts;
  const warned = new Set<string>();
  let allRead = true;
  // `write` below reports the same error. Without a listener it would also crash the process.
  process.stdout.on('error', () => {});
  for await (const imagePath of imagePaths) {
    let text: string;
    try {
      const observation = await engine.observe(imagePath, observeOptions);
      for (const warning of coreMlFallbacks(observation)) {
        if (!warned.has(warning)) console.error(warning);
        warned.add(warning);
      }
      text =
        format === 'json'
          ? JSON.stringify({ imagePath, ...JSON.parse(print(observation)) })
          : `image: ${imagePath}\n${print(observation)}`;
    } catch (cause) {
      allRead = false;
      const error = cause instanceof Error ? cause.message.trim() : String(cause);
      console.error(`uilens: ${imagePath}: ${error}`);
      text =
        format === 'json'
          ? JSON.stringify({ imagePath, error })
          : `image: ${imagePath}\nerror: ${error}`;
    }
    // A blank line ends a compact result, so the result itself, e.g. a long error, must have none.
    text = format === 'json' ? `${text}\n` : `${text.replace(/\n\s*\n/g, '\n')}\n\n`;
    try {
      await write(text);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPIPE') break;
      throw error;
    }
  }
  return allRead;
}

async function* stdinLines(): AsyncGenerator<string> {
  const { stdin } = process;
  try {
    for await (const line of createInterface({ input: stdin, crlfDelay: Infinity })) {
      if (line.trim()) yield line;
    }
  } finally {
    // After a broken stdout, an open stdin would keep the process alive.
    stdin.destroy();
  }
}

/** Resolves once the text has left this process, so a slow reader slows us down. */
function write(text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(text, (error) => (error ? reject(error) : resolve()));
  });
}

async function bench(
  engine: UiLensEngine,
  image: Buffer,
  opts: { runs: number; warmup: number; threads: number; observeOptions: ObserveOptions },
): Promise<void> {
  const { observeOptions } = opts;
  for (let i = 0; i < opts.warmup; i++) await engine.observe(image, observeOptions);
  const ortMs: number[] = [];
  const totalMs: number[] = [];
  let summary = '';
  const executions = new Set<string>();
  const warnings = new Set<string>();
  for (let i = 0; i < opts.runs; i++) {
    const observation = await engine.observe(image, observeOptions);
    ortMs.push(observation.ortLatencyMs);
    totalMs.push(observation.totalLatencyMs);
    summary = formatCompactSummary(observation);
    executions.add(observation.execution!);
    if (observation.subLensResult) executions.add(observation.subLensResult.execution!);
    for (const warning of coreMlFallbacks(observation)) warnings.add(warning);
  }
  for (const warning of warnings) console.error(warning);
  const { tokens, vlmTokens, ratio } = compareToVlmScreenshot(summary);
  const { name, version } = engine.manifest;
  console.log(`lens: ${name}@${version}
runs: ${opts.runs} (warmup ${opts.warmup}, threads ${opts.threads})
execution: ${[...executions].join(', ')}
ort_ms: median ${percentile(ortMs, 50)}, p95 ${percentile(ortMs, 95)}
e2e_ms: median ${percentile(totalMs, 50)}, p95 ${percentile(totalMs, 95)}
compact_tokens: ~${tokens} (${ratio.toFixed(1)}x fewer than a ~${vlmTokens}-token screenshot)`);
}

/** Warnings for stderr, so stdout stays the same whatever ran the model. */
function coreMlFallbacks(observation: ScreenObservation): string[] {
  return [observation, observation.subLensResult].flatMap((obs) =>
    obs?.coremlError === undefined
      ? []
      : [`uilens: ${obs.lens.name} ran on the CPU, not CoreML: ${obs.coremlError}`],
  );
}

function parseCliArgs(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        lens: { type: 'string' },
        format: { type: 'string' },
        threshold: { type: 'string' },
        threads: { type: 'string' },
        execution: { type: 'string' },
        roi: { type: 'string' },
        'target-role': { type: 'string' },
        runs: { type: 'string' },
        warmup: { type: 'string' },
        'no-boxes': { type: 'boolean' },
        batch: { type: 'boolean' },
        'skip-identical': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

function parseRoi(value: string | undefined): BBox | undefined {
  if (value === undefined) return undefined;
  const roi = value.split(',').map((part) => (part.trim() ? Number(part) : NaN));
  if (roi.length !== 4 || !roi.every(Number.isFinite) || roi[0] >= roi[2] || roi[1] >= roi[3]) {
    throw new UsageError('--roi must be x1,y1,x2,y2 with x1 < x2 and y1 < y2');
  }
  return roi as BBox;
}

function formatTarget({ element, reason }: TargetSelection): string {
  if (!element) return `target: none (${reason})`;
  const { id, role, center, score } = element;
  return `target: ${id} ${role} @(${center.map(Math.round).join(',')}) ${score.toFixed(2)}`;
}

function parseCount(name: string, value: string | undefined, fallback: number, min: number) {
  const count = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(count) || count < min) {
    throw new UsageError(`--${name} must be an integer of at least ${min}`);
  }
  return count;
}

/** Nearest-rank percentile, in ms with one decimal. */
function percentile(values: number[], p: number): string {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil((p / 100) * sorted.length) - 1].toFixed(1);
}

main(process.argv.slice(2)).catch((error: Error) => {
  console.error(`uilens: ${error.message}`);
  if (error instanceof UsageError) console.error(`\n${USAGE}`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
});
