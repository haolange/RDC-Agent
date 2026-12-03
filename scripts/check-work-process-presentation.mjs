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
assert(
  activeSignalStyles.includes('animation: active-signal-shimmer 1.6s linear infinite;') &&
    activeSignalStyles.includes('background-size: 200% 100%;') &&
    activeSignalStyles.includes('var(--active-signal-highlight) 36%, transparent'),
  'active signal must sweep a 200% band with a 36% highlight every 1.6s',
);
assert(!activeSignalStyles.includes('prefers-reduced-motion'), 'core motion must not depend on OS preferences');
assert(!activeSignalStyles.includes('data-reduce-motion'), 'core motion must not have a settings override');

// Composer energy orbit: the gradient layer turns a full circle inside the fixed ring, starting at −130° less the
// gradient's 28° lead, so turning the layer equals the start angle the ring's design sweeps through.
const composerMotion = read('src/renderer/features/composer/composer-motion.css').replace(/\s+/g, ' ');
assert(
  /@keyframes composerEnergyOrbit \{ from \{ transform: rotate\(0deg\); \} to \{ transform: rotate\(360deg\); \} \}/.test(
    composerMotion,
  ),
  'composer energy orbit keyframes must turn the gradient layer one full circle',
);
assert(
  /\.composer-energy-sweep \{[^}]*animation: composerEnergyOrbit 2\.85s linear infinite;/.test(composerMotion),
  'composer energy orbit must run 2.85s per circle, linear, without end',
);
assert(
  /conic-gradient\( from calc\(-130deg - 28deg\) at 50% 50%/.test(composerMotion),
  'composer energy gradient must start at -130deg less its 28deg lead',
);
assert(
  /\.composer-energy \{[^}]*mask-composite: exclude;/.test(composerMotion) &&
    !/\.composer-energy-sweep \{[^}]*mask/.test(composerMotion),
  'the ring mask stays fixed on .composer-energy while only the gradient layer turns',
);
assert(!composerMotion.includes('prefers-reduced-motion'), 'composer energy orbit must not depend on OS preferences');

console.log('[work-process] OK');
