const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

process.env.DRY_RUN_MODE = 'true';
process.env.ALLOW_BURN_ON_TRANSFER_OVERRIDE = 'false';

const originalFetch = global.fetch;
global.fetch = async () => ({ ok: false, json: async () => ({}), text: async () => '' });

const { disperseToWallets } = require('../disperse');
const { sweepNative, sweepERC20, sweepNFTs } = require('../sweep');
const { transferNFTs } = require('../nft');
const { sendSingleNFTWithVerification } = require('../nftTransferUtils');
const { getGasOverrides } = require('../disperse');

const OPEN_SEA_HELPER = '0x0000000000c2d145a2526bD8C716263bFeBe1A72'.toLowerCase();

const coder = ethers.AbiCoder.defaultAbiCoder();

function hexUint(value) {
  return coder.encode(['uint256'], [BigInt(value)]);
}

function hexUint8(value) {
  return coder.encode(['uint8'], [Number(value)]);
}

function hexBool(value) {
  return coder.encode(['bool'], [Boolean(value)]);
}

function hexString(value) {
  return coder.encode(['string'], [String(value)]);
}

function hexAddress(value) {
  return coder.encode(['address'], [ethers.getAddress(value)]);
}

function makeMockProvider({
  chainId = 1,
  nativeBalance = ethers.parseEther('10'),
  erc20Balance = ethers.parseUnits('100', 18),
  erc1155Balance = 5n,
  erc721Balance = 2n,
  ownerAddress,
  approved = true,
  tokenSymbol = 'TKN',
  tokenDecimals = 18,
  tokenIds = ['11', '12'],
  feePerGas = ethers.parseUnits('1', 'gwei'),
  gasEstimate = 50000n,
  helperCode = '0x1234',
  destinationCode = '0x',
} = {}) {
  const calls = [];
  const provider = {
    calls,
    async getNetwork() {
      calls.push(['getNetwork']);
      return { chainId, name: 'testnet' };
    },
    async getBalance(address) {
      calls.push(['getBalance', address]);
      return nativeBalance;
    },
    async getFeeData() {
      calls.push(['getFeeData']);
      return { maxFeePerGas: feePerGas, maxPriorityFeePerGas: feePerGas / 10n };
    },
    async estimateGas(request) {
      calls.push(['estimateGas', request]);
      return gasEstimate;
    },
    async getCode(address) {
      calls.push(['getCode', address]);
      const lower = String(address || '').toLowerCase();
      if (lower === OPEN_SEA_HELPER) return helperCode;
      return destinationCode;
    },
    async call(request) {
      calls.push(['call', request]);
      const selector = String(request?.data || '').slice(0, 10).toLowerCase();
      switch (selector) {
        case '0x70a08231': // balanceOf(address)
          return hexUint(erc20Balance);
        case '0x313ce567': // decimals()
          return hexUint8(tokenDecimals);
        case '0x95d89b41': // symbol()
          return hexString(tokenSymbol);
        case '0x6352211e': // ownerOf(uint256)
          return hexAddress(ownerAddress);
        case '0x2f745c59': // tokenOfOwnerByIndex(address,uint256)
          return hexUint(tokenIds[Number(BigInt(`0x${String(request.data).slice(-64)}`))] || tokenIds[0]);
        case '0x00fdd58e': // ERC1155 balanceOf(address,uint256)
          return hexUint(erc1155Balance);
        case '0xe985e9c5': // isApprovedForAll(address,address)
          return hexBool(approved);
        case '0x01ffc9a7': // supportsInterface(bytes4)
          return hexBool(true);
        default:
          return '0x';
      }
    },
    async send(method, params) {
      calls.push(['send', method, params]);
      if (method === 'eth_sendRawTransaction' || method === 'eth_sendTransaction') {
        throw new Error('broadcast attempted');
      }
      return '0x';
    },
    async broadcastTransaction(tx) {
      calls.push(['broadcastTransaction', tx]);
      throw new Error('broadcast attempted');
    },
  };
  return provider;
}

