// In-memory tests for the agent registry: no network, no proofs.
// Pattern: template_ref/leaderboard.sim.test.ts (Topic 8 page, "Test the contract in memory").
// Run: npm run compile:fast, then npm run test:sim.
// This file runs automated checks on the agent registry smart contract on your own computer.
// "In-memory" means the contract runs inside the computer's working memory, without connecting
// to a blockchain network or building zero-knowledge proofs (cryptographic checks used on chain).
// That keeps these tests quick to run.

// Load randomBytes from Node's built-in crypto tools to generate random bytes for test secret keys.
import { randomBytes } from 'node:crypto'; // random 32-byte secret keys
// Load the Vitest testing tools: describe groups tests, it defines one test, and expect checks results.
import { describe, expect, it } from 'vitest'; // test runner
// Load the local test simulator (Sim) and two check helpers: one checks for leaked secrets in public
// data, and the other checks that a forbidden action fails with the expected error message.
import { Sim, assertNotInPublicState, expectRejects } from './sim.js'; // template's in-memory harness
// Load the compiled smart contract, the ledger decoder that turns raw public state into readable
// fields, and pureCircuits for helper calculations such as hashing an owner key.
import { Contract, ledger, pureCircuits } from '../../contract/managed/registry/contract/index.js'; // compiled contract
// Load our private-state helper and witnesses. A witness is a local function that passes private
// data (here, an operator's secret key) into the contract without putting it on the chain.
import { createRegistryPrivateState, witnesses } from '../../contract/witnesses.js'; // our witness

// Create a helper that makes a fresh 32-byte array (Uint8Array, a list of raw bytes) of random data.
// Each agent operator holds a 32-byte secret key to prove ownership of their records.
const bytes32 = () => new Uint8Array(randomBytes(32)); // a fresh secret key

// Generate two separate secret keys for two test operators, Alice and Bob.
// Having two keys lets the tests check that one operator cannot alter another operator's record.
const ALICE_SK = bytes32(); // operator of agent A
const BOB_SK = bytes32(); // operator of agent B

// Deploys a fresh registry with Alice as the caller (template's deploy()).
// Each test calls this helper to start with a clean, empty contract so tests do not affect each other.
// It wires in the witness function, the public ledger decoder, and Alice's key as the private state.
const deploy = () =>
  Sim.deploy({
    contract: new Contract(witnesses), // the compiled registry with our witness
    ledger, // decodes public state
    privateState: createRegistryPrivateState(ALICE_SK), // Alice's key
  });

// A sample record, the fields in circuit order.
// These values match the inputs expected by the contract's register circuit (contract function):
// name, description, capabilities, version, Agent Card web address (endpoint), and price.
// The "n" on 1000n marks a BigInt, a JavaScript type for large whole numbers used by the contract.
// "as const" keeps the exact list order and values fixed for TypeScript.
const AGENT_A = ['Weather agent', 'Gives a forecast for a city', 'DATA', '1.0.0', 'http://localhost:41241/.well-known/agent-card.json', 1000n] as const;

