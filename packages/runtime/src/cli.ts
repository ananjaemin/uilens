#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { UiLensEngine } from './engine.js';
import { compareToVlmScreenshot, formatCompactSummary, formatJson } from './format.js';

const USAGE = `Usage:
  uilens observe <imagePath> --lens <lensDir> [--format compact|json] [--threshold 0.35] [--threads 4] [--no-boxes]
  uilens bench <imagePath> --lens <lensDir> [--runs 50] [--warmup 5] [--threads 4]

Options:
  --format     compact (default) or json
  --threshold  minimum score, 0 to 1 (default: from lens.json)
  --threads    CPU threads (default: 4)
  --no-boxes   compact only: print click centers without bounding boxes
  --runs       measured runs (default: 50)
  --warmup     unmeasured runs first (default: 5)`;

class UsageError extends Error {}

async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseCliArgs(argv);
  if (values.help) {
    console.log(USAGE);
    return;
  }
  const [command, imagePath, ...extra] = positionals;
  if (command !== 'observe' && command !== 'bench') {
    throw new UsageError(command ? `Unknown command: ${command}` : 'Missing command');
  }
  if (!imagePath || extra.length > 0) throw new UsageError('Expected exactly one image path');
  if (!values.lens) throw new UsageError('Missing --lens <lensDir>');
  const format = values.format ?? 'compact';
  if (format !== 'compact' && format !== 'json') {
    throw new UsageError('--format must be compact or json');
  }
  const threshold = values.threshold === undefined ? undefined : Number(values.threshold);
  if (threshold !== undefined && !(threshold >= 0 && threshold <= 1)) {
    throw new UsageError('--threshold must be between 0 and 1');
  }
  const threads = parseCount('threads', values.threads, 4, 1);
  const runs = parseCount('runs', values.runs, 50, 1);
  const warmup = parseCount('warmup', values.warmup, 5, 0);

  const engine = await UiLensEngine.load(values.lens, { threads });
  try {
    if (command === 'bench') {
      await bench(engine, await readFile(imagePath), { runs, warmup, threads, threshold });
      return;
    }
    const observation = await engine.observe(imagePath, { threshold });
    console.log(
      format === 'json'
        ? formatJson(observation)
        : formatCompactSummary(observation, { boxes: !values['no-boxes'] }),
    );
  } finally {
    await engine.close();
  }
}

async function bench(
  engine: UiLensEngine,
  image: Buffer,
  opts: { runs: number; warmup: number; threads: number; threshold?: number },
): Promise<void> {
  const { threshold } = opts;
  for (let i = 0; i < opts.warmup; i++) await engine.observe(image, { threshold });
  const ortMs: number[] = [];
  const totalMs: number[] = [];
  let summary = '';
  for (let i = 0; i < opts.runs; i++) {
    const observation = await engine.observe(image, { threshold });
    ortMs.push(observation.ortLatencyMs);
    totalMs.push(observation.totalLatencyMs);
    summary = formatCompactSummary(observation);
  }
  const { tokens, vlmTokens, ratio } = compareToVlmScreenshot(summary);
  const { name, version } = engine.manifest;
  console.log(`lens: ${name}@${version}
runs: ${opts.runs} (warmup ${opts.warmup}, threads ${opts.threads})
ort_ms: median ${percentile(ortMs, 50)}, p95 ${percentile(ortMs, 95)}
e2e_ms: median ${percentile(totalMs, 50)}, p95 ${percentile(totalMs, 95)}
compact_tokens: ~${tokens} (${ratio.toFixed(1)}x fewer than a ~${vlmTokens}-token screenshot)`);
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
        runs: { type: 'string' },
        warmup: { type: 'string' },
        'no-boxes': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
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
