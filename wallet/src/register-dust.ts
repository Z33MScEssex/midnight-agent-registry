// Step 3 of Option 1: wait for the faucet's tNIGHT, register it for DUST, and wait for DUST to appear.
// Assembled from Topic 9: "Building a wallet from a seed" steps 1-2 and
// "Registering NIGHT for DUST generation with the wallet SDK" steps 1-3. Config swapped to Preview.
// Import the WebSocket class so the wallet SDK can use a live connection in Node.
import { WebSocket } from 'ws'; // Topic 9 block 3: the SDK needs a WebSocket in Node
// Make WebSocket available globally, as the SDK expects.
(globalThis as any).WebSocket = WebSocket; // make it global, as the source does

// Import Buffer to turn the saved hexadecimal seed into bytes.
import { Buffer } from 'buffer'; // hex decoding
// Import RxJS, which provides tools for watching wallet updates.
import * as Rx from 'rxjs'; // streams of wallet state
// Import the wallet tools used to derive keys, connect wallet parts, and handle addresses.
import {
  WalletSeeds, // derives the three sub-wallet seeds
  WalletFacade, // one object in front of the three sub-wallets
  ShieldedWallet, // shielded sub-wallet
  DustWallet, // DUST sub-wallet
  UnshieldedWallet, // unshielded sub-wallet (holds tNIGHT)
  createKeystore, // signing keys for the unshielded wallet
  PublicKey, // public key from the keystore
  InMemoryTransactionHistoryStorage, // transaction history kept in memory
  WalletEntrySchema, // history record format
  mergeWalletEntries, // history merge rule
  DustAddress, // DUST address encoding
  MidnightBech32m, // address parser, also validates the network
} from '@midnightntwrk/wallet-sdk';
// Import the identifier for the NIGHT token held in the unshielded wallet.
import { unshieldedToken } from '@midnight-ntwrk/midnight-js-protocol/v9'; // the NIGHT token id
// Import the Preview network settings used to connect the wallet.
import { networkId, CONFIG } from './config.js'; // Preview endpoints
// Import the saved seed made by the wallet creation script.
import { readSeed } from './seed.js'; // the saved seed (never created here)

// Read the existing seed so this script uses the wallet that was already created.
const seed = readSeed(); // this script must reuse the wallet create-wallet.ts made
// Stop if the wallet has not been created yet.
if (!seed) throw new Error('No wallet yet. Run "npm run create" first.'); // stop rather than make a new wallet

// Format a raw NIGHT amount as whole NIGHT plus six decimal places.
// Topic 9 "Registering..." step 1: unit formatters (1 NIGHT = 10^6 STAR, 1 DUST = 10^15 SPECK).
const formatNight = (raw: bigint) =>
  `${raw / 1_000_000n}.${(raw % 1_000_000n).toString().padStart(6, '0')}`;
// Format a raw DUST amount as whole DUST plus fifteen decimal places.
const formatDust = (raw: bigint) =>
  `${raw / 1_000_000_000_000_000n}.${(raw % 1_000_000_000_000_000n).toString().padStart(15, '0')}`;

// Convert the saved seed from hexadecimal text into bytes and derive the wallet's three sub-wallet seeds.
// Topic 9 "Building a wallet from a seed" step 1: derive the sub-wallet seeds.
const seeds = WalletSeeds.fromMasterSeed(Buffer.from(seed, 'hex'));

// Topic 9 "Building a wallet from a seed" step 2: build the three sub-wallets behind a facade.
// Create the unshielded signing keys from the derived seed for the selected network.
const unshieldedKeystore = createKeystore({ kind: 'schnorr', secret: seeds.unshielded }, networkId);

// Set the network and connection details the wallet needs.
const configuration = {
  networkId,
  // Provide the indexer's web address for ordinary requests and live updates.
  indexerClientConnection: {
    indexerHttpUrl: CONFIG.indexerHttpUrl,
    indexerWsUrl: CONFIG.indexerWsUrl,
  },
  // Set the proof server and node relay addresses.
  provingServerUrl: new URL(CONFIG.proofServer),
  relayURL: new URL(CONFIG.node.replace(/^http/, 'ws')),
  // Keep transaction history in memory and combine entries using the wallet's merge rule.
  txHistoryStorage: new InMemoryTransactionHistoryStorage(WalletEntrySchema, mergeWalletEntries),
  // Set additional amounts used when the wallet estimates transaction fees.
  costParameters: {
    // Optional amount added to every fee the wallet declares. A DUST spend does not return it. Defaults to 0n.
    additionalFeeOverhead: 300_000_000_000_000n, // 0.3 DUST
    // Blocks to allow for finalization when estimating the fee.
    feeBlocksMargin: 5,
  },
};

