/**
 * A worker for the Job Object helper's Windows tests (#175, Task 4b). Run as
 * `process.execPath tests/fixtures/dump-argv-env.ts <outFile> [args...]`: it
 * writes the args after `outFile` and its environment's names to `outFile`
 * as JSON, then exits. The file doubles as a start marker.
 */
import { writeFileSync } from 'node:fs';

const [outFile, ...args] = process.argv.slice(2);
if (outFile === undefined) process.exit(2);
writeFileSync(outFile, JSON.stringify({ args, envNames: Object.keys(process.env) }));
