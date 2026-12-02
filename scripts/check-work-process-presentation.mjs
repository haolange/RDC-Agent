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

// Active-signal animation invariants (behavioral tests live in workProcessPresentation.behavior.test.ts).
const activeSignalStyles = read('src/renderer/styles/design-motion.css').replace(/\s+/g, ' ');
assert(
  /@keyframes active-signal-shimmer \{\s*0% \{ background-position: 100% 0; \}\s*100% \{ background-position: -100% 0; \}\s*\}/.test(
    activeSignalStyles,
  ),
  'active signal keyframes must be a continuous 100% to -100% sweep with no hold',
);
assert(!activeSignalStyles.includes('prefers-reduced-motion'), 'core motion must not depend on OS preferences');
assert(!activeSignalStyles.includes('data-reduce-motion'), 'core motion must not have a settings override');

console.log('[work-process] OK');
