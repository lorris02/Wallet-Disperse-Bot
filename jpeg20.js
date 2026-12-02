const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const {
  resolveNetwork,
  makeProvider,
  getNativeBalance,
  convertGasWeiToNativeUnits,
} = require('./networks');
const { getGasOverrides } = require('./disperse');
const { normalizeErrorMessage } = require('./resultUtils');

const JPEG20_ABI = [
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function balanceOf(address) view returns (uint256)',
  'function transfer(address to, uint256 amount) returns (bool)',
];

const JPEG_NETWORK_NAME = 'base';
const JPEG_CHAIN_ID = 8453;
const DEFAULT_AMOUNT_HUMAN = '1';
const DEFAULT_RESULTS_FILE = path.join(__dirname, 'jpeg20-results.json');

function isTruthy(value) {
  return /^(1|true|yes|on)$/i.test(String(value || '').trim());
}

function getJpeg20EnvConfig() {
  return {
    tokenAddress: process.env.JPEG_TOKEN_ADDRESS || '',
    transferDelayMs: Math.max(0, Number(process.env.JPEG_TRANSFER_DELAY_MS) || 3000),
    maxGasGwei: String(process.env.JPEG_MAX_GAS_GWEI || '0.1'),
    dryRun: process.env.JPEG_DRY_RUN == null ? true : isTruthy(process.env.JPEG_DRY_RUN),
    maxRpcFailures: Math.max(0, Number(process.env.JPEG_MAX_RPC_FAILURES) || 3),
  };
}

function toWeiGwei(value) {
  return ethers.parseUnits(String(value), 'gwei');
}

function formatGwei(wei) {
  return Number.parseFloat(ethers.formatUnits(wei ?? 0n, 'gwei')).toFixed(4);
}

function shortAddress(address) {
  return `${address.slice(0, 6)}...${address.slice(-4)}`;
}

async function withRetries(fn, maxFailures, label = 'RPC call') {
  let lastError = null;
  const attempts = Math.max(1, maxFailures + 1);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt === attempts) break;
      await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
    }
  }
  throw new Error(`${label} failed after ${attempts} attempt(s): ${normalizeErrorMessage(lastError)}`);
}

async function readJpeg20Metadata(provider, tokenAddress, maxRpcFailures = 3) {
  if (!ethers.isAddress(tokenAddress)) {
    throw new Error(`Invalid jPEG20 token address: ${tokenAddress}`);
  }
  const address = ethers.getAddress(tokenAddress);
  const code = await withRetries(() => provider.getCode(address), maxRpcFailures, 'Token bytecode lookup');
  if (!code || code === '0x') {
    throw new Error('JPEG_TOKEN_ADDRESS has no contract bytecode');
  }

  const contract = new ethers.Contract(address, JPEG20_ABI, provider);
  const decimals = Number(await withRetries(() => contract.decimals(), maxRpcFailures, 'Token decimals()'));
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
    throw new Error('Token decimals() returned an invalid value');
  }

  let name = null;
  let symbol = null;
  try {
    name = await withRetries(() => contract.name(), maxRpcFailures, 'Token name()');
  } catch {}
  try {
    symbol = await withRetries(() => contract.symbol(), maxRpcFailures, 'Token symbol()');
  } catch {}

  return {
    tokenAddress: address,
    contract,
    decimals,
    name,
    symbol,
  };
}

function buildJpeg20WalletResult({
  wallet,
  amount,
  decimals,
  tokenAddress,
  chainId,
  dryRun,
  status,
  error = null,
  txHash = null,
  nativeBalance = 0n,
  tokenBalance = 0n,
  estimatedGasUnits = null,
  estimatedGasWei = null,
  currentGasWei = null,
  maxGasWei = null,
}) {
  return {
    wallet: wallet.address,
    walletIndex: wallet.walletIndex,
    token: tokenAddress,
    chainId,
    amount: ethers.formatUnits(amount, decimals),
    decimals,
    dryRun,
    txHash,
    status,
    error,
    timestamp: new Date().toISOString(),
    ethBalance: ethers.formatUnits(nativeBalance, 18),
    jpegBalance: ethers.formatUnits(tokenBalance, decimals),
    requiredAmount: ethers.formatUnits(amount, decimals),
    estimatedGasUnits: estimatedGasUnits != null ? estimatedGasUnits.toString() : null,
    estimatedGasWei: estimatedGasWei != null ? estimatedGasWei.toString() : null,
    currentGasGwei: currentGasWei != null ? formatGwei(currentGasWei) : null,
    maxGasGwei: maxGasWei != null ? formatGwei(maxGasWei) : null,
  };
}

