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

// This file manages the Midnight blockchain wallets used by the registry and demos.
// It builds wallets from secret keys, syncs them with the network, saves their state
// to disk, checks they have enough funds, balances transactions, and sends tNIGHT.

// Bring in Node's built-in hashing tool. It is used later to turn a wallet's master
// seed into a short, safe identifier for its saved state filename.
import { createHash } from 'node:crypto';
// Bring in Node's built-in file tools for checking, creating folders, reading,
// writing, and renaming wallet state files on disk.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
// Bring in path helpers to get the folder name of a file and join path parts safely.
import { dirname, join } from 'node:path';
// Convert a file URL into a normal file path. The project docs note this avoids
// breaking when a folder name contains a space.
import { fileURLToPath } from 'node:url';
// Bring in core Midnight ledger version 9 types and helpers: public keys,
// transactions, ledger parameters, token types, and secret key tools.
import {
  type CoinPublicKey,
  type EncPublicKey,
  type FinalizedTransaction,
  type PreBinding,
  type Proof,
  type SignatureEnabled,
  Transaction,
  LedgerParameters,
  unshieldedToken,
  nativeToken, // LOCAL CHANGE (2026-11-26): used by transferNight, copied from the private-party example
  ZswapSecretKeys,
} from '@midnight-ntwrk/midnight-js-protocol/v9';
// Bring in Midnight.js shared types for wrapped transactions and the wallet
// interface that Midnight.js expects a wallet provider to implement.
import {
  LedgerTransaction,
  type Ledger9WalletProvider,
  type TransactionAnswer,
} from '@midnight-ntwrk/midnight-js-types';
// Bring in a helper that returns a time one hour from now, used as the default
// expiry time (time to live, or TTL) for transactions.
import { ttlOneHour } from '@midnight-ntwrk/midnight-js-utils';
// Bring in the Midnight Wallet SDK: the three sub-wallets (shielded, unshielded,
// and DUST), the combined WalletFacade wrapper, protocol version tools, and address types.
import {
  DefaultForkSchedule,
  ProtocolVersion,
  WalletTransaction,
  DustWallet,
  InMemoryTransactionHistoryStorage,
  mergeWalletEntries,
  ShieldedWallet,
  UnshieldedWallet,
  WalletEntrySchema,
  WalletFacade,
  type FacadeState,
  type UnshieldedKeystore,
  type WalletSeeds,
  ShieldedAddress,
  ShieldedCoinPublicKey,
  ShieldedEncryptionPublicKey,
  type UnshieldedAddress, // LOCAL CHANGE (2026-11-26): transferNight's recipient type
} from '@midnightntwrk/wallet-sdk';
// Bring in Midnight's testkit helpers for building a wallet from a network
// configuration, along with its built-in logger.
import {
  type DustWalletOptions,
  type EnvironmentConfiguration,
  FluentWalletBuilder,
  logger as testkitLogger,
} from '@midnight-ntwrk/testkit-js';
// Bring in RxJS, a library for handling streams of updates over time. The wallet
// publishes its sync and balance progress as a stream of state updates.
import * as Rx from 'rxjs';
// Bring in the Logger type from Pino, the logging library used to print status messages.
import type { Logger } from 'pino';

// A proven, not yet bound ledger 9 transaction: what a contract call or deploy
// hands the wallet to balance.
// Give a shorter name to a transaction that has signatures and a zero-knowledge proof,
// but has not yet been bound (finalised with fees and change).
type UnboundTransaction = Transaction<SignatureEnabled, Proof, PreBinding>;

/**
 * Midnight.js 5 passes transactions as era-tagged byte handles. Decode a proven
 * one into the ledger 9 transaction the wallet SDK balances.
 */
// Unpack a wrapped Midnight.js transaction handle into a ledger 9 UnboundTransaction.
export function unboundFromHandle(handle: LedgerTransaction<'Unbound'>): UnboundTransaction {
  // Stop with an error if the transaction is not from ledger version 9.
  if (handle.era !== 'v9') throw new Error(`expected a ledger 9 transaction, got ${handle.era}`);
  // Turn the raw bytes back into a ledger 9 transaction object ready for balancing.
  return Transaction.deserialize('signature', 'proof', 'pre-binding', handle.serialize());
}

/** The secret a wallet is built from: a hex seed or a BIP-39 mnemonic. */
// Describe the two ways a wallet secret can be supplied: a hexadecimal seed string
// or a human-readable recovery phrase (BIP-39 mnemonic).
export type WalletSecret = { kind: 'seed'; value: string } | { kind: 'mnemonic'; value: string };

// testkit logs through its own module-level logger. At info it prints the
// wallet's indexer and relay URLs, which carry the Blockfrost project_id, and
// two lines per sync update. Keep only its warnings and errors.
// Turn down testkit's log level so it does not leak secret API keys or flood the output.
testkitLogger.level = 'warn';

// Wrap the Midnight Wallet SDK in a class that Midnight.js can use to balance,
// sign, and submit transactions.
export class MidnightWalletProvider implements Ledger9WalletProvider {
  // The main WalletFacade that combines the shielded, unshielded, and DUST sub-wallets.
  readonly wallet: WalletFacade;
  // The keystore holding the unshielded (public) signing keys for this wallet.
  readonly unshieldedKeystore: UnshieldedKeystore;

  // Private keys used for shielded (privacy-preserving) coins and encryption.
  private readonly zswapSecretKeys: ZswapSecretKeys;

  // Private constructor so callers must use the async `build` method below instead
  // of constructing this class directly.
  private constructor(
    private readonly logger: Logger,
    wallet: WalletFacade,
    private readonly seeds: WalletSeeds,
    unshieldedKeystore: UnshieldedKeystore,
  ) {
    // Store the combined wallet facade and unshielded keystore on this instance.
    this.wallet = wallet;
    this.unshieldedKeystore = unshieldedKeystore;
    // Derive the shielded (Zswap) secret keys from the shielded seed.
    this.zswapSecretKeys = ZswapSecretKeys.fromSeed(seeds.shielded);
  }

  // Return the public key used to receive shielded coins.
  getCoinPublicKey(): CoinPublicKey {
    return this.zswapSecretKeys.coinPublicKey;
  }

  // Return the public key used so others can encrypt shielded coin details for this wallet.
  getEncryptionPublicKey(): EncPublicKey {
    return this.zswapSecretKeys.encryptionPublicKey;
  }

