const { ethers } = require('ethers');
const https = require('https');
const { resolveNetwork, makeProvider, getExplorerTxLink } = require('./networks');
const { getGasOverrides } = require('./disperse');
const { normalizeErrorMessage } = require('./resultUtils');
const { getOpenSeaBatchAvailability, batchTransferERC721ViaOpenSea, approveOpenSeaConduit } = require('./nftBatch');
const {
  assertNoVerifiedBurnOnTransfer,
  isBurnOnTransferRisk,
  BURN_ON_TRANSFER_SKIP_REASON,
  assertSafeNftDestination,
  verifyERC721Owner,
  createNftTransferContext,
  sendSingleNFTWithVerification,
} = require('./nftTransferUtils');
const { isDryRunMode } = require('./runtimeConfig');

// Extract Alchemy NFT API base from an RPC URL
function getAlchemyNftBase(rpcUrl) {
  const m = rpcUrl && rpcUrl.match(/^(https:\/\/[^/]+\.g\.alchemy\.com)\/v2\/([^/?]+)/);
  if (!m) return null;
  return `${m[1]}/nft/v3/${m[2]}`;
}

function getAlchemyNftBases(rpcUrls = []) {
  return [...new Set(rpcUrls.map(getAlchemyNftBase).filter(Boolean))];
}

// Fetch all token IDs for an owner+contract via Alchemy NFT API
function alchemyGetTokenIds(nftBase, ownerAddress, contractAddress) {
  return new Promise((resolve, reject) => {
    const url = `${nftBase}/getNFTsForOwner?owner=${ownerAddress}&contractAddresses[]=${contractAddress}&withMetadata=false&pageSize=100`;
    const timer = setTimeout(() => reject(new Error('alchemy timeout')), 10000);
    https.get(url, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        clearTimeout(timer);
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error("alchemy NFT API " + res.statusCode + ": " + data.slice(0, 120)));
          return;
        }
        try {
          const json = JSON.parse(data);
          resolve((json.ownedNfts || []).map(n => n.tokenId));
        } catch {
          reject(new Error("alchemy NFT API returned non-JSON: " + data.slice(0, 120)));
        }
      });
    }).on('error', e => { clearTimeout(timer); reject(e); });
  });
}

async function getAlchemyTokenIdsWithFallback(nftBases, ownerAddress, contractAddress) {
  let lastError = null;
  for (const nftBase of nftBases) {
    try {
      return await alchemyGetTokenIds(nftBase, ownerAddress, contractAddress);
    } catch (e) {
      lastError = e;
      debugNftLog("[NFT] alchemy failed for " + ownerAddress.slice(0, 8) + "...: " + e.message);
    }
  }
  if (lastError) throw lastError;
  return [];
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const NFT_PROGRESS_INTERVAL = 3;
const CANCELLED_REASON = 'Operation cancelled by user';
const DEBUG_NFT_TRANSFERS = String(process.env.DEBUG_NFT_TRANSFERS || '').toLowerCase() === 'true';
const NFT_TRANSFER_CONCURRENCY = Math.max(
  1,
  Math.min(5, Number(process.env.NFT_TRANSFER_CONCURRENCY || 3) || 3)
);

function debugNftLog(message) {
  if (DEBUG_NFT_TRANSFERS) console.log(message);
}

function isCancelled(cancellationToken) {
  return Boolean(cancellationToken?.isCancelled?.());
}

function pushCancelledTokens(results, transfer, tokenIds, startIndex = 0) {
  for (let i = startIndex; i < tokenIds.length; i++) {
    results.push({
      walletIndex: transfer.walletIndex,
      address: transfer.address,
      tokenId: tokenIds[i],
      status: 'skip',
      reason: CANCELLED_REASON,
    });
  }
}

async function mapWithConcurrency(items, concurrency, worker, cancellationToken) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (nextIndex < items.length) {
      if (isCancelled(cancellationToken)) break;
      const index = nextIndex++;
      results[index] = await worker(items[index], index);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, runWorker));
  return results.filter(Boolean);
}

function getSafeWalletTransferConcurrency(transfers) {
  const addresses = transfers.map((t) => String(t.address || '').toLowerCase());
  return new Set(addresses).size === addresses.length
    ? Math.min(NFT_TRANSFER_CONCURRENCY, transfers.length)
    : 1;
}

const ERC721_ABI = [
  'function name() view returns (string)',
  'function balanceOf(address owner) view returns (uint256)',
  'function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)',
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function supportsInterface(bytes4 interfaceId) view returns (bool)',
  'function transferFrom(address from, address to, uint256 tokenId)',
  'function safeTransferFrom(address from, address to, uint256 tokenId)',
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
];

const ERC1155_ABI = [
  'function name() view returns (string)',
  'function balanceOf(address account, uint256 id) view returns (uint256)',
  'function supportsInterface(bytes4 interfaceId) view returns (bool)',
  'function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)',
  'function safeBatchTransferFrom(address from, address to, uint256[] ids, uint256[] amounts, bytes data)',
];

const IFACE_ERC721  = '0x80ac58cd';
const IFACE_ERC1155 = '0xd9b67a26';
const TRANSFER_TOPIC = ethers.id('Transfer(address,address,uint256)');
const ERC721_IFACE = new ethers.Interface(ERC721_ABI);
const OWNER_OF_SELECTOR = '0x6352211e';
const BALANCE_OF_SELECTOR = '0x70a08231';
const OWNER_SCAN_MAX_SUPPLY = 20000;
const READ_TIMEOUT_MS = 5000;
const NFT_HOLDER_BALANCE_TIMEOUT_MS = Math.max(1000, Number(process.env.NFT_HOLDER_BALANCE_TIMEOUT_MS || 8000) || 8000);
const NFT_HOLDER_SCAN_CONCURRENCY = Math.max(1, Math.min(25, Number(process.env.NFT_HOLDER_SCAN_CONCURRENCY || 8) || 8));
const OWNER_SCAN_BATCH_SIZE = 50;
const OWNER_SCAN_MAX_TOKEN_ID = 20000;
const TEMPO_BANANA_CONTRACT = '0xffda662ab4e9edc03eafd2fe0fd7398a3b094c16';

