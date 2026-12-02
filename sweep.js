const { ethers } = require('ethers');
const https = require('https');
const {
  resolveNetwork,
  getNativeTokenLabel,
  makeProvider,
  getNativeTokenContract,
  getNativeBalance,
  convertGasWeiToNativeUnits,
  getExplorerTxLink,
} = require('./networks');
const { getGasOverrides } = require('./disperse');
const {
  ERC20_ABI,
  inspectErc20Token,
  preflightErc20Transfer,
  formatTransferDiagnostics,
  formatTransferDebugDetails,
} = require('./tokenUtils');
const { normalizeErrorMessage } = require('./resultUtils');
const { isDryRunMode, isDebugTokenTransfersEnabled } = require('./runtimeConfig');
const { getOpenSeaBatchAvailability, batchTransferERC721ViaOpenSea } = require('./nftBatch');
const {
  assertNoVerifiedBurnOnTransfer,
  isBurnOnTransferRisk,
  BURN_ON_TRANSFER_SKIP_REASON,
  assertSafeNftDestination,
  verifyERC721Owner,
  createNftTransferContext,
  sendSingleNFTWithVerification,
} = require('./nftTransferUtils');

// Extract Alchemy NFT API base from an RPC URL (same approach as nft.js)
// e.g. https://eth-mainnet.g.alchemy.com/v2/KEY -> base for NFT API
function getAlchemyNftBaseFromUrl(rpcUrl) {
  const m = rpcUrl && rpcUrl.match(/^(https:\/\/[^/]+\.g\.alchemy\.com)\/v2\/([^/?]+)/);
  if (!m) return null;
  return `${m[1]}/nft/v3/${m[2]}`;
}

// Alchemy NFT API - returns token IDs owned by ownerAddress for contractAddress.
// Derives the API base from the configured RPC URL so it works for ANY Alchemy network.
async function getTokenIdsViaAlchemy(networkName, contractAddress, ownerAddress) {
  const net = resolveNetwork(networkName);
  const alchemyBases = [...new Set((net?.rpcUrls || []).map(getAlchemyNftBaseFromUrl).filter(Boolean))];
  if (!alchemyBases.length) return null;

  let lastError = null;
  for (const nftBase of alchemyBases) {
    try {
      const tokenIds = [];
      let pageKey = '';
      do {
        const url = `${nftBase}/getNFTsForOwner`
          + `?owner=${ownerAddress}&contractAddresses[]=${contractAddress}&withMetadata=false&pageSize=100`
          + (pageKey ? `&pageKey=${encodeURIComponent(pageKey)}` : '');

        const data = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('alchemy timeout')), 10000);
          https.get(url, (res) => {
            let body = '';
            res.on('data', d => body += d);
            res.on('end', () => {
              clearTimeout(timer);
              try { resolve(JSON.parse(body)); } catch { reject(new Error('Bad JSON')); }
            });
          }).on('error', (e) => { clearTimeout(timer); reject(e); });
        });

        for (const nft of (data.ownedNfts || [])) {
          const id = nft.tokenId || nft.id?.tokenId;
          if (id != null) tokenIds.push(String(id));
        }
        pageKey = data.pageKey || '';
      } while (pageKey);

      return tokenIds;
    } catch (e) {
      lastError = e;
    }
  }
  if (lastError) throw lastError;
  return null;
}


const GAS_UNITS = { native: 21000n, erc20: 65000n, nft: 85000n };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const WALLET_DELAY_MS = 300; // pause between wallets to avoid CPS limits
const NFT_PROGRESS_INTERVAL = 3;
const CANCELLED_REASON = 'Operation cancelled by user';

function isCancelled(cancellationToken) {
  return Boolean(cancellationToken?.isCancelled?.());
}

function createCancellationError(cancellationToken) {
  const error = new Error(cancellationToken?.reason || CANCELLED_REASON);
  error.operationCancelled = true;
  return error;
}

function throwIfCancelled(cancellationToken) {
  if (isCancelled(cancellationToken)) {
    throw createCancellationError(cancellationToken);
  }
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

function registerProviderCancellation(provider, cancellationToken) {
  if (!provider || typeof provider.destroy !== 'function') return () => {};
  return onCancel(cancellationToken, () => {
    try {
      provider.destroy();
    } catch {}
  });
}

function sleepUnlessCancelled(ms, cancellationToken) {
  if (isCancelled(cancellationToken)) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    let unsubscribe = () => {};
    unsubscribe = onCancel(cancellationToken, done);
    function done() {
      clearTimeout(timer);
      unsubscribe();
      resolve();
    }
  });
}

function pushCancelledWallets(results, wallets, startIndex, extra = {}) {
  for (let i = startIndex; i < wallets.length; i++) {
    const w = wallets[i];
    results.push({
      walletIndex: w.walletIndex,
      address: w.address,
      status: 'skip',
      reason: CANCELLED_REASON,
      ...extra,
    });
  }
}

function pushCancelledTokens(results, wallet, tokenIds, startIndex, extra = {}) {
  for (let i = startIndex; i < tokenIds.length; i++) {
    results.push({
      walletIndex: wallet.walletIndex,
      address: wallet.address,
      tokenId: tokenIds[i],
      status: 'skip',
      reason: CANCELLED_REASON,
      ...extra,
    });
  }
}
const GAS_BUFFER_NUMERATOR = 13n;
const GAS_BUFFER_DENOMINATOR = 10n;

