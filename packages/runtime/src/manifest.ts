import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { LensManifest } from './types.js';

const DEFAULTS = {
  maxSide: 640,
  inputStride: 32,
  outputStride: 4,
  defaultThreshold: 0.35,
  screenStateThreshold: 0.5,
  elemStateThreshold: 0.5,
  suppressOccluded: true,
  subLenses: [],
};

export async function readManifest(lensDir: string): Promise<LensManifest> {
  const file = path.join(lensDir, 'lens.json');
  const text = await readFile(file, 'utf8');
  let json: unknown;
  try {
    // Some Windows editors save a byte order mark, which JSON.parse rejects.
    json = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    const { message } = error as Error;
    throw new Error(`Invalid lens manifest ${file}: not valid JSON (${message})`, { cause: error });
  }
  return parseManifest(json, file);
}

/** Checks the fields the runtime relies on and fills in the documented defaults. */
export function parseManifest(json: unknown, source = 'lens.json'): LensManifest {
  const fail = (message: string): never => {
    throw new Error(`Invalid lens manifest ${source}: ${message}`);
  };
  if (typeof json !== 'object' || json === null) return fail('expected a JSON object');
  const manifest = { ...DEFAULTS, ...(json as LensManifest) };

  if (manifest.schemaVersion !== 1) {
    fail(`unsupported schemaVersion ${JSON.stringify(manifest.schemaVersion)}, expected 1`);
  }
  for (const key of ['name', 'version'] as const) {
    if (typeof manifest[key] !== 'string' || !manifest[key]) fail(`"${key}" must be a string`);
  }
  for (const key of ['roles', 'elemStates', 'screenStates'] as const) {
    const names: unknown = manifest[key];
    if (!Array.isArray(names) || !names.every((name) => typeof name === 'string')) {
      return fail(`"${key}" must be an array of strings`);
    }
    // Results are keyed by name, so two channels with one name could not be told apart.
    const seen = new Set<string>();
    for (const name of names) {
      if (seen.has(name)) fail(`"${key}" must be unique, got ${JSON.stringify(name)} twice`);
      seen.add(name);
    }
  }
  if (manifest.roles.length === 0) fail('"roles" must not be empty');
  for (const key of ['maxSide', 'inputStride', 'outputStride'] as const) {
    if (!Number.isInteger(manifest[key]) || manifest[key] <= 0) {
      fail(`"${key}" must be a positive integer`);
    }
  }
  for (const key of ['defaultThreshold', 'screenStateThreshold', 'elemStateThreshold'] as const) {
    if (!(manifest[key] >= 0 && manifest[key] <= 1)) fail(`"${key}" must be between 0 and 1`);
  }
  if (typeof manifest.suppressOccluded !== 'boolean') fail('"suppressOccluded" must be a boolean');
  if (!Array.isArray(manifest.subLenses)) fail('"subLenses" must be an array');
  const screenStates = new Set(manifest.screenStates);
  for (const rule of manifest.subLenses) {
    if (typeof rule?.lensDir !== 'string') fail('every sub-lens needs a "lensDir"');
    if (!screenStates.has(rule.triggerScreenState)) {
      fail(`sub-lens trigger "${rule.triggerScreenState}" is not one of "screenStates"`);
    }
    if (rule.roiMinSize !== undefined && !isSize(rule.roiMinSize)) {
      fail('sub-lens "roiMinSize" must be two positive integers');
    }
  }
  if (manifest.quantization !== undefined && !isQuantization(manifest.quantization)) {
    fail('"quantization" must be a string or { mode, level?, calibrationFrames? }');
  }
  return manifest;
}

function isQuantization(value: unknown): value is LensManifest['quantization'] {
  if (typeof value === 'string') return true;
  if (typeof value !== 'object' || value === null) return false;
  const { mode, level, calibrationFrames: frames } = value as Record<string, unknown>;
  return (
    typeof mode === 'string' &&
    (level === undefined || typeof level === 'string') &&
    (frames === undefined || (Number.isInteger(frames) && (frames as number) >= 0))
  );
}

/** Whether `value` is a `[width, height]` in whole pixels. */
export function isSize(value: unknown): value is [width: number, height: number] {
  return (
    Array.isArray(value) && value.length === 2 && value.every((v) => Number.isInteger(v) && v > 0)
  );
}