function withReadTimeout(promise, label = 'RPC read', timeoutMs = READ_TIMEOUT_MS) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + ' timed out after ' + timeoutMs + 'ms')), timeoutMs);
  });
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    timeout,
  ]);
}

async function detectNFTType(contractAddress, provider) {
  const withTimeout = (promise) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), READ_TIMEOUT_MS)),
  ]);
  try {
    const c = new ethers.Contract(
      contractAddress,
      ['function supportsInterface(bytes4) view returns (bool)'],
      provider
    );
    const [is721, is1155] = await Promise.allSettled([
      withTimeout(c.supportsInterface(IFACE_ERC721)),
      withTimeout(c.supportsInterface(IFACE_ERC1155)),
    ]);
    if (is1155.status === 'fulfilled' && is1155.value) return 'ERC1155';
    if (is721.status  === 'fulfilled' && is721.value)  return 'ERC721';
  } catch {}
  return 'ERC721';
}

async function getCollectionName(contractAddress, provider) {
  const withTimeout = (promise) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), READ_TIMEOUT_MS)),
  ]);
  try {
    const c = new ethers.Contract(
      contractAddress,
      ['function name() view returns (string)'],
      provider
    );
    return await withTimeout(c.name());
  } catch {
    return `${contractAddress.slice(0, 6)}...${contractAddress.slice(-4)}`;
  }
}

function getLogProvider(networkName) {
  const net = resolveNetwork(networkName);
  if (!net) throw new Error(`Unknown network: ${networkName}`);
  const preferredUrl = net.rpcUrls.find((url) => !url.includes('alchemy.com')) || net.rpcUrls[0];
  return new ethers.JsonRpcProvider(preferredUrl, { name: net.name.toLowerCase(), chainId: net.chainId });
}

function getPreferredRpcUrl(networkName) {
  const net = resolveNetwork(networkName);
  if (!net) throw new Error(`Unknown network: ${networkName}`);
  return net.rpcUrls[0];
}

async function rpcCall(url, method, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(8000),
  });
  const json = await res.json();
  if (json.error) throw new Error(json.error.message || 'rpc error');
  return json.result;
}

function encodeBalanceOfData(address) {
    return BALANCE_OF_SELECTOR + address.toLowerCase().replace(/^0x/, "").padStart(64, "0");
}

function parseUint256Hex(value) {
  if (!value || value === "0x") return 0n;
  return BigInt(value);
}

async function getContractCodeFromRpcUrls(rpcUrls, contractAddress, cancellationToken) {
  let sawSuccess = false;
  for (const rpcUrl of rpcUrls || []) {
    if (isCancelled(cancellationToken)) return null;
    try {
      const code = await rpcCall(rpcUrl, "eth_getCode", [contractAddress, "latest"]);
      sawSuccess = true;
      if (code && code !== "0x") return code;
    } catch (e) {
      debugNftLog("[NFT] contract code check failed on " + rpcUrl + ": " + (e.message || e));
    }
  }
  return sawSuccess ? "0x" : null;
}

async function batchBalanceOf(url, contractAddress, wallets, cancellationToken) {
  const body = wallets.map((wallet, index) => ({
    jsonrpc: "2.0",
    id: index,
    method: "eth_call",
    params: [{ to: contractAddress, data: encodeBalanceOfData(wallet.address) }, "latest"],
  }));

  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(NFT_HOLDER_BALANCE_TIMEOUT_MS),
  });

  if (isCancelled(cancellationToken)) return [];
  if (res.status === 429) throw new Error("RPC rate limited balanceOf batch");
  if (!res.ok) throw new Error("RPC balanceOf batch HTTP " + res.status);

  const json = await res.json();
  if (!Array.isArray(json)) throw new Error("invalid balanceOf batch rpc response");

  const byId = new Map(json.map((entry) => [entry.id, entry]));
  return wallets.map((wallet, index) => {
    const entry = byId.get(index);
    if (!entry) return { wallet, error: "missing balanceOf batch response" };
    if (entry.error) return { wallet, error: entry.error.message || "balanceOf rpc error" };
    try {
      return { wallet, balance: parseUint256Hex(entry.result) };
    } catch (e) {
      return { wallet, error: e.message || "invalid balanceOf response" };
    }
  });
}

async function batchOwnerOf(url, contractAddress, tokenIds, cancellationToken) {
  const body = tokenIds.map((tokenId, index) => {
    const tokenHex = BigInt(tokenId).toString(16).padStart(64, '0');
    return {
      jsonrpc: '2.0',
      id: index,
      method: 'eth_call',
      params: [{ to: contractAddress, data: OWNER_OF_SELECTOR + tokenHex }, 'latest'],
    };
  });

  let json = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (isCancelled(cancellationToken)) return [];
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });

    if (res.status === 429) {
      if (isCancelled(cancellationToken)) return [];
      await sleep(250 * (attempt + 1));
      continue;
    }

    if (isCancelled(cancellationToken)) return [];
    json = await res.json();
    if (Array.isArray(json)) break;
    throw new Error('invalid batch rpc response');
  }

  if (!Array.isArray(json)) throw new Error('invalid batch rpc response');

  const byId = new Map(json.map((entry) => [entry.id, entry]));
  return tokenIds.map((tokenId, index) => {
    const entry = byId.get(index);
    if (!entry || entry.error || !entry.result || entry.result === '0x' || entry.result.length < 66) {
      return null;
    }
    try {
      return { tokenId, owner: ethers.getAddress('0x' + entry.result.slice(-40)) };
    } catch {
      return null;
    }
  });
}

// Fetch Transfer events in chunks to work around RPC block range limits
async function getTransferEventsChunked(logProvider, contractAddress, ownerAddress, fromBlock, toBlock, chunkSize = 2000, cancellationToken) {
  const ownerTopic = '0x000000000000000000000000' + ownerAddress.toLowerCase().slice(2);
  const allEvents = [];
  const timeoutMs = 8000;

  for (let start = fromBlock; start <= toBlock; start += chunkSize) {
    if (isCancelled(cancellationToken)) break;
    const end = Math.min(start + chunkSize - 1, toBlock);
    try {
      const logs = await Promise.race([
        logProvider.getLogs({
          address: contractAddress,
          fromBlock: start,
          toBlock: end,
          topics: [TRANSFER_TOPIC, null, ownerTopic],
        }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), timeoutMs)),
      ]);
      allEvents.push(...logs.map((log) => {
        try {
          return ERC721_IFACE.parseLog(log);
        } catch {
          return null;
        }
      }).filter(Boolean));
    } catch {
      // Skip chunks that fail (e.g. no data in range)
    }
  }
  return allEvents;
}

