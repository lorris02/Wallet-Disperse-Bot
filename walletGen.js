const { ethers } = require('ethers');

function generateWallets(count) {
  const result = [];
  for (let i = 0; i < count; i++) {
    const w = ethers.Wallet.createRandom();
    result.push({ address: w.address, privateKey: w.privateKey });
  }
  return result;
}

module.exports = { generateWallets };
