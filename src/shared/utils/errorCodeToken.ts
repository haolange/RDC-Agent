const LEADING_UPPER_SNAKE = /^([A-Z][A-Z0-9]*_[A-Z0-9_]{0,125})(?::|\s|$)/u;
const LEADING_EXPLICIT_CODE = /^([A-Z][A-Z0-9_]{2,127})(?::|$)/u;
const FIRST_UPPER_SNAKE = /\b([A-Z][A-Z0-9]*_[A-Z0-9_]{1,125})\b/u;
const EXPLICIT_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,127}$/u;

/** Extracts a leading upper-snake machine code token (`CODE_A` or `CODE: details`) from text. */
export function extractLeadingErrorCodeToken(text: string): string | undefined {
  return LEADING_UPPER_SNAKE.exec(text)?.[1] ?? LEADING_EXPLICIT_CODE.exec(text)?.[1];
}

/** Extracts the first upper-snake machine code token (`A_B`) from arbitrary tool or diagnostic text. */
export function extractFirstErrorCodeToken(text: string): string | undefined {
  return FIRST_UPPER_SNAKE.exec(text)?.[1];
}

/** Extracts an upper-snake machine code from an arbitrary thrown error (`error.code` or leading message token). */
export function extractErrorCodeFromError(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null) {
    const code = Object.getOwnPropertyDescriptor(error, 'code')?.value;
    if (typeof code === 'string' && EXPLICIT_ERROR_CODE.test(code)) return code;
  }
  const message = error instanceof Error ? error.message : String(error);
  return extractLeadingErrorCodeToken(message);
}
