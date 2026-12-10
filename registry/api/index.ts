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

// Modified 2026-11-26 for agent_registry: leaderboard calls swapped for register, updateRecord, lookup.

// Shared logic for the registry contract. Platform-agnostic; must not import any `node:*` module.
// The licence header above is from Midnight's example leaderboard template, which this file was adapted from.
// This file is kept free of Node.js-only modules so the same code can run both on a server and in a web browser.

// Bring in ContractAddress (the type for a contract's on-chain address) and ContractState (a tool to unpack raw contract data) from Midnight's version 9 runtime.
import { type ContractAddress, ContractState } from '@midnight-ntwrk/midnight-js-protocol/v9/compact-runtime'; // address type, state decoder
// Bring in ContractStateRead, which describes the raw data returned by Midnight's indexer (the service that reads public blockchain data).
import { type ContractStateRead } from '@midnight-ntwrk/midnight-js-types'; // what the indexer returns
// Bring in helpers to publish a brand new contract (deployContract) or connect to an existing one (findDeployedContract).
import { deployContract, findDeployedContract } from '@midnight-ntwrk/midnight-js-contracts'; // deploy and join
// Bring in the Logger type from the pino library so callers can optionally pass a logging tool to record status messages.
import { type Logger } from 'pino'; // optional logging
// Bring in Observable (a live stream of updates over time) and map (a helper that transforms each update in that stream) from the rxjs library.
import { map, type Observable } from 'rxjs'; // live state stream
// Bring in our compiled registry contract, a helper to build private state from a secret key, the ledger decoder function, and the Ledger data type.
import { CompiledRegistryContract, createRegistryPrivateState, ledger, type Ledger } from '../contract/index.js'; // our contract
// Bring in the shared data shapes and the private-state storage key name from common-types.ts in this folder.
import {
  type AgentEntry,
  type DeployedRegistryContract,
  type RegistryDerivedState,
  type RegistryProviders,
  registryPrivateStateKey,
} from './common-types.js';

/** The fields an agent publishes (everything but the ID and owner). */
// Define an interface (a blueprint listing the required fields of an object) for the details an agent submits when registering or updating.
// "export" makes this blueprint available to other files.
export interface AgentFields {
  // The agent's display name, stored as plain text (string).
  name: string;
  // A short plain-text description of what the agent does.
  description: string;
  // Plain text listing what the agent can do (for example "DATA,PAYMENT").
  capabilities: string;
  // The agent's version label as plain text (for example "1.0.0").
  version: string;
  // The web address (URL) where other agents can download this agent's Agent Card.
  endpoint: string;
  // The price per call in the smallest token unit. Uses bigint (a whole number type with no size limit) so large prices are never rounded.
  price: bigint;
}

// Bytes to hex without node:crypto or Buffer, so the file stays browser-safe (OURS; template used utils.toHex).
// Convert a list of raw bytes (Uint8Array) into a hexadecimal string (base-16 text using 0 to 9 and a to f).
// Each byte is turned into two characters with a leading zero if needed, then all pieces are joined together.
const toHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** Topic 8 "Decode the public state": decodeLedger, unchanged. */
// Convert raw public contract data from the indexer into a structured Ledger object that our code can read.
export const decodeLedger = (read: ContractStateRead): Ledger => {
  // Check that the data uses Midnight's Ledger 9 ("v9") format; stop with an error if it does not.
  if (read.contractState.era !== 'v9') throw new Error('expected a Ledger 9 contract state');
  // Deserialise (unpack from raw bytes) the v9 contract state and pass its data to our contract's ledger helper.
  return ledger(read.contractState.deserialize({ v9: ContractState }).data);
};

