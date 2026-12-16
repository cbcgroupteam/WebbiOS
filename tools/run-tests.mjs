#!/usr/bin/env node
/**
 * Cross-platform test runner wrapper for WebbiOS Core packages.
 *
 * Recursively collects `*.test.ts` and `*.test.mjs` files under the target
 * directory and executes them with `node --test` and the repository's
 * TypeScript resolution hook (`tools/ts-test-loader.mjs`).
 *
 * Usage: `node ../../tools/run-tests.mjs <dir>`
 */
import { spawnSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const loaderUrl = pathToFileURL(resolve(__dirname, 'ts-test-loader.mjs')).href;
const targetDir = resolve(process.cwd(), process.argv[2] ?? 'src');

function collectTests(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist') continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      collectTests(full, out);
    } else if (entry.endsWith('.test.ts') || entry.endsWith('.test.mjs')) {
      out.push(full);
    }
  }
  return out;
}

const files = collectTests(targetDir).sort();
if (files.length === 0) {
  console.error(`No test files found under ${targetDir}`);
  process.exit(1);
}

const repoRoot = resolve(__dirname, '..');
const result = spawnSync(
  process.execPath,
  ['--import', loaderUrl, '--test', '--test-concurrency=2', ...files],
  {
    stdio: 'inherit',
    cwd: repoRoot,
  },
);

process.exit(result.status ?? 1);
