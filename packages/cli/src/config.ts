import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { NETWORKS } from './client/soroban.js';
import { CliError } from './errors.js';

/** Checked-in config file `keylease` reads from the working directory. */
export const CONFIG_FILE_NAME = '.keyleaserc.json';

/** The only keys `.keyleaserc.json` may contain. */
export const CONFIG_KEYS = ['network', 'rpc', 'contract', 'defaultService'] as const;

export type ConfigKey = (typeof CONFIG_KEYS)[number];

/** Contents of `.keyleaserc.json`; every key is optional. */
export type KeyleaseConfigFile = Partial<Record<ConfigKey, string>>;

/** Network used when neither a flag, nor the environment, nor the file sets one. */
export const DEFAULT_NETWORK = 'testnet';

/** Per-key source layers, ordered by precedence: flags > env > file > default. */
export interface ConfigLayers {
  flags?: {
    network?: string | undefined;
    rpc?: string | undefined;
    contract?: string | undefined;
    service?: string | undefined;
  };
  env?: Record<string, string | undefined>;
  file?: KeyleaseConfigFile;
}

/** Fully resolved network/service settings for one CLI invocation. */
export interface ResolvedConfig {
  network: string;
  rpc: string | undefined;
  contract: string | undefined;
  service: string | undefined;
}

/** Every setting `config show` reports. */
export const CONFIG_SETTINGS = ['network', 'rpc', 'contract', 'service'] as const;

export type ConfigSetting = (typeof CONFIG_SETTINGS)[number];

/** Layer that supplied a resolved setting. */
export type ConfigSource = 'flag' | 'environment' | 'file' | 'default' | 'unset';

/** One resolved setting together with the layer it came from. */
export interface ConfigSettingSource {
  key: ConfigSetting;
  value: string | undefined;
  source: ConfigSource;
  /** Layer-specific name: flag, environment variable or file key. */
  detail?: string;
}

/** Resolved configuration plus per-key source metadata. */
export interface ResolvedConfigReport {
  config: ResolvedConfig;
  settings: ConfigSettingSource[];
}

function describeValue(value: unknown): string {
  if (typeof value === 'string') return `"${value}"`;
  const json = JSON.stringify(value);
  return json === undefined ? String(value) : json;
}

/**
 * Parses and validates `.keyleaserc.json` text.
 *
 * Unknown keys and non-string/empty values are rejected with an actionable
 * {@link CliError} so a typo in a checked-in file fails loudly rather than
 * being silently ignored.
 */
export function parseConfigFile(text: string, path: string = CONFIG_FILE_NAME): KeyleaseConfigFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliError(`${path} is not valid JSON: ${detail}`, 'invalid_config');
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new CliError(
      `${path} must contain a JSON object with optional keys: ${CONFIG_KEYS.join(', ')}`,
      'invalid_config',
    );
  }

  const record = parsed as Record<string, unknown>;
  const known = new Set<string>(CONFIG_KEYS);
  const unknown = Object.keys(record).filter((key) => !known.has(key));
  if (unknown.length > 0) {
    throw new CliError(
      `${path} has unknown ${unknown.length === 1 ? 'key' : 'keys'} ` +
        `${unknown.map((key) => `"${key}"`).join(', ')} ` +
        `(supported keys: ${CONFIG_KEYS.join(', ')})`,
      'invalid_config',
    );
  }

  const config: KeyleaseConfigFile = {};
  for (const key of CONFIG_KEYS) {
    const value = record[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new CliError(
        `${path}: "${key}" must be a non-empty string, got ${describeValue(value)}`,
        'invalid_config',
      );
    }
    config[key] = value;
  }
  return config;
}

/**
 * Loads `.keyleaserc.json` from `cwd`. A missing file is not an error and
 * resolves to an empty config; unreadable or invalid files are.
 */
