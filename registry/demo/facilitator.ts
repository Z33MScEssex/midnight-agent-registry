// The facilitator Agent A's server asks to check Midnight payments: POST /verify, POST /settle, GET /supported.
// Pattern: x402-foundation/x402 examples/typescript/facilitator/basic/index.ts (Topic 11).
// Changes: the EVM and SVM signers and schemes are replaced by our Midnight scheme, and the
// EVM-only payload check is dropped. Routes, hooks and error handling follow the example.
// These imports find the folder containing this file and build the path to the payment claim file.
import path from 'node:path'; // claim file path
import { fileURLToPath } from 'node:url'; // %20-safe paths
// These imports provide the x402 facilitator, its request and response types, and the web server.
import { x402Facilitator } from '@x402/core/facilitator'; // the SDK's facilitator core
import { PaymentPayload, PaymentRequirements, SettleResponse, VerifyResponse } from '@x402/core/types';
import express from 'express'; // web server
// These imports provide the Preview indexer address and the Midnight payment checker.
import { getConfig } from '../src/config.js'; // Preview indexer address
import { MIDNIGHT_PREVIEW, MidnightExactFacilitator } from './midnight-x402.js'; // our scheme

// Use the configured port when present, or the example's default port otherwise.
const PORT = process.env.PORT || '4022'; // example's default port
// Find this file's folder so the claim file can be placed alongside the project.
const here = path.dirname(fileURLToPath(import.meta.url));
// Keep track of payments that have already been used across server restarts.
const CLAIMS = path.resolve(here, '..', '.x402-claims.json'); // used payments, kept between restarts (gitignored)

// Hooks log each step, as in the example.
// Create the x402 facilitator and log when verification or settlement starts, succeeds or fails.
const facilitator = new x402Facilitator()
  .onBeforeVerify(async () => console.log('[Facilitator] Before verify'))
  .onAfterVerify(async (context) => console.log('[Facilitator] After verify', context.result))
  .onVerifyFailure(async (context) => console.log('[Facilitator] Verify failure', context.error))
  .onBeforeSettle(async () => console.log('[Facilitator] Before settle'))
  .onAfterSettle(async (context) => console.log('[Facilitator] After settle', context.result))
  .onSettleFailure(async (context) => console.log('[Facilitator] Settle failure', context.error));

// Register the Midnight scheme for Preview (example: facilitator.register(network, scheme)).
facilitator.register(MIDNIGHT_PREVIEW, new MidnightExactFacilitator(getConfig().indexer, CLAIMS));

// Create the web server and parse incoming request bodies as JSON.
const app = express();
app.use(express.json());

// Shared request checks from the example's /verify and /settle routes.
// Read the payment details from a request and check that the required fields are present.
function readRequest(req: express.Request, res: express.Response) {
  const { paymentPayload, paymentRequirements } = req.body as {
    paymentPayload: PaymentPayload;
    paymentRequirements: PaymentRequirements;
  };
  if (!paymentPayload || !paymentRequirements) {
    res.status(400).json({ error: 'Missing paymentPayload or paymentRequirements' });
    return undefined;
  }
  // Reject a missing, non-object, null or list-shaped payment payload.
  const payloadField: unknown = paymentPayload.payload;
  if (typeof payloadField !== 'object' || payloadField === null || Array.isArray(payloadField)) {
    res.status(400).json({ error: 'paymentPayload.payload must be an object' });
    return undefined;
  }
  // Check whether this facilitator has a registered handler for the request's version, scheme and network.
  const supportedKind = facilitator
    .getSupported()
    .kinds.some(
      (kind) =>
        kind.x402Version === paymentPayload.x402Version &&
        kind.scheme === paymentRequirements.scheme &&
        kind.network === paymentRequirements.network,
    );
  return { paymentPayload, paymentRequirements, supportedKind };
}

// Handle requests to check whether a payment is valid.
app.post('/verify', async (req, res) => {
  try {
    // Validate the request and return the error response if required details are missing or malformed.
    const r = readRequest(req, res);
    if (!r) return;
    // Report when no handler supports this payment version, scheme and network.
    if (!r.supportedKind) return res.json({ isValid: false, invalidReason: 'unsupported_scheme' });
    // Ask the registered scheme to check the payment, then send its result.
    const response: VerifyResponse = await facilitator.verify(r.paymentPayload, r.paymentRequirements);
    res.json(response);
  } catch (error) {
    // Log unexpected errors and tell the caller the error message.
    console.error('Verify error:', error);
    res.status(500).json({ error: error instanceof Error ? error.message : 'Unknown error' });
  }
});

// Handle requests to settle a payment.
app.post('/settle', async (req, res) => {
  try {
    // Validate the request and return the error response if required details are missing or malformed.
    const r = readRequest(req, res);
    if (!r) return;
    // Report when this facilitator does not support the requested payment type.
    if (!r.supportedKind) {
      return res.json({ success: false, errorReason: 'unsupported_scheme', transaction: '', network: r.paymentRequirements.network || 'unknown' });
    }
    // Ask the registered scheme to settle the payment, then send its result.
    const response: SettleResponse = await facilitator.settle(r.paymentPayload, r.paymentRequirements);
    res.json(response);
  } catch (error) {
    // Log unexpected errors and tell the caller the error message.
    console.error('Settle error:', error);
    res.status(500).json({ error: error instanceof Error ? error.message : 'Unknown error' });
  }
});

// Report which payment types this facilitator supports.
app.get('/supported', async (_req, res) => {
  try {
    res.json(facilitator.getSupported());
  } catch (error) {
    // Log unexpected errors and tell the caller the error message.
    console.error('Supported error:', error);
    res.status(500).json({ error: error instanceof Error ? error.message : 'Unknown error' });
  }
});

// Start listening on the selected port and print the local address and network.
app.listen(parseInt(PORT), () => {
  console.log(`[Facilitator] Listening on http://localhost:${PORT} (network ${MIDNIGHT_PREVIEW})`);
});
