// Agent B: finds an agent in the on-chain registry and calls it over A2A.
// Reading the registry needs no wallet and no fee: it is a query to the Preview indexer.
// Registry read: Topic 8 (decodeLedger, deriveState). A2A call: a2a-js cancellable-agent/client.ts (Topic 7),
// with the cancel timer removed and the text of the result printed.
//
//   MIDNIGHT_NETWORK=preview npx tsx demo/agent-b.ts "Echo agent" "hello there"
// Load Node tools for reading files, joining paths and converting this file's URL to a file path.
import fs from 'node:fs'; // read registry.json
import path from 'node:path'; // file paths
import { fileURLToPath } from 'node:url'; // %20-safe paths
// Load the WebSocket connection used by Midnight's indexer client.
import { WebSocket } from 'ws'; // WebSocket for Node
// Load the read-only provider that queries public contract data.
import { indexerPublicDataProvider } from '@midnight-ntwrk/midnight-js-indexer-public-data-provider'; // read-only chain access
// Load the tools for making calls to an A2A agent.
import { ClientFactory, ClientFactoryOptions, JsonRpcTransportFactory } from '@a2a-js/sdk/client'; // A2A client
// Load A2A message roles, task-state labels and the shape of a send request.
import { Role, taskStateToJSON, type SendMessageRequest } from '@a2a-js/sdk'; // message types
// Load the network settings and wallet tools used if payment is needed.
import { getConfig } from '../src/config.js'; // network endpoints
import pino from 'pino'; // logging for the wallet (template)
import { type EnvironmentConfiguration } from '@midnight-ntwrk/testkit-js'; // wallet config shape
import { startWallet, type MidnightWalletProvider } from '../src/wallet.js'; // template wallet, with transferNight
// Load x402 tools for paying when an agent asks for payment.
import { x402Client } from '@x402/core/client'; // x402 buyer client (Topic 6)
import { wrapFetchWithPayment } from '@x402/fetch'; // pays a 402 and retries (Topic 6)
import { MIDNIGHT_PREVIEW, NIGHT_ASSET, MidnightExactClient } from './midnight-x402.js'; // our Midnight scheme
// Load functions that turn the registry's stored data into agent records.
import { decodeLedger, deriveState } from '../api/index.js'; // Topic 8 decoders

// @ts-expect-error WebSocket global assignment for apollo (template)
// Make WebSocket available globally for the indexer library.
globalThis.WebSocket = WebSocket;

// Find this file's folder so the registry address file can be loaded from beside it.
const here = path.dirname(fileURLToPath(import.meta.url)); // demo/ folder
// Read the deployed registry address from the local JSON file.
const REGISTRY = JSON.parse(fs.readFileSync(path.resolve(here, 'registry.json'), 'utf8')).address as string;
// Take the requested agent name and message from the command line, with defaults.
const wanted = process.argv[2] ?? 'Echo agent'; // which agent to look for, by name
const text = process.argv[3] ?? 'hello'; // what to send it

// 1. Look the agent up on chain.
// Get the selected network settings and create a reader for its public indexer.
const config = getConfig(); // reads MIDNIGHT_NETWORK
const reader = indexerPublicDataProvider(config.indexer, config.indexerWS); // no wallet needed
// Query the current public state stored for this registry.
const read = await reader.queryContractState(REGISTRY); // current registry state
// Stop if the address does not point to a readable registry.
if (!read) throw new Error(`No registry at ${REGISTRY}`);
// Decode the stored state into agent records, ordered by their IDs.
const { agents } = deriveState(decodeLedger(read)); // every record, lowest ID first
// Print the registry address and the number of records it contains.
console.log(`[AgentB] Registry ${REGISTRY.slice(0, 8)}... lists ${agents.length} agent(s):`);
// Show each record's ID, name, capabilities, price and card URL.
for (const a of agents) console.log(`  #${a.id} ${a.name} | ${a.capabilities} | price ${a.price} | ${a.endpoint}`);

// Keep records whose name exactly matches the requested name.
const matches = agents.filter((a) => a.name === wanted); // name search (OURS)
// Stop if no matching record exists.
if (matches.length === 0) throw new Error(`No agent named "${wanted}" in the registry`);
// Choose the last match, which has the newest ID in the ordered records.
const agent = matches[matches.length - 1]; // newest record with that name
// Tell the user which record was selected and where its card can be found.
console.log(`[AgentB] Chose #${agent.id} ${agent.name}, Agent Card at ${agent.endpoint}`);

