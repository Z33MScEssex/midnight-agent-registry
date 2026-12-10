// Settings file for Vitest, the tool that runs the project's automated tests.
// Load built-in Node.js file tools to check whether a file exists and to read its text.
import { existsSync, readFileSync } from 'node:fs';
// Load a built-in Node.js path tool to join a folder path and a file name into one full path.
import { resolve } from 'node:path';
// Load a built-in Node.js tool to turn a file URL (a web-style file address) into a normal path.
// This repo uses fileURLToPath for paths so folder names with spaces do not break them.
import { fileURLToPath } from 'node:url';
// Load a built-in Node.js helper that parses key=value lines from a settings file.
import { parseEnv } from 'node:util';
// Load Vitest's helper for declaring test settings.
import { defineConfig } from 'vitest/config';
// Load Vite's helper (Vite is the build tool Vitest runs on) to read .env settings files.
import { loadEnv } from 'vite';

// Read the MIDNIGHT_NETWORK environment variable (a setting passed from the terminal).
// If it is not set, fall back to 'local'.
const network = process.env['MIDNIGHT_NETWORK'] ?? 'local';
// Record whether the tests are aimed at a remote network (such as Preview) instead of a local one.
const isRemote = network !== 'local';

// Remote runs read their wallet seeds from a single repo-root .env.<network>,
// so one set of funded wallets serves every example. Shell env still wins over
// file values. Generate the file with `npm run wallets:new` from the repo root.
// LOCAL CHANGE (2026-11-26): env files live in this folder, not a monorepo root two levels up.
// Work out the full folder path of this settings file.
// import.meta.url is this file's address, './' means its folder, and fileURLToPath converts it to a normal path.
const repoRoot = fileURLToPath(new URL('./', import.meta.url));
// MIDNIGHT_ENV_FILE names one more env file (relative to the repo root), read
// after .env.<network>, so its values win over that file's. It lets one network
// switch endpoint sets without editing code, e.g. a second endpoint set on
// top of the seeds in .env.custom.
// Read the optional MIDNIGHT_ENV_FILE setting from the terminal, if one was provided.
const envFile = process.env['MIDNIGHT_ENV_FILE'];
// Define a helper that reads an extra settings file and returns a table of setting names and text values.
// It skips any setting already set in the terminal so terminal values still win.
function readEnvFile(name: string): Record<string, string> {
  // Build the full path to the named settings file inside this folder.
  const file = resolve(repoRoot, name);
  // Stop straight away with a clear error message if that file does not exist.
  if (!existsSync(file)) throw new Error(`MIDNIGHT_ENV_FILE=${name}, but ${file} does not exist.`);
  // Read the file as UTF-8 text (standard text encoding) and parse its key=value lines into an object.
  const parsed = parseEnv(readFileSync(file, 'utf8')) as Record<string, string>;
  // Keep only settings that are not already defined in process.env (the terminal environment), then return them.
  return Object.fromEntries(Object.entries(parsed).filter(([key]) => process.env[key] === undefined));
}
// For remote network runs, load settings from .env.<network> in this folder.
// Passing '' tells loadEnv to include every setting name, not just ones with a special prefix.
// If MIDNIGHT_ENV_FILE was set, merge its settings on top so they override the first file.
// For local runs, use an empty object so no settings are loaded from files.
const envFromFile = isRemote
  ? { ...loadEnv(network, repoRoot, ''), ...(envFile ? readEnvFile(envFile) : {}) }
  : {};

// Export the configuration so Vitest uses these settings whenever tests run.
export default defineConfig({
  // All test-runner options live inside the test block.
  test: {
    // Run tests in Node.js (the server-side JavaScript runtime) rather than a simulated browser.
    environment: 'node',
    // Make Vitest's test functions (such as describe, it and expect) available without importing them in every file.
    globals: true,
    // Supply the settings loaded from files above as environment variables during test runs.
    env: envFromFile,
    // Allow each individual test up to 10 minutes (10 times 60,000 milliseconds) to finish.
    testTimeout: 10 * 60_000,
    // A remote wallet build plus the faucet funding gate needs far longer than
    // a local devnet's beforeAll.
    // Allow setup and teardown hooks (steps that run before or after tests) up to 150 minutes remotely, or 15 minutes locally.
    hookTimeout: isRemote ? 150 * 60_000 : 15 * 60_000,
    // Find test files anywhere inside the src folder whose names end with .test.ts.
    include: ['src/**/*.test.ts'],
    // Use Vitest's standard terminal output format to display test results.
    reporters: ['default'],
    // Run tests one after another instead of at the same time.
    sequence: { concurrent: false },
    // Send console log output straight to the terminal instead of letting Vitest capture and hold it.
    disableConsoleIntercept: true,
  },
});
