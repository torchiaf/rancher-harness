// Loads the optional, gitignored `.env` of the harness folder (e.g. RANCHER_HARNESS_CONFIG) before anything reads
// the environment. Variables already set in the shell win.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.env');

if (fs.existsSync(file)) {
  process.loadEnvFile(file);
}
