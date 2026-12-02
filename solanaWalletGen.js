const { Keypair } = require("@solana/web3.js");
const bs58 = require("bs58");

function generateSolanaWallets(count) {
  const result = [];
  for (let i = 0; i < count; i++) {
    const kp = Keypair.generate();
    result.push({
      address: kp.publicKey.toBase58(),
      privateKey: bs58.default.encode(kp.secretKey),
    });
  }
  return result;
}

function solanaWalletFromPrivateKey(pk58) {
  const secretKey = bs58.default.decode(pk58);
  if (secretKey.length !== 64) throw new Error("Invalid Solana private key (must be 64 bytes)");
  const kp = Keypair.fromSecretKey(secretKey);
  return { address: kp.publicKey.toBase58(), privateKey: pk58 };
}

function isValidSolanaAddress(addr) {
  try {
    const bytes = bs58.default.decode(addr);
    return bytes.length === 32;
  } catch { return false; }
}

function isValidSolanaPrivateKey(pk) {
  try {
    const bytes = bs58.default.decode(pk);
    return bytes.length === 64;
  } catch { return false; }
}

module.exports = { generateSolanaWallets, solanaWalletFromPrivateKey, isValidSolanaAddress, isValidSolanaPrivateKey };