  // Wallet SDK 2 balances and submits handles adopted at the chain's current
  // protocol version, and hands back a handle to unwrap. The keys come from the
  // seeds the wallet was started with, so balancing no longer takes them.
  // Balance a transaction by adding the needed coins and DUST fees, sign it, and
  // finalise it so it is ready to be sent to the network.
  async balanceTx(
    handle: LedgerTransaction<'Unbound'>,
    ttl: Date = ttlOneHour(),
  ): Promise<TransactionAnswer> {
    // Decode the incoming transaction handle into a ledger 9 transaction.
    const tx = unboundFromHandle(handle);
    // Ask the wallet what protocol version the blockchain is currently running.
    const active = await this.activeProtocolVersion();
    // Ask the wallet to work out which coins and fees are needed to balance the
    // transaction, producing a "recipe" (a draft waiting to be signed and finalised).
    const recipe = await this.wallet.balanceUnboundTransaction(
      WalletTransaction.adopt('Unbound', tx, active),
      { ttl },
    );
    // Balancing may add unshielded inputs (e.g. NIGHT spent to fund a
    // contract's receiveUnshielded). Those inputs need signatures from the
    // unshielded keystore; without this step the node rejects the transaction
    // with InputsSignaturesLengthMismatch (Custom error 192).
    // Sign any unshielded parts of the recipe using the unshielded keystore.
    const signed = await this.wallet.signRecipe(recipe, (payload) =>
      this.unshieldedKeystore.signDataAsync(payload),
    );
    // Turn the signed recipe into a finalised transaction.
    const finalized = await this.wallet.finalizeRecipe(signed);
    // Find which protocol epoch (version range) is valid for this active version.
    const accepted = ProtocolVersion.epochOf(active, DefaultForkSchedule.v9);
    // Unwrap the wallet transaction back into a plain ledger 9 FinalizedTransaction.
    const unwrapped = WalletTransaction.unwrapWithin<FinalizedTransaction>(finalized, accepted);
    // The result is an Either type: 'Left' means an error occurred, 'Right' means success.
    if (unwrapped._tag === 'Left') throw unwrapped.left;
    return unwrapped.right;
  }

  // Send a finalised transaction to the Midnight network and return its transaction ID.
  async submitTx(tx: LedgerTransaction<'Finalized', 'v9'> | FinalizedTransaction): Promise<string> {
    // If the caller passed a wrapped Midnight.js handle, decode it into a plain
    // FinalizedTransaction; otherwise use it as it is.
    const finalized: FinalizedTransaction = LedgerTransaction.isLedgerTransaction(tx)
      ? Transaction.deserialize('signature', 'proof', 'binding', tx.serialize())
      : tx;
    // Check the chain's active protocol version so the wallet adopts the transaction properly.
    const active = await this.activeProtocolVersion();
    // Submit the transaction through the wallet facade.
    return this.wallet.submitTransaction(WalletTransaction.adopt('Finalized', finalized, active));
  }

  // Read one snapshot from the wallet's state stream and return the chain's active
  // protocol version.
  private async activeProtocolVersion(): Promise<ProtocolVersion.ProtocolVersion> {
    return (await Rx.firstValueFrom(this.wallet.state())).activeProtocolVersion;
  }

  /** This wallet's own shielded address, for self-transfers. */
  // Build this wallet's shielded address from its coin public key and encryption public key.
  getShieldedAddress(): ShieldedAddress {
    return new ShieldedAddress(
      ShieldedCoinPublicKey.fromHexString(this.getCoinPublicKey()),
      ShieldedEncryptionPublicKey.fromHexString(this.getEncryptionPublicKey()),
    );
  }

