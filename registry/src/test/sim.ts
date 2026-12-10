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

// Copied from packages/sim/src/sim.ts and packages/sim/src/privacy.ts in
// midnight-examples so the example only depends on published @midnight-ntwrk
// packages.
//
//
// In-memory deploy-and-call harness for a compiled Compact contract.
//
// Runs the compiler's JS output (contract/managed/<c>/contract/index.js) with
// compact-runtime, so it needs no proof server, node or indexer. Proving keys
// aren't used either: `npm run compile:fast` (--skip-zk) output is enough.
//
// Each call() is its own transaction: a fresh circuit context built from the
// current public state, the current private state and the caller's coin
// public key, the way examples/calculator/ui/src/__tests__/
// calculator-circuits.test.ts does it.
//
// From compact-runtime 0.20 (Compact 0.35) the constructor and circuits are
// async, and createCircuitContext takes one options object; so deploy(),
// call() and expectRejects() here are async too.

// This file provides two sets of local test tools for the smart contract.
// The first half runs the contract in computer memory without needing a live blockchain.
// The second half checks the contract's public state to ensure no secret data has leaked.

// Bring in data types (shapes of data) and helper functions from Midnight's runtime library.
// These let tests set up a contract, run its actions in memory, and generate a sample address.
import {
  type ChargedState,
  type CircuitContext,
  type CircuitResults,
  type ConstructorContext,
  type ConstructorResult,
  createCircuitContext,
  createConstructorContext,
  sampleContractAddress,
} from '@midnight-ntwrk/midnight-js-protocol/v9/compact-runtime';

// Default caller key used in tests when no specific key is chosen.
// It repeats "00" 32 times to make a 32-byte value written in hex (base-16 text).
// "export const" makes this fixed value available to other files.
/** Coin public key used when the test doesn't pick one (hex, 32 bytes). */
export const SIM_COIN_PUBLIC_KEY = '00'.repeat(32);

// Describe the shape ("interface") a compiled contract must have to work with this simulator.
// PS stands for the type of the contract's private state (data kept off the blockchain).
/** The parts of a compiler-generated `Contract<PS>` the harness uses. */
export interface SimContract<PS> {
  // The setup function that builds the contract's starting state.
  // It returns a Promise (a value that finishes arriving after an asynchronous step).
  initialState(context: ConstructorContext<PS>, ...args: never[]): Promise<ConstructorResult<PS>>;
  // An object holding the contract's "impure circuits" (actions that can read or update public state).
  impureCircuits: object;
}

// The next TypeScript type helpers pull exact names, inputs, and outputs from a contract.
// They let the compiler catch mistakes in test calls before the tests run.

// Extract the type of the contract's impureCircuits object, or "never" (no valid type) if missing.
type ImpureOf<C> = C extends { impureCircuits: infer I } ? I : never;
// Extract the valid circuit names of the contract as text strings.
type CircuitName<C> = keyof ImpureOf<C> & string;
// Look up the function signature (its input and output types) for one named circuit K.
type CircuitFn<C, K extends CircuitName<C>> = ImpureOf<C>[K] extends (...a: infer A) => infer R
  ? (...a: A) => R
  : never;
// Extract the inputs a test passes to a circuit, leaving out the first context parameter that Sim supplies.
/** A circuit's arguments, without the leading context. */
export type CircuitArgs<C, K extends CircuitName<C>> =
  Parameters<CircuitFn<C, K>> extends [unknown, ...infer Rest] ? Rest : never;
// Extract the value a circuit returns, unwrapping its Promise and runtime result wrapper.
/** What a circuit returns in Compact. */
export type CircuitResult<C, K extends CircuitName<C>> =
  Awaited<ReturnType<CircuitFn<C, K>>> extends CircuitResults<unknown, infer R> ? R : never;
// Extract the inputs needed when starting the contract, leaving out the leading context parameter.
/** The constructor's arguments, without the leading context. */
export type ConstructorArgs<C> = C extends {
  initialState(context: never, ...args: infer A): unknown;
}
  ? A
  : never;

