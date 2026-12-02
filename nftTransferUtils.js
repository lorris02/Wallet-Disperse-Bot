const { ethers } = require('ethers');
const { normalizeErrorMessage } = require('./resultUtils');
const { NETWORKS, getNativeBalance, getNativeTokenLabel } = require('./networks');
const { isDryRunMode } = require('./runtimeConfig');

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const DEAD_ADDRESS = '0x000000000000000000000000000000000000dEaD';

const ERC721_TRANSFER_ABI = [
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function transferFrom(address from, address to, uint256 tokenId)',
  'function safeTransferFrom(address from, address to, uint256 tokenId)',
];

const ERC721_RECEIVER_ABI = [
  'function onERC721Received(address operator, address from, uint256 tokenId, bytes data) returns (bytes4)',
];

const ERC1155_TRANSFER_ABI = [
  'function balanceOf(address account, uint256 id) view returns (uint256)',
  'function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)',
];

const ERC165_ABI = [
  'function supportsInterface(bytes4 interfaceId) view returns (bool)',
];

const ERC721_RECEIVER_INTERFACE_ID = '0x150b7a02';
const ERC721_SAFE_TRANSFER_METHOD = 'safeTransferFrom(address,address,uint256)';
const ERC721_TRANSFER_FROM_METHOD = 'transferFrom(address,address,uint256)';
const ERC721_TRANSFER_IFACE = new ethers.Interface(ERC721_TRANSFER_ABI);
const ERC721_RECEIVER_IFACE = new ethers.Interface(ERC721_RECEIVER_ABI);
const BUILTIN_ERROR_IFACE = new ethers.Interface([
  'error Error(string)',
  'error Panic(uint256)',
]);
const SAFE_TRANSFER_FALLBACK_GAS_LIMIT = 110000n;
const TRANSFER_FROM_FALLBACK_GAS_LIMIT = 100000n;
const GAS_LIMIT_BUFFER_NUMERATOR = 11n;
const GAS_LIMIT_BUFFER_DENOMINATOR = 10n;
const VERIFIED_CONTRACT_RISK_CACHE = new Map();
const DEBUG_NFT_TRANSFERS = /^(1|true|yes|on)$/i.test(String(process.env.DEBUG_NFT_TRANSFERS || ''));
const ALLOW_BURN_ON_TRANSFER_OVERRIDE = /^(1|true|yes|on)$/i.test(String(process.env.ALLOW_BURN_ON_TRANSFER_OVERRIDE || ''));
const BURN_ON_TRANSFER_WARNING = '⚠️ This NFT contract may burn/destroy NFTs during transfer. Only continue if you understand the risk.';
const BURN_ON_TRANSFER_SKIP_REASON = 'Skipped due to burn-on-transfer risk';
const OPERATION_CANCELLED_REASON = 'Operation cancelled by user';

function createNftTransferContext(options = {}) {
  return {
    debug: options.debug ?? DEBUG_NFT_TRANSFERS,
    destinationCheckCache: new Map(),
    sourceBalanceCache: new Map(),
    contractCache: new Map(),
  };
}

function isDebugNftTransfers(transferContext) {
  return Boolean(transferContext?.debug ?? DEBUG_NFT_TRANSFERS);
}

function isOperationCancelled(cancellationToken) {
  return Boolean(cancellationToken?.isCancelled?.());
}

function createOperationCancelledError() {
  const error = new Error(OPERATION_CANCELLED_REASON);
  error.operationCancelled = true;
  error.displayMessage = OPERATION_CANCELLED_REASON;
  return error;
}

async function fetchJsonIfOk(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) return null;
  return res.json();
}

async function fetchTextIfOk(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) return null;
  return res.text();
}

async function getSourcifyMetadata(chainId, contractAddress) {
  const normalizedAddress = ethers.getAddress(contractAddress);
  for (const matchType of ['full_match', 'partial_match']) {
    const metadata = await fetchJsonIfOk(
      `https://repo.sourcify.dev/contracts/${matchType}/${chainId}/${normalizedAddress}/metadata.json`
    ).catch(() => null);
    if (metadata) return { metadata, matchType, address: normalizedAddress };
  }
  return null;
}

function detectVerifiedBurnRiskFromAbi(metadata) {
  const abi = Array.isArray(metadata?.output?.abi) ? metadata.output.abi : [];
  const events = new Set(abi.filter((item) => item.type === 'event').map((item) => item.name));
  const functions = new Set(abi.filter((item) => item.type === 'function').map((item) => item.name));
  const errors = new Set(abi.filter((item) => item.type === 'error').map((item) => item.name));

  if (events.has('TokenBurnedOnTransfer')) {
    return 'blocked: this verified NFT contract emits TokenBurnedOnTransfer and can destroy NFTs during transfer';
  }

  if (functions.has('BURN_CHANCE') && functions.has('MIN_SUPPLY_FOR_BURN') && errors.has('TokenBurned')) {
    return 'blocked: this verified NFT contract exposes burn-on-transfer mechanics';
  }

  return null;
}

async function detectVerifiedBurnRiskFromSources(chainId, contractAddress, metadata) {
  const normalizedAddress = ethers.getAddress(contractAddress);
  const sourcePaths = Object.keys(metadata?.sources || {});

  for (const sourcePath of sourcePaths) {
    const encodedSourcePath = encodeURI(sourcePath);
    const source = await fetchTextIfOk(
      `https://repo.sourcify.dev/contracts/full_match/${chainId}/${normalizedAddress}/sources/${encodedSourcePath}`
    ).catch(() => null) || await fetchTextIfOk(
      `https://repo.sourcify.dev/contracts/partial_match/${chainId}/${normalizedAddress}/sources/${encodedSourcePath}`
    ).catch(() => null);

    if (!source) continue;

    if (/TokenBurnedOnTransfer/.test(source)) {
      return 'blocked: this verified NFT contract source includes a burn-on-transfer event';
    }

    if (
      /function\s+_?transfer\s*\([^)]*\)\s*(?:internal|public|external)?[\s\S]{0,4000}_burn\s*\(/.test(source) &&
      /BURN_CHANCE|MIN_SUPPLY_FOR_BURN|TokenBurned/.test(source)
    ) {
      return 'blocked: this verified NFT contract can burn tokens inside transfer logic';
    }
  }

  return null;
}

