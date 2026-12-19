import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

import {
  COVERAGE_MARKER,
  aggregateByPackage,
  findStickyComment,
  generateCoverageComment,
  parseVitestCoverageSummary,
  readCoverageSummaries,
} from './coverage-comment.mjs';

function writeSummary(directory, summary) {
  mkdirSync(directory, { recursive: true });
  const file = join(directory, 'coverage-summary.json');
  writeFileSync(file, JSON.stringify(summary));
  return file;
}

it('parses Vitest summaries and aggregates multiple packages', () => {
  const root = mkdtempSync(join(tmpdir(), 'keylease-coverage-'));
  try {
    const cli = writeSummary(join(root, 'packages/cli/coverage'), {
      'packages/cli/src/a.ts': { lines: { covered: 8, total: 10 }, branches: { covered: 3, total: 4 } },
      'packages/cli/src/b.ts': { lines: { covered: 7, total: 10 }, branches: { covered: 1, total: 4 } },
    });
    const parsed = parseVitestCoverageSummary(cli);
    expect(parsed.length).toBe(2);
    expect(aggregateByPackage(parsed)).toEqual([{
      name: '@keylease/cli',
      lines: 75,
      branches: 50,
    }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('calculates positive, negative, and unchanged deltas', () => {
  const pr = [{ key: 'packages/proxy/src/a.ts', lines: { covered: 9, total: 10, pct: 90 }, branches: { covered: 4, total: 5, pct: 80 } }];
  const base = [{ key: 'packages/proxy/src/a.ts', lines: { covered: 8, total: 10, pct: 80 }, branches: { covered: 4, total: 5, pct: 80 } }];
  const comment = generateCoverageComment(pr, base);
  expect(comment).toMatch(/\+10\.00%/);
  expect(comment).toMatch(/0\.00% \(unchanged\)/);

  const negative = generateCoverageComment(
    [{ key: 'packages/proxy/src/a.ts', lines: { covered: 7, total: 10, pct: 70 }, branches: { covered: 2, total: 5, pct: 40 } }],
    base,
  );
  expect(negative).toMatch(/-10\.00%/);
});

it('handles missing and malformed coverage data', () => {
  const root = mkdtempSync(join(tmpdir(), 'keylease-coverage-'));
  try {
    const malformed = join(root, 'malformed.json');
    writeFileSync(malformed, '{bad json');
    expect(parseVitestCoverageSummary(malformed)).toBeNull();
    expect(readCoverageSummaries(join(root, 'missing')).length).toBe(0);
    const comment = generateCoverageComment([], []);
    expect(comment).toMatch(/Base coverage is unavailable/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('uses a stable sticky marker and selects only the existing matching comment', () => {
  const comments = [
    { id: 1, body: 'unrelated' },
    { id: 2, body: `${COVERAGE_MARKER}\n## Package coverage` },
  ];
  expect(findStickyComment(comments)?.id).toBe(2);
  expect(findStickyComment([{ id: 1, body: 'unrelated' }])).toBeNull();
  expect(generateCoverageComment([], [])).toMatch(
    new RegExp(COVERAGE_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
  );
});
