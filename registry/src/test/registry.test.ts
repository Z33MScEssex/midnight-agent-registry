// Network test for the agent registry: the in-memory flow again, through RegistryAPI,
// with a real wallet, real proofs and the Preview indexer.
// Template: template_ref/leaderboard.test.ts.txt (midnight-examples leaderboard).
//
//   MIDNIGHT_PREVIEW_ALICE_SEED=... npm run test:preview
//
// LOCAL CHANGE: the template funds two wallets (Alice, Bob). We have one funded wallet, and record
// ownership comes from the secret key, not the wallet, so one wallet pays for both "owners" and
// each owner is a different secret key with its own private-state store.

// This file runs automated tests for the agent registry on a real Midnight blockchain network
// (such as the Preview test network). It checks deploying the contract, registering an agent,
// reading it from a second party, updating it, blocking an unauthorised update, and confirming
// that no secret key leaks into public blockchain data.

// Load the testing tools from Vitest (the test runner).
// describe groups related tests, it defines one test, expect checks results, and beforeAll/afterAll run setup and cleanup.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'; // test runner
// Load randomBytes from Node.js's built-in cryptography module to generate fresh random secret keys.
import { randomBytes } from 'node:crypto'; // fresh secret keys
// Load WebSocket (a tool for keeping a live two-way network connection open) for use in Node.js.
import { WebSocket } from 'ws'; // WebSocket for Node
// Import the EnvironmentConfiguration type (a template describing what network settings the wallet expects).
import { type EnvironmentConfiguration } from '@midnight-ntwrk/testkit-js'; // wallet config shape
// Load pino, a logging library that prints status messages while the tests run.
import pino from 'pino'; // logging
// Load firstValueFrom from RxJS (a library for live data streams). It waits for and returns the first value from a stream.
import { firstValueFrom } from 'rxjs'; // read one value from the live state stream

// Load getConfig from this project to get the web addresses (endpoints) for the Midnight network services.
import { getConfig } from '../config.js'; // network endpoints
// Load the wallet helper and its type so the test can start and use a Midnight wallet.
import { MidnightWalletProvider, startWallet } from '../wallet.js'; // template wallet
// Load buildProviders, which creates the helper services (providers) needed to talk to the contract and store private data.
import { buildProviders } from '../providers.js'; // template providers
// Load RegistryAPI (our main interface for deploying, joining and updating the registry), lookupAgent (to find a record by ID), and the RegistryProviders type.
import { RegistryAPI, lookupAgent, type RegistryProviders } from '../../api/index.js'; // our API
// Load pureCircuits from the compiled contract so we can compute the same owner hash off chain and check it matches the blockchain.
import { pureCircuits } from '../../contract/index.js'; // off-chain ownerCommitment
// Load assertNotInPublicState, a check that scans the public blockchain state to make sure no secret key has leaked into it.
import { assertNotInPublicState } from './sim.js'; // template leak check

// Make WebSocket available everywhere in Node.js (on globalThis) so the Apollo GraphQL client
// can receive live updates from the indexer. The ts-expect-error line tells TypeScript to ignore
// a type mismatch on this assignment.
// Required for GraphQL subscriptions in Node.js (template)
// @ts-expect-error WebSocket global assignment for apollo
globalThis.WebSocket = WebSocket;

// Create the logger that prints progress messages in a readable format.
// It reads the LOG_LEVEL environment variable (a setting passed in from the terminal) if set, or defaults to 'info'.
const logger = pino({ level: process.env['LOG_LEVEL'] ?? 'info', transport: { target: 'pino-pretty' } });

// Read which Midnight network to test against from the MIDNIGHT_NETWORK environment variable, defaulting to 'local'.
const network = process.env['MIDNIGHT_NETWORK'] ?? 'local'; // which network
// Read how long (in milliseconds) to wait for the wallet to catch up with the blockchain.
// Defaults to 60 minutes (60 * 60,000 ms) because a first sync can take a while.
const syncTimeoutMs = Number(process.env['MIDNIGHT_SYNC_TIMEOUT_MS'] ?? 60 * 60_000); // first sync can be slow

// Define a sample agent record used throughout the tests.
// It holds the MIP-0029 identity fields (name, description, capabilities, version) plus our two extensions:
// the Agent Card web address (endpoint) and the price per call.
// The 'n' on 1000n marks it as a BigInt (a whole-number type that safely holds very large values).
const AGENT_A = {
  name: 'Weather agent',
  description: 'Gives a forecast for a city',
  capabilities: 'DATA',
  version: '1.0.0',
  endpoint: 'http://localhost:41241/.well-known/agent-card.json',
  price: 1000n,
};