// Run async tasks with a concurrency limit
async function mapConcurrent(items, limit, fn, cancellationToken) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      if (isCancelled(cancellationToken)) break;
      const i = idx++;
      results[i] = await fn(items[i], i);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, worker);
  await Promise.all(workers);
  return results;
}

// ERC-721: get all token IDs owned by an address
async function getERC721TokenIds(contractAddress, ownerAddress, provider, networkName, cancellationToken) {
  const contract = new ethers.Contract(contractAddress, ERC721_ABI, provider);
  try {
    if (isCancelled(cancellationToken)) return [];
    debugNftLog(`[NFT]   balanceOf ${ownerAddress.slice(0,8)}...`);
    const balance = await contract.balanceOf(ownerAddress);
    debugNftLog(`[NFT]   balance = ${balance}`);
    if (balance === 0n) return [];

    // Try ERC721Enumerable first (most NFTs support this) — fetch all indices in parallel
    try {
      const indices = Array.from({ length: Number(balance) }, (_, i) => BigInt(i));
      debugNftLog(`[NFT]   tokenOfOwnerByIndex x${indices.length}...`);
      const results = await Promise.allSettled(
        indices.map(i => contract.tokenOfOwnerByIndex(ownerAddress, i))
      );
      debugNftLog(`[NFT]   enumerable done`);
      const fulfilled = results.filter(r => r.status === 'fulfilled');
      // If none succeeded, contract is non-enumerable — fall through to event scan
      if (fulfilled.length === 0) throw new Error('not enumerable');
      return fulfilled.map(r => r.value.toString());
    } catch {
      // Non-enumerable: scan Transfer events. Start with a narrow recent window,
      // then widen to full chain history if nothing found (handles fast-block chains
      // like Monad where 200K blocks = only ~5 hours of history).
      debugNftLog(`[NFT]   non-enumerable, trying chunked logs...`);
      let events = [];
      let currentBlock = 0;
      try {
        currentBlock = await provider.getBlockNumber();
        const narrowFrom = Math.max(0, currentBlock - 200000);
        const logScanProvider = getLogProvider(networkName);

        // 1. Narrow recent scan (fast)
        events = await getTransferEventsChunked(logScanProvider, contractAddress, ownerAddress, narrowFrom, currentBlock, 10000, cancellationToken);
        debugNftLog(`[NFT]   narrow scan got ${events.length} events`);

        // 2. If nothing found and there is more chain history, do a full chain scan
        if (events.length === 0 && narrowFrom > 0) {
          debugNftLog(`[NFT]   narrow scan empty, trying full chain scan (block 0..${currentBlock})...`);
          try {
            // Try one-shot getLogs first ? efficient for specific address+topic indexed queries
            const ownerTopic = '0x000000000000000000000000' + ownerAddress.toLowerCase().slice(2);
            const raw = await Promise.race([
              logScanProvider.getLogs({
                address: contractAddress,
                fromBlock: 0,
                toBlock: currentBlock,
                topics: [TRANSFER_TOPIC, null, ownerTopic],
              }),
              new Promise((_, reject) => setTimeout(() => reject(new Error('range too large')), 12000)),
            ]);
            events = raw.map(log => { try { return ERC721_IFACE.parseLog(log); } catch { return null; } }).filter(Boolean);
            debugNftLog(`[NFT]   one-shot full scan got ${events.length} events`);
          } catch (e) {
            // One-shot failed (RPC block range limit) ? fall back to large chunks
            debugNftLog(`[NFT]   one-shot failed (${e.message}), chunking from block 0...`);
            try {
              events = await getTransferEventsChunked(logScanProvider, contractAddress, ownerAddress, 0, narrowFrom - 1, 5000000, cancellationToken);
              debugNftLog(`[NFT]   chunked full scan got ${events.length} events`);
            } catch {
              events = [];
            }
          }
        }
      } catch {
        events = [];
      }

      const candidates = [...new Set(events.map(e => (e.args?.tokenId ?? e.args?.[2]).toString()))];

      // Verify current ownership in parallel
      const owned = [];
      await Promise.allSettled(
        candidates.map(async (tokenId) => {
          try {
            if (isCancelled(cancellationToken)) return;
            const owner = await contract.ownerOf(tokenId);
            if (owner.toLowerCase() === ownerAddress.toLowerCase()) owned.push(tokenId);
          } catch {}
        })
      );
      return owned;
    }
  } catch {
    return [];
  }
}