function makeSigner(provider, address) {
  return {
    provider,
    async getAddress() {
      return ethers.getAddress(address);
    },
    async sendTransaction() {
      throw new Error('broadcast attempted');
    },
  };
}

test('native disperse dry-run never broadcasts', async () => {
  const provider = makeMockProvider();
  const source = ethers.Wallet.createRandom();
  const recipients = [ethers.Wallet.createRandom().address, ethers.Wallet.createRandom().address];
  const logs = [];

  const results = await disperseToWallets({
    networkName: 'ethereum',
    privateKey: source.privateKey,
    recipients,
    amountEach: '0.01',
    gasSpeed: 'fast',
    onProgress: (line) => logs.push(line),
    dryRun: true,
    provider,
  });

  assert.equal(results.every((r) => r.status === 'dry-run'), true);
  assert.equal(provider.calls.some(([kind]) => kind === 'broadcastTransaction' || kind === 'send'), false);
  assert.match(logs.join('\n'), /Dry run planned/);
});

test('native disperse continues when source gas balance lookup fails', async () => {
  const provider = makeMockProvider();
  provider.getBalance = async (address) => {
    provider.calls.push(['getBalance', address]);
    throw new Error('source gas balance lookup timed out on ethereum after 8000ms');
  };
  const source = ethers.Wallet.createRandom();
  const recipients = [ethers.Wallet.createRandom().address];
  const logs = [];

  const results = await disperseToWallets({
    networkName: 'ethereum',
    privateKey: source.privateKey,
    recipients,
    amountEach: '0.01',
    gasSpeed: 'fast',
    onProgress: (line) => logs.push(line),
    dryRun: true,
    provider,
  });

  assert.equal(results.every((r) => r.status === 'dry-run'), true);
  assert.equal(provider.calls.some(([kind]) => kind === 'broadcastTransaction' || kind === 'send'), false);
});

test('erc20 disperse dry-run never broadcasts', async () => {
  const source = ethers.Wallet.createRandom();
  const provider = makeMockProvider({ ownerAddress: source.address, erc20Balance: ethers.parseUnits('50', 18) });
  const logs = [];

  const results = await disperseToWallets({
    networkName: 'ethereum',
    privateKey: source.privateKey,
    recipients: [ethers.Wallet.createRandom().address],
    tokenAddress: '0x1111111111111111111111111111111111111111',
    amountEach: '1',
    gasSpeed: 'fast',
    onProgress: (line) => logs.push(line),
    dryRun: true,
    provider,
  });

  assert.equal(results.every((r) => r.status === 'dry-run'), true);
  assert.equal(provider.calls.some(([kind]) => kind === 'broadcastTransaction' || kind === 'send'), false);
  assert.match(logs.join('\n'), /ERC-20 transfer/);
});

test('native sweep dry-run never broadcasts', async () => {
  const provider = makeMockProvider();
  const wallet = ethers.Wallet.createRandom();
  const logs = [];

  const results = await sweepNative({
    networkName: 'ethereum',
    wallets: [{ walletIndex: 1, address: wallet.address, privateKey: wallet.privateKey }],
    destAddress: ethers.Wallet.createRandom().address,
    gasSpeed: 'fast',
    onProgress: (line) => logs.push(line),
    dryRun: true,
    provider,
  });

  assert.equal(results.every((r) => r.status === 'dry-run'), true);
  assert.equal(provider.calls.some(([kind]) => kind === 'broadcastTransaction' || kind === 'send'), false);
  assert.match(logs.join('\n'), /Dry run planned native sweep/);
});

