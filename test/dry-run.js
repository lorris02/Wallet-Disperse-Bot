const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ethers } = require('ethers');
const { getSession, clearSession, startSession } = require('../session');

process.env.DRY_RUN_MODE = 'true';
process.env.ALLOW_BURN_ON_TRANSFER_OVERRIDE = 'false';

const originalFetch = global.fetch;
global.fetch = async () => ({ ok: false, json: async () => ({}), text: async () => '' });

const { disperseToWallets } = require('../disperse');
const { sweepNative, sweepERC20, sweepNFTs } = require('../sweep');
const { transferNFTs } = require('../nft');
const { sendSingleNFTWithVerification } = require('../nftTransferUtils');
const { getGasOverrides } = require('../disperse');
const { resolveNetwork, getExplorerTxLink, makeProvider } = require('../networks');
const { inspectErc20Token, preflightErc20Transfer, formatTransferDiagnostics, evaluateErc20TransferSimulation } = require('../tokenUtils');
const { runJpeg20Ritual } = require('../jpeg20');
const { buildDryRunOutcomeReport } = require('../resultUtils');
const {
  createDisperseSessionState,
  createFreshDisperseSession,
  setDisperseState,
  setDisperseTokenAddress,
  setDisperseTokenAddressAndAdvance,
  setDisperseAmount,
  setDisperseRecipients,
  getDisperseState,
  getDisperseTokenAddress,
  getDisperseExpectedInputType,
  parseDisperseUsdAmountInput,
  parseDisperseTokenAmountInput,
  scrubDisperseStateForLog,
  validateDispersePreflightState,
} = require('../disperseSession');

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
  erc20ContractAddress = '0x1111111111111111111111111111111111111111',
  erc721ContractAddress = '0x5555555555555555555555555555555555555555',
  ownerAddress = ethers.Wallet.createRandom().address,
  approved = true,
  tokenSymbol = 'TKN',
  tokenDecimals = 18,
  tokenIds = ['11', '12'],
  feePerGas = ethers.parseUnits('1', 'gwei'),
  gasEstimate = 50000n,
  helperCode = '0x1234',
  destinationCode = '0x',
  transferShouldFail = false,
  transferFailureMessage = 'execution reverted',
  missingRevertData = false,
  estimateGasShouldFail = false,
  balanceByAddress = {},
  nativeBalanceByAddress = {},
} = {}) {
  const calls = [];
  const normalizedBalances = Object.fromEntries(
    Object.entries(balanceByAddress).map(([key, value]) => [String(key).toLowerCase(), value])
  );
  const normalizedNativeBalances = Object.fromEntries(
    Object.entries(nativeBalanceByAddress).map(([key, value]) => [String(key).toLowerCase(), value])
  );
  const provider = {
    calls,
    async getNetwork() {
      calls.push(['getNetwork']);
      return { chainId, name: 'testnet' };
    },
    async getBalance(address) {
      calls.push(['getBalance', address]);
      return normalizedNativeBalances[String(address).toLowerCase()] ?? nativeBalance;
    },
    async getFeeData() {
      calls.push(['getFeeData']);
      return { maxFeePerGas: feePerGas, maxPriorityFeePerGas: feePerGas / 10n };
    },
    async estimateGas(request) {
      calls.push(['estimateGas', request]);
      const selector = String(request?.data || '').slice(0, 10).toLowerCase();
      if (selector === '0xa9059cbb' && estimateGasShouldFail) {
        throw new Error(missingRevertData ? 'missing revert data' : transferFailureMessage);
      }
      return gasEstimate;
    },
    async getCode(address) {
      calls.push(['getCode', address]);
      const lower = String(address || '').toLowerCase();
      if (lower === OPEN_SEA_HELPER) return helperCode;
      if (lower === ethers.getAddress(erc20ContractAddress).toLowerCase()) return helperCode;
      if (lower === ethers.getAddress(erc721ContractAddress).toLowerCase()) return helperCode;
      return destinationCode;
    },
    async call(request) {
      calls.push(['call', request]);
      const selector = String(request?.data || '').slice(0, 10).toLowerCase();
      const toAddress = String(request?.to || '').toLowerCase();
      switch (selector) {
        case '0x70a08231': {
          if (toAddress === ethers.getAddress(erc721ContractAddress).toLowerCase()) return hexUint(2n);
          const requested = `0x${String(request?.data || '').slice(-40).toLowerCase()}`;
          return hexUint(normalizedBalances[requested] ?? erc20Balance);
        }
        case '0x313ce567':
          return hexUint8(tokenDecimals);
        case '0x95d89b41':
          return hexString(tokenSymbol);
        case '0x06fdde03':
          return hexString('Mock Token');
        case '0x18160ddd':
          return hexUint(erc20Balance);
        case '0x6352211e':
          return hexAddress(ownerAddress);
        case '0xa9059cbb':
          if (transferShouldFail) throw new Error(missingRevertData ? 'missing revert data' : transferFailureMessage);
          return hexBool(true);
        case '0x2f745c59': {
          const indexHex = String(request?.data || '').slice(-64);
          const index = Number(BigInt(`0x${indexHex}`));
          return hexUint(tokenIds[index] || tokenIds[0]);
        }
        case '0x00fdd58e':
          return hexUint(erc1155Balance);
        case '0xe985e9c5':
          return hexBool(approved);
        case '0x01ffc9a7':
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

function assertNoBroadcast(provider) {
  const safeTrace = JSON.stringify(provider.calls, (_, value) =>
    typeof value === 'bigint' ? value.toString() : value
  );
  assert.equal(
    provider.calls.some(([kind]) => kind === 'broadcastTransaction' || kind === 'send'),
    false,
    `unexpected broadcast call: ${safeTrace}`
  );
}

async function run(name, fn) {
  process.stdout.write(`- ${name}... `);
  await fn();
  process.stdout.write('ok\n');
}

async function main() {
  await run('base network resolves with BaseScan and ETH', async () => {
    const base = resolveNetwork('base');
    assert.equal(base.chainId, 8453);
    assert.equal(base.symbol, 'ETH');
    assert.equal(base.nativeTokenLabel, 'Base ETH');
    assert.equal(base.explorerUrls[0], 'https://basescan.org/tx/');
    assert.equal(getExplorerTxLink(base, '0xabc123').url, 'https://basescan.org/tx/0xabc123');

    const readProvider = makeProvider('base');
    const writeProvider = makeProvider('base', 'write');
    assert.ok(readProvider._urls.length > 0);
    assert.ok(writeProvider._urls.length > 0);
  });

  await run('Base ERC-20 metadata is readable', async () => {
    const source = ethers.Wallet.createRandom();
    const recipient = ethers.Wallet.createRandom();
    const provider = makeMockProvider({
      chainId: 8453,
      ownerAddress: source.address,
      erc20Balance: ethers.parseUnits('42', 18),
      balanceByAddress: {
        [ethers.getAddress(recipient.address).toLowerCase()]: ethers.parseUnits('7', 18),
      },
    });

    const inspection = await inspectErc20Token({
      provider,
      tokenAddress: '0x1111111111111111111111111111111111111111',
      sourceAddress: source.address,
      destinationAddresses: [recipient.address],
    });

    assert.equal(inspection.name, 'Mock Token');
    assert.equal(inspection.symbol, 'TKN');
    assert.equal(inspection.decimals, 18);
    assert.equal(inspection.totalSupply.toString(), ethers.parseUnits('42', 18).toString());
    assert.equal(inspection.sourceBalance.toString(), ethers.parseUnits('42', 18).toString());
    assert.equal(inspection.destinationBalances[ethers.getAddress(recipient.address)], ethers.parseUnits('7', 18));
  });

  await run('zero balance wallet skips before simulation', async () => {
    const source = ethers.Wallet.createRandom();
    const destination = ethers.Wallet.createRandom();
    const provider = makeMockProvider({
      chainId: 8453,
      ownerAddress: source.address,
      erc20Balance: 0n,
      erc20ContractAddress: '0x2222222222222222222222222222222222222222',
    });

    const result = await preflightErc20Transfer({
      provider,
      sourceSigner: makeSigner(provider, source.address),
      sourceWalletAddress: source.address,
      sourceWalletId: 1,
      tokenAddress: '0x2222222222222222222222222222222222222222',
      destinationAddress: destination.address,
      amount: 1n,
      networkName: 'base',
      gasOverrides: await getGasOverrides(provider, 'fast', 'base'),
    });

    assert.equal(result.status, 'skip');
    assert.match(result.reason, /zero token balance/i);
    assertNoBroadcast(provider);
  });

  await run('no gas wallet skips before simulation', async () => {
    const source = ethers.Wallet.createRandom();
    const destination = ethers.Wallet.createRandom();
    const provider = makeMockProvider({
      chainId: 8453,
      ownerAddress: source.address,
      nativeBalance: 0n,
      erc20Balance: ethers.parseUnits('10', 18),
      erc20ContractAddress: '0x2222222222222222222222222222222222222222',
    });

    const result = await preflightErc20Transfer({
      provider,
      sourceSigner: makeSigner(provider, source.address),
      sourceWalletAddress: source.address,
      sourceWalletId: 1,
      tokenAddress: '0x2222222222222222222222222222222222222222',
      destinationAddress: destination.address,
      amount: ethers.parseUnits('1', 18),
      networkName: 'base',
      gasOverrides: await getGasOverrides(provider, 'fast', 'base'),
    });

    assert.equal(result.status, 'skip');
    assert.match(result.reason, /gas/i);
    assertNoBroadcast(provider);
  });

  await run('wrong signer is detected', async () => {
    const source = ethers.Wallet.createRandom();
    const other = ethers.Wallet.createRandom();
    const destination = ethers.Wallet.createRandom();
    const provider = makeMockProvider({
      chainId: 8453,
      ownerAddress: source.address,
      erc20Balance: ethers.parseUnits('10', 18),
      erc20ContractAddress: '0x2222222222222222222222222222222222222222',
    });

    const result = await preflightErc20Transfer({
      provider,
      sourceSigner: makeSigner(provider, other.address),
      sourceWalletAddress: source.address,
      sourceWalletId: 1,
      tokenAddress: '0x2222222222222222222222222222222222222222',
      destinationAddress: destination.address,
      amount: ethers.parseUnits('1', 18),
      networkName: 'base',
      gasOverrides: await getGasOverrides(provider, 'fast', 'base'),
    });

    assert.equal(result.status, 'fail');
    assert.match(result.reason, /signer does not match source wallet/i);
    assert.equal(result.diagnostics.signerMatchesSource, false);
  });

  await run('missing revert data produces useful diagnostic output', async () => {
    const source = ethers.Wallet.createRandom();
    const destination = ethers.Wallet.createRandom();
    const provider = makeMockProvider({
      chainId: 8453,
      ownerAddress: source.address,
      erc20Balance: ethers.parseUnits('10', 18),
      erc20ContractAddress: '0x2222222222222222222222222222222222222222',
      transferShouldFail: true,
      missingRevertData: true,
    });

    const result = await preflightErc20Transfer({
      provider,
      sourceSigner: makeSigner(provider, source.address),
      sourceWalletAddress: source.address,
      sourceWalletId: 1,
      tokenAddress: '0x2222222222222222222222222222222222222222',
      destinationAddress: destination.address,
      amount: ethers.parseUnits('1', 18),
      networkName: 'base',
      gasOverrides: await getGasOverrides(provider, 'fast', 'base'),
      simulationOverrideAllowed: true,
    });

    assert.equal(result.status, 'fail');
    assert.match(result.reason, /no revert reason/i);
    assert.equal(result.canOverride, true);
    assert.match(formatTransferDiagnostics(result.diagnostics), /Exact method: transfer\(address,uint256\)/);
    assert.match(result.debugText, /Transfer calldata selector:/i);
    assert.match(result.debugText, /estimateGas result:/i);
    assert.match(result.debugText, /raw provider\.call result:/i);
    assert.match(result.diagnosticText, /Source wallet ID: 1/);
    assertNoBroadcast(provider);
  });

  await run('staticCall missing revert data with estimateGas and provider.call success passes', async () => {
    const evaluation = evaluateErc20TransferSimulation({
      staticCall: { ok: false, error: 'missing revert data' },
      estimateGas: { ok: true, value: '39206' },
      providerCall: { ok: true, value: 'true', decodedValue: 'true' },
      decodedRevertReason: null,
    });

    assert.equal(evaluation.ok, true);
    assert.equal(evaluation.reason, null);
    assert.equal(evaluation.notice, 'staticCall failed, but estimateGas + provider.call passed; proceeding.');
  });

  await run('Base ERC-20 disperse dry-run never broadcasts', async () => {
    const source = ethers.Wallet.createRandom();
    const provider = makeMockProvider({
      chainId: 8453,
      ownerAddress: source.address,
      erc20Balance: ethers.parseUnits('50', 18),
    });
    const logs = [];

    const results = await disperseToWallets({
      networkName: 'base',
      privateKey: source.privateKey,
      recipients: [ethers.Wallet.createRandom().address, ethers.Wallet.createRandom().address],
      tokenAddress: '0x1111111111111111111111111111111111111111',
      amountEach: '1',
      gasSpeed: 'fast',
      onProgress: (line) => logs.push(line),
      dryRun: true,
      provider,
    });

    assert.equal(results.every((r) => r.status === 'dry-run'), true);
    assertNoBroadcast(provider);
    assert.match(logs.join('\n'), /Token ready on Base/);
    assert.match(logs.join('\n'), /Dry run planned/);
  });

  await run('Base ERC-20 sweep dry-run never broadcasts', async () => {
    const owner = ethers.Wallet.createRandom();
    const provider = makeMockProvider({
      chainId: 8453,
      ownerAddress: owner.address,
      erc20Balance: ethers.parseUnits('25', 18),
      erc20ContractAddress: '0x2222222222222222222222222222222222222222',
    });
    const logs = [];

    const results = await sweepERC20({
      networkName: 'base',
      contractAddresses: ['0x2222222222222222222222222222222222222222'],
      wallets: [{ walletIndex: 1, address: owner.address, privateKey: owner.privateKey }],
      destAddress: ethers.Wallet.createRandom().address,
      gasSpeed: 'fast',
      onProgress: (line) => logs.push(line),
      dryRun: true,
      provider,
    });

    assert.equal(results.every((r) => r.status === 'dry-run' || r.status === 'skip'), true);
    assertNoBroadcast(provider);
    assert.match(logs.join('\n'), /Dry run planned ERC-20 sweep/);
  });

  await run('insufficient token balance blocks ERC-20 disperse', async () => {
    const source = ethers.Wallet.createRandom();
    const provider = makeMockProvider({
      chainId: 8453,
      ownerAddress: source.address,
      erc20Balance: ethers.parseUnits('1', 18),
    });

    await assert.rejects(
      () => disperseToWallets({
        networkName: 'base',
        privateKey: source.privateKey,
        recipients: [ethers.Wallet.createRandom().address, ethers.Wallet.createRandom().address],
        tokenAddress: '0x1111111111111111111111111111111111111111',
        amountEach: '1',
        gasSpeed: 'fast',
        dryRun: false,
        provider,
      }),
      /Insufficient/
    );
  });

  await run('insufficient ETH gas skips ERC-20 sweep wallets', async () => {
    const owner = ethers.Wallet.createRandom();
    const provider = makeMockProvider({
      chainId: 8453,
      ownerAddress: owner.address,
      nativeBalance: 0n,
      erc20Balance: ethers.parseUnits('25', 18),
      erc20ContractAddress: '0x2222222222222222222222222222222222222222',
    });

    const results = await sweepERC20({
      networkName: 'base',
      contractAddresses: ['0x2222222222222222222222222222222222222222'],
      wallets: [{ walletIndex: 1, address: owner.address, privateKey: owner.privateKey }],
      destAddress: ethers.Wallet.createRandom().address,
      gasSpeed: 'fast',
      dryRun: true,
      provider,
    });

    assert.equal(results.some((r) => r.status === 'skip' && /gas/i.test(r.reason || '')), true);
  });

  await run('invalid Base ERC-20 contract is rejected', async () => {
    const provider = makeMockProvider({ chainId: 8453, destinationCode: '0x' });
    await assert.rejects(
      () => inspectErc20Token({
        provider,
        tokenAddress: '0x3333333333333333333333333333333333333333',
        sourceAddress: ethers.Wallet.createRandom().address,
      }),
      /bytecode|Invalid token contract address/
    );
  });

  await run('invalid jPEG20 token contract is rejected', async () => {
    const owner = ethers.Wallet.createRandom();
    const provider = makeMockProvider({ chainId: 8453, destinationCode: '0x' });
    await assert.rejects(
      () => runJpeg20Ritual({
        provider,
        networkName: 'base',
        tokenAddress: '0x8888888888888888888888888888888888888888',
        wallets: [{ walletIndex: 1, address: owner.address, privateKey: owner.privateKey }],
        dryRun: true,
        modeLabel: 'DRY RUN',
        persistResults: false,
      }),
      /bytecode|jPEG20 token address|JPEG_TOKEN_ADDRESS/i
    );
  });

  await run('abnormal ERC-20 transfer simulation failure blocks disperse', async () => {
    const source = ethers.Wallet.createRandom();
    const provider = makeMockProvider({
      chainId: 8453,
      ownerAddress: source.address,
      erc20Balance: ethers.parseUnits('50', 18),
      transferShouldFail: true,
      estimateGasShouldFail: true,
    });

    const results = await disperseToWallets({
      networkName: 'base',
      privateKey: source.privateKey,
      recipients: [ethers.Wallet.createRandom().address],
      tokenAddress: '0x1111111111111111111111111111111111111111',
      amountEach: '1',
      gasSpeed: 'fast',
      dryRun: false,
      provider,
    });

    assert.equal(results.some((r) => r.status === 'fail'), true);
    assertNoBroadcast(provider);
  });

  await run('abnormal ERC-20 transfer simulation failure blocks sweep', async () => {
    const owner = ethers.Wallet.createRandom();
    const provider = makeMockProvider({
      chainId: 8453,
      ownerAddress: owner.address,
      erc20Balance: ethers.parseUnits('25', 18),
      erc20ContractAddress: '0x2222222222222222222222222222222222222222',
      transferShouldFail: true,
      estimateGasShouldFail: true,
    });

    const results = await sweepERC20({
        networkName: 'base',
      contractAddresses: ['0x2222222222222222222222222222222222222222'],
      wallets: [{ walletIndex: 1, address: owner.address, privateKey: owner.privateKey }],
      destAddress: ethers.Wallet.createRandom().address,
      gasSpeed: 'fast',
      dryRun: false,
      provider,
    });

    assert.equal(results.some((r) => r.status === 'fail'), true);
    assertNoBroadcast(provider);
  });

  await run('debug token transfer failures include detailed diagnostics', async () => {
    const owner = ethers.Wallet.createRandom();
    const provider = makeMockProvider({
      chainId: 8453,
      ownerAddress: owner.address,
      erc20Balance: ethers.parseUnits('25', 18),
      erc20ContractAddress: '0x2222222222222222222222222222222222222222',
      transferShouldFail: true,
      missingRevertData: true,
    });

    const results = await sweepERC20({
      networkName: 'base',
      contractAddresses: ['0x2222222222222222222222222222222222222222'],
      wallets: [{ walletIndex: 1, address: owner.address, privateKey: owner.privateKey }],
      destAddress: ethers.Wallet.createRandom().address,
      gasSpeed: 'fast',
      dryRun: false,
      provider,
      debugTokenTransfers: true,
    });

    const failure = results.find((r) => r.status === 'fail');
    assert.ok(failure);
    assert.match(failure.debug || '', /source wallet address/i);
    assert.match(failure.debug || '', /transfer calldata selector/i);
    assert.match(failure.debug || '', /raw provider\.call result/i);
    assertNoBroadcast(provider);
  });

  await run('switching from sweep to disperse clears stale sweep values', async () => {
    const userId = 424242;
    startSession(userId, {
      step: 'swx:token',
      swxNetwork: 'base',
      swxTokenAddress: '0x53cd9bf2be680bf7192a2317f95ba8716ee49b07',
      swxDest: '0x18F3c4b1aca57F5421fA76370fA43aed60000d94',
      swxCount: 3,
    });

    startSession(userId, createFreshDisperseSession({
      step: 'd:src',
      disperse: {
        kind: 'erc20',
        network: 'base',
      },
    }));

    const session = getSession(userId);
    assert.equal(session.disperse.step, 'd:src');
    assert.equal(session.swxTokenAddress, undefined);
    assert.equal(session.swxDest, undefined);
    assert.equal(session.swxCount, undefined);
    assert.equal(session.disperse.kind, 'erc20');
    assert.equal(session.disperse.tokenAddress, null);
    assert.equal(session.tokenAddress, undefined);
  });

  await run('switching from disperse to sweep clears stale disperse values', async () => {
    const userId = 454545;
    startSession(userId, createFreshDisperseSession({
      step: 'd:confirm',
      disperse: {
        kind: 'erc20',
        network: 'base',
        tokenAddress: '0x53cd9bf2be680bf7192a2317f95ba8716ee49b07',
        amountMode: 'token',
        amountEach: '1',
        walletCount: 100,
        recipients: [{ walletIndex: 1, address: ethers.Wallet.createRandom().address }],
      },
    }));

    startSession(userId, {
      flow: 'sweep',
      step: 'swx:token',
      swxNetwork: 'base',
    });

    const session = getSession(userId);
    assert.equal(session.step, 'swx:token');
    assert.equal(session.flow, 'sweep');
    assert.equal(session.tokenAddress, undefined);
    assert.equal(session.disperse?.tokenAddress, undefined);
    assert.equal(session.disperse?.walletCount, undefined);
    assert.equal(session.disperse?.amountEach, undefined);
  });

  await run('menu reset clears disperse wizard state without leaking destination values', async () => {
    const userId = 434343;
    startSession(userId, {
      step: 'd:confirm',
      network: 'base',
      tokenAddress: '0x1111111111111111111111111111111111111111',
      destAddress: '0x18F3c4b1aca57F5421fA76370fA43aed60000d94',
      selectedTabs: [1, 2],
    });

    clearSession(userId);
    const session = getSession(userId);
    assert.deepEqual(session, {});
  });

  await run('repeated /disperse starts with a clean wizard session', async () => {
    const userId = 454546;
    const stale = createDisperseSessionState({
      step: 'd:gas',
      srcIdx: 0,
      disperse: {
        kind: 'erc20',
        network: 'base',
        tokenAddress: '0x1111111111111111111111111111111111111111',
        amountMode: 'token',
        amountInput: '1',
        amountUsd: null,
        amountEach: '1',
        walletCount: 4,
        recipients: [{ walletIndex: 1, address: ethers.Wallet.createRandom().address }],
        selectedTabs: [1, 2],
      },
    });
    assert.equal(stale.tokenAddress, undefined);
    assert.equal(getDisperseTokenAddress(stale), '0x1111111111111111111111111111111111111111');

    const fresh = createFreshDisperseSession();
    assert.equal(fresh.flow, 'disperse');
    assert.equal(fresh.step, null);
    assert.equal(fresh.disperse.kind, null);
    assert.equal(fresh.disperse.tokenAddress, null);
    assert.equal(fresh.tokenAddress, undefined);
  });

  await run('ERC-20 contract input advances to the amount step and preserves token address', async () => {
    const tokenAddress = '0x53cd9bf2be680bf7192a2317f95ba8716ee49b07';
    let session = createFreshDisperseSession({
      step: 'd:erctok',
      disperse: {
        kind: 'erc20',
        network: 'base',
      },
    });

    session = setDisperseTokenAddressAndAdvance(session, tokenAddress);
    assert.equal(session.step, 'd:usd_amt');
    assert.equal(session.disperse.step, 'd:usd_amt');
    assert.equal(session.disperse.kind, 'erc20');
    assert.equal(getDisperseTokenAddress(session), tokenAddress);
    assert.equal(session.disperse.tokenAddress, tokenAddress);
    assert.equal(session.tokenAddress, undefined);
    assert.equal(getDisperseExpectedInputType(session), 'amount');
  });

  await run('amount input accepts 1 and 1$ without routing to address validation', async () => {
    const plain = parseDisperseUsdAmountInput('1');
    assert.equal(plain.ok, true);
    assert.equal(plain.amount, 1);

    const usdSuffix = parseDisperseUsdAmountInput('1$');
    assert.equal(usdSuffix.ok, true);
    assert.equal(usdSuffix.amount, 1);
    assert.equal(usdSuffix.normalizedText, '1');
  });

  await run('native disperse confirmation plan uses native preflight only', async () => {
    const session = createFreshDisperseSession({
      step: 'd:gas',
      srcIdx: 0,
      disperse: {
        kind: 'native',
        network: 'base',
        amountMode: 'usd',
        amountInput: '$0.2',
        amountUsd: 0.2,
        amountEach: '0.2',
        walletCount: 1,
        recipients: [{ walletIndex: 1, address: ethers.Wallet.createRandom().address }],
      },
    });

    const plan = validateDispersePreflightState(session);
    assert.equal(plan.ok, true);
    assert.equal(plan.kind, 'native');
    assert.equal(plan.tokenAddress, undefined);
    assert.equal(session.disperse.tokenAddress, null);
    assert.equal(scrubDisperseStateForLog(session.disperse).hasTokenAddress, false);
  });

  await run('ERC-20 disperse confirmation plan requires a valid token address', async () => {
    const tokenAddress = '0x53cd9bf2be680bf7192a2317f95ba8716ee49b07';
    const normalizedTokenAddress = ethers.getAddress(tokenAddress);
    const session = createFreshDisperseSession({
      step: 'd:gas',
      srcIdx: 0,
      disperse: {
        kind: 'erc20',
        network: 'base',
        tokenAddress,
        amountMode: 'token',
        amountInput: '1',
        amountUsd: null,
        amountEach: '1',
        walletCount: 1,
        recipients: [{ walletIndex: 1, address: ethers.Wallet.createRandom().address }],
      },
    });

    const plan = validateDispersePreflightState(session);
    assert.equal(plan.ok, true);
    assert.equal(plan.kind, 'erc20');
    assert.equal(plan.tokenAddress, normalizedTokenAddress);
    assert.equal(getDisperseTokenAddress(session), tokenAddress);
  });

  await run('ERC-20 then native resets to a clean native disperse state', async () => {
    const erc20 = createFreshDisperseSession({
      step: 'd:erctok',
      disperse: {
        kind: 'erc20',
        network: 'base',
        tokenAddress: '0x53cd9bf2be680bf7192a2317f95ba8716ee49b07',
      },
    });
    assert.equal(getDisperseTokenAddress(erc20), '0x53cd9bf2be680bf7192a2317f95ba8716ee49b07');

    const native = createFreshDisperseSession({
      step: 'd:usd_amt',
      disperse: {
        kind: 'native',
        network: 'base',
      },
    });
    assert.equal(native.disperse.kind, 'native');
    assert.equal(native.disperse.tokenAddress, null);
    assert.equal(native.step, 'd:usd_amt');
    assert.equal(getDisperseTokenAddress(native), null);
    assert.equal(native.tokenAddress, undefined);
  });

  await run('ERC-20 token amount parser accepts raw token units only', async () => {
    const plain = parseDisperseTokenAmountInput('1');
    assert.equal(plain.ok, true);
    assert.equal(plain.amount, 1);

    const decimal = parseDisperseTokenAmountInput('0.01');
    assert.equal(decimal.ok, true);
    assert.equal(decimal.amount, 0.01);

    const withDollar = parseDisperseTokenAmountInput('$1');
    assert.equal(withDollar.ok, false);
  });

  await run('native then ERC-20 requires a fresh token address', async () => {
    const native = createFreshDisperseSession({
      step: 'd:usd_amt',
      disperse: {
        kind: 'native',
        network: 'base',
      },
    });
    assert.equal(native.disperse.tokenAddress, null);
    assert.equal(native.step, 'd:usd_amt');

    const erc20 = createFreshDisperseSession({
      step: 'd:erctok',
      disperse: {
        kind: 'erc20',
        network: 'base',
      },
    });
    const plan = validateDispersePreflightState(erc20);
    assert.equal(plan.ok, false);
    assert.equal(plan.kind, 'erc20');
    assert.equal(plan.error, 'Invalid ERC-20 token address');
  });

  await run('ERC-20 wallet-count step fails early when token address is missing', async () => {
    const session = createFreshDisperseSession({
      step: 'd:walletcount',
      disperse: {
        kind: 'erc20',
        network: 'base',
        amountMode: 'token',
        amountInput: '1',
        amountUsd: null,
        amountEach: '1',
        selectedTabs: [1],
        walletCount: null,
      },
    });

    const plan = validateDispersePreflightState(session);
    assert.equal(plan.ok, false);
    assert.equal(plan.kind, 'erc20');
    assert.equal(plan.error, 'Invalid ERC-20 token address');
  });

  await run('/menu and /balance style resets clear active wizard state', async () => {
    const userId = 454547;
    startSession(userId, {
      flow: 'disperse',
      step: 'd:gas',
      disperse: {
        kind: 'erc20',
        network: 'base',
        tokenAddress: '0x53cd9bf2be680bf7192a2317f95ba8716ee49b07',
      },
    });
    clearSession(userId);
    assert.deepEqual(getSession(userId), {});
  });

  await run('native disperse dry-run never broadcasts', async () => {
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
    assertNoBroadcast(provider);
    assert.match(logs.join('\n'), /Dry run planned/);
  });

  await run('native disperse continues when source gas balance lookup fails', async () => {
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
    assertNoBroadcast(provider);
  });

  await run('native sweep dry-run never broadcasts', async () => {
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
    assertNoBroadcast(provider);
    assert.match(logs.join('\n'), /Dry run planned native sweep/);
  });

  await run('erc20 sweep dry-run never broadcasts', async () => {
    const owner = ethers.Wallet.createRandom();
    const provider = makeMockProvider({
      ownerAddress: owner.address,
      erc20Balance: ethers.parseUnits('25', 18),
      erc20ContractAddress: '0x2222222222222222222222222222222222222222',
    });
    const logs = [];

    const results = await sweepERC20({
      networkName: 'ethereum',
      contractAddresses: ['0x2222222222222222222222222222222222222222'],
      wallets: [{ walletIndex: 1, address: owner.address, privateKey: owner.privateKey }],
      destAddress: ethers.Wallet.createRandom().address,
      gasSpeed: 'fast',
      onProgress: (line) => logs.push(line),
      dryRun: true,
      provider,
    });

    assert.equal(results.every((r) => r.status === 'dry-run' || r.status === 'skip'), true);
    assertNoBroadcast(provider);
    assert.match(logs.join('\n'), /Dry run planned ERC-20 sweep/);
  });

  await run('Base jPEG20 ritual dry-run previews exact sweepable wallets and writes results', async () => {
    const ready = ethers.Wallet.createRandom();
    const zeroBalance = ethers.Wallet.createRandom();
    const noGas = ethers.Wallet.createRandom();
    const tokenAddress = '0x7777777777777777777777777777777777777777';
    const resultPath = path.join('/tmp', `jpeg20-results-${Date.now()}.json`);
    const provider = makeMockProvider({
      chainId: 8453,
      erc20ContractAddress: tokenAddress,
      erc20Balance: ethers.parseUnits('2', 18),
      tokenSymbol: 'JPEG',
      tokenDecimals: 18,
      feePerGas: ethers.parseUnits('0.01', 'gwei'),
      gasEstimate: 50000n,
      balanceByAddress: {
        [ready.address.toLowerCase()]: ethers.parseUnits('2', 18),
        [zeroBalance.address.toLowerCase()]: 0n,
        [noGas.address.toLowerCase()]: ethers.parseUnits('2', 18),
      },
      nativeBalanceByAddress: {
        [ready.address.toLowerCase()]: ethers.parseEther('1'),
        [zeroBalance.address.toLowerCase()]: ethers.parseEther('1'),
        [noGas.address.toLowerCase()]: 0n,
      },
    });

    try {
      const run = await runJpeg20Ritual({
        provider,
        networkName: 'base',
        tokenAddress,
        wallets: [
          { walletIndex: 1, address: ready.address, privateKey: ready.privateKey },
          { walletIndex: 2, address: zeroBalance.address, privateKey: zeroBalance.privateKey },
          { walletIndex: 3, address: noGas.address, privateKey: noGas.privateKey },
        ],
        dryRun: true,
        modeLabel: 'DRY RUN',
        maxGasGwei: '0.1',
        resultsPath: resultPath,
        persistResults: true,
      });

      assert.match(run.summary, /Only these wallets will be swept/);
      assert.match(run.summary, /Final sweepable wallet count.*1/);
      assert.match(run.summary, /Total estimated sweep amount.*1(\.0+)? JPEG/);
      assert.equal(run.sweepableWallets.length, 1);
      assert.equal(run.zeroBalanceWallets.length, 1);
      assert.equal(run.noGasWallets.length, 1);
      assertNoBroadcast(provider);
      assert.equal(fs.existsSync(resultPath), true);

      const payload = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
      assert.equal(payload.chainId, 8453);
      assert.equal(payload.token, tokenAddress);
      assert.equal(payload.dryRun, true);
      assert.equal(payload.results.length, 3);
      assert.equal(payload.results.some((r) => r.status === 'ready'), true);
      assert.equal(payload.results.some((r) => r.status === 'insufficient token'), true);
      assert.equal(payload.results.some((r) => r.status === 'insufficient gas'), true);
    } finally {
      try { fs.unlinkSync(resultPath); } catch {}
    }
  });

  await run('Base ERC-20 sweep-only dry-run report excludes native and NFT sweeps', async () => {
    const owner = ethers.Wallet.createRandom();
    const provider = makeMockProvider({
      chainId: 8453,
      ownerAddress: owner.address,
      erc20Balance: ethers.parseUnits('25', 18),
      erc20ContractAddress: '0x2222222222222222222222222222222222222222',
    });

    const results = await sweepERC20({
      networkName: 'base',
      contractAddresses: ['0x2222222222222222222222222222222222222222'],
      wallets: [{ walletIndex: 1, address: owner.address, privateKey: owner.privateKey }],
      destAddress: ethers.Wallet.createRandom().address,
      gasSpeed: 'fast',
      dryRun: true,
      provider,
    });

    const report = buildDryRunOutcomeReport(results);
    assert.match(report, /ERC-20 sweep/);
    assert.doesNotMatch(report, /native sweep/i);
    assert.doesNotMatch(report, /NFT/i);
  });

  await run('cancel before next ERC-20 sweep wallet stops after the first wallet', async () => {
    const owner = ethers.Wallet.createRandom();
    const provider = makeMockProvider({
      chainId: 8453,
      ownerAddress: owner.address,
      erc20Balance: ethers.parseUnits('25', 18),
      erc20ContractAddress: '0x2222222222222222222222222222222222222222',
    });
    let completed = 0;
    const token = {
      isCancelled: () => completed >= 1,
      recordCompleted: () => { completed += 1; },
    };

    const results = await sweepERC20({
      networkName: 'base',
      contractAddresses: ['0x2222222222222222222222222222222222222222'],
      wallets: [
        { walletIndex: 1, address: owner.address, privateKey: owner.privateKey },
        { walletIndex: 2, address: owner.address, privateKey: owner.privateKey },
      ],
      destAddress: ethers.Wallet.createRandom().address,
      gasSpeed: 'fast',
      dryRun: true,
      provider,
      cancellationToken: token,
    });

    assert.equal(results.some((r) => r.walletIndex === 1 && r.status === 'dry-run'), true);
    assert.equal(results.some((r) => r.walletIndex === 2 && r.status === 'skip' && /cancel/i.test(r.reason || '')), true);
  });

  await run('single NFT dry-run never broadcasts', async () => {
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
    assertNoBroadcast(provider);
  });

  await run('NFT transfer dry-run never broadcasts in batch mode', async () => {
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
    assertNoBroadcast(provider);
    assert.match(logs.join('\n'), /Planned ERC-721 batch/);
  });

  await run('NFT sweep dry-run never broadcasts', async () => {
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
    assertNoBroadcast(provider);
    assert.match(logs.join('\n'), /Dry run planned ERC-721 batch sweep/);
  });
}

main()
  .then(() => {
    global.fetch = originalFetch;
    console.log('dry-run checks passed');
  })
  .catch((error) => {
    global.fetch = originalFetch;
    console.error(error);
    process.exit(1);
  });