async function getERC721HoldersByOwnerScan(networkName, contractAddress, wallets, provider, onProgress, cancellationToken) {
  const contract = new ethers.Contract(contractAddress, ['function totalSupply() view returns (uint256)'], provider);
  let totalSupply;
  let noTotalSupply = false;
  try {
    totalSupply = Number(await contract.totalSupply());
  } catch {
    // No totalSupply() — scan up to OWNER_SCAN_MAX_TOKEN_ID (handles contracts with custom minting)
    noTotalSupply = true;
    totalSupply = OWNER_SCAN_MAX_TOKEN_ID;
  }

  if (!noTotalSupply && (!Number.isFinite(totalSupply) || totalSupply <= 0 || totalSupply > OWNER_SCAN_MAX_SUPPLY)) {
    return null;
  }

  const network = resolveNetwork(networkName);
  const rpcUrls = (network && network.rpcUrls && network.rpcUrls.length)
    ? [...network.rpcUrls]
    : [getPreferredRpcUrl(networkName)];

  const wanted = new Map(wallets.map((w) => [w.address.toLowerCase(), { ...w, tokenIds: [] }]));
  const allTokenIds = Array.from({ length: totalSupply }, (_, i) => i + 1);

  const batches = [];
  for (let i = 0; i < allTokenIds.length; i += OWNER_SCAN_BATCH_SIZE) {
    batches.push(allTokenIds.slice(i, i + OWNER_SCAN_BATCH_SIZE));
  }

  let scanned = 0;
  const failedBatchIndices = [];

  // Concurrent workers — one per RPC URL, spreading load across all private endpoints
  const concurrency = Math.min(rpcUrls.length, batches.length, 6);
  let nextBatch = 0;

  async function worker(rpcUrl) {
    while (true) {
      if (isCancelled(cancellationToken)) break;
      const myIdx = nextBatch++;
      if (myIdx >= batches.length) break;
      const batch = batches[myIdx];
      let results = null;
      // Try each URL before giving up on this batch
      for (let attempt = 0; attempt < rpcUrls.length; attempt++) {
        const url = rpcUrls[(rpcUrls.indexOf(rpcUrl) + attempt) % rpcUrls.length];
        try {
          results = await batchOwnerOf(url, contractAddress, batch, cancellationToken);
          break;
        } catch (e) {
          debugNftLog('[NFT] batch ' + myIdx + ' attempt ' + attempt + ' failed on ' + url.slice(0,40) + ': ' + e.message);
          if (attempt + 1 < rpcUrls.length) await sleep(80);
        }
      }
      if (results) {
        for (const result of results) {
          if (!result) continue;
          const hit = wanted.get(result.owner.toLowerCase());
          if (hit) hit.tokenIds.push(String(result.tokenId));
        }
      } else {
        failedBatchIndices.push(myIdx);
        debugNftLog('[NFT] batch ' + myIdx + ' FAILED on all ' + rpcUrls.length + ' URLs');
      }
      scanned += batch.length;
      if (onProgress) await onProgress(Math.min(scanned, totalSupply), totalSupply);
    }
  }

  await Promise.all(rpcUrls.slice(0, concurrency).map(url => worker(url)));

  // Final retry pass for any completely failed batches
  if (failedBatchIndices.length > 0 && !isCancelled(cancellationToken)) {
    debugNftLog('[NFT] Retrying ' + failedBatchIndices.length + ' failed batch(es)...');
    for (const idx of failedBatchIndices) {
      if (isCancelled(cancellationToken)) break;
      const batch = batches[idx];
      for (let attempt = 0; attempt < rpcUrls.length; attempt++) {
        const url = rpcUrls[attempt % rpcUrls.length];
        try {
          const results = await batchOwnerOf(url, contractAddress, batch, cancellationToken);
          if (results) {
            for (const result of results) {
              if (!result) continue;
              const hit = wanted.get(result.owner.toLowerCase());
              if (hit) hit.tokenIds.push(String(result.tokenId));
            }
          }
          break;
        } catch (e) {
          debugNftLog('[NFT] Retry batch ' + idx + ' failed: ' + e.message);
          await sleep(250);
        }
      }
    }
  }

  return [...wanted.values()]
    .filter((entry) => entry.tokenIds.length > 0)
    .map((entry) => ({ ...entry, amount: entry.tokenIds.length }));
}

async function getERC721HolderBalances(networkName, contractAddress, wallets, provider, onProgress, cancellationToken) {
  const network = resolveNetwork(networkName);
  let rpcUrls = network?.rpcUrls?.length ? [...network.rpcUrls] : [getPreferredRpcUrl(networkName)];
  const holders = [];
  const issues = [];
  let done = 0;
  const chunkSize = Math.max(1, Math.min(50, Number(process.env.NFT_HOLDER_BALANCE_BATCH_SIZE || 5) || 5));

  for (let i = 0; i < wallets.length; i += chunkSize) {
    if (isCancelled(cancellationToken)) break;
    const chunk = wallets.slice(i, i + chunkSize);
    if (onProgress) void Promise.resolve(onProgress(i + 1, wallets.length, "checking")).catch(() => {});

    let batchResults = null;
    let lastError = null;
    for (let rpcIndex = 0; rpcIndex < rpcUrls.length; rpcIndex++) {
      const rpcUrl = rpcUrls[rpcIndex];
      try {
        batchResults = await batchBalanceOf(rpcUrl, contractAddress, chunk, cancellationToken);
        lastError = null;
        if (rpcIndex > 0) rpcUrls = [rpcUrl, ...rpcUrls.filter((url) => url !== rpcUrl)];
        break;
      } catch (e) {
        lastError = e;
        debugNftLog("[NFT] balanceOf batch failed on " + rpcUrl + ": " + (e.message || e));
      }
    }

    if (!batchResults) {
      const error = normalizeErrorMessage(lastError || new Error("all RPC balanceOf batches failed"));
      for (const wallet of chunk) {
        const { walletIndex, address } = wallet;
        issues.push({ walletIndex, address, status: "fail", error: "ERC721 balanceOf batch failed: " + error, rawError: lastError?.message || error });
        done += 1;
        if (onProgress) await onProgress(done, wallets.length, "done");
      }
      continue;
    }

    for (const result of batchResults) {
      const { walletIndex, address, ...walletMeta } = result.wallet;
      if (result.error) {
        issues.push({ walletIndex, address, status: "fail", error: result.error, rawError: result.error });
      } else if (result.balance > 0n) {
        holders.push({
          walletIndex,
          address,
          ...walletMeta,
          tokenIds: [],
          amount: Number(result.balance),
          tokenIdsResolved: false,
        });
      }
      done += 1;
      if (onProgress) await onProgress(done, wallets.length, "done");
    }
  }

  return {
    holders: holders.sort((a, b) => a.walletIndex - b.walletIndex),
    issues,
  };
}

