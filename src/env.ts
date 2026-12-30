// Loads the optional, gitignored `.env` of the harness folder (e.g. RANCHER_HARNESS_CONFIG) before anything reads
// the environment. Variables already set in the shell win; those of the settings too (settings/Environment.ts).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { addFromFile } from './settings/Environment.ts';

const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.env');

if (fs.existsSync(file)) {
  const shell = new Set(Object.keys(process.env));

  process.loadEnvFile(file);
  addFromFile(Object.keys(process.env).filter((k) => !shell.has(k)));
}
