import { describe, expect, it } from 'vitest';
import {
  IGNORED_PROXY_ENV_VARS,
  checkProxyEnvDocs,
  compareProxyEnvKeys,
  extractProxyEnvKeys,
  extractReadmeEnvKeys,
  formatReport,
} from './check-proxy-env-docs.mjs';

const SOURCE = `
export interface ProxyEnv {
  KEYLEASE_UPSTREAM_URL?: string | undefined;
  KEYLEASE_NETWORK?: string | undefined;
  KEYLEASE_INTERNAL_FLAG?: string | undefined;
  PORT?: string | undefined;
}
`;

const README = `
# KeyLease

Mentions KEYLEASE_NOT_IN_TABLE in prose.

## Proxy configuration

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| \`KEYLEASE_UPSTREAM_URL\` | yes | – | Upstream URL |
| \`KEYLEASE_NETWORK\` | no | \`testnet\` | Network |
| \`PORT\` / \`HOST\` | no | \`8080\` | Listen address |

## Other section

| Variable | Description |
| --- | --- |
| \`KEYLEASE_OTHER_TABLE\` | Not part of the proxy table |
`;

describe('extractProxyEnvKeys', () => {
  it('reads KEYLEASE_* properties from ProxyEnv only', () => {
    expect([...extractProxyEnvKeys(SOURCE)].sort()).toEqual([
      'KEYLEASE_INTERNAL_FLAG',
      'KEYLEASE_NETWORK',
      'KEYLEASE_UPSTREAM_URL',
    ]);
  });

  it('fails when ProxyEnv is missing', () => {
    expect(() => extractProxyEnvKeys('export const x = 1;')).toThrow(/ProxyEnv/);
  });
});

describe('extractReadmeEnvKeys', () => {
  it('reads names from the proxy configuration table', () => {
    expect([...extractReadmeEnvKeys(README)].sort()).toEqual([
      'KEYLEASE_NETWORK',
      'KEYLEASE_UPSTREAM_URL',
    ]);
  });

  it('fails when the proxy configuration section is missing', () => {
    expect(() => extractReadmeEnvKeys('# No proxy section')).toThrow(/Proxy configuration/);
  });
});

describe('compareProxyEnvKeys', () => {
  it('reports missing and extra names', () => {
    const result = compareProxyEnvKeys({
      sourceKeys: new Set(['KEYLEASE_UPSTREAM_URL', 'KEYLEASE_NEW']),
      readmeKeys: new Set(['KEYLEASE_UPSTREAM_URL', 'KEYLEASE_REMOVED']),
    });
    expect(result).toEqual({ missing: ['KEYLEASE_NEW'], extra: ['KEYLEASE_REMOVED'] });
  });

  it('ignores internal-only names from the ignore list', () => {
    const ignored = new Map([
      // internal-only variable used by the test harness
      ['KEYLEASE_INTERNAL_FLAG', 'test harness only'],
    ]);
    const result = compareProxyEnvKeys({
      sourceKeys: new Set(['KEYLEASE_UPSTREAM_URL', 'KEYLEASE_INTERNAL_FLAG']),
      readmeKeys: new Set(['KEYLEASE_UPSTREAM_URL']),
      ignored,
    });
    expect(result).toEqual({ missing: [], extra: [] });
  });
});

describe('formatReport', () => {
  it('lists missing and extra names', () => {
    const report = formatReport({
      missing: ['KEYLEASE_NEW'],
      extra: ['KEYLEASE_REMOVED'],
    });
    expect(report).toContain('Missing from README.md');
    expect(report).toContain('KEYLEASE_NEW');
    expect(report).toContain('Extra in README.md');
    expect(report).toContain('KEYLEASE_REMOVED');
  });

  it('reports success when the lists are empty', () => {
    expect(formatReport({ missing: [], extra: [] })).toMatch(/matches ProxyEnv/);
  });
});

describe('repository check', () => {
  it('has the README proxy table in sync with ProxyEnv', async () => {
    const result = await checkProxyEnvDocs();
    expect(result).toEqual({ missing: [], extra: [] });
    expect(IGNORED_PROXY_ENV_VARS).toBeInstanceOf(Map);
  });
});