async function resolveERC721TokenIdsForWallets(networkName, contractAddress, wallets, provider, onProgress, cancellationToken) {
  // Strategy:
  // 1. Per-wallet parallel: Alchemy -> tokenOfOwnerByIndex -> Transfer event scan
  // 2. Fallback: batchOwnerOf scan of full token ID range (handles chains like Monad where
  //    getLogs is capped at 100 blocks and enumerable is unsupported)
  const network = resolveNetwork(networkName);
  const alchemyBases = getAlchemyNftBases(network && network.rpcUrls ? network.rpcUrls : []);
  // Networks with extreme getLogs limits (e.g. Monad: 100 blocks max) skip the event scan entirely
  const skipToOwnerScan = !!(network && network.useOwnerScanFirst);

  let completed = 0;
  const results = new Array(wallets.length).fill(null);

  if (!skipToOwnerScan) await mapConcurrent(wallets, NFT_HOLDER_SCAN_CONCURRENCY, async (wallet, i) => {
    if (isCancelled(cancellationToken)) return;
    try {
      let ids = [];
      // Try Alchemy first (fastest path)
      if (alchemyBases.length) {
        try {
          ids = await getAlchemyTokenIdsWithFallback(alchemyBases, wallet.address, contractAddress);
        } catch (e) {
          debugNftLog('[NFT] resolveTokenIds alchemy failed for ' + wallet.address.slice(0, 8) + ': ' + e.message);
        }
      }
      // Fall back to on-chain enumerable / Transfer-event scan
      if (ids.length === 0) {
        ids = await getERC721TokenIds(contractAddress, wallet.address, provider, networkName, cancellationToken);
      }
      results[i] = Object.assign({}, wallet, { tokenIds: ids, amount: ids.length || Number(wallet.amount || 0), tokenIdsResolved: true });
    } catch (e) {
      debugNftLog('[NFT] resolveTokenIds error for wallet ' + (wallet.walletIndex || '') + ': ' + e.message);
      results[i] = Object.assign({}, wallet, { tokenIds: [], amount: Number(wallet.amount || 0), tokenIdsResolved: true });
    }
    completed++;
    if (onProgress) await onProgress(completed, wallets.length);
  }, cancellationToken);

  // When skipToOwnerScan, initialize all wallets so the unresolved filter picks them up
  if (skipToOwnerScan) {
    for (let i = 0; i < wallets.length; i++) {
      if (!results[i]) {
        results[i] = Object.assign({}, wallets[i], { tokenIds: [], tokenIdsResolved: false });
      }
    }
  }
  // Fallback / primary: batchOwnerOf scan for wallets that still have no token IDs.
  // Primary for networks like Monad (useOwnerScanFirst) where getLogs is capped to tiny ranges;
  // fallback for others when event scan returns nothing.
  const unresolved = results.filter(function(r) { return r && r.tokenIds.length === 0 && Number(r.amount || 0) > 0; });
  if (unresolved.length > 0 && !isCancelled(cancellationToken)) {
    debugNftLog('[NFT] ' + unresolved.length + ' wallet(s) still unresolved, trying batchOwnerOf fallback...');
    try {
      const fallback = await getERC721HoldersByOwnerScan(networkName, contractAddress, unresolved, provider,
        onProgress ? function(done, total) { return onProgress(completed, wallets.length); } : null,
        cancellationToken
      );
      if (fallback) {
        for (const hit of fallback) {
          const idx = results.findIndex(function(r) { return r && r.address.toLowerCase() === hit.address.toLowerCase(); });
          if (idx >= 0) {
            results[idx] = Object.assign({}, results[idx], { tokenIds: hit.tokenIds, amount: hit.tokenIds.length || hit.amount, tokenIdsResolved: true });
            debugNftLog('[NFT] batchOwnerOf resolved wallet ' + hit.walletIndex + ': ' + hit.tokenIds.length + ' token(s)');
          }
        }
      }
    } catch (e) {
      debugNftLog('[NFT] batchOwnerOf fallback failed: ' + e.message);
    }
  }

  return results
    .filter(Boolean)
    .sort(function(a, b) { return (a.walletIndex || 0) - (b.walletIndex || 0); });
}

// ERC-1155: get balance of a specific token ID
async function getERC1155Amount(contractAddress, ownerAddress, tokenId, provider) {
  try {
    const contract = new ethers.Contract(contractAddress, ERC1155_ABI, provider);
    const bal = await withReadTimeout(
      contract.balanceOf(ownerAddress, tokenId),
      'ERC1155 balanceOf',
      NFT_HOLDER_BALANCE_TIMEOUT_MS
    );
    return Number(bal);
  } catch {
    return 0;
  }
}

async function isContractAddress(provider, address) {
  try {
    return (await provider.getCode(address)) !== '0x';
  } catch {
    return true;
  }
}

/**
 * Scan wallets in a tab for a specific NFT contract.
 * wallets: [{ index, address }]
 * tokenId:  only required for ERC-1155
 */
