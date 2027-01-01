import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseManifest } from '../manifest.js';
import { selectTarget, targetFallbackReasons, type TargetQuery } from '../target.js';
import type { DetectedElement, ObserveOptions, TruncatedCandidate } from '../types.js';
import { TINY_LENS_MANIFEST, TINY_LENS_ONNX_BASE64 } from './tiny-lens.js';

const src = fileURLToPath(new URL('..', import.meta.url));

describe('cli', () => {
  let work: string;
  let build: string;
  let lens: string;
  let red: string;
  let blue: string;
  let broken: string;
  const missing = 'no-such-image.png';

  beforeAll(async () => {
    work = await mkdtemp(path.join(tmpdir(), 'uilens-cli-'));
    // The CLI runs as its own process, compiled from the current sources. It has to be inside the
    // package to find its dependencies.
    const modules = path.join(src, '..', 'node_modules');
    build = await mkdtemp(path.join(modules, '.cli-test-'));
    await writeFile(path.join(build, 'package.json'), '{"type":"module"}');
    for (const file of await readdir(src)) {
      if (!file.endsWith('.ts')) continue;
      const { outputText } = ts.transpileModule(await readFile(path.join(src, file), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      });
      await writeFile(path.join(build, file.replace(/\.ts$/, '.js')), outputText);
    }

    lens = path.join(work, 'lens');
    await mkdir(lens);
    await writeFile(path.join(lens, 'model.onnx'), Buffer.from(TINY_LENS_ONNX_BASE64, 'base64'));
    await writeFile(path.join(lens, 'lens.json'), JSON.stringify(TINY_LENS_MANIFEST));
    red = await image('red.png', { r: 255, g: 0, b: 0 });
    blue = await image('blue.png', { r: 0, g: 0, b: 255 });
    broken = path.join(work, 'broken.png');
    await writeFile(broken, (await readFile(red)).subarray(0, 60));
  });

  afterAll(async () => {
    for (const dir of [work, build]) if (dir) await rm(dir, { recursive: true, force: true });
  });

  async function image(name: string, background: { r: number; g: number; b: number }) {
    const file = path.join(work, name);
    await sharp({ create: { width: 64, height: 64, channels: 3, background } }).png().toFile(file);
    return file;
  }

  function start(args: string[], dir = build) {
    return spawn(process.execPath, [path.join(dir, 'cli.js'), ...args], { cwd: work });
  }

  async function run(args: string[], stdin = '', dir = build) {
    const child = start(args, dir);
    const out = { stdout: '', stderr: '' };
    child.stdout.on('data', (chunk) => (out.stdout += chunk));
    child.stderr.on('data', (chunk) => (out.stderr += chunk));
    child.stdin.on('error', () => {}); // Commands that do not read stdin may exit first.
    child.stdin.end(stdin);
    const [code] = await once(child, 'close');
    return { ...out, code: code as number };
  }

  const ndjson = (stdout: string) => {
    expect(stdout.endsWith('\n')).toBe(true);
    return stdout.slice(0, -1).split('\n').map((line) => JSON.parse(line));
  };
  /** Everything that does not depend on timing. */
  const detections = ({ elements, activeScreenStates, screenStateScores }: Record<string, unknown>) => ({
    elements,
    activeScreenStates,
    screenStateScores,
  });

  it('keeps the output of a single image', async () => {
    const [json, compact] = await Promise.all([
      run(['observe', red, '--lens', lens, '--format', 'json']),
      run(['observe', red, '--lens', lens, '--no-boxes']),
    ]);
    expect(json).toMatchObject({ code: 0, stderr: '' });
    const observation = JSON.parse(json.stdout);
    expect(json.stdout).toBe(`${JSON.stringify(observation, null, 2)}\n`);
    expect(Object.keys(observation)[0]).toBe('lens');
    expect(observation.elements[0].role).toBe('button');

    expect(compact).toMatchObject({ code: 0, stderr: '' });
    expect(compact.stdout).toMatch(/^lens: tiny@0\.0\.1\nlatency_ms: [\d.]+\nscreen: \[reddish/);
    expect(compact.stdout).toMatch(/\n {2}- e1 button \[disabled\] @\(\d+,\d+\) 1\.00\n/);
    expect(compact.stdout).not.toContain('\n\n');
  });

  it('keeps failing with one line for a single image', async () => {
    const { code, stdout, stderr } = await run(['observe', missing, '--lens', lens]);
    expect({ code, stdout }).toEqual({ code: 1, stdout: '' });
    expect(stderr).toBe(`uilens: ENOENT: no such file or directory, open '${missing}'\n`);
  });

  it('answers --help and usage errors without loading the engine', async () => {
    const light = path.join(build, 'light');
    await mkdir(light);
    for (const file of ['cli.js', 'format.js', 'package.json']) {
      await cp(path.join(build, file), path.join(light, file));
    }
    const help = await run(['--help'], '', light);
    expect(help).toMatchObject({ code: 0, stderr: '' });
    expect(help.stdout).toMatch(/^Usage:\n/);

    const invalid: [string[], string][] = [
      [[], 'Missing command'],
      [['look'], 'Unknown command: look'],
      [['observe', '--lens', lens], 'Expected at least one image path'],
      [['observe', '', '--lens', lens], 'Expected at least one image path'],
      [['observe', red], 'Missing --lens <lensDir>'],
      [['observe', red, '--lens', lens, '--format', 'xml'], '--format must be compact or json'],
      [['observe', red, '--lens', lens, '--batch'], '--batch reads image paths from stdin only'],
      [['bench', red, blue, '--lens', lens], 'Expected exactly one image path'],
      [['bench', '--batch', '--lens', lens], '--batch and --skip-identical only work with observe'],
      [['observe', '--batch', '--lens', lens, '--roi', '9,0,1,9'], '--roi must be x1,y1,x2,y2 with x1 < x2 and y1 < y2'],
      [['observe', red, '--lens', lens, '--threads', '0'], '--threads must be an integer of at least 1'],
    ];
    await Promise.all(
      invalid.map(async ([args, message]) => {
        const { code, stdout, stderr } = await run(args, '', light);
        expect({ code, stdout }).toEqual({ code: 2, stdout: '' });
        expect(stderr.startsWith(`uilens: ${message}\n\nUsage:\n`), stderr).toBe(true);
      }),
    );
    // Proves that the copy really has no engine.
    expect((await run(['observe', red, '--lens', lens], '', light)).code).toBe(1);
  });

  it('gives several images and --batch the detections of single runs', async () => {
    const json = ['--lens', lens, '--format', 'json'];
    const [several, batch, ...single] = await Promise.all([
      run(['observe', red, blue, ...json]),
      run(['observe', '--batch', ...json], `${red}\r\n\n   \n${blue}`),
      run(['observe', red, ...json]),
      run(['observe', blue, ...json]),
    ]);
    const expected = single.map(({ stdout }) => detections(JSON.parse(stdout)));
    for (const { code, stderr, stdout } of [several, batch]) {
      expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
      const lines = ndjson(stdout);
      expect(lines.map(({ imagePath }) => imagePath)).toEqual([red, blue]);
      expect(lines.map(detections)).toEqual(expected);
    }
  });

  it('applies --roi and --target-role to every image', async () => {
    const spots = path.join(work, 'spots.png');
    const spot = await sharp(red).resize(4, 4).png().toBuffer();
    await sharp({ create: { width: 640, height: 320, channels: 3, background: '#000' } })
      .composite([{ input: spot, left: 200, top: 100 }, { input: spot, left: 400, top: 200 }])
      .png()
      .toFile(spots);
    const roi = ['--roi', '160,80,320,160'];
    const args = ['--lens', lens, '--target-role', 'button', ...roi];
    const empty = path.join(work, 'empty.png');
    await sharp(blue).resize(640, 320).png().toFile(empty);
    const [json, compact, single, bench] = await Promise.all([
      run(['observe', '--batch', ...args, '--format', 'json'], `${spots}\n${empty}`),
      run(['observe', spots, empty, ...args]),
      run(['observe', spots, ...args, '--format', 'json']),
      run(['bench', spots, '--lens', lens, ...roi, '--runs', '1', '--warmup', '0']),
    ]);
    const [first, second] = ndjson(json.stdout);
    expect(first.targetSelection).toMatchObject({ confident: true, element: { center: [202, 102] } });
    expect(second.targetSelection).toEqual({ element: null, confident: false, reason: 'missing_role:button' });
    expect(first.targetSelection).toEqual(JSON.parse(single.stdout).targetSelection);

    const blocks = compact.stdout.split('\n\n');
    expect(blocks[0]).toMatch(/\ntarget: e1 button @\(202,102\) \d\.\d\d$/);
    expect(blocks[1]).toMatch(/\ntarget: none \(missing_role:button\)$/);
    expect([json, compact, single, bench].map(({ code }) => code)).toEqual([0, 0, 0, 0]);
  });

  it('reports a failed image in its place and goes on', async () => {
    const paths = [red, missing, broken, blue];
    const [json, compact] = await Promise.all([
      run(['observe', '--batch', '--lens', lens, '--format', 'json'], paths.join('\n')),
      run(['observe', ...paths, '--lens', lens]),
    ]);
    const lines = ndjson(json.stdout);
    expect(lines.map(({ imagePath }) => imagePath)).toEqual(paths);
    expect(lines.map((line) => 'error' in line)).toEqual([false, true, true, false]);
    expect(lines[1].error).toMatch(/^ENOENT/);

    const blocks = compact.stdout.split('\n\n');
    expect(blocks.pop()).toBe('');
    expect(blocks.map((block) => block.split('\n')[0])).toEqual(paths.map((p) => `image: ${p}`));
    expect(blocks[0].split('\n')[1]).toBe('lens: tiny@0.0.1');
    expect(blocks[1].split('\n')[1]).toMatch(/^error: ENOENT/);

    for (const { code, stderr } of [json, compact]) {
      expect(code).toBe(1);
      expect(stderr).toContain(`uilens: ${missing}: ENOENT`);
      expect(stderr).toContain(`uilens: ${broken}: `);
    }
  });

  it('reuses results of identical images only with --skip-identical', async () => {
    const args = ['observe', red, red, blue, red, '--lens', lens, '--format', 'json'];
    const [on, off] = await Promise.all([run([...args, '--skip-identical']), run(args)]);
    const [first, second, third, fourth] = ndjson(on.stdout);
    expect([first, second, third, fourth].map((o) => o.frameSkipped ?? false)).toEqual([
      false,
      true,
      false,
      true,
    ]);
    expect(detections(second)).toEqual(detections(first));
    expect(ndjson(off.stdout).some((o) => 'frameSkipped' in o)).toBe(false);
  });

  it('succeeds without output when stdin is empty', async () => {
    expect(await run(['observe', '--batch', '--lens', lens])).toEqual({
      code: 0,
      stdout: '',
      stderr: '',
    });
  });

  it('answers each line before the next arrives, and stops when stdout closes', async () => {
    const child = start(['observe', '--batch', '--lens', lens, '--format', 'json']);
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.stdin.on('error', () => {});
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    for (const file of [red, blue]) {
      child.stdin.write(`${file}\n`);
      expect(JSON.parse((await lines.next()).value).imagePath).toBe(file);
    }
    child.stdout.destroy();
    // stdin stays open, so only the broken stdout can end the process.
    const exited = once(child, 'exit');
    child.stdin.write(`${red}\n${red}\n`);
    expect(await exited).toEqual([0, null]);
    expect(stderr).toBe('');
  });
});

/** Repeatable pseudorandom numbers in [0, 1). */
function mulberry32(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

describe('target checks match their plain definition', () => {
  // Slow but obvious: every requirement scans all elements.
  function plainReasons(elements: DetectedElement[], opts: ObserveOptions, cutOff: TruncatedCandidate[]): string[] {
    const minScore = opts.minTargetScore ?? opts.fallbackThreshold ?? 0.5;
    const confident = elements.filter((el) => el.score >= minScore);
    const count = (role: string) => confident.filter((el) => el.role === role).length;
    return [
      ...new Set([
        ...(opts.requiredRoles ?? []).filter((r) => count(r) === 0).map((r) => `missing_role:${r}`),
        ...(opts.requiredStates ?? [])
          .filter((s) => !confident.some((el) => el.states.includes(s)))
          .map((s) => `missing_state:${s}`),
        ...(opts.uniqueRoles ?? []).flatMap((r) => {
          if (count(r) > 1) return [`ambiguous_role:${r}`];
          return cutOff.some((el) => el.role === r && el.score >= minScore) ? [`truncated_role:${r}`] : [];
        }),
      ]),
    ];
  }

  function plainSelect(elements: DetectedElement[], query: TargetQuery, cutOff: TruncatedCandidate[]) {
    const { role, state, minScore = 0.5, allowMultiple = false, rejectAmbiguousRivals = false } = query;
    if (role === undefined && state === undefined) return 'no_criteria';
    const matchesRole = (el: TruncatedCandidate) => role === undefined || el.role === role;
    const hasRole = (el: TruncatedCandidate) => el.score >= minScore && matchesRole(el);
    const hasState = (el: TruncatedCandidate) => state === undefined || el.states.includes(state);
    const withRole = elements.filter(hasRole);
    if (role !== undefined && withRole.length === 0) return `missing_role:${role}`;
    const matches = withRole.filter(hasState);
    if (matches.length === 0) return `missing_state:${state}`;
    const subject = role === undefined ? `state:${state}` : `role:${role}`;
    if (!allowMultiple) {
      const rivals = rejectAmbiguousRivals
        ? elements.filter((el) => matchesRole(el) && hasState(el))
        : matches;
      if (rivals.length > 1) return `ambiguous_${subject}`;
      if (cutOff.some((el) => (rejectAmbiguousRivals ? matchesRole(el) : hasRole(el)) && hasState(el))) {
        return `truncated_${subject}`;
      }
    }
    return matches.reduce((best, el) => (el.score > best.score ? el : best));
  }

  it('on random screens', () => {
    const random = mulberry32(8);
    const below = (n: number) => Math.floor(random() * n);
    const list = (prefix: string, max: number) =>
      Array.from({ length: below(max) }, () => `${prefix}${below(6)}`);
    const maybe = <T>(value: T) => (random() < 0.3 ? undefined : value);
    // Few distinct scores, so ties and scores exactly at the minimum are common.
    const score = () => (random() < 0.02 ? NaN : below(11) / 10);
    const seen = new Set<string>();

    for (let round = 0; round < 5000; round++) {
      const elements = Array.from({ length: below(12) }, (_, i): DetectedElement => ({
        id: `e${i + 1}`,
        role: `r${below(6)}`,
        states: list('s', 3),
        bbox: [0, 0, 1, 1],
        center: [0, 0],
        score: score(),
      }));
      const truncated = Array.from({ length: below(3) }, (): TruncatedCandidate => ({
        role: `r${below(6)}`,
        states: list('s', 3),
        score: score(),
      }));
      const opts: ObserveOptions = {
        requiredRoles: maybe(list('r', 5)),
        requiredStates: maybe(list('s', 5)),
        uniqueRoles: maybe(list('r', 5)),
        minTargetScore: maybe(score()),
        fallbackThreshold: maybe(score()),
      };
      expect(targetFallbackReasons(elements, opts)).toEqual(plainReasons(elements, opts, []));
      expect(targetFallbackReasons(elements, opts, truncated)).toEqual(plainReasons(elements, opts, truncated));

      const query: TargetQuery = {
        role: maybe(`r${below(6)}`),
        state: maybe(`s${below(6)}`),
        minScore: maybe(score()),
        allowMultiple: maybe(random() < 0.5),
        rejectAmbiguousRivals: maybe(random() < 0.5),
      };
      const selection = selectTarget({ elements, truncated }, query);
      const expected = plainSelect(elements, query, truncated);
      expect(selection.reason ?? selection.element).toBe(expected);
      expect(selection.confident).toBe(typeof expected !== 'string');
      seen.add(typeof expected === 'string' ? expected.split(':')[0] : 'selected');
    }
    expect([...seen].sort()).toEqual([
      'ambiguous_role',
      'ambiguous_state',
      'missing_role',
      'missing_state',
      'no_criteria',
      'selected',
      'truncated_role',
      'truncated_state',
    ]);
  });
});

describe('parseManifest with many sub-lenses', () => {
  const names = Array.from({ length: 5000 }, (_, i) => `state_${i}`);
  const large = {
    ...TINY_LENS_MANIFEST,
    screenStates: names,
    subLenses: names.map((triggerScreenState) => ({ triggerScreenState, lensDir: '../sub' })),
  };

  it('accepts a trigger for every screen state', () => {
    expect(parseManifest(large).subLenses).toEqual(large.subLenses);
  });

  it.each([
    [{ triggerScreenState: 'typo', lensDir: '../sub' }, 'trigger "typo" is not one of "screenStates"'],
    [{ lensDir: '../sub' }, 'trigger "undefined" is not one of "screenStates"'],
    [{ triggerScreenState: 'state_1' }, 'every sub-lens needs a "lensDir"'],
    [null, 'every sub-lens needs a "lensDir"'],
    [{ triggerScreenState: 'state_1', lensDir: 'x', roiMinSize: [0, 1] }, '"roiMinSize" must be'],
  ])('rejects %j after them', (rule, message) => {
    expect(() => parseManifest({ ...large, subLenses: [...large.subLenses, rule] })).toThrow(message);
  });
});