export async function loadConfigFile(cwd: string = process.cwd()): Promise<KeyleaseConfigFile> {
  const path = join(cwd, CONFIG_FILE_NAME);
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    if (code === 'ENOENT') return {};
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliError(`Cannot read ${path}: ${detail}`, 'invalid_config');
  }
  return parseConfigFile(text, path);
}

interface LayerCandidate {
  value: string | undefined;
  source: ConfigSource;
  detail?: string;
}

function firstCandidate(...candidates: LayerCandidate[]): LayerCandidate {
  for (const candidate of candidates) {
    if (candidate.value !== undefined && candidate.value.length > 0) return candidate;
  }
  return { value: undefined, source: 'unset' };
}

/**
 * Applies the documented precedence for every key and records the layer that
 * supplied it: flag > environment (`KEYLEASE_*`) > `.keyleaserc.json` > default.
 *
 * The service id follows the same order, with `defaultService` in the file and
 * `KEYLEASE_SERVICE` standing in for a missing `--service`.
 */
export function resolveConfigWithSources(layers: ConfigLayers = {}): ResolvedConfigReport {
  const flags = layers.flags ?? {};
  const env = layers.env ?? {};
  const file = layers.file ?? {};

  const network = firstCandidate(
    { value: flags.network, source: 'flag', detail: '--network' },
    { value: env['KEYLEASE_NETWORK'], source: 'environment', detail: 'KEYLEASE_NETWORK' },
    { value: file.network, source: 'file', detail: CONFIG_FILE_NAME },
    { value: DEFAULT_NETWORK, source: 'default' },
  );
  const networkName = network.value ?? DEFAULT_NETWORK;
  if (!Object.hasOwn(NETWORKS, networkName)) {
    throw new CliError(
      `unknown network "${networkName}" (expected one of: ${Object.keys(NETWORKS).join(', ')})`,
      'invalid_option',
    );
  }

  const rpc = firstCandidate(
    { value: flags.rpc, source: 'flag', detail: '--rpc' },
    { value: env['KEYLEASE_RPC_URL'], source: 'environment', detail: 'KEYLEASE_RPC_URL' },
    { value: file.rpc, source: 'file', detail: CONFIG_FILE_NAME },
  );
  const contract = firstCandidate(
    { value: flags.contract, source: 'flag', detail: '--contract' },
    { value: env['KEYLEASE_CONTRACT_ID'], source: 'environment', detail: 'KEYLEASE_CONTRACT_ID' },
    { value: env['KEYLEASE_CONTRACT'], source: 'environment', detail: 'KEYLEASE_CONTRACT' },
    { value: file.contract, source: 'file', detail: CONFIG_FILE_NAME },
  );
  const service = firstCandidate(
    { value: flags.service, source: 'flag', detail: '--service' },
    { value: env['KEYLEASE_SERVICE'], source: 'environment', detail: 'KEYLEASE_SERVICE' },
    { value: file.defaultService, source: 'file', detail: 'defaultService' },
  );

  const settings: ConfigSettingSource[] = [
    {
      key: 'network',
      value: network.value,
      source: network.source,
      ...(network.detail ? { detail: network.detail } : {}),
    },
    {
      key: 'rpc',
      value: rpc.value,
      source: rpc.source,
      ...(rpc.detail ? { detail: rpc.detail } : {}),
    },
    {
      key: 'contract',
      value: contract.value,
      source: contract.source,
      ...(contract.detail ? { detail: contract.detail } : {}),
    },
    {
      key: 'service',
      value: service.value,
      source: service.source,
      ...(service.detail ? { detail: service.detail } : {}),
    },
  ];

  return {
    config: {
      network: networkName,
      rpc: rpc.value,
      contract: contract.value,
      service: service.value,
    },
    settings,
  };
}

/**
 * Applies the documented precedence for every key:
 * flag > environment (`KEYLEASE_*`) > `.keyleaserc.json` > built-in default.
 */
export function resolveConfig(layers: ConfigLayers = {}): ResolvedConfig {
  return resolveConfigWithSources(layers).config;
}