async function evaluateJpeg20Wallet({
  provider,
  signer,
  wallet,
  token,
  decimals,
  amount,
  chainId,
  gasOverrides,
  maxGasWei,
  maxRpcFailures,
  dryRun,
  tokenLabel,
}) {
  const nativeBalance = await withRetries(
    () => getNativeBalance(provider, JPEG_NETWORK_NAME, wallet.address),
    maxRpcFailures,
    'Base ETH balance lookup'
  );
  const tokenBalance = await withRetries(
    () => token.balanceOf(wallet.address),
    maxRpcFailures,
    'jPEG balance lookup'
  );
  const currentGasWei = gasOverrides.maxFeePerGas || gasOverrides.gasPrice || 0n;
  let estimatedGasUnits = 65000n;
  try {
    estimatedGasUnits = await withRetries(
      () => token.connect(signer).transfer.estimateGas(wallet.address, amount, gasOverrides),
      maxRpcFailures,
      'Transfer gas estimation'
    );
  } catch {}
  const estimatedGasWei = convertGasWeiToNativeUnits(
    JPEG_NETWORK_NAME,
    (estimatedGasUnits * currentGasWei * 13n + 9n) / 10n
  );

  if (currentGasWei > maxGasWei) {
    return {
      result: buildJpeg20WalletResult({
        wallet,
        amount,
        decimals,
        tokenAddress: token.target,
        chainId,
        dryRun,
        status: 'insufficient gas',
        error: `Current gas ${formatGwei(currentGasWei)} gwei exceeds limit ${formatGwei(maxGasWei)} gwei`,
        nativeBalance,
        tokenBalance,
        estimatedGasUnits,
        estimatedGasWei,
        currentGasWei,
        maxGasWei,
      }),
      ready: false,
      zeroBalance: false,
      insufficientGas: true,
    };
  }

  if (tokenBalance < amount) {
    return {
      result: buildJpeg20WalletResult({
        wallet,
        amount,
        decimals,
        tokenAddress: token.target,
        chainId,
        dryRun,
        status: 'insufficient token',
        error: `Need at least ${ethers.formatUnits(amount, decimals)} ${tokenLabel || 'JPEG'}`,
        nativeBalance,
        tokenBalance,
        estimatedGasUnits,
        estimatedGasWei,
        currentGasWei,
        maxGasWei,
      }),
      ready: false,
      zeroBalance: false,
      insufficientGas: false,
    };
  }

  const gasCostWei = convertGasWeiToNativeUnits(JPEG_NETWORK_NAME, estimatedGasWei);
  if (nativeBalance < gasCostWei) {
    return {
      result: buildJpeg20WalletResult({
        wallet,
        amount,
        decimals,
        tokenAddress: token.target,
        chainId,
        dryRun,
        status: 'insufficient gas',
        error: `Need ~${ethers.formatUnits(gasCostWei, 18)} ETH for gas`,
        nativeBalance,
        tokenBalance,
        estimatedGasUnits,
        estimatedGasWei,
        currentGasWei,
        maxGasWei,
      }),
      ready: false,
      zeroBalance: false,
      insufficientGas: true,
    };
  }

  try {
    await withRetries(
      () => token.connect(signer).transfer.staticCall(wallet.address, amount, gasOverrides),
      maxRpcFailures,
      'Transfer simulation'
    );
  } catch (error) {
    return {
      result: buildJpeg20WalletResult({
        wallet,
        amount,
        decimals,
        tokenAddress: token.target,
        chainId,
        dryRun,
        status: 'error',
        error: normalizeErrorMessage(error),
        nativeBalance,
        tokenBalance,
        estimatedGasUnits,
        estimatedGasWei,
        currentGasWei,
        maxGasWei,
      }),
      ready: false,
      zeroBalance: false,
      insufficientGas: false,
    };
  }

  return {
    result: buildJpeg20WalletResult({
      wallet,
      amount,
      decimals,
      tokenAddress: token.target,
      chainId,
      dryRun,
      status: 'ready',
      nativeBalance,
      tokenBalance,
      estimatedGasUnits,
      estimatedGasWei,
      currentGasWei,
      maxGasWei,
    }),
    ready: true,
    zeroBalance: false,
    insufficientGas: false,
  };
}

