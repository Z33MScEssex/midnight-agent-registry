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
// Licence header carried over from the Midnight leaderboard template that this project started from.

// The main purpose of this file is to hold network configurations. Add configs for new networks
// (such as Preprod) and modify the code in getConfig() to set `const network` appropriately
// Define and export the shape of a network settings object so other files can share the same structure.
// Each field below holds a string (a piece of text).
export type NetworkConfig = {
  // Short name of the Midnight network, such as 'preview' or 'preprod'.
  networkId: string;
  // Web address (HTTP or HTTPS URL) of the Midnight indexer, which lets the code read public data from the blockchain.
  indexer: string;
  // WebSocket address (a live two-way connection starting with ws:// or wss://) for the same indexer.
  indexerWS: string;
  // Web address of the Midnight blockchain node, which receives and processes transactions.
  node: string;
  // WebSocket address for live communication with the Midnight node.
  nodeWS: string;
  // Web address of the proof server, which builds zero-knowledge proofs (mathematical proofs that check private inputs without revealing them).
  proofServer: string;
  // Human-facing faucet page for topping up test wallets. Not a programmatic
  // drip endpoint — the tests assume seeds in .env.<network> are pre-funded.
  // Web address of the faucet page where a person can request free test tokens, or an empty string if there is none.
  faucet: string;
};

// depends on docker config in compose.yml running
// Settings for a private Midnight network running only on this computer inside Docker containers.
export const LOCAL_CONFIG: NetworkConfig = {
  // Midnight's name for a local development network.
  networkId: 'undeployed',
  // Address of the local indexer's GraphQL endpoint (a query interface for reading chain data). 127.0.0.1 means this computer only.
  indexer: 'http://127.0.0.1:8088/api/v4/graphql',
  // WebSocket address for the same local indexer.
  indexerWS: 'ws://127.0.0.1:8088/api/v4/graphql/ws',
  // Address of the local Midnight node on port 9944.
  node: 'http://127.0.0.1:9944',
  // WebSocket address for the same local Midnight node.
  nodeWS: 'ws://127.0.0.1:9944',
  // Read the proof server address from the MIDNIGHT_PROOF_SERVER environment variable (a setting passed from the terminal).
  // If it is not set, fall back (using ??) to port 6300 on this computer so private proof inputs stay local.
  proofServer: process.env['MIDNIGHT_PROOF_SERVER'] ?? 'http://127.0.0.1:6300',
  // Leave the faucet blank because a local network has no public faucet website.
  faucet: '',
};

// Settings for Midnight's public Preview test network, which is hosted by Midnight and needs no API token.
export const PREVIEW_CONFIG: NetworkConfig = {
  // Network identifier for Midnight Preview.
  networkId: 'preview',
  // Public HTTPS address for querying the Preview indexer.
  indexer: 'https://indexer.preview.midnight.network/api/v4/graphql',
  // Encrypted WebSocket address (wss://) for live updates from the Preview indexer.
  indexerWS: 'wss://indexer.preview.midnight.network/api/v4/graphql/ws',
  // Public HTTPS address of the Preview RPC node (RPC means Remote Procedure Call, a way to send commands to a remote server).
  node: 'https://rpc.preview.midnight.network',
  // Encrypted WebSocket address of the Preview node.
  nodeWS: 'wss://rpc.preview.midnight.network',
  // Use the MIDNIGHT_PROOF_SERVER environment variable if set, otherwise use the local proof server on port 6300.
  proofServer: process.env['MIDNIGHT_PROOF_SERVER'] ?? 'http://127.0.0.1:6300',
  // Web address of the Preview faucet for requesting free test tNIGHT tokens.
  faucet: 'https://midnight-tmnight-preview.nethermind.dev/',
};

// Preprod goes through Blockfrost. Blockfrost rejects every request without a
// project token, and the SDK's indexer, wallet and node clients only take URLs,
// so the token rides along as a `project_id` query parameter. It is read from
// BLOCKFROST_PROJECT_ID (set it in the gitignored repo-root .env.preprod) and
// must never be written into a source file.
// Helper function that adds a Blockfrost project token to the end of a web address.
// Blockfrost is the service that hosts Preprod endpoints and checks this token on every request.
function withBlockfrostKey(url: string, projectId: string): string {
  // Pick '&' if the URL already has a '?' query section, or '?' if it does not.
  const sep = url.includes('?') ? '&' : '?';
  // Append 'project_id=' and the token. encodeURIComponent turns any special characters in the token into URL-safe text.
  return `${url}${sep}project_id=${encodeURIComponent(projectId)}`;
}

