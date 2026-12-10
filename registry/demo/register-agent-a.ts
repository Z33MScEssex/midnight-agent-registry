// Puts Agent A's record in the registry on Preview, or updates it if Agent A is already registered.
// Wallet and providers: the template's startWallet/buildProviders (as in src/test/registry.test.ts).
// Contract calls: our RegistryAPI (api/index.ts).
//
//   MIDNIGHT_NETWORK=preview MIDNIGHT_PREVIEW_ALICE_SEED=... MIDNIGHT_WALLET_STATE=off npx tsx demo/register-agent-a.ts

// This script publishes Agent A's public details to the Midnight blockchain registry so other agents can find it.
// If Agent A is already listed in that registry, this script updates its existing record instead.

// Load built-in Node.js tools for reading and writing files, building file paths, making random secret bytes, and turning file URLs into safe paths.
import fs from 'node:fs'; // key and registration files
import path from 'node:path'; // file paths
import { randomBytes } from 'node:crypto'; // new owner key
import { fileURLToPath } from 'node:url'; // %20-safe paths (Topic 2 lesson)
// Load WebSocket (for live two-way network connections) and pino (a tool that prints clear status messages while the script runs).
import { WebSocket } from 'ws'; // WebSocket for Node
import pino from 'pino'; // logging
// Load a TypeScript type (a description of expected data fields) for wallet network settings, and the standard web path for an A2A Agent Card.
import { type EnvironmentConfiguration } from '@midnight-ntwrk/testkit-js'; // wallet config shape
import { AGENT_CARD_PATH } from '@a2a-js/sdk'; // '.well-known/agent-card.json'
// Load this project's own helpers: network settings, wallet startup, blockchain connection providers, and the registry contract API.
import { getConfig } from '../src/config.js'; // network endpoints
import { startWallet } from '../src/wallet.js'; // template wallet
import { buildProviders } from '../src/providers.js'; // template providers
import { RegistryAPI, lookupAgent, type AgentFields } from '../api/index.js'; // our API

// Make WebSocket available everywhere in this script (on globalThis, the global space in JavaScript).
// The underlying network client (Apollo) expects a browser-style global WebSocket, which Node.js does not always provide.
// The comment on the next line tells TypeScript to ignore a type check warning on this assignment.
// @ts-expect-error WebSocket global assignment for apollo (template)
globalThis.WebSocket = WebSocket;

// Find the folder on this computer where this script lives (demo/), so other files can be located relative to it.
const here = path.dirname(fileURLToPath(import.meta.url)); // demo/ folder
// Set the path for Agent A's private owner key file, kept one folder up and excluded from Git so it stays secret.
const KEY_FILE = path.resolve(here, '..', '.agent-a-owner.key'); // Agent A's owner key, gitignored, owner-only
// Set the path for the local file that remembers which registry contract and numeric agent ID Agent A received.
const REG_FILE = path.resolve(here, 'agent-a.registration.json'); // public facts: registry address and agent ID
// Read registry.json from disk, parse it from JSON (a structured text format), and extract the deployed registry contract's address.
const REGISTRY = JSON.parse(fs.readFileSync(path.resolve(here, 'registry.json'), 'utf8')).address as string; // which registry

// Create the logger with human-readable formatting (pino-pretty).
// It reads the LOG_LEVEL environment variable (a setting passed when running the command) to set how detailed the output is, defaulting to 'info'.
const logger = pino({ level: process.env['LOG_LEVEL'] ?? 'info', transport: { target: 'pino-pretty' } });