  /**
   * Send `amount` of `tokenType` from this wallet back to itself.
   *
   * You don't need this to pay a contract. A coin a circuit `receiveShielded`s
   * is a NEW coin the transaction creates: pass `freshCoin(color, value)` from
   * src/test/coins.ts, and the wallet pays for it from whichever
   * coins it selects and makes change. That pays an exact amount, and since
   * the nonce is fresh, nobody who knows your wallet's coins (whoever minted or
   * sent them) can recognise it. Earlier examples did a self-transfer like
   * this before every deposit to get the same effect.
   *
   * What it is for: reshaping the wallet itself, for example to hold a coin of
   * an exact value for a test.
   */
  // Send a chosen amount of a shielded token back to this same wallet to create a
  // coin of that exact size with a fresh nonce (a unique random number), then wait
  // until the wallet sees the full balance again.
  async splitShieldedCoin(
    tokenType: string,
    amount: bigint,
    ttl: Date = ttlOneHour(),
  ): Promise<void> {
    // Helper function that waits for the wallet to sync and reads the current
    // shielded balance for this token type (or 0 if none is held).
    const balanceOf = async (): Promise<bigint> => {
      const state = await this.wallet.waitForSyncedState();
      return state.shielded.balances[tokenType] ?? 0n;
    };
    // A self-transfer is value preserving for this token (fees are paid in
    // DUST), so the pre-transfer balance is what we wait to see come back.
    // Record the balance before the transfer so we know when the split has settled.
    const expected = await balanceOf();

    // Log the start of the self-transfer, showing only the first 16 characters of the token ID.
    this.logger.info(`Self-transferring ${amount} of ${tokenType.slice(0, 16)}… to re-nonce`);
    // Build a shielded transfer recipe sending `amount` back to our own shielded address,
    // with this wallet paying the transaction fees.
    const recipe = await this.wallet.transferTransaction(
      [
        {
          type: 'shielded',
          outputs: [{ type: tokenType, receiverAddress: this.getShieldedAddress(), amount }],
        },
      ],
      { ttl, payFees: true },
    );
    // Sign any unshielded parts of the recipe (such as fee handling if needed).
    const signed = await this.wallet.signRecipe(recipe, (payload) =>
      this.unshieldedKeystore.signDataAsync(payload),
    );
    // Finalise the signed recipe into a ready transaction and submit it to the network.
    const finalized = await this.wallet.finalizeRecipe(signed);
    await this.wallet.submitTransaction(finalized);

    // submitTransaction returns once the transaction is accepted, not once it
    // is on chain and indexed. Until then the input coin is spent and the
    // replacement is not visible yet, so wait for the balance to reappear
    // before anyone tries to use the new coin.
    // Give the network up to 300 seconds (5 minutes) to confirm and index the new coin.
    const deadline = Date.now() + 300_000;
    // Loop until the balance returns to the expected total or the deadline passes.
    for (;;) {
      if ((await balanceOf()) === expected) {
        this.logger.info('Re-nonced coin is visible; split complete');
        return;
      }
      // If 300 seconds have passed without settling, stop with an error.
      if (Date.now() > deadline) {
        throw new Error(`Split of ${tokenType} did not settle within 300s`);
      }
      // Wait 2 seconds before checking the balance again.
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }

  // LOCAL CHANGE (2026-11-26): copied verbatim from midnight-examples private-party src/wallet.ts
  // (research plan Topic 12). Agent B pays Agent A with it.
  /**
   * Sends unshielded NIGHT to another wallet, paying this wallet's own fees.
   *
   * Whether the NIGHT sent here goes on to generate DUST depends entirely on the
   * RECIPIENT's key: the ledger creates a DUST UTXO only when a NIGHT UTXO is
   * created under a key that already has an entry in its Registration Table. So an
   * unregistered recipient ends up holding NIGHT while still having zero DUST —
   * which is exactly the precondition the sponsorship demo needs.
   */
  // Send a public (unshielded) amount of NIGHT tokens to another address and return
  // the resulting transaction ID. Agent B uses this to pay Agent A.
  async transferNight(
    to: UnshieldedAddress,
    amount: bigint,
    ttl: Date = ttlOneHour(),
  ): Promise<string> {
    // Build an unshielded transfer recipe sending the native NIGHT token to `to`.
    const recipe = await this.wallet.transferTransaction(
      [
        {
          type: 'unshielded',
          outputs: [{ type: nativeToken().raw, receiverAddress: to, amount }],
        },
      ],
      { ttl },
    );
    // Sign the recipe with this wallet's unshielded keystore.
    const signed = await this.wallet.signRecipe(recipe, (payload) =>
      this.unshieldedKeystore.signDataAsync(payload),
    );
    // Finalise the signed recipe and submit it to the network, returning the transaction ID.
    const finalized = await this.wallet.finalizeRecipe(signed);
    return await this.wallet.submitTransaction(finalized);
  }

  // Start the wallet so it connects to the network and begins syncing with the blockchain.
  async start(): Promise<void> {
    this.logger.info('Starting wallet...');
    await this.wallet.start(this.seeds);
  }

  // Stop the wallet and close its background network connections.
  async stop(): Promise<void> {
    return this.wallet.stop();
  }

  /**
   * Build an un-started wallet provider from a seed or mnemonic. A new wallet's
   * first sync takes seconds on a local devnet and about 6 minutes on preprod,
   * where it skips the Ledger 8 DUST history.
   */
  // Create a MidnightWalletProvider configured for a given network and secret,
  // restoring previously saved state from disk if a valid snapshot exists.
  static async build(
    logger: Logger,
    env: EnvironmentConfiguration,
    secret: WalletSecret,
  ): Promise<MidnightWalletProvider> {
    // Set fee calculation options for the DUST sub-wallet (DUST pays transaction fees).
    const dustOptions: DustWalletOptions = {
      ledgerParams: LedgerParameters.initialParameters(),
      additionalFeeOverhead: 1_000n,
      feeBlocksMargin: 5,
    };

    // Start configuring a wallet builder for the chosen network with the DUST options.
    const base = FluentWalletBuilder.forEnvironment(env)
      .withDustOptions(dustOptions);
    // Attach the wallet's secret, using either a recovery phrase or a hex seed.
    const builder =
      secret.kind === 'mnemonic'
        ? base.withMnemonic(secret.value)
        : base.withSeed(secret.value);

    // Tell the builder to skip old Ledger 8 DUST history so a fresh sync is much faster.
    skipLedgerV8DustHistory(builder);

    // Build the wallet objects without starting network sync yet.
    const built = await builder.buildWithoutStarting();
    // Pull out the derived seeds and unshielded keystore from the built result.
    const { seeds, keystore } = built;
    // If a valid saved state file exists on disk for this wallet, restore it to avoid
    // syncing from block 0; otherwise keep the freshly built wallet.
    const wallet = await restoreSavedState(logger, env, builder, dustOptions, built.wallet, seeds.masterSeed);

    // Log how the wallet was built and its public Bech32 address (never the secret).
    logger.info(
      `Wallet built from ${secret.kind}; address ${String(keystore.getBech32Address())}`,
    );

    // Wrap everything in a MidnightWalletProvider and hand it back.
    return new MidnightWalletProvider(logger, wallet, seeds, keystore);
  }
}

// Safely check whether a sub-wallet's progress object reports that syncing is
// completely finished. Uses runtime type checks because the object's shape is unknown.
function isProgressStrictlyComplete(progress: unknown): boolean {
  // If progress is missing or not an object, it cannot be complete.
  if (!progress || typeof progress !== 'object') {
    return false;
  }
  // Treat the object as possibly having an `isStrictlyComplete` method.
  const candidate = progress as { isStrictlyComplete?: unknown };
  // If that method is not a function, treat syncing as not complete.
  if (typeof candidate.isStrictlyComplete !== 'function') {
    return false;
  }
  // Call the method and return its true/false result.
  return (candidate.isStrictlyComplete as () => boolean)();
}

// Wait until all three sub-wallets (shielded, unshielded, and DUST) have finished
// syncing with the blockchain, then save the synced state to disk.
export async function syncWallet(
  logger: Logger,
  wallet: WalletFacade,
  timeout = 300_000,
): Promise<FacadeState> {
  logger.info('Syncing wallet...');
  // Count how many state updates the wallet sends while syncing, for logging.
  let emissionCount = 0;
  // Listen to the wallet's stream of state updates until one arrives where all three
  // sub-wallets are completely synced.
  const state = await Rx.firstValueFrom(
    wallet.state().pipe(
      // On every update, log which sub-wallets have finished syncing and debug details
      // for any that are still catching up.
      Rx.tap((state: FacadeState) => {
        emissionCount++;
        const shielded = isProgressStrictlyComplete(state.shielded.progress);
        const unshielded = isProgressStrictlyComplete(state.unshielded.progress);
        const dust = isProgressStrictlyComplete(state.dust.progress);
        logger.info(
          `Wallet sync [${emissionCount}]: shielded=${shielded}, unshielded=${unshielded}, dust=${dust}`,
        );
        if (!shielded) {
          logger.debug(`  shielded.progress: ${JSON.stringify(state.shielded.progress)}`);
        }
        if (!unshielded) {
          logger.debug(`  unshielded.progress: ${JSON.stringify(state.unshielded.progress)}`);
        }
        if (!dust) {
          logger.debug(`  dust.progress: ${JSON.stringify(state.dust.progress)}`);
        }
      }),
      // Ignore updates until shielded, DUST, and unshielded progress are all complete.
      Rx.filter(
        (state: FacadeState) =>
          isProgressStrictlyComplete(state.shielded.progress) &&
          isProgressStrictlyComplete(state.dust.progress) &&
          isProgressStrictlyComplete(state.unshielded.progress),
      ),
      // Log once the filter lets the first fully synced state through.
      Rx.tap(() => logger.info(`Wallet sync complete after ${emissionCount} emissions`)),
      // Fail with a timeout error if no update arrives within `timeout` milliseconds.
      Rx.timeout({
        each: timeout,
        with: () =>
          Rx.throwError(
            () => new Error(`Wallet sync timeout after ${timeout}ms (${emissionCount} emissions received)`),
          ),
      }),
      // Log any sync error and pass it on so the caller receives it.
      Rx.catchError((err) => {
        logger.error(`Wallet sync error: ${err}`);
        return Rx.throwError(() => err);
      }),
    ),
  );
  // Save the synced wallet state to disk so future runs can resume from here.
  await saveWalletState(logger, wallet);
  return state;
}

// ---------------------------------------------------------------------------
// Saved wallet state (remote networks)
// ---------------------------------------------------------------------------
// On a long-lived network a sync from genesis takes minutes per wallet, and
// every suite builds its wallets afresh. So after each sync the three
// sub-wallets' state is saved to the gitignored repo-root .wallet-state/,
// keyed by network ID and a hash of the master seed, and the next build of the
// same wallet restores it and syncs only the gap. The local devnet is skipped:
// it starts from a new genesis each time. MIDNIGHT_WALLET_STATE=off turns this
// off.
//
// Each save is stamped with the indexer's host and its tip (height and block
// hash), and a restore checks the stamp first. A network reset can keep the
// genesis hash (Preview's on 6 November 2026 did), so without the check a state
// from the old chain would be restored onto the new one. And indexers number
// events differently (Blockfrost's preprod ids run 22 behind the official
// indexer's), so a state from another indexer would resume from the wrong
// cursors. If the check fails, the wallet syncs from genesis and the next save
// replaces the file. A version 1 file (from before stamping) is restored as
// before and gets its stamp on the next save.

// LOCAL CHANGE (2026-11-26): keep wallet state inside registry/ (gitignored), not three folders up.
// Folder where saved wallet state files are stored, resolved safely with fileURLToPath.
const STATE_DIR = fileURLToPath(new URL('../.wallet-state/', import.meta.url));
// Remember which state file and indexer URL belong to each live WalletFacade object.
// A WeakMap frees the entry automatically once the wallet object is no longer in use.
const stateFiles = new WeakMap<WalletFacade, { file: string; indexer: string }>();

// Serialised (text) snapshots of each of the three sub-wallets.
type SubWalletStates = { shielded: string; unshielded: string; dust: string };
/** Where a state was synced: the indexer's host (never its URL, which can carry a token) and a block on its chain. */
// Stamp recorded with a saved state so we can verify it matches the current indexer and chain.
type ChainStamp = { indexer: string; height: number; blockHash: string };
// Shape of the JSON saved to disk: version 1 has no stamp, version 2 includes a ChainStamp.
type SavedWalletState = ({ version: 1 } | { version: 2; chain: ChainStamp }) & SubWalletStates;

/** POST a GraphQL query to the indexer; undefined if it can't be reached. */
// Send a GraphQL query (the query language Midnight's indexer uses) over HTTP POST
// and return the data field, or undefined if the request fails or times out.
async function indexerQuery<T>(indexerHttpUrl: string, query: string): Promise<T | undefined> {
  try {
    // Post the JSON-encoded query with a 30-second timeout.
    const res = await fetch(indexerHttpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(30_000),
    });
    // If the HTTP response succeeded, parse the JSON and return its `data` field.
    return res.ok ? ((await res.json()) as { data?: T }).data : undefined;
  } catch {
    // Treat any network, timeout, or JSON error as "indexer could not be reached".
    return undefined;
  }
}