// Describe the settings passed in when starting a simulated contract.
// C is the contract type, PS is the private state type, and L is the readable public ledger type.
export interface DeployOptions<C, PS, L> {
  // The compiled contract object to run in this simulation.
  /** The compiled contract, e.g. `new Contract(witnesses)`. */
  contract: C;
  // A function that decodes raw contract state ("ChargedState") into a readable public ledger.
  /** The compiled `ledger` function, which decodes public state. */
  ledger: (state: ChargedState) => L;
  // The starting off-chain private state that the contract's private helpers can read.
  privateState: PS;
  // Optional inputs for the contract's setup function. The "?" means this setting may be omitted.
  /** Constructor arguments, in declaration order. */
  args?: ConstructorArgs<C>;
  // Optional hex public key for the account deploying the contract and calling it until changed.
  /** Hex coin public key of the deployer (and of later callers until as()). */
  coinPublicKey?: string;
}

// Main simulator class ("Sim"). It holds a contract's public and private state in memory
// so tests can deploy it, call its actions, and inspect the resulting ledger.
export class Sim<C extends SimContract<PS>, PS, L> {
  // Generate a sample contract address for this test run. "readonly" means it cannot be reassigned.
  /** The contract's address in this simulation (kernel.self()). */
  readonly address = sampleContractAddress();
  // Store the hex public key of the simulated user who will make the next call.
  /** Coin public key of the caller for the next call(); change with as(). */
  coinPublicKey: string;
  // Store the off-chain private state that the contract's witnesses (private input functions) can read.
  /** The private state the next call's witnesses see. Assign to swap it. */
  privateState: PS;
  // Keep the full runtime context from the most recent call, or "undefined" before any call runs.
  /** The context the last call returned: zswap inputs/outputs, gas, etc. */
  lastContext: CircuitContext<PS> | undefined;

  // Store the raw public contract state. "private" means only code inside Sim can access it directly.
  private state: ChargedState;

  // Internal constructor that builds a Sim object. It is private so tests must start via Sim.deploy().
  private constructor(
    // Keep the compiled contract so Sim can call its circuits.
    readonly contract: C,
    // Keep the decoder function that turns raw state into a readable public ledger.
    private readonly decode: (state: ChargedState) => L,
    // Accept the starting raw public state, private state, and caller key.
    state: ChargedState,
    privateState: PS,
    coinPublicKey: string,
  ) {
    // Save the starting values onto this Sim instance.
    this.state = state;
    this.privateState = privateState;
    this.coinPublicKey = coinPublicKey;
  }

  // Deploy a contract in memory and return a ready-to-use Sim instance.
  // "static" means it is called on Sim itself, and "async" means it waits for asynchronous work.
  /** Runs the constructor and returns a simulation of the deployed contract. */
  static async deploy<C extends SimContract<PS>, PS, L>(opts: DeployOptions<C, PS, L>): Promise<Sim<C, PS, L>> {
    // Use the supplied caller key, or fall back to the default all-zeros key if none was given.
    const coinPublicKey = opts.coinPublicKey ?? SIM_COIN_PUBLIC_KEY;
    // Use the supplied constructor inputs, or an empty list if none were given.
    const args = (opts.args ?? []) as never[];
    // Run the contract's setup function with a fresh constructor context to get its starting state.
    const result = await opts.contract.initialState(createConstructorContext(opts.privateState, coinPublicKey), ...args);
    // Create and return the Sim instance holding the resulting public and private state.
    return new Sim(opts.contract, opts.ledger, result.currentContractState.data, result.currentPrivateState, coinPublicKey);
  }

  // Change the simulated caller's public key for future calls.
  // Returns "this" (the same Sim object) so tests can chain another call right after it.
  /** Makes later calls come from this coin public key (hex). */
  as(coinPublicKey: string): this {
    this.coinPublicKey = coinPublicKey;
    return this;
  }

