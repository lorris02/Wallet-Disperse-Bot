const { ethers } = require('ethers');
const {
  resolveNetwork,
  getNativeTokenLabel,
  makeProvider,
  getNativeBalance,
  convertGasWeiToNativeUnits,
  getExplorerTxLink,
} = require('./networks');
const {
  ERC20_ABI,
  inspectErc20Token,
  preflightErc20Transfer,
} = require('./tokenUtils');
const { normalizeErrorMessage } = require('./resultUtils');
const { isDryRunMode } = require('./runtimeConfig');

// Gas speed configs
// EIP-1559 networks: baseMul scales the base fee, priorityMul scales the chain-suggested tip.
// fallbackPriorityGwei is only used if the RPC doesn't return a tip at all.
// Legacy networks: legacyMul scales the gasPrice
const GAS_CONFIG = {
  eco:   { baseMul: 1.00, priorityMul: 1.00, fallbackPriorityGwei: '0.01', legacyMul: 1.00 },
  slow:  { baseMul: 1.05, priorityMul: 1.10, fallbackPriorityGwei: '1',    legacyMul: 1.02 },
  fast:  { baseMul: 1.15, priorityMul: 1.25, fallbackPriorityGwei: '1.5',  legacyMul: 1.08 },
  turbo: { baseMul: 1.30, priorityMul: 2.00, fallbackPriorityGwei: '5',    legacyMul: 1.20 },
};

const DEFAULT_NATIVE_TRANSFER_GAS = 21000n;
const DEFAULT_ERC20_TRANSFER_GAS = 65000n;
const GAS_BUFFER_NUMERATOR = 13n;
const GAS_BUFFER_DENOMINATOR = 10n;
const CANCELLED_REASON = 'Operation cancelled by user';
// disperse.app contract — same address on ETH, BSC, Polygon, Arbitrum, Optimism, Avalanche, Base, Fantom, etc.
const DISPERSE_CONTRACT_ADDRESS = '0xD152f549545093347A162Dce210e7293f1452150';
const DISPERSE_CONTRACT_ABI = [
  'function disperseEther(address[] recipients, uint256[] values) payable',
  'function disperseToken(address token, address[] recipients, uint256[] values)',
];
// Max recipients per contract call — well within block gas limits
const DISPERSE_CONTRACT_BATCH_SIZE = 400;

const DISPERSE_RPC_TIMEOUT_MS = Math.max(3000, Number(process.env.DISPERSE_RPC_TIMEOUT_MS || 8000));
const DISPERSE_TX_WAIT_TIMEOUT_MS = Math.max(30000, Number(process.env.DISPERSE_TX_WAIT_TIMEOUT_MS || 180000));

function withTimeout(promise, ms, message) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function withRpcTimeout(promise, action, networkName) {
  return withTimeout(
    promise,
    DISPERSE_RPC_TIMEOUT_MS,
    action + " timed out on " + networkName + " after " + DISPERSE_RPC_TIMEOUT_MS + "ms"
  );
}

async function getSourceNativeBalanceForPreflight(provider, networkName, address) {
  try {
    return {
      balance: await withRpcTimeout(
        getNativeBalance(provider, networkName, address),
        "source gas balance lookup",
        networkName
      ),
      error: null,
    };
  } catch (error) {
    return { balance: null, error };
  }
}

function withTxWaitTimeout(promise, txHash) {
  return withTimeout(
    promise,
    DISPERSE_TX_WAIT_TIMEOUT_MS,
    "transaction wait timed out" + (txHash ? ": " + txHash : "")
  );
}

function isCancelled(cancellationToken) {
  return Boolean(cancellationToken?.isCancelled?.());
}
function createCancellationError(cancellationToken) {
  const error = new Error(cancellationToken?.reason || CANCELLED_REASON);
  error.operationCancelled = true;
  return error;
}