/** A stamp for the indexer's current tip, or undefined if it can't be read. */
// Ask the indexer for its latest block's height and hash, and build a ChainStamp.
async function readChainStamp(indexerHttpUrl: string): Promise<ChainStamp | undefined> {
  // Query the indexer for the latest block's height and hash.
  const data = await indexerQuery<{ block?: { height?: number; hash?: string } | null }>(
    indexerHttpUrl,
    '{ block { height hash } }',
  );
  // Extract the height and block hash from the reply.
  const height = data?.block?.height;
  const blockHash = data?.block?.hash;
  // Reject missing or invalid values (height must be a positive number, hash a string).
  if (typeof height !== 'number' || height <= 0 || typeof blockHash !== 'string') return undefined;
  // Store only the host part of the URL so no secret query token is written to disk.
  return { indexer: new URL(indexerHttpUrl).host, height, blockHash };
}

/** Null when `stamp` is from this indexer and its block is still on the chain, else why not. */
// Verify that a saved ChainStamp matches the current indexer host and that the
// recorded block hash still exists at the same block height.
async function checkChainStamp(indexerHttpUrl: string, stamp: ChainStamp): Promise<string | null> {
  // Extract the host name of the indexer we are using now.
  const host = new URL(indexerHttpUrl).host;
  // Refuse the saved state if it came from a different indexer host.
  if (stamp.indexer !== host) return `it was synced against ${stamp.indexer}, not ${host}`;
  // Ask the indexer for the block hash at the exact height stored in the stamp.
  const data = await indexerQuery<{ block?: { hash?: string } | null }>(
    indexerHttpUrl,
    `{ block(offset: { height: ${Math.trunc(stamp.height)} }) { hash } }`,
  );
  // Read the returned block hash.
  const hash = data?.block?.hash;
  // If no hash came back, the block is missing (for example after a reset) or the indexer failed.
  if (typeof hash !== 'string') return `the indexer has no block ${stamp.height} or can't be reached (was the network reset?)`;
  // If the hash differs, the chain was reset or forked since the state was saved.
  if (hash !== stamp.blockHash) return `block ${stamp.height} is ${hash}, not ${stamp.blockHash} (was the network reset?)`;
  // Returning null means every check passed and the saved state is safe to restore.
  return null;
}

// Work out the path of the saved state file for a given network and master seed,
// or return undefined when state saving is disabled or on a local devnet.
function stateFileFor(networkId: string, masterSeed: string): string | undefined {
  // Skip saving on the local devnet (which starts fresh each time) or when turned off via env var.
  if (networkId === 'undeployed' || process.env['MIDNIGHT_WALLET_STATE'] === 'off') return undefined;
  // Hash the master seed with SHA-256 and take the first 16 hex characters so the
  // filename identifies the wallet without revealing the seed.
  const id = createHash('sha256').update(masterSeed).digest('hex').slice(0, 16);
  // Build the full path inside the wallet state folder.
  return join(STATE_DIR, `${networkId}-${id}.json`);
}

/**
 * Turn on the Wallet SDK's `skipLedgerV8DustHistory` for the DUST wallet the
 * builder makes. On a chain that crossed the Ledger 9 fork in place (preprod,
 * Preview, Mainnet), the fork emptied all DUST state and re-emitted live
 * DUST as Ledger 9 events, so a fresh wallet can start at the fork instead of
 * replaying every Ledger 8 DUST event from genesis: the slow part of a first
 * sync. Only fresh starts read it (a restore resumes from its saved cursor),
 * and on a chain that never crossed the fork it changes nothing. The cost is
 * the wallet's Ledger 8 DUST transaction history, which the examples don't use.
 * testkit's builder keeps its wallet configuration private, so it is set there.
 */
