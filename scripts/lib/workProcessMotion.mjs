import path from 'node:path';
import { readCssBundle, readCssRules, readDeclarations, stripCssComments } from './cssRules.mjs';

// Follow the same CSS entries the components load. A detached stylesheet cannot satisfy the contract.
const entries = [
  'styles/design-system.css',
  'features/composer/composer-chrome.css',
  'features/sidebar/Sidebar/Sidebar.css',
  'features/transcript/AgentChat.css',
  'features/transcript/AgentChat.extras.css',
  'features/transcript/work-process-track.css',
  'patterns/investigation/chat-surface.css',
];

const dots = '.work-process-subagent-dots.is-active > span';
const signal = '.active-signal-text.is-active';
const sweep = '.composer-energy-sweep';
const stack = '.chat-surface.is-entering > .surface-stack > ';
const loops = [
  [signal, 'active-signal-shimmer', '1.6s'],
  [sweep, 'composerEnergyOrbit', '2.85s'],
  [dots, 'subagent-progress-breathe', 'var(--subagent-period)'],
  ['.session-item-running', 'session-running-breathe', '1.6s'],
  ['.composer-agent-menu-item-running-dot', 'composer-agent-running-pulse', '1.8s'],
  ['.work-process-status-dot.status-running', 'work-process-dot-pulse', '1.5s'],
  ['.work-process-rail-marker.is-running::after', 'work-process-rail-pulse', '1.5s'],
];

export function missingWorkProcessMotion(root = path.resolve(import.meta.dirname, '../../src/renderer')) {
  const css = stripCssComments(entries.map((file) => readCssBundle(root, file)).join('\n'));
  const keyframes = new Set(Array.from(css.matchAll(/@keyframes\s+([\w-]+)\s*\{/g), (match) => match[1]));
  const normal = new Map();
  const reduced = new Map();
  for (const rule of readCssRules(css)) {
    const target = rule.atRules.some((at) => /prefers-reduced-motion:\s*reduce/.test(at)) ? reduced : normal;
    for (const selector of rule.selectors) {
      const key = selector.replace(/^:root /, '');
      if (!target.has(key)) target.set(key, new Map());
      for (const [property, value] of readDeclarations(rule.body)) target.get(key).set(property, value);
    }
  }
  const missing = [];
  const expect = (selector, property, expected, rules = normal) => {
    const value = rules.get(selector)?.get(property) ?? '';
    if (typeof expected === 'string' ? value !== expected : !expected.test(value)) {
      missing.push((rules === reduced ? 'reduced motion ' : '') + selector + ' ' + property);
    }
  };
  for (const [selector, name, duration] of loops) {
    const tokens = normal.get(selector)?.get('animation')?.split(/\s+/);
    if (![name, duration, 'infinite'].every((part) => tokens?.includes(part)) || !keyframes.has(name))
      missing.push(name);
    expect(selector, 'animation', 'none', reduced);
  }
  expect(signal, 'background-clip', 'text');
  expect(signal, 'background-image', /linear-gradient\(/);
  expect(signal, 'background-image', 'none', reduced);
  expect(signal, 'color', 'var(--active-signal-highlight)', reduced);
  expect('.composer-shell.is-running', 'border-color', /var\(--composer-mode-accent\)/);
  expect('.composer-energy', 'mask-composite', 'exclude');
  expect('.composer-energy', 'filter', /drop-shadow\(/);
  expect(sweep, 'background', /conic-gradient\(/);
  expect(sweep, 'display', 'none', reduced);
  expect(dots, 'animation-delay', 'var(--subagent-phase)');
  expect(dots + ':nth-child(2n)', 'animation-delay', 'calc(var(--subagent-phase) + 0.4s)');
  expect(dots + ':nth-child(3n)', 'animation-delay', 'calc(var(--subagent-phase) + 0.8s)');
  if (!/@keyframes\s+subagent-progress-breathe\s*\{\s*50%\s*\{[^}]*background:\s*var\(--token-status-info\)/.test(css))
    missing.push('subagent breathing peak');
  expect(dots, 'background', 'var(--token-status-info)', reduced);
  expect('.work-process-subagent-dots.is-complete > span', 'background', 'var(--token-status-success)');
  expect('.work-process-web-pill', 'animation', /^rise-in-2px var\(--duration-base\)/);
  expect(stack + '*', 'animation', /^rise-in-4px var\(--duration-base\)/);
  for (const [index, delay] of [
    ['2', 'calc(var(--duration-fast) / 2)'],
    ['3', 'var(--duration-fast)'],
    ['4', 'calc(var(--duration-fast) * 1.5)'],
    ['n + 5', 'calc(var(--duration-fast) * 2)'],
  ])
    expect(stack + ':nth-child(' + index + ')', 'animation-delay', delay);
  return missing;
}