function buildJpeg20Summary({
  mode,
  network,
  metadata,
  totalSelected,
  probeWallet,
  currentGasWei,
  maxGasWei,
  amount,
  decimalAmount,
  sweepableWallets,
  tokenBalanceWallets,
  enoughGasWallets,
  zeroBalanceWallets,
  noGasWallets,
  estimatedTotalAmount,
}) {
  const tokenLabel = metadata.symbol || 'JPEG';
  const tokenName = metadata.name || 'unknown';
  const getWalletAddress = (entry) => (typeof entry.wallet === 'string' ? entry.wallet : entry.wallet?.address || 'unknown');
  const sweepableLines = sweepableWallets.length
    ? sweepableWallets.map((w) => `• Wallet ${w.walletIndex} \`${getWalletAddress(w)}\` - ${w.jpegBalance} ${tokenLabel}`).join('\n')
    : '• none';
  const tokenBalanceLines = tokenBalanceWallets.length
    ? tokenBalanceWallets.map((w) => `• Wallet ${w.walletIndex} \`${getWalletAddress(w)}\` - ${w.jpegBalance} ${tokenLabel}`).join('\n')
    : '• none';
  const gasReadyLines = enoughGasWallets.length
    ? enoughGasWallets.map((w) => `• Wallet ${w.walletIndex} \`${getWalletAddress(w)}\` - ${w.ethBalance} ETH`).join('\n')
    : '• none';
  const zeroLines = zeroBalanceWallets.length
    ? zeroBalanceWallets.map((w) => `• Wallet ${w.walletIndex} \`${getWalletAddress(w)}\``).join('\n')
    : '• none';
  const noGasLines = noGasWallets.length
    ? noGasWallets.map((w) => `• Wallet ${w.walletIndex} \`${getWalletAddress(w)}\``).join('\n')
    : '• none';

  return (
    `🧪 *jPEG20 Ritual*\n\n` +
    `*Mode:* ${mode}\n` +
    `*Network:* ${network.name} (chainId ${network.chainId})\n` +
    `*Token:* ${tokenName} (${tokenLabel})\n` +
    `*Token contract:* \`${metadata.tokenAddress}\`\n` +
    `*Amount per wallet:* ${decimalAmount} ${tokenLabel}\n` +
    `*Selected wallet count:* ${totalSelected}\n` +
    `*Preflight probe wallet:* Wallet ${probeWallet.walletIndex} \`${probeWallet.address}\`\n` +
    `*Current gas:* ${formatGwei(currentGasWei)} gwei\n` +
    `*Max gas:* ${formatGwei(maxGasWei)} gwei\n` +
    `*Final sweepable wallet count:* ${sweepableWallets.length}\n` +
    `*Total estimated sweep amount:* ${estimatedTotalAmount} ${tokenLabel}\n` +
    `*Only these wallets will be swept:*\n${sweepableLines}\n` +
    `*Wallets with token balance:*\n${tokenBalanceLines}\n` +
    `*Wallets with enough gas:*\n${gasReadyLines}\n` +
    `*Skipped zero balance:*\n${zeroLines}\n` +
    `*Skipped no gas:*\n${noGasLines}\n`
  );
}