// Set the private `skipLedgerV8DustHistory` flag on testkit's builder config so a
// fresh wallet skips old Ledger 8 DUST history during its first sync.
function skipLedgerV8DustHistory(builder: FluentWalletBuilder): void {
  (builder as unknown as { config: { skipLedgerV8DustHistory?: boolean } }).config.skipLedgerV8DustHistory = true;
}

/** The three sub-wallets restored from a snapshot, configured as testkit's WalletFactory configures new ones. */
// Rebuild a WalletFacade from a saved snapshot by restoring each of the three
// sub-wallets with the exact same configuration testkit uses for a new wallet.
async function restoreFacade(
  builder: FluentWalletBuilder,
  dustOptions: DustWalletOptions,
  saved: SavedWalletState,
): Promise<WalletFacade> {
  // testkit keeps the builder's wallet configuration private and does not
  // export the function that derives it; reuse it so a restored wallet is
  // configured exactly like a new one.
  // Reach into the builder's internal config object using a TypeScript type cast.
  const config = (builder as unknown as { config: Parameters<typeof ShieldedWallet>[0] }).config;
  // Restore the shielded sub-wallet from its saved text snapshot.
  const shielded = ShieldedWallet(config).restore(saved.shielded);
  // Restore the unshielded sub-wallet with in-memory transaction history storage.
  const unshielded = UnshieldedWallet({
    ...config,
    txHistoryStorage: new InMemoryTransactionHistoryStorage(WalletEntrySchema, mergeWalletEntries),
  } as Parameters<typeof UnshieldedWallet>[0]).restore(saved.unshielded);
  // Restore the DUST sub-wallet with the same fee and cost parameters.
  const dust = DustWallet({
    ...config,
    costParameters: {
      ledgerParams: dustOptions.ledgerParams,
      additionalFeeOverhead: dustOptions.additionalFeeOverhead,
      feeBlocksMargin: dustOptions.feeBlocksMargin,
    },
  } as Parameters<typeof DustWallet>[0]).restore(saved.dust);
  // Combine the three restored sub-wallets back into a single WalletFacade.
  return WalletFacade.init({
    configuration: config as Parameters<typeof WalletFacade.init>[0]['configuration'],
    shielded: () => shielded,
    unshielded: () => unshielded,
    dust: () => dust,
  });
}

/** The saved wallet for this seed and network if there is one, else `fresh`. */
// Try to load and verify a saved wallet snapshot from disk. If none exists, or if
// the stamp check or restore fails, fall back to the freshly built wallet.
async function restoreSavedState(
  logger: Logger,
  env: EnvironmentConfiguration,
  builder: FluentWalletBuilder,
  dustOptions: DustWalletOptions,
  fresh: WalletFacade,
  masterSeed: string,
): Promise<WalletFacade> {
  // Determine the expected state file path (or undefined if saving is disabled).
  const file = stateFileFor(env.networkId, masterSeed);
  // Start by assuming we will use the freshly built wallet.
  let wallet = fresh;
  // Only attempt a restore if state saving is enabled and the file already exists.
  if (file && existsSync(file)) {
    try {
      // Read and parse the saved JSON file from disk.
      const saved = JSON.parse(readFileSync(file, 'utf8')) as SavedWalletState;
      // For version 2 files, check that the chain stamp matches the live indexer.
      const mismatch = saved.version === 2 ? await checkChainStamp(env.indexer, saved.chain) : null;
      if (mismatch) {
        // The stamp did not match, so log a warning and keep the fresh wallet.
        logger.warn(`Not restoring ${file}: ${mismatch}. Syncing from genesis.`);
      } else {
        // The stamp matched (or it is a version 1 file), so restore the three sub-wallets.
        wallet = await restoreFacade(builder, dustOptions, saved);
        // Log that the restore succeeded and note whether it had a chain stamp.
        logger.info(
          saved.version === 2
            ? `Restored wallet state from ${file} (chain check passed at block ${saved.chain.height}).`
            : `Restored wallet state from ${file} (no chain stamp yet; it gets one on the next save).`,
        );
      }
    } catch (error) {
      // If reading, parsing, or restoring throws an error, warn and sync from scratch.
      logger.warn(`Could not restore ${file} (${String(error)}); syncing from genesis.`);
    }
  }
  // Record the file path and indexer URL for this wallet so `saveWalletState` can update it later.
  if (file) stateFiles.set(wallet, { file, indexer: env.indexer });
  return wallet;
}

