import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

type JsonSchema =
  | 'string'
  | 'number'
  | 'boolean'
  | 'null'
  | 'array'
  | 'object'
  | Array<JsonSchema>
  | { [key: string]: JsonSchema };

/** Shared JSON contract documentation for public --json command output. */
export const JSON_SCHEMAS: Record<string, JsonSchema> = {
  acquire: {
    lease_id: 'string',
    service: 'string',
    consumer: 'string',
    calls_limit: 'number',
    expires_at: 'number',
    tx_hash: ['string', 'null'],
  },
  quote: { service: 'string', calls: 'number', price: 'number', asset: 'string' },
  statusLease: {
    leaseId: 'string',
    service: 'string',
    provider: 'string',
    consumer: 'string',
    callsLimit: 'number',
    callsUsed: 'number',
    expiresAt: 'number',
    active: 'boolean',
    settled: 'boolean',
    pricePaid: 'number',
  },
  statusToken: {
    token: { lease_id: 'string', consumer: 'string', iat: 'number', exp: 'number' },
    checks: 'object',
    lease: ['object', 'null'],
  },
  sessions: {
    schemaVersion: 'number',
    sessions: 'array',
  },
  services: {
    start: 'number',
    limit: 'number',
    services: 'array',
  },
  setServiceActive: {
    service: 'string',
    provider: 'string',
    active: 'boolean',
    price_per_call: 'number',
  },
  lifecycle: {
    leaseId: 'string',
    status: 'string',
  },
  config: {
    network: 'string',
    contract_id: ['string', 'null'],
    consumer: ['string', 'null'],
    sessions: ['array', 'object'],
  },
  error: { error: { code: 'string', message: 'string' } },
};

function assertShape(value: unknown, schema: JsonSchema, path = '$'): void {
  if (Array.isArray(schema)) {
    let matched = false;
    for (const candidate of schema) {
      try {
        assertShape(value, candidate, path);
        matched = true;
        break;
      } catch {
        // try the next allowed shape
      }
    }
    expect(matched, `${path} matches one of ${schema.join(', ')}`).toBe(true);
  } else if (schema === 'string') {
    expect(typeof value, path).toBe('string');
  } else if (schema === 'number') {
    expect(typeof value, path).toBe('number');
  } else if (schema === 'boolean') {
    expect(typeof value, path).toBe('boolean');
  } else if (schema === 'null') {
    expect(value, path).toBeNull();
  } else if (schema === 'array') {
    expect(Array.isArray(value), path).toBe(true);
  } else if (schema === 'object') {
    expect(value, path).not.toBeNull();
    expect(typeof value, path).toBe('object');
    expect(Array.isArray(value), path).toBe(false);
  } else if (typeof schema === 'object') {
    expect(value, path).not.toBeNull();
    expect(typeof value, path).toBe('object');
    for (const [key, child] of Object.entries(schema)) {
      const record = value as Record<string, unknown>;
      expect(record, `${path}.${key}`).toHaveProperty(key);
      assertShape(record[key], child, `${path}.${key}`);
    }
  }
}

describe('shared JSON output contracts', () => {
  it('documents and checks representative success and error shapes', () => {
    assertShape(
      {
        lease_id: '42',
        service: 'weather-api',
        consumer: 'Gconsumer',
        calls_limit: 10,
        expires_at: 1_700_003_600,
        tx_hash: 'beef',
      },
      JSON_SCHEMAS.acquire,
    );
    assertShape(
      { service: 'weather-api', calls: 2, price: 2_000_000, asset: 'XLM' },
      JSON_SCHEMAS.quote,
    );
    assertShape(
      {
        leaseId: '42',
        service: 'weather-api',
        provider: 'Gprovider',
        consumer: 'Gconsumer',
        callsLimit: 10,
        callsUsed: 4,
        expiresAt: 1_700_003_600,
        active: true,
        settled: false,
        pricePaid: 10_000,
      },
      JSON_SCHEMAS.statusLease,
    );
    assertShape(
      {
        schemaVersion: 1,
        sessions: [
          {
            service: 'weather-api',
            lease_id: '42',
            calls_limit: 10,
            remaining_calls: 7,
            expires_at: 1_700_003_600,
            status: 'active',
          },
        ],
      },
      JSON_SCHEMAS.sessions,
    );
    assertShape(
      {
        start: 0,
        limit: 50,
        services: [
          {
            service: 'weather-api',
            provider: 'Gprovider',
            active: true,
            price_per_call: 1_000,
          },
        ],
      },
      JSON_SCHEMAS.services,
    );
    assertShape(
      {
        service: 'weather-api',
        provider: 'Gprovider',
        active: false,
        price_per_call: 1_000,
      },
      JSON_SCHEMAS.setServiceActive,
    );
    assertShape({ leaseId: '42', status: 'settled' }, JSON_SCHEMAS.lifecycle);
    assertShape(
      { error: { code: 'missing_option', message: '--duration is required' } },
      JSON_SCHEMAS.error,
    );
  });

  it('lists every implemented CLI process exit code in README', async () => {
    const readme = await readFile(join(process.cwd(), '..', '..', 'README.md'), 'utf8');
    expect(readme).toMatch(/\|\s*`0`\s*\|.*success/i);
    expect(readme).toMatch(/\|\s*`1`\s*\|.*failure/i);
    expect(readme).toMatch(/\|\s*`2`\s*\|.*usage/i);
    expect(readme).toMatch(/\|\s*`130`\s*\|.*SIGINT/i);
  });
});