const ERC721_ABI = [
  'function name() view returns (string)',
  'function balanceOf(address) view returns (uint256)',
  'function tokenOfOwnerByIndex(address, uint256) view returns (uint256)',
  'function ownerOf(uint256) view returns (address)',
  'function safeTransferFrom(address, address, uint256)',
  'event Transfer(address indexed, address indexed, uint256 indexed)',
];

// ─── Gas helpers ─────────────────────────────────────────────────────────────

function addGasBuffer(amount) {
  return (amount * GAS_BUFFER_NUMERATOR + GAS_BUFFER_DENOMINATOR - 1n) / GAS_BUFFER_DENOMINATOR;
}

async function estimateGasCost(provider, networkName, gasSpeed, units = GAS_UNITS.native) {
  const overrides = await getGasOverrides(provider, gasSpeed, networkName);
  const price = overrides.maxFeePerGas || overrides.gasPrice || 0n;
  return convertGasWeiToNativeUnits(networkName, addGasBuffer(units * price));
}

/**
 * Check which wallets have insufficient gas.
 * wallets: [{ index, address }]
 * Returns { sufficient, insufficient, neededWei }
 */
async function checkGasHealth(networkName, wallets, gasSpeed, cancellationToken) {
  const network  = resolveNetwork(networkName);
  if (!network) throw new Error(`Unknown network: ${networkName}`);
  const provider = makeProvider(networkName);
  registerProviderCancellation(provider, cancellationToken);
  const wait = (promise) => awaitUnlessCancelled(promise, cancellationToken);
  const decimals = network.decimals ?? 18;
  const neededWei = await wait(estimateGasCost(provider, networkName, gasSpeed, GAS_UNITS.native));

  const sufficient   = [];
  const insufficient = [];

  // Scan balances in parallel batches - much faster for large wallet sets
  const SCAN_BATCH = 10;
  for (let batchStart = 0; batchStart < wallets.length; batchStart += SCAN_BATCH) {
    if (isCancelled(cancellationToken)) break;
    const batch = wallets.slice(batchStart, batchStart + SCAN_BATCH);
    const batchResults = await Promise.allSettled(
      batch.map(w => awaitUnlessCancelled(getNativeBalance(provider, networkName, w.address), cancellationToken))
    );
    for (let j = 0; j < batch.length; j++) {
      if (isCancelled(cancellationToken)) break;
      const w = batch[j];
      const result = batchResults[j];
      if (result.status === 'fulfilled') {
        const bal = result.value;
        const entry = {
          ...w,
          balanceWei: bal,
          balanceFormatted: ethers.formatUnits(bal, decimals),
          neededWei,
          neededFormatted: ethers.formatUnits(neededWei, decimals),
          shortfallWei: bal >= neededWei ? 0n : neededWei - bal,
        };
        (bal >= neededWei ? sufficient : insufficient).push(entry);
      } else {
        const e = result.reason;
        if (e?.operationCancelled) break;
        insufficient.push({
          ...w, balanceWei: 0n, balanceFormatted: '0',
          neededWei, neededFormatted: ethers.formatUnits(neededWei, decimals),
          shortfallWei: neededWei,
        });
      }
    }
  }

  return { sufficient, insufficient, neededWei, network };
}

/**
 * Top up wallets that are short on gas.
 * wallets: insufficient[] from checkGasHealth (have .shortfallWei)
 */
async function topUpGas({ networkName, sourcePrivateKey, wallets, gasSpeed, onProgress, cancellationToken, dryRun = isDryRunMode() }) {
  const network  = resolveNetwork(networkName);
  const provider = makeProvider(networkName, 'write');
  registerProviderCancellation(provider, cancellationToken);
  const wait = (promise) => awaitUnlessCancelled(promise, cancellationToken);
  const source   = new ethers.Wallet(
    sourcePrivateKey.startsWith('0x') ? sourcePrivateKey : '0x' + sourcePrivateKey,
    provider
  );
  const results = [];
  const dryRunEnabled = Boolean(dryRun);

  for (let i = 0; i < wallets.length; i++) {
    if (isCancelled(cancellationToken)) {
      pushCancelledWallets(results, wallets, i);
      break;
    }
    const w = wallets[i];
    if (onProgress) onProgress(`[${i + 1}/${wallets.length}] Topping up Wallet ${w.walletIndex}...`);
    try {
      const gasOverrides = await wait(getGasOverrides(provider, gasSpeed, networkName));
      // Cover the shortfall plus a modest 10% buffer.
      const sendAmount = w.shortfallWei + (w.neededWei / 10n);
      const nativeToken = getNativeTokenContract(source, networkName);
      if (isCancelled(cancellationToken)) {
        pushCancelledWallets(results, wallets, i);
        break;
      }
      if (dryRunEnabled) {
        const amountText = ethers.formatUnits(sendAmount, network.decimals ?? 18);
        if (onProgress) {
          onProgress(
            `🧪 Dry run planned top-up for Wallet ${w.walletIndex}\n` +
            `• From: ${source.address}\n` +
            `• To: ${w.address}\n` +
            `• Amount: ${amountText} ${getNativeTokenLabel(networkName)}\n` +
            `• Estimated gas: ~${ethers.formatUnits(w.neededWei, network.decimals ?? 18)} ${getNativeTokenLabel(networkName)}`
          );
        }
        results.push({
          walletIndex: w.walletIndex,
          address: w.address,
          status: 'dry-run',
          plan: {
            action: 'gas top-up',
            from: source.address,
            to: w.address,
            amount: amountText,
            symbol: getNativeTokenLabel(networkName),
            estimatedGas: ethers.formatUnits(w.neededWei, network.decimals ?? 18),
          },
        });
        cancellationToken?.recordCompleted?.();
      } else {
        const tx = nativeToken
          ? await wait(nativeToken.transfer(w.address, sendAmount, gasOverrides))
          : await wait(source.sendTransaction({ to: w.address, value: sendAmount, ...gasOverrides }));
        await wait(tx.wait());
        const { url, text: linkText } = getExplorerTxLink(network, tx.hash);
        results.push({ walletIndex: w.walletIndex, address: w.address, status: 'ok', hash: tx.hash, url });
        cancellationToken?.recordCompleted?.();
        if (onProgress) onProgress(`✅ Wallet ${w.walletIndex} topped up\n${linkText}`);
      }
    } catch (e) {
      if (e?.operationCancelled) {
        pushCancelledWallets(results, wallets, i);
        break;
      }
      const error = normalizeErrorMessage(e);
      results.push({ walletIndex: w.walletIndex, address: w.address, status: 'fail', error, rawError: e.message });
      if (onProgress) onProgress(`❌ Wallet ${w.walletIndex}: ${error}`);
    }
    if (i < wallets.length - 1) await sleepUnlessCancelled(WALLET_DELAY_MS, cancellationToken);
  }

  return results;
}

