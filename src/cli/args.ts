// Shared argv parsing for the CLI entry point and its command groups.

export interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string>;
}

/** Splits a command's remaining argv into positionals (query text, contact
 * ids, note text) and `--flag value` pairs. No boolean flags exist in this
 * command set, so every `--flag` always consumes the next token as its
 * value — simple enough that a hand-rolled parser beats a dependency. */
export function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`--${key} requires a value`);
      flags[key] = value;
      i++;
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}
