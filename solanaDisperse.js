const {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
  LAMPORTS_PER_SOL,
} = require("@solana/web3.js");
const bs58 = require("bs58");

const DEFAULT_RPC = "https://api.mainnet-beta.solana.com";
const MAX_PER_TX = 18;
const TIMEOUT_MS = 60000;

function makeConnection(rpcUrl) {
  return new Connection(rpcUrl || DEFAULT_RPC, "confirmed");
}

async function getSolBalance(connection, address) {
  const lamports = await connection.getBalance(new PublicKey(address));
  return lamports;
}

async function disperseSOL(rpcUrl, sourcePrivKey58, recipients, lamportsEach, isCancelled) {
  const connection = makeConnection(rpcUrl);
  const secretKey = bs58.default.decode(sourcePrivKey58);
  const sourceKp = Keypair.fromSecretKey(secretKey);

  const results = [];
  const batches = [];
  for (let i = 0; i < recipients.length; i += MAX_PER_TX) {
    batches.push(recipients.slice(i, i + MAX_PER_TX));
  }

  for (const batch of batches) {
    if (isCancelled && isCancelled()) break;
    const tx = new Transaction();
    for (const addr of batch) {
      tx.add(SystemProgram.transfer({
        fromPubkey: sourceKp.publicKey,
        toPubkey: new PublicKey(addr),
        lamports: BigInt(lamportsEach),
      }));
    }
    try {
      const sig = await Promise.race([
        sendAndConfirmTransaction(connection, tx, [sourceKp]),
        new Promise((_, rej) => setTimeout(() => rej(new Error("tx timeout")), TIMEOUT_MS)),
      ]);
      for (const addr of batch) results.push({ address: addr, status: "ok", sig });
    } catch (err) {
      for (const addr of batch) results.push({ address: addr, status: "error", error: err.message });
    }
  }
  return results;
}

module.exports = { makeConnection, getSolBalance, disperseSOL, LAMPORTS_PER_SOL };
