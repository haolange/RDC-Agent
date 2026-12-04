import { stringify } from 'yaml';

export function stringifyYaml(data: unknown): string {
  return stringify(data, {
    indent: 2,
    lineWidth: 0,
  });
}
