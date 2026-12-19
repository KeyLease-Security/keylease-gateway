import { CliError } from '../errors.js';
import type { CliIo } from '../index.js';

/** Shells `keylease completions` can render. */
export const COMPLETION_SHELLS = ['bash', 'zsh', 'fish'] as const;
export type CompletionShell = (typeof COMPLETION_SHELLS)[number];

/** Values accepted by `--network`, shared by all three completion scripts. */
export const COMPLETION_NETWORKS = ['testnet', 'mainnet', 'local'] as const;

/** Human descriptions for every option in {@link COMPLETION_FLAGS}. */
export const FLAG_DESCRIPTIONS: Record<string, string> = {
  '--service': 'service identifier',
  '--calls': 'number of calls to prepay',
  '--count': 'number of calls to commit on chain',
  '--duration': 'lease lifetime in seconds',
  '--secret': 'stellar secret seed of the consumer',
  '--dry-run': 'quote the price without acquiring',
  '--lease': 'on-chain lease id',
  '--token': 'session bearer token',
  '--check-chain': 'also check the lease over Soroban RPC',
  '--all': 'quote every registered service or summarise stored unexpired leases',
  '--file': 'target env file or session export JSON file',
  '--output': 'destination file path for exported sessions',
  '--include-tokens': 'include raw session tokens in exported JSON',
  '--replace': 'overwrite existing lease ids during import',
  '--wait-for-index': 'poll consumer leases index after acquire',
  '--index-timeout': 'timeout while waiting for consumer lease index',
  '--network': 'network name',
  '--rpc': 'Soroban RPC endpoint',
  '--contract': 'keylease-core contract id',
  '--prune': 'remove expired sessions',
  '--unset': 'remove KeyLease session keys from the env file',
  '--json': 'machine-readable JSON output',
  '--verbose': 'print debug diagnostics to stderr',
  '--quiet': 'suppress human-readable success output',
  '--fee': 'transaction fee in stroops',
  '--timeout': 'transaction timeout in seconds',
  '--help': 'show help',
  '--version': 'show the CLI version',
};

/** Options that take a value; every other option is a boolean switch. */
export const VALUE_FLAGS: readonly string[] = [
  '--service',
  '--calls',
  '--duration',
  '--secret',
  '--lease',
  '--token',
  '--file',
  '--output',
  '--index-timeout',
  '--network',
  '--rpc',
  '--contract',
  '--count',
  '--fee',
  '--timeout',
];

export interface CompletionCommand {
  name: string;
  summary: string;
  flags: readonly string[];
}

const GLOBAL_FLAGS = ['--help', '--version', '--network', '--rpc', '--contract', '--json', '--verbose', '--quiet'] as const;

/**
 * The single command/flag table every shell script is rendered from. Keep it
 * in sync with `renderHelp()`; the completions test asserts that it covers
 * every command and option the help output documents.
 */