function writeJpeg20Results(results, filePath = DEFAULT_RESULTS_FILE, metadata = {}) {
  const payload = {
    generatedAt: new Date().toISOString(),
    ...metadata,
    results,
  };
  fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`);
  return filePath;
}

async function runJpeg20Ritual({
  provider: injectedProvider = null,
  networkName = JPEG_NETWORK_NAME,
  tokenAddress,
  wallets,
  dryRun = true,
  modeLabel = null,
  transferDelayMs = 3000,
  maxGasGwei = '0.1',
  maxRpcFailures = 3,
  resultsPath = DEFAULT_RESULTS_FILE,
  persistResults = true,
  cancellationToken = null,
}) {
  if (!tokenAddress) {
    throw new Error('JPEG_TOKEN_ADDRESS is required');
  }
  if (!Array.isArray(wallets) || wallets.length === 0) {
    throw new Error('No wallets selected for jPEG20 ritual');
  }

  const network = resolveNetwork(networkName);
  if (!network || Number(network.chainId) !== JPEG_CHAIN_ID) {
    throw new Error('jPEG20 ritual only supports Base mainnet (chainId 8453)');
  }

  const provider = injectedProvider || makeProvider(networkName, dryRun ? 'read' : 'write');
  const chain = await withRetries(() => provider.getNetwork(), maxRpcFailures, 'Network lookup');
  if (Number(chain.chainId) !== JPEG_CHAIN_ID) {
    throw new Error(`Expected Base mainnet (8453), got chainId ${chain.chainId}`);
  }

  const metadata = await readJpeg20Metadata(provider, tokenAddress, maxRpcFailures);
  const amount = ethers.parseUnits(DEFAULT_AMOUNT_HUMAN, metadata.decimals);
  const gasOverrides = await getGasOverrides(provider, 'fast', networkName);
  const currentGasWei = gasOverrides.maxFeePerGas || gasOverrides.gasPrice || 0n;
  const maxGasWei = toWeiGwei(maxGasGwei);

  const token = new ethers.Contract(metadata.tokenAddress, JPEG20_ABI, provider);
  const tokenLabel = metadata.symbol || 'JPEG';
  const probeWallet = wallets[0];
  const detailed = [];
  let probeResult = null;

  for (const wallet of wallets) {
    if (cancellationToken?.isCancelled?.()) break;
    try {
      const signer = new ethers.Wallet(wallet.privateKey, provider);
      const evaluation = await evaluateJpeg20Wallet({
        provider,
        signer,
        wallet,
        token,
        amount,
        chainId: JPEG_CHAIN_ID,
        gasOverrides,
        maxGasWei,
        maxRpcFailures,
        dryRun,
        tokenLabel,
      });

      const baseResult = evaluation.result;
      baseResult.currentGasGwei = formatGwei(currentGasWei);
      baseResult.maxGasGwei = formatGwei(maxGasWei);

      if (probeWallet && wallet.walletIndex === probeWallet.walletIndex) {
        probeResult = baseResult;
      }

      if (baseResult.status === 'ready' && !dryRun) {
        const connected = token.connect(signer);
        const tx = await connected.transfer(wallet.address, amount, gasOverrides);
        const receipt = await tx.wait(1);
        baseResult.status = receipt?.status === 1 ? 'sent' : 'error';
        baseResult.txHash = tx.hash;
        if (baseResult.status === 'error') {
          baseResult.error = 'Transaction reverted on-chain';
        }
        await new Promise((resolve) => setTimeout(resolve, transferDelayMs));
      }

      detailed.push(baseResult);
    } catch (error) {
      detailed.push(buildJpeg20WalletResult({
        wallet,
        amount,
        decimals: metadata.decimals,
        tokenAddress: metadata.tokenAddress,
        chainId: JPEG_CHAIN_ID,
        dryRun,
        status: 'error',
        error: normalizeErrorMessage(error),
        currentGasWei,
        maxGasWei,
      }));
    }
  }

  const tokenBalanceWallets = detailed.filter((r) => Number(ethers.parseUnits(r.jpegBalance || '0', metadata.decimals)) >= amount);
  const enoughGasWallets = detailed.filter((r) => r.status !== 'insufficient gas');
  const zeroBalanceWallets = detailed.filter((r) => r.status === 'insufficient token');
  const noGasWallets = detailed.filter((r) => r.status === 'insufficient gas');
  const sweepableWallets = detailed.filter((r) => r.status === 'ready' || r.status === 'sent');
  const estimatedTotalAmount = ethers.formatUnits(
    sweepableWallets.reduce((sum, r) => sum + ethers.parseUnits(r.amount || DEFAULT_AMOUNT_HUMAN, metadata.decimals), 0n),
    metadata.decimals
  );

  const summary = buildJpeg20Summary({
    mode: modeLabel || (dryRun ? 'DRY RUN' : 'LIVE'),
    network,
    metadata,
    totalSelected: wallets.length,
    probeWallet,
    currentGasWei,
    maxGasWei,
    amount,
    decimalAmount: ethers.formatUnits(amount, metadata.decimals),
    sweepableWallets,
    tokenBalanceWallets: detailed.filter((r) => Number(ethers.parseUnits(r.jpegBalance || '0', metadata.decimals)) >= amount),
    enoughGasWallets: detailed.filter((r) => r.status !== 'insufficient gas'),
    zeroBalanceWallets: detailed.filter((r) => r.status === 'insufficient token'),
    noGasWallets,
    estimatedTotalAmount,
  });

  if (persistResults) {
    writeJpeg20Results(detailed, resultsPath, {
      network: network.name,
      chainId: JPEG_CHAIN_ID,
      token: metadata.tokenAddress,
      tokenName: metadata.name,
      tokenSymbol: metadata.symbol,
      dryRun,
    });
  }

  return {
    network,
    metadata,
    amount,
    currentGasWei,
    maxGasWei,
    probeResult,
    summary,
    results: detailed,
    sweepableWallets,
    tokenBalanceWallets: detailed.filter((r) => Number(ethers.parseUnits(r.jpegBalance || '0', metadata.decimals)) >= amount),
    enoughGasWallets: detailed.filter((r) => r.status !== 'insufficient gas'),
    zeroBalanceWallets: detailed.filter((r) => r.status === 'insufficient token'),
    noGasWallets,
    estimatedTotalAmount,
  };
}

module.exports = {
  JPEG20_ABI,
  JPEG_CHAIN_ID,
  JPEG_NETWORK_NAME,
  getJpeg20EnvConfig,
  readJpeg20Metadata,
  buildJpeg20Summary,
  writeJpeg20Results,
  runJpeg20Ritual,
};
