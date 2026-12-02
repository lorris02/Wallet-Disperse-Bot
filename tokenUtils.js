const { ethers } = require('ethers');
const { normalizeErrorMessage } = require('./resultUtils');
const { resolveNetwork, getNativeTokenLabel, getNativeBalance, convertGasWeiToNativeUnits } = require('./networks');

const ERC20_ABI = [
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
  'function transfer(address to, uint256 amount) returns (bool)',
];

const TRANSFER_METHOD = 'transfer(address,uint256)';
const DEFAULT_ERC20_TRANSFER_GAS = 65000n;
const GAS_BUFFER_NUMERATOR = 13n;
const GAS_BUFFER_DENOMINATOR = 10n;
const EMPTY_SIMULATION_MESSAGE = 'Transfer simulation failed with no revert reason. Possible token restriction, wrong signer, insufficient gas, or RPC simulation issue.';

function serializeDebugValue(value) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return `[${value.map(serializeDebugValue).join(', ')}]`;
  if (value?.toString && value.toString !== Object.prototype.toString) {
    const text = value.toString();
    if (text && text !== '[object Object]') return text;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function buildStepOutcome({ ok, value = null, error = null, revertData = null, decodedReason = null }) {
  return {
    ok: Boolean(ok),
    value: value == null ? null : serializeDebugValue(value),
    error: error ? normalizeErrorMessage(error) : null,
    revertData: revertData || null,
    decodedReason: decodedReason || null,
  };
}

function decodeTransferReturn(rawValue, iface) {
  if (rawValue === null || rawValue === undefined) {
    return { ok: false, value: null, error: 'empty return value' };
  }
  try {
    const decoded = iface.decodeFunctionResult('transfer', rawValue);
    const value = decoded?.[0];
    return {
      ok: value === true,
      value: value === undefined ? null : serializeDebugValue(value),
      error: value === false ? 'transfer() returned false' : null,
    };
  } catch (error) {
    const raw = String(rawValue).toLowerCase();
    if (raw === '0x') {
      return { ok: false, value: '0x', error: 'empty return value' };
    }
    if (/^0x0*1$/.test(raw)) {
      return { ok: true, value: 'true', error: null };
    }
    if (/^0x0+$/.test(raw)) {
      return { ok: false, value: rawValue, error: 'transfer() returned false' };
    }
    return {
      ok: false,
      value: serializeDebugValue(rawValue),
      error: normalizeErrorMessage(error),
    };
  }
}

function evaluateErc20TransferSimulation({
  staticCall,
  estimateGas,
  providerCall,
  decodedRevertReason = null,
}) {
  const isMissingRevertMessage = (value) => /missing revert data/i.test(String(value || ''));
  const staticCallFailedWithMissingData = !staticCall?.ok && /missing revert data/i.test(String(staticCall?.error || ''));
  const providerCallSucceeded = Boolean(providerCall?.ok);
  const estimateGasSucceeded = Boolean(estimateGas?.ok);
  const providerCallReturnedFalse = providerCall?.decodedValue === false || providerCall?.error === 'transfer() returned false';
  const decodedFailure = Boolean(decodedRevertReason);

  if (decodedFailure) {
    return {
      ok: false,
      reason: decodedRevertReason,
      notice: null,
      canOverride: false,
    };
  }

  if (!estimateGasSucceeded) {
    return {
      ok: false,
      reason: isMissingRevertMessage(estimateGas?.error) ? EMPTY_SIMULATION_MESSAGE : (estimateGas?.error || EMPTY_SIMULATION_MESSAGE),
      notice: null,
      canOverride: false,
    };
  }

  if (!providerCallSucceeded) {
    return {
      ok: false,
      reason: isMissingRevertMessage(providerCall?.error) ? EMPTY_SIMULATION_MESSAGE : (providerCall?.error || EMPTY_SIMULATION_MESSAGE),
      notice: null,
      canOverride: false,
    };
  }

  if (providerCallReturnedFalse) {
    return {
      ok: false,
      reason: 'transfer() returned false',
      notice: null,
      canOverride: false,
    };
  }

  return {
    ok: true,
    reason: null,
    notice: staticCallFailedWithMissingData
      ? 'staticCall failed, but estimateGas + provider.call passed; proceeding.'
      : null,
    canOverride: false,
  };
}

function normalizeTokenAddress(tokenAddress) {
  if (!ethers.isAddress(tokenAddress)) {
    throw new Error(`Invalid token contract address: ${tokenAddress}`);
  }
  return ethers.getAddress(tokenAddress);
}

function normalizeAddress(address, label) {
  if (!ethers.isAddress(address)) {
    throw new Error(`Invalid ${label}: ${address}`);
  }
  return ethers.getAddress(address);
}

function addGasBuffer(amount) {
  return (amount * GAS_BUFFER_NUMERATOR + GAS_BUFFER_DENOMINATOR - 1n) / GAS_BUFFER_DENOMINATOR;
}

function extractRevertData(errorLike) {
  const candidates = [
    errorLike?.data,
    errorLike?.error?.data,
    errorLike?.info?.error?.data,
    errorLike?.info?.data,
    errorLike?.receipt?.revertData,
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.startsWith('0x')) return candidate;
    if (typeof candidate === 'object' && candidate?.data && String(candidate.data).startsWith('0x')) return candidate.data;
  }
  return null;
}

