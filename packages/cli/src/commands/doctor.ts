/**
 * `keylease doctor` — a one-shot environment diagnostic.
 *
 * Offline checks always run: configuration resolution (flags > env >
 * `.keyleaserc.json` > default) and the health of the local session store.
 * When a network setting is explicitly configured (via flags, `KEYLEASE_*`
 * variables or the config file), network checks are added for Soroban RPC
 * reachability and contract existence.
 *
 * Every check reports pass/fail independently so a single broken setting does
 * not hide the rest of the environment. Network access is injectable through
 * {@link DoctorDeps} so tests stay offline.
 */
import { StrKey, rpc, xdr } from '@stellar/stellar-sdk';
import { NETWORKS, validateRpcUrl } from '../client/soroban.js';
import {
  loadConfigFile,
  resolveConfig,
  type KeyleaseConfigFile,
  type ResolvedConfig,
} from '../config.js';
import { redactUrl } from '../logger.js';
import {
  fileSessionStore,
  SessionStoreError,
  type NetworkArgs,
  type SessionStore,
} from './lease.js';
import type { CliIo } from '../index.js';

export interface DoctorArgs extends NetworkArgs {
  json: boolean;
}

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface DoctorDeps {
  /** Directory holding `.keyleaserc.json` (default: `process.cwd()`). */
  cwd?: string;
  /** Environment consulted for `KEYLEASE_*` config (default: `process.env`). */
  env?: Record<string, string | undefined>;
  /** Pre-loaded `.keyleaserc.json` contents, skipping disk reads. */
  config?: KeyleaseConfigFile;
  /** Session store to inspect (default: the local session store). */
  store?: SessionStore;
  now?: () => number;
  /** Injected RPC reachability probe; resolves when the RPC is reachable. */
  checkRpc?: (rpcUrl: string) => Promise<void>;
  /** Injected contract-existence probe; resolves when the contract exists. */
  checkContract?: (rpcUrl: string, contractId: string) => Promise<void>;
}

async function defaultCheckRpc(rpcUrl: string): Promise<void> {
  validateRpcUrl(rpcUrl);
  const server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith('http://') });
  const health = await server.getHealth();
  if (health.status !== 'healthy') {
    throw new Error(`RPC health status is "${String(health.status)}"`);
  }
}

async function defaultCheckContract(rpcUrl: string, contractId: string): Promise<void> {
  validateRpcUrl(rpcUrl);
  if (!StrKey.isValidContract(contractId)) {
    throw new Error(`"${contractId}" is not a valid contract address`);
  }
  const server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith('http://') });
  await server.getContractData(contractId, xdr.ScVal.scvLedgerKeyContractInstance());
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function explicitLayerValue(...values: Array<string | undefined>): boolean {
  return values.some((value) => value !== undefined && value.trim().length > 0);
}

function formatConfigDetail(config: ResolvedConfig): string {
  const rpcUrl = config.rpc ?? NETWORKS[config.network]?.rpcUrl ?? '(none)';
  const contract = config.contract ?? '(unset)';
  return `network=${config.network} rpc=${redactUrl(rpcUrl)} contract=${contract}`;
}

async function checkSessions(
  store: SessionStore,
  nowSeconds: number,
): Promise<DoctorCheck> {
  try {
    const sessions = await store.load();
    const all = Object.values(sessions).flat();
    const active = all.filter((session) => session.expiresAt > nowSeconds).length;
    return {
      name: 'sessions',
      ok: true,
      detail:
        all.length === 0
          ? 'no stored sessions'
          : `${all.length} stored lease${all.length === 1 ? '' : 's'}, ${active} active`,
    };
  } catch (error) {
    if (error instanceof SessionStoreError && error.code === 'missing') {
      return { name: 'sessions', ok: true, detail: 'no stored sessions' };
    }
    return { name: 'sessions', ok: false, detail: errorDetail(error) };
  }
}

async function checkNetwork(
  config: ResolvedConfig,
  deps: DoctorDeps,
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const rpcUrl = config.rpc ?? NETWORKS[config.network]?.rpcUrl;
  if (rpcUrl === undefined) {
    return [{ name: 'rpc', ok: false, detail: 'no Soroban RPC URL configured' }];
  }

  try {
    await (deps.checkRpc ?? defaultCheckRpc)(rpcUrl);
    checks.push({ name: 'rpc', ok: true, detail: `reachable at ${redactUrl(rpcUrl)}` });
  } catch (error) {
    checks.push({ name: 'rpc', ok: false, detail: errorDetail(error) });
  }

  if (config.contract === undefined) {
    checks.push({
      name: 'contract',
      ok: false,
      detail: 'contract id is not configured (set KEYLEASE_CONTRACT_ID or --contract)',
    });
  } else {
    try {
      await (deps.checkContract ?? defaultCheckContract)(rpcUrl, config.contract);
      checks.push({
        name: 'contract',
        ok: true,
        detail: `${config.contract} found on ${config.network}`,
      });
    } catch (error) {
      checks.push({ name: 'contract', ok: false, detail: errorDetail(error) });
    }
  }
  return checks;
}

/** `keylease doctor [--network <name>] [--rpc <url>] [--contract <id>] [--json]` */
export async function doctorCommand(
  args: DoctorArgs,
  io: CliIo,
  deps: DoctorDeps = {},
): Promise<number> {
  const checks: DoctorCheck[] = [];
  const env = deps.env ?? process.env;
  const nowSeconds = Math.floor((deps.now ?? Date.now)() / 1000);
  const store = deps.store ?? fileSessionStore(deps.cwd, { env });

  let config: ResolvedConfig | undefined;
  let networkConfigured = false;
  try {
    const file = deps.config ?? (await loadConfigFile(deps.cwd ?? process.cwd()));
    config = resolveConfig({
      flags: { network: args.network, rpc: args.rpc, contract: args.contract },
      env,
      file,
    });

    networkConfigured =
      explicitLayerValue(args.network, env['KEYLEASE_NETWORK'], file.network) ||
      explicitLayerValue(args.rpc, env['KEYLEASE_RPC_URL'], file.rpc) ||
      explicitLayerValue(
        args.contract,
        env['KEYLEASE_CONTRACT_ID'],
        env['KEYLEASE_CONTRACT'],
        file.contract,
      );

    checks.push({ name: 'config', ok: true, detail: formatConfigDetail(config) });
  } catch (error) {
    checks.push({ name: 'config', ok: false, detail: errorDetail(error) });
  }

  // Offline session-store health always runs, even after a config failure.
  checks.push(await checkSessions(store, nowSeconds));

  // Network checks run only when a network setting was explicitly provided.
  if (config !== undefined && networkConfigured) {
    checks.push(...(await checkNetwork(config, deps)));
  }

  const ok = checks.every((check) => check.ok);
  if (args.json) {
    io.out(JSON.stringify({ checks }, null, 2));
  } else {
    io.out('KeyLease doctor');
    for (const check of checks) {
      io.out(`  ${check.ok ? 'PASS' : 'FAIL'}  ${check.name.padEnd(8)} ${check.detail}`);
    }
    io.out(ok ? 'All checks passed.' : 'One or more checks failed.');
  }
  return ok ? 0 : 1;
}
