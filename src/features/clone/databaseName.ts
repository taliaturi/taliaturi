const FORBIDDEN = '/\\. "$*<>:|?';
const MAX_LENGTH = 63;

// Explains why `name` is not a valid database name, or returns null when it is.
export function databaseNameSyntaxProblem(name: string): string | null {
  const trimmed = name.trim();

  if (trimmed === "") return "Enter a database name";
  if (trimmed.length > MAX_LENGTH) return `A database name can be at most ${MAX_LENGTH} characters long`;

  const invalid = [...trimmed].find((character) => FORBIDDEN.includes(character) || character < " ");
  return invalid ? `A database name can't contain "${invalid}"` : null;
}

// Explains why `name` can't be used for a new database, or returns null when it can.
export function databaseNameProblem(name: string, existing: string[]): string | null {
  const trimmed = name.trim();
  const syntax = databaseNameSyntaxProblem(name);

  if (syntax) return syntax;

  // Names that differ only by case can't coexist on a deployment.
  if (existing.some((other) => other.toLowerCase() === trimmed.toLowerCase())) {
    return `A database named "${trimmed}" already exists`;
  }

  return null;
}

// A free name to propose for the copy of `source`.
export function suggestedCopyName(source: string, existing: string[]): string {
  const taken = new Set(existing.map((name) => name.toLowerCase()));

  for (let attempt = 1; ; attempt += 1) {
    const suffix = attempt === 1 ? "_copy" : `_copy${attempt}`;
    // A long source name is shortened so that the suffix, which makes the name unique, always fits.
    const candidate = source.slice(0, MAX_LENGTH - suffix.length) + suffix;

    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}