function throwIfCancelled(cancellationToken) {
  if (isCancelled(cancellationToken)) throw createCancellationError(cancellationToken);
}

function onCancel(cancellationToken, handler) {
  return cancellationToken?.onCancel?.(handler) || (() => {});
}

async function awaitUnlessCancelled(promise, cancellationToken) {
  throwIfCancelled(cancellationToken);
  let unsubscribe = () => {};
  const cancellation = new Promise((_, reject) => {
    unsubscribe = onCancel(cancellationToken, () => reject(createCancellationError(cancellationToken)));
  });
  try {
    return await Promise.race([promise, cancellation]);
  } finally {
    unsubscribe();
  }
}


function pushCancelledRecipients(results, recipients, startIndex) {
  for (let i = startIndex; i < recipients.length; i++) {
    const recipient = recipients[i];
    const addr = typeof recipient === 'string' ? recipient : recipient.address;
    const walletIndex = typeof recipient === 'string' ? null : recipient.walletIndex;
    results.push({ walletIndex, address: addr, status: 'skip', reason: CANCELLED_REASON });
  }
}

function addGasBuffer(amount) {
  return (amount * GAS_BUFFER_NUMERATOR + GAS_BUFFER_DENOMINATOR - 1n) / GAS_BUFFER_DENOMINATOR;
}

async function getGasOverrides(provider, gasSpeed, networkName) {
  const cfg = GAS_CONFIG[gasSpeed] || GAS_CONFIG.fast;
  try {
    const feeData = await withRpcTimeout(provider.getFeeData(), 'fee data lookup', networkName || 'network');
    if (feeData.maxFeePerGas != null && feeData.maxPriorityFeePerGas != null) {
      // EIP-1559
      let baseFee = feeData.maxFeePerGas - feeData.maxPriorityFeePerGas;
      if (baseFee < 0n) baseFee = 0n;

      const suggestedPriority = feeData.maxPriorityFeePerGas;
      let priorityFee = suggestedPriority != null
        ? BigInt(Math.ceil(Number(suggestedPriority) * cfg.priorityMul))
        : ethers.parseUnits(cfg.fallbackPriorityGwei, 'gwei');

      if (networkName === 'polygon') {
        const polygonMinTip = ethers.parseUnits('30', 'gwei');
        if (priorityFee < polygonMinTip) priorityFee = polygonMinTip;
      }

      let maxFee = BigInt(Math.ceil(Number(baseFee) * cfg.baseMul)) + priorityFee;
      if (networkName === 'polygon') {
        const polygonMinMaxFee = ethers.parseUnits('60', 'gwei');
        if (maxFee < polygonMinMaxFee) maxFee = polygonMinMaxFee;
      }
      return { maxFeePerGas: maxFee, maxPriorityFeePerGas: priorityFee };
    } else if (feeData.gasPrice) {
      // Legacy
      return { gasPrice: BigInt(Math.ceil(Number(feeData.gasPrice) * cfg.legacyMul)) };
    }
  } catch {}
  return {};
}

async function estimateTransferGasUnits({
  provider,
  from,
  to,
  value,
  tokenContract,
  amount,
  gasOverrides,
  fallbackGasUnits,
}) {
  try {
    if (tokenContract) {
      return await withRpcTimeout(tokenContract.transfer.estimateGas(to, amount, gasOverrides), 'token gas estimate', 'network');
    }
    return await withRpcTimeout(provider.estimateGas({ from, to, value, ...gasOverrides }), 'native gas estimate', 'network');
  } catch {
    return fallbackGasUnits;
  }
}

function estimateGasCostInNativeUnits(networkName, gasUnits, gasOverrides) {
  const gasPrice = gasOverrides.maxFeePerGas || gasOverrides.gasPrice || 0n;
  return convertGasWeiToNativeUnits(networkName, addGasBuffer(gasUnits * gasPrice));
}


