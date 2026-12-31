#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { createUiLensServer } from './server.js';
import { createStdioTransport } from './stdio.js';

const USAGE = `Usage: uilens-mcp [--lens <lensDir>] [--execution cpu|coreml]
       (or set UILENS_LENS_DIR and UILENS_EXECUTION)`;

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      lens: { type: 'string' },
      execution: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  const execution = values.execution ?? (process.env.UILENS_EXECUTION || 'cpu');
  if (execution !== 'cpu' && execution !== 'coreml') {
    throw new Error('--execution (or UILENS_EXECUTION) must be cpu or coreml');
  }
  const server = createUiLensServer({
    lensDir: values.lens ?? process.env.UILENS_LENS_DIR,
    execution,
  });
  if (execution === 'coreml') {
    // CoreML's temporary models are deleted on exit, which dying from a signal would skip.
    for (const [signal, code] of [['SIGHUP', 129], ['SIGINT', 130], ['SIGTERM', 143]] as const) {
      process.once(signal, () => process.exit(code));
    }
  }
  await server.connect(createStdioTransport(process.stdin, process.stdout));
}

// While the server runs, stdout carries the MCP protocol, so errors go to stderr.
try {
  await main();
} catch (error) {
  console.error(`uilens-mcp: ${(error as Error).message}\n${USAGE}`);
  process.exitCode = 1;
}