// 2a. x402 payments. The cap is the price in Agent A's on-chain record, so Agent A cannot charge more (OURS).
// Keep the wallet unopened until the payment client needs to pay.
let wallet: MidnightWalletProvider | undefined; // opened only if a payment is needed
// Create the wallet on the first request for it, then reuse it.
const getWallet = async () => {
  if (!wallet) {
    // Explain that starting and syncing a wallet can take time.
    console.log('[AgentB] Payment needed: starting wallet (first sync takes a few minutes)...');
    // Set up readable wallet logs and the environment settings for this network.
    const logger = pino({ level: process.env['LOG_LEVEL'] ?? 'warn', transport: { target: 'pino-pretty' } });
    const env: EnvironmentConfiguration = { walletNetworkId: config.networkId, ...config };
    // Start the Preview wallet with the configured faucet and a one-hour sync limit.
    wallet = await startWallet(logger, env, { network: 'preview', role: 'ALICE', faucet: config.faucet, syncTimeoutMs: 60 * 60_000 });
  }
  // Return the existing or newly started wallet.
  return wallet;
};
// Configure x402 to use the Midnight payment scheme and the wallet provider.
const payer = x402Client.fromConfig({ // Topic 6 "Spend Controls" pattern
  schemes: [{ network: MIDNIGHT_PREVIEW, client: new MidnightExactClient(getWallet, config.networkId) }],
  // Allow NIGHT payments only up to the price listed in the selected record.
  spendControls: {
    allowedAssets: [{ network: MIDNIGHT_PREVIEW, asset: NIGHT_ASSET, maxAmountPerPayment: agent.price.toString() }], // opt in to tNIGHT, capped
  },
});
// Wrap web requests so the client can pay and retry when it receives HTTP 402.
const fetchWithPayment = wrapFetchWithPayment(fetch, payer); // Topic 6: handles 402 automatically
// Show the maximum amount the payment client is allowed to pay.
console.log(`[AgentB] Will pay at most ${agent.price} STAR per call (the on-chain price)`);

// 2b. Download its Agent Card from the endpoint the registry gave (client.ts: createFromUrl).
// Configure the A2A client to send its network requests through the payment-aware fetch function.
const factory = new ClientFactory(
  ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
    transports: [new JsonRpcTransportFactory({ fetchImpl: fetchWithPayment })], // A2A calls go through the payer (OURS)
  })
);
// Create the client from the card URL stored in the registry.
const client = await factory.createFromUrl(agent.endpoint, ''); // '' = the endpoint already is the card URL
// Fetch the card and stop if its name does not match the registry record.
const card = await client.getAgentCard(); // the card the agent serves
if (card.name !== agent.name) throw new Error(`Card name "${card.name}" does not match the registry record "${agent.name}"`); // OURS: refuse a mismatched card
// Report that the downloaded card's name matches the name in the registry.
console.log(`[AgentB] Card checked: "${card.name}" v${card.version} matches the on-chain record`);

// 3. Call it (client.ts: SendMessageRequest + sendMessageStream).
// Build the A2A request with a unique message ID and the user's text.
const params: SendMessageRequest = {
  // Supply the tenant and request metadata fields required by the A2A message shape.
  tenant: '',
  metadata: {},
  // Put the message details inside the request.
  message: {
    messageId: crypto.randomUUID(),
    role: Role.ROLE_USER,
    // Send the text as one plain-text message part.
    parts: [
      {
        content: { $case: 'text', value: text },
        metadata: undefined,
        filename: '',
        mediaType: 'text/plain',
      },
    ],
    // Leave optional task, context and extension details empty for this new message.
    taskId: '',
    contextId: '',
    extensions: [],
    metadata: {},
    referenceTaskIds: [],
  },
  // Leave request configuration unset.
  configuration: undefined,
};

// Print the text being sent, then process each event returned by the agent.
console.log(`[AgentB] Sending "${text}"`);
for await (const event of client.sendMessageStream(params)) {
  // Skip events without a payload.
  const payload = event.payload;
  if (!payload) continue;
  // Handle each kind of event that the A2A stream can return.
  switch (payload.$case) {
    // A task event reports the task's ID and current state.
    case 'task':
      console.log(`[AgentB] Task created id=${payload.value.id} state=${taskStateToJSON(payload.value.status!.state)}`);
      break;
    // A status update reports the task's latest state.
    case 'statusUpdate':
      console.log(`[AgentB] statusUpdate state=${taskStateToJSON(payload.value.status!.state)}`);
      break;
    // An artifact update carries the agent's result.
    case 'artifactUpdate': {
      const parts = payload.value.artifact?.parts ?? []; // the result's parts
      // Join the text from any text parts into one reply.
      const reply = parts.map((p) => (p.content?.$case === 'text' ? p.content.value : '')).join(''); // OURS: print the text
      // Print the reply under the selected agent's name.
      console.log(`[AgentB] Reply from ${agent.name}: ${reply}`);
      break;
    }
    // A direct message event is reported without further processing.
    case 'message':
      console.log(`[AgentB] Received direct message event.`);
      break;
  }
}
// Report that all streamed events have been handled.
console.log('[AgentB] Done.');
// Close the wallet if it was opened. Bounded: wallet.stop() hung after register-agent-a on 2026-11-26 (OURS).
// Wait up to ten seconds for wallet shutdown, then continue even if it has not finished.
if (wallet) await Promise.race([wallet.stop(), new Promise((r) => setTimeout(r, 10_000))]);
// Exit because the indexer client leaves a socket open.
process.exit(0); // the indexer client keeps a socket open