async function scanWalletsForNFT({ networkName, contractAddress, wallets, tokenId, onProgress, cancellationToken, fastHoldersOnly = false }) {
  const network = resolveNetwork(networkName);
  if (!network) throw new Error(`Unknown network: ${networkName}`);

  const provider = makeProvider(networkName);
  const contractCode = await getContractCodeFromRpcUrls(network.rpcUrls, contractAddress, cancellationToken);
  if (contractCode === "0x") {
    throw new Error("No contract found at " + contractAddress + " on " + network.name + ". Check the selected network.");
  }
  const [nftType, nftName] = await Promise.all([
    detectNFTType(contractAddress, provider),
    getCollectionName(contractAddress, provider),
  ]);

  // Use Alchemy NFT API if available — much faster and more reliable than event scanning
  const alchemyBases = getAlchemyNftBases(network.rpcUrls);
  debugNftLog("[NFT] alchemyBases: " + alchemyBases.length + ", nftType: " + nftType);

  if (nftType === 'ERC721' && fastHoldersOnly && alchemyBases.length) {
    const holders = [];
    const issues = [];
    let completed = 0;

    await mapConcurrent(wallets, NFT_HOLDER_SCAN_CONCURRENCY, async (wallet, i) => {
      const { walletIndex, address, ...walletMeta } = wallet;
      if (isCancelled(cancellationToken)) return;
      if (onProgress) void Promise.resolve(onProgress(i + 1, wallets.length, 'checking')).catch(() => {});
      try {
        const ids = await getAlchemyTokenIdsWithFallback(alchemyBases, address, contractAddress);
        if (ids.length > 0) {
          holders.push({ walletIndex, address, ...walletMeta, tokenIds: ids, amount: ids.length, tokenIdsResolved: true });
        }
      } catch (e) {
        const error = normalizeErrorMessage(e);
        issues.push({ walletIndex, address, status: 'fail', error, rawError: e.message });
        debugNftLog('[NFT] wallet ' + walletIndex + ' alchemy holder check error: ' + error);
      }
      completed += 1;
      if (onProgress) await onProgress(completed, wallets.length, 'done');
    }, cancellationToken);

    if (holders.length > 0 || issues.length < wallets.length) {
      return { nftName, nftType, contractAddress, holders, issues, cancelled: isCancelled(cancellationToken) };
    }
    debugNftLog('[NFT] all Alchemy holder checks failed; falling back to RPC balanceOf batches');
  }

  if (nftType === 'ERC721' && (fastHoldersOnly || networkName === 'tempo')) {
    const { holders, issues } = await getERC721HolderBalances(networkName, contractAddress, wallets, provider, onProgress, cancellationToken);
    return { nftName, nftType, contractAddress, holders, issues, cancelled: isCancelled(cancellationToken) };
  }

  const holders = [];
  const issues = [];
  let completed = 0;

  await mapConcurrent(wallets, NFT_HOLDER_SCAN_CONCURRENCY, async (wallet, i) => {
    const { walletIndex, address, ...walletMeta } = wallet;
    if (isCancelled(cancellationToken)) return;
    if (onProgress) void Promise.resolve(onProgress(i + 1, wallets.length, 'checking')).catch(() => {});
    debugNftLog(`[NFT] wallet ${walletIndex} start`);
    try {
      if (nftType === 'ERC1155') {
        const amt = await getERC1155Amount(contractAddress, address, tokenId, provider);
        if (amt > 0) holders.push({ walletIndex, address, ...walletMeta, tokenIds: [tokenId.toString()], amount: amt });
      } else if (alchemyBases.length) {
        let ids = [];
        try {
          ids = await getAlchemyTokenIdsWithFallback(alchemyBases, address, contractAddress);
          debugNftLog("[NFT] wallet " + walletIndex + " alchemy got " + ids.length + " ids");
        } catch (alchemyError) {
          debugNftLog("[NFT] wallet " + walletIndex + " alchemy unavailable: " + alchemyError.message);
        }
        if (ids.length === 0) {
          ids = await getERC721TokenIds(contractAddress, address, provider, networkName, cancellationToken);
          debugNftLog("[NFT] wallet " + walletIndex + " fallback got " + ids.length + " ids");
        }
        if (ids.length > 0) {
          holders.push({ walletIndex, address, ...walletMeta, tokenIds: ids, amount: ids.length, tokenIdsResolved: true });
        } else {
          // IDs not found via Alchemy/events — check raw balance (ownerScan will resolve below)
          try {
            const _bal = await new ethers.Contract(contractAddress, ['function balanceOf(address) view returns (uint256)'], provider).balanceOf(address);
            if (Number(_bal) > 0) holders.push({ walletIndex, address, ...walletMeta, tokenIds: [], amount: Number(_bal), tokenIdsResolved: false });
          } catch {}
        }
      } else {
        // Fallback: on-chain enumerable or event scan
        const ids = await getERC721TokenIds(contractAddress, address, provider, networkName, cancellationToken);
        if (ids.length > 0) {
          holders.push({ walletIndex, address, ...walletMeta, tokenIds: ids, amount: ids.length, tokenIdsResolved: true });
        } else {
          // IDs not found — check raw balance (ownerScan will resolve below)
          try {
            const _bal = await new ethers.Contract(contractAddress, ['function balanceOf(address) view returns (uint256)'], provider).balanceOf(address);
            if (Number(_bal) > 0) holders.push({ walletIndex, address, ...walletMeta, tokenIds: [], amount: Number(_bal), tokenIdsResolved: false });
          } catch {}
        }
      }
    } catch (e) {
      const error = normalizeErrorMessage(e);
      issues.push({ walletIndex, address, status: 'fail', error, rawError: e.message });
      debugNftLog(`[NFT] wallet ${walletIndex} error: ${error}`);
    }
    completed++;
    debugNftLog(`[NFT] wallet ${walletIndex} done (${completed}/${wallets.length})`);
    if (onProgress) await onProgress(completed, wallets.length, 'done');
  }, cancellationToken);

  // Phase 2: ownerScan for wallets that have balance but unresolved token IDs
  // (covers contracts with no totalSupply / non-standard events like custom claim contracts)
  const _unresolvedScan = holders.filter(h => !h.tokenIdsResolved && h.amount > 0);
  if (_unresolvedScan.length > 0 && !isCancelled(cancellationToken)) {
    debugNftLog('[NFT] ' + _unresolvedScan.length + ' wallet(s) have balance but no token IDs — trying ownerScan...');
    try {
      const _fallback = await getERC721HoldersByOwnerScan(networkName, contractAddress, _unresolvedScan, provider, null, cancellationToken);
      if (_fallback) {
        for (const _hit of _fallback) {
          const _idx = holders.findIndex(h => h.address.toLowerCase() === _hit.address.toLowerCase());
          if (_idx >= 0) {
            holders[_idx] = Object.assign({}, holders[_idx], {
              tokenIds: _hit.tokenIds,
              amount: _hit.tokenIds.length || holders[_idx].amount,
              tokenIdsResolved: true,
            });
            debugNftLog('[NFT] ownerScan resolved wallet ' + _hit.walletIndex + ': ' + _hit.tokenIds.length + ' token(s)');
          }
        }
      }
    } catch (_e) {
      debugNftLog('[NFT] ownerScan phase2 failed: ' + _e.message);
    }
  }

  return { nftName, nftType, contractAddress, holders, issues, cancelled: isCancelled(cancellationToken) };
}

/**
 * Transfer NFTs from multiple wallets to one destination.
 * transfers: [{ walletIndex, address, privateKey, tokenIds }]
 */
