// Starts Vitest from the project's real path. On Windows a terminal may give the drive letter in lower case (c:\…);
// Vitest then loads itself twice, once per spelling, and every suite fails with "Cannot read properties of undefined
// (reading 'config')". realpathSync.native spells the path as the file system does, so the tests run the same from any
// terminal. Arguments go through to Vitest (npm test -- some.test.ts).
import { realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const root = realpathSync.native(join(import.meta.dirname, '..'));
const vitest = join(dirname(createRequire(join(root, 'package.json')).resolve('vitest/package.json')), 'vitest.mjs');
const { status } = spawnSync(process.execPath, [vitest, ...process.argv.slice(2)], { cwd: root, stdio: 'inherit' });
process.exit(status ?? 1);