/**
 * Sweep native tokens from wallets → destination.
 * Leaves just enough for one more native transfer (so wallet isn't stranded).
 */
async function sweepNative({ networkName, wallets, destAddress, gasSpeed, onProgress, cancellationToken, provider: injectedProvider = null, dryRun = isDryRunMode() }) {
  const network  = resolveNetwork(networkName);
  const provider = injectedProvider || makeProvider(networkName, 'write');
  registerProviderCancellation(provider, cancellationToken);
  const wait = (promise) => awaitUnlessCancelled(promise, cancellationToken);
  const results  = [];
  const transferContext = createNftTransferContext();
  const decimals = network.decimals ?? 18;
  const dryRunEnabled = Boolean(dryRun);

  // Networks like Tempo have no native token — their gas token is an ERC-20 stablecoin.
  // Route through ERC-20 transfer instead of native send.
  if (network.nativeContract) {
    const decimals = network.decimals ?? 18;
    const symbol   = getNativeTokenLabel(networkName);
    for (let i = 0; i < wallets.length; i++) {
      if (isCancelled(cancellationToken)) {
        pushCancelledWallets(results, wallets, i);
        break;
      }
      const w = wallets[i];
      if (onProgress) onProgress(`[${i + 1}/${wallets.length}] Sweeping Wallet ${w.walletIndex}...`);
      try {
        const signer = new ethers.Wallet(w.privateKey, provider);
        const token  = getNativeTokenContract(signer, networkName);
        const bal    = await wait(token.balanceOf(w.address));

        if (bal === 0n) {
          results.push({ walletIndex: w.walletIndex, address: w.address, status: 'skip', reason: 'no native token balance to sweep' });
          if (onProgress) onProgress(`⏭ Wallet ${w.walletIndex}: no native token balance to sweep`);
          continue;
        }

        // Tempo charges gas in its ERC-20 stablecoin. Sweeping 100% of the balance
        // reverts because there's nothing left to pay the gas fee.
        const gasOverrides = await wait(getGasOverrides(provider, gasSpeed, networkName));
        let gasLimit    = 65000n;
        try {
          gasLimit = await wait(token.transfer.estimateGas(destAddress, 1n, gasOverrides));
        } catch {}
        const gasPrice     = gasOverrides.maxFeePerGas || gasOverrides.gasPrice || 0n;
        const gasCostWei   = addGasBuffer(gasLimit * gasPrice);
        const gasCostUnits = convertGasWeiToNativeUnits(networkName, gasCostWei);
        const reserve      = gasCostUnits;
        const sendAmount   = bal > reserve ? bal - reserve : 0n;

        if (sendAmount === 0n) {
          results.push({ walletIndex: w.walletIndex, address: w.address, status: 'skip', reason: 'low gas or insufficient native token for gas' });
          if (onProgress) onProgress(`⏭ Wallet ${w.walletIndex}: low gas or insufficient native token for gas`);
          continue;
        }

        if (isCancelled(cancellationToken)) {
          pushCancelledWallets(results, wallets, i);
          break;
        }
        const fmt = ethers.formatUnits(sendAmount, decimals);
        if (dryRunEnabled) {
          if (onProgress) {
            onProgress(
              `🧪 Dry run planned native sweep for Wallet ${w.walletIndex}\n` +
              `• From: ${w.address}\n` +
              `• To: ${destAddress}\n` +
              `• Amount: ${fmt} ${symbol}\n` +
              `• Estimated gas: ~${ethers.formatUnits(gasCostUnits, decimals)} ${symbol}`
            );
          }
          results.push({
            walletIndex: w.walletIndex,
            address: w.address,
            status: 'dry-run',
            amount: fmt,
            symbol,
            plan: {
              action: 'native sweep',
              from: w.address,
              to: destAddress,
              amount: fmt,
              symbol,
              estimatedGas: ethers.formatUnits(gasCostUnits, decimals),
            },
          });
          cancellationToken?.recordCompleted?.();
        } else {
          const tx = await wait(token.transfer(destAddress, sendAmount, { ...gasOverrides, gasLimit }));
          await wait(tx.wait());
          const { url, text: linkText } = getExplorerTxLink(network, tx.hash);
          results.push({ walletIndex: w.walletIndex, address: w.address, status: 'ok', amount: fmt, symbol, hash: tx.hash, url });
          cancellationToken?.recordCompleted?.();
          if (onProgress) onProgress(`✅ Wallet ${w.walletIndex}: ${fmt} ${symbol}\n${linkText}`);
        }
      } catch (e) {
        if (e?.operationCancelled) {
          pushCancelledWallets(results, wallets, i);
          break;
        }
        const error = normalizeErrorMessage(e);
        results.push({ walletIndex: w.walletIndex, address: w.address, status: 'fail', error, rawError: e.message });
        if (onProgress) onProgress(`❌ Wallet ${w.walletIndex}: ${error}`);
      }
      if (i < wallets.length - 1) await sleepUnlessCancelled(WALLET_DELAY_MS, cancellationToken);
    }
    return results;
  }

  for (let i = 0; i < wallets.length; i++) {
    if (isCancelled(cancellationToken)) {
      pushCancelledWallets(results, wallets, i);
      break;
    }
    const w = wallets[i];
    if (onProgress) onProgress(`[${i + 1}/${wallets.length}] Sweeping Wallet ${w.walletIndex}...`);
    try {
      const signer       = new ethers.Wallet(w.privateKey, provider);
      const bal          = await wait(getNativeBalance(provider, networkName, w.address));
      const gasOverrides = await wait(getGasOverrides(provider, gasSpeed, networkName));
      const gasPrice     = gasOverrides.maxFeePerGas || gasOverrides.gasPrice || 0n;

      // Estimate actual gas units with a tiny value to avoid balance-related failures
      // (on L2s like Arbitrum the real gas units can exceed 21000 due to L1 data fees)
      let gasUnits = GAS_UNITS.native;
      try {
        gasUnits = await wait(provider.estimateGas({ from: w.address, to: destAddress, value: 1n }));
      } catch {
        // keep the default
      }

      // Apply a 30% buffer to cover L1 data fees on Optimism/Arbitrum and other L2s.
      // The L1 data fee is charged by the sequencer on top of gasLimit * gasPrice and
      // is NOT included in estimateGas, so without a buffer the sweep overshoots the balance.
      const gasCost    = addGasBuffer(gasUnits * gasPrice);
      const sendAmount = bal - gasCost;

      if (sendAmount <= 0n) {
        results.push({ walletIndex: w.walletIndex, address: w.address, status: 'skip', reason: 'low gas or insufficient native token for gas' });
        if (onProgress) onProgress(`⏭ Wallet ${w.walletIndex}: low gas or insufficient native token for gas`);
        continue;
      }

      if (isCancelled(cancellationToken)) {
        pushCancelledWallets(results, wallets, i);
        break;
      }
      const amountText = ethers.formatUnits(sendAmount, decimals);
      if (dryRunEnabled) {
        if (onProgress) {
          onProgress(
            `🧪 Dry run planned native sweep for Wallet ${w.walletIndex}\n` +
            `• From: ${w.address}\n` +
            `• To: ${destAddress}\n` +
            `• Amount: ${amountText} ${getNativeTokenLabel(networkName)}\n` +
            `• Estimated gas: ~${ethers.formatUnits(gasCost, decimals)} ${getNativeTokenLabel(networkName)}`
          );
        }
        results.push({
          walletIndex: w.walletIndex,
          address: w.address,
          status: 'dry-run',
          amount: amountText,
          symbol: getNativeTokenLabel(networkName),
          plan: {
            action: 'native sweep',
            from: w.address,
            to: destAddress,
            amount: amountText,
            symbol: getNativeTokenLabel(networkName),
            estimatedGas: ethers.formatUnits(gasCost, decimals),
          },
        });
        cancellationToken?.recordCompleted?.();
      } else {
        const tx = await wait(signer.sendTransaction({ to: destAddress, value: sendAmount, gasLimit: gasUnits, ...gasOverrides }));
        await wait(tx.wait());
        const { url, text: linkText } = getExplorerTxLink(network, tx.hash);
        results.push({
            walletIndex: w.walletIndex, address: w.address, status: 'ok',
            amount: amountText, symbol: getNativeTokenLabel(networkName), hash: tx.hash, url,
          });
        cancellationToken?.recordCompleted?.();
        if (onProgress) onProgress(`✅ Wallet ${w.walletIndex}: ${amountText} ${getNativeTokenLabel(networkName)}\n${linkText}`);
      }
    } catch (e) {
      if (e?.operationCancelled) {
        pushCancelledWallets(results, wallets, i);
        break;
      }
      const error = normalizeErrorMessage(e);
      results.push({ walletIndex: w.walletIndex, address: w.address, status: 'fail', error, rawError: e.message });
      if (onProgress) onProgress(`❌ Wallet ${w.walletIndex}: ${error}`);
    }
    if (i < wallets.length - 1) await sleepUnlessCancelled(WALLET_DELAY_MS, cancellationToken);
  }

  return results;
}