async function isDisperseContractAvailable(provider) {
  try {
    const code = await withTimeout(provider.getCode(DISPERSE_CONTRACT_ADDRESS), 5000, 'contract check timeout');
    return code && code !== '0x';
  } catch {
    return false;
  }
}

// Runs one contract call (disperseEther or disperseToken) for a chunk of recipients.
// Returns { hash, url } on success, throws on failure.
async function _contractDisperseChunk({
  wallet, network, networkName, disperseContract,
  isNative, tokenAddress, tokenContract,
  chunk, parsedAmountEach, decimals, symbol,
  gasOverrides, onProgress, cancellationToken,
}) {
  const addresses = chunk.map(r => (typeof r === 'string' ? r : r.address));
  const amounts   = chunk.map(() => parsedAmountEach);
  const total     = parsedAmountEach * BigInt(chunk.length);

  if (!isNative) {
    // Check existing allowance — only approve the delta needed
    const currentAllowance = await withRpcTimeout(
      tokenContract.allowance(wallet.address, DISPERSE_CONTRACT_ADDRESS),
      'allowance check', networkName
    );
    if (currentAllowance < total) {
      if (onProgress) onProgress(`🔓 Approving ${ethers.formatUnits(total, decimals)} ${symbol} for disperse contract...`);
      const approveTx = await awaitUnlessCancelled(
        tokenContract.approve(DISPERSE_CONTRACT_ADDRESS, total, gasOverrides),
        cancellationToken
      );
      await awaitUnlessCancelled(withTxWaitTimeout(approveTx.wait(), approveTx.hash), cancellationToken);
      if (onProgress) onProgress(`✅ Approved`);
    }
  }

  if (onProgress) onProgress(`📤 Sending to ${addresses.length} wallet(s) in one tx...`);

  let tx;
  if (isNative) {
    tx = await awaitUnlessCancelled(
      disperseContract.disperseEther(addresses, amounts, { ...gasOverrides, value: total }),
      cancellationToken
    );
  } else {
    tx = await awaitUnlessCancelled(
      disperseContract.disperseToken(tokenAddress, addresses, amounts, gasOverrides),
      cancellationToken
    );
  }

  if (onProgress) onProgress(`⏳ Tx: ${tx.hash}`);
  const receipt = await awaitUnlessCancelled(withTxWaitTimeout(tx.wait(), tx.hash), cancellationToken);
  if (receipt && receipt.status === 0) throw new Error('Disperse contract tx reverted');

  const { url } = getExplorerTxLink(network, tx.hash);
  return { hash: tx.hash, url };
}