test('erc20 sweep dry-run never broadcasts', async () => {
  const provider = makeMockProvider({ ownerAddress: ethers.Wallet.createRandom().address, erc20Balance: ethers.parseUnits('25', 18) });
  const wallet = ethers.Wallet.createRandom();
  const logs = [];

  const results = await sweepERC20({
    networkName: 'ethereum',
    contractAddresses: ['0x2222222222222222222222222222222222222222'],
    wallets: [{ walletIndex: 1, address: wallet.address, privateKey: wallet.privateKey }],
    destAddress: ethers.Wallet.createRandom().address,
    gasSpeed: 'fast',
    onProgress: (line) => logs.push(line),
    dryRun: true,
    provider,
  });

  assert.equal(results.every((r) => r.status === 'dry-run' || r.status === 'skip'), true);
  assert.equal(provider.calls.some(([kind]) => kind === 'broadcastTransaction' || kind === 'send'), false);
  assert.match(logs.join('\n'), /Dry run planned ERC-20 sweep/);
});

test('single NFT dry-run never broadcasts', async () => {
  const owner = ethers.Wallet.createRandom();
  const provider = makeMockProvider({ ownerAddress: owner.address, nativeBalance: ethers.parseEther('10') });
  const signer = makeSigner(provider, owner.address);

  const result = await sendSingleNFTWithVerification({
    signer,
    contractAddress: '0x3333333333333333333333333333333333333333',
    nftType: 'ERC721',
    fromAddress: owner.address,
    destAddress: ethers.Wallet.createRandom().address,
    tokenId: '1',
    gasOverrides: await getGasOverrides(provider, 'fast', 'ethereum'),
    dryRun: true,
  });

  assert.equal(result.dryRun, true);
  assert.equal(provider.calls.some(([kind]) => kind === 'broadcastTransaction' || kind === 'send'), false);
});

test('NFT transfer dry-run never broadcasts in batch mode', async () => {
  const owner = ethers.Wallet.createRandom();
  const provider = makeMockProvider({ ownerAddress: owner.address, nativeBalance: ethers.parseEther('10'), helperCode: '0x1234', approved: true });
  const logs = [];
  const results = await transferNFTs({
    networkName: 'ethereum',
    contractAddress: '0x4444444444444444444444444444444444444444',
    nftType: 'ERC721',
    transfers: [{
      walletIndex: 1,
      address: owner.address,
      privateKey: owner.privateKey,
      tokenIds: ['1', '2'],
    }],
    destAddress: ethers.Wallet.createRandom().address,
    gasSpeed: 'fast',
    onProgress: (line) => logs.push(line),
    dryRun: true,
    provider,
  });

  assert.equal(results.every((r) => r.status === 'dry-run'), true);
  assert.equal(provider.calls.some(([kind]) => kind === 'broadcastTransaction' || kind === 'send'), false);
  assert.match(logs.join('\n'), /Planned ERC-721 batch/);
});

test('NFT sweep dry-run never broadcasts', async () => {
  const owner = ethers.Wallet.createRandom();
  const provider = makeMockProvider({
    ownerAddress: owner.address,
    nativeBalance: ethers.parseEther('10'),
    erc721Balance: 2n,
    tokenIds: ['11', '12'],
    helperCode: '0x1234',
    approved: true,
  });
  const logs = [];
  const results = await sweepNFTs({
    networkName: 'ethereum',
    contractAddresses: ['0x5555555555555555555555555555555555555555'],
    wallets: [{ walletIndex: 1, address: owner.address, privateKey: owner.privateKey }],
    destAddress: ethers.Wallet.createRandom().address,
    gasSpeed: 'fast',
    onProgress: (line) => logs.push(line),
    dryRun: true,
    provider,
  });

  assert.equal(results.every((r) => r.status === 'dry-run' || r.status === 'skip'), true);
  assert.equal(provider.calls.some(([kind]) => kind === 'broadcastTransaction' || kind === 'send'), false);
  assert.match(logs.join('\n'), /Dry run planned ERC-721 batch sweep/);
});

after(() => {
  global.fetch = originalFetch;
});