async function getVerifiedBurnOnTransferRisk(provider, contractAddress) {
  const network = await provider.getNetwork();
  const cacheKey = `${network.chainId}:${ethers.getAddress(contractAddress)}`;
  const cached = VERIFIED_CONTRACT_RISK_CACHE.get(cacheKey);
  if (cached) return cached;

  const sourcify = await getSourcifyMetadata(network.chainId.toString(), contractAddress);
  if (!sourcify) {
    const result = { risky: false, verified: false, reason: null };
    VERIFIED_CONTRACT_RISK_CACHE.set(cacheKey, result);
    return result;
  }

  const abiRisk = detectVerifiedBurnRiskFromAbi(sourcify.metadata);
  const sourceRisk = abiRisk || await detectVerifiedBurnRiskFromSources(
    network.chainId.toString(),
    contractAddress,
    sourcify.metadata
  );

  const result = {
    risky: Boolean(sourceRisk),
    verified: true,
    reason: sourceRisk,
  };
  VERIFIED_CONTRACT_RISK_CACHE.set(cacheKey, result);
  return result;
}

async function assertNoVerifiedBurnOnTransfer(provider, contractAddress, { allowBurnOnTransfer = false } = {}) {
  const result = await getVerifiedBurnOnTransferRisk(provider, contractAddress);
  if (result.risky && !(ALLOW_BURN_ON_TRANSFER_OVERRIDE && allowBurnOnTransfer)) {
    const error = new Error(result.reason || BURN_ON_TRANSFER_SKIP_REASON);
    error.burnOnTransferRisk = true;
    error.burnRisk = result;
    throw error;
  }
  return result;
}

function isBurnOnTransferRisk(errorLike) {
  if (errorLike?.burnOnTransferRisk) return true;
  const text = [
    errorLike?.displayMessage,
    errorLike?.reason,
    errorLike?.message,
    errorLike?.rawError,
  ].filter(Boolean).join(' ').toLowerCase();
  return text.includes('burn-on-transfer') ||
    text.includes('tokenburnedontransfer') ||
    text.includes('can destroy nfts during transfer') ||
    text.includes('may burn/destroy nfts during transfer');
}

function assertSafeNftDestination({ contractAddress, fromAddress, destAddress }) {
  let normalizedDest;
  let normalizedFrom;
  let normalizedContract;

  try {
    normalizedDest = ethers.getAddress(destAddress);
    normalizedFrom = ethers.getAddress(fromAddress);
    normalizedContract = ethers.getAddress(contractAddress);
  } catch {
    throw new Error('invalid address');
  }

  const destLower = normalizedDest.toLowerCase();
  if (destLower === ZERO_ADDRESS.toLowerCase() || destLower === DEAD_ADDRESS.toLowerCase()) {
    throw new Error('destination is a burn address');
  }
  if (destLower === normalizedFrom.toLowerCase()) {
    throw new Error('destination cannot be the same as the source wallet');
  }
  if (destLower === normalizedContract.toLowerCase()) {
    throw new Error('destination cannot be the NFT contract address');
  }

  return {
    normalizedDest,
    normalizedFrom,
    normalizedContract,
  };
}

async function verifyERC721Owner(contract, tokenId, expectedOwner, failureMessage) {
  const owner = await contract.ownerOf(tokenId);
  if (owner.toLowerCase() !== expectedOwner.toLowerCase()) {
    throw new Error(failureMessage || `post-transfer verification failed: token owner is ${owner}`);
  }
}

function addGasLimitBuffer(amount) {
  return (amount * GAS_LIMIT_BUFFER_NUMERATOR + GAS_LIMIT_BUFFER_DENOMINATOR - 1n) / GAS_LIMIT_BUFFER_DENOMINATOR;
}

