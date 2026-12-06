const PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9_]{0,31})\}/g;

/**
 * A text node's Markdown with each `{name}` replaced by its value as `show` writes it. Main checked at write time that
 * every placeholder has a value; one without (a hand-edited record) stays as written.
 */
export function fillPlaceholders<Value>(
  markdown: string,
  values: Readonly<Record<string, Value>>,
  show: (value: Value) => string,
): string {
  return markdown.replace(PLACEHOLDER, (whole, name: string) =>
    Object.hasOwn(values, name) ? show(values[name]!) : whole,
  );
}

/** The `{name}` placeholders a text names, each once. */
export function textPlaceholders(markdown: string): Set<string> {
  return new Set([...markdown.matchAll(PLACEHOLDER)].map((match) => match[1]!));
}
