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

// Exports the compiled contract. `npm run compile` writes the compiler output to
// contract/managed/registry. Unlike the other examples, this directory is
// committed: the Vercel build has no Compact compiler, so the UI build copies
// the keys and ZKIR from here (see ../vercel.json).
//
// This file also runs in the browser (the API layer imports it), so it must not
// import any `node:*` module. Node code that needs the absolute key directory
// uses `zkConfigPath` from src/providers.ts.

// Summary of this file:
// This is the entry point for the agent registry contract (the programme that
// runs on the Midnight blockchain). It brings together the compiled contract
// code, the private input helpers (called witnesses), and the compiled proof
// files, then shares them so the rest of the project can use them from one
// place.

// Bring in CompiledContract from Midnight's library. It bundles the contract
// code, its private input helpers, and its compiled files into one package.
import { CompiledContract } from '@midnight-ntwrk/midnight-js-protocol/v9/compact-js';
// Bring in the Contract blueprint created when the Compact contract was
// translated into files that JavaScript can run.
import { Contract } from './managed/registry/contract/index.js';
// Bring in the witness functions from witnesses.ts. A witness supplies
// private data (the agent owner's secret key) to a zero-knowledge proof (a
// cryptographic check that proves something is true without revealing the
// secret) so that the secret never reaches the blockchain.
import { witnesses } from './witnesses.js';

// Share the generated contract code and data shapes from the compiled output
// so other parts of the project (such as the API layer) can import them from
// this file.
export {
  // The compiled contract blueprint itself.
  Contract,
  // A function that reads the contract's public on-chain state (the map of
  // registered agents and the next agent ID counter).
  ledger,
  // Contract functions that run locally without changing anything on the
  // blockchain (here, turning a secret key into its public owner hash, a
  // one-way fingerprint of the key).
  pureCircuits,
  // A TypeScript type (a description of data shape checked before the code
  // runs) for the private input functions the contract expects.
  type Witnesses,
  // A TypeScript type describing the shape of the public on-chain data.
  type Ledger,
  // A TypeScript type describing the contract actions that interact with
  // on-chain state or prove ownership (register, updateRecord, and
  // verifyOwnership).
  type ImpureCircuits,
  // A TypeScript type describing the local-only contract functions
  // (ownerCommitment).
  type PureCircuits,
} from './managed/registry/contract/index.js';
// Share the private state helpers from witnesses.ts alongside the contract.
export {
  // The witness functions that hand the owner's secret key to proofs locally.
  witnesses,
  // A helper function that wraps a 32-byte secret key into the local private
  // state object kept off chain.
  createRegistryPrivateState,
  // A TypeScript type describing the shape of that local private state object.
  type RegistryPrivateState,
} from './witnesses.js';

// Build and share the ready-to-use registry contract package.
// CompiledContract.make creates a package named 'registry' from the Contract
// blueprint, and .pipe passes it through two setup steps in order.
export const CompiledRegistryContract = CompiledContract.make('registry', Contract).pipe(
  // Attach the witness functions so the contract can fetch the owner's secret
  // key locally when creating a zero-knowledge proof.
  CompiledContract.withWitnesses(witnesses),
  // Point the package at the folder where the Compact compiler saved the
  // proof keys and compiled circuit files (the contract functions turned into
  // provable steps).
  CompiledContract.withCompiledFileAssets('./managed/registry'),
);
