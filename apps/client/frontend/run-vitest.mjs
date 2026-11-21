import { realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const frontendDir = dirname(fileURLToPath(import.meta.url));
const cliPath = resolve(frontendDir, 'node_modules/vitest/vitest.mjs');
await import(pathToFileURL(realpathSync.native(cliPath)).href);