export const COMPLETION_COMMANDS: readonly CompletionCommand[] = [
  {
    name: 'acquire',
    summary: 'Prepay a lease and mint a session bearer token',
    flags: [
      '--service',
      '--calls',
      '--duration',
      '--secret',
      '--dry-run',
      '--wait-for-index',
      '--index-timeout',
      '--fee',
      '--timeout',
      '--network',
      '--rpc',
      '--contract',
      '--json',
      '--help',
    ],
  },
  {
    name: 'quote',
    summary: 'Quote call prices for a service or all registered services',
    flags: ['--service', '--calls', '--all', '--network', '--rpc', '--contract', '--json', '--help'],
  },
  {
    name: 'env',
    summary: 'Write session keys into a local .env file',
    flags: ['--service', '--file', '--unset', '--json', '--quiet', '--help'],
  },
  {
    name: 'status',
    summary: 'Inspect a lease or verify a session token',
    flags: ['--lease', '--token', '--check-chain', '--all', '--network', '--rpc', '--contract', '--json', '--help'],
  },
  {
    name: 'settle',
    summary: 'Settle a lease: provider payout and consumer refund',
    flags: ['--lease', '--secret', '--fee', '--timeout', '--network', '--rpc', '--contract', '--json', '--help'],
  },
  {
    name: 'revoke',
    summary: 'End a lease early and refund its unused calls',
    flags: ['--lease', '--secret', '--fee', '--timeout', '--network', '--rpc', '--contract', '--json', '--help'],
  },
  {
    name: 'use-call',
    summary: 'Commit served calls on chain as the registered gateway',
    flags: ['--lease', '--count', '--secret', '--network', '--rpc', '--contract', '--json', '--help'],
  },
  {
    name: 'whoami',
    summary: 'Show resolved network, contract, consumer key and stored leases',
    flags: ['--secret', '--network', '--rpc', '--contract', '--json', '--help'],
  },
  {
    name: 'release',
    summary: 'Release an expired lease to claim the consumer refund',
    flags: ['--lease', '--secret', '--fee', '--timeout', '--network', '--rpc', '--contract', '--json', '--help'],
  },
  {
    name: 'sessions',
    summary: 'List or prune locally stored leases',
    flags: ['--prune', '--json', '--help'],
  },
  {
    name: 'export-sessions',
    summary: 'Export non-expired stored sessions as JSON',
    flags: ['--include-tokens', '--output', '--json', '--help'],
  },
  {
    name: 'import-sessions',
    summary: 'Validate and merge exported sessions from a JSON file',
    flags: ['--file', '--replace', '--json', '--help'],
  },
  {
    name: 'completions',
    summary: 'Print a completion script for a shell',
    flags: ['--help'],
  },
  { name: 'help', summary: 'Show help', flags: [] },
  { name: 'version', summary: 'Show the CLI version', flags: [] },
];

export const COMPLETION_COMMAND_NAMES: readonly string[] = COMPLETION_COMMANDS.map(
  (command) => command.name,
);

/** Every option any command accepts, in table order (globals first). */
export const COMPLETION_FLAGS: readonly string[] = [
  ...GLOBAL_FLAGS,
  ...new Set(
    COMPLETION_COMMANDS.flatMap((command) => command.flags).filter(
      (flag) => !(GLOBAL_FLAGS as readonly string[]).includes(flag),
    ),
  ),
];

function descriptionFor(flag: string): string {
  return FLAG_DESCRIPTIONS[flag] ?? 'option';
}

function banner(shell: CompletionShell): string {
  const commands = COMPLETION_COMMAND_NAMES.join(' ');
  const flags = COMPLETION_FLAGS.filter((flag) => flag.startsWith('--')).join(' ');
  return [
    `# keylease completion for ${shell}. Generated by \`keylease completions ${shell}\`.`,
    `# Commands: ${commands}`,
    `# Options: ${flags}`,
    `# Networks: ${COMPLETION_NETWORKS.join(' ')}`,
    `# Shells: ${COMPLETION_SHELLS.join(' ')}`,
  ].join('\n');
}

function renderBash(): string {
  return `${banner('bash')}
# Install: source <(keylease completions bash)   # current shell
#          keylease completions bash > /etc/bash_completion.d/keylease

_keylease_completions() {
  local cur prev
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"

  case "\${prev}" in
    --network) COMPREPLY=( $(compgen -W "${COMPLETION_NETWORKS.join(' ')}" -- "\${cur}") ); return 0 ;;
    completions) COMPREPLY=( $(compgen -W "${COMPLETION_SHELLS.join(' ')}" -- "\${cur}") ); return 0 ;;
  esac

  if [[ "\${cur}" == -* ]]; then
    COMPREPLY=( $(compgen -W "${COMPLETION_FLAGS.join(' ')}" -- "\${cur}") )
    return 0
  fi

  COMPREPLY=( $(compgen -W "${COMPLETION_COMMAND_NAMES.join(' ')}" -- "\${cur}") )
}

complete -F _keylease_completions keylease`;
}

function zshArgSpec(flag: string): string {
  const description = descriptionFor(flag);
  if (!VALUE_FLAGS.includes(flag)) return `'${flag}[${description}]'`;
  const action =
    flag === '--network' ? `:network:(${COMPLETION_NETWORKS.join(' ')})` : `:${flag.slice(2)}:`;
  return `'${flag}[${description}]${action}'`;
}