/** Save the wallet's state for the next build of the same wallet (no-op on the local devnet). */
// Serialise all three sub-wallets along with a fresh chain stamp and write them
// safely to disk so the next run can resume without syncing from scratch.
export async function saveWalletState(logger: Logger, wallet: WalletFacade): Promise<void> {
  // Look up where this wallet's state should be saved; do nothing if it is not tracked.
  const target = stateFiles.get(wallet);
  if (!target) return;
  const { file } = target;
  // Fetch the indexer's current block height and hash to stamp this snapshot.
  const chain = await readChainStamp(target.indexer);
  if (!chain) {
    // An unstamped save could never be checked, so keep the previous file.
    logger.warn(`Could not read the chain tip from the indexer; not saving wallet state to ${file}.`);
    return;
  }
  // Build the version 2 snapshot containing the chain stamp and all three sub-wallet states.
  const saved: SavedWalletState = {
    version: 2,
    chain,
    shielded: await wallet.shielded.serializeState(),
    unshielded: await wallet.unshielded.serializeState(),
    dust: await wallet.dust.serializeState(),
  };
  // Create the state folder if needed, restricted to the current user (permissions 0700).
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // Write to a temporary file first (owner read/write only, 0600) and then rename it
  // into place so a crash mid-write cannot leave a half-written state file.
  writeFileSync(`${file}.tmp`, JSON.stringify(saved), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
  logger.info(`Saved wallet state to ${file}.`);
}


// ---------------------------------------------------------------------------
// Which wallet a run uses
// ---------------------------------------------------------------------------

/** Genesis-funded seeds on the local `undeployed` devnet. */
// Fixed test seeds that start pre-funded on a local development network.
export const LOCAL_SEEDS = {
  ALICE: '0000000000000000000000000000000000000000000000000000000000000001',
  BOB: '0000000000000000000000000000000000000000000000000000000000000002',
  CHARLIE: '0000000000000000000000000000000000000000000000000000000000000003',
  DAVE: '000000000000000000000000000000000000000000000000000000000000000d',
} as const;

/** The four wallets a remote run is funded with. */
// Type allowing only one of the four standard wallet names: ALICE, BOB, CHARLIE, or DAVE.
export type Role = keyof typeof LOCAL_SEEDS;

/** Suite-specific role names and the wallet each one uses. */
// Map friendly role names from different example suites onto the four standard wallets.
const ROLE_ALIASES: Record<string, Role> = {
  ALICE: 'ALICE',
  BOB: 'BOB',
  CHARLIE: 'CHARLIE',
  DAVE: 'DAVE',
  ORGANIZER: 'ALICE',
  BIDDER_ONE: 'BOB',
  BIDDER_TWO: 'CHARLIE',
};

// Result returned by `resolveWallet`: the secret to open the wallet and its canonical role name.
export interface ResolvedWallet {
  secret: WalletSecret;
  /** The wallet `role` resolved to. */
  role: Role;
}

// Look up a wallet secret from environment variables starting with `prefix`,
// checking for either `<prefix>_MNEMONIC` or `<prefix>_SEED`.
function readSecret(prefix: string): WalletSecret | null {
  // Read the mnemonic env var, trimming edges and collapsing repeated spaces into one.
  const mnemonic = process.env[`${prefix}_MNEMONIC`]?.trim().replace(/\s+/g, ' ');
  // Read the hex seed env var, trimming any surrounding spaces.
  const seed = process.env[`${prefix}_SEED`]?.trim();
  // Refuse if both are set at the same time, so there is no ambiguity about which to use.
  if (mnemonic && seed) throw new Error(`Set only one of ${prefix}_MNEMONIC or ${prefix}_SEED.`);
  // If a recovery phrase was given, return it tagged as a mnemonic.
  if (mnemonic) return { kind: 'mnemonic', value: mnemonic };
  // If a hex seed was given, verify it contains only hex digits and has an even length.
  if (seed) {
    if (!/^[0-9a-fA-F]+$/.test(seed) || seed.length % 2 !== 0) {
      throw new Error(`${prefix}_SEED must be a hex string of even length (no 0x prefix).`);
    }
    return { kind: 'seed', value: seed };
  }
  // Neither environment variable was set.
  return null;
}

/**
 * The wallet for `role` on `network`: a genesis seed on `local`, otherwise
 * `MIDNIGHT_<NETWORK>_<ROLE>_SEED` or `_MNEMONIC` from the repo-root
 * `.env.<network>` that vitest loads. A suite-specific role (such as
 * ORGANIZER) is looked up under its own name first, then under the wallet it
 * maps to.
 */
// Find the right wallet secret and canonical role for a given network and role name.
export function resolveWallet(network: string, role = 'ALICE'): ResolvedWallet {
  // Convert the requested role to uppercase and map it to one of the four canonical roles.
  const canonical = ROLE_ALIASES[role.toUpperCase()];
  // Stop with an error if the role name is not recognised.
  if (!canonical) {
    throw new Error(`Unknown wallet role '${role}'. Known roles: ${Object.keys(ROLE_ALIASES).join(', ')}.`);
  }
  // On the local devnet, return the built-in genesis seed straight away.
  if (network === 'local') return { secret: { kind: 'seed', value: LOCAL_SEEDS[canonical] }, role: canonical };

  // On remote networks, build the environment variable prefixes to check:
  // first the requested role name, then the canonical role name it maps to.
  const upper = network.toUpperCase();
  const prefixes = [`MIDNIGHT_${upper}_${role.toUpperCase()}`, `MIDNIGHT_${upper}_${canonical}`];
  // Use a Set so we do not check the same prefix twice when role and canonical are identical.
  for (const prefix of new Set(prefixes)) {
    const secret = readSecret(prefix);
    if (secret) return { secret, role: canonical };
  }
  // If no matching environment variable was found, explain which variable to set.
  throw new Error(
    `No wallet for role '${canonical}' on network '${network}'. Set ` +
      `MIDNIGHT_${upper}_${canonical}_SEED (or _MNEMONIC) in the repo-root .env.${network}.`,
  );
}

// ---------------------------------------------------------------------------
// Funding gate for remote runs
// ---------------------------------------------------------------------------
//
// "Synced" is not "funded": a wallet that was never funded is at chain tip
// with no coins. This waits for NIGHT from the faucet, registers it for DUST
// generation, and waits for spendable DUST.
//
// testkit's waitForFunds does the same, but it re-syncs with a fixed 90 s
// timeout after the faucet transfer. Indexers back their progress updates off
// to ~4 min on an idle subscription, so that check can time out although the
// NIGHT has arrived. The DUST wait below is the readiness check instead.

/** How long to wait for a human to visit the faucet, and for DUST to accrue. */
// Maximum wait time in milliseconds for funding and DUST generation (defaults to 30 minutes).
const FUND_TIMEOUT_MS = Number(process.env['MIDNIGHT_FUND_TIMEOUT_MS'] ?? 30 * 60_000);

// Return true if any unshielded token balance in the wallet is greater than zero.
const hasNight = (s: FacadeState) => Object.values(s.unshielded.balances).some((v) => v > 0n);

/** The indexer's latest block time, or undefined while it can't be read. */
// Ask the indexer for the timestamp of its latest block, returning a Date or undefined.
async function latestBlockTime(indexerHttpUrl: string, timeoutMs: number): Promise<Date | undefined> {
  try {
    // Query the indexer for the latest block's timestamp, with at least a 1 ms timeout.
    const res = await fetch(indexerHttpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '{ block { timestamp } }' }),
      signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
    });
    // Parse the JSON reply and read the numeric timestamp.
    const body = (await res.json()) as { data?: { block?: { timestamp?: number } } };
    const ts = body.data?.block?.timestamp;
    // Convert the timestamp into a JavaScript Date if it is a valid number.
    return typeof ts === 'number' ? new Date(ts) : undefined;
  } catch {
    // Return undefined if the indexer cannot be reached or replies with invalid JSON.
    return undefined;
  }
}

/** 1 DUST is 10^15 Specks (SPECKS_PER_DUST in the ledger). */
// Number of Specks (the smallest unit of DUST) in 1 whole DUST, using BigInt for exact maths.
const SPECKS_PER_DUST = 10n ** 15n;

/**
 * The DUST a wallet must hold before a suite transacts: enough to pay for a
 * deploy. MIDNIGHT_MIN_DUST overrides it, in DUST (default 60).
 */
// Convert the minimum required DUST (default 60, or from MIDNIGHT_MIN_DUST) into Specks.
// Scales by 1 million first so fractional DUST values (up to 6 decimal places) work accurately.
const MIN_DUST_SPECKS = BigInt(
  Math.round(Number(process.env['MIDNIGHT_MIN_DUST'] ?? '60') * 1e6),
) * (SPECKS_PER_DUST / 10n ** 6n);

// Format a Speck count as a readable decimal DUST string with 6 decimal places.
function formatDust(specks: bigint): string {
  return `${specks / SPECKS_PER_DUST}.${(specks % SPECKS_PER_DUST).toString().padStart(15, '0').slice(0, 6)}`;
}

