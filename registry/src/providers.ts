// This file is part of example-leaderboard.
// Modified 2026-11-26 for agent_registry: names changed.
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

// This file builds the "providers" that the registry contract needs to work
// with the Midnight blockchain. A provider is a helper service that handles
// one job, such as reading public chain data, saving private data locally, or
// asking a proof server to build a zero-knowledge proof.
// Returns the providers in an object which can be created for each user's individual tests
// Bring in two wrapper functions from Midnight.js. They tag a wallet and a
// transaction submitter as working with Ledger 9 (the version of Midnight's
// blockchain rules used by this project).
import {
  createLedger9MidnightProvider,
  createLedger9WalletProvider,
} from '@midnight-ntwrk/midnight-js-types';
// Bring in the helper that reads public blockchain data from Midnight's
// indexer (a server that watches the chain and serves its public records).
import { indexerPublicDataProvider } from '@midnight-ntwrk/midnight-js-indexer-public-data-provider';
// Bring in the helper that talks over HTTP (the standard web protocol) to the
// local proof server to create zero-knowledge proofs (checks that prove a rule
// was followed without revealing secret data).
import { httpClientProofProvider } from '@midnight-ntwrk/midnight-js-http-client-proof-provider';
// Bring in the helper that loads compiled contract files from disk in Node.js.
import { NodeZkConfigProvider } from '@midnight-ntwrk/midnight-js-node-zk-config-provider';
// Bring in the helper that saves private contract data (such as an owner's
// secret key) in a local database on this computer instead of on chain.
import { levelPrivateStateProvider } from '@midnight-ntwrk/midnight-js-level-private-state-provider';
// Bring in a built-in Node.js helper that turns a file URL (starting with
// file://) into an ordinary file path on disk.
import { fileURLToPath } from 'node:url';
// Bring in the TypeScript type (a description of a data shape used to check
// the code) for this project's wallet wrapper.
import { type MidnightWalletProvider } from './wallet.js';
// Bring in the TypeScript type for network settings (the addresses of the
// indexer, node, and proof server).
import { type NetworkConfig } from './config.js';
// Bring in the TypeScript types for this contract's circuit names and its full
// bundle of providers.
import { type RegistryCircuitKeys, type RegistryProviders } from '../api/index.js';

/** The compiler output directory, which holds the circuits' keys and ZKIR. */
// Find the full folder path to the compiled registry contract files, relative
// to this file's location. "Circuits" are the contract's zero-knowledge
// functions, and "ZKIR" is the compiled format the proof server reads. Export
// this path so other files in the project can reuse it.
export const zkConfigPath = fileURLToPath(new URL('../contract/managed/registry', import.meta.url));

// How long a built transaction stays valid, in seconds (Midnight.js 5's
// `config.ttlSeconds`).
// Read the transaction expiry time from the MIDNIGHT_TX_TTL_SECONDS
// environment variable (a setting passed in from outside the program). If it
// is not set, fall back to 3600 seconds (one hour) and turn it into a number.
const TX_TTL_SECONDS = Number(process.env['MIDNIGHT_TX_TTL_SECONDS'] ?? 3600);

// Build one provider set per wallet. The random suffix keeps each set's
// private-state store separate: several sets are built in the same
// millisecond, so a timestamp alone would collide.
// Define and export a function that takes a wallet and a network configuration
// and returns all the providers the registry contract needs.
export function buildProviders(wallet: MidnightWalletProvider, config: NetworkConfig): RegistryProviders {
  // Create the provider that loads this contract's compiled circuit files from
  // the folder above. Save it in a variable because both the returned object
  // and the proof provider below need to use it.
  const zkConfigProvider = new NodeZkConfigProvider<RegistryCircuitKeys>(zkConfigPath);
  // Return the complete bundle of providers and settings as one object.
  return {
    // Set up local private storage on disk to keep secret contract data off
    // chain.
    privateStateProvider: levelPrivateStateProvider({
      // Build a unique name for this local database using the current time in
      // milliseconds plus six random letters and digits, so two provider sets
      // created at the same instant do not clash.
      privateStateStoreName: `registry-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      // this password has requirements (capital/special chars >= 3)
      // Return a fixed test password used to lock the local private-state
      // database. It is chosen to meet the storage library's character rules.
      privateStoragePasswordProvider: () => 'Registry-Test-Password',
      // Tie this local private storage to the wallet by using the wallet's
      // coin public key (a public identifier for that wallet).
      accountId: wallet.getCoinPublicKey(),
    }),
    // Set up the public data provider so the contract can read on-chain state
    // from the indexer.
    publicDataProvider: indexerPublicDataProvider(
      // The indexer's normal web address, used for one-off queries.
      config.indexer,
      // The indexer's WebSocket address, used for live updates from the chain.
      config.indexerWS,
    ),
    // Include the disk-based circuit file loader created earlier.
    zkConfigProvider,
    // Set up the proof provider so the contract can ask the proof server to
    // build zero-knowledge proofs.
    proofProvider: httpClientProofProvider(
      // The web address of the proof server from the network settings.
      config.proofServer,
      // The circuit file loader, so the proof provider can send the compiled
      // circuit data that the proof server needs.
      zkConfigProvider,
    ),
    // Midnight.js 5 providers are tagged with the ledger eras they serve. The
    // wallet is ledger 9 only; these lift it into the tagged interfaces.
    // Wrap the wallet so Midnight.js can use it to balance and sign Ledger 9
    // transactions.
    walletProvider: createLedger9WalletProvider(wallet),
    // Wrap the wallet's submitTx method so Midnight.js can send finished
    // Ledger 9 transactions out to the blockchain network.
    midnightProvider: createLedger9MidnightProvider((tx) => wallet.submitTx(tx)),
    // Pass the network name (such as "preview" or "undeployed") and the
    // transaction expiry time in seconds.
    config: { networkId: config.networkId, ttlSeconds: TX_TTL_SECONDS },
  };
}