/**
 * Sweep ERC-20 tokens from wallets → destination.
 * contractAddresses: array of token contract addresses to sweep.
 */
async function sweepERC20({ networkName, contractAddresses, wallets, destAddress, gasSpeed, onProgress, cancellationToken, provider: injectedProvider = null, dryRun = isDryRunMode(), simulationOverrideAccepted = false, simulationOverrideAllowed = false, debugTokenTransfers = isDebugTokenTransfersEnabled() }) {
  const network  = resolveNetwork(networkName);
  const provider = injectedProvider || makeProvider(networkName, 'write');
  registerProviderCancellation(provider, cancellationToken);
  const wait = (promise) => awaitUnlessCancelled(promise, cancellationToken);
  const results  = [];
  const dryRunEnabled = Boolean(dryRun);

  for (const contractAddress of contractAddresses) {
    if (isCancelled(cancellationToken)) break;
    const info = await wait(inspectErc20Token({ provider, tokenAddress: contractAddress }));
    const symbol = info.symbol || 'TOKEN';
    const decimals = info.decimals;
    if (onProgress) {
      onProgress(
        `🪙 ERC-20 ready on ${network.name}\n` +
        `• Name: ${info.name || 'unknown'}\n` +
        `• Symbol: ${symbol}\n` +
        `• Decimals: ${decimals}`
      );
      if (info.warnings.length) {
        onProgress(`⚠️ Token warnings: ${info.warnings.join('; ')}`);
      }
    }

    for (let i = 0; i < wallets.length; i++) {
      if (isCancelled(cancellationToken)) {
        pushCancelledWallets(results, wallets, i, { symbol });
        return results;
      }
      const w = wallets[i];
      try {
        const signer = new ethers.Wallet(w.privateKey, provider);
        const token  = new ethers.Contract(contractAddress, ERC20_ABI, signer);
        const bal    = await wait(token.balanceOf(w.address));
        if (bal === 0n) {
          results.push({
            walletIndex: w.walletIndex,
            address: w.address,
            status: 'skip',
            symbol,
            reason: 'no token balance to sweep',
          });
          if (onProgress) onProgress(`⏭ Wallet ${w.walletIndex}: no token balance to sweep`);
          continue;
        }

        if (onProgress) onProgress(`Sweeping ${symbol} from Wallet ${w.walletIndex}...`);
        const gasOverrides = await wait(getGasOverrides(provider, gasSpeed, networkName));
        if (isCancelled(cancellationToken)) {
          pushCancelledWallets(results, wallets, i, { symbol });
          return results;
        }
        const preflight = await wait(preflightErc20Transfer({
          provider,
          sourceSigner: signer,
          sourceWalletId: w.walletIndex,
          sourceWalletAddress: w.address,
          tokenAddress: contractAddress,
          destinationAddress: destAddress,
          amount: bal,
          networkName,
          gasOverrides,
          simulationOverrideAllowed: simulationOverrideAllowed || simulationOverrideAccepted,
        }));
        const amountText = ethers.formatUnits(bal, decimals);
        if (preflight.status === 'skip') {
          results.push({
            walletIndex: w.walletIndex,
            address: w.address,
            status: 'skip',
            symbol,
            reason: preflight.reason,
            diagnostics: preflight.diagnostics,
          });
          if (onProgress) onProgress(`⏭ Wallet ${w.walletIndex}: ${preflight.reason}`);
          continue;
        }

        if (dryRunEnabled && preflight.ok) {
          if (onProgress) {
            onProgress(
              `🧪 Dry run planned ERC-20 sweep for Wallet ${w.walletIndex}\n` +
              `${formatTransferDiagnostics(preflight.diagnostics)}\n` +
              `• Planned amount: ${amountText} ${symbol}`
            );
            if (preflight.simulationNotice) {
              onProgress(`ℹ️ Wallet ${w.walletIndex}: ${preflight.simulationNotice}`);
            }
          }
          results.push({
            walletIndex: w.walletIndex,
            address: w.address,
            status: 'dry-run',
            amount: amountText,
            symbol,
            notice: preflight.simulationNotice || null,
            plan: {
              action: 'ERC-20 sweep',
              from: w.address,
              to: destAddress,
              amount: amountText,
              symbol,
              estimatedGas: preflight.diagnostics?.estimatedGasCostFormatted || 'simulated',
            },
          });
          cancellationToken?.recordCompleted?.();
        } else {
        if (!preflight.ok && !(preflight.canOverride && simulationOverrideAccepted)) {
          const debugDetails = debugTokenTransfers ? (preflight.debugText || formatTransferDebugDetails(preflight)) : null;
          results.push({
            walletIndex: w.walletIndex,
            address: w.address,
            status: 'fail',
            symbol,
            error: preflight.reason,
            rawError: preflight.simulation?.staticCallError || preflight.reason,
            diagnostics: preflight.diagnostics,
            debug: debugDetails,
            simulation: preflight.simulation,
          });
          if (onProgress) {
            onProgress(`❌ Wallet ${w.walletIndex}: ${preflight.reason}`);
            if (preflight.diagnosticText) onProgress(preflight.diagnosticText);
            if (debugDetails) onProgress(debugDetails);
          }
          continue;
        }
          if (!preflight.ok && preflight.canOverride && simulationOverrideAccepted && onProgress) {
            onProgress(`⚠️ Wallet ${w.walletIndex}: simulation override accepted; attempting live transfer.`);
          }
          if (preflight.ok || (preflight.canOverride && simulationOverrideAccepted)) {
            const tx  = await wait(token.transfer(destAddress, bal, gasOverrides));
            await wait(tx.wait());
            const { url, text: linkText } = getExplorerTxLink(network, tx.hash);
            results.push({
              walletIndex: w.walletIndex, address: w.address, status: 'ok',
              amount: amountText, symbol, hash: tx.hash, url,
              notice: preflight.simulationNotice || null,
            });
            cancellationToken?.recordCompleted?.();
            if (onProgress) {
              onProgress(`✅ Wallet ${w.walletIndex}: ${amountText} ${symbol}\n${linkText}`);
              if (preflight.simulationNotice) onProgress(`ℹ️ Wallet ${w.walletIndex}: ${preflight.simulationNotice}`);
            }
          }
        }
      } catch (e) {
        if (e?.operationCancelled) {
          pushCancelledWallets(results, wallets, i, { symbol });
          return results;
        }
        const error = normalizeErrorMessage(e);
        results.push({ walletIndex: w.walletIndex, address: w.address, status: 'fail', symbol, error, rawError: e.message });
        if (onProgress) onProgress(`❌ Wallet ${w.walletIndex} (${symbol}): ${error}`);
      }
    }
  }

  return results;
}

