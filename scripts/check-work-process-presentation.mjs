import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relativePath) => fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
const assert = (condition, message) => {
  if (!condition) {
    console.error(`[work-process] ${message}`);
    throw new Error(message);
  }
};

// The state stays visible when the motion is over or disabled.
const activeSignal = read('src/renderer/styles/design-motion.css');
const composer = read('src/renderer/features/composer/composer-running-state.css');
const subagent = read('src/renderer/features/transcript/work-process-subagent.css');
assert(
  /\.active-signal-text\.is-active\s*\{[^}]*color:\s*var\(--active-signal-highlight\)/.test(activeSignal) &&
    !/background-clip:\s*text/.test(activeSignal),
  'Active phrases must use solid text, including when motion is disabled',
);
assert(
  /\.composer-shell\.is-running\s*\{[^}]*border-color:[^;]*var\(--composer-mode-accent\)/.test(composer),
  'Running turns must retain the agent colour on the composer border',
);
assert(!/drop-shadow|conic-gradient|infinite/.test(composer), 'The composer must settle without an orbit or glow');
assert(
  /\.work-process-subagent-dots\.is-active > span\s*\{[^}]*animation:\s*subagent-start var\(--transition-slow\);/.test(
    subagent,
  ),
  'The delegation signal must settle after its initial fade',
);

console.log('[work-process] OK');