  // Run one named contract action ("circuit") as a single simulated transaction.
  // Returns both the circuit's result and the updated public ledger.
  /**
   * Calls an impure circuit as one transaction. On success the public and
   * private state move forward; if the circuit throws (a failed assert), the
   * error propagates and neither changes.
   */
  async call<K extends CircuitName<C>>(
    circuit: K,
    ...args: CircuitArgs<C, K>
  ): Promise<{ result: CircuitResult<C, K>; ledger: L }> {
    // Look up the circuit function by name on the contract's impureCircuits object.
    const fn = (this.contract.impureCircuits as Record<string, unknown>)[circuit];
    // Stop with a clear error if that name does not match a callable function on this contract.
    if (typeof fn !== 'function') throw new Error(`${circuit} is not an impure circuit of this contract`);
    // Build a fresh runtime context for this transaction from the current states and caller key.
    const context = createCircuitContext<PS>({
      circuitId: circuit,
      contractAddress: this.address,
      coinPublicKeyOrZswapState: this.coinPublicKey,
      contractState: this.state,
      privateState: this.privateState,
    });
    // Call the circuit function with the runtime context and test arguments, then wait for it to finish.
    const out = await (
      fn as (ctx: CircuitContext<PS>, ...a: unknown[]) => Promise<CircuitResults<PS, CircuitResult<C, K>>>
    ).call(this.contract.impureCircuits, context, ...args);
    // Update the stored public state, private state, and last call context now that the call succeeded.
    this.state = out.context.callContext.currentQueryContext.state;
    this.privateState = out.context.callContext.currentPrivateState as PS;
    this.lastContext = out.context;
    // Return the circuit's own result alongside the newly decoded public ledger.
    return { result: out.result, ledger: this.decode(this.state) };
  }

  // Decode and return the current public state as a readable ledger object without changing anything.
  /** The decoded public ledger, as an indexer would show it. */
  ledger(): L {
    return this.decode(this.state);
  }
}

// Test helper that checks an action fails as expected, such as when a wrong owner tries to edit a record.
/**
 * Runs `fn` and returns the error it throws. Fails if it doesn't throw, or if
 * `message` is given and the error message doesn't contain it. Use it for
 * every guard: `await expectRejects(() => sim.call('withdraw', ...), 'not the owner')`.
 */
export async function expectRejects(fn: () => unknown, message?: string): Promise<Error> {
  // Store any error raised by the function; starts as "undefined" (no error caught yet).
  let thrown: unknown;
  // Run the supplied function and catch any error instead of letting it stop the test.
  try {
    await fn();
  } catch (e) {
    thrown = e;
  }
  // If nothing was thrown, fail the test because this call was expected to be rejected.
  if (thrown === undefined) throw new Error(`expected a rejection${message ? ` containing "${message}"` : ''}, but the call succeeded`);
  // Ensure the caught value is a standard Error object so its message text can be checked.
  const err = thrown instanceof Error ? thrown : new Error(String(thrown));
  // If the test specified expected text in the error message, fail if that text is missing.
  if (message !== undefined && !err.message.includes(message)) {
    throw new Error(`expected a rejection containing "${message}", got: ${err.message}`);
  }
  // Return the caught error in case the test wants to inspect it further.
  return err;
}

// ---------------------------------------------------------------------------

// Privacy checks over a decoded public ledger.
//
// Replaces the hand-written collect…Bytes / findLeak pairs that were in
// examples/shielded-chips/src/test/privacy.test.ts and
// examples/private-tip-jar/src/test/private-tip-jar.test.ts. The walker
// follows the ledger itself, so a new ledger field is covered without
// editing a list.

// Describe one piece of raw binary data ("Uint8Array", a list of byte numbers) found in public state,
// paired with a text label showing where in the ledger it was found.
/** One byte string found in public state, with the path it was found at. */
export interface PublicBytes {
  label: string;
  bytes: Uint8Array;
}

// Convert raw bytes into a hexadecimal (base-16) text string so byte patterns can be searched as text.
const hex = (u: Uint8Array): string => Buffer.from(u).toString('hex');

// Check whether an object can be looped over with "for ... of" (meaning it has a built-in iterator function).
const isIterable = (v: object): v is Iterable<unknown> =>
  typeof (v as { [Symbol.iterator]?: unknown })[Symbol.iterator] === 'function';

// Walk through every part of a decoded public ledger and collect every raw byte value inside it.
// Privacy tests use this to verify that secret values never appear anywhere in public on-chain data.
/**
 * Collects every byte string in a decoded ledger (the object `ledger(state)`
 * returns, or anything shaped like it): plain fields, struct fields, and the
 * entries of Map, Set and List ADTs. Map entries are labelled
 * `field[i].key` / `field[i].value`; Set and List entries `field[i]`.
 */