// Start the group of in-memory tests for the agent registry contract.
describe('agent registry (in memory)', () => {
  // Test 1: Check that a newly created registry has no records and its ID counter starts at 0.
  // "async" means this test can wait for steps that finish asynchronously.
  it('starts empty', async () => {
    // Deploy a fresh contract, wait for it to finish, and read its decoded public state.
    const l = (await deploy()).ledger(); // public state straight after deploy
    // Check that the public agents map (a lookup table of records by ID) is empty.
    expect(l.agents.isEmpty()).toBe(true); // no records yet
    // Check that the counter used to assign IDs has not moved from 0.
    expect(l.nextId).toBe(0n); // counter not moved
  });

  // Test 2: Check that registering the first agent assigns ID 1, returns it, and saves every field.
  it('registers an agent under ID 1 and returns that ID', async () => {
    // Start a fresh registry with Alice as the caller.
    const sim = await deploy();
    // Call the contract's register circuit with Alice's sample fields ("..." unpacks the list).
    // Save the returned value as result and the updated public state as l.
    const { result, ledger: l } = await sim.call('register', ...AGENT_A); // Alice registers agent A
    // Check that the circuit returned ID 1 and increased the public counter to 1.
    expect(result).toBe(1n); // the circuit hands back the new ID
    expect(l.nextId).toBe(1n); // counter moved to 1
    // Fetch the saved record under ID 1 from the public agents map.
    const rec = l.agents.lookup(1n); // read the record back by ID (Topic 8: lookup)
    // Check that the standard name and capabilities fields match what Alice submitted.
    expect(rec.name).toBe('Weather agent');
    expect(rec.capabilities).toBe('DATA');
    // Check the two extension fields added by this project: the Agent Card URL (the fifth item in
    // AGENT_A, which is longer than 32 bytes) and the price per request.
    expect(rec.endpoint).toBe(AGENT_A[4]); // the extension field survives intact, longer than 32 bytes
    expect(rec.price).toBe(1000n); // the extension field
    // Check that ownerHash matches the one-way hash (cryptographic fingerprint) of Alice's secret key.
    // The contract stores this hash instead of the secret key so ownership can be checked safely.
    expect(rec.ownerHash).toEqual(pureCircuits.ownerCommitment(ALICE_SK)); // owner stored as a hash
  });

  // Test 3: Check that each new agent gets the next ID in sequence and its own owner hash.
  it('gives each new agent the next counter ID', async () => {
    // Deploy a fresh registry and register Alice's agent first, which takes ID 1.
    const sim = await deploy();
    await sim.call('register', ...AGENT_A); // ID 1, Alice
    // Replace the simulator's private state with Bob's secret key so the next call comes from Bob.
    sim.privateState = createRegistryPrivateState(BOB_SK); // act as Bob
    // Register a second agent ("Translator") as Bob with a price of 0.
    const { result, ledger: l } = await sim.call('register', 'Translator', 'Translates text', 'DATA', '0.1.0', 'http://localhost:41242/.well-known/agent-card.json', 0n);
    // Check that the second agent received ID 2 and the map now holds 2 records.
    expect(result).toBe(2n); // second agent gets 2
    expect(l.agents.size()).toBe(2n); // two records
    // Check that record 2 and record 1 have different owner hashes because different keys registered them.
    expect(l.agents.lookup(2n).ownerHash).not.toEqual(l.agents.lookup(1n).ownerHash); // different owners
  });

  // Test 4: Check that the original owner can update their record without changing its owner or ID.
  it('lets the owner update their record and keeps the owner', async () => {
    // Deploy a fresh registry and let Alice register agent 1.
    const sim = await deploy();
    await sim.call('register', ...AGENT_A);
    // Still acting as Alice, call updateRecord for ID 1 with new description, version, endpoint, and price.
    const { ledger: l } = await sim.call('updateRecord', 1n, 'Weather agent', 'Forecast and alerts', 'DATA', '1.1.0', 'https://weather.example/agent-card.json', 2500n);
    // Read the updated record for ID 1 back from the public state.
    const rec = l.agents.lookup(1n);
    // Check that the version, endpoint URL, and price all updated to the new values.
    expect(rec.version).toBe('1.1.0'); // changed
    expect(rec.endpoint).toBe('https://weather.example/agent-card.json'); // changed
    expect(rec.price).toBe(2500n); // changed
    // Check that the owner hash still belongs to Alice, since an update cannot transfer ownership.
    expect(rec.ownerHash).toEqual(pureCircuits.ownerCommitment(ALICE_SK)); // owner unchanged
    // Check that the ID counter stayed at 1, because updating replaces the existing record in place.
    expect(l.nextId).toBe(1n); // an update does not make a new ID
  });

  // Test 5: Check that another operator cannot edit someone else's record or redirect its endpoint.
  it('rejects an update from another key and leaves the record alone', async () => {
    // Deploy a fresh registry and let Alice register agent 1.
    const sim = await deploy();
    await sim.call('register', ...AGENT_A);
    // Switch the caller's private state to Bob's secret key.
    sim.privateState = createRegistryPrivateState(BOB_SK); // Bob tries to hijack agent 1
    // Try to overwrite Alice's record as Bob and confirm the contract refuses with "not the owner".
    await expectRejects(() => sim.call('updateRecord', 1n, 'Hijacked', 'x', 'x', 'x', 'https://evil.example', 0n), 'not the owner');
    // Check that record 1 still has Alice's original endpoint URL, proving nothing changed.
    expect(sim.ledger().agents.lookup(1n).endpoint).toBe(AGENT_A[4]); // endpoint not redirected
  });

  // Test 6: Check that trying to update an agent ID that was never registered is refused.
  it('rejects an update to an ID that does not exist', async () => {
    // Deploy a fresh, empty registry.
    const sim = await deploy();
    // Try to update ID 7, which does not exist, and confirm the contract refuses with "agent not found".
    await expectRejects(() => sim.call('updateRecord', 7n, 'a', 'b', 'c', 'd', 'e', 0n), 'agent not found');
  });

  // Test 7: Check that verifyOwnership passes for the true owner and fails for anyone else.
  // This circuit lets an operator prove they own a record without revealing who they are.
  it('lets the owner prove ownership, and rejects anyone else', async () => {
    // Deploy a fresh registry and let Alice register agent 1.
    const sim = await deploy();
    await sim.call('register', ...AGENT_A);
    // Call verifyOwnership for ID 1 as Alice; it should succeed without throwing an error.
    await sim.call('verifyOwnership', 1n); // Alice: passes
    // Switch the caller's private state to Bob's secret key.
    sim.privateState = createRegistryPrivateState(BOB_SK);
    // Call verifyOwnership for ID 1 as Bob and confirm the contract refuses with "not the owner".
    await expectRejects(() => sim.call('verifyOwnership', 1n), 'not the owner'); // Bob: refused
  });

  // Test 8: Check that all registered agents can be listed by reading through the public map.
  it('lists every agent by walking the map', async () => {
    // Deploy a fresh registry and register two agents.
    const sim = await deploy();
    await sim.call('register', ...AGENT_A);
    await sim.call('register', 'Translator', 'Translates text', 'DATA', '0.1.0', 'http://localhost:41242/.well-known/agent-card.json', 0n);
    // Topic 8 deriveState: iterate the map. Map order is not insertion order, so sort by ID.
    // Turn the map into a list of [id, record] pairs, sort from lowest ID to highest, and take each name.
    const names = [...sim.ledger().agents].sort((a, b) => Number(a[0] - b[0])).map(([, r]) => r.name);
    // Check that the sorted list of names matches both registered agents in order.
    expect(names).toEqual(['Weather agent', 'Translator']);
  });

  // Test 9: Check the privacy rule that no secret key ever appears in the public on-chain state.
  it('never puts a secret key in public state', async () => {
    // Deploy a fresh registry and run the main write actions: Alice registers and updates, then Bob registers.
    const sim = await deploy();
    await sim.call('register', ...AGENT_A);
    await sim.call('updateRecord', 1n, ...AGENT_A);
    sim.privateState = createRegistryPrivateState(BOB_SK);
    await sim.call('register', ...AGENT_A);
    // Inspect every byte in the public ledger and fail if Alice's or Bob's secret key appears anywhere.
    assertNotInPublicState(sim.ledger(), { aliceSecretKey: ALICE_SK, bobSecretKey: BOB_SK }); // template's leak check
  });
});
