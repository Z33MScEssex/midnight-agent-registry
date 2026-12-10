// In-memory tests for x402 request binding (Topic 14): no network, no wallet, no tNIGHT.
// The indexer is replaced by a stub that returns one made-up transaction, so the facilitator's own checks
// are what is tested. Keys are random throwaway keys. Run: npm run test:sim.

// These modules create temporary claim files and hold them outside the project folder.
import fs from 'node:fs'; // temp claim file
import os from 'node:os'; // temp folder
import path from 'node:path'; // temp file path
// Random bytes provide throwaway keys and transaction identifiers for the tests.
import { randomBytes } from 'node:crypto'; // random keys and transaction ids
// Vitest provides the test structure, assertions, and temporary replacement for fetch.
import { afterEach, describe, expect, it, vi } from 'vitest'; // test runner
// The wallet SDK creates the temporary signing keys used by the test payments.
import { createKeystore } from '@midnightntwrk/wallet-sdk'; // Topic 9 keystore
// These types describe the payment information exchanged by x402.
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types'; // x402 shapes
// Import the facilitator and payment helpers being tested, plus their network and asset settings.
import {
  MIDNIGHT_PREVIEW,
  NIGHT_ASSET,
  MidnightExactFacilitator,
  bindingPayload,
  prefixMessage,
  type MidnightPayload,
} from '../../demo/midnight-x402.js'; // the code under test

// Make a fresh throwaway Schnorr signing key for the Preview network.
const keystore = () => createKeystore({ kind: 'schnorr', secret: new Uint8Array(randomBytes(32)) }, 'preview'); // throwaway key
// This key represents the buyer who really made the payment.
const PAYER = keystore(); // the honest buyer
// This key represents someone trying to claim another buyer's payment.
const THIEF = keystore(); // someone who saw the payment on chain
// This address represents the agent receiving the payment.
const AGENT_A = keystore().getBech32Address().asString(); // the seller's receiving address
// Use a made-up transaction identifier so the test never needs a real payment.
const TX = randomBytes(33).toString('hex'); // a made-up transaction identifier

// The payment requirements Agent A's paywall sends (same fields as demo/agent-a.ts).
// Describe the exact scheme, network, asset, amount, receiver, timeout, and payment flow for the test.
const req: PaymentRequirements = {
  scheme: 'exact',
  network: MIDNIGHT_PREVIEW,
  asset: NIGHT_ASSET,
  amount: '100000',
  payTo: AGENT_A,
  maxTimeoutSeconds: 600,
  extra: { paymentFlow: 'upfront' },
};

// What a payer's client would send, signed by `signer` over `signedReq` (default: the real requirements).
// Build a payment proof, with optional inputs for testing different signers, requirements, transactions, and prefixes.
function proof(signer = PAYER, signedReq = req, tx = TX, prefixed = true): PaymentPayload {
  // Create the message that the signature must cover.
  const message = bindingPayload(signedReq, tx); // what is being bound
  // Put the transaction, public key, and signature into the Midnight payment payload.
  const payload: MidnightPayload = {
    transaction: tx,
    verifyingKey: signer.getPublicKey(),
    signature: signer.signData(prefixed ? prefixMessage(message) : message),
  };
  // Return the payload together with the standard x402 version and requirements.
  return { x402Version: 2, accepted: req, payload };
}

// The indexer's answer for TX: PAYER spent, AGENT_A received 100000 NIGHT, just now, successfully.
// Replace fetch with a response containing one successful transaction matching those details.
function stubIndexer(spender = PAYER.getBech32Address().asString()) {
  // Supply the fields the facilitator checks when it reads a transaction from the indexer.
  const tx = {
    hash: 'aa',
    block: { timestamp: Date.now() },
    unshieldedCreatedOutputs: [{ owner: AGENT_A, value: '100000', tokenType: NIGHT_ASSET }],
    unshieldedSpentOutputs: [{ owner: spender }],
    transactionResult: { status: 'SUCCESS' },
  };
  // Make requests return the made-up transaction as JSON.
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ data: { transactions: [tx] } })));
}

// Make a facilitator using an invalid indexer address and a fresh temporary file for its payment claims.
const facilitator = () =>
  new MidnightExactFacilitator('http://indexer.invalid', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'x402-')), 'claims.json'), 0);

// Remove the temporary fetch replacement after each test.
afterEach(() => vi.unstubAllGlobals());

// Group the tests for binding a payment proof to its buyer, requirements, and transaction.
describe('x402 request binding on Midnight', () => {
  // Check that the valid payer succeeds once and that the same payment cannot be claimed again.
  it('accepts the payer, then refuses the same payment a second time', async () => {
    stubIndexer();
    const f = facilitator();
    expect(await f.verify(proof(), req)).toMatchObject({ isValid: true, payer: PAYER.getBech32Address().asString() });
    expect(await f.settle(proof(), req)).toMatchObject({ success: true });
    expect(await f.settle(proof(), req)).toMatchObject({ success: false, errorReason: 'payment_already_used' });
  });

  // Check that signing someone else's transaction does not make the thief its payer.
  it('refuses a thief who signs the payer\'s transaction with their own key, and holds no claim', async () => {
    stubIndexer();
    const f = facilitator();
    expect(await f.settle(proof(THIEF), req)).toMatchObject({ success: false, errorReason: 'payer_mismatch' });
    expect(await f.settle(proof(), req)).toMatchObject({ success: true }); // the real payer is not blocked
  });

  // Check that a signature for a lower price cannot be used to satisfy the real requirements.
  it('refuses a signature made for different requirements (a lower amount)', async () => {
    stubIndexer();
    const cheaper = { ...req, amount: '1' };
    expect(await facilitator().settle(proof(PAYER, cheaper), req)).toMatchObject({ errorReason: 'invalid_signature' });
  });

  // Check that a signature for one transaction cannot be reused with another transaction identifier.
  it('refuses a signature over a different transaction id', async () => {
    stubIndexer();
    const other = randomBytes(33).toString('hex');
    const p = proof(PAYER, req, other); // signed for `other`
    (p.payload as MidnightPayload).transaction = TX; // but presented for TX
    expect(await facilitator().settle(p, req)).toMatchObject({ errorReason: 'invalid_signature' });
  });

  // Check that the signature is rejected when it lacks the Midnight message prefix.
  it('refuses a signature without the midnight_signed_message prefix', async () => {
    stubIndexer();
    expect(await facilitator().settle(proof(PAYER, req, TX, false), req)).toMatchObject({ errorReason: 'invalid_signature' });
  });

  // Check that missing signatures and keys of the wrong type are rejected as invalid payloads.
  it('refuses a proof with no signature (the version 1 format) and a non-Schnorr key', async () => {
    stubIndexer();
    const f = facilitator();
    const bare = { x402Version: 2, accepted: req, payload: { transaction: TX } } as PaymentPayload;
    expect(await f.settle(bare, req)).toMatchObject({ errorReason: 'invalid_payload' });
    const p = proof();
    (p.payload as MidnightPayload).verifyingKey = { tag: 'ecdsa', value: '02' + 'ab'.repeat(32) };
    expect(await f.settle(p, req)).toMatchObject({ errorReason: 'invalid_payload' });
  });

  // Check that the facilitator rejects a proof when the transaction inputs were spent by another address.
  it('refuses a payer who did not spend all the inputs', async () => {
    stubIndexer(THIEF.getBech32Address().asString()); // someone else spent the inputs
    expect(await facilitator().settle(proof(), req)).toMatchObject({ errorReason: 'payer_mismatch' });
  });
});