// One map entry to a plain record (OURS, field copy).
// Turn one entry from the on-chain "agents" map into a plain AgentEntry object.
// The long TypeScript type for "r" asks TypeScript to work out the exact record shape returned by looking up a key in the ledger's agents map.
const toEntry = (key: bigint, r: Ledger['agents'] extends { lookup(k: bigint): infer V } ? V : never): AgentEntry => ({
  // Convert the agent's numeric ID from bigint to a standard JavaScript number.
  id: Number(key),
  // Copy the agent's plain-text fields and price straight from the on-chain record.
  name: r.name,
  description: r.description,
  capabilities: r.capabilities,
  version: r.version,
  endpoint: r.endpoint,
  price: r.price,
  // Convert the 32-byte owner commitment hash from raw bytes into a readable hexadecimal string.
  ownerHash: toHex(r.ownerHash),
});

/** Topic 8 deriveState pattern: iterate the map to list every agent, sorted by ID. */
// Build a complete, easy-to-read snapshot of the whole registry from the decoded ledger state.
export const deriveState = (ledgerState: Ledger): RegistryDerivedState => {
  // Start with an empty list to collect every agent record.
  const agents: AgentEntry[] = [];
  // Loop through every ID and record in the on-chain agents map, convert each one with toEntry, and add it to the list.
  for (const [key, record] of ledgerState.agents) agents.push(toEntry(key, record)); // walk the map
  // Sort the list from lowest ID to highest ID, because the on-chain map does not return items in the order they were added.
  agents.sort((a, b) => a.id - b.id); // map order is not insertion order
  // Return the total number of IDs handed out so far (as a standard number) together with the sorted list of agents.
  return { agentCount: Number(ledgerState.nextId), agents };
};

/** Topic 8 single-key read: member then lookup, without walking the map. Undefined if no such agent. */
// Look up a single agent by its ID without looping through the whole map.
// First checks if the ID exists using member(id); if so, fetches and converts that record, otherwise returns undefined (not found).
export const lookupAgent = (ledgerState: Ledger, id: bigint): AgentEntry | undefined =>
  ledgerState.agents.member(id) ? toEntry(id, ledgerState.agents.lookup(id)) : undefined;

/** API for a deployed registry. Create with RegistryAPI.deploy() or RegistryAPI.join(). */
// Main class for talking to a deployed registry contract on the blockchain.
export class RegistryAPI {
  // The constructor sets up a new RegistryAPI object.
  // It is marked "private" so callers must use RegistryAPI.deploy() or RegistryAPI.join() below instead of calling "new RegistryAPI()" directly.
  private constructor(
    // Public read-only handle to the deployed contract, used to send contract calls.
    public readonly deployedContract: DeployedRegistryContract,
    // Private bundle of Midnight providers (tools for talking to the indexer, wallet and proof server).
    private readonly providers: RegistryProviders,
    // Optional logging tool; the "?" means callers may leave it out.
    private readonly logger?: Logger,
  ) {
    // Save the contract's public on-chain address from its deployment transaction data.
    this.deployedContractAddress = deployedContract.deployTxData.public.contractAddress; // where it lives
    // Create a live stream (Observable) of the registry's public state.
    // Whenever the indexer reports a new latest state for this contract, pipe(map(...)) decodes it and turns it into a sorted agent list.
    this.state$ = providers.publicDataProvider // live view of the registry, as in the template
      .contractStateObservable(this.deployedContractAddress, { type: 'latest' })
      .pipe(map(({ value }) => deriveState(decodeLedger(value))));
  }

  // Declare the contract address and live state stream as read-only properties so outside code can read them but not overwrite them.
  readonly deployedContractAddress: ContractAddress;
  readonly state$: Observable<RegistryDerivedState>;

  /** Reads the current public ledger once from the indexer (template test's queryLedger). */
  // Fetch a one-off snapshot of the contract's public state from Midnight's indexer.
  // "async" and "Promise" mean this waits for a network response without blocking other code. Reading from the indexer is free and needs no wallet.
  async readLedger(): Promise<Ledger> {
    // Ask the indexer for the current raw state stored at this contract's address.
    const read = await this.providers.publicDataProvider.queryContractState(this.deployedContractAddress);
    // Stop with an error if the indexer has no state for this contract address.
    if (!read) throw new Error('registry state not found on the indexer');
    // Unpack the raw state into a readable Ledger object and return it.
    return decodeLedger(read);
  }