// Start the shielded, unshielded, and DUST parts of the wallet behind one facade.
const wallet = await WalletFacade.init({
  configuration,
  shielded: (config) => ShieldedWallet(config).startWithSeed(seeds.shielded),
  unshielded: (config) => UnshieldedWallet(config).startWithPublicKey(PublicKey.fromKeyStore(unshieldedKeystore)),
  dust: (config) => DustWallet(config).startWithSeed(seeds.dust),
});
// Start the combined wallet with the derived seeds.
await wallet.start(seeds);

// Topic 9 "Registering..." step 1: wait for the faucet's tNIGHT.
// Print the address that should receive tNIGHT from the faucet.
console.log(`Send tNIGHT to: ${unshieldedKeystore.getBech32Address()}`);

// Watch wallet updates until the unshielded NIGHT balance is greater than zero.
const nightBalance = await Rx.firstValueFrom(
  wallet.state().pipe(
    // Limit how often wallet updates are checked, then read the NIGHT balance.
    Rx.throttleTime(10_000),
    Rx.map((state) => state.unshielded.balances[unshieldedToken().raw] ?? 0n),
    // Keep waiting while the balance is zero.
    Rx.filter((balance) => balance > 0n),
  ),
);
// Show the received amount in NIGHT units.
console.log(`tNIGHT received: ${formatNight(nightBalance)}`);

// Topic 9 "Registering..." step 2: sync, then register unregistered NIGHT for DUST.
// Tell the user that the wallet is waiting for its network data.
console.log('Waiting for full sync (can take a while on a new wallet)...'); // progress line, ours
// Wait until the wallet has a fully synchronised view of its state.
const state = await wallet.waitForSyncedState();

// Keep the NIGHT coins that are not yet registered to generate DUST.
const unregistered = state.unshielded.availableCoins.filter(
  (coin) => coin.meta?.registeredForDustGeneration !== true,
);

// If no coins need registering, report that and skip the transaction.
if (unregistered.length === 0) {
  console.log('All NIGHT is already registered for DUST generation.');
} else {
  // Send the DUST elsewhere by replacing this with another wallet's address.
  // Encode this wallet's DUST public key as an address for the selected network.
  const target = String(DustAddress.encodePublicKey(networkId, state.dust.publicKey));
  // Parse the address and check that it belongs to the selected network.
  const dustReceiver = MidnightBech32m.parse(target).decode(DustAddress, networkId);

  // Wait until the NIGHT has generated enough DUST to pay the registration's own fee.
  // Estimate the fee for registering the selected NIGHT coins.
  const { fee } = await wallet.estimateRegistration(unregistered);
  // Tell the user that the wallet is waiting for the fee amount in DUST.
  console.log('Waiting for enough DUST to pay the registration fee...'); // progress line, ours
  // Wait until the selected NIGHT coins have generated enough DUST.
  await wallet.waitForGeneratedDust(unregistered, fee);

  // Build a registration transaction signed by the unshielded wallet.
  const recipe = await wallet.registerNightUtxosForDustGeneration(
    unregistered,
    unshieldedKeystore.getPublicKey(),
    async (payload) => unshieldedKeystore.signData(payload),
    dustReceiver,
  );
  // Finalise the transaction, then send it to the network.
  const finalized = await wallet.finalizeRecipe(recipe);
  await wallet.submitTransaction(finalized);
  // Tell the user that the registration transaction was sent.
  console.log('Registration submitted.'); // progress line, ours
}

// Topic 9 "Registering..." step 3: wait until the DUST balance is positive.
// Watch wallet updates until it is synced and has some DUST.
await Rx.firstValueFrom(
  wallet.state().pipe(
    // Check updates every five seconds.
    Rx.throttleTime(5_000),
    // Ignore updates until the wallet is synced.
    Rx.filter((s) => s.isSynced),
    // Continue waiting until the current DUST balance is above zero.
    Rx.filter((s) => s.dust.balance(new Date()) > 0n),
  ),
);
// Read the latest DUST balance and show it in DUST units.
const dustBalance = (await Rx.firstValueFrom(wallet.state())).dust.balance(new Date());
console.log(`DUST balance: ${formatDust(dustBalance)}`);
// Stop the wallet and its network connections.
await wallet.stop();