function decodeRevertData(revertData, iface) {
  if (!revertData || revertData === '0x') return null;
  const data = String(revertData);
  const selector = data.slice(0, 10).toLowerCase();
  try {
    if (selector === '0x08c379a0') {
      const reason = ethers.AbiCoder.defaultAbiCoder().decode(['string'], `0x${data.slice(10)}`)[0];
      return `execution reverted: ${reason}`;
    }
    if (selector === '0x4e487b71') {
      const code = ethers.AbiCoder.defaultAbiCoder().decode(['uint256'], `0x${data.slice(10)}`)[0];
      return `panic code ${code.toString()}`;
    }
    if (iface) {
      const parsed = iface.parseError(data);
      if (parsed) {
        const args = parsed.args && parsed.args.length
          ? `(${parsed.args.map((arg) => {
            if (typeof arg === 'bigint') return arg.toString();
            if (arg?.toString) return arg.toString();
            return String(arg);
          }).join(', ')})`
          : '';
        return `${parsed.name}${args}`;
      }
    }
  } catch {}
  return null;
}

async function readErc20Metadata(provider, tokenAddress) {
  const normalizedAddress = normalizeTokenAddress(tokenAddress);
  const code = await provider.getCode(normalizedAddress);
  if (!code || code === '0x') {
    throw new Error('Token contract has no bytecode');
  }

  const contract = new ethers.Contract(normalizedAddress, ERC20_ABI, provider);
  const warnings = [];

  let name = null;
  let symbol = null;
  let decimals = null;
  let totalSupply = null;

  try {
    name = await contract.name();
  } catch (error) {
    warnings.push(`name() unavailable: ${normalizeErrorMessage(error)}`);
  }

  try {
    symbol = await contract.symbol();
  } catch (error) {
    warnings.push(`symbol() unavailable: ${normalizeErrorMessage(error)}`);
  }

  try {
    decimals = Number(await contract.decimals());
  } catch (error) {
    throw new Error(`Token decimals() unavailable: ${normalizeErrorMessage(error)}`);
  }

  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
    throw new Error('Token decimals() returned an invalid value');
  }

  try {
    totalSupply = await contract.totalSupply();
  } catch (error) {
    warnings.push(`totalSupply() unavailable: ${normalizeErrorMessage(error)}`);
  }

  return {
    tokenAddress: normalizedAddress,
    contract,
    name,
    symbol,
    decimals,
    totalSupply,
    warnings,
  };
}

async function inspectErc20Token({
  provider,
  tokenAddress,
  sourceAddress = null,
  destinationAddresses = [],
}) {
  const metadata = await readErc20Metadata(provider, tokenAddress);
  const balances = {};
  const addresses = [...new Set([sourceAddress, ...destinationAddresses].filter(Boolean))];

  for (const address of addresses) {
    balances[ethers.getAddress(address)] = await metadata.contract.balanceOf(address);
  }

  return {
    ...metadata,
    sourceBalance: sourceAddress ? balances[ethers.getAddress(sourceAddress)] || 0n : null,
    destinationBalances: destinationAddresses.reduce((acc, address) => {
      acc[ethers.getAddress(address)] = balances[ethers.getAddress(address)] || 0n;
      return acc;
    }, {}),
    isErc20Style: true,
  };
}