  /** Registers an agent and returns its new ID (the circuit's return value). */
  // Publish a new agent record to the on-chain registry and return the new numeric ID assigned to it.
  async register(f: AgentFields): Promise<bigint> {
    // If a logger was provided (the "?." safely skips this step if not), log the agent's name and endpoint.
    this.logger?.info({ name: f.name, endpoint: f.endpoint }, 'Registering agent');
    // Send a blockchain transaction calling the contract's "register" circuit (a contract function backed by a zero-knowledge proof) with all six agent fields.
    const tx = await this.deployedContract.callTx.register(f.name, f.description, f.capabilities, f.version, f.endpoint, f.price);
    // Return the new 64-bit integer ID that the contract created and handed back in the transaction's private result.
    return tx.private.result; // the Uint<64> the circuit returned
  }

  /** Replaces an agent's record. Fails with "not the owner" unless this key registered it. */
  // Replace the details of an existing agent record on chain. Returns Promise<void>, meaning it finishes with no return value.
  async updateRecord(id: bigint, f: AgentFields): Promise<void> {
    // Log the agent ID and updated endpoint if a logger was provided.
    this.logger?.info({ id, endpoint: f.endpoint }, 'Updating agent');
    // Send a transaction calling the contract's "updateRecord" circuit. The contract checks the caller's secret key against the stored ownerHash and rejects anyone else.
    await this.deployedContract.callTx.updateRecord(id, f.name, f.description, f.capabilities, f.version, f.endpoint, f.price);
  }

  /** Proves this key owns a record, revealing nothing about the key. */
  // Prove on chain that the caller holds the secret key for a given agent ID without exposing the key itself.
  async verifyOwnership(id: bigint): Promise<void> {
    // Log the agent ID being verified if a logger was provided.
    this.logger?.info({ id }, 'Proving ownership');
    // Send a transaction calling the contract's "verifyOwnership" circuit, which checks the zero-knowledge proof of ownership.
    await this.deployedContract.callTx.verifyOwnership(id);
  }

  /** Deploys a new registry contract. */
  // Publish a brand new registry contract to the blockchain and return a RegistryAPI ready to use it.
  // "static" means you call this directly on the RegistryAPI class before an instance exists.
  static async deploy(providers: RegistryProviders, secretKey: Uint8Array, logger?: Logger): Promise<RegistryAPI> {
    // Deploy our compiled contract and store the caller's secret key in local private state under registryPrivateStateKey so the key never goes on chain.
    const deployedContract = await deployContract(providers, {
      compiledContract: CompiledRegistryContract,
      privateStateId: registryPrivateStateKey,
      initialPrivateState: createRegistryPrivateState(secretKey),
    });
    // Log the newly deployed contract's blockchain address if a logger was provided.
    logger?.info({ address: deployedContract.deployTxData.public.contractAddress }, 'Deployed registry');
    // Wrap the deployed contract in a new RegistryAPI object and return it.
    return new RegistryAPI(deployedContract, providers, logger);
  }

  /** Joins an existing registry contract. */
  // Connect to a registry contract that is already published at a known contractAddress, and return a RegistryAPI for it.
  static async join(
    providers: RegistryProviders,
    contractAddress: ContractAddress,
    secretKey: Uint8Array,
    logger?: Logger,
  ): Promise<RegistryAPI> {
    // Look up the existing contract at contractAddress, pair it with our compiled contract, and store the caller's secret key in local private state.
    const deployedContract = await findDeployedContract(providers, {
      contractAddress,
      compiledContract: CompiledRegistryContract,
      privateStateId: registryPrivateStateKey,
      initialPrivateState: createRegistryPrivateState(secretKey),
    });
    // Log the address of the contract we joined if a logger was provided.
    logger?.info({ address: contractAddress }, 'Joined registry');
    // Wrap the found contract in a new RegistryAPI object and return it.
    return new RegistryAPI(deployedContract, providers, logger);
  }
}

// Re-export everything from common-types.ts so other files can import both the API and the shared types from this single file.
export * from './common-types.js';
