/**
 * Loads application TypeScript sources into a script, so scripts check records with the same schemas and redact with
 * the same rules as the application instead of keeping copies.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../register-ts-source.cjs');

/** A module under `src/`, named without its extension. */
export const appSource = (modulePath) => require(`../../src/${modulePath}`);