async function transferNFTs({ networkName, contractAddress, nftType, transfers, destAddress, gasSpeed, onProgress, allowBurnOnTransfer = false, cancellationToken, provider: injectedProvider = null, dryRun = isDryRunMode() }) {
  const network = resolveNetwork(networkName);
  if (!network) throw new Error(`Unknown network: ${networkName}`);

  const provider = injectedProvider || makeProvider(networkName);
  const transferContext = createNftTransferContext();
  const concurrency = getSafeWalletTransferConcurrency(transfers);
  const dryRunEnabled = Boolean(dryRun);
  const collectionName = await getCollectionName(contractAddress, provider);

  if (onProgress && transfers.length > 1 && concurrency > 1) {
    onProgress(`Processing ${transfers.length} wallets (${concurrency} at a time)...`);
  }

  async function processTransfer(t) {
    const walletResults = [];
    const txProvider = injectedProvider || makeProvider(networkName);
    if (isCancelled(cancellationToken)) {
      pushCancelledTokens(walletResults, t, t.tokenIds || [undefined], 0);
      return walletResults;
    }
    const signer       = new ethers.Wallet(t.privateKey, txProvider);
    const gasOverrides = await getGasOverrides(txProvider, gasSpeed, networkName);
    const erc721       = nftType === 'ERC721' ? new ethers.Contract(contractAddress, ERC721_ABI, signer) : null;
    const erc1155      = nftType === 'ERC1155' ? new ethers.Contract(contractAddress, ERC1155_ABI, signer) : null;
    let normalizedDest;

    try {
      ({ normalizedDest } = assertSafeNftDestination({
        contractAddress,
        fromAddress: t.address,
        destAddress,
      }));
      await assertNoVerifiedBurnOnTransfer(txProvider, contractAddress, { allowBurnOnTransfer });
    } catch (e) {
      const burnRisk = isBurnOnTransferRisk(e);
      const error = burnRisk ? BURN_ON_TRANSFER_SKIP_REASON : normalizeErrorMessage(e);
      const tokenIds = t.tokenIds?.length ? t.tokenIds : [undefined];
      for (const tokenId of tokenIds) {
        walletResults.push({
          walletIndex: t.walletIndex,
          tokenId,
          status: burnRisk ? 'skip' : 'fail',
          reason: burnRisk ? error : undefined,
          error: burnRisk ? undefined : error,
          burnRisk: burnRisk ? true : undefined,
        });
      }
      if (onProgress) onProgress(`${burnRisk ? '🛡' : '❌'} Wallet ${t.walletIndex}: ${burnRisk ? 'Blocked for safety' : error}`);
      return walletResults;
    }

    if (nftType === 'ERC1155' && t.tokenIds.length > 1) {
      if (isCancelled(cancellationToken)) {
        pushCancelledTokens(walletResults, t, t.tokenIds, 0);
        return walletResults;
      }
      const amounts = t.amounts && t.amounts.length === t.tokenIds.length
        ? t.amounts
        : t.tokenIds.map(() => 1);
      if (onProgress) onProgress(`Batch sending ${t.tokenIds.length} NFTs from Wallet ${t.walletIndex}...`);
      try {
        if (dryRunEnabled) {
          if (onProgress) {
            onProgress(
              `🧪 Planned ERC-1155 batch from Wallet ${t.walletIndex}\n` +
              `• From: ${t.address}\n` +
              `• To: ${normalizedDest}\n` +
              `• Token IDs: ${t.tokenIds.slice(0, 10).join(', ')}${t.tokenIds.length > 10 ? ` ... +${t.tokenIds.length - 10}` : ''}`
            );
          }
          for (let i = 0; i < t.tokenIds.length; i++) {
            walletResults.push({
              walletIndex: t.walletIndex,
              tokenId: t.tokenIds[i],
              status: 'dry-run',
              plan: {
                action: 'ERC-1155 batch transfer',
                from: t.address,
                to: normalizedDest,
                amount: String(amounts[i]),
                symbol: 'ERC-1155',
                estimatedGas: 'batch simulation',
              },
            });
          }
          cancellationToken?.recordCompleted?.(t.tokenIds.length);
          return walletResults;
        }
        const tx = await erc1155.safeBatchTransferFrom(
          t.address, normalizedDest, t.tokenIds, amounts, '0x', gasOverrides
        );
        const receipt = await tx.wait();
        if (receipt && receipt.status === 0) throw new Error('Transaction reverted on-chain');
        const { url, text: linkText } = getExplorerTxLink(network, tx.hash);
        for (let i = 0; i < t.tokenIds.length; i++) {
          walletResults.push({ walletIndex: t.walletIndex, tokenId: t.tokenIds[i], status: 'ok', hash: tx.hash, url });
        }
        cancellationToken?.recordCompleted?.(t.tokenIds.length);
        if (onProgress) onProgress(`✅ Batch from Wallet ${t.walletIndex}\n${linkText}`);
        return walletResults;
      } catch (e) {
        if (onProgress) onProgress(`⚠️ Batch failed for Wallet ${t.walletIndex}, falling back to single transfers: ${normalizeErrorMessage(e)}`);
      }
    }

    if (nftType === 'ERC721' && t.tokenIds.length > 1) {
      if (isCancelled(cancellationToken)) {
        pushCancelledTokens(walletResults, t, t.tokenIds, 0);
        return walletResults;
      }
      let batchAvailability = await getOpenSeaBatchAvailability({
        provider: txProvider,
        contractAddress,
        ownerAddress: t.address,
      });

      if (!batchAvailability.available && batchAvailability.reason === 'OpenSea conduit is not approved for this collection' && !dryRunEnabled) {
        try {
          if (onProgress) onProgress(`Wallet ${t.walletIndex}: approving OpenSea conduit for batch transfer...`);
          const approveTx = await approveOpenSeaConduit({ signer, contractAddress, gasOverrides });
          if (onProgress) onProgress(`Wallet ${t.walletIndex}: waiting for approval confirmation...`);
          const approveReceipt = await approveTx.wait();
          if (approveReceipt && approveReceipt.status === 0) throw new Error('Approval tx reverted');
          batchAvailability = { available: true };
          if (onProgress) onProgress(`Wallet ${t.walletIndex}: conduit approved, proceeding with batch`);
        } catch (e) {
          if (onProgress) onProgress(`Wallet ${t.walletIndex}: conduit approval failed (${normalizeErrorMessage(e)}), falling back to direct transfers`);
        }
      }

      if (batchAvailability.available) {
        if (onProgress) onProgress(`Batch sending ${t.tokenIds.length} ERC-721 NFTs from Wallet ${t.walletIndex}...`);
        try {
          if (dryRunEnabled) {
            if (onProgress) {
              onProgress(
                `🧪 Planned ERC-721 batch from Wallet ${t.walletIndex}\n` +
                `• From: ${t.address}\n` +
                `• To: ${normalizedDest}\n` +
                `• Token IDs: ${t.tokenIds.slice(0, 10).join(', ')}${t.tokenIds.length > 10 ? ` ... +${t.tokenIds.length - 10}` : ''}`
              );
            }
            for (const tokenId of t.tokenIds) {
              walletResults.push({
                walletIndex: t.walletIndex,
                tokenId,
                status: 'dry-run',
                collection: collectionName,
                plan: {
                  action: 'ERC-721 batch transfer',
                  from: t.address,
                  to: normalizedDest,
                  amount: `#${tokenId}`,
                  symbol: collectionName,
                  estimatedGas: 'batch simulation',
                },
              });
            }
            cancellationToken?.recordCompleted?.(t.tokenIds.length);
            return walletResults;
          }
          const tx = await batchTransferERC721ViaOpenSea({
            signer,
            contractAddress,
            tokenIds: t.tokenIds,
            destAddress: normalizedDest,
            gasOverrides,
            validateERC721Receiver: true,
          });
          const receipt = await tx.wait();
          if (receipt && receipt.status === 0) throw new Error('Transaction reverted on-chain');
          for (const tokenId of t.tokenIds) {
            await verifyERC721Owner(
              erc721,
              tokenId,
              normalizedDest,
              'post-transfer batch verification failed: NFT did not arrive at the destination wallet'
            );
          }
          const { url, text: linkText } = getExplorerTxLink(network, tx.hash);
          for (const tokenId of t.tokenIds) {
            walletResults.push({ walletIndex: t.walletIndex, tokenId, status: 'ok', hash: tx.hash, url });
          }
          cancellationToken?.recordCompleted?.(t.tokenIds.length);
          if (onProgress) onProgress(`✅ ERC-721 batch from Wallet ${t.walletIndex}\n${linkText}`);
          return walletResults;
        } catch (e) {
          if (onProgress) onProgress(`⚠️ ERC-721 batch failed for Wallet ${t.walletIndex}, retrying one by one: ${normalizeErrorMessage(e)}`);
        }
      } else if (onProgress) {
        onProgress(`ℹ️ Wallet ${t.walletIndex}: ERC-721 batch unavailable, falling back to direct owner transfers (${batchAvailability.reason})`);
      }
    }

    for (let tokenIndex = 0; tokenIndex < t.tokenIds.length; tokenIndex++) {
      if (isCancelled(cancellationToken)) {
        pushCancelledTokens(walletResults, t, t.tokenIds, tokenIndex);
        break;
      }
      const tokenId = t.tokenIds[tokenIndex];
      const tokenPosition = tokenIndex + 1;
      const shouldReportProgress = tokenIndex === 0 ||
        tokenPosition === t.tokenIds.length ||
        tokenPosition % NFT_PROGRESS_INTERVAL === 0;
      if (onProgress && shouldReportProgress) {
        onProgress(`Wallet ${t.walletIndex}: sending ${tokenPosition}/${t.tokenIds.length} NFT(s)...`);
      }
      try {
        const transferResult = await sendSingleNFTWithVerification({
          signer,
          contractAddress,
          nftType,
          fromAddress: t.address,
          destAddress: normalizedDest,
          tokenId,
          amount: t.amount != null ? t.amount : 1,
          gasOverrides,
          transferContext,
          allowBurnOnTransfer,
          cancellationToken,
          dryRun: dryRunEnabled,
          onSubmit: dryRunEnabled ? null : (tx) => {
            if (onProgress) {
              const { url } = getExplorerTxLink(network, tx.hash);
              onProgress(`⏳ #${tokenId} from Wallet ${t.walletIndex} submitted\n🔗 ${url || tx.hash}`);
            }
          },
        });
        if (dryRunEnabled) {
          walletResults.push({
            walletIndex: t.walletIndex,
            tokenId,
            status: 'dry-run',
            collection: collectionName,
            plan: {
              action: 'ERC-721 transfer',
              from: t.address,
              to: normalizedDest,
              amount: `#${tokenId}`,
              symbol: collectionName,
              estimatedGas: transferResult?.plannedAction?.estimatedGas || 'simulated',
            },
          });
          cancellationToken?.recordCompleted?.();
          if (onProgress && t.tokenIds.length === 1) onProgress(`🧪 Planned #${tokenId} from Wallet ${t.walletIndex}`);
        } else {
          const txHash = transferResult?.tx?.hash || transferResult?.receipt?.transactionHash;
          const { url, text: linkText } = getExplorerTxLink(network, txHash);
          walletResults.push({ walletIndex: t.walletIndex, tokenId, status: 'ok', hash: txHash, url });
          cancellationToken?.recordCompleted?.();
          if (onProgress && t.tokenIds.length === 1) onProgress(`✅ #${tokenId} from Wallet ${t.walletIndex}\n${linkText}`);
        }
      } catch (e) {
        if (e?.operationCancelled) {
          walletResults.push({ walletIndex: t.walletIndex, tokenId, status: 'skip', reason: CANCELLED_REASON });
          pushCancelledTokens(walletResults, t, t.tokenIds, tokenIndex + 1);
          break;
        }
        const error = normalizeErrorMessage(e);
        walletResults.push({ walletIndex: t.walletIndex, tokenId, status: 'fail', error, rawError: e.rawError || e.message, diagnostic: e.diagnostic || null });
        if (onProgress) onProgress(`❌ #${tokenId} from Wallet ${t.walletIndex}: ${error}`);
      }
    }

    return walletResults;
  }

  const groupedResults = await mapWithConcurrency(transfers, concurrency, processTransfer, cancellationToken);
  if (isCancelled(cancellationToken)) {
    const attemptedWallets = new Set(groupedResults.flat().map((r) => r.walletIndex));
    for (const t of transfers) {
      if (!attemptedWallets.has(t.walletIndex)) {
        groupedResults.push(t.tokenIds.map((tokenId) => ({
          walletIndex: t.walletIndex,
          address: t.address,
          tokenId,
          status: 'skip',
          reason: CANCELLED_REASON,
        })));
      }
    }
  }
  return groupedResults.flat();
}

module.exports = { scanWalletsForNFT, transferNFTs, detectNFTType, resolveERC721TokenIdsForWallets };
