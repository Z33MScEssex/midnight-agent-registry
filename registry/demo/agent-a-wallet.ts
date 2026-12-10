// Agent A's receiving address on Preview. Only the address is needed to be paid, so no sync, no DUST.
// Pattern: wallet/src/create-wallet.ts + wallet/src/seed.ts (Topic 9): seed made once, owner-only file, never printed.
// This file gives Agent A a public Midnight wallet address so Agent B can pay it in tNIGHT on the Preview test network.
// Because Agent A only receives payments here, it does not need to sync (catch up with the blockchain) or hold DUST (the fee token used to send transactions).
// It creates a secret master seed (a random starting key for the wallet) once, saves it in an owner-only file, and never prints it.

// Load Node's built-in file system tool so this file can check, read and save the seed file on disk.
import fs from 'node:fs'; // seed file
// Load Node's built-in path tool so this file can build folder and file locations safely.
import path from 'node:path'; // file path
// Load a helper that turns a file URL into a normal folder path, handling spaces (written as %20 in URLs) safely.
import { fileURLToPath } from 'node:url'; // %20-safe paths
// Load Buffer, a tool for converting raw secret bytes to and from hex (a text format using 0-9 and a-f).
import { Buffer } from 'buffer'; // hex encoding
// Load three Midnight wallet tools: one to make a random master seed, one to split it into sub-wallet seeds, and one to build a keystore (an object that holds a key and produces its address).
import { WalletSeeds, createKeystore, generateRandomSeed } from '@midnightntwrk/wallet-sdk'; // Topic 9

// Find the folder where this script itself lives on disk.
const here = path.dirname(fileURLToPath(import.meta.url));
// Set the path for Agent A's secret seed file one folder up from this file.
// The file is ignored by Git so it is not shared, and mode 600 means only the owner's computer account can read or write it.
const SEED_FILE = path.resolve(here, '..', '.agent-a-wallet.seed'); // gitignored, mode 600

// Returns Agent A's unshielded address (mn_addr_preview...), creating the seed on first use.
// Export this function so other files, such as Agent A's server, can ask for Agent A's public receiving address.
// An unshielded address is a public Midnight address that can receive public tNIGHT transfers.
// The networkId input tells the wallet which Midnight network to format the address for, such as preview.
export function agentAAddress(networkId: string): string {
  // Check whether the seed file already exists. If not, create a new wallet seed on this first run.
  if (!fs.existsSync(SEED_FILE)) {
    // Generate random secret bytes for a new master seed and convert them to hex text so they can be stored in a text file.
    const seed = Buffer.from(generateRandomSeed()).toString('hex'); // Topic 9 step 1
    // Save the hex seed to the file with a line break at the end.
    // Mode 0o600 restricts access to the file owner only. The 'wx' flag refuses to overwrite an existing file, so an existing wallet and its funds cannot be stranded.
    fs.writeFileSync(SEED_FILE, seed + '\n', { mode: 0o600, flag: 'wx' }); // never overwrite: funds would be stranded
  }
  // Read the saved hex seed back from the file as UTF-8 text (standard plain text) and remove any extra spaces or line breaks.
  const seed = fs.readFileSync(SEED_FILE, 'utf8').trim();
  // Turn the hex text back into raw bytes and derive Midnight's three sub-wallet seeds (shielded, unshielded and DUST) from that single master seed.
  const seeds = WalletSeeds.fromMasterSeed(Buffer.from(seed, 'hex')); // three sub-wallet seeds
  // Create a keystore for the unshielded sub-wallet using the Schnorr key type (the default kind used by Midnight wallets) for the given network.
  const keystore = createKeystore({ kind: 'schnorr', secret: seeds.unshielded }, networkId); // Topic 9 step 2
  // Read the public address in Bech32 format (a standard text format for blockchain addresses), turn it into a plain string, and return it without exposing the secret seed.
  return String(keystore.getBech32Address()); // public address only
}
