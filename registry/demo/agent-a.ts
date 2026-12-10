// Agent A: an A2A server that other agents can find through the registry and call.
// Pattern: a2a-js src/samples/agents/sample-agent/index.ts (Topic 7). Changes: npm import paths,
// our card's name, description, skill and port; the card URL comes from AGENT_A_URL.
// This file runs Agent A, a small web service that follows the Agent2Agent (A2A) protocol.
// A2A is a standard set of rules for how one AI agent calls another.
// Other agents find Agent A in the Midnight blockchain registry, pay for a call, and send it a message.

// Load Express, a library for building a web server that listens for incoming web requests.
import express from 'express'; // web server
// Load three items from the A2A software development kit (SDK): the A2A protocol version,
// the shape of an Agent Card (a public profile for the agent), and the standard web path for that card.
import { A2A_PROTOCOL_VERSION, AgentCard, AGENT_CARD_PATH } from '@a2a-js/sdk'; // card type, protocol version, card path
// Load the core server pieces from the A2A SDK: a temporary memory store for jobs (tasks),
// the types for that store and the agent's worker logic, and a standard handler for A2A requests.
import { InMemoryTaskStore, TaskStore, AgentExecutor, DefaultRequestHandler } from '@a2a-js/sdk/server'; // server pieces
// Load Express adapters from the A2A SDK. Adapters connect A2A logic to Express so it can serve
// the Agent Card and handle JSON-RPC calls (a structured way to send requests in JSON text).
// UserBuilder controls how callers are identified.
import { agentCardHandler, jsonRpcHandler, UserBuilder } from '@a2a-js/sdk/server/express'; // Express adapters
// Load SampleAgentExecutor from a nearby file in this project.
// It holds the reply logic that runs when another agent calls Agent A.
import { SampleAgentExecutor } from './agent_executor.js'; // what the agent does when called
// Load the x402 paywall tools for Express. x402 is the web payment protocol used here.
// Middleware is code that checks each incoming request before passing it on.
import { paymentMiddleware, x402ResourceServer } from '@x402/express'; // x402 seller middleware (Topic 6)
// Load a client that talks over HTTP (the standard web protocol) to the facilitator.
// The facilitator is a separate helper service that verifies and claims blockchain payments.
import { HTTPFacilitatorClient } from '@x402/core/server'; // talks to our facilitator (Topics 6 and 11)
// Load this project's Midnight payment plug-in for x402: the Preview test network name,
// the NIGHT token identifier, and the server helper that builds payment demands.
import { MIDNIGHT_PREVIEW, NIGHT_ASSET, MidnightExactServer } from './midnight-x402.js'; // our Midnight scheme
// Load a helper that returns Agent A's public Midnight receiving address.
// It creates Agent A's wallet seed file the first time it runs.
import { agentAAddress } from './agent-a-wallet.js'; // Agent A's receiving address
// Load getConfig so this file can read the active Midnight network settings, including the network ID.
import { getConfig } from '../src/config.js'; // Preview network id

// Read the web address where Agent A will listen from an environment variable (a setting passed in at startup).
// If none is set, fall back to port 41241 on this machine (localhost).
const BASE_URL = process.env.AGENT_A_URL || 'http://localhost:41241/'; // where Agent A listens (OURS: from env)
// Extract the port number (the numbered channel the server listens on) from that address.
// Convert it to a number, or default to 41241 if the address has no port.
const PORT = Number(new URL(BASE_URL).port || 41241); // port taken from that URL

// The Agent Card: what Agent B downloads from the endpoint stored in the registry.
// Define and export Agent A's public profile so other agents can see what it does and how to reach it.
export const agentACard: AgentCard = {
  // Set the agent's public name. Agent B checks this against the on-chain registry to catch a stale or wrong address.
  name: 'Echo agent', // must match the name in the registry record (Agent B checks this)
  // Give a short plain-text summary of what this agent does.
  description: 'Replies to a short text message. Demo agent for the Midnight agent registry.',
  // List the connection endpoints this agent supports so callers know where and how to send requests.
  supportedInterfaces: [
    {
      // Set the web address where callers should send their JSON-RPC requests.
      url: BASE_URL, // where JSON-RPC calls go
      // State that this endpoint speaks JSON-RPC, a standard format for sending structured commands over the web.
      protocolBinding: 'JSONRPC', // transport, as in the sample
      // Leave the tenant (workspace or account group) blank.
      tenant: '',
      // Advertise the exact A2A protocol version supported by the installed SDK.
      protocolVersion: A2A_PROTOCOL_VERSION, // A2A spec version the SDK speaks
    },
  ],
  // Identify the organisation and website providing this agent.
  provider: {
    organization: 'agent_registry demo',
    url: 'https://github.com/a2aproject/a2a-js',
  },
  // Declare the version number of this agent so it matches the version recorded in the registry.
  version: '1.0.0', // same version as the registry record
  // Declare optional A2A features this agent supports.
  // Streaming is on so it can send live progress updates as it works.
  // Push notifications, extensions, and an extended Agent Card are all turned off.
  capabilities: {
    streaming: true, // the sample executor streams status and result events
    pushNotifications: false,
    extensions: [],
    extendedAgentCard: false,
  },
  // Leave A2A security schemes and security requirements empty, meaning no A2A login method is listed on the card.
  securitySchemes: {},
  securityRequirements: [],
  // State the default formats this agent accepts and returns: plain text in, and plain text plus task status updates out.
  defaultInputModes: ['text'],
  defaultOutputModes: ['text', 'task-status'],
  // Describe the specific skills this agent offers.
  // Here there is one skill called Echo, with a summary, a demo tag, example prompts,
  // its input and output formats, and no extra security requirements.
  skills: [
    {
      id: 'echo',
      name: 'Echo',
      description: 'Answers greetings and echoes anything else back.',
      tags: ['demo'],
      examples: ['hello', 'how are you', 'goodbye'],
      inputModes: ['text'],
      outputModes: ['text', 'task-status'],
      securityRequirements: [],
    },
  ],
  // Leave the documentation web link empty and include no digital signatures on the card itself.
  documentationUrl: '',
  signatures: [],
};