async function disperseToWallets({
  networkName,
  privateKey,
  recipients,   // array of addresses or { walletIndex, address }
  tokenAddress, // null for native
  amountEach,   // human-readable string e.g. "0.01"
  gasSpeed,
  onProgress,
  cancellationToken,
  provider: injectedProvider = null,
  dryRun = isDryRunMode(),
}) {
  const network = resolveNetwork(networkName);
  if (!network) throw new Error(`Unknown network: ${networkName}`);
  if (!Array.isArray(recipients) || recipients.length === 0) return [];

  const provider = injectedProvider || makeProvider(networkName, 'write');
  const normalizedKey = privateKey.startsWith('0x') ? privateKey : '0x' + privateKey;
  const wallet = new ethers.Wallet(normalizedKey, provider);
  const dryRunEnabled = Boolean(dryRun);

  const isNative = !tokenAddress;
  let decimals = network.decimals ?? 18;
  let symbol = isNative ? getNativeTokenLabel(networkName) : network.symbol;
  let tokenContract = null;
  let inspection = null;

  // Some chains (e.g. Tempo) have no native token — their gas token is an ERC-20.
  // In that case route "native" disperses through the ERC-20 contract.
  const effectiveTokenAddress = isNative ? (network.nativeContract || null) : tokenAddress;
  const treatAsERC20 = !!effectiveTokenAddress;

  if (treatAsERC20) {
    inspection = await inspectErc20Token({
      provider,
      tokenAddress: effectiveTokenAddress,
      sourceAddress: wallet.address,
      destinationAddresses: recipients.map((recipient) => (
        typeof recipient === 'string' ? recipient : recipient.address
      )),
    });
    tokenContract = new ethers.Contract(effectiveTokenAddress, ERC20_ABI, wallet);
    decimals = inspection.decimals;
    symbol = inspection.symbol || (isNative ? getNativeTokenLabel(networkName) : network.symbol);
    if (onProgress) {
      onProgress(
        `🪙 Token ready on ${network.name}\n` +
        `• Name: ${inspection.name || 'unknown'}\n` +
        `• Symbol: ${inspection.symbol || 'unknown'}\n` +
        `• Decimals: ${inspection.decimals}\n` +
        `• Source token balance: ${ethers.formatUnits(inspection.sourceBalance ?? 0n, inspection.decimals)} ${inspection.symbol || symbol}`
      );
      if (inspection.warnings.length) {
        onProgress(`⚠️ Token warnings: ${inspection.warnings.join('; ')}`);
      }
      onProgress(`• Recipient balances checked: ${recipients.length}`);
    }
  }

  const parsedAmount = ethers.parseUnits(amountEach.toString(), decimals);
  const totalNeeded = parsedAmount * BigInt(recipients.length);
  const gasTokenLabel = getNativeTokenLabel(networkName);
  if (onProgress) onProgress("Checking source balance and gas on " + network.name + "...");
  const {
    balance: sourceNativeBalance,
    error: sourceNativeBalanceError,
  } = await getSourceNativeBalanceForPreflight(provider, networkName, wallet.address);

  const balance = treatAsERC20
    ? inspection.sourceBalance
    : sourceNativeBalance;

  const gasOverrides = await getGasOverrides(provider, gasSpeed, networkName);
  if (onProgress) {
    onProgress(
      (sourceNativeBalance == null ? "Estimating gas" : "Source balance OK. Estimating gas") +
      " for " + recipients.length + " wallet(s)..."
    );
  }
  const firstRecipient = recipients[0];
  const sampleRecipient = typeof firstRecipient === 'string' ? firstRecipient : firstRecipient.address;
  const gasUnitsPerTx = await estimateTransferGasUnits({
    provider,
    from: wallet.address,
    to: sampleRecipient,
    value: treatAsERC20 ? 0n : 1n,
    tokenContract: treatAsERC20 ? tokenContract : null,
    amount: parsedAmount > 0n ? parsedAmount : 1n,
    gasOverrides,
    fallbackGasUnits: treatAsERC20 ? DEFAULT_ERC20_TRANSFER_GAS : DEFAULT_NATIVE_TRANSFER_GAS,
  });
  const gasReservePerTx = estimateGasCostInNativeUnits(networkName, gasUnitsPerTx, gasOverrides);
  const totalGasReserve = gasReservePerTx * BigInt(recipients.length);
  const usesTransferredTokenForGas =
    !treatAsERC20 || (network.nativeContract && effectiveTokenAddress?.toLowerCase() === network.nativeContract.toLowerCase());

  if (usesTransferredTokenForGas) {
    if (balance == null) {
      // Balance RPC failed; let the node enforce funds when sending.
    } else {
      const totalWithGas = totalNeeded + totalGasReserve;
      if (balance < totalWithGas) {
        throw new Error(
          `Insufficient ${symbol}.\nHave: ${ethers.formatUnits(balance, decimals)} ${symbol}\n` +
          `Need: ${ethers.formatUnits(totalNeeded, decimals)} ${symbol}\n` +
          `Gas reserve: ~${ethers.formatUnits(totalGasReserve, decimals)} ${gasTokenLabel}`
        );
      }
    }
  } else {
    if (balance < totalNeeded) {
      throw new Error(
        `Insufficient balance.\nHave: ${ethers.formatUnits(balance, decimals)} ${symbol}\n` +
        `Need: ${ethers.formatUnits(totalNeeded, decimals)} ${symbol}`
      );
    }

    if (sourceNativeBalance != null && sourceNativeBalance < totalGasReserve) {
      throw new Error(
        `Insufficient ${gasTokenLabel} for gas.\nHave: ${ethers.formatUnits(sourceNativeBalance, network.decimals ?? 18)} ${gasTokenLabel}\n` +
        `Need: ~${ethers.formatUnits(totalGasReserve, network.decimals ?? 18)} ${gasTokenLabel}`
      );
    }
  }


  // ── Contract disperse (fast path) ─────────────────────────────────────────
  if (!dryRunEnabled && !isCancelled(cancellationToken)) {
    let contractAvailable = false;
    try { contractAvailable = await isDisperseContractAvailable(provider); } catch {}

    if (contractAvailable) {
      const disperseContract = new ethers.Contract(DISPERSE_CONTRACT_ADDRESS, DISPERSE_CONTRACT_ABI, wallet);
      const contractResults = [];
      let contractFailed = false;

      try {
        // Split into batches of DISPERSE_CONTRACT_BATCH_SIZE
        const chunks = [];
        for (let ci = 0; ci < recipients.length; ci += DISPERSE_CONTRACT_BATCH_SIZE) {
          chunks.push(recipients.slice(ci, ci + DISPERSE_CONTRACT_BATCH_SIZE));
        }

        if (onProgress) onProgress(
          `🚀 Disperse contract available — sending all ${recipients.length} wallet(s) ` +
          (chunks.length > 1 ? `in ${chunks.length} batches` : `in one tx`) + `...`
        );

        for (let ci = 0; ci < chunks.length; ci++) {
          if (isCancelled(cancellationToken)) {
            pushCancelledRecipients(contractResults, recipients, contractResults.length);
            break;
          }
          const chunk = chunks[ci];
          if (chunks.length > 1 && onProgress) onProgress(`Batch ${ci + 1}/${chunks.length} (${chunk.length} wallets)...`);

          const { hash, url } = await _contractDisperseChunk({
            wallet, network, networkName, disperseContract,
            isNative, tokenAddress: effectiveTokenAddress, tokenContract,
            chunk, parsedAmountEach: parsedAmount, decimals, symbol,
            gasOverrides, onProgress, cancellationToken,
          });

          const { text: linkText } = getExplorerTxLink(network, hash);
          if (onProgress) onProgress(`✅ Batch ${ci + 1} confirmed\n${linkText}`);

          for (const r of chunk) {
            const addr = typeof r === 'string' ? r : r.address;
            const walletIndex = typeof r === 'string' ? null : r.walletIndex;
            contractResults.push({ walletIndex, address: addr, status: 'ok', hash, url });
            cancellationToken?.recordCompleted?.();
          }
        }
      } catch (e) {
        if (e?.operationCancelled) throw e;
        if (onProgress) onProgress(`⚠️ Contract disperse failed (${e.message.slice(0, 120)})\nFalling back to sequential...`);
        contractFailed = true;
      }

      if (!contractFailed) return contractResults;
      // Fall through to sequential below
    }
  }
  // ── End contract fast path ─────────────────────────────────────────────────

  const results = [];

  for (let i = 0; i < recipients.length; i++) {
    if (isCancelled(cancellationToken)) {
      pushCancelledRecipients(results, recipients, i);
      break;
    }

    const recipient = recipients[i];
    const addr = typeof recipient === 'string' ? recipient : recipient.address;
    const walletIndex = typeof recipient === 'string' ? null : recipient.walletIndex;
    const label = walletIndex != null ? `Wallet ${walletIndex}` : addr;
    if (onProgress) onProgress(`[${i + 1}/${recipients.length}] ${label} → ${addr}`);

    try {
      let tx;
      if (isCancelled(cancellationToken)) {
        pushCancelledRecipients(results, recipients, i);
        break;
      }
      if (dryRunEnabled) {
        const estimatedGasText = gasUnitsPerTx != null ? `${gasUnitsPerTx.toString()} gas units` : 'unknown gas';
        if (onProgress) {
          onProgress(
            `🧪 Dry run planned: ${label}\n` +
            `• From: ${wallet.address}\n` +
            `• To: ${addr}\n` +
            `• Amount: ${ethers.formatUnits(parsedAmount, decimals)} ${symbol}\n` +
            `• Estimated gas: ~${estimatedGasText}`
          );
        }
        results.push({
          walletIndex,
          address: addr,
          status: 'dry-run',
          plan: {
            action: treatAsERC20 ? 'ERC-20 transfer' : 'native transfer',
            from: wallet.address,
            to: addr,
            amount: ethers.formatUnits(parsedAmount, decimals),
            symbol,
            estimatedGas: gasUnitsPerTx.toString(),
          },
        });
        cancellationToken?.recordCompleted?.();
        continue;
      }
      if (treatAsERC20) {
        const preflight = await preflightErc20Transfer({
          provider,
          sourceSigner: wallet,
          sourceWalletAddress: wallet.address,
          tokenAddress: effectiveTokenAddress,
          destinationAddress: addr,
          amount: parsedAmount,
          networkName,
          gasOverrides,
        });
        if (!preflight.ok) {
          throw new Error(preflight.reason || 'ERC-20 transfer preflight failed');
        }
        tx = await awaitUnlessCancelled(tokenContract.transfer(addr, parsedAmount, gasOverrides), cancellationToken);
      } else {
        tx = await awaitUnlessCancelled(wallet.sendTransaction({ to: addr, value: parsedAmount, ...gasOverrides }), cancellationToken);
      }

      const receipt = await awaitUnlessCancelled(withTxWaitTimeout(tx.wait(), tx.hash), cancellationToken);
      if (receipt && receipt.status === 0) throw new Error('Transaction reverted on-chain');
      const { url, text: linkText } = getExplorerTxLink(network, tx.hash);
      results.push({ walletIndex, address: addr, status: 'ok', hash: tx.hash, url });
      cancellationToken?.recordCompleted?.();
      if (onProgress) onProgress(`✅ ${label}\n${linkText}`);
    } catch (e) {
      if (e?.operationCancelled) {
        pushCancelledRecipients(results, recipients, i);
        if (onProgress) onProgress('🛑 Cancelled. Stopping remaining wallets.');
        break;
      }
      const error = normalizeErrorMessage(e);
      results.push({ walletIndex, address: addr, status: 'fail', error, rawError: e.message });
      if (onProgress) onProgress(`❌ ${label}: ${error}`);
    }
  }

  return results;
}

async function getBalances(networkName, address, tokenAddresses = []) {
  const network = resolveNetwork(networkName);
  if (!network) throw new Error(`Unknown network: ${networkName}`);

  const provider = makeProvider(networkName);
  const nativeBal = await getNativeBalance(provider, networkName, address);
  const nativeDecimals = network.decimals ?? 18;

  const balances = [
    { symbol: getNativeTokenLabel(networkName), balance: ethers.formatUnits(nativeBal, nativeDecimals), isNative: true },
  ];

  for (const tok of tokenAddresses) {
    try {
      const c = new ethers.Contract(tok, ERC20_ABI, provider);
      const [bal, sym, dec] = await Promise.all([
        c.balanceOf(address),
        c.symbol(),
        c.decimals(),
      ]);
      balances.push({ symbol: sym, balance: ethers.formatUnits(bal, dec), address: tok });
    } catch {
      balances.push({ symbol: `${tok.slice(0, 8)}...`, balance: 'error', address: tok });
    }
  }

  return balances;
}

module.exports = { disperseToWallets, getBalances, getGasOverrides };