// Group all the network tests for the agent registry into one test suite, labelled with the chosen network name.
describe(`Agent registry (${network})`, () => {
  // Declare shared variables that will be filled in during setup and used across the tests in order.
  // One wallet pays for all transactions, while ownerA and ownerB act as two separate agent operators
  // with separate provider setups. agentId will hold the numeric ID assigned when Agent A is registered.
  let wallet: MidnightWalletProvider; // the one funded wallet
  let ownerProviders: RegistryProviders; // providers for owner A's key
  let otherProviders: RegistryProviders; // providers for owner B's key
  let ownerA: RegistryAPI; // agent A's operator
  let ownerB: RegistryAPI; // a different operator
  let agentId: bigint; // ID handed back by register

  // Load the network addresses and settings for the chosen Midnight network.
  const config = getConfig();
  // Generate two fresh, random 32-byte secret keys (stored as byte arrays, Uint8Array), one for owner A and one for owner B.
  // These keys stay off chain and prove who owns a registry record.
  const skA = new Uint8Array(randomBytes(32)); // owner A's secret key
  const skB = new Uint8Array(randomBytes(32)); // owner B's secret key

  // Run this setup once before any test starts. 'async' means it can wait for slow network tasks to finish.
  beforeAll(async () => {
    // Bundle all the network service addresses (indexer, blockchain node, faucet for test funds, and proof server)
    // into the format the wallet expects.
    const envConfig: EnvironmentConfiguration = {
      walletNetworkId: config.networkId,
      networkId: config.networkId,
      indexer: config.indexer,
      indexerWS: config.indexerWS,
      node: config.node,
      nodeWS: config.nodeWS,
      faucet: config.faucet,
      proofServer: config.proofServer,
    };
    // Start and sync the single funded wallet (using the ALICE seed from the environment) so it can pay transaction fees.
    wallet = await startWallet(logger, envConfig, { network, role: 'ALICE', faucet: config.faucet, syncTimeoutMs });
    // Build two separate provider sets using the same wallet, so owner A and owner B each have
    // their own private-state store (where private data like secret keys is kept locally).
    ownerProviders = buildProviders(wallet, config); // own private-state store
    otherProviders = buildProviders(wallet, config); // a second, separate store
  });

  // Run this cleanup once after all tests finish, closing the wallet cleanly if it was started.
  afterAll(async () => {
    if (wallet) await wallet.stop();
  });

  // Test 1: Deploy a brand-new registry contract to the blockchain and check that it starts empty.
  it('deploys an empty registry', async () => {
    // Owner A deploys the contract using their providers and secret key, then logs the new contract's blockchain address.
    ownerA = await RegistryAPI.deploy(ownerProviders, skA, logger);
    logger.info(`Registry deployed at: ${ownerA.deployedContractAddress}`);
    // Read the public ledger (the contract's on-chain data) and check that there are no agents yet and the ID counter starts at 0.
    const l = await ownerA.readLedger();
    expect(l.agents.isEmpty()).toBe(true);
    expect(l.nextId).toBe(0n);
  });

  // Test 2: Register Agent A in the contract and check that it gets ID 1 and saves the right details.
  it('agent A registers and gets ID 1', async () => {
    // Submit the registration transaction and check that the returned ID is 1 (as a BigInt, 1n).
    agentId = await ownerA.register(AGENT_A);
    expect(agentId).toBe(1n);
    // Read the public ledger back, look up the record by its ID, and check that the stored endpoint and price match what we sent.
    const rec = lookupAgent(await ownerA.readLedger(), agentId);
    expect(rec?.endpoint).toBe(AGENT_A.endpoint);
    expect(rec?.price).toBe(1000n);
  });

  // Test 3: Have a second operator (owner B) connect to the same deployed registry and check they can see Agent A.
  it('a second party joins and finds agent A by ID', async () => {
    // Owner B joins the existing contract at owner A's contract address, using owner B's own providers and secret key.
    ownerB = await RegistryAPI.join(otherProviders, ownerA.deployedContractAddress, skB, logger);
    // Wait for the first snapshot from owner B's live state stream (state$) and check that it lists 1 agent named 'Weather agent'.
    const state = await firstValueFrom(ownerB.state$);
    expect(state.agentCount).toBe(1);
    expect(state.agents[0].name).toBe('Weather agent');
  });

  // Test 4: Check that the original owner (owner A) can update their agent's record.
  it('the owner updates the endpoint and price', async () => {
    // Update Agent A's record by copying the original fields (...AGENT_A) and replacing the version, endpoint and price.
    await ownerA.updateRecord(agentId, { ...AGENT_A, version: '1.1.0', endpoint: 'https://weather.example/agent-card.json', price: 2500n });
    // Read the public ledger again and fetch the updated record directly from the agents map using its ID.
    const l = await ownerA.readLedger();
    const rec = l.agents.lookup(agentId);
    // Check that the new endpoint and price were saved, and that ownerHash still matches
    // the hash of owner A's secret key (confirming ownership did not change).
    expect(rec.endpoint).toBe('https://weather.example/agent-card.json');
    expect(rec.price).toBe(2500n);
    expect(rec.ownerHash).toEqual(pureCircuits.ownerCommitment(skA));
  });

  // Test 5: Check that a different operator (owner B, with a different secret key) cannot change Agent A's record.
  it('another key cannot update the record', async () => {
    // Try to update Agent A's endpoint as owner B and check that the contract refuses it with an error containing 'not the owner'.
    await expect(ownerB.updateRecord(agentId, { ...AGENT_A, endpoint: 'https://evil.example' })).rejects.toThrow(/not the owner/);
    // Read the public ledger again to confirm that Agent A's endpoint is still the legitimate one set by owner A.
    expect((await ownerA.readLedger()).agents.lookup(agentId).endpoint).toBe('https://weather.example/agent-card.json');
  });

  // Test 6: Privacy check to confirm that neither owner A's nor owner B's secret key appears anywhere in public on-chain data.
  it('no secret key appears in public state', async () => {
    // Scan the entire public ledger for any trace of either secret key.
    assertNotInPublicState(await ownerA.readLedger(), { ownerKeyA: skA, ownerKeyB: skB });
  });
});
