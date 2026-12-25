/** Numeric expressions only. No property access, assignments, strings or host callbacks. */
export type SimulationControl = {
  name: string;
  label: string;
  min: number;
  max: number;
  step: number;
  initial: number;
};
export interface Simulation {
  type: 'simulation';
  title: string;
  controls: SimulationControl[];
  series: Array<{ label: string; expression: string; unit?: string }>;
}
export interface SimulationInput {
  simulation: Simulation;
  values: Record<string, number>;
}
export interface SimulationFrame {
  values: number[];
  lines: number[][];
  initial: number[];
}
type Evaluate = (values: ReadonlyMap<string, number>) => number;
const functions = new Map<string, [number, (...args: number[]) => number]>([
  ['abs', [1, Math.abs]],
  ['sqrt', [1, Math.sqrt]],
  ['log', [1, Math.log]],
  ['exp', [1, Math.exp]],
  ['sin', [1, Math.sin]],
  ['cos', [1, Math.cos]],
  ['round', [1, Math.round]],
  ['floor', [1, Math.floor]],
  ['ceil', [1, Math.ceil]],
  ['min', [2, Math.min]],
  ['max', [2, Math.max]],
  ['pow', [2, Math.pow]],
  ['clamp', [3, (v, low, high) => Math.min(high, Math.max(low, v))]],
]);
const operators = new Map<string, [number, (a: number, b: number) => number]>([
  ['+', [1, (a, b) => a + b]],
  ['-', [1, (a, b) => a - b]],
  ['*', [2, (a, b) => a * b]],
  ['/', [2, (a, b) => a / b]],
  ['%', [2, (a, b) => a % b]],
  ['**', [3, (a, b) => a ** b]],
]);
export function compileFormula(source: string, names: ReadonlySet<string>): Evaluate {
  const tokens = source.match(/(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|[A-Za-z][A-Za-z0-9_]*|\*\*|\S/gu) ?? [];
  if (tokens.length > 128) throw new Error('expression exceeds 128 tokens');
  let index = 0;
  const requireToken = (token: string) => {
    if (tokens[index++] !== token) throw new Error('expected ' + token);
  };
  function operand(depth: number): Evaluate {
    if (depth > 24) throw new Error('expression too deep');
    const token = tokens[index++];
    if (!token) throw new Error('missing value');
    if (token === '(') {
      const fn = expression(1, depth + 1);
      requireToken(')');
      return fn;
    }
    if (token === '-') {
      const fn = expression(3, depth + 1);
      return (env) => -fn(env);
    }
    if (Number.isFinite(Number(token))) return () => Number(token);
    if (names.has(token)) return (env) => env.get(token)!;
    const call = functions.get(token);
    if (!call) throw new Error('unknown variable or operator ' + token);
    requireToken('(');
    const args = Array.from({ length: call[0] }, (_, i) => {
      if (i) requireToken(',');
      return expression(1, depth + 1);
    });
    requireToken(')');
    return (env) => call[1](...args.map((fn) => fn(env)));
  }
  function expression(priority: number, depth: number): Evaluate {
    let result = operand(depth);
    while (index < tokens.length) {
      const op = operators.get(tokens[index]!);
      if (!op || op[0] < priority) break;
      const power = tokens[index++] === '**';
      const left = result;
      const right = expression(op[0] + (power ? 0 : 1), depth + 1);
      result = (env) => op[1](left(env), right(env));
    }
    return result;
  }
  const evaluate = expression(1, 0);
  if (index !== tokens.length) throw new Error('unexpected token ' + tokens[index]);
  return (env) => {
    const n = evaluate(env);
    if (!Number.isFinite(n) || Math.abs(n) > 1e100) throw new Error('result outside numeric domain');
    return n;
  };
}

export function sampleSimulation({ simulation, values }: SimulationInput): SimulationFrame {
  const env = new Map(Object.entries(values));
  const axis = simulation.controls[0]!;
  const names = new Set(env.keys());
  const formulas = simulation.series.map((item) => compileFormula(item.expression, names));
  const current = formulas.map((fn) => fn(env));
  const lines = formulas.map((fn) =>
    Array.from({ length: 101 }, (_, i) => {
      env.set(axis.name, axis.min + ((axis.max - axis.min) * i) / 100);
      return fn(env);
    }),
  );
  for (const control of simulation.controls) env.set(control.name, control.initial);
  return { values: current, lines, initial: formulas.map((fn) => fn(env)) };
}