/**
 * Wait until the wallet holds at least `minCoins` spendable DUST coin(s).
 *
 * With `indexerHttpUrl`, also wait until the DUST is worth at least
 * MIN_DUST_SPECKS at the latest block's time, which is when the wallet values
 * it while balancing. DUST accrues after registration, so a freshly registered
 * wallet holds a coin worth almost nothing, too little to pay for a deploy
 * ("could not balance dust"). On a fresh local devnet the DUST exists from
 * genesis but is worth 0 until the first block after genesis.
 */
// Pause until the wallet has enough spendable DUST coins, and (when an indexer URL
// is given) until their value at the latest block reaches the minimum DUST threshold.
export async function waitForDust(
  logger: Logger,
  wallet: WalletFacade,
  minCoins = 1,
  timeoutMs = 180_000,
  indexerHttpUrl?: string,
): Promise<void> {
  // Work out the wall-clock time when waiting should give up.
  const deadline = Date.now() + timeoutMs;
  logger.info(`Waiting for >=${minCoins} spendable DUST coin(s) (timeout ${timeoutMs}ms)...`);
  // Wait for the first wallet state update that has at least `minCoins` available DUST coins.
  const state = await Rx.firstValueFrom(
    wallet.state().pipe(
      Rx.filter((s: FacadeState) => s.dust.availableCoins.length >= minCoins),
      Rx.take(1),
      Rx.timeout({
        each: timeoutMs,
        with: () => Rx.throwError(() => new Error(`No spendable DUST coin within ${timeoutMs}ms`)),
      }),
    ),
  );
  // If an indexer URL was provided, also wait until the DUST value reaches MIN_DUST_SPECKS.
  if (indexerHttpUrl) {
    logger.info(`Waiting for >=${formatDust(MIN_DUST_SPECKS)} DUST at the latest block...`);
    let latest = state;
    // Track when we last printed a progress line so we log at most once per minute.
    let lastLogged = 0;
    for (;;) {
      // Fetch the latest block's timestamp (giving this single request at most 10 seconds).
      const blockTime = await latestBlockTime(indexerHttpUrl, Math.min(10_000, deadline - Date.now()));
      // Calculate how much DUST the wallet holds at that block time (or 0 if time was unavailable).
      const balance = blockTime ? latest.dust.balance(blockTime) : 0n;
      // Stop waiting as soon as we have enough DUST.
      if (balance >= MIN_DUST_SPECKS) break;
      // Fail with an error if the overall deadline has passed.
      if (Date.now() > deadline) {
        throw new Error(
          `DUST at ${formatDust(balance)}, below ${formatDust(MIN_DUST_SPECKS)}, after ${timeoutMs}ms`,
        );
      }
      // Print a status update every 60 seconds while DUST builds up.
      if (Date.now() - lastLogged >= 60_000) {
        logger.info(`  DUST ${formatDust(balance)} / ${formatDust(MIN_DUST_SPECKS)}`);
        lastLogged = Date.now();
      }
      // Wait 5 seconds, then read the newest wallet state before checking again.
      await new Promise((r) => setTimeout(r, 5_000));
      latest = await Rx.firstValueFrom(wallet.state());
    }
  }
  logger.info('DUST ready.');
}

// Optional settings for `waitForNightThenDust` below.
export interface FundingGateOptions {
  /**
   * Register the wallet's NIGHT for DUST generation (default true). Pass false
   * for a wallet that must hold NIGHT but no DUST, such as a sponsored user.
   */
  registerDust?: boolean;
  /** Names the wallet in log lines. */
  label?: string;
}

/** How often, and how long to wait, when retrying DUST registration after a protocol-version mismatch. */
// Retry up to 10 times, waiting 2 seconds between attempts, if DUST registration hits a
// temporary protocol-version mismatch.
const DUST_REGISTRATION_RETRY_ATTEMPTS = 10;
const DUST_REGISTRATION_RETRY_DELAY_MS = 2_000;

// Exact error tag string that the Wallet SDK puts on ProtocolVersionMismatchError objects.
const PROTOCOL_VERSION_MISMATCH_TAG =
  '@midnightntwrk/wallet-sdk-abstractions/WalletTransaction/ProtocolVersionMismatchError';

// Check whether an unknown error value is the SDK's ProtocolVersionMismatchError.
function isProtocolVersionMismatchError(err: unknown): boolean {
  // The SDK's error carries `_tag` set to exactly this string (checked on
  // wallet-sdk-abstractions 3.0.0); the `name`/class-name checks add nothing.
  return (
    err != null &&
    typeof err === 'object' &&
    (err as { _tag?: unknown })._tag === PROTOCOL_VERSION_MISMATCH_TAG
  );
}

/**
 * Wallet SDK 2.0.0 can throw ProtocolVersionMismatchError on a
 * `registerNightUtxosForDustGeneration` call made while the facade is still
 * crossing a protocol boundary (midnight-examples#93). `waitForFunding`
 * waits for the facade to settle before registering, but a crossing can
 * still land between that read and this call — so retry over a few blocks
 * as a backstop.
 */
// Run the DUST registration callback and retry it on ProtocolVersionMismatchError
// up to DUST_REGISTRATION_RETRY_ATTEMPTS times.
async function registerNightUtxosForDustGenerationRetrying<T>(
  logger: Logger,
  label: string,
  register: () => Promise<T>,
): Promise<T> {
  let lastError: unknown;
  // Try registering on attempt 1 through the maximum retry count.
  for (let attempt = 1; attempt <= DUST_REGISTRATION_RETRY_ATTEMPTS; attempt += 1) {
    try {
      // Return immediately as soon as registration succeeds.
      return await register();
    } catch (err) {
      lastError = err;
      // If this is a different kind of error, or we have used all retries, stop and rethrow it.
      if (!isProtocolVersionMismatchError(err) || attempt === DUST_REGISTRATION_RETRY_ATTEMPTS) {
        throw err;
      }
      // Log the retry and wait briefly before trying again.
      logger.warn(
        `${label}: DUST registration hit ProtocolVersionMismatchError (attempt ${attempt}/${DUST_REGISTRATION_RETRY_ATTEMPTS}); retrying in ${DUST_REGISTRATION_RETRY_DELAY_MS}ms`,
      );
      await new Promise((resolve) => {
        setTimeout(resolve, DUST_REGISTRATION_RETRY_DELAY_MS);
      });
    }
  }
  // Fallback in case the loop ever exits without returning (should not happen in practice).
  throw lastError;
}

/**
 * Hold until the wallet can pay for transactions on a remote network. Returns
 * at once when it already can, so only a new wallet sees the faucet prompt.
 */
