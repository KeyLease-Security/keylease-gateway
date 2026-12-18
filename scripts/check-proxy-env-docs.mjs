#!/usr/bin/env node
/**
 * Checks that every `KEYLEASE_*` variable in the proxy `ProxyEnv` interface is
 * documented in the README proxy configuration table, and that the table does
 * not document variables the proxy does not read.
 */
import { readFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Repository-relative path to the proxy configuration source. */
export const PROXY_SOURCE_PATH = 'packages/proxy/src/index.ts';
/** Repository-relative path to the README that holds the proxy table. */
export const README_PATH = 'README.md';

/**
 * Internal-only `KEYLEASE_*` variables that are intentionally absent from the
 * README proxy table. Add an entry as `['KEYLEASE_NAME', 'reason']` and keep a
 * comment that explains why the name must stay undocumented.
 */
export const IGNORED_PROXY_ENV_VARS = new Map([
  // Add internal-only variables here, for example:
  // ['KEYLEASE_INTERNAL_ONLY', 'used only by the test harness'],
]);

const PROXY_ENV_KEY = /^\s*(KEYLEASE_[A-Z0-9_]+)\??\s*:/gm;
const KEYLEASE_NAME = /KEYLEASE_[A-Z0-9_]+/g;

/** Extracts the `KEYLEASE_*` property names from the `ProxyEnv` interface. */
export function extractProxyEnvKeys(source) {
  const block = /export\s+interface\s+ProxyEnv\s*\{([\s\S]*?)\n\}/.exec(source);
  if (block === null) {
    throw new Error('Could not find `export interface ProxyEnv` in the proxy source.');
  }
  const keys = new Set();
  for (const match of block[1].matchAll(PROXY_ENV_KEY)) {
    keys.add(match[1]);
  }
  return keys;
}

/** Extracts `KEYLEASE_*` names from the README proxy configuration table. */
export function extractReadmeEnvKeys(markdown) {
  const lines = markdown.split(/\r?\n/);
  const headingIndex = lines.findIndex((line) => /^##\s+Proxy configuration\s*$/.test(line));
  if (headingIndex === -1) {
    throw new Error('Could not find the `## Proxy configuration` section in the README.');
  }

  let endIndex = lines.findIndex(
    (line, index) => index > headingIndex && /^#{2,3}\s+/.test(line),
  );
  if (endIndex === -1) endIndex = lines.length;

  const keys = new Set();
  for (const line of lines.slice(headingIndex + 1, endIndex)) {
    if (!/^\s*\|/.test(line)) continue;
    const firstCell = line.split('|')[1] ?? '';
    for (const match of firstCell.matchAll(KEYLEASE_NAME)) {
      keys.add(match[0]);
    }
  }
  return keys;
}

function normaliseIgnored(ignored) {
  if (ignored instanceof Map) return new Set(ignored.keys());
  return new Set(ignored ?? []);
}

/** Compares source keys and README keys, excluding documented ignore entries. */
export function compareProxyEnvKeys({
  sourceKeys,
  readmeKeys,
  ignored = IGNORED_PROXY_ENV_VARS,
}) {
  const ignoredKeys = normaliseIgnored(ignored);
  const missing = [...sourceKeys]
    .filter((key) => !readmeKeys.has(key) && !ignoredKeys.has(key))
    .sort();
  const extra = [...readmeKeys].filter((key) => !sourceKeys.has(key)).sort();
  return { missing, extra };
}

/** Formats a human-readable report for the comparison result. */
export function formatReport({ missing, extra }) {
  if (missing.length === 0 && extra.length === 0) {
    return 'Proxy environment documentation matches ProxyEnv.';
  }

  const lines = ['Proxy environment documentation is out of sync.'];
  if (missing.length > 0) {
    lines.push('Missing from README.md (defined in ProxyEnv but not documented):');
    for (const key of missing) lines.push(`  - ${key}`);
  }
  if (extra.length > 0) {
    lines.push('Extra in README.md (documented but not defined in ProxyEnv):');
    for (const key of extra) lines.push(`  - ${key}`);
  }
  lines.push(
    'Update README.md or packages/proxy/src/index.ts, or add an internal-only variable to IGNORED_PROXY_ENV_VARS with a comment.',
  );
  return lines.join('\n');
}

/** Reads both files under `rootDir` and returns the comparison result. */
export async function checkProxyEnvDocs({
  rootDir = process.cwd(),
  ignored = IGNORED_PROXY_ENV_VARS,
} = {}) {
  const [source, readme] = await Promise.all([
    readFile(resolve(rootDir, PROXY_SOURCE_PATH), 'utf8'),
    readFile(resolve(rootDir, README_PATH), 'utf8'),
  ]);
  const sourceKeys = extractProxyEnvKeys(source);
  const readmeKeys = extractReadmeEnvKeys(readme);
  return compareProxyEnvKeys({ sourceKeys, readmeKeys, ignored });
}

async function main() {
  const rootDir = process.cwd();
  const result = await checkProxyEnvDocs({ rootDir });
  if (result.missing.length > 0 || result.extra.length > 0) {
    console.error(formatReport(result));
    process.exitCode = 1;
    return;
  }
  console.log(formatReport(result));
  console.log(`Source: ${relative(rootDir, resolve(rootDir, PROXY_SOURCE_PATH))}`);
  console.log(`Table:  ${relative(rootDir, resolve(rootDir, README_PATH))}`);
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (import.meta.url === invokedPath) {
  main().catch((error) => {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