/**
 * Sweep ERC-721 NFTs from wallets → destination.
 * contractAddresses: array of NFT contract addresses.
 */
async function sweepNFTs({ networkName, contractAddresses, wallets, destAddress, gasSpeed, onProgress, cancellationToken, provider: injectedProvider = null, dryRun = isDryRunMode() }) {
  const network  = resolveNetwork(networkName);
  const provider = injectedProvider || makeProvider(networkName, 'write');
  registerProviderCancellation(provider, cancellationToken);
  const wait = (promise) => awaitUnlessCancelled(promise, cancellationToken);
  const results  = [];
  const dryRunEnabled = Boolean(dryRun);

  for (const contractAddress of contractAddresses) {
    if (isCancelled(cancellationToken)) break;
    let collectionName = contractAddress.slice(0, 8);
    try {
      const info = new ethers.Contract(contractAddress, ['function name() view returns (string)'], provider);
      collectionName = await wait(info.name());
    } catch {}

    // Check burn-on-transfer risk once per contract, not once per wallet
    let burnRiskCheck = null;
    try {
      await wait(assertNoVerifiedBurnOnTransfer(provider, contractAddress));
    } catch (e) {
      if (e?.operationCancelled) throw e;
      burnRiskCheck = e;
    }
    if (burnRiskCheck) {
      const burnRisk = isBurnOnTransferRisk(burnRiskCheck);
      const error = burnRisk ? BURN_ON_TRANSFER_SKIP_REASON : normalizeErrorMessage(burnRiskCheck);
      for (const w of wallets) {
        results.push({
          walletIndex: w.walletIndex,
          address: w.address,
          status: burnRisk ? 'skip' : 'fail',
          collection: collectionName,
          reason: burnRisk ? error : undefined,
          error: burnRisk ? undefined : error,
          burnRisk: burnRisk ? true : undefined,
        });
        if (onProgress) onProgress(`  ${burnRisk ? '🛡' : '❌'} Wallet ${w.walletIndex}: ${burnRisk ? 'Blocked for safety' : error}`);
      }
      continue;
    }

    for (let i = 0; i < wallets.length; i++) {
      if (isCancelled(cancellationToken)) {
        pushCancelledWallets(results, wallets, i, { collection: collectionName });
        break;
      }
      const w = wallets[i];
      if (onProgress) onProgress(`[${i + 1}/${wallets.length}] Checking Wallet ${w.walletIndex}...`);
      try {
        const signer   = new ethers.Wallet(w.privateKey, provider);
        const contract = new ethers.Contract(contractAddress, ERC721_ABI, signer);
        let normalizedDest;
        try {
          ({ normalizedDest } = assertSafeNftDestination({
            contractAddress,
            fromAddress: w.address,
            destAddress,
          }));
        } catch (e) {
          const error = normalizeErrorMessage(e);
          results.push({
            walletIndex: w.walletIndex,
            address: w.address,
            status: 'fail',
            collection: collectionName,
            error,
          });
          if (onProgress) onProgress(`  ❌ Wallet ${w.walletIndex}: ${error}`);
          continue;
        }
        const bal      = await wait(contract.balanceOf(w.address));
        if (bal === 0n) {
          results.push({ walletIndex: w.walletIndex, address: w.address, status: 'skip', collection: collectionName, reason: 'NFT not in wallet' });
          if (onProgress) onProgress(`  ⏭ Wallet ${w.walletIndex}: NFT not in wallet`);
          continue;
        }

        if (onProgress) onProgress(`  🔍 Wallet ${w.walletIndex}: ${bal} NFT(s) — getting token IDs...`);

        // Get token IDs
        // Priority: Alchemy (fastest) -> parallel enumerable -> Transfer event scan
        const tokenIds = [];
        let resolved = false;

        // 1. Try Alchemy NFT API first (fastest, handles non-enumerable contracts too)
        if (!resolved) {
          try {
            const alchemyIds = await wait(getTokenIdsViaAlchemy(networkName, contractAddress, w.address));
            if (alchemyIds && alchemyIds.length > 0) {
              tokenIds.push(...alchemyIds);
              resolved = true;
              if (onProgress) onProgress(`  Alchemy API found ${alchemyIds.length} token ID(s)`);
            }
          } catch (e) {
            if (e?.operationCancelled) throw e;
          }
        }

        // 2. Try ERC721Enumerable - fetch all indices in parallel (much faster than sequential)
        if (!resolved) {
          try {
            const indices = Array.from({ length: Number(bal) }, (_, i) => BigInt(i));
            const enumResults = await Promise.allSettled(
              indices.map(i => wait(contract.tokenOfOwnerByIndex(w.address, i)))
            );
            const fulfilled = enumResults.filter(r => r.status === 'fulfilled');
            if (fulfilled.length > 0) {
              tokenIds.push(...fulfilled.map(r => r.value.toString()));
              resolved = true;
            }
          } catch (e) {
            if (e?.operationCancelled) throw e;
          }
        }

        // 3. Fall back to Transfer event scan
        if (!resolved) {
          const filter = contract.filters.Transfer(null, w.address);
          let events = [];
          try {
            const currentBlock = await wait(provider.getBlockNumber());
            events = await wait(contract.queryFilter(filter, 1, currentBlock));
          } catch (e) {
            if (e?.operationCancelled) throw e;
            try {
              events = await wait(contract.queryFilter(filter, -200000).catch(() => []));
            } catch (fallbackError) {
              if (fallbackError?.operationCancelled) throw fallbackError;
            }
          }
          const candidates = [...new Set(events.map(e => e.args?.tokenId?.toString()).filter(Boolean))];
          for (const id of candidates) {
            try {
              const owner = await wait(contract.ownerOf(id));
              if (owner.toLowerCase() === w.address.toLowerCase()) tokenIds.push(id);
            } catch (e) {
              if (e?.operationCancelled) throw e;
            }
          }
          if (tokenIds.length > 0) resolved = true;
        }

        if (tokenIds.length === 0) {
          const error = 'could not resolve NFT token IDs';
          results.push({ walletIndex: w.walletIndex, address: w.address, status: 'fail', collection: collectionName, error });
          if (onProgress) onProgress(`  ❌ Wallet ${w.walletIndex}: ${error}`);
          continue;
        }

        if (tokenIds.length > 1) {
          if (isCancelled(cancellationToken)) {
            pushCancelledTokens(results, w, tokenIds, 0, { collection: collectionName });
            continue;
          }
          const batchAvailability = await wait(getOpenSeaBatchAvailability({
            provider,
            contractAddress,
            ownerAddress: w.address,
          }));

          if (batchAvailability.available) {
            if (onProgress) onProgress(`  🚚 Wallet ${w.walletIndex}: batching ${tokenIds.length} ERC-721 NFTs...`);
            try {
              const gasOverrides = await wait(getGasOverrides(provider, gasSpeed, networkName));
              if (isCancelled(cancellationToken)) {
                pushCancelledTokens(results, w, tokenIds, 0, { collection: collectionName });
                continue;
              }
              if (dryRunEnabled) {
                if (onProgress) {
                  onProgress(
                    `🧪 Dry run planned ERC-721 batch sweep for Wallet ${w.walletIndex}\n` +
                    `• From: ${w.address}\n` +
                    `• To: ${normalizedDest}\n` +
                    `• Token IDs: ${tokenIds.slice(0, 10).join(', ')}${tokenIds.length > 10 ? ` ... +${tokenIds.length - 10}` : ''}`
                  );
                }
                for (const tokenId of tokenIds) {
                  results.push({
                    walletIndex: w.walletIndex,
                    address: w.address,
                    status: 'dry-run',
                    tokenId,
                    collection: collectionName,
                    plan: {
                      action: 'ERC-721 batch sweep',
                      from: w.address,
                      to: normalizedDest,
                      amount: `#${tokenId}`,
                      symbol: collectionName,
                      estimatedGas: 'batch simulation',
                    },
                  });
                }
                cancellationToken?.recordCompleted?.(tokenIds.length);
                continue;
              }
              const tx = await wait(batchTransferERC721ViaOpenSea({
                signer,
                contractAddress,
                tokenIds,
                destAddress: normalizedDest,
                gasOverrides,
                validateERC721Receiver: true,
              }));
              const receipt = await wait(tx.wait());
              if (receipt && receipt.status === 0) throw new Error('Transaction reverted on-chain');
              for (const tokenId of tokenIds) {
                await wait(verifyERC721Owner(
                  contract,
                  tokenId,
                  normalizedDest,
                  'post-transfer batch verification failed: NFT did not arrive at the destination wallet'
                ));
              }
              const { url, text: linkText } = getExplorerTxLink(network, tx.hash);
              for (const tokenId of tokenIds) {
                results.push({ walletIndex: w.walletIndex, address: w.address, status: 'ok', tokenId, collection: collectionName, hash: tx.hash, url });
              }
              cancellationToken?.recordCompleted?.(tokenIds.length);
              if (onProgress) onProgress(`  ✅ Wallet ${w.walletIndex}: ERC-721 batch sent\n  ${linkText}`);
              continue;
            } catch (e) {
              if (e?.operationCancelled) throw e;
              if (onProgress) onProgress(`  ⚠️ Wallet ${w.walletIndex}: ERC-721 batch failed, falling back to direct owner transfers: ${normalizeErrorMessage(e)}`);
            }
          } else if (onProgress) {
            onProgress(`  ℹ️ Wallet ${w.walletIndex}: ERC-721 batch unavailable, falling back to direct owner transfers (${batchAvailability.reason})`);
          }
        }

        const directGasOverrides = await wait(getGasOverrides(provider, gasSpeed, networkName));
        for (let tokenIndex = 0; tokenIndex < tokenIds.length; tokenIndex++) {
          const tokenId = tokenIds[tokenIndex];
          if (isCancelled(cancellationToken)) {
            pushCancelledTokens(results, w, tokenIds, tokenIndex, { collection: collectionName });
            break;
          }
          const tokenPosition = tokenIndex + 1;
          const shouldReportProgress = tokenIndex === 0 ||
            tokenPosition === tokenIds.length ||
            tokenPosition % NFT_PROGRESS_INTERVAL === 0;
          if (onProgress && shouldReportProgress) {
            onProgress(`  Wallet ${w.walletIndex}: sending ${tokenPosition}/${tokenIds.length} NFT(s)...`);
          }
          let owner;
          try {
            owner = await wait(contract.ownerOf(tokenId));
            if (owner.toLowerCase() !== w.address.toLowerCase()) {
              const reason = 'NFT not in wallet';
              results.push({ walletIndex: w.walletIndex, address: w.address, status: 'skip', tokenId, collection: collectionName, reason });
              if (onProgress) onProgress(`  ⏭ Wallet ${w.walletIndex} #${tokenId}: ${reason}`);
              continue;
            }
          } catch (e) {
            if (e?.operationCancelled) throw e;
            const error = normalizeErrorMessage(e);
            results.push({ walletIndex: w.walletIndex, address: w.address, status: 'fail', tokenId, collection: collectionName, error, rawError: e.message });
            if (onProgress) onProgress(`  ❌ Wallet ${w.walletIndex} #${tokenId}: ${error}`);
            continue;
          }

          try {
            const transferResult = await wait(sendSingleNFTWithVerification({
              signer,
              contractAddress,
              nftType: 'ERC721',
              fromAddress: w.address,
              destAddress: normalizedDest,
              tokenId,
              gasOverrides: directGasOverrides,
              transferContext,
              precheckedOwner: owner,
              cancellationToken,
              dryRun: dryRunEnabled,
            }));
            if (dryRunEnabled) {
              results.push({
                walletIndex: w.walletIndex,
                address: w.address,
                status: 'dry-run',
                tokenId,
                collection: collectionName,
                plan: {
                  action: 'ERC-721 transfer',
                  from: w.address,
                  to: normalizedDest,
                  amount: `#${tokenId}`,
                  symbol: collectionName,
                  estimatedGas: transferResult?.plannedAction?.estimatedGas || 'simulated',
                },
              });
              cancellationToken?.recordCompleted?.();
              if (onProgress && tokenIds.length === 1) onProgress(`  🧪 Planned #${tokenId} transfer`);
            } else {
              const { url, text: linkText } = getExplorerTxLink(network, tx.hash);
              results.push({ walletIndex: w.walletIndex, address: w.address, status: 'ok', tokenId, collection: collectionName, hash: tx.hash, url });
              cancellationToken?.recordCompleted?.();
              if (onProgress && tokenIds.length === 1) onProgress(`  ✅ #${tokenId} sent\n  ${linkText}`);
            }
          } catch (e) {
            if (e?.operationCancelled) {
              results.push({ walletIndex: w.walletIndex, address: w.address, status: 'skip', tokenId, collection: collectionName, reason: CANCELLED_REASON });
              pushCancelledTokens(results, w, tokenIds, tokenIndex + 1, { collection: collectionName });
              break;
            }
            const error = normalizeErrorMessage(e);
            results.push({ walletIndex: w.walletIndex, address: w.address, status: 'fail', tokenId, collection: collectionName, error, rawError: e.rawError || e.message, diagnostic: e.diagnostic || null });
            if (onProgress) onProgress(`  ❌ Wallet ${w.walletIndex} #${tokenId}: ${error}`);
          }
        }
      } catch (e) {
        if (e?.operationCancelled) {
          pushCancelledWallets(results, wallets, i, { collection: collectionName });
          break;
        }
        const error = normalizeErrorMessage(e);
        results.push({ walletIndex: w.walletIndex, address: w.address, status: 'fail', collection: collectionName, error, rawError: e.message });
        if (onProgress) onProgress(`  ❌ Wallet ${w.walletIndex}: ${error}`);
      }
      if (i < wallets.length - 1) await sleepUnlessCancelled(WALLET_DELAY_MS, cancellationToken);
    }
  }

  return results;
}

module.exports = { checkGasHealth, topUpGas, sweepNative, sweepERC20, sweepNFTs };
