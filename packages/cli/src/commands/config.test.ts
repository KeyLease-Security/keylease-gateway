import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  configCommand,
  configInitCommand,
  configShowCommand,
  resolveWhoamiConfig,
  whoamiCommand,
  type ConfigArgs,
} from './config.js';
import { CONFIG_FILE_NAME, parseConfigFile } from '../config.js';
import { run, type CliIo } from '../index.js';
import type { LeaseSession, SessionStore } from './lease.js';

const consumer = Keypair.random();
const CONTRACT = 'CC2YHTV3ZOFZJGQ5ACJAZRY46JDAF4ZUWOBMFZTSMQAFIW4UOXDA3KRC';

function captureIo(): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (line = '') => out.push(line), err: (line = '') => err.push(line) } };
}

function memoryStore(sessions: Record<string, LeaseSession> = {}): SessionStore {
  return {
    load: async () => sessions,
    save: async () => {},
    saveAll: async () => {},
  };
}

function session(overrides: Partial<LeaseSession> = {}): LeaseSession {
  return {
    service: 'weather-api',
    leaseId: '42',
    consumer: consumer.publicKey(),
    token: 'kls1.x.y',
    callsLimit: 10,
    issuedAt: 1_700_000_000,
    expiresAt: 1_700_003_600,
    txHash: null,
    network: 'testnet',
    ...overrides,
  };
}

describe('resolveWhoamiConfig', () => {
  it('resolves the defaults and environment overrides like the chain commands', () => {
    expect(resolveWhoamiConfig({}, {})).toEqual({
      network: 'testnet',
      rpcUrl: 'https://soroban-testnet.stellar.org',
      networkPassphrase: 'Test SDF Network ; September 2015',
      contractId: null,
    });

    expect(
      resolveWhoamiConfig(
        { network: 'mainnet' },
        { KEYLEASE_RPC_URL: 'https://rpc.example', KEYLEASE_CONTRACT_ID: CONTRACT },
      ),
    ).toMatchObject({
      network: 'mainnet',
      rpcUrl: 'https://rpc.example',
      contractId: CONTRACT,
    });
  });

  it('lets flags override the environment', () => {
    expect(
      resolveWhoamiConfig(
        { network: 'local', rpc: 'http://localhost:9000', contract: CONTRACT },
        { KEYLEASE_NETWORK: 'mainnet', KEYLEASE_RPC_URL: 'https://rpc.example' },
      ),
    ).toMatchObject({ network: 'local', rpcUrl: 'http://localhost:9000', contractId: CONTRACT });
  });

  it('rejects unknown networks and malformed contract ids', () => {
    expect(() => resolveWhoamiConfig({ network: 'devnet' }, {})).toThrow(/unknown network/);
    expect(() => resolveWhoamiConfig({ contract: 'not-a-contract' }, {})).toThrow(
      /valid contract/,
    );
  });
});

describe('whoamiCommand', () => {
  it('reports an unconfigured terminal without failing', async () => {
    const { io, out } = captureIo();
    const code = await whoamiCommand({ json: false }, io, {
      env: {},
      store: memoryStore(),
    });

    expect(code).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('network   : testnet');
    expect(text).toContain('(unset: set KEYLEASE_CONTRACT_ID)');
    expect(text).toContain('(not supplied: pass --secret)');
    expect(text).toContain('(none stored)');
  });

  it('prints the resolved contract, consumer key and stored sessions', async () => {
    const { io, out } = captureIo();
    const code = await whoamiCommand(
      { secret: consumer.secret(), json: false },
      io,
      {
        env: { KEYLEASE_NETWORK: 'mainnet', KEYLEASE_CONTRACT_ID: CONTRACT },
        store: memoryStore({ 'weather-api': session() }),
      },
    );

    expect(code).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('network   : mainnet');
    expect(text).toContain(`contract  : ${CONTRACT}`);
    expect(text).toContain(`consumer  : ${consumer.publicKey()}`);
    expect(text).toContain('weather-api  lease 42');
    expect(text).not.toContain(consumer.secret());
  });

  it('emits machine-readable JSON including sessions', async () => {
    const { io, out } = captureIo();
    await whoamiCommand({ secret: consumer.secret(), json: true }, io, {
      env: { KEYLEASE_CONTRACT_ID: CONTRACT },
      store: memoryStore({ 'weather-api': session() }),
    });

    expect(JSON.parse(out.join('\n'))).toMatchObject({
      network: 'testnet',
      contract_id: CONTRACT,
      consumer: consumer.publicKey(),
      sessions: [{ service: 'weather-api', lease_id: '42', expires_at: 1_700_003_600 }],
    });
  });

  it('rejects an invalid secret without printing it', async () => {
    const { io } = captureIo();
    await expect(
      whoamiCommand({ secret: 'S-not-a-seed', json: false }, io, {
        env: {},
        store: memoryStore(),
      }),
    ).rejects.toThrow(/Stellar secret seed/);
  });
});