// Load Agent A's secret 32-byte owner key from disk, or generate and save a new one on the first run.
// Only the holder of this private key can update Agent A's on-chain record later.
// It returns the key as a Uint8Array (a list of raw byte numbers).
// Same rule as wallet/src/seed.ts: create once with 'wx' (never overwrite), mode 600, never print.
function loadOrCreateOwnerKey(): Uint8Array {
  // If the key file already exists, read its hex (base-16) text, trim any extra spaces or newlines, convert it back to raw bytes, and return it.
  if (fs.existsSync(KEY_FILE)) return new Uint8Array(Buffer.from(fs.readFileSync(KEY_FILE, 'utf8').trim(), 'hex'));
  // Otherwise, generate 32 random bytes for a brand new secret owner key.
  const key = new Uint8Array(randomBytes(32)); // fresh 32-byte owner key
  // Write the key to disk as hex text. Permission 0o600 restricts access to the file owner, and flag 'wx' stops it from ever overwriting an existing file.
  fs.writeFileSync(KEY_FILE, Buffer.from(key).toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
  // Report where the new key was saved, without printing the key itself, then return the key.
  logger.info(`New owner key saved to ${KEY_FILE} (owner-only).`);
  return key;
}

// Choose the base web address where Agent A listens, using the AGENT_A_URL environment variable or defaulting to localhost port 41241.
const baseUrl = process.env.AGENT_A_URL || 'http://localhost:41241/'; // must match agent-a.ts
// Build the public record that will be written to the blockchain for Agent A.
// This contains the MIP-0029 identity fields plus this project's endpoint and price extensions.
const fields: AgentFields = {
  // Public name for the agent. Agent B checks that this matches the name inside the Agent Card.
  name: 'Echo agent', // same as the Agent Card
  // Short plain-text summary of what Agent A does.
  description: 'Replies to a short text message. Demo agent for the Midnight agent registry.',
  // The MIP-0029 capability label, stored here as plain text.
  capabilities: 'DATA', // MIP-0029 capability, as text
  // The agent's version number.
  version: '1.0.0',
  // Combine the base address with the standard Agent Card path to produce the full web address of Agent A's card.
  endpoint: new URL(AGENT_CARD_PATH, baseUrl).toString(), // full Agent Card URL
  // Read the price per call from AGENT_A_PRICE (defaulting to '0') and convert it to a BigInt (a whole number type that handles very large values accurately).
  price: BigInt(process.env.AGENT_A_PRICE ?? '0'), // per request; not charged until x402 (stretch)
};

// Load the network endpoints (blockchain node, indexer, and proof server) for the network set in MIDNIGHT_NETWORK.
const config = getConfig(); // reads MIDNIGHT_NETWORK
// Copy those settings into the format the wallet helper expects, adding walletNetworkId.
const env: EnvironmentConfiguration = { walletNetworkId: config.networkId, ...config }; // as scripts/wait-for-dust.ts does
// Start and synchronise the Midnight wallet that will pay the DUST transaction fee for registering or updating Agent A.
// The 'await' keyword pauses the script until the wallet is ready, allowing up to 60 minutes (60 times 60,000 milliseconds) for syncing.
const wallet = await startWallet(logger, env, {
  // Use the network from MIDNIGHT_NETWORK, or default to 'local' if none was set.
  network: process.env['MIDNIGHT_NETWORK'] ?? 'local',
  // Use the 'ALICE' wallet role, which is the funded wallet used to pay fees.
  role: 'ALICE', // the one funded wallet
  // Pass the faucet web address in case the wallet needs test tokens.
  faucet: config.faucet,
  // Maximum time to wait for the wallet to finish synchronising with the blockchain, in milliseconds.
  syncTimeoutMs: 60 * 60_000,
});
// Run the registration steps inside a try/finally block so the wallet is always stopped cleanly at the end, even if an error happens.
try {
  // Load Agent A's secret owner key, or create one if this is the first run.
  const ownerKey = loadOrCreateOwnerKey();
  // Connect to the existing deployed registry contract using the wallet's providers, the registry address, and the owner key.
  const api = await RegistryAPI.join(buildProviders(wallet, config), REGISTRY, ownerKey, logger); // attach to the deployed registry
  // Check whether a local registration file exists from a previous run. If so, read and parse its JSON; otherwise leave it undefined (empty).
  const previous = fs.existsSync(REG_FILE) ? JSON.parse(fs.readFileSync(REG_FILE, 'utf8')) : undefined;

  // Declare a variable to hold Agent A's numeric ID in the registry.
  let agentId: bigint;
  // If Agent A was already registered in this same registry contract, update the existing record instead of creating a duplicate.
  if (previous && previous.registry === REGISTRY) {
    // Convert the saved ID from text back into a BigInt.
    agentId = BigInt(previous.agentId); // already registered: update instead
    // Send an update transaction to replace Agent A's record on chain. The contract checks the owner key before allowing this.
    await api.updateRecord(agentId, fields);
    // Log that the update succeeded.
    logger.info(`Updated agent ${agentId}`);
  } else {
    // Otherwise, register Agent A as a new entry. The contract assigns the next number from its counter and returns it.
    agentId = await api.register(fields); // new record, ID from the counter
    // Save the registry address and new agent ID to disk as neatly formatted JSON so future runs know to update this record.
    fs.writeFileSync(REG_FILE, JSON.stringify({ registry: REGISTRY, agentId: agentId.toString() }, null, 2) + '\n');
    // Log the newly assigned agent ID.
    logger.info(`Registered as agent ${agentId}`);
  }
  // Read the public registry ledger back from the blockchain indexer and look up Agent A's record by its ID.
  const rec = lookupAgent(await api.readLedger(), agentId); // read it back from the chain
  // Print the stored on-chain record to confirm it matches. The price is converted from a BigInt to text for display in the log.
  logger.info({ record: { ...rec, price: rec?.price.toString() } }, 'On-chain record');
} finally {
  // Always shut down the wallet cleanly when finished so the script can exit properly.
  await wallet.stop();
}
