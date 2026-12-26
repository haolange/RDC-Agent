import { missingWorkProcessMotion } from './lib/workProcessMotion.mjs';

const missing = missingWorkProcessMotion();
if (missing.length) throw new Error('[work-process] Missing motion: ' + missing.join(', '));
console.log('[work-process] OK');