const CONFIG_CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 11));

function configArgs(overrides: Partial<ConfigArgs> = {}): ConfigArgs {
  return { action: 'show', json: false, force: false, ...overrides };
}

function expectConfigError(fn: () => Promise<unknown>, code: string): Promise<void> {
  return expect(fn()).rejects.toMatchObject({ code });
}

describe('configShowCommand', () => {
  it('prints each setting with the layer that supplied it', async () => {
    const { io, out } = captureIo();
    const code = await configShowCommand(
      configArgs(),
      io,
      {
        flags: { network: 'testnet' },
        environment: {
          KEYLEASE_NETWORK: 'mainnet',
          KEYLEASE_RPC_URL: 'https://rpc.env.example',
          KEYLEASE_SERVICE: 'from-env',
        },
        file: {
          network: 'local',
          rpc: 'http://file.example',
          contract: CONFIG_CONTRACT,
          defaultService: 'from-file',
        },
      },
    );

    expect(code).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('KEY');
    expect(text).toContain('network   testnet');
    expect(text).toContain('flag (--network)');
    expect(text).toContain('rpc       https://rpc.env.example');
    expect(text).toContain('environment (KEYLEASE_RPC_URL)');
    expect(text).toContain(`contract  ${CONFIG_CONTRACT}`);
    expect(text).toContain(`file (${CONFIG_FILE_NAME})`);
    expect(text).toContain('service   from-env');
    expect(text).toContain('environment (KEYLEASE_SERVICE)');
  });

  it('reports a fully default configuration without failing', async () => {
    const { io, out } = captureIo();
    const code = await configShowCommand(configArgs(), io, { environment: {}, file: {} });

    expect(code).toBe(0);
    const text = out.join('\n');
    expect(text).toMatch(/network\s+testnet\s+default/);
    expect(text).toMatch(/rpc\s+\(unset\)\s+unset/);
    expect(text).toMatch(/contract\s+\(unset\)\s+unset/);
    expect(text).toMatch(/service\s+\(unset\)\s+unset/);
  });

  it('emits per-key source metadata as JSON', async () => {
    const { io, out } = captureIo();
    const code = await configShowCommand(configArgs({ json: true }), io, {
      environment: { KEYLEASE_NETWORK: 'mainnet' },
      file: { rpc: 'https://rpc.file.example', defaultService: 'weather-api' },
    });

    expect(code).toBe(0);
    expect(JSON.parse(out.join('\n'))).toEqual({
      network: { value: 'mainnet', source: 'environment', detail: 'KEYLEASE_NETWORK' },
      rpc: { value: 'https://rpc.file.example', source: 'file', detail: CONFIG_FILE_NAME },
      contract: { value: null, source: 'unset' },
      service: { value: 'weather-api', source: 'file', detail: 'defaultService' },
    });
  });

  it('never prints unrelated environment values such as secrets or tokens', async () => {
    const { io, out } = captureIo();
    const secret = Keypair.random().secret();
    await configShowCommand(configArgs({ json: true }), io, {
      environment: {
        KEYLEASE_SECRET: secret,
        KEYLEASE_SESSION_TOKEN: 'kls1.secret.payload',
        KEYLEASE_NETWORK: 'local',
      },
      file: {},
    });

    const text = out.join('\n');
    expect(text).not.toContain(secret);
    expect(text).not.toContain('kls1.secret.payload');
  });

  it('rejects an unknown network from any layer', async () => {
    const { io } = captureIo();
    await expectConfigError(
      () => configShowCommand(configArgs(), io, { environment: { KEYLEASE_NETWORK: 'moon' }, file: {} }),
      'invalid_option',
    );
  });
});