function buildTransferDiagnostics({
  network,
  metadata,
  sourceWalletId = null,
  sourceWalletAddress,
  sourceSignerAddress,
  destinationAddress,
  amount,
  sourceTokenBalance,
  destinationTokenBalance,
  sourceNativeBalance,
  estimatedGasUnits,
  estimatedGasCostWei,
  signerMatchesSource,
  method = TRANSFER_METHOD,
  transferCalldataSelector = null,
  error = null,
  simulationReason = null,
}) {
  const decimals = metadata.decimals;
  const gasTokenLabel = network ? getNativeTokenLabel(network) : 'native token';
  return {
    networkName: network?.name || null,
    chainId: network?.chainId ?? null,
    tokenAddress: metadata.tokenAddress,
    tokenName: metadata.name || null,
    tokenSymbol: metadata.symbol || null,
    tokenDecimals: decimals,
    sourceWalletId,
    sourceWalletAddress,
    sourceSignerAddress,
    signerMatchesSource,
    destinationAddress,
    sourceTokenBalanceRaw: sourceTokenBalance,
    sourceTokenBalanceFormatted: ethers.formatUnits(sourceTokenBalance ?? 0n, decimals),
    destinationTokenBalanceRaw: destinationTokenBalance,
    destinationTokenBalanceFormatted: destinationTokenBalance != null ? ethers.formatUnits(destinationTokenBalance, decimals) : null,
    sourceNativeBalanceRaw: sourceNativeBalance,
    sourceNativeBalanceFormatted: network ? ethers.formatUnits(sourceNativeBalance ?? 0n, network.decimals ?? 18) : null,
    estimatedGasUnits: estimatedGasUnits ?? null,
    estimatedGasCostWei: estimatedGasCostWei ?? null,
    estimatedGasCostFormatted: network ? ethers.formatUnits(estimatedGasCostWei ?? 0n, network.decimals ?? 18) : null,
    gasTokenLabel,
    method,
    transferCalldataSelector,
    amountRaw: amount,
    amountFormatted: ethers.formatUnits(amount, decimals),
    warnings: metadata.warnings || [],
    error: error ? normalizeErrorMessage(error) : null,
    simulationReason,
  };
}

function formatTransferDiagnostics(diagnostics) {
  const lines = [];
  lines.push(`• Network: ${diagnostics.networkName || 'unknown'} (chainId ${diagnostics.chainId ?? 'unknown'})`);
  lines.push(`• Token contract: ${diagnostics.tokenAddress}`);
  lines.push(`• Token name/symbol/decimals: ${diagnostics.tokenName || 'unknown'} / ${diagnostics.tokenSymbol || 'unknown'} / ${diagnostics.tokenDecimals}`);
  lines.push(`• Source wallet ID: ${diagnostics.sourceWalletId ?? 'n/a'}`);
  lines.push(`• Source wallet address: ${diagnostics.sourceWalletAddress || 'n/a'}`);
  lines.push(`• Destination address: ${diagnostics.destinationAddress}`);
  lines.push(`• Source token balance raw: ${String(diagnostics.sourceTokenBalanceRaw ?? 0n)}`);
  lines.push(`• Source token balance formatted: ${diagnostics.sourceTokenBalanceFormatted} ${diagnostics.tokenSymbol || 'TOKEN'}`);
  if (diagnostics.destinationTokenBalanceFormatted != null) {
    lines.push(`• Destination token balance formatted: ${diagnostics.destinationTokenBalanceFormatted} ${diagnostics.tokenSymbol || 'TOKEN'}`);
  }
  lines.push(`• Source native ETH gas balance: ${diagnostics.sourceNativeBalanceFormatted} ${diagnostics.gasTokenLabel || 'ETH'}`);
  lines.push(`• Estimated gas for ERC20 transfer: ${diagnostics.estimatedGasUnits != null ? diagnostics.estimatedGasUnits.toString() : 'unknown'} gas units`);
  lines.push(`• Gas cost estimate: ${diagnostics.estimatedGasCostFormatted} ${diagnostics.gasTokenLabel || 'ETH'}`);
  lines.push(`• Signer address: ${diagnostics.sourceSignerAddress || 'n/a'}`);
  lines.push(`• Signer equals source wallet: ${diagnostics.signerMatchesSource ? 'true' : 'false'}`);
  lines.push(`• Exact method: ${diagnostics.method}`);
  if (diagnostics.transferCalldataSelector) {
    lines.push(`• Transfer calldata selector: ${diagnostics.transferCalldataSelector}`);
  }
  lines.push(`• Exact amount: ${diagnostics.amountFormatted} ${diagnostics.tokenSymbol || 'TOKEN'}`);
  return lines.join('\n');
}