function isMissingRevertDataError(errorLike) {
  const text = [
    errorLike?.shortMessage,
    errorLike?.reason,
    errorLike?.error?.message,
    errorLike?.info?.error?.message,
    errorLike?.message,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return text.includes('missing revert data');
}

function getNetworkNameByChainId(chainId) {
  for (const [networkName, config] of Object.entries(NETWORKS)) {
    if (Number(config.chainId) === Number(chainId)) {
      return networkName;
    }
  }
  return null;
}

function getRevertData(errorLike) {
  const candidates = [
    errorLike?.data,
    errorLike?.error?.data,
    errorLike?.info?.error?.data,
    errorLike?.info?.data,
    errorLike?.revert?.data,
  ];
  for (const value of candidates) {
    if (typeof value === 'string' && value.startsWith('0x') && value.length >= 10) {
      return value;
    }
  }
  return null;
}

function formatDecodedErrorArg(value) {
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return `[${value.map(formatDecodedErrorArg).join(', ')}]`;
  if (value && typeof value === 'object' && typeof value.toString === 'function' && value.toString !== Object.prototype.toString) {
    return value.toString();
  }
  return String(value);
}

function decodeContractRevert(errorLike, contractInterface) {
  const data = getRevertData(errorLike);
  if (!data || data === '0x') return null;

  for (const iface of [contractInterface, BUILTIN_ERROR_IFACE]) {
    if (!iface) continue;
    try {
      const parsed = iface.parseError(data);
      if (!parsed) continue;
      const args = Array.from(parsed.args || []).map(formatDecodedErrorArg);
      return args.length ? `${parsed.name}(${args.join(', ')})` : parsed.name;
    } catch {}
  }

  return null;
}

function stringifyDiagnostic(diagnostic) {
  return JSON.stringify(diagnostic, (_, value) => (typeof value === 'bigint' ? value.toString() : value));
}

function logTransferDiagnostic(kind, diagnostic, { debug = DEBUG_NFT_TRANSFERS, force = false } = {}) {
  if (!debug && !force) return;
  try {
    console.warn(`[NFT][${kind}] ${stringifyDiagnostic(diagnostic)}`);
  } catch {
    console.warn(`[NFT][${kind}]`, diagnostic);
  }
}

function createTransferError(userMessage, cause = null, diagnostic = null) {
  const error = new Error(userMessage);
  error.displayMessage = userMessage;
  error.rawError = cause?.rawError || cause?.message || (typeof cause === 'string' ? cause : null) || userMessage;
  if (diagnostic) error.diagnostic = diagnostic;
  if (cause) error.cause = cause;
  return error;
}

function sameAddress(a, b) {
  try {
    return ethers.getAddress(a) === ethers.getAddress(b);
  } catch {
    return false;
  }
}

function getCodeLength(code) {
  return typeof code === 'string' && code.startsWith('0x') ? Math.max(0, (code.length - 2) / 2) : null;
}

function compactTransferError(errorLike) {
  if (!errorLike) return null;
  return {
    message: normalizeErrorMessage(errorLike),
    rawMessage: errorLike?.info?.error?.message || errorLike?.shortMessage || errorLike?.message || String(errorLike),
    revertData: getRevertData(errorLike),
  };
}

function toRpcQuantity(value) {
  if (value == null) return undefined;
  return ethers.toQuantity(value);
}

function toJsonRpcCallRequest(request) {
  const rpcRequest = {};
  if (request.from) rpcRequest.from = request.from;
  if (request.to) rpcRequest.to = request.to;
  if (request.data) rpcRequest.data = request.data;
  if (request.value != null) rpcRequest.value = toRpcQuantity(request.value);
  if (request.gasLimit != null) rpcRequest.gas = toRpcQuantity(request.gasLimit);
  if (request.gasPrice != null) rpcRequest.gasPrice = toRpcQuantity(request.gasPrice);
  if (request.maxFeePerGas != null) rpcRequest.maxFeePerGas = toRpcQuantity(request.maxFeePerGas);
  if (request.maxPriorityFeePerGas != null) rpcRequest.maxPriorityFeePerGas = toRpcQuantity(request.maxPriorityFeePerGas);
  if (request.nonce != null) rpcRequest.nonce = toRpcQuantity(request.nonce);
  return rpcRequest;
}

async function rawEthCall(provider, callRequest) {
  try {
    const result = await provider.send('eth_call', [toJsonRpcCallRequest(callRequest), 'latest']);
    return { ok: true, result };
  } catch (e) {
    return {
      ok: false,
      error: compactTransferError(e),
      rpcMessage: e?.info?.error?.message || e?.message || null,
    };
  }
}

async function getSourceBalanceDiagnostic(provider, ownerAddress) {
  try {
    const { balance, nativeTokenLabel } = await getGasBalanceContext(provider, ownerAddress);
    return {
      ok: true,
      balance,
      nativeTokenLabel,
    };
  } catch (e) {
    return {
      ok: false,
      balance: null,
      nativeTokenLabel: null,
      error: compactTransferError(e),
    };
  }
}

async function getCachedSourceBalanceDiagnostic(provider, ownerAddress, transferContext) {
  if (!transferContext?.sourceBalanceCache) {
    return getSourceBalanceDiagnostic(provider, ownerAddress);
  }

  const key = ethers.getAddress(ownerAddress);
  if (!transferContext.sourceBalanceCache.has(key)) {
    transferContext.sourceBalanceCache.set(key, getSourceBalanceDiagnostic(provider, key));
  }
  return transferContext.sourceBalanceCache.get(key);
}

function debitCachedSourceBalance(sourceBalanceContext, amountWei) {
  if (!sourceBalanceContext?.ok || sourceBalanceContext.balance == null || amountWei == null) return;
  sourceBalanceContext.balance = sourceBalanceContext.balance > amountWei
    ? sourceBalanceContext.balance - amountWei
    : 0n;
}

function getReceiptGasCost(receipt, gasLimit, gasOverrides) {
  if (receipt?.fee != null) return receipt.fee;
  const gasUsed = receipt?.gasUsed || gasLimit || null;
  const gasPrice = receipt?.gasPrice || receipt?.effectiveGasPrice || gasOverrides?.maxFeePerGas || gasOverrides?.gasPrice || null;
  return gasUsed != null && gasPrice != null ? gasUsed * gasPrice : null;
}

function getCachedContract(transferContext, key, factory) {
  if (!transferContext?.contractCache) return factory();
  if (!transferContext.contractCache.has(key)) {
    transferContext.contractCache.set(key, factory());
  }
  return transferContext.contractCache.get(key);
}

function buildErc721TransferDiagnostic({
  phase,
  contractAddress,
  tokenId,
  fromAddress,
  destAddress,
  ownerOfToken,
  signerAddress,
  destinationCheck,
  sourceBalanceContext,
  method,
  txRequest,
  gasEstimateResult = null,
  estimatedGas = null,
  gasLimit = null,
  extra = {},
  debug = DEBUG_NFT_TRANSFERS,
}) {
  const calldata = txRequest?.data || null;
  const base = {
    phase,
    contract: contractAddress,
    tokenId: tokenId?.toString?.() || String(tokenId),
    sourceWallet: fromAddress,
    destination: destAddress,
    destinationCodeLength: destinationCheck?.codeLength ?? null,
    destinationIsContract: destinationCheck?.destinationIsContract ?? null,
    erc721ReceiverSupported: destinationCheck?.receiverSupported ?? null,
    nativeTokenLabel: sourceBalanceContext?.nativeTokenLabel ?? null,
    method,
    estimatedGas,
    gasLimit,
  };
  if (!debug) return { ...base, ...extra };
  return {
    ...base,
    ownerOf: ownerOfToken || null,
    signer: signerAddress || null,
    signerEqualsOwner: ownerOfToken && signerAddress ? sameAddress(signerAddress, ownerOfToken) : null,
    sourceEqualsOwner: ownerOfToken && fromAddress ? sameAddress(fromAddress, ownerOfToken) : null,
    callFrom: fromAddress,
    txTo: txRequest?.to || contractAddress,
    erc721ReceiverCheck: destinationCheck?.receiverCheck ?? null,
    sourceEthBalanceWei: sourceBalanceContext?.balance ?? null,
    selector: calldata ? calldata.slice(0, 10) : null,
    calldata,
    gasEstimateResult,
    ...extra,
  };
}

function assertDirectErc721Call({
  contractAddress,
  fromAddress,
  ownerOfToken,
  signerAddress,
  method,
  txRequest,
}) {
  if (!sameAddress(signerAddress, ownerOfToken)) {
    throw new Error(`signer ${signerAddress} is not current ownerOf(tokenId) ${ownerOfToken}`);
  }
  if (!sameAddress(fromAddress, ownerOfToken)) {
    throw new Error(`source wallet ${fromAddress} is not current ownerOf(tokenId) ${ownerOfToken}`);
  }
  if (txRequest?.to && !sameAddress(txRequest.to, contractAddress)) {
    throw new Error(`direct ERC-721 transaction target ${txRequest.to} is not the NFT contract ${contractAddress}`);
  }

  if (![ERC721_SAFE_TRANSFER_METHOD, ERC721_TRANSFER_FROM_METHOD].includes(method)) {
    throw new Error(`unsupported direct ERC-721 transfer method ${method}`);
  }

  const selector = txRequest?.data?.slice(0, 10);
  const expectedSelector = ERC721_TRANSFER_IFACE.getFunction(method).selector;
  if (selector !== expectedSelector) {
    throw new Error(`direct ERC-721 selector ${selector || 'missing'} does not match ${method} (${expectedSelector})`);
  }
}

async function getGasBalanceContext(provider, ownerAddress) {
  const network = await provider.getNetwork();
  const networkName = getNetworkNameByChainId(Number(network.chainId));
  const nativeTokenLabel = networkName ? getNativeTokenLabel(networkName) : 'native token';
  const balance = networkName
    ? await getNativeBalance(provider, networkName, ownerAddress)
    : await provider.getBalance(ownerAddress);

  return { balance, nativeTokenLabel };
}

async function assertSufficientGasBalance(provider, ownerAddress, gasLimit, gasOverrides, sourceBalanceContext = null) {
  const gasPriceCap = gasOverrides?.maxFeePerGas || gasOverrides?.gasPrice || null;
  if (gasPriceCap == null) return;

  const { balance, nativeTokenLabel } = sourceBalanceContext?.ok
    ? sourceBalanceContext
    : await getGasBalanceContext(provider, ownerAddress);
  const maxGasCost = gasLimit * gasPriceCap;
  if (balance < maxGasCost) {
    throw createTransferError(
      `source wallet does not have enough ${nativeTokenLabel} for gas`,
      new Error('insufficient gas balance'),
      {
        phase: 'gas-precheck',
        ownerAddress,
        gasLimit,
        gasPriceCap,
        balance,
        maxGasCost,
        nativeTokenLabel,
      }
    );
  }
}

async function checkErc721SafeTransferDestination(provider, destAddress, { contractAddress, fromAddress, tokenId, transferContext } = {}) {
  const debug = isDebugNftTransfers(transferContext);
  const cacheKey = transferContext?.destinationCheckCache
    ? [
        ethers.getAddress(destAddress),
        contractAddress ? ethers.getAddress(contractAddress) : '',
        fromAddress ? ethers.getAddress(fromAddress) : '',
      ].join(':')
    : null;
  if (cacheKey && transferContext.destinationCheckCache.has(cacheKey)) {
    return transferContext.destinationCheckCache.get(cacheKey);
  }

  const compute = (async () => {
  let code = null;
  let codeLength = null;
  try {
    code = await provider.getCode(destAddress);
    codeLength = getCodeLength(code);
  } catch (e) {
    return {
      destinationIsContract: false,
      codeLength: null,
      receiverSupported: null,
      receiverCheck: {
        getCodeError: compactTransferError(e),
      },
    };
  }

  if (!code || code === '0x') {
    return {
      destinationIsContract: false,
      codeLength: codeLength ?? 0,
      receiverSupported: null,
      receiverCheck: null,
    };
  }

  const receiverCheck = {
    erc165Supported: null,
    erc165Error: null,
    onERC721ReceivedSupported: null,
    onERC721ReceivedError: null,
  };

  try {
    const receiver = new ethers.Contract(destAddress, ERC165_ABI, provider);
    receiverCheck.erc165Supported = Boolean(await receiver.supportsInterface(ERC721_RECEIVER_INTERFACE_ID));
  } catch (e) {
    receiverCheck.erc165Error = compactTransferError(e);
  }

  if (contractAddress && fromAddress && tokenId != null && (debug || receiverCheck.erc165Supported !== true)) {
    try {
      const data = ERC721_RECEIVER_IFACE.encodeFunctionData('onERC721Received', [
        fromAddress,
        fromAddress,
        tokenId,
        '0x',
      ]);
      const result = await provider.call({
        to: destAddress,
        from: contractAddress,
        data,
      });
      const [magicValue] = ERC721_RECEIVER_IFACE.decodeFunctionResult('onERC721Received', result);
      receiverCheck.onERC721ReceivedSupported = String(magicValue).toLowerCase() === ERC721_RECEIVER_INTERFACE_ID;
    } catch (e) {
      receiverCheck.onERC721ReceivedError = compactTransferError(e);
    }
  }

  return {
    destinationIsContract: true,
    codeLength,
    receiverSupported: Boolean(receiverCheck.erc165Supported || receiverCheck.onERC721ReceivedSupported),
    receiverCheck,
  };
  })();

  if (cacheKey) transferContext.destinationCheckCache.set(cacheKey, compute);
  return compute;
}

function explainErc721TransferFailure(errorLike, { destinationIsContract, method, contractInterface } = {}) {
  const decodedError = decodeContractRevert(errorLike, contractInterface);
  if (decodedError) {
    return decodedError;
  }

  const normalized = normalizeErrorMessage(errorLike);
  if (normalized !== 'missing revert data' && normalized !== 'transaction reverted on-chain') {
    return normalized;
  }
  if (destinationIsContract && method === 'safeTransferFrom(address,address,uint256)') {
    return 'Destination contract cannot receive ERC721 safe transfers.';
  }
  if (method === 'transferFrom(address,address,uint256)') {
    return 'collection blocked transfer with no revert reason';
  }
  return 'safe transfer simulation failed with no revert reason';
}

async function simulateErc721TransferMethod({
  contract,
  provider,
  contractAddress,
  fromAddress,
  destAddress,
  tokenId,
  ownerOfToken,
  signerAddress,
  destinationCheck,
  sourceBalanceContext,
  method,
  gasOverrides,
  fallbackGasLimit,
  transferContext,
}) {
  const debug = isDebugNftTransfers(transferContext);
  const txRequest = await contract[method].populateTransaction(
    fromAddress,
    destAddress,
    tokenId,
    gasOverrides
  );
  const callRequest = { ...txRequest, from: fromAddress };

  try {
    assertDirectErc721Call({
      contractAddress,
      fromAddress,
      ownerOfToken,
      signerAddress,
      method,
      txRequest,
    });
  } catch (e) {
    const diagnostic = buildErc721TransferDiagnostic({
      phase: 'direct-call-precheck',
      contractAddress,
      tokenId,
      fromAddress,
      destAddress,
      ownerOfToken,
      signerAddress,
      destinationCheck,
      sourceBalanceContext,
      method,
      txRequest,
      extra: { precheckError: compactTransferError(e) },
      debug,
    });
    logTransferDiagnostic('erc721-direct-precheck-failed', diagnostic, { debug });
    throw createTransferError(normalizeErrorMessage(e), e, diagnostic);
  }

  let gasEstimateResult;
  let estimateErrorCause = null;
  try {
    const estimatedGas = await provider.estimateGas(callRequest);
    gasEstimateResult = { ok: true, estimatedGas };
  } catch (estimateError) {
    estimateErrorCause = estimateError;
    gasEstimateResult = {
      ok: false,
      error: compactTransferError(estimateError),
      rpcMessage: estimateError?.info?.error?.message || estimateError?.message || null,
    };
  }
  const simulationGasLimit = gasEstimateResult.ok
    ? addGasLimitBuffer(gasEstimateResult.estimatedGas)
    : fallbackGasLimit;
  const simulationCallRequest = { ...callRequest, gasLimit: simulationGasLimit };

  if (debug) {
    logTransferDiagnostic('erc721-direct-before-simulation', buildErc721TransferDiagnostic({
      phase: 'call',
      contractAddress,
      tokenId,
      fromAddress,
      destAddress,
      ownerOfToken,
      signerAddress,
      destinationCheck,
      sourceBalanceContext,
      method,
      txRequest,
      gasEstimateResult,
      estimatedGas: gasEstimateResult.ok ? gasEstimateResult.estimatedGas : null,
      gasLimit: simulationGasLimit,
      debug,
    }), { debug });
  }

  if (gasEstimateResult.ok && !debug) {
    return { txRequest, estimatedGas: gasEstimateResult.estimatedGas, gasEstimateResult };
  }

  if (!gasEstimateResult.ok) {
    const normalizedEstimateError = gasEstimateResult.error?.message || 'unknown error';
    const estimateCause = estimateErrorCause || new Error(gasEstimateResult.rpcMessage || normalizedEstimateError);
    const diagnostic = buildErc721TransferDiagnostic({
      phase: 'estimateGas',
      contractAddress,
      tokenId,
      fromAddress,
      destAddress,
      ownerOfToken,
      signerAddress,
      destinationCheck,
      sourceBalanceContext,
      method,
      txRequest,
      gasEstimateResult,
      estimatedGas: null,
      extra: {
        revertData: gasEstimateResult.error?.revertData || null,
        rpcMessage: gasEstimateResult.rpcMessage || null,
      },
      debug,
    });

    if (normalizedEstimateError === 'low gas or insufficient native token for gas') {
      const { nativeTokenLabel } = await getGasBalanceContext(provider, fromAddress);
      throw createTransferError(
        `source wallet does not have enough ${nativeTokenLabel} for gas`,
        estimateCause,
        diagnostic
      );
    }

    const estimateRevertData = gasEstimateResult.error?.revertData;
    if (estimateRevertData && normalizedEstimateError === 'transaction reverted on-chain') {
      const decoded = decodeContractRevert({ data: estimateRevertData }, contract.interface);
      logTransferDiagnostic('estimate-contract-revert', diagnostic, { debug });
      throw createTransferError(
        decoded || 'NFT contract blocked the transfer',
        estimateCause,
        diagnostic
      );
    }
  }

  try {
    await provider.call(simulationCallRequest);
  } catch (simulationError) {
    const rawCallResult = debug && isMissingRevertDataError(simulationError)
      ? await rawEthCall(provider, simulationCallRequest)
      : null;
    const diagnostic = buildErc721TransferDiagnostic({
      phase: 'call',
      contractAddress,
      tokenId,
      fromAddress,
      destAddress,
      ownerOfToken,
      signerAddress,
      destinationCheck,
      sourceBalanceContext,
      method,
      txRequest,
      gasEstimateResult,
      estimatedGas: gasEstimateResult.ok ? gasEstimateResult.estimatedGas : null,
      gasLimit: simulationGasLimit,
      extra: {
        rawEthCallResult: rawCallResult,
      },
      debug,
    });
    Object.assign(diagnostic, {
      revertData: getRevertData(simulationError),
      rpcMessage: simulationError?.info?.error?.message || simulationError?.message || null,
    });
    if (isMissingRevertDataError(simulationError)) {
      logTransferDiagnostic('simulate-empty-revert', diagnostic, { debug });
    } else {
      logTransferDiagnostic('simulate-revert', diagnostic, { debug });
    }
    throw createTransferError(
      explainErc721TransferFailure(simulationError, {
        destinationIsContract: destinationCheck.destinationIsContract,
        method,
        contractInterface: contract.interface,
      }),
      simulationError,
      diagnostic
    );
  }

  if (gasEstimateResult.ok) {
    logTransferDiagnostic('erc721-direct-estimate-ok', buildErc721TransferDiagnostic({
      phase: 'estimateGas',
      contractAddress,
      tokenId,
      fromAddress,
      destAddress,
      ownerOfToken,
      signerAddress,
      destinationCheck,
      sourceBalanceContext,
      method,
      txRequest,
      gasEstimateResult,
      estimatedGas: gasEstimateResult.estimatedGas,
      debug,
    }), { debug });
    return { txRequest, estimatedGas: gasEstimateResult.estimatedGas, gasEstimateResult };
  }

  const diagnostic = buildErc721TransferDiagnostic({
    phase: 'estimateGas',
    contractAddress,
    tokenId,
    fromAddress,
    destAddress,
    ownerOfToken,
    signerAddress,
    destinationCheck,
    sourceBalanceContext,
    method,
    txRequest,
    gasEstimateResult,
    estimatedGas: null,
    extra: {
      revertData: gasEstimateResult.error?.revertData || null,
      rpcMessage: gasEstimateResult.rpcMessage || null,
    },
    debug,
  });

  const normalizedEstimateError = gasEstimateResult.error?.message || 'unknown error';
  const estimateCause = estimateErrorCause || new Error(gasEstimateResult.rpcMessage || normalizedEstimateError);
  if (normalizedEstimateError === 'low gas or insufficient native token for gas') {
    const { nativeTokenLabel } = await getGasBalanceContext(provider, fromAddress);
    throw createTransferError(
      `source wallet does not have enough ${nativeTokenLabel} for gas`,
      estimateCause,
      diagnostic
    );
  }

  if (normalizedEstimateError === 'missing revert data' || isMissingRevertDataError(estimateErrorCause)) {
    logTransferDiagnostic('estimate-empty-revert', diagnostic, { debug });
    return { txRequest, estimatedGas: fallbackGasLimit, gasEstimateResult };
  }

  throw createTransferError(
    explainErc721TransferFailure(estimateCause, {
      destinationIsContract: destinationCheck.destinationIsContract,
      method,
      contractInterface: contract.interface,
    }),
    estimateCause,
    diagnostic
  );
}

async function selectErc721TransferMethod({
  contract,
  provider,
  contractAddress,
  fromAddress,
  destAddress,
  tokenId,
  ownerOfToken,
  signerAddress,
  destinationCheck,
  sourceBalanceContext,
  gasOverrides,
  transferContext,
}) {
  const debug = isDebugNftTransfers(transferContext);
  if (destinationCheck.destinationIsContract && !destinationCheck.receiverSupported) {
    const diagnostic = buildErc721TransferDiagnostic({
      phase: 'destination-check',
      contractAddress,
      tokenId,
      fromAddress,
      destAddress,
      ownerOfToken,
      signerAddress,
      destinationCheck,
      sourceBalanceContext,
      method: ERC721_SAFE_TRANSFER_METHOD,
      txRequest: null,
      debug,
    });
    logTransferDiagnostic('erc721-destination-receiver-unsupported', diagnostic, { debug });
    throw createTransferError(
      'Destination contract cannot receive ERC721 safe transfers.',
      new Error('IERC721Receiver unsupported'),
      diagnostic
    );
  }

  try {
    const simulation = await simulateErc721TransferMethod({
      contract,
      provider,
      contractAddress,
      fromAddress,
      destAddress,
      tokenId,
      ownerOfToken,
      signerAddress,
      destinationCheck,
      sourceBalanceContext,
      method: ERC721_SAFE_TRANSFER_METHOD,
      gasOverrides,
      fallbackGasLimit: SAFE_TRANSFER_FALLBACK_GAS_LIMIT,
      transferContext,
    });
    return {
      method: ERC721_SAFE_TRANSFER_METHOD,
      destinationIsContract: destinationCheck.destinationIsContract,
      destinationCheck,
      usedTransferFromFallback: false,
      simulation,
    };
  } catch (safeTransferError) {
    if (destinationCheck.destinationIsContract) {
      throw safeTransferError;
    }

    try {
      const simulation = await simulateErc721TransferMethod({
        contract,
        provider,
        contractAddress,
        fromAddress,
        destAddress,
        tokenId,
        ownerOfToken,
        signerAddress,
        destinationCheck,
        sourceBalanceContext,
        method: ERC721_TRANSFER_FROM_METHOD,
        gasOverrides,
        fallbackGasLimit: TRANSFER_FROM_FALLBACK_GAS_LIMIT,
        transferContext,
      });
      return {
        method: ERC721_TRANSFER_FROM_METHOD,
        destinationIsContract: destinationCheck.destinationIsContract,
        destinationCheck,
        usedTransferFromFallback: true,
        simulation,
      };
    } catch (transferFromError) {
      const safeMessage = normalizeErrorMessage(safeTransferError);
      const transferMessage = normalizeErrorMessage(transferFromError);
      throw transferMessage !== 'collection blocked transfer with no revert reason'
        ? transferFromError
        : safeMessage !== transferMessage
          ? safeTransferError
          : transferFromError;
    }
  }
}

async function sendSingleNFTWithVerification({
  signer,
  contractAddress,
  nftType,
  fromAddress,
  destAddress,
  tokenId,
  amount,
  gasOverrides,
  transferContext,
  precheckedOwner,
  allowBurnOnTransfer = false,
  cancellationToken,
  onSubmit,
  dryRun = isDryRunMode(),
}) {
  const context = transferContext || createNftTransferContext();
  const debug = isDebugNftTransfers(context);
  const dryRunEnabled = Boolean(dryRun);
  const { normalizedDest, normalizedFrom, normalizedContract } = assertSafeNftDestination({
    contractAddress,
    fromAddress,
    destAddress,
  });

  try {
    await assertNoVerifiedBurnOnTransfer(signer.provider, normalizedContract, { allowBurnOnTransfer });
    const signerAddress = ethers.getAddress(await signer.getAddress());
    if (signerAddress !== normalizedFrom && nftType !== 'ERC721') {
      throw new Error('wallet private key does not match the source wallet address');
    }

    if (nftType === 'ERC721') {
      const contract = getCachedContract(
        context,
        `erc721:${normalizedContract}:${signerAddress}`,
        () => new ethers.Contract(normalizedContract, ERC721_TRANSFER_ABI, signer)
      );
      const ownerOfToken = precheckedOwner
        ? ethers.getAddress(precheckedOwner)
        : ethers.getAddress(await contract.ownerOf(tokenId));
      const sourceBalanceContext = await getCachedSourceBalanceDiagnostic(signer.provider, normalizedFrom, context);
      const destinationCheck = await checkErc721SafeTransferDestination(signer.provider, normalizedDest, {
        contractAddress: normalizedContract,
        fromAddress: normalizedFrom,
        tokenId,
        transferContext: context,
      });

      if (!sameAddress(ownerOfToken, normalizedFrom) || !sameAddress(signerAddress, ownerOfToken)) {
        const diagnostic = buildErc721TransferDiagnostic({
          phase: 'owner-precheck',
          contractAddress: normalizedContract,
          tokenId,
          fromAddress: normalizedFrom,
          destAddress: normalizedDest,
          ownerOfToken,
          signerAddress,
          destinationCheck,
          sourceBalanceContext,
          method: ERC721_SAFE_TRANSFER_METHOD,
          txRequest: null,
          debug,
        });
        logTransferDiagnostic('erc721-owner-precheck-failed', diagnostic, { debug });
        throw createTransferError(
          !sameAddress(ownerOfToken, normalizedFrom)
            ? 'source wallet no longer owns this NFT'
            : 'signer is not current ownerOf(tokenId)',
          new Error('direct ERC-721 owner precheck failed'),
          diagnostic
        );
      }

      const { method, destinationIsContract, simulation } = await selectErc721TransferMethod({
        contract,
        provider: signer.provider,
        contractAddress: normalizedContract,
        fromAddress: normalizedFrom,
        destAddress: normalizedDest,
        tokenId,
        ownerOfToken,
        signerAddress,
        destinationCheck,
        sourceBalanceContext,
        gasOverrides,
        transferContext: context,
      });
      const gasLimit = addGasLimitBuffer(simulation.estimatedGas);
      await assertSufficientGasBalance(signer.provider, normalizedFrom, gasLimit, gasOverrides, sourceBalanceContext);

      if (dryRunEnabled) {
        return {
          tx: null,
          receipt: null,
          dryRun: true,
          plannedAction: {
            action: method === ERC721_SAFE_TRANSFER_METHOD || method === ERC721_TRANSFER_FROM_METHOD
              ? 'ERC-721 transfer'
              : 'NFT transfer',
            from: normalizedFrom,
            to: normalizedDest,
            tokenId: String(tokenId),
            amount: '1',
            estimatedGas: gasLimit.toString(),
          },
          simulation,
        };
      }

      let tx;
      let receipt;
      let ownerBeforeSend = ownerOfToken;
      let sourceBalanceBeforeSend = sourceBalanceContext;
      try {
        if (debug) {
          ownerBeforeSend = ethers.getAddress(await contract.ownerOf(tokenId));
          sourceBalanceBeforeSend = await getCachedSourceBalanceDiagnostic(signer.provider, normalizedFrom, context);
        }
        const sendDiagnostic = buildErc721TransferDiagnostic({
          phase: 'send',
          contractAddress: normalizedContract,
          tokenId,
          fromAddress: normalizedFrom,
          destAddress: normalizedDest,
          ownerOfToken: ownerBeforeSend,
          signerAddress,
          destinationCheck,
          sourceBalanceContext: sourceBalanceBeforeSend,
          method,
          txRequest: simulation.txRequest,
          gasEstimateResult: simulation.gasEstimateResult,
          estimatedGas: simulation.estimatedGas,
          gasLimit,
          debug,
        });

        if (!sameAddress(ownerBeforeSend, normalizedFrom) || !sameAddress(signerAddress, ownerBeforeSend)) {
          logTransferDiagnostic('erc721-direct-before-send-owner-mismatch', sendDiagnostic, { debug });
          throw createTransferError(
            !sameAddress(ownerBeforeSend, normalizedFrom)
              ? 'source wallet no longer owns this NFT'
              : 'signer is not current ownerOf(tokenId)',
            new Error('direct ERC-721 send owner precheck failed'),
            sendDiagnostic
          );
        }

        if (isOperationCancelled(cancellationToken)) {
          throw createOperationCancelledError();
        }

        logTransferDiagnostic('erc721-direct-before-send', sendDiagnostic, { debug });
        const { from, ...sendRequest } = simulation.txRequest;
        tx = await signer.sendTransaction({ ...sendRequest, gasLimit });
        if (onSubmit) onSubmit(tx);
        receipt = await tx.wait();
        debitCachedSourceBalance(sourceBalanceBeforeSend, getReceiptGasCost(receipt, gasLimit, gasOverrides));
      } catch (e) {
        if (e?.displayMessage) throw e;
        throw createTransferError(
          explainErc721TransferFailure(e, {
            destinationIsContract,
            method,
            contractInterface: contract.interface,
          }),
          e,
          buildErc721TransferDiagnostic({
            phase: 'send',
            contractAddress: normalizedContract,
            tokenId,
            fromAddress: normalizedFrom,
            destAddress: normalizedDest,
            ownerOfToken: ownerBeforeSend,
            signerAddress,
            destinationCheck,
            sourceBalanceContext: sourceBalanceBeforeSend,
            method,
            txRequest: simulation.txRequest,
            gasEstimateResult: simulation.gasEstimateResult,
            estimatedGas: simulation.estimatedGas,
            gasLimit,
            extra: {
              revertData: getRevertData(e),
              rpcMessage: e?.info?.error?.message || e?.message || null,
            },
            debug,
          })
        );
      }

      if (receipt && receipt.status === 0) throw new Error('transaction reverted on-chain');
      await verifyERC721Owner(contract, tokenId, normalizedDest, 'post-transfer verification failed: NFT did not arrive at the destination wallet');
      return { tx, receipt };
    }

    const contract = getCachedContract(
      context,
      `erc1155:${normalizedContract}:${signerAddress}`,
      () => new ethers.Contract(normalizedContract, ERC1155_TRANSFER_ABI, signer)
    );
    const neededAmount = typeof amount === 'bigint'
      ? amount
      : BigInt(amount != null ? amount : 1);
    const [sourceBefore, destBefore] = await Promise.all([
      contract.balanceOf(normalizedFrom, tokenId),
      contract.balanceOf(normalizedDest, tokenId),
    ]);
    if (sourceBefore < neededAmount) {
      throw new Error('NFT amount not in wallet');
    }
    await contract.safeTransferFrom.staticCall(
      normalizedFrom,
      normalizedDest,
      tokenId,
      neededAmount,
      '0x',
      gasOverrides
    );
    if (isOperationCancelled(cancellationToken)) {
      throw createOperationCancelledError();
    }
    if (dryRunEnabled) {
      return {
        tx: null,
        receipt: null,
        dryRun: true,
        plannedAction: {
          action: 'ERC-1155 transfer',
          from: normalizedFrom,
          to: normalizedDest,
          tokenId: String(tokenId),
          amount: neededAmount.toString(),
          estimatedGas: 'simulated',
        },
      };
    }
    const tx = await contract.safeTransferFrom(
      normalizedFrom,
      normalizedDest,
      tokenId,
      neededAmount,
      '0x',
      gasOverrides
    );
    if (onSubmit) onSubmit(tx);
    const receipt = await tx.wait();
    if (receipt && receipt.status === 0) throw new Error('transaction reverted on-chain');
    const [sourceAfter, destAfter] = await Promise.all([
      contract.balanceOf(normalizedFrom, tokenId),
      contract.balanceOf(normalizedDest, tokenId),
    ]);
    if (sourceAfter > sourceBefore - neededAmount || destAfter < destBefore + neededAmount) {
      throw new Error('post-transfer verification failed: NFT amount did not arrive at the destination wallet');
    }
    return { tx, receipt };
  } catch (e) {
    if (e?.displayMessage) throw e;
    const wrapped = createTransferError(normalizeErrorMessage(e), e, e?.diagnostic || null);
    if (isBurnOnTransferRisk(e)) {
      wrapped.burnOnTransferRisk = true;
      wrapped.burnRisk = e.burnRisk || null;
    }
    throw wrapped;
  }
}

module.exports = {
  ZERO_ADDRESS,
  DEAD_ADDRESS,
  ALLOW_BURN_ON_TRANSFER_OVERRIDE,
  BURN_ON_TRANSFER_WARNING,
  BURN_ON_TRANSFER_SKIP_REASON,
  getVerifiedBurnOnTransferRisk,
  assertNoVerifiedBurnOnTransfer,
  isBurnOnTransferRisk,
  assertSafeNftDestination,
  verifyERC721Owner,
  createNftTransferContext,
  sendSingleNFTWithVerification,
};
