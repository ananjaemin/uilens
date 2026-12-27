#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createUiLensServer } from './server.js';

// stdout carries the MCP protocol, so messages for people go to stderr.
try {
  const { values } = parseArgs({ options: { lens: { type: 'string' } } });
  const server = createUiLensServer({ lensDir: values.lens ?? process.env.UILENS_LENS_DIR });
  await server.connect(new StdioServerTransport());
} catch (error) {
  console.error(`uilens-mcp: ${(error as Error).message}`);
  console.error('Usage: uilens-mcp [--lens <lensDir>]   (or set UILENS_LENS_DIR)');
  process.exitCode = 1;
}