function formatTransferDebugDetails(preflight) {
  const diagnostics = preflight?.diagnostics || {};
  const simulation = preflight?.simulation || {};
  const lines = [];

  lines.push('ERC-20 transfer debug details:');
  lines.push(`• wallet ID: ${diagnostics.sourceWalletId ?? 'n/a'}`);
  lines.push(`• source wallet address: ${diagnostics.sourceWalletAddress || 'n/a'}`);
  lines.push(`• signer address: ${diagnostics.sourceSignerAddress || 'n/a'}`);
  lines.push(`• signerEqualsSource: ${diagnostics.signerMatchesSource ? 'true' : 'false'}`);
  lines.push(`• destination address: ${diagnostics.destinationAddress || 'n/a'}`);
  lines.push(`• token contract address: ${diagnostics.tokenAddress || 'n/a'}`);
  lines.push(`• token name/symbol/decimals: ${diagnostics.tokenName || 'unknown'} / ${diagnostics.tokenSymbol || 'unknown'} / ${diagnostics.tokenDecimals ?? 'unknown'}`);
  lines.push(`• raw token balance: ${String(diagnostics.sourceTokenBalanceRaw ?? 0n)}`);
  lines.push(`• formatted token balance: ${diagnostics.sourceTokenBalanceFormatted || '0'}`);
  lines.push(`• Base ETH gas balance: ${diagnostics.sourceNativeBalanceFormatted || '0'}`);
  lines.push(`• estimated gas for transfer: ${diagnostics.estimatedGasUnits != null ? diagnostics.estimatedGasUnits.toString() : 'unknown'}`);
  lines.push(`• estimated gas cost in ETH: ${diagnostics.estimatedGasCostFormatted || 'unknown'}`);
  lines.push(`• amount being swept raw: ${String(diagnostics.amountRaw ?? 0n)}`);
  lines.push(`• amount being swept formatted: ${diagnostics.amountFormatted || 'unknown'}`);
  lines.push(`• method used: ${diagnostics.method || TRANSFER_METHOD}`);
  lines.push(`• transfer calldata selector: ${diagnostics.transferCalldataSelector || 'n/a'}`);
  lines.push(`• staticCall result: ${simulation.staticCall?.ok ? `success (${simulation.staticCall.value || 'ok'})` : `failed (${simulation.staticCall?.error || 'unknown'})`}`);
  lines.push(`• estimateGas result: ${simulation.estimateGas?.ok ? `success (${simulation.estimateGas.value || 'ok'})` : `failed (${simulation.estimateGas?.error || 'unknown'})`}`);
  lines.push(`• raw provider.call result: ${simulation.providerCall?.ok ? `success (${simulation.providerCall.value || '0x'})` : `failed (${simulation.providerCall?.error || 'unknown'})`}`);
  lines.push(`• provider.call decoded transfer result: ${simulation.providerCall?.decodedValue ?? 'n/a'}`);
  lines.push(`• decoded revert reason: ${simulation.decodedRevertReason || 'none'}`);
  return lines.join('\n');
}

