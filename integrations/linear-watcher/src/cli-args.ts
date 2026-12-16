/**
 * Argument parsing for the two human exits (`clear-streak`, `clear-duplicate`).
 *
 * It lives in its own module because `cli.ts` runs `main()` on import: a test that wants to prove "`--hash`
 * with no value is an error, not 'drop the last brief'" cannot import the entry point to find that out.
 *
 * The subcommands take a positional identifier, which the shared flag parser would reject as an unknown
 * argument — `clear-streak` passed the whole argv before this existed, so `watcher.sh clear-streak NIN-123`
 * failed on `unknown argument: clear-streak` and the documented human exit never ran.
 *
 * Every flag is matched explicitly rather than filtered out of the argv: the old parser skipped `--all`
 * wherever it appeared and skipped the token after `--hash` unconditionally, so a typo next to either of them
 * was swallowed in silence — and `--hash` with no value fell through to "drop the newest brief", which is the
 * wrong entry in exactly the A → B → A case the flag exists for.
 */
export interface ClearArguments {
  identifier: string;
  all: boolean;
  hash: string | undefined;
  /** Flags for the shared parser (`--workspace-dir`, `--project-dir`), already validated. */
  flags: string[];
}

/** Options a subcommand may still pass through to the shared parser. Anything else is a typo, not a no-op. */
const SUBCOMMAND_VALUE_FLAGS = new Set(['--workspace-dir', '--project-dir']);

export function parseClearArguments(command: string, argv: readonly string[]): ClearArguments {
  const identifier = argv[0];
  if (identifier === undefined || identifier.startsWith('--')) {
    throw new Error(`${command} requires an issue identifier like NIN-123`);
  }
  let all = false;
  let hash: string | undefined;
  const flags: string[] = [];
  for (let index = 1; index < argv.length; index++) {
    const token = argv[index] ?? '';
    if (token === '--all') {
      if (hash !== undefined) throw new Error(`${command}: --all and --hash cannot be combined`);
      all = true;
      continue;
    }
    if (token === '--hash') {
      const value = argv[index + 1];
      // Missing, blank, or "the next thing is another flag": all of these would otherwise degrade into
      // "drop the newest brief", which is a silent wrong answer to the question the operator asked precisely.
      if (value === undefined || value.trim() === '' || value.startsWith('--')) {
        throw new Error(`${command}: --hash needs a value, e.g. --hash sha256:… (the refusal message prints the exact hash)`);
      }
      if (all) throw new Error(`${command}: --all and --hash cannot be combined`);
      // Two hashes is two answers to one question; keeping the last one silently is how the operator ends up
      // clearing a streak they did not pick.
      if (hash !== undefined) throw new Error(`${command}: --hash was given more than once`);
      hash = value.trim();
      index++;
      continue;
    }
    if (SUBCOMMAND_VALUE_FLAGS.has(token)) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${command}: ${token} needs a value`);
      flags.push(token, value);
      index++;
      continue;
    }
    throw new Error(`${command}: unexpected argument ${token}`);
  }
  return { identifier, all, hash, flags };
}