export function collectPublicBytes(ledger: unknown, root = ''): PublicBytes[] {
  // List that collects every byte array found along with its path label.
  const out: PublicBytes[] = [];
  // Track objects already visited so circular references cannot cause an endless loop.
  const seen = new Set<object>();
  // Inner helper that visits one value and recursively inspects anything nested inside it.
  const walk = (v: unknown, label: string): void => {
    // If this value is a byte array, save it with its path label and stop going deeper.
    if (v instanceof Uint8Array) {
      out.push({ label, bytes: v });
      return;
    }
    // Skip empty values ("null"), non-objects (like numbers or text), and objects already visited.
    if (v === null || typeof v !== 'object' || seen.has(v)) return;
    // Record this object as visited before inspecting its contents.
    seen.add(v);
    // If this value is a standard list ("Array"), inspect each item and number its label like "field[0]".
    if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, `${label}[${i}]`));
      return;
    }
    // If this object can be looped over (such as a ledger Map, Set, or List), inspect each entry in turn.
    if (isIterable(v)) {
      // Check for a "lookup" method to tell whether this collection is a key-value Map.
      // A Map ADT has lookup() and yields [key, value] pairs.
      const isMap = typeof (v as { lookup?: unknown }).lookup === 'function';
      // Count entries from 0 so each one gets a clear numbered label.
      let i = 0;
      for (const entry of v) {
        // For a Map entry (a two-item [key, value] pair), inspect both the key and the value separately.
        if (isMap && Array.isArray(entry) && entry.length === 2) {
          walk(entry[0], `${label}[${i}].key`);
          walk(entry[1], `${label}[${i}].value`);
        } else {
          // For any other iterable (like a Set or List), inspect the entry directly.
          walk(entry, `${label}[${i}]`);
        }
        // Move the entry counter forward by one.
        i++;
      }
      // Stop here so we do not also inspect the iterable's internal properties.
      return;
    }
    // For a plain object (such as the top-level ledger or a record), inspect each of its named fields.
    for (const key of Object.keys(v)) {
      const field = (v as Record<string, unknown>)[key];
      // Skip methods (functions attached to the object), since they are behaviour rather than stored data.
      if (typeof field === 'function') continue;
      // Inspect the field's value, joining its name to the current path with a dot.
      walk(field, label ? `${label}.${key}` : key);
    }
  };
  // Start walking from the top of the ledger using the starting label (empty by default).
  walk(ledger, root);
  // Return all collected byte strings and their locations.
  return out;
}

// Search all public byte values in the ledger to see if a secret byte sequence appears anywhere inside them.
/**
 * Returns the label of the first public byte string that contains `secret`,
 * or null. Containment, not equality: a secret embedded in a larger field
 * (a struct encoded as bytes, a padded value) still counts as a leak.
 */
export function findInPublicState(ledger: unknown, secret: Uint8Array): string | null {
  // Turn the secret bytes into hex text so we can check if it appears inside another hex string.
  const target = hex(secret);
  // An empty secret cannot meaningfully match anything, so return null (not found).
  if (target.length === 0) return null;
  // Check every byte string collected from the public ledger.
  for (const { label, bytes } of collectPublicBytes(ledger)) {
    // If the secret's hex text appears anywhere inside this public value, return where it was found.
    if (hex(bytes).includes(target)) return label;
  }
  // Return null if the secret was not found anywhere in the public state.
  return null;
}

// Check a group of named secrets against the public ledger and throw an error if any secret leaked on chain.
// In this project, tests use this to confirm that no owner secret key ever appears in public state.
/**
 * Throws if any secret appears anywhere in the decoded ledger, naming the
 * secret and the field it was found in. `secrets` maps a name (used in the
 * message) to its bytes; write one entry per "never on chain" line of the
 * example's SPEC.md.
 */
export function assertNotInPublicState(ledger: unknown, secrets: Record<string, Uint8Array>): void {
  // Collect a description of every secret leak found.
  const leaks: string[] = [];
  // Check each named secret in the supplied dictionary of secrets.
  for (const [name, bytes] of Object.entries(secrets)) {
    const field = findInPublicState(ledger, bytes);
    // If the secret appeared in public state, record its name and the ledger path where it was found.
    if (field !== null) leaks.push(`${name} found in public state at ${field}`);
  }
  // If any leaks were found, throw an error listing every one of them so the test fails.
  if (leaks.length > 0) throw new Error(`privacy invariant broken:\n  ${leaks.join('\n  ')}`);
}