// Built on demand rather than at import time so it sees the env that vitest
// loads from .env.preprod.
// Build and return the settings for Midnight's Preprod test network when called.
// Making this a function instead of a fixed constant lets it read settings after Vitest (the test runner) loads .env.preprod.
export function preprodConfig(): NetworkConfig {
  // Read the Blockfrost project token from the environment and strip any leading or trailing spaces.
  // The '?.' operator safely skips trim() if the variable is missing instead of causing an error.
  const projectId = process.env['BLOCKFROST_PROJECT_ID']?.trim();
  // Stop immediately with an error message if the token is missing or blank.
  // A gitignored file is one that Git skips when uploading code, so secrets stay off the repository.
  if (!projectId) {
    throw new Error(
      'BLOCKFROST_PROJECT_ID is not set. Add it to the repo-root .env.preprod ' +
        '(gitignored) or export it in your shell.',
    );
  }
  // Return the Preprod network settings, with the Blockfrost token added to each Blockfrost address.
  return {
    // Network identifier for Midnight Preprod.
    networkId: 'preprod',
    // Blockfrost HTTPS address for the Preprod indexer, with the project token attached.
    indexer: withBlockfrostKey('https://midnight-preprod.blockfrost.io/api/v0', projectId),
    // Blockfrost WebSocket address for the Preprod indexer, with the project token attached.
    indexerWS: withBlockfrostKey('wss://midnight-preprod.blockfrost.io/api/v0/ws', projectId),
    // Blockfrost HTTPS address for the Preprod RPC node, with the project token attached.
    node: withBlockfrostKey('https://rpc.midnight-preprod.blockfrost.io', projectId),
    // Blockfrost WebSocket address for the Preprod RPC node, with the project token attached.
    nodeWS: withBlockfrostKey('wss://rpc.midnight-preprod.blockfrost.io', projectId),
    // Use MIDNIGHT_PROOF_SERVER if set, otherwise use the local proof server on port 6300.
    proofServer: process.env['MIDNIGHT_PROOF_SERVER'] ?? 'http://127.0.0.1:6300',
    // Web address of the Preprod faucet for requesting test tokens.
    faucet: 'https://midnight-tmnight-preprod.nethermind.dev/',
  };
}

// A network that exists only in env: e.g. a private or short-lived network whose
// endpoints arrive late. Set these in the gitignored repo-root .env.custom (see
// .env.custom.example), or in the file named by MIDNIGHT_ENV_FILE, which is
// layered on top of it (vitest.config.ts). Built on demand so it sees that env.
// Build and return settings for a custom network defined entirely through environment variables.
export function customConfig(): NetworkConfig {
  // List the five environment variable names that must be set for a custom network.
  // 'as const' tells TypeScript to treat this list as fixed and read-only.
  const required = [
    'MIDNIGHT_NETWORK_ID',
    'MIDNIGHT_NODE',
    'MIDNIGHT_NODE_WS',
    'MIDNIGHT_INDEXER',
    'MIDNIGHT_INDEXER_WS',
  ] as const;
  // Helper function that reads an environment variable, trims extra spaces, and turns an empty value into undefined (meaning not set).
  const value = (name: string): string | undefined => process.env[name]?.trim() || undefined;
  // Check the required list and collect any setting names that are missing or empty.
  const missing = required.filter((name) => value(name) === undefined);
  // If any required setting is missing, stop with an error listing the exact names that must be supplied.
  if (missing.length > 0) {
    throw new Error(
      `MIDNIGHT_NETWORK=custom needs ${missing.join(', ')}. Set them in the repo-root ` +
        '.env.custom (see .env.custom.example), in the file named by MIDNIGHT_ENV_FILE, ' +
        'or in your shell.',
    );
  }
  // Return the custom network settings. The '!' mark tells TypeScript these required values are guaranteed to exist after the check above.
  return {
    // The custom network's identifier.
    networkId: value('MIDNIGHT_NETWORK_ID')!,
    // The custom indexer's web address.
    indexer: value('MIDNIGHT_INDEXER')!,
    // The custom indexer's WebSocket address.
    indexerWS: value('MIDNIGHT_INDEXER_WS')!,
    // The custom node's web address.
    node: value('MIDNIGHT_NODE')!,
    // The custom node's WebSocket address.
    nodeWS: value('MIDNIGHT_NODE_WS')!,
    // Optional proof server address; falls back to the local proof server on port 6300 if not set.
    proofServer: value('MIDNIGHT_PROOF_SERVER') ?? 'http://127.0.0.1:6300',
    // Optional faucet page address; falls back to an empty string if not set.
    faucet: value('MIDNIGHT_FAUCET') ?? '',
  };
}

// Main entry point used by the rest of the project to choose which Midnight network to connect to.
export function getConfig(): NetworkConfig {
  // Read the MIDNIGHT_NETWORK environment variable, defaulting to 'local' if none was set.
  const network = process.env['MIDNIGHT_NETWORK'] ?? 'local';
  // Match the chosen network name and return its settings object.
  switch (network) {
    // Use the local Docker network settings.
    case 'local':
      return LOCAL_CONFIG;
    // Use the public Preview test network settings.
    case 'preview':
      return PREVIEW_CONFIG;
    // Build and return the Preprod settings using the Blockfrost project token.
    case 'preprod':
      return preprodConfig();
    // Build and return the custom network settings from environment variables.
    case 'custom':
      return customConfig();
    // If the network name is not one of the four supported options, stop with a clear error message.
    default:
      throw new Error(
        `Unknown network: ${network}. Supported: 'local', 'preview', 'preprod', 'custom'.`,
      );
  }
}
