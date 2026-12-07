import type { MeasurementUnit } from '@shared/types/investigationFigures';
import type { ResolvedValue } from '@shared/types/presentationBlocks';

/** One table cell: pipes escaped, line breaks kept as `<br>` so a cell stays on its row. */
function cell(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
}

export function table(headers: readonly string[], rows: ReadonlyArray<readonly string[]>): string {
  const head = `| ${headers.map(cell).join(' | ')} |`;
  const rule = `| ${headers.map(() => '---').join(' | ')} |`;
  return [head, rule, ...rows.map((row) => `| ${row.map(cell).join(' | ')} |`)].join('\n');
}

/** A recorded value (enum, id, key) as inline code; a backtick inside widens the fence. */
export function code(value: string): string {
  const fence = value.includes('`') ? '``' : '`';
  return `${fence}${value}${fence}`;
}

export function heading(level: number, text: string): string {
  return `${'#'.repeat(level)} ${text.replace(/\r?\n/g, ' ')}`;
}

export function field(label: string, value: string): string {
  return `- **${label}**: ${value}`;
}

/** Nests a Markdown document under a heading: every ATX heading outside code fences moves down by `levels`. */
export function demoteHeadings(markdown: string, levels: number): string {
  let fence: string | null = null;
  return markdown
    .split('\n')
    .map((line) => {
      const opener = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (opener && (fence === null || opener.startsWith(fence))) {
        fence = fence === null ? opener : null;
        return line;
      }
      if (fence !== null) return line;
      return line.replace(/^(#{1,6})(?=\s)/, (marks) => '#'.repeat(Math.min(6, marks.length + levels)));
    })
    .join('\n');
}

/** A short decimal without float noise: at most `digits` decimals, trailing zeros dropped. */
function decimal(value: number, digits: number): string {
  return String(Number(value.toFixed(digits)));
}

/** A measured value in the unit people read for its method: frame times in ms, draw durations in µs. */
export function measured(value: number | null, unit: MeasurementUnit): string {
  if (value === null) return '—';
  if (unit === 'seconds') return `${decimal(value * 1000, 3)} ms`;
  if (unit === 'microseconds') return `${decimal(value, 2)} µs`;
  return decimal(value, 2);
}

const BYTE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB'] as const;

/** A resolved value in the format its block declares; a percent is a fraction, bytes step in powers of 1024. */
export function formatted({ value, format }: ResolvedValue): string {
  switch (format) {
    case 'percent':
      return `${decimal(value * 100, 1)}%`;
    case 'milliseconds':
      return `${decimal(value, 3)} ms`;
    case 'microseconds':
      return `${decimal(value, 2)} µs`;
    case 'seconds':
      return `${decimal(value, 4)} s`;
    case 'bytes': {
      const power = Math.min(BYTE_UNITS.length - 1, Math.max(0, Math.floor(Math.log2(Math.abs(value) || 1) / 10)));
      return `${decimal(value / 1024 ** power, power ? 1 : 0)} ${BYTE_UNITS[power]}`;
    }
    case 'tokens':
      return `${decimal(value, 0)} tokens`;
    case 'usd':
      return `$${decimal(value, 4)}`;
    case 'count':
    case 'number':
      return decimal(value, 4);
  }
}

/** Variant against baseline as a signed percentage; none when either is missing or the baseline is zero. */
export function change(baseline: number | null, variant: number | null): string {
  if (baseline === null || variant === null || baseline === 0) return '—';
  const percent = ((variant - baseline) / baseline) * 100;
  const text = decimal(Math.abs(percent), 1);
  return percent > 0 ? `+${text}%` : percent < 0 ? `−${text}%` : '0%';
}

export function duration(milliseconds: number): string {
  const seconds = Math.round(milliseconds / 1000);
  if (seconds < 1) return '<1s';
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

/** Offset from the timeline's origin, `T+mm:ss` (hours prepended past the hour). */
export function offset(milliseconds: number): string {
  const total = Math.max(0, Math.round(milliseconds / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
  const seconds = String(total % 60).padStart(2, '0');
  return hours ? `T+${hours}:${minutes}:${seconds}` : `T+${minutes}:${seconds}`;
}