async function preflightErc20Transfer({
  provider,
  sourceSigner,
  sourceWalletId = null,
  sourceWalletAddress = null,
  tokenAddress,
  destinationAddress,
  amount,
  networkName,
  gasOverrides = {},
  simulationOverrideAllowed = false,
}) {
  const network = networkName ? resolveNetwork(networkName) : null;
  const normalizedTokenAddress = normalizeTokenAddress(tokenAddress);
  const normalizedDestinationAddress = normalizeAddress(destinationAddress, 'destination address');
  if (!sourceSigner) throw new Error('Source signer is required');

  const sourceSignerAddress = normalizeAddress(await sourceSigner.getAddress(), 'source signer address');
  const normalizedSourceWalletAddress = sourceWalletAddress ? normalizeAddress(sourceWalletAddress, 'source wallet address') : sourceSignerAddress;

  const metadata = await readErc20Metadata(provider, normalizedTokenAddress);
  const sourceBalance = await metadata.contract.balanceOf(normalizedSourceWalletAddress);
  const destinationBalance = await metadata.contract.balanceOf(normalizedDestinationAddress);
  const sourceNativeBalance = networkName ? await getNativeBalance(provider, networkName, normalizedSourceWalletAddress) : 0n;
  const signerMatchesSource = sourceSignerAddress.toLowerCase() === normalizedSourceWalletAddress.toLowerCase();
  const gasTokenLabel = network ? getNativeTokenLabel(network) : 'ETH';

  if (!signerMatchesSource) {
    const diagnostics = buildTransferDiagnostics({
      network,
      metadata,
      sourceWalletId,
      sourceWalletAddress: normalizedSourceWalletAddress,
      sourceSignerAddress,
      destinationAddress: normalizedDestinationAddress,
      amount,
      sourceTokenBalance: sourceBalance,
      destinationTokenBalance: destinationBalance,
      sourceNativeBalance,
      signerMatchesSource,
      method: TRANSFER_METHOD,
    });
    return {
      ok: false,
      status: 'fail',
      kind: 'fail',
      reason: 'Signer does not match source wallet',
      diagnostics,
      diagnosticText: formatTransferDiagnostics(diagnostics),
      canOverride: false,
    };
  }

  if (sourceBalance === 0n) {
    const diagnostics = buildTransferDiagnostics({
      network,
      metadata,
      sourceWalletId,
      sourceWalletAddress: normalizedSourceWalletAddress,
      sourceSignerAddress,
      destinationAddress: normalizedDestinationAddress,
      amount,
      sourceTokenBalance: sourceBalance,
      destinationTokenBalance: destinationBalance,
      sourceNativeBalance,
      signerMatchesSource,
      method: TRANSFER_METHOD,
    });
    return {
      ok: false,
      status: 'skip',
      kind: 'skip',
      reason: 'zero token balance',
      diagnostics,
      diagnosticText: formatTransferDiagnostics(diagnostics),
      canOverride: false,
    };
  }

  const contract = metadata.contract.connect(sourceSigner);
  const tokenWithSigner = contract;
  const transferCallData = tokenWithSigner.interface.encodeFunctionData('transfer', [normalizedDestinationAddress, amount]);
  const transferCalldataSelector = transferCallData.slice(0, 10).toLowerCase();
  const gasOverridesForEstimate = { ...gasOverrides };
  const gasPrice = gasOverridesForEstimate.maxFeePerGas || gasOverridesForEstimate.gasPrice || 0n;

  let estimatedGasUnits = DEFAULT_ERC20_TRANSFER_GAS;
  let estimatedGasError = null;
  try {
    estimatedGasUnits = await tokenWithSigner.transfer.estimateGas(normalizedDestinationAddress, amount, gasOverridesForEstimate);
  } catch (error) {
    estimatedGasError = error;
  }
  const estimatedGasCostWei = addGasBuffer(estimatedGasUnits * gasPrice);

  const diagnosticsBase = {
    network,
    metadata,
    sourceWalletId,
    sourceWalletAddress: normalizedSourceWalletAddress,
    sourceSignerAddress,
    destinationAddress: normalizedDestinationAddress,
    amount,
    sourceTokenBalance: sourceBalance,
    destinationTokenBalance: destinationBalance,
    sourceNativeBalance,
    estimatedGasUnits,
    estimatedGasCostWei,
    signerMatchesSource,
    method: TRANSFER_METHOD,
    transferCalldataSelector,
  };

  const estimatedGasCostNative = networkName ? convertGasWeiToNativeUnits(networkName, estimatedGasCostWei) : estimatedGasCostWei;
  if (sourceNativeBalance < estimatedGasCostNative) {
    const diagnostics = buildTransferDiagnostics(diagnosticsBase);
    return {
      ok: false,
      status: 'skip',
      kind: 'skip',
      reason: `insufficient ${gasTokenLabel} for gas`,
      diagnostics,
      diagnosticText: formatTransferDiagnostics(diagnostics),
      canOverride: false,
    };
  }

  try {
    const simulation = await tokenWithSigner.transfer.staticCall(normalizedDestinationAddress, amount, gasOverridesForEstimate);
    let providerCallResult = buildStepOutcome({ ok: false, error: null });
    try {
      const rawProviderCall = await provider.call({
        to: normalizedTokenAddress,
        from: sourceSignerAddress,
        data: transferCallData,
      });
      const decodedProviderCall = decodeTransferReturn(rawProviderCall, tokenWithSigner.interface);
      providerCallResult = buildStepOutcome({
        ok: decodedProviderCall.ok,
        value: decodedProviderCall.value,
        error: decodedProviderCall.error,
      });
      providerCallResult.decodedValue = decodedProviderCall.value;
    } catch (error) {
      const decodedProviderCall = decodeTransferReturn(null, tokenWithSigner.interface);
      providerCallResult = buildStepOutcome({ ok: false, error, revertData: extractRevertData(error) });
      providerCallResult.decodedValue = decodedProviderCall.value;
    }
    const simulationTrace = {
      staticCall: buildStepOutcome({ ok: true, value: simulation }),
      estimateGas: buildStepOutcome({ ok: true, value: estimatedGasUnits }),
      providerCall: providerCallResult,
      decodedRevertReason: null,
    };
    if (simulation === false) {
      throw new Error('transfer() returned false');
    }
    const diagnostics = buildTransferDiagnostics({
      ...diagnosticsBase,
    });
    return {
      ok: true,
      status: 'ok',
      kind: 'ok',
      reason: null,
      contract: tokenWithSigner,
      gasUnits: estimatedGasUnits,
      gasCostWei: estimatedGasCostWei,
      gasCostNative: estimatedGasCostNative,
      diagnostics,
      diagnosticText: formatTransferDiagnostics(diagnostics),
      debugText: formatTransferDebugDetails({
        diagnostics,
        simulation: simulationTrace,
      }),
      simulationNotice: null,
      canOverride: false,
    };
  } catch (error) {
    const staticCallError = error;
    let providerCallError = null;
    let providerCallRevertData = null;
    let estimateGasError = estimatedGasError;
    let estimateGasRevertData = extractRevertData(estimateGasError);
    const errorData = extractRevertData(staticCallError);
    const iface = tokenWithSigner.interface;
    let staticCallResult = buildStepOutcome({ ok: false, error: staticCallError, revertData: errorData });
    let providerCallResult = null;
    let estimateGasResult = buildStepOutcome({
      ok: !estimatedGasError,
      value: estimatedGasError ? null : estimatedGasUnits,
      error: estimatedGasError,
      revertData: estimateGasRevertData,
    });

    if (!estimateGasError) {
      try {
        estimatedGasUnits = await tokenWithSigner.transfer.estimateGas(normalizedDestinationAddress, amount, gasOverridesForEstimate);
        estimateGasResult = buildStepOutcome({ ok: true, value: estimatedGasUnits });
      } catch (error) {
        estimateGasError = error;
        estimateGasRevertData = extractRevertData(error);
        estimateGasResult = buildStepOutcome({ ok: false, error, revertData: estimateGasRevertData });
      }
    }

    try {
      const rawProviderCall = await provider.call({
        to: normalizedTokenAddress,
        from: sourceSignerAddress,
        data: transferCallData,
      });
      providerCallResult = buildStepOutcome({ ok: true, value: rawProviderCall });
    } catch (error) {
      providerCallError = error;
      providerCallRevertData = extractRevertData(error);
      providerCallResult = buildStepOutcome({ ok: false, error, revertData: providerCallRevertData });
    }

    const decodedRevert = [
      decodeRevertData(errorData, iface),
      decodeRevertData(providerCallRevertData, iface),
      decodeRevertData(estimateGasRevertData, iface),
      decodeRevertData(extractRevertData(staticCallError?.info?.error), iface),
    ].find(Boolean);

    staticCallResult.decodedReason = decodeRevertData(errorData, iface);
    estimateGasResult.decodedReason = decodeRevertData(estimateGasRevertData, iface);
    if (providerCallResult) providerCallResult.decodedReason = decodeRevertData(providerCallRevertData, iface);

    const providerCallDecoded = providerCallResult
      ? decodeTransferReturn(providerCallResult.value, iface)
      : { ok: false, value: null, error: null };
    if (providerCallResult) {
      providerCallResult.decodedValue = providerCallDecoded.value;
      if (!providerCallResult.ok && !providerCallResult.error && providerCallDecoded.error) {
        providerCallResult.error = providerCallDecoded.error;
      }
    }

    const evaluation = evaluateErc20TransferSimulation({
      staticCall: staticCallResult,
      estimateGas: estimateGasResult,
      providerCall: providerCallResult,
      decodedRevertReason: decodedRevert,
    });

    if (evaluation.ok) {
      const diagnostics = buildTransferDiagnostics({
        ...diagnosticsBase,
        estimatedGasUnits,
        estimatedGasCostWei,
      });
      return {
        ok: true,
        status: 'ok',
        kind: 'ok',
        reason: null,
        diagnostics,
        diagnosticText: formatTransferDiagnostics(diagnostics),
        debugText: formatTransferDebugDetails({
          diagnostics,
          simulation: {
            staticCall: staticCallResult,
            estimateGas: estimateGasResult,
            providerCall: providerCallResult,
            decodedRevertReason: decodedRevert,
          },
        }),
        simulationNotice: evaluation.notice,
        simulation: {
          staticCallResult: staticCallResult.value,
          staticCallError: staticCallResult.error,
          staticCallRevertData: errorData,
          providerCallResult: providerCallResult?.value || null,
          providerCallError: providerCallResult?.error || (providerCallError ? normalizeErrorMessage(providerCallError) : null),
          providerCallRevertData,
          estimateGasResult: estimateGasResult.value,
          estimateGasError: estimateGasResult.error || (estimateGasError ? normalizeErrorMessage(estimateGasError) : null),
          estimateGasRevertData,
          decodedRevertReason: decodedRevert,
          emptyRevert: false,
        },
        canOverride: false,
        contract: tokenWithSigner,
        gasUnits: estimatedGasUnits,
        gasCostWei: estimatedGasCostWei,
        gasCostNative: estimatedGasCostNative,
      };
    }

    const emptyRevert = !decodedRevert && !extractRevertData(staticCallError) && !providerCallRevertData && !estimateGasRevertData;
    const reason = evaluation.reason
      || decodedRevert
      || (!emptyRevert ? normalizeErrorMessage(staticCallError) : EMPTY_SIMULATION_MESSAGE);

    const diagnostics = buildTransferDiagnostics({
      ...diagnosticsBase,
      estimatedGasUnits,
      estimatedGasCostWei,
      error: staticCallError,
      simulationReason: decodedRevert,
    });

    return {
      ok: false,
      status: 'fail',
      kind: 'fail',
      reason,
      diagnostics,
      diagnosticText: formatTransferDiagnostics(diagnostics),
      debugText: formatTransferDebugDetails({
        diagnostics,
        simulation: {
          staticCall: staticCallResult,
          estimateGas: estimateGasResult,
          providerCall: providerCallResult || buildStepOutcome({ ok: false, error: providerCallError, revertData: providerCallRevertData }),
          decodedRevertReason: decodedRevert,
        },
      }),
      simulationNotice: evaluation.notice,
      simulation: {
        staticCallResult: staticCallResult.value,
        staticCallError: staticCallResult.error,
        staticCallRevertData: errorData,
        providerCallResult: providerCallResult?.value || null,
        providerCallError: providerCallResult?.error || (providerCallError ? normalizeErrorMessage(providerCallError) : null),
        providerCallRevertData,
        estimateGasResult: estimateGasResult.value,
        estimateGasError: estimateGasResult.error || (estimateGasError ? normalizeErrorMessage(estimateGasError) : null),
        estimateGasRevertData,
        decodedRevertReason: decodedRevert,
        emptyRevert,
      },
      canOverride: Boolean(simulationOverrideAllowed && emptyRevert),
      overridePrompt: EMPTY_SIMULATION_MESSAGE,
      contract: tokenWithSigner,
      gasUnits: estimatedGasUnits,
      gasCostWei: estimatedGasCostWei,
      gasCostNative: estimatedGasCostNative,
    };
  }
}

module.exports = {
  ERC20_ABI,
  TRANSFER_METHOD,
  normalizeTokenAddress,
  readErc20Metadata,
  inspectErc20Token,
  preflightErc20Transfer,
  buildTransferDiagnostics,
  formatTransferDiagnostics,
  formatTransferDebugDetails,
  evaluateErc20TransferSimulation,
  decodeRevertData,
};
