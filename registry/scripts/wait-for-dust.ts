// This file is part of example-leaderboard.
// Copyright (C) Midnight Foundation
// SPDX-License-Identifier: Apache-2.0
// Licensed under the Apache License, Version 2.0 (the "License");
// You may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// https://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// Block until Alice has ≥1 spendable DUST coin. syncWallet's
// progress.isStrictlyComplete() means "synced to chain tip", not "wallet has
// funds" — on a fresh devnet it returns at block 0/1 with zero coins, so
// the first tx fails with Wallet.InsufficientFunds. Passing the indexer also
// waits for the first block after genesis: until then the DUST is valued at
// the genesis timestamp, when it is worth 0.

// In plain terms, this script pauses until Alice's test wallet has spendable
// DUST (the resource used to pay transaction fees on Midnight). A "devnet" is a
// private local copy of the blockchain used for testing, "genesis" is its very
// first block, and the "indexer" is a service that reads and serves blockchain
// data. Catching up to the latest block ("synced to chain tip") is not enough
// on its own, because a brand-new local chain has no spendable DUST yet.

// Load pino, a logging tool used to print progress, warnings and errors to the
// terminal.
import pino from 'pino';
// Import the EnvironmentConfiguration type (a description of the data shape)
// from Midnight's testkit library so TypeScript can check our network settings.
import type { EnvironmentConfiguration } from '@midnight-ntwrk/testkit-js';
// Import getConfig from this project's config file to load the active network
// settings (such as local, preview, preprod or custom).
import { getConfig } from '../src/config.js';
// Import the wallet class and two helper functions from this project's wallet
// file. They build a wallet, catch it up with the chain, and wait for DUST.
import { MidnightWalletProvider, syncWallet, waitForDust } from '../src/wallet.js';

// Local devnet genesis seed (template).
// A seed is a secret string of characters that creates a wallet's keys. This
// fixed seed belongs to "Alice", a test wallet funded from the first block of
// the local development blockchain.
const ALICE_SEED = '0000000000000000000000000000000000000000000000000000000000000001';

// Set up the logger that prints messages to the screen. It uses the LOG_LEVEL
// environment variable (a setting passed in from the terminal) if set, or
// defaults to 'info' (standard status messages). pino-pretty formats each line
// so a person can read it easily.
const logger = pino({
  level: process.env['LOG_LEVEL'] ?? 'info',
  transport: { target: 'pino-pretty' },
});

// Helper function that reads a positive whole number from an environment
// variable, or returns a default fallback value if that variable is not set.
function envInt(name: string, fallback: number): number {
  // Look up the named environment variable as text.
  const raw = process.env[name];
  // If the variable is missing or empty, return the default value.
  if (!raw) return fallback;
  // Turn the text into a number.
  const n = Number(raw);
  // Reject anything that is not a whole number greater than zero, stopping with
  // a clear error message.
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${name} must be a positive integer, got '${raw}'`);
  }
  // Return the checked whole number.
  return n;
}

// Read how many spendable DUST coins to wait for, defaulting to 1 coin.
const minCoins = envInt('WAIT_FOR_DUST_MIN_COINS', 1);
// Read the maximum time to wait in milliseconds, defaulting to 180,000 ms
// (3 minutes).
const timeoutMs = envInt('WAIT_FOR_DUST_TIMEOUT_MS', 180_000);
// Load the network settings (addresses for the node, indexer and proof server)
// for the chosen network, which defaults to 'local'.
const config = getConfig();
// Copy all fields from config into a new object and add walletNetworkId set to
// config.networkId, because the wallet builder expects that field name.
const envConfig: EnvironmentConfiguration = { walletNetworkId: config.networkId, ...config };

// Print a status line showing how many DUST coins the script is waiting for and
// the timeout limit.
logger.info(`Waiting for Alice to have ≥${minCoins} DUST coin(s) (timeout ${timeoutMs}ms)`);

// Build Alice's wallet from her seed and network settings. "await" pauses this
// script until the wallet finishes setting up.
const wallet = await MidnightWalletProvider.build(logger, envConfig, {
  kind: 'seed',
  value: ALICE_SEED,
});
// Start the wallet so it connects to the network and begins reading chain data.
await wallet.start();
// Run the sync and DUST checks inside a try block so that any error is logged
// and the wallet is still shut down cleanly afterwards.
try {
  // Wait until all parts of the wallet (shielded, unshielded and DUST) have
  // caught up with the latest block on the chain, within the timeout.
  await syncWallet(logger, wallet.wallet, timeoutMs);
  // Wait until Alice holds at least minCoins spendable DUST coins and, using
  // the indexer's latest block time, has enough DUST value to spend.
  await waitForDust(logger, wallet.wallet, minCoins, timeoutMs, config.indexer);
} catch (err) {
  // If either wait fails (for example, if the timeout runs out), log the full
  // error details when available, or turn the error into plain text.
  logger.error(`wait-for-dust failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  // Mark the script as failed with exit code 1 so the terminal or any calling
  // script knows it did not succeed.
  process.exitCode = 1;
} finally {
  // Always stop the wallet before exiting, whether the checks passed or failed.
  // If stopping itself raises an error, log a warning instead of crashing.
  await wallet.stop().catch((err: unknown) => logger.warn(`stop() failed: ${String(err)}`));
}