function renderZsh(): string {
  const commandLines = COMPLETION_COMMANDS.map(
    (command) => `    '${command.name}:${command.summary}'`,
  ).join('\n');

  const argBranches = COMPLETION_COMMANDS.filter((command) => command.flags.length > 0)
    .map((command) => {
      const specs = command.flags.map((flag) => `            ${zshArgSpec(flag)}`).join(' \\\n');
      return `        ${command.name})\n          _arguments \\\n${specs}\n          ;;`;
    })
    .join('\n');

  return `#compdef keylease
${banner('zsh')}
# Install: keylease completions zsh > "\${fpath[1]}/_keylease"

_keylease() {
  local -a commands
  commands=(
${commandLines}
  )

  _arguments -C \\
    '1:command:->command' \\
    '*::arg:->args'

  case $state in
    command)
      _describe -t commands 'keylease command' commands
      ;;
    args)
      case $words[1] in
        completions)
          _values 'shell' ${COMPLETION_SHELLS.join(' ')}
          ;;
${argBranches}
      esac
      ;;
  esac
}

_keylease "$@"`;
}

function renderFish(): string {
  const subcommands = COMPLETION_COMMANDS.map(
    (command) =>
      `complete -c keylease -f -n '__fish_use_subcommand' -a ${command.name} -d '${command.summary}'`,
  ).join('\n');

  const argCompletions = COMPLETION_COMMANDS.filter((command) => command.flags.length > 0)
    .map((command) => {
      const options = command.flags
        .map((flag) => {
          const name = flag.slice(2);
          if (!VALUE_FLAGS.includes(flag)) {
            return `complete -c keylease -n '__fish_seen_subcommand_from ${command.name}' -l ${name} -d '${descriptionFor(flag)}'`;
          }
          const values =
            flag === '--network' ? ` -x -a '${COMPLETION_NETWORKS.join(' ')}'` : ' -r';
          return `complete -c keylease -n '__fish_seen_subcommand_from ${command.name}' -l ${name}${values} -d '${descriptionFor(flag)}'`;
        })
        .join('\n');
      return options;
    })
    .join('\n');
  const globalCompletions = GLOBAL_FLAGS.filter(
    (flag) => !['--help', '--version', '--quiet'].includes(flag),
  )
    .map((flag) => {
      const name = flag.slice(2);
      const values = VALUE_FLAGS.includes(flag)
        ? flag === '--network'
          ? ` -x -a '${COMPLETION_NETWORKS.join(' ')}'`
          : ' -r'
        : '';
      return `complete -c keylease -l ${name}${values} -d '${descriptionFor(flag)}'`;
    })
    .join('\n');

  return `${banner('fish')}
# Install: keylease completions fish > ~/.config/fish/completions/keylease.fish

complete -c keylease -f
complete -c keylease -s h -l help -d '${descriptionFor('--help')}'
complete -c keylease -s V -l version -d '${descriptionFor('--version')}'
complete -c keylease -l quiet -d '${descriptionFor('--quiet')}'
${globalCompletions}
${subcommands}
complete -c keylease -n '__fish_seen_subcommand_from completions' -x -a '${COMPLETION_SHELLS.join(' ')}'
${argCompletions}`;
}

/** True when `value` is one of the supported shells. */
export function isCompletionShell(value: string): value is CompletionShell {
  return (COMPLETION_SHELLS as readonly string[]).includes(value);
}

/** Renders the static completion script for `shell` from the table above. */
export function renderCompletions(shell: CompletionShell): string {
  switch (shell) {
    case 'bash':
      return renderBash();
    case 'zsh':
      return renderZsh();
    case 'fish':
      return renderFish();
  }
}

export interface CompletionsArgs {
  shell: string;
}

/**
 * `keylease completions <shell>` prints a completion script on stdout so it can
 * be sourced or redirected without writing files itself.
 */
export async function completionsCommand(args: CompletionsArgs, io: CliIo): Promise<number> {
  if (!isCompletionShell(args.shell)) {
    throw new CliError(
      `unsupported shell "${args.shell}" (supported: ${COMPLETION_SHELLS.join(', ')})`,
    );
  }
  io.out(renderCompletions(args.shell));
  return 0;
}
