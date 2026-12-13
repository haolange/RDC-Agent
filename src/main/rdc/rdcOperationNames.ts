import { AppError } from '@shared/errors/appError';

const MAX_SUGGESTIONS = 5;

function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    const current = [row];
    for (let column = 1; column <= right.length; column += 1) {
      const substitution = (previous[column - 1] ?? 0) + (left[row - 1] === right[column - 1] ? 0 : 1);
      current.push(Math.min(substitution, (previous[column] ?? 0) + 1, (current[column - 1] ?? 0) + 1));
    }
    previous = current;
  }
  return previous[right.length] ?? 0;
}

/** The known operation names nearest to a name the caller gave: a prefix relation or a small edit distance. */
export function closestRdcOperationNames(name: string, known: readonly string[]): string[] {
  const wanted = name.toLowerCase();
  const limit = Math.max(3, Math.ceil(wanted.length / 4));
  return known
    .map((candidate) => {
      const lowered = candidate.toLowerCase();
      const related = lowered.startsWith(wanted) || wanted.startsWith(lowered);
      return { candidate, score: related ? 0 : editDistance(wanted, lowered) };
    })
    .filter((entry) => entry.score <= limit)
    .sort((left, right) => left.score - right.score || left.candidate.localeCompare(right.candidate))
    .slice(0, MAX_SUGGESTIONS)
    .map((entry) => entry.candidate);
}

/** A refusal for an operation outside the catalog that names the closest operations the caller can use. */
export function unknownRdcOperationError(name: string, known: readonly string[]): AppError {
  const suggestions = closestRdcOperationNames(name, known);
  return new AppError(
    'TOOL_ARGUMENTS_INVALID',
    `unknown operation ${name}; ` +
      (suggestions.length
        ? `closest known operations: ${suggestions.join(', ')}.`
        : 'search the catalog with discovery {"kind":"search","query":"..."} to find the operation name.'),
  );
}