describe('configInitCommand', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'keylease-config-init-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('writes only non-default keys as formatted JSON', async () => {
    const { io, out } = captureIo();
    const code = await configInitCommand(
      configArgs({
        action: 'init',
        network: 'local',
        rpc: 'http://localhost:9000/soroban/rpc',
        contract: CONFIG_CONTRACT,
        service: 'weather-api',
      }),
      io,
      { cwd: dir, isInteractive: () => false },
    );

    expect(code).toBe(0);
    expect(out.join('\n')).toContain(CONFIG_FILE_NAME);
    const text = await readFile(join(dir, CONFIG_FILE_NAME), 'utf8');
    expect(text.endsWith('\n')).toBe(true);
    expect(parseConfigFile(text)).toEqual({
      network: 'local',
      rpc: 'http://localhost:9000/soroban/rpc',
      contract: CONFIG_CONTRACT,
      defaultService: 'weather-api',
    });
    expect(text).toContain('  "network": "local"');
  });

  it('omits the default network and an RPC URL equal to the network default', async () => {
    const { io } = captureIo();
    await configInitCommand(configArgs({ action: 'init', network: 'testnet' }), io, {
      cwd: dir,
      isInteractive: () => false,
    });

    expect(parseConfigFile(await readFile(join(dir, CONFIG_FILE_NAME), 'utf8'))).toEqual({});
  });

  it('refuses to overwrite an existing file without --force', async () => {
    const path = join(dir, CONFIG_FILE_NAME);
    await writeFile(path, '{"network":"mainnet"}\n');
    const { io } = captureIo();

    await expectConfigError(
      () =>
        configInitCommand(configArgs({ action: 'init', network: 'local' }), io, {
          cwd: dir,
          isInteractive: () => false,
        }),
      'config_exists',
    );
    expect(await readFile(path, 'utf8')).toBe('{"network":"mainnet"}\n');
  });

  it('overwrites an existing file when --force is set', async () => {
    const path = join(dir, CONFIG_FILE_NAME);
    await writeFile(path, '{"network":"mainnet"}\n');
    const { io } = captureIo();

    const code = await configInitCommand(
      configArgs({ action: 'init', network: 'local', force: true }),
      io,
      { cwd: dir, isInteractive: () => false },
    );

    expect(code).toBe(0);
    expect(parseConfigFile(await readFile(path, 'utf8'))).toEqual({ network: 'local' });
  });

  it('prompts for missing values on an interactive terminal', async () => {
    const questions: string[] = [];
    const answers = ['local', 'http://localhost:9000/soroban/rpc', CONFIG_CONTRACT, 'weather-api'];
    const { io } = captureIo();

    const code = await configInitCommand(configArgs({ action: 'init' }), io, {
      cwd: dir,
      isInteractive: () => true,
      ask: async (question) => {
        questions.push(question);
        return answers.shift() ?? '';
      },
    });

    expect(code).toBe(0);
    expect(questions).toHaveLength(4);
    expect(questions[0]).toContain('network');
    expect(parseConfigFile(await readFile(join(dir, CONFIG_FILE_NAME), 'utf8'))).toEqual({
      network: 'local',
      rpc: 'http://localhost:9000/soroban/rpc',
      contract: CONFIG_CONTRACT,
      defaultService: 'weather-api',
    });
  });

  it('validates the generated content before writing', async () => {
    const { io } = captureIo();
    let wrote = false;

    await expectConfigError(
      () =>
        configInitCommand(configArgs({ action: 'init', network: 'moon' }), io, {
          cwd: dir,
          isInteractive: () => false,
          writeFile: async () => {
            wrote = true;
          },
        }),
      'invalid_option',
    );
    expect(wrote).toBe(false);
  });

  it('dispatches through configCommand and rejects an invalid subcommand', async () => {
    const { io } = captureIo();
    expect(
      await configCommand(configArgs({ action: 'init', network: 'local' }), io, {
        cwd: dir,
        isInteractive: () => false,
      }),
    ).toBe(0);
    expect(parseConfigFile(await readFile(join(dir, CONFIG_FILE_NAME), 'utf8'))).toEqual({
      network: 'local',
    });

    const show = captureIo();
    expect(await configCommand(configArgs(), show.io, { environment: {}, file: {} })).toBe(0);
    expect(show.out.join('\n')).toContain('network');
  });
});

describe('config command through run', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'keylease-config-run-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('dispatches config show with the explicit flag layer', async () => {
    const { io, out } = captureIo();
    const code = await run(['config', 'show', '--json', '--network', 'testnet'], io, {
      cwd: dir,
      environment: { KEYLEASE_NETWORK: 'mainnet' },
      config: { rpc: 'https://rpc.file.example' },
    });

    expect(code).toBe(0);
    expect(JSON.parse(out.join('\n'))).toMatchObject({
      network: { value: 'testnet', source: 'flag', detail: '--network' },
      rpc: { value: 'https://rpc.file.example', source: 'file' },
    });
  });

  it('writes a starter config through run', async () => {
    const { io } = captureIo();
    const code = await run(['config', 'init', '--network', 'local'], io, {
      cwd: dir,
      environment: {},
      config: {},
    });

    expect(code).toBe(0);
    expect(parseConfigFile(await readFile(join(dir, CONFIG_FILE_NAME), 'utf8'))).toEqual({
      network: 'local',
    });
  });

  it('reports a usage error for an unknown config subcommand', async () => {
    const { io, err } = captureIo();
    expect(await run(['config', 'nope'], io, { cwd: dir, environment: {}, config: {} })).toBe(2);
    expect(err.join('\n')).toContain('unknown config subcommand');
  });
});