// Define the main startup function that sets up and starts the Agent A web server.
// It is marked async so it can use asynchronous code (operations that wait for a result).
async function main() {
  // Create a store in the computer's memory to track each incoming job while the server is running.
  const taskStore: TaskStore = new InMemoryTaskStore(); // 1. where tasks are kept
  // Create the worker object that reads a caller's message and produces the echo reply.
  const agentExecutor: AgentExecutor = new SampleAgentExecutor(); // 2. the agent's logic
  // Combine the Agent Card, the task store, and the worker logic into one A2A request handler.
  const requestHandler = new DefaultRequestHandler(agentACard, taskStore, agentExecutor); // 3. A2A request handling

  // Create the Express web application that receives web requests and passes them to each handler in order.
  const app = express(); // 4. the web app
  // Serve the Agent Card at its standard web path.
  // This is added before the paywall so any agent can read the card for free before deciding to pay.
  app.use(`/${AGENT_CARD_PATH}`, agentCardHandler({ agentCardProvider: requestHandler })); // serves the Agent Card, free

  // 4b. x402 paywall on the A2A endpoint (Topic 6 seller pattern; Topic 10 runtime registration).
  // Price in STAR, the same number as the registry record, so Agent B can check it (OURS).
  // Read the price per call from an environment variable, or default to 100000 STAR.
  // STAR is the smallest unit of NIGHT (Midnight's token), and tNIGHT is the test-network version.
  const price = process.env.AGENT_A_PRICE ?? '100000'; // 0.1 tNIGHT
  // Look up the active Midnight network ID and get Agent A's receiving address on that network.
  const payTo = agentAAddress(getConfig().networkId); // where Agent B's tNIGHT goes
  // Create a client to talk to the facilitator service.
  // Read its web address from an environment variable, or default to port 4022 on this machine.
  // Allow up to 180,000 milliseconds (3 minutes) for replies because settling waits for a Midnight block.
  const facilitatorClient = new HTTPFacilitatorClient({
    url: process.env.FACILITATOR_URL || 'http://localhost:4022', // our facilitator (demo/facilitator.ts)
    timeoutMs: 180_000, // Topic 11: settle waits for a Midnight block, so allow longer than usual
  });
  // Add the x402 paywall middleware to the Express app.
  // If a matching request arrives without a valid payment proof, this replies with HTTP 402 (Payment Required).
  app.use(
    paymentMiddleware(
      {
        // Protect HTTP POST requests to the root path, which is where A2A JSON-RPC calls arrive.
        'POST /': { // every A2A JSON-RPC call
          // List the payment terms this endpoint accepts.
          accepts: [
            {
              // Use the x402 'exact' scheme, which requires paying at least a fixed price.
              scheme: 'exact',
              // Set the required amount in STAR and the exact token type (NIGHT).
              price: { amount: price, asset: NIGHT_ASSET }, // TokenAmount: works on any chain (Topic 10)
              // Require the payment to be made on the Midnight Preview test network.
              network: MIDNIGHT_PREVIEW,
              // Require the payment to be sent to Agent A's receiving address.
              payTo,
              // Give the caller up to 600 seconds (10 minutes) for the payment to arrive and be accepted.
              maxTimeoutSeconds: 600, // the payment must land within 10 minutes of the 402
              // Require the 'upfront' flow, so the facilitator confirms and claims the payment before Agent A runs.
              extra: { paymentFlow: 'upfront' }, // spec 6.1: settle before the handler runs
            },
          ],
          // Add a plain-text description of what the payment buys and state that the reply format is JSON.
          description: 'One call to the Echo agent',
          mimeType: 'application/json',
        },
      },
      // Create the x402 resource server connected to our facilitator and register our Midnight payment handler for Preview.
      new x402ResourceServer(facilitatorClient).register(MIDNIGHT_PREVIEW, new MidnightExactServer()),
    ),
  );
  // Print the active price and receiving address to the terminal so the operator can check the paywall settings.
  console.log(`[AgentA] Paywall: ${price} STAR per call, paid to ${payTo}`);
  // Attach the A2A JSON-RPC handler after the paywall.
  // Requests reach this handler only after payment succeeds, and no extra user login is required.
  app.use(jsonRpcHandler({ requestHandler, userBuilder: UserBuilder.noAuthentication })); // serves A2A calls

  // Start the web server listening on the chosen port.
  // If startup fails, throw the error to stop the server; otherwise print the server address and Agent Card URL.
  app.listen(PORT, (err) => { // 5. start listening
    if (err) {
      throw err;
    }
    console.log(`[AgentA] Listening on ${BASE_URL}`);
    console.log(`[AgentA] Agent Card: ${new URL(AGENT_CARD_PATH, BASE_URL)}`);
  });
}

// Run the main startup function and print any unexpected error to the terminal.
main().catch(console.error);