// Ensure a wallet on a remote network has tNIGHT, register any unregistered NIGHT
// coins (UTXOs, meaning unspent coin records) for DUST generation, and wait until
// enough DUST has built up to pay transaction fees.
export async function waitForNightThenDust(
  logger: Logger,
  wallet: WalletFacade,
  keystore: UnshieldedKeystore,
  envConfig: EnvironmentConfiguration,
  faucet: string,
  { registerDust = true, label = 'wallet' }: FundingGateOptions = {},
): Promise<void> {
  // Get the wallet's public Bech32 address so we can print it if funding is needed.
  const address = String(keystore.getBech32Address());
  // Bounded peek: if state() hasn't emitted yet, assume "not funded" and fall
  // into the wait below, which has its own timeout.
  // Take a quick look at the current wallet state (giving up after 30 seconds).
  const current = await Rx.firstValueFrom(
    wallet.state().pipe(
      Rx.timeout({ each: 30_000, with: () => Rx.of(null) }),
      Rx.catchError(() => Rx.of(null)),
    ),
  );
  // If we have no state yet or no NIGHT tokens, ask the user to fund this address
  // from the faucet and wait until NIGHT arrives.
  if (current === null || !hasNight(current)) {
    logger.info(`Fund ${label} with tNIGHT at ${faucet}; the run continues once it arrives.`);
    logger.info(`  address: ${address}`);
    if (!registerDust) logger.info('  This wallet must NOT have DUST delegated: send tNIGHT only.');
    // Wait on the wallet state stream until a state arrives with a non-zero NIGHT balance.
    await Rx.firstValueFrom(
      wallet.state().pipe(
        Rx.filter(hasNight),
        Rx.take(1),
        Rx.timeout({
          each: FUND_TIMEOUT_MS,
          with: () => Rx.throwError(() => new Error(`No NIGHT at ${address} within ${FUND_TIMEOUT_MS}ms`)),
        }),
      ),
    );
  }

  // If the caller specifically asked not to register for DUST, stop here once NIGHT is present.
  if (!registerDust) {
    logger.info(`${label}: NIGHT present; not registering it for DUST, by design.`);
    return;
  }

  // Registration needs the facade settled on one side of a protocol
  // boundary: the first state emission can land mid-crossing, while the
  // facade is still bound to the version the laggard wallets are on, and
  // registration then fails with ProtocolVersionMismatchError
  // (midnight-examples#93). testkit's syncWallet waits for the same
  // `protocol._tag === 'Settled'` reading; the retry below stays as a
  // backstop for a crossing that lands between this read and the call.
  // Bounded overall (`first`, not `each`): the state keeps emitting while the
  // wallets cross, so a per-emission timeout would never fire on a stall.
  // Remember the last protocol status seen so we can include it in any timeout error.
  let lastProtocol: FacadeState['protocol'] | undefined;
  // Wait until all sub-wallets agree on the same protocol version ('Settled').
  const state = await Rx.firstValueFrom(
    wallet.state().pipe(
      Rx.tap((s: FacadeState) => {
        lastProtocol = s.protocol;
      }),
      Rx.filter((s: FacadeState) => s.protocol._tag === 'Settled'),
      Rx.timeout({
        first: FUND_TIMEOUT_MS,
        with: () =>
          Rx.throwError(() => {
            const p = lastProtocol;
            const behind = p?._tag === 'Crossing' ? ` (${p.behind.join(', ')} behind)` : '';
            return new Error(
              `${label}: wallets still crossing a protocol boundary after ${FUND_TIMEOUT_MS}ms${behind}`,
            );
          }),
      }),
    ),
  );
  // Get the raw token identifier for unshielded NIGHT.
  const night = unshieldedToken().raw;
  // Find all available NIGHT coins in this wallet that are not yet registered to generate DUST.
  const unregistered = state.unshielded.availableCoins.filter(
    (coin) => coin.utxo.type === night && !coin.meta.registeredForDustGeneration,
  );
  // If the wallet currently has zero DUST and holds unregistered NIGHT coins, register them now.
  if (state.dust.balance(new Date()) === 0n && unregistered.length > 0) {
    logger.info(`${label}: registering ${unregistered.length} NIGHT UTXO(s) for DUST generation...`);
    // Build and sign the DUST registration recipe, retrying on transient protocol mismatches.
    const recipe = await registerNightUtxosForDustGenerationRetrying(
      logger,
      label,
      () =>
        wallet.registerNightUtxosForDustGeneration(
          unregistered,
          keystore.getPublicKey(),
          (payload) => keystore.signDataAsync(payload),
        ),
    );
    // Finalise and submit the registration transaction to the network.
    const txId = await wallet.submitTransaction(await wallet.finalizeRecipe(recipe));
    logger.info(`${label}: DUST registration submitted (${txId}).`);
  }
  // Wait until at least 1 DUST coin is spendable and has accrued enough value to pay fees.
  await waitForDust(logger, wallet, 1, FUND_TIMEOUT_MS, envConfig.indexer);
  logger.info(`${label}: funded and ready.`);
}

// Options passed to `startWallet` to choose the network, role, faucet, and sync timeout.
export interface StartWalletOptions {
  /** `local`, `preview`, `preprod`, ...: picks the seed and the funding gate. */
  network: string;
  /** The wallet to use (see resolveWallet). Defaults to ALICE. */
  role?: string;
  /** Faucet URL printed while a remote wallet waits for funds. */
  faucet: string;
  /** How long the first sync may take. */
  syncTimeoutMs: number;
}

/**
 * Build, start and sync the wallet for `role`, and on a remote network hold
 * until it has NIGHT and DUST (synced is not funded: a wallet with no DUST
 * fails its first submit). Call it once per wallet a suite needs:
 *
 *   const bob = await startWallet(logger, envConfig, { network, role: 'BOB', faucet, syncTimeoutMs });
 */
// Convenience helper that runs the full startup sequence for a wallet: resolve its
// secret, build it, start syncing, wait for sync to finish, and (on remote networks)
// wait until it has NIGHT and DUST ready.
export async function startWallet(
  logger: Logger,
  env: EnvironmentConfiguration,
  { network, role, faucet, syncTimeoutMs }: StartWalletOptions,
): Promise<MidnightWalletProvider> {
  // Look up the wallet secret and canonical role name for this network.
  const setup = resolveWallet(network, role);
  // Build the wallet provider (restoring any valid saved state from disk).
  const w = await MidnightWalletProvider.build(logger, env, setup.secret);
  // Start the wallet so it connects to the network.
  await w.start();
  // Wait until all three sub-wallets finish syncing, then save the updated state.
  await syncWallet(logger, w.wallet, syncTimeoutMs);
  // On remote networks, ensure the wallet has NIGHT and enough DUST before returning.
  if (network !== 'local') {
    await waitForNightThenDust(logger, w.wallet, w.unshieldedKeystore, env, faucet, { label: setup.role });
  }
  // Return the ready-to-use wallet provider.
  return w;
}
