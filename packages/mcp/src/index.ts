#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createUiLensServer } from './server.js';

// stdout carries the MCP protocol, so messages for people go to stderr.
try {
  const { values } = parseArgs({
    options: { lens: { type: 'string' }, execution: { type: 'string' } },
  });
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
  await server.connect(new StdioServerTransport());
} catch (error) {
  console.error(`uilens-mcp: ${(error as Error).message}`);
  console.error(
    'Usage: uilens-mcp [--lens <lensDir>] [--execution cpu|coreml]\n' +
      '       (or set UILENS_LENS_DIR and UILENS_EXECUTION)',
  );
  process.exitCode = 1;
}
