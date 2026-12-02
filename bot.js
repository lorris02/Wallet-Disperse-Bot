const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const { Telegraf, Markup } = require('telegraf');
const { ethers } = require('ethers');
const { parse: parseCsv } = require('csv-parse/sync');
const fs = require('fs');
const crypto = require('crypto');

// ─── Single-instance guard (PID file) ────────────────────────────────────────
const LOCAL_PID_FILE = path.join(__dirname, 'bot.pid');
const STARTUP_LOCK_TIMEOUT_MS = 10000;
const STARTUP_CONFLICT_EXIT_CODE = 75;
let isBotRunning = false;
let isShuttingDown = false;

function getPidFiles() {
  const files = [LOCAL_PID_FILE];
  const botId = (process.env.TELEGRAM_BOT_TOKEN || '').split(':')[0].trim();
  if (botId) {
    files.unshift(path.join('/tmp', `walletdisperse-${botId}.pid`));
  }
  return [...new Set(files)];
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function getProcessCmdline(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
  } catch {
    return '';
  }
}

function isSameBotProcess(pid) {
  if (!pid || pid === process.pid || !processExists(pid)) return false;
  return getProcessCmdline(pid).includes(path.basename(__filename));
}

async function acquirePidLock() {
  const seenPids = new Set();
  for (const pidFile of getPidFiles()) {
    if (!fs.existsSync(pidFile)) continue;

    const oldPid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
    if (!oldPid || oldPid === process.pid || seenPids.has(oldPid)) continue;
    seenPids.add(oldPid);

    if (processExists(oldPid)) {
      if (!isSameBotProcess(oldPid)) {
        console.warn(`[startup] ${pidFile} points to unrelated process ${oldPid}; replacing stale lock`);
      } else {
        console.log(`[startup] Stopping previous bot instance ${oldPid}...`);
        try { process.kill(oldPid, 'SIGTERM'); } catch {}

        const deadline = Date.now() + STARTUP_LOCK_TIMEOUT_MS;
        while (processExists(oldPid) && Date.now() < deadline) {
          await sleep(250);
        }

        if (processExists(oldPid)) {
          throw new Error(`Previous bot instance ${oldPid} did not exit after ${STARTUP_LOCK_TIMEOUT_MS / 1000}s`);
        }
      }
    }
  }

  for (const pidFile of getPidFiles()) {
    fs.writeFileSync(pidFile, String(process.pid));
  }
}

function releasePidLock() {
  for (const pidFile of getPidFiles()) {
    try {
      if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() === String(process.pid)) {
        fs.unlinkSync(pidFile);
      }
    } catch {}
  }
}

process.once('exit', releasePidLock);

const https = require('https');
const {
  NETWORKS,
  resolveNetwork,
  getNativeTokenLabel,
  makeProvider,
  getNativeBalance,
  getExplorerTxLink,
} = require('./networks');
const storage = require('./storage');
const { generateWallets } = require('./walletGen');
const { generateSolanaWallets, solanaWalletFromPrivateKey, isValidSolanaAddress, isValidSolanaPrivateKey } = require("./solanaWalletGen");
const { disperseSOL, getSolBalance, makeConnection, LAMPORTS_PER_SOL: SOL_LAMPORTS } = require("./solanaDisperse");
const { disperseToWallets, getGasOverrides } = require('./disperse');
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
  getDisperseAmountInput,
  getDisperseExpectedInputType,
  getDisperseWalletCount,
  parseDisperseUsdAmountInput,
  parseDisperseTokenAmountInput,
  scrubDisperseStateForLog,
  validateDispersePreflightState,
} = require('./disperseSession');
const { inspectErc20Token, preflightErc20Transfer, formatTransferDebugDetails } = require('./tokenUtils');
const { scanWalletsForNFT, transferNFTs, detectNFTType, resolveERC721TokenIdsForWallets } = require('./nft');
const {
  sendSingleNFTWithVerification,
  getVerifiedBurnOnTransferRisk,
  ALLOW_BURN_ON_TRANSFER_OVERRIDE,
  BURN_ON_TRANSFER_WARNING,
  BURN_ON_TRANSFER_SKIP_REASON,
} = require('./nftTransferUtils');
const { checkGasHealth, topUpGas, sweepNative, sweepERC20, sweepNFTs } = require('./sweep');
const autoDisperse = require('./autoDisperse');
const { getSession, setSession, clearSession, startSession } = require('./session');
const { buildWalletOutcomeReport, buildDryRunOutcomeReport, normalizeErrorMessage } = require('./resultUtils');
const { startJob, getActiveJob, cancelJob, finishJob } = require('./jobManager');
const { isDryRunMode, isSimulationOverrideEnabled, isDebugTokenTransfersEnabled } = require('./runtimeConfig');

const DRY_RUN_MODE = isDryRunMode();
const SIMULATION_OVERRIDE_ENABLED = isSimulationOverrideEnabled();
const DEBUG_TOKEN_TRANSFERS = isDebugTokenTransfersEnabled();
const DRY_RUN_TEXT = 'Dry run complete — no transactions sent.';
const MODE_TEXT = DRY_RUN_MODE ? 'DRY RUN MODE' : 'LIVE MODE';

// ─── CoinGecko price lookup ───────────────────────────────────────────────────
const NATIVE_COIN_ID = {
  ethereum:    'ethereum',
  base:        'ethereum',
  bsc:         'binancecoin',
  polygon:     'matic-network',
  arbitrum:    'ethereum',
  optimism:    'ethereum',
  avalanche:   'avalanche-2',
  fantom:      'fantom',
  megaeth:     'ethereum',
  apechain:    'apecoin',
  abstract:    'ethereum',
  ink:         'ethereum',
  monad:       'monad-network',
  berachain:   'berachain-bera',
  blast:       'ethereum',
  linea:       'ethereum',
  zora:        'ethereum',
  sei:         'sei-network',
  hyperliquid: 'hyperliquid',
  tao:         'bittensor',
};

const HTTP_TIMEOUT_MS = Math.max(1000, Number(process.env.HTTP_TIMEOUT_MS) || 4000);
const NATIVE_PRICE_CACHE_TTL_MS = Math.max(10000, Number(process.env.NATIVE_PRICE_CACHE_TTL_MS) || 60000);
const BALANCE_RPC_TIMEOUT_MS = Math.max(1000, Number(process.env.BALANCE_RPC_TIMEOUT_MS) || 2500);
const BALANCE_SCAN_BATCH_SIZE = Math.max(1, Number(process.env.BALANCE_SCAN_BATCH_SIZE) || 5);
const OPERATION_CANCELLED_TEXT = 'Operation cancelled by user';
const NFT_TRANSFER_JOB_TIMEOUT_MS = Math.max(
  60000,
  Number(process.env.NFT_TRANSFER_JOB_TIMEOUT_MS) || 10 * 60 * 1000
);

const balanceProviderCache = new Map();

function cancelKeyboard() {
  return Markup.inlineKeyboard([[Markup.button.callback('🛑 Cancel', 'job:cancel')]]);
}
function createConfirmId() {
  return crypto.randomBytes(6).toString('hex');
}


async function startOperationJob(ctx, type) {
  const existing = getActiveJob({ chatId: ctx.chat.id, userId: ctx.from.id });
  if (existing) {
    await respond(ctx, `⏳ A ${existing.type} job is already running.

Tap 🛑 Cancel or send /cancel before starting another.`);
    return null;
  }
  return startJob({ chatId: ctx.chat.id, userId: ctx.from.id, type });
}

function isJobCancelled(job) {
  return Boolean(job?.token?.isCancelled?.());
}

async function withJobTimeout(promise, job, timeoutMs, reason) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          cancelJob({ chatId: job.chatId, userId: job.userId, reason });
          const error = new Error(reason);
          error.operationTimeout = true;
          reject(error);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function countCompleted(results = []) {
  return results.filter((r) => r.status === 'ok').length;
}

function countSkipped(results = []) {
  return results.filter((r) => r.status === 'skip').length;
}

function countFailed(results = []) {
  return results.filter((r) => r.status === 'fail').length;
}

function buildCancellationCountSummary({ completed = 0, skipped = 0, failed = 0, txLinks = [] } = {}) {
  const links = txLinks
    .filter(Boolean)
    .slice(0, 25)
    .map((url) => `• ${url}`)
    .join('\n');
  return (
    `${OPERATION_CANCELLED_TEXT}\n\n` +
    `✅ Completed: ${completed}\n` +
    `⏭ Skipped/not attempted: ${skipped}\n` +
    `❌ Failed: ${failed}` +
    (links ? `\n\nTx links already sent:\n${links}` : '')
  );
}

function buildCancellationSummary(results = []) {
  const txLinks = results
    .filter((r) => r.status === 'ok' && r.url)
    .map((r) => r.url);
  return buildCancellationCountSummary({
    completed: countCompleted(results),
    skipped: countSkipped(results),
    failed: countFailed(results),
    txLinks,
  });
}

function formatTokenSweepFailureLine(result) {
  const d = result?.diagnostics || {};
  const s = result?.simulation || {};
  const staticStatus = s.staticCallError
    ? `failed (${s.staticCallError})`
    : (s.staticCallResult != null ? `success (${s.staticCallResult})` : 'unknown');
  const estimateStatus = s.estimateGasError
    ? `failed (${s.estimateGasError})`
    : (s.estimateGasResult != null ? `success (${s.estimateGasResult})` : 'unknown');
  const providerStatus = s.providerCallError
    ? `failed (${s.providerCallError})`
    : (s.providerCallResult != null ? `success (${s.providerCallResult})` : 'unknown');
  const reason = normalizeErrorMessage(result.error || result.reason || 'failed');
  return [
    `• Wallet ${result.walletIndex}: ${reason}`,
    `  - source wallet address: ${d.sourceWalletAddress || result.address || 'n/a'}`,
    `  - signer address: ${d.sourceSignerAddress || 'n/a'}`,
    `  - signerEqualsSource: ${d.signerMatchesSource ? 'true' : 'false'}`,
    `  - destination address: ${d.destinationAddress || 'n/a'}`,
    `  - token contract address: ${d.tokenAddress || 'n/a'}`,
    `  - token name/symbol/decimals: ${d.tokenName || 'unknown'} / ${d.tokenSymbol || 'unknown'} / ${d.tokenDecimals ?? 'unknown'}`,
    `  - raw token balance: ${String(d.sourceTokenBalanceRaw ?? 0n)}`,
    `  - formatted token balance: ${d.sourceTokenBalanceFormatted || '0'} ${d.tokenSymbol || 'TOKEN'}`,
    `  - Base ETH gas balance: ${d.sourceNativeBalanceFormatted || '0'} ${d.gasTokenLabel || 'ETH'}`,
    `  - estimated gas for transfer: ${d.estimatedGasUnits != null ? d.estimatedGasUnits.toString() : 'unknown'}`,
    `  - estimated gas cost in ETH: ${d.estimatedGasCostFormatted || 'unknown'} ${d.gasTokenLabel || 'ETH'}`,
    `  - amount being swept raw: ${String(d.amountRaw ?? 0n)}`,
    `  - amount being swept formatted: ${d.amountFormatted || 'unknown'} ${d.tokenSymbol || 'TOKEN'}`,
    `  - method used: ${d.method || 'transfer(address,uint256)'}`,
    `  - transfer calldata selector: ${d.transferCalldataSelector || 'n/a'}`,
    `  - staticCall result: ${staticStatus}`,
    `  - estimateGas result: ${estimateStatus}`,
    `  - raw provider.call result: ${providerStatus}`,
    `  - decoded revert reason: ${s.decodedRevertReason || d.simulationReason || 'none'}`,
  ].join('\n');
}

function formatTokenSweepFailureDebugBlock(result) {
  if (result?.debug) return result.debug;
  return formatTransferDebugDetails(result);
}

function pushNotAttempted(results, wallets, reason = OPERATION_CANCELLED_TEXT, extra = {}) {
  for (const wallet of wallets || []) {
    results.push({
      walletIndex: wallet.walletIndex,
      address: wallet.address,
      status: 'skip',
      reason,
      ...extra,
    });
  }
}
let nativePriceCache = { value: {}, expiresAt: 0, pending: null };

function httpsGet(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'WalletDisperse/1.0' } }, (res) => {
      let raw = '';
      if (res.statusCode && res.statusCode >= 400) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      res.on('data', (c) => (raw += c));
      res.on('end', () => { try { resolve(JSON.parse(raw)); } catch { reject(new Error('Bad JSON')); } });
    });
    req.setTimeout(HTTP_TIMEOUT_MS, () => req.destroy(new Error(`HTTP timeout after ${HTTP_TIMEOUT_MS}ms`)));
    req.on('error', reject);
  });
}

function withTimeout(promise, ms, createError) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(createError()), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function getBalanceProvider(networkKey) {
  if (!balanceProviderCache.has(networkKey)) {
    balanceProviderCache.set(networkKey, makeProvider(networkKey));
  }
  return balanceProviderCache.get(networkKey);
}

function createBalanceTimeoutError(networkKey) {
  const err = new Error(`${NETWORKS[networkKey]?.name || networkKey} RPC timed out after ${BALANCE_RPC_TIMEOUT_MS}ms`);
  err.code = 'BALANCE_TIMEOUT';
  err.networkKey = networkKey;
  return err;
}

function shouldSkipBalanceNetwork(error) {
  const msg = (normalizeErrorMessage(error) || error?.message || '').toLowerCase();
  return (
    error?.code === 'BALANCE_TIMEOUT' ||
    msg.includes('429') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('rate limit') ||
    msg.includes('rate_limit') ||
    msg.includes('temporarily unavailable') ||
    msg.includes('service unavailable') ||
    msg.includes('bad gateway') ||
    msg.includes('gateway timeout') ||
    msg.includes('socket hang up') ||
    msg.includes('fetch failed') ||
    msg.includes('network error') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout')
  );
}

function createBalanceScanState() {
  return { skippedNetworks: new Set() };
}

function rememberSkippedNetwork(scanState, networkKey, error) {
  if (!scanState || scanState.skippedNetworks.has(networkKey)) return;
  if (shouldSkipBalanceNetwork(error)) {
    scanState.skippedNetworks.add(networkKey);
  }
}

function formatSkippedNetworkNames(skippedNetworks) {
  if (!skippedNetworks || skippedNetworks.length === 0) return '';
  return skippedNetworks.map((key) => NETWORKS[key]?.name || key).join(', ');
}

function buildBalanceFooter(withBalanceCount, noBalanceCount, skippedNetworks) {
  let footer = `\n━━━━━━━━━━\n✅ *${withBalanceCount}* wallet(s) with balance`;
  if (noBalanceCount > 0) {
    const suffix = skippedNetworks.length > 0 ? ' on reachable networks' : '';
    footer += `\n❌ *${noBalanceCount}* wallet(s) had no balance${suffix}`;
  }
  const skippedNames = formatSkippedNetworkNames(skippedNetworks);
  if (skippedNames) {
    footer += `\n⚠️ Skipped slow RPCs: ${skippedNames}`;
  }
  return footer;
}

function buildBalanceEmptyState(totalWallets, skippedNetworks) {
  const skippedNames = formatSkippedNetworkNames(skippedNetworks);
  if (!skippedNames) {
    return `📊 *Balance Check Complete*\n\n❌ All ${totalWallets} wallet(s) had no balance.`;
  }
  return (
    `📊 *Balance Check Complete*\n\n` +
    `❌ No balances found on the reachable networks for ${totalWallets} wallet(s).\n` +
    `⚠️ Skipped slow RPCs: ${skippedNames}`
  );
}

// Fetch all native coin prices in one CoinGecko call
async function fetchAllNativePrices() {
  if (nativePriceCache.expiresAt > Date.now()) {
    return nativePriceCache.value;
  }
  if (nativePriceCache.pending) {
    return nativePriceCache.pending;
  }

  const ids = [...new Set(Object.values(NATIVE_COIN_ID))].join(',');
  nativePriceCache.pending = (async () => {
    try {
      const data = await httpsGet(
        `https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd`
      );
      nativePriceCache = {
        value: data,
        expiresAt: Date.now() + NATIVE_PRICE_CACHE_TTL_MS,
        pending: null,
      };
      return data;
    } catch {
      nativePriceCache = {
        value: nativePriceCache.value || {},
        expiresAt: Date.now() + 5000,
        pending: null,
      };
      return nativePriceCache.value;
    }
  })();

  return nativePriceCache.pending;
}

async function getTokenPrice(networkKey) {
  try {
    const id = NATIVE_COIN_ID[networkKey];
    if (!id) return null;
    const data = await httpsGet(`https://api.coingecko.com/api/v3/simple/price?ids=${id}&vs_currencies=usd`);
    return data[id]?.usd || null;
  } catch {
    return null;
  }
}

// Check one wallet across all networks — returns only non-zero balances
async function checkOneWalletAllNetworks(address, prices, scanState = createBalanceScanState(), cancellationToken) {
  if (cancellationToken?.isCancelled?.()) return [];
  const activeNetworks = Object.entries(NETWORKS)
    .filter(([key]) => !scanState.skippedNetworks.has(key));

  const checks = activeNetworks.map(async ([key, net]) => {
    try {
      if (cancellationToken?.isCancelled?.()) return null;
      const provider = getBalanceProvider(key);
      const bal = await withTimeout(
        getNativeBalance(provider, key, address),
        BALANCE_RPC_TIMEOUT_MS,
        () => createBalanceTimeoutError(key)
      );
      if (bal === 0n) return null;
      const formatted = parseFloat(ethers.formatUnits(bal, net.decimals ?? 18));
      const coinId = NATIVE_COIN_ID[key];
      const price  = prices[coinId]?.usd || null;
      const usd    = price ? formatted * price : null;
      return { network: key, name: net.name, symbol: getNativeTokenLabel(key), balance: formatted, usd };
    } catch (error) {
      rememberSkippedNetwork(scanState, key, error);
      return null;
    }
  });

  const settled = await Promise.allSettled(checks);
  const withBalance = settled
    .filter(r => r.status === 'fulfilled' && r.value !== null)
    .map(r => r.value);

  // Sort: Ethereum first if present, rest by USD value descending
  return withBalance.sort((a, b) => {
    if (a.network === 'ethereum') return -1;
    if (b.network === 'ethereum') return 1;
    return (b.usd || 0) - (a.usd || 0);
  });
}

async function scanWalletsAcrossNetworks(addresses, prices, onProgress, cancellationToken) {
  const scanState = createBalanceScanState();
  const withBalance = [];
  let noBalanceCount = 0;
  let checked = 0;

  for (let i = 0; i < addresses.length; i += BALANCE_SCAN_BATCH_SIZE) {
    if (cancellationToken?.isCancelled?.()) break;
    const batch = addresses.slice(i, i + BALANCE_SCAN_BATCH_SIZE);
    const results = await Promise.allSettled(
      batch.map((address) => checkOneWalletAllNetworks(address, prices, scanState, cancellationToken))
    );

    for (let j = 0; j < results.length; j++) {
      const result = results[j];
      const walletIdx = i + j + 1;
      if (result.status === 'fulfilled' && result.value.length > 0) {
        withBalance.push({ index: walletIdx, address: batch[j], networks: result.value });
      } else {
        noBalanceCount++;
      }
      checked++;
    }

    if (onProgress && (checked === addresses.length || i === 0 || ((i / BALANCE_SCAN_BATCH_SIZE) % 2) === 1)) {
      await onProgress(checked, Array.from(scanState.skippedNetworks));
    }
  }

  return {
    withBalance,
    noBalanceCount,
    cancelled: cancellationToken?.isCancelled?.() || false,
    checked,
    skippedNetworks: Array.from(scanState.skippedNetworks),
  };
}

async function getFastBalances(networkName, address) {
  const network = resolveNetwork(networkName);
  if (!network) throw new Error(`Unknown network: ${networkName}`);

  const provider = getBalanceProvider(networkName);
  const nativeBal = await withTimeout(
    getNativeBalance(provider, networkName, address),
    BALANCE_RPC_TIMEOUT_MS,
    () => createBalanceTimeoutError(networkName)
  );

  return [
    {
      symbol: getNativeTokenLabel(networkName),
      balance: ethers.formatUnits(nativeBal, network.decimals ?? 18),
      isNative: true,
    },
  ];
}

// ─── Init ─────────────────────────────────────────────────────────────────────
function getBotToken() {
  return String(process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || '').trim();
}

const BOT_TOKEN = getBotToken();
if (!BOT_TOKEN) {
  console.error('Missing TELEGRAM_BOT_TOKEN (or BOT_TOKEN)');
  process.exit(1);
}

storage.init(BOT_TOKEN);
const bot = new Telegraf(BOT_TOKEN, { handlerTimeout: Infinity });
autoDisperse.init(bot);

// ─── Constants ────────────────────────────────────────────────────────────────
const TAB_MAX      = 5000;
const MAIN_MAX     = 5;
const TOTAL_TABS   = 10;
const PAGE_SIZE    = 10;
const GEN_OPTIONS  = [100, 500];

// ??? Solana constants ?????????????????????????????????????????????????????????
const SOL_TAB_MAX    = 5000;
const SOL_TOTAL_TABS = 10;
const SOL_PAGE_SIZE  = 10;
const SOL_GEN_OPTIONS = [100, 500];
const SOL_MAIN_MAX   = 5;
const SENSITIVE_IMPORT_DELETE_MS = 2 * 60 * 1000;

// ─── Access control ───────────────────────────────────────────────────────────
const ALLOWED = (process.env.ALLOWED_USER_IDS || '').split(',').map(Number).filter(Boolean);
bot.use((ctx, next) => {
  if (ALLOWED.length && ctx.from && !ALLOWED.includes(ctx.from.id)) {
    return ctx.reply('⛔ Unauthorized.');
  }
  return next();
});

bot.catch((err, ctx) => {
  const raw = String(err?.description || err?.message || err || '');
  const lower = raw.toLowerCase();
  if (lower.includes('query is too old') || lower.includes('query id is invalid')) {
    console.warn('[telegram] stale callback query ignored');
    return;
  }
  console.error('[bot.catch]', normalizeErrorMessage(err), ctx?.updateType || 'unknown_update');
});

// ─── Utility helpers ──────────────────────────────────────────────────────────
const short = (addr) => `${addr.slice(0, 6)}...${addr.slice(-4)}`;

const normalizeKey = (k) => {
  const value = String(k || '').trim();
  return value.startsWith('0x') ? value : '0x' + value;
};

const isValidPrivateKey = (k) =>
  /^(0x)?[0-9a-fA-F]{64}$/.test(String(k || '').trim());

const normalizeMnemonicPhrase = (p) => String(p || '').trim().toLowerCase().replace(/\s+/g, ' ');

const isValidMnemonic = (p) => {
  const phrase = normalizeMnemonicPhrase(p);
  const words = phrase.split(/\s+/).filter(Boolean);
  return (words.length === 12 || words.length === 24) && ethers.Mnemonic.isValidMnemonic(phrase);
};

function scheduleMessageDelete(ctx, message, delayMs = SENSITIVE_IMPORT_DELETE_MS) {
  const chatId = message?.chat?.id || ctx.chat?.id;
  const messageId = message?.message_id;
  if (!chatId || !messageId) return;
  setTimeout(async () => {
    try { await ctx.telegram.deleteMessage(chatId, messageId); } catch {}
  }, delayMs);
}

async function deleteMessageNow(ctx, message = ctx.message) {
  scheduleMessageDelete(ctx, message);
  try {
    await ctx.telegram.deleteMessage(message.chat.id, message.message_id);
  } catch {}
}

async function replyAutoDelete(ctx, text, extra = {}, delayMs = SENSITIVE_IMPORT_DELETE_MS) {
  const msg = await ctx.reply(text, extra);
  scheduleMessageDelete(ctx, msg, delayMs);
  return msg;
}

function walletFromPrivateKey(privateKey) {
  const normalized = normalizeKey(privateKey);
  const wallet = new ethers.Wallet(normalized);
  return { address: wallet.address, privateKey: normalized };
}

function deriveWalletsFromMnemonic(phrase, count) {
  const normalizedPhrase = normalizeMnemonicPhrase(phrase);
  const wallets = [];
  for (let i = 0; i < count; i++) {
    const path = `m/44'/60'/0'/0/${i}`;
    const wallet = ethers.HDNodeWallet.fromPhrase(normalizedPhrase, undefined, path);
    wallets.push({ address: wallet.address, privateKey: wallet.privateKey });
  }
  return wallets;
}

function getAllWalletTabAddressSet(data) {
  const addresses = new Set();
  for (const wallets of Object.values(data.walletTabs || {})) {
    for (const wallet of wallets || []) {
      if (wallet?.address) addresses.add(wallet.address.toLowerCase());
    }
  }
  return addresses;
}

function importWalletsToTab(userId, tabNum, wallets) {
  const data = storage.get(userId);
  const existing = data.walletTabs[tabNum] || [];
  const allAddresses = getAllWalletTabAddressSet(data);
  const toAdd = [];
  let duplicates = 0;
  let full = 0;

  for (const wallet of wallets) {
    const address = wallet.address;
    const privateKey = wallet.privateKey;
    const lower = address.toLowerCase();

    if (allAddresses.has(lower)) {
      duplicates++;
      continue;
    }
    if (existing.length + toAdd.length >= TAB_MAX) {
      full++;
      continue;
    }

    allAddresses.add(lower);
    toAdd.push({ address, privateKey });
  }

  if (toAdd.length > 0) {
    data.walletTabs[tabNum] = [...existing, ...toAdd];
    storage.setUser(userId, data);
  }

  return {
    imported: toAdd.length,
    duplicates,
    full,
    total: existing.length + toAdd.length,
  };
}

function buildImportResultText({ imported, duplicates, invalid = 0, full = 0, tabNum, total }) {
  let text = `Imported ${imported} wallet(s), skipped ${duplicates} duplicate(s).`;
  if (tabNum) text += `\n\nTab ${tabNum}: ${total}/${TAB_MAX} wallet(s).`;
  if (invalid > 0) text += `\nInvalid row(s): ${invalid}.`;
  if (full > 0) text += `\nSkipped ${full} wallet(s) because the tab is full.`;
  return text;
}

function parseCsvWallets(csvText) {
  const rows = parseCsv(csvText, {
    bom: true,
    skip_empty_lines: true,
    trim: true,
    relax_column_count: true,
  });
  if (!rows.length) return { wallets: [], invalid: 0 };

  const first = rows[0].map((value) => String(value || '').toLowerCase().replace(/\s+/g, ''));
  const hasHeader = first.includes('address') && (first.includes('privatekey') || first.includes('privkey'));
  const addressIndex = hasHeader ? first.indexOf('address') : null;
  const privateKeyIndex = hasHeader
    ? (first.includes('privatekey') ? first.indexOf('privatekey') : first.indexOf('privkey'))
    : null;
  const dataRows = hasHeader ? rows.slice(1) : rows;
  const wallets = [];
  let invalid = 0;

  for (const row of dataRows) {
    const address = hasHeader
      ? row[addressIndex]?.trim()
      : (row.length >= 3 ? row[1]?.trim() : row[0]?.trim());
    const privateKey = hasHeader
      ? row[privateKeyIndex]?.trim()
      : (row.length >= 3 ? row[2]?.trim() : row[1]?.trim());

    if (!address || !privateKey || !isValidAddress(address) || !isValidPrivateKey(privateKey)) {
      invalid++;
      continue;
    }

    try {
      const wallet = walletFromPrivateKey(privateKey);
      if (wallet.address.toLowerCase() !== address.toLowerCase()) {
        invalid++;
        continue;
      }
      wallets.push(wallet);
    } catch {
      invalid++;
    }
  }

  return { wallets, invalid };
}

function ensureImportSessionFresh(ctx, session) {
  if (!session.importExpiresAt || Date.now() <= session.importExpiresAt) return true;
  clearSession(ctx.from.id);
  return false;
}

const isValidAddress = (a) => /^0x[0-9a-fA-F]{40}$/.test(a.trim());

// Returns true if address is a contract on the given network
async function isContract(networkName, address) {
  try {
    const provider = makeProvider(networkName);
    const code = await provider.getCode(address);
    return code !== '0x';
  } catch {
    return false; // can't determine — don't block
  }
}

// Edit the message if from a callback, otherwise send a new reply
async function respond(ctx, text, extra = {}) {
  if (ctx.callbackQuery) {
    try {
      return await ctx.editMessageText(text, extra);
    } catch {}
  }
  return ctx.reply(text, extra);
}

function splitTelegramTextByLines({ header = '', lines = [], footer = '', maxLength = 3500 }) {
  const chunks = [];
  let current = header;

  for (const line of lines) {
    const separator = current.trim() ? '\n' : '';
    const candidate = `${current}${separator}${line}`;
    if (candidate.length > maxLength && current.trim()) {
      chunks.push(current);
      current = line;
    } else {
      current = candidate;
    }
  }

  const footerSeparator = current.trim() && footer ? '\n' : '';
  if (footer && `${current}${footerSeparator}${footer}`.length > maxLength && current.trim()) {
    chunks.push(current);
    current = footer;
  } else if (footer) {
    current = `${current}${footerSeparator}${footer}`;
  }

  if (current.trim()) chunks.push(current);
  return chunks;
}

async function editThenReplyChunks(ctx, message, chunks, baseExtra = {}, finalExtra = {}) {
  if (!chunks.length) return;
  const finalIndex = chunks.length - 1;
  const firstExtra = finalIndex === 0 ? { ...baseExtra, ...finalExtra } : baseExtra;

  await ctx.telegram.editMessageText(ctx.chat.id, message.message_id, null, chunks[0], firstExtra);
  for (let i = 1; i < chunks.length; i++) {
    const extra = i === finalIndex ? { ...baseExtra, ...finalExtra } : baseExtra;
    await ctx.reply(chunks[i], extra);
  }
}

// ─── Keyboards ────────────────────────────────────────────────────────────────

function kbMainMenu() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('📥 Import Wallets', 'menu:import'),
    ],
    [
      Markup.button.callback('📁 Wallet Tabs',   'menu:tabs'),
      Markup.button.callback('🔑 Main Wallets',  'menu:mw'),
    ],
    [
      Markup.button.callback('🚀 Disperse',      'menu:dis'),
      Markup.button.callback('📊 Balance',       'menu:bal'),
    ],
    [
      Markup.button.callback('🧹 Sweep',         'menu:sweep'),
      Markup.button.callback('⛽ Gas Top-Up',    'menu:topup'),
    ],
    [
      Markup.button.callback('🏥 Health Check',  'menu:health'),
      Markup.button.callback('🤖 Auto Disperse', 'menu:auto'),
    ],
    [
      Markup.button.callback('🖼 Send NFT',      'menu:sendnft'),
      Markup.button.callback('🔎 NFT Check',     'menu:nftcheck'),
    ],
    [
      Markup.button.callback('👤 Profiles',      'menu:profiles'),
    ],
    [
      Markup.button.callback('🟣 Solana Wallets', 'menu:sol'),
    ],
  ]);
}

function kbTabs(userId) {
  const data = storage.get(userId);
  const rows = [];
  for (let i = 1; i <= TOTAL_TABS; i += 2) {
    const row = [];
    for (let j = i; j <= Math.min(i + 1, TOTAL_TABS); j++) {
      const count = (data.walletTabs[j] || []).length;
      row.push(Markup.button.callback(`Tab ${j} (${count})`, `t:v:${j}:0`));
    }
    rows.push(row);
  }
  rows.push([Markup.button.callback('🔙 Back', 'menu:main')]);
  return Markup.inlineKeyboard(rows);
}

function kbTabActions(tabNum, page, total) {
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const p = Math.min(page, totalPages - 1);
  const rows = [];
  const nav = [];
  if (p > 0)             nav.push(Markup.button.callback('⬅️ Prev', `t:v:${tabNum}:${p - 1}`));
  if (p < totalPages - 1) nav.push(Markup.button.callback('Next ➡️', `t:v:${tabNum}:${p + 1}`));
  if (nav.length) rows.push(nav);
  rows.push([
    Markup.button.callback('➕ Generate', `t:g:${tabNum}`),
    Markup.button.callback('📥 Import',   `t:i:${tabNum}`),
    Markup.button.callback('📤 Export',   `t:x:${tabNum}`),
    Markup.button.callback('🗑️ Clear',    `t:cl:${tabNum}`),
  ]);
  rows.push([
    Markup.button.callback('📋 Export Addresses', `t:xa:${tabNum}`),
  ]);
  rows.push([Markup.button.callback('🔙 Back', 'menu:tabs')]);
  return Markup.inlineKeyboard(rows);
}

function kbImportTabSelection(userId) {
  const data = storage.get(userId);
  const rows = [];
  for (let i = 1; i <= TOTAL_TABS; i += 2) {
    const row = [];
    for (let j = i; j <= Math.min(i + 1, TOTAL_TABS); j++) {
      const count = (data.walletTabs[j] || []).length;
      row.push(Markup.button.callback(`Tab ${j} (${count}/${TAB_MAX})`, `imp:tab:${j}`));
    }
    rows.push(row);
  }
  rows.push([Markup.button.callback('🔙 Back', 'menu:main')]);
  return Markup.inlineKeyboard(rows);
}

function kbImportMethods(tabNum) {
  return Markup.inlineKeyboard([
    [Markup.button.callback('📄 Upload CSV', `imp:csv:${tabNum}`)],
    [Markup.button.callback('🔑 Paste private key', `imp:pk:${tabNum}`)],
    [Markup.button.callback('📝 Paste recovery phrase', `imp:mn:${tabNum}`)],
    [Markup.button.callback('🔙 Back', `t:v:${tabNum}:0`)],
  ]);
}

function kbNetworks(prefix) {
  const nets = Object.entries(NETWORKS);
  const rows = [];
  for (let i = 0; i < nets.length; i += 2) {
    rows.push(
      nets.slice(i, i + 2).map(([k, v]) => Markup.button.callback(v.name, `${prefix}${k}`))
    );
  }
  rows.push([Markup.button.callback('🔙 Cancel', 'menu:main')]);
  return Markup.inlineKeyboard(rows);
}

function kbTabSelection(userId, selected = []) {
  const data = storage.get(userId);
  const rows = [];
  for (let i = 1; i <= TOTAL_TABS; i += 2) {
    const row = [];
    for (let j = i; j <= Math.min(i + 1, TOTAL_TABS); j++) {
      const count = (data.walletTabs[j] || []).length;
      const on = selected.includes(j);
      row.push(Markup.button.callback(
        `${on ? '✅' : '⬜'} Tab ${j} (${count})`,
        `d:tab:${j}`
      ));
    }
    rows.push(row);
  }
  const totalWallets = selected.reduce((s, t) => s + (data.walletTabs[t] || []).length, 0);
  rows.push([Markup.button.callback(
    selected.length > 0
      ? `✅ Confirm — ${selected.length} tab(s), ${totalWallets} wallets`
      : '⬜ Select at least one tab',
    selected.length > 0 ? 'd:tabs:ok' : 'd:tabs:noop'
  )]);
  rows.push([Markup.button.callback('📝 Paste wallet addresses instead', 'd:addr')]);
  rows.push([Markup.button.callback('🔙 Cancel', 'menu:main')]);
  return Markup.inlineKeyboard(rows);
}

function tabSelectionText(userId, selected = []) {
  const data = storage.get(userId);
  const totalWallets = selected.reduce((s, t) => s + (data.walletTabs[t] || []).length, 0);
  return (
    `📁 *Select target wallet tabs*\n\n` +
    `Tap a tab to toggle it. ✅ = selected\n\n` +
    `Or paste destination addresses without importing them.\n\n` +
    `Selected: *${selected.length}* tab(s), *${totalWallets}* total wallets`
  );
}

function recipientAddressOf(recipient) {
  return typeof recipient === 'string' ? recipient : recipient?.address;
}

function parsePastedDisperseAddresses(text) {
  const raw = String(text || '');
  const candidates = raw.match(/0x[a-fA-F0-9]{40}/g) || [];
  const malformed = raw.match(/0x[a-fA-F0-9]+/g) || [];
  const invalid = malformed.filter((candidate) => !ethers.isAddress(candidate)).length;
  const seen = new Set();
  const addresses = [];

  for (const candidate of candidates) {
    if (!ethers.isAddress(candidate)) continue;
    const address = ethers.getAddress(candidate);
    const key = address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    addresses.push(address);
  }

  return {
    addresses,
    invalid,
    duplicates: candidates.length - addresses.length,
  };
}

function disperseGasSpeedText(prefix = 'Step 7 of 7 — Gas Speed') {
  return (
    `⛽ *${prefix}*\n\n` +
    `🐌 *Slow* — lower fees, slower confirmation\n` +
    `⚡ *Fast* — standard market rate\n` +
    `🚀 *Turbo* — priority fee, fastest confirmation`
  );
}

function disperseGasSpeedKeyboard() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('🐌 Slow',  'd:gas:slow'),
      Markup.button.callback('⚡ Fast',  'd:gas:fast'),
      Markup.button.callback('🚀 Turbo', 'd:gas:turbo'),
    ],
    [Markup.button.callback('🔙 Cancel', 'menu:main')],
  ]);
}

async function buildSourceGasBalanceLine(provider, networkName, address) {
  const net = NETWORKS[networkName];
  try {
    const balance = await withTimeout(
      getNativeBalance(provider, networkName, address),
      BALANCE_RPC_TIMEOUT_MS,
      () => createBalanceTimeoutError(networkName)
    );
    const decimals = net && net.decimals ? net.decimals : 18;
    return "*Source gas balance:* " + ethers.formatUnits(balance, decimals) + " " + getNativeTokenLabel(networkName) + "\n";
  } catch (error) {
    return "*Source gas balance:* unavailable (" + normalizeErrorMessage(error) + ")\n";
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// COMMANDS
// ─────────────────────────────────────────────────────────────────────────────

bot.start((ctx) => {
  clearSession(ctx.from.id);
  autoDisperse.saveChatId(ctx.from.id, ctx.chat.id);
  ctx.reply(
    `🏠 *WalletDisperse*\n\nSend tokens to multiple wallets across any EVM network.\n\nMode: *${MODE_TEXT}*\n\nUse the menu below:`,
    { parse_mode: 'Markdown', ...kbMainMenu() }
  );
});

bot.command('menu', (ctx) => {
  clearSession(ctx.from.id);
  ctx.reply(`🏠 *Main Menu*\n\nMode: *${MODE_TEXT}*`, { parse_mode: 'Markdown', ...kbMainMenu() });
});

bot.command('health', (ctx) => {
  clearSession(ctx.from.id);
  ctx.reply('🏥 *Health Check*\n\nSelect network:', {
    parse_mode: 'Markdown',
    ...kbNetworks('hc:n:'),
  });
});
bot.command('nftcheck', (ctx) => {
  clearSession(ctx.from.id);
  ctx.reply('🔎 *NFT Holder Check*\n\nSelect network:', {
    parse_mode: 'Markdown',
    ...kbNetworks('nftc:n:'),
  });
});

bot.command('checknft', (ctx) => {
  clearSession(ctx.from.id);
  ctx.reply('🔎 *NFT Holder Check*\n\nSelect network:', {
    parse_mode: 'Markdown',
    ...kbNetworks('nftc:n:'),
  });
});

async function handleCancelCommand(ctx) {
  const job = cancelJob({ chatId: ctx.chat.id, userId: ctx.from.id });
  clearSession(ctx.from.id);
  if (job) {
    return ctx.reply(`🛑 Cancel requested for ${job.type}.\n\nAny transaction already submitted will be recorded before the job stops.`);
  }
  return ctx.reply('❌ Cancelled.', kbMainMenu());
}

bot.command('cancel', handleCancelCommand);
bot.command('stop', handleCancelCommand);
bot.action('job:cancel', async (ctx) => {
  await ctx.answerCbQuery('Cancel requested');
  const job = cancelJob({ chatId: ctx.chat.id, userId: ctx.from.id });
  if (!job) {
    return respond(ctx, 'No active operation to cancel.');
  }
  return respond(ctx, `🛑 Cancel requested for ${job.type}.

The bot is stopping the active task now. Any transaction already submitted may still confirm on-chain.`);
});
bot.command('balance', (ctx) => {
  clearSession(ctx.from.id);
  const data = storage.get(ctx.from.id);
  const rows = [];
  for (let i = 1; i <= TOTAL_TABS; i += 2) {
    const row = [];
    for (let j = i; j <= Math.min(i + 1, TOTAL_TABS); j++) {
      const count = (data.walletTabs[j] || []).length;
      row.push(Markup.button.callback(`Tab ${j} (${count})`, `bl:t:${j}`));
    }
    rows.push(row);
  }
  rows.push([Markup.button.callback('🔙 Cancel', 'menu:main')]);
  ctx.reply('📊 *Balance Check*\n\nWhich wallet tab to check?', {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard(rows),
  });
});

bot.command('disperse', async (ctx) => {
  resetDisperseSession(ctx.from.id);
  const data = storage.get(ctx.from.id);
  if (data.mainWallets.length === 0) {
    return ctx.reply(
      '⚠️ *No main wallets imported.*\n\nImport a main wallet first via 🔑 Main Wallets.',
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([[Markup.button.callback('🔑 Import Wallet', 'mw:add')]]),
      }
    );
  }
  ctx.reply(
    '🚀 *Disperse*\n\nStep 1 of 7 — What are you sending?',
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [
          Markup.button.callback('💎 Native Token', 'd:type:nat'),
          Markup.button.callback('🪙 ERC-20 Token', 'd:type:erc'),
        ],
        [
          Markup.button.callback('🖼 NFT',           'd:type:nft'),
        ],
        [Markup.button.callback('🔙 Cancel', 'menu:main')],
      ]),
    }
  );
});

bot.command('sweep', async (ctx) => {
  resetSweepSession(ctx.from.id);
  await respond(ctx, '🧹 *Sweep*\n\nChoose a sweep type:', {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard([
      [Markup.button.callback('🧹 Mixed Sweep', 'sw:menu:mixed')],
      [Markup.button.callback('🪙 Sweep ERC-20 Token Only', 'swx:start')],
      [Markup.button.callback('🔙 Cancel', 'menu:main')],
    ]),
  });
});

bot.command('networktest', async (ctx) => {
  clearSession(ctx.from.id);
  const args = String(ctx.message?.text || '').trim().split(/\s+/).slice(1);
  const networkKey = String(args[0] || '').toLowerCase();
  const walletSelection = parseInt(args[1] || '1', 10);
  const statusMsg = await ctx.reply('⏳ Running network test...');

  try {
    if (!networkKey) {
      throw new Error('Usage: /networktest megaeth [walletNumber]');
    }
    if (networkKey !== 'megaeth') {
      throw new Error('This network test currently supports only megaeth.');
    }

    const network = resolveNetwork(networkKey);
    if (!network) {
      throw new Error(`Unknown network: ${networkKey}`);
    }

    const resolvedName = network.name;
    const chainIdOk = Number(network.chainId) === 4326;
    const provider = makeProvider(networkKey);
    const chainIdHex = await provider.send('eth_chainId', []);
    const chainId = Number(BigInt(chainIdHex));
    if (chainId !== 4326) {
      throw new Error(`RPC eth_chainId returned ${chainIdHex} (${chainId}), expected 4326`);
    }

    const data = storage.get(ctx.from.id);
    if (data.mainWallets.length === 0) {
      throw new Error('No main wallets imported. Import one first, then rerun /networktest megaeth');
    }

    const selectedIndex = Number.isFinite(walletSelection) && walletSelection > 0 ? walletSelection - 1 : 0;
    const wallet = data.mainWallets[selectedIndex] || data.mainWallets[0];
    if (!wallet?.address) {
      throw new Error(`Wallet ${walletSelection} is not available`);
    }

    const nativeBal = await getNativeBalance(provider, networkKey, wallet.address);
    const explorerCheck = getExplorerTxLink(network, '0x' + 'ab'.repeat(32));
    const expectedExplorerPrefix = 'https://mega.etherscan.io/tx/';
    const explorerOk = Boolean(explorerCheck.url && explorerCheck.url.startsWith(expectedExplorerPrefix));
    const nativeLabel = getNativeTokenLabel(networkKey);

    const lines = [
      `✅ resolveNetwork("megaeth"): ${resolvedName} (${network.chainId})`,
      `✅ chainId = 4326: ${chainIdOk ? 'ok' : 'failed'}`,
      `✅ RPC eth_chainId: ${chainIdHex}`,
      `✅ Native balance for wallet ${selectedIndex + 1} (${wallet.address}): ${ethers.formatUnits(nativeBal, network.decimals ?? 18)} ${nativeLabel}`,
      `✅ Explorer URL: ${explorerCheck.url || 'unavailable'}`,
      `✅ Explorer format: ${explorerOk ? 'ok' : `failed (expected ${expectedExplorerPrefix})`}`,
    ];

    await ctx.telegram.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      null,
      `🧪 Network test for megaeth\n\n${lines.join('\n')}`,
      { disable_web_page_preview: true }
    );
  } catch (e) {
    await ctx.telegram.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      null,
      `❌ Network test failed: ${normalizeErrorMessage(e)}`,
      { disable_web_page_preview: true }
    );
  }
});

bot.command('debug_token_sweep', async (ctx) => {
  const args = String(ctx.message?.text || '').trim().split(/\s+/).slice(1);
  const networkKey = String(args[0] || '').toLowerCase();
  const tokenAddress = String(args[1] || '').trim();
  const walletSelection = parseInt(args[2] || '1', 10);
  const destinationArg = String(args[3] || '').trim();

  try {
    if (!networkKey || !tokenAddress) {
      throw new Error('Usage: /debug_token_sweep base <tokenAddress> <walletIndex> [destinationAddress]');
    }
    if (!Number.isInteger(walletSelection) || walletSelection < 1) {
      throw new Error('Wallet index must be a positive integer.');
    }
    const network = resolveNetwork(networkKey);
    if (!network) {
      throw new Error(`Unknown network: ${networkKey}`);
    }

    const data = storage.get(ctx.from.id);
    const session = getSession(ctx.from.id);
    const selectedWallets = buildErc20OnlySourceWallets(data, session);
    const sourceWallet = selectedWallets[walletSelection - 1] || data.mainWallets[walletSelection - 1];
    if (!sourceWallet?.address || !sourceWallet?.privateKey) {
      throw new Error(`Wallet ${walletSelection} is not available in the current selection or main wallets.`);
    }

    const destination = destinationArg || session.swxDest || sourceWallet.address;
    if (!ethers.isAddress(destination)) {
      throw new Error(`Invalid destination address: ${destination}`);
    }

    const provider = makeProvider(networkKey, 'read');
    const inspection = await inspectErc20Token({
      provider,
      tokenAddress,
      sourceAddress: sourceWallet.address,
      destinationAddresses: [destination],
    });
    const gasOverrides = await getGasOverrides(provider, session.swxGasSpeed || 'fast', networkKey);
    const sourceSigner = new ethers.Wallet(sourceWallet.privateKey, provider);
    const amount = inspection.sourceBalance ?? 0n;
    const preflight = await preflightErc20Transfer({
      provider,
      sourceSigner,
      sourceWalletId: sourceWallet.walletIndex || walletSelection,
      sourceWalletAddress: sourceWallet.address,
      tokenAddress,
      destinationAddress: destination,
      amount,
      networkName: networkKey,
      gasOverrides,
      simulationOverrideAllowed: false,
    });

    const debugText = preflight.debugText || formatTransferDebugDetails(preflight);
    const reply =
      `🧪 *Token Sweep Debug*\n\n` +
      `*Network:* ${network.name} (chainId ${network.chainId})\n` +
      `*Token:* ${inspection.name || 'unknown'} (${inspection.symbol || 'unknown'})\n` +
      `*Token contract:* \`${inspection.tokenAddress}\`\n` +
      `*Wallet ID:* ${sourceWallet.walletIndex || walletSelection}\n` +
      `*Source wallet:* \`${sourceWallet.address}\`\n` +
      `*Destination:* \`${destination}\`\n` +
      `*Result:* ${preflight.ok ? 'ready' : preflight.status === 'skip' ? preflight.reason : preflight.reason}\n\n` +
      `${preflight.diagnosticText}\n\n` +
      `${debugText}`;

    await ctx.reply(reply, { parse_mode: 'Markdown', disable_web_page_preview: true });
  } catch (error) {
    await ctx.reply(`❌ Debug token sweep failed: ${normalizeErrorMessage(error)}`);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// MAIN MENU
// ─────────────────────────────────────────────────────────────────────────────

bot.action('menu:main', async (ctx) => {
  clearSession(ctx.from.id);
  await ctx.answerCbQuery();
  await respond(ctx, '🏠 *Main Menu*', { parse_mode: 'Markdown', ...kbMainMenu() });
});

bot.action('menu:tabs', async (ctx) => {
  await ctx.answerCbQuery();
  await respond(ctx, '📁 *Wallet Tabs*\n\nSelect a tab to manage:', {
    parse_mode: 'Markdown',
    ...kbTabs(ctx.from.id),
  });
});

bot.action('menu:import', async (ctx) => {
  await ctx.answerCbQuery();
  clearSession(ctx.from.id);
  await respond(ctx, '📥 *Import Wallets*\n\nChoose the wallet tab/group to save imported wallets under:', {
    parse_mode: 'Markdown',
    ...kbImportTabSelection(ctx.from.id),
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// WALLET TABS
// ─────────────────────────────────────────────────────────────────────────────

// View tab with pagination
bot.action(/^t:v:(\d+):(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum = parseInt(ctx.match[1]);
  const page   = parseInt(ctx.match[2]);
  const data   = storage.get(ctx.from.id);
  const wallets = data.walletTabs[tabNum] || [];
  const total   = wallets.length;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const p = Math.min(page, totalPages - 1);
  const slice = wallets.slice(p * PAGE_SIZE, p * PAGE_SIZE + PAGE_SIZE);

  let text = `📁 *Tab ${tabNum}* — ${total}/${TAB_MAX} wallets\n\n`;
  if (total === 0) {
    text += '_No wallets yet. Tap ➕ Generate to add some._';
  } else {
    text += slice.map((w, i) => `\`${p * PAGE_SIZE + i + 1}. ${w.address}\``).join('\n');
    text += `\n\n_Page ${p + 1} of ${totalPages}_`;
  }

  await respond(ctx, text, {
    parse_mode: 'Markdown',
    ...kbTabActions(tabNum, p, total),
  });
});

// Show generate options
bot.action(/^t:g:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum   = parseInt(ctx.match[1]);
  const data     = storage.get(ctx.from.id);
  const current  = (data.walletTabs[tabNum] || []).length;
  const remaining = TAB_MAX - current;

  if (remaining <= 0) {
    return respond(ctx, `❌ Tab ${tabNum} is full (${TAB_MAX} max).`, {
      ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Back', 'menu:tabs')]]),
    });
  }

  let opts = GEN_OPTIONS.filter((n) => n <= remaining);
  if (opts.length === 0) opts = [remaining]; // tab almost full, offer exact remaining

  const rows = [];
  for (let i = 0; i < opts.length; i += 2) {
    rows.push(
      opts.slice(i, i + 2).map((n) =>
        Markup.button.callback(`+${n} wallets`, `t:gen:${tabNum}:${n}`)
      )
    );
  }
  rows.push([Markup.button.callback('🔙 Back', `t:v:${tabNum}:0`)]);

  await respond(ctx,
    `➕ *Generate wallets in Tab ${tabNum}*\n\nCurrent: ${current}/${TAB_MAX}\nAvailable space: ${remaining}\n\nHow many to generate?`,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }
  );
});

// Execute generation
bot.action(/^t:gen:(\d+):(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum = parseInt(ctx.match[1]);
  const count  = parseInt(ctx.match[2]);
  const data   = storage.get(ctx.from.id);
  const current = data.walletTabs[tabNum] || [];
  const remaining = TAB_MAX - current.length;

  if (count > remaining) {
    return ctx.answerCbQuery(`Only ${remaining} spots left in Tab ${tabNum}`, { show_alert: true });
  }

  const progressMsg = await ctx.reply(`⏳ Generating ${count} wallets in Tab ${tabNum}...`);
  const newWallets = generateWallets(count);
  data.walletTabs[tabNum] = [...current, ...newWallets];
  storage.setUser(ctx.from.id, data);

  await ctx.telegram.editMessageText(
    ctx.chat.id, progressMsg.message_id, null,
    `✅ Generated *${count}* wallets in Tab ${tabNum}\n\nTotal: *${data.walletTabs[tabNum].length}/${TAB_MAX}*`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [
          Markup.button.callback('➕ Generate More', `t:g:${tabNum}`),
          Markup.button.callback('📁 View Tab', `t:v:${tabNum}:0`),
        ],
        [Markup.button.callback('🏠 Menu', 'menu:main')],
      ]),
    }
  );
});

// Export tab — show warning first
bot.action(/^t:x:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum = parseInt(ctx.match[1]);
  const count  = (storage.get(ctx.from.id).walletTabs[tabNum] || []).length;

  if (count === 0) {
    return ctx.answerCbQuery('Tab is empty!', { show_alert: true });
  }

  await respond(ctx,
    `⚠️ *Security Warning*\n\n` +
    `The export file contains *plain-text private keys*.\n` +
    `Anyone who has this file can drain all these wallets.\n\n` +
    `• Delete the file immediately after saving\n` +
    `• Never share or upload it\n` +
    `• Keep it off cloud storage\n\n` +
    `Export Tab ${tabNum} (${count} wallets)?`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [
          Markup.button.callback('✅ Export Anyway', `t:xok:${tabNum}`),
          Markup.button.callback('❌ Cancel', `t:v:${tabNum}:0`),
        ],
      ]),
    }
  );
});

// Send the CSV file
bot.action(/^t:xok:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery('Preparing export...');
  const tabNum  = parseInt(ctx.match[1]);
  const wallets = storage.get(ctx.from.id).walletTabs[tabNum] || [];
  if (wallets.length === 0) return;

  const csv =
    'Index,Address,PrivateKey\n' +
    wallets.map((w, i) => `${i + 1},${w.address},${w.privateKey}`).join('\n');

  const tmpFile = path.join('/tmp', `tab${tabNum}_${Date.now()}.csv`);
  fs.writeFileSync(tmpFile, csv);

  try {
    const sent = await ctx.replyWithDocument(
      { source: tmpFile, filename: `tab${tabNum}_wallets.csv` },
      { caption: `📤 Tab ${tabNum} — ${wallets.length} wallets exported.\n\n⚠️ This file will be auto-deleted in 3 minutes!` }
    );
    setTimeout(async () => {
      try { await ctx.telegram.deleteMessage(sent.chat.id, sent.message_id); } catch {}
    }, 3 * 60 * 1000);
  } finally {
    fs.unlinkSync(tmpFile);
  }
});

// Export addresses only — prompt for range
bot.action(/^t:xa:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum = parseInt(ctx.match[1]);
  const wallets = storage.get(ctx.from.id).walletTabs[tabNum] || [];
  const count = wallets.length;

  if (count === 0) {
    return ctx.answerCbQuery('Tab is empty!', { show_alert: true });
  }

  setSession(ctx.from.id, { step: 't:xa:range', xaTab: tabNum, xaTotal: count });
  await respond(ctx,
    `📋 *Export Addresses — Tab ${tabNum}*\n\n` +
    `Tab has *${count}* wallets.\n\n` +
    `Enter the range or list you want to export:\n` +
    `• \`all\` — all ${count} wallets\n` +
    `• \`1-50\` — wallets 1 through 50\n` +
    `• \`1,3,5\` — specific wallets\n` +
    `• \`1-10,20,30-35\` — mixed ranges`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Cancel', `t:v:${tabNum}:0`)]]),
    }
  );
});

// Import tab — choose import method
async function showWalletTabImportMethods(ctx, tabNum) {
  const data = storage.get(ctx.from.id);
  const current = (data.walletTabs[tabNum] || []).length;
  const remaining = TAB_MAX - current;

  if (remaining <= 0) {
    return ctx.answerCbQuery(`Tab ${tabNum} is full (${TAB_MAX} max)`, { show_alert: true });
  }

  clearSession(ctx.from.id);
  return respond(ctx,
    `📥 *Import Wallets to Tab ${tabNum}*\n\n` +
    `Current: *${current}/${TAB_MAX}* wallets\n` +
    `Available space: *${remaining}* wallet(s)\n\n` +
    `Choose an import method:`,
    {
      parse_mode: 'Markdown',
      ...kbImportMethods(tabNum),
    }
  );
}

bot.action(/^t:i:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  await showWalletTabImportMethods(ctx, parseInt(ctx.match[1]));
});

bot.action(/^imp:tab:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  await showWalletTabImportMethods(ctx, parseInt(ctx.match[1]));
});

bot.action(/^imp:csv:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum = parseInt(ctx.match[1]);
  const data = storage.get(ctx.from.id);
  const current = (data.walletTabs[tabNum] || []).length;
  const remaining = TAB_MAX - current;

  if (remaining <= 0) {
    return ctx.answerCbQuery(`Tab ${tabNum} is full (${TAB_MAX} max)`, { show_alert: true });
  }

  setSession(ctx.from.id, { step: 't:import:csv', importTab: tabNum });
  await respond(ctx,
    `📥 *Import to Tab ${tabNum}*\n\n` +
    `Current: *${current}/${TAB_MAX}* wallets\n\n` +
    `Upload the CSV file exported from this bot.\n` +
    `Expected format: \`Index,Address,PrivateKey\`\n\n` +
    `_Duplicates will be skipped automatically._`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Cancel', `imp:cancel:${tabNum}`)]]),
    }
  );
});

bot.action(/^imp:pk:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum = parseInt(ctx.match[1]);
  const data = storage.get(ctx.from.id);
  const current = (data.walletTabs[tabNum] || []).length;

  if (current >= TAB_MAX) {
    return ctx.answerCbQuery(`Tab ${tabNum} is full (${TAB_MAX} max)`, { show_alert: true });
  }

  setSession(ctx.from.id, {
    step: 't:import:pk',
    importTab: tabNum,
    importExpiresAt: Date.now() + SENSITIVE_IMPORT_DELETE_MS,
  });
  await respond(ctx,
    `🔑 *Paste Private Key*\n\n` +
    `Only import wallets you own. This message will be deleted automatically.\n\n` +
    `Send the private key for the wallet to import into Tab ${tabNum}.`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Cancel', `imp:cancel:${tabNum}`)]]),
    }
  );
  scheduleMessageDelete(ctx, ctx.callbackQuery?.message);
});

bot.action(/^imp:mn:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum = parseInt(ctx.match[1]);
  const data = storage.get(ctx.from.id);
  const current = (data.walletTabs[tabNum] || []).length;
  const remaining = TAB_MAX - current;

  if (remaining <= 0) {
    return ctx.answerCbQuery(`Tab ${tabNum} is full (${TAB_MAX} max)`, { show_alert: true });
  }

  setSession(ctx.from.id, { step: 't:import:mn:count', importTab: tabNum });
  await respond(ctx,
    `📝 *Recovery Phrase Import — Tab ${tabNum}*\n\n` +
    `How many wallets should be derived?\n\n` +
    `Available space: *${remaining}* wallet(s)\n` +
    `Derivation path: \`m/44'/60'/0'/0/index\``,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Cancel', `imp:cancel:${tabNum}`)]]),
    }
  );
});

bot.action(/^imp:cancel:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery('Cancelled');
  clearSession(ctx.from.id);
  const tabNum = parseInt(ctx.match[1]);
  await respond(ctx, '❌ Cancelled.', {
    ...Markup.inlineKeyboard([
      [Markup.button.callback('📁 View Tab', `t:v:${tabNum}:0`)],
      [Markup.button.callback('🏠 Menu', 'menu:main')],
    ]),
  });
});

// Clear tab — confirm
bot.action(/^t:cl:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum = parseInt(ctx.match[1]);
  const count  = (storage.get(ctx.from.id).walletTabs[tabNum] || []).length;

  await respond(ctx,
    `🗑️ *Clear Tab ${tabNum}?*\n\nThis will permanently delete *${count} wallets*. This cannot be undone.`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [
          Markup.button.callback('🗑️ Yes, Clear', `t:clok:${tabNum}`),
          Markup.button.callback('❌ Cancel', `t:v:${tabNum}:0`),
        ],
      ]),
    }
  );
});

bot.action(/^t:clok:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum = parseInt(ctx.match[1]);
  storage.updateUser(ctx.from.id, (d) => { d.walletTabs[tabNum] = []; return d; });
  await respond(ctx, `✅ Tab ${tabNum} cleared.`, {
    ...Markup.inlineKeyboard([[Markup.button.callback('📁 Wallet Tabs', 'menu:tabs')]]),
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// MAIN WALLETS
// ─────────────────────────────────────────────────────────────────────────────

function buildMainWalletsView(userId) {
  const mw = storage.get(userId).mainWallets;
  let text = `🔑 *Main Wallets* (${mw.length}/${MAIN_MAX})\n\n`;
  if (mw.length === 0) {
    text += '_No wallets imported yet._\n\n';
  } else {
    text += mw.map((w, i) => `${i + 1}. \`${w.address}\``).join('\n') + '\n\n';
  }
  text += '_These wallets send/disperse tokens to your recipient wallets._';

  const rows = [];
  if (mw.length < MAIN_MAX) {
    rows.push([Markup.button.callback('➕ Import Wallet', 'mw:add')]);
  }
  if (mw.length > 0) {
    const delBtns = mw.map((_, i) => Markup.button.callback(`🗑️ Remove #${i + 1}`, `mw:rm:${i}`));
    for (let i = 0; i < delBtns.length; i += 2) rows.push(delBtns.slice(i, i + 2));
  }
  rows.push([Markup.button.callback('🔙 Back', 'menu:main')]);
  return { text, extra: { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) } };
}

bot.action('menu:mw', async (ctx) => {
  await ctx.answerCbQuery();
  const view = buildMainWalletsView(ctx.from.id);
  await respond(ctx, view.text, view.extra);
});

bot.action('mw:add', async (ctx) => {
  await ctx.answerCbQuery();
  await respond(ctx, '🔑 *Import Wallet*\n\nHow would you like to import?', {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard([
      [
        Markup.button.callback('🔑 Private Key',     'mw:pk'),
        Markup.button.callback('📝 Recovery Phrase', 'mw:mn'),
      ],
      [Markup.button.callback('🔙 Back', 'menu:mw')],
    ]),
  });
});

bot.action('mw:pk', async (ctx) => {
  await ctx.answerCbQuery();
  setSession(ctx.from.id, { step: 'mw:pk' });
  ctx.reply(
    '🔑 Send your private key:\n\n_(Accepts with or without `0x` prefix)\nYour message will be deleted immediately._',
    { parse_mode: 'Markdown' }
  );
});

bot.action('mw:mn', async (ctx) => {
  await ctx.answerCbQuery();
  setSession(ctx.from.id, { step: 'mw:mn' });
  ctx.reply(
    '📝 Send your recovery phrase (12 or 24 words, space-separated):\n\n_Your message will be deleted immediately._',
    { parse_mode: 'Markdown' }
  );
});

bot.action(/^mw:rm:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const idx  = parseInt(ctx.match[1]);
  const data = storage.get(ctx.from.id);
  if (idx >= data.mainWallets.length) return;
  const addr = data.mainWallets[idx].address;

  await respond(ctx,
    `🗑️ Remove wallet #${idx + 1}?\n\`${addr}\`\n\n_This only removes it from the bot. Your funds remain safe._`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [
          Markup.button.callback('🗑️ Remove', `mw:rmok:${idx}`),
          Markup.button.callback('❌ Cancel', 'menu:mw'),
        ],
      ]),
    }
  );
});

bot.action(/^mw:rmok:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const idx = parseInt(ctx.match[1]);
  storage.updateUser(ctx.from.id, (d) => { d.mainWallets.splice(idx, 1); return d; });
  const view = buildMainWalletsView(ctx.from.id);
  await respond(ctx, `✅ Wallet removed.\n\n${view.text}`, view.extra);
});

// ─────────────────────────────────────────────────────────────────────────────
// BALANCE CHECK
// ─────────────────────────────────────────────────────────────────────────────

bot.action('menu:bal', async (ctx) => {
  await ctx.answerCbQuery();
  clearSession(ctx.from.id);
  const data = storage.get(ctx.from.id);
  const rows = [];
  for (let i = 1; i <= TOTAL_TABS; i += 2) {
    const row = [];
    for (let j = i; j <= Math.min(i + 1, TOTAL_TABS); j++) {
      const count = (data.walletTabs[j] || []).length;
      row.push(Markup.button.callback(`Tab ${j} (${count})`, `bl:t:${j}`));
    }
    rows.push(row);
  }
  rows.push([Markup.button.callback('🔑 Main Wallets', 'bl:t:main')]);
  rows.push([Markup.button.callback('🔙 Back', 'menu:main')]);
  await respond(ctx, '📊 *Balance Check*\n\nWhich wallet tab to check?', {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard(rows),
  });
});

bot.action('bl:t:main', async (ctx) => {
  await ctx.answerCbQuery();
  const job = await startOperationJob(ctx, 'balance scan');
  if (!job) return;
  const data = storage.get(ctx.from.id);
  if (data.mainWallets.length === 0) {
    finishJob(job);
    return ctx.answerCbQuery('No main wallets imported!', { show_alert: true });
  }
  clearSession(ctx.from.id);
  const addresses = data.mainWallets.map(w => w.address);
  const progressMsg = await ctx.reply(
    `⏳ Checking *${addresses.length}* main wallet(s) across all networks...\n_Slow RPCs will be skipped automatically._`,
    { parse_mode: 'Markdown', ...cancelKeyboard() }
  );
  try {
    const prices = await fetchAllNativePrices();
    const updateProgress = async (checked, skippedNetworks) => {
      const skippedNames = formatSkippedNetworkNames(skippedNetworks);
      const lines = [`⏳ Checked *${checked}/${addresses.length}* main wallet(s)...`];
      if (skippedNames) {
        lines.push(`⚠️ Skipping slow RPCs: ${skippedNames}`);
      }
      try {
        await ctx.telegram.editMessageText(
          ctx.chat.id,
          progressMsg.message_id,
          null,
          lines.join('\n'),
          { parse_mode: 'Markdown', ...cancelKeyboard() }
        );
      } catch {}
    };

    const { withBalance, noBalanceCount, skippedNetworks, checked } = await scanWalletsAcrossNetworks(addresses, prices, updateProgress, job.token);

    if (isJobCancelled(job)) {
      await ctx.telegram.editMessageText(
        ctx.chat.id, progressMsg.message_id, null,
        `Operation cancelled by user\n\n✅ Completed: ${checked}\n⏭ Skipped/not attempted: ${Math.max(0, addresses.length - checked)}\n❌ Failed: 0`,
        { parse_mode: 'Markdown' }
      );
      return;
    }

    if (withBalance.length === 0) {
      await ctx.telegram.editMessageText(
        ctx.chat.id, progressMsg.message_id, null,
        buildBalanceEmptyState(addresses.length, skippedNetworks),
        { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Menu', 'menu:main')]]) }
      );
      return;
    }

    const lines = withBalance.map(w => {
      const netLines = w.networks.map(n => {
        const usdStr = n.usd != null ? ` ≈ $${n.usd.toFixed(2)}` : '';
        return `  • ${n.name}: ${n.balance.toFixed(6)} ${n.symbol}${usdStr}`;
      }).join('\n');
      return `*Main ${w.index}* \`${short(w.address)}\`\n${netLines}`;
    });

    const header = `📊 *Balance Results* — Main Wallets\n`;
    const footer = buildBalanceFooter(withBalance.length, noBalanceCount, skippedNetworks);

    const chunks = [];
    let current = header;
    for (const line of lines) {
      if ((current + '\n' + line).length > 3500) { chunks.push(current); current = line; }
      else { current += (current === header ? '' : '\n\n') + line; }
    }
    chunks.push(current + footer);

    await ctx.telegram.editMessageText(ctx.chat.id, progressMsg.message_id, null, chunks[0], { parse_mode: 'Markdown' });
    for (let i = 1; i < chunks.length; i++) await ctx.reply(chunks[i], { parse_mode: 'Markdown' });
  } catch (e) {
    await ctx.telegram.editMessageText(ctx.chat.id, progressMsg.message_id, null, `❌ Error: ${e.message}`);
  } finally {
    finishJob(job);
  }
});

bot.action(/^bal:n:(.+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const network = ctx.match[1];
  setSession(ctx.from.id, { step: 'bal:addr', network });
  ctx.reply(`📊 Send the wallet address to check on *${NETWORKS[network]?.name}*:`, {
    parse_mode: 'Markdown',
  });
});

// /balance command → tab selection → wallet count → check all networks
bot.action(/^bl:t:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum = parseInt(ctx.match[1]);
  const count  = (storage.get(ctx.from.id).walletTabs[tabNum] || []).length;

  if (count === 0) {
    return ctx.answerCbQuery(`Tab ${tabNum} is empty!`, { show_alert: true });
  }

  setSession(ctx.from.id, { step: 'bal:wcount', balTab: tabNum, balTabTotal: count });
  await respond(ctx,
    `📊 *Tab ${tabNum}* has *${count}* wallets.\n\nHow many wallets to check? (1–${count}):`,
    { parse_mode: 'Markdown' }
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// DISPERSE FLOW
// ─────────────────────────────────────────────────────────────────────────────

// Token type chosen first (via /disperse command)
bot.action('d:type:nat', async (ctx) => {
  await ctx.answerCbQuery();
  resetDisperseSession(ctx.from.id, createDisperseSessionState({
    disperse: {
      kind: 'native',
      tokenAddress: null,
    },
  }));
  await showDisperseSourceWallet(ctx);
});

bot.action('d:type:erc', async (ctx) => {
  await ctx.answerCbQuery();
  resetDisperseSession(ctx.from.id, createDisperseSessionState({
    disperse: {
      kind: 'erc20',
      tokenAddress: null,
    },
  }));
  await showDisperseSourceWallet(ctx);
});

bot.action('d:type:nft', async (ctx) => {
  await ctx.answerCbQuery();
  resetDisperseSession(ctx.from.id, createDisperseSessionState({ isNft: true }));
  await respond(ctx, '🖼 *NFT Transfer*\n\nSelect network:', {
    parse_mode: 'Markdown',
    ...kbNetworks('nft:n:'),
  });
});

// ─────────────────────────────────────────────────────────────────────────────
function nftCheckTabKeyboard(userId, selected = []) {
  const data = storage.get(userId);
  const rows = [];
  for (let i = 1; i <= TOTAL_TABS; i += 2) {
    const row = [];
    for (let j = i; j <= Math.min(i + 1, TOTAL_TABS); j++) {
      const count = (data.walletTabs[j] || []).length;
      const on = selected.includes(j);
      row.push(Markup.button.callback((on ? '✅' : '⬜') + ' Tab ' + j + ' (' + count + ')', 'nftc:t:' + j));
    }
    rows.push(row);
  }
  const totalWallets = selected.reduce((sum, tab) => sum + (data.walletTabs[tab] || []).length, 0);
  rows.push([Markup.button.callback(
    selected.length ? '✅ Scan ' + selected.length + ' tab(s), ' + totalWallets + ' wallet(s)' : '⬜ Select at least one tab',
    selected.length ? 'nftc:tabs:ok' : 'nftc:tabs:noop'
  )]);
  rows.push([Markup.button.callback('🔙 Cancel', 'menu:main')]);
  return Markup.inlineKeyboard(rows);
}

function nftCheckTabText(userId, selected = []) {
  const data = storage.get(userId);
  const totalWallets = selected.reduce((sum, tab) => sum + (data.walletTabs[tab] || []).length, 0);
  return '🔎 *NFT Holder Check*\n\nSelect wallet tabs to scan.\n\nSelected: *' + selected.length + '* tab(s), *' + totalWallets + '* wallet(s)';
}

bot.action(/^nftc:n:(.+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const network = ctx.match[1];
  if (!NETWORKS[network]) return;
  setSession(ctx.from.id, { step: 'nftc:tabs', network, nftCheckTabs: [] });
  await respond(ctx, nftCheckTabText(ctx.from.id, []), {
    parse_mode: 'Markdown',
    ...nftCheckTabKeyboard(ctx.from.id, []),
  });
});

bot.action(/^nftc:t:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  if (session.step !== 'nftc:tabs') return ctx.answerCbQuery('Session expired. Use /menu.', { show_alert: true });
  const tab = Number(ctx.match[1]);
  const current = session.nftCheckTabs || [];
  const next = current.includes(tab) ? current.filter((t) => t !== tab) : [...current, tab].sort((a, b) => a - b);
  setSession(ctx.from.id, { nftCheckTabs: next });
  await ctx.editMessageText(nftCheckTabText(ctx.from.id, next), {
    parse_mode: 'Markdown',
    ...nftCheckTabKeyboard(ctx.from.id, next),
  });
});

bot.action('nftc:tabs:noop', (ctx) => ctx.answerCbQuery('Select at least one tab.', { show_alert: true }));

bot.action('nftc:tabs:ok', async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  if (session.step !== 'nftc:tabs' || !session.nftCheckTabs?.length) {
    return ctx.answerCbQuery('Select at least one tab.', { show_alert: true });
  }
  setSession(ctx.from.id, { step: 'nftc:contract' });
  await respond(ctx, 'Send the NFT contract address to scan in the selected tabs.');
});

// NFT FLOW
// ─────────────────────────────────────────────────────────────────────────────

bot.action(/^nft:n:(.+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const network = ctx.match[1];
  if (!NETWORKS[network]) return;
  setSession(ctx.from.id, { network });

  // Show tab selection
  const data = storage.get(ctx.from.id);
  const rows = [];
  for (let i = 1; i <= TOTAL_TABS; i += 2) {
    const row = [];
    for (let j = i; j <= Math.min(i + 1, TOTAL_TABS); j++) {
      const count = (data.walletTabs[j] || []).length;
      row.push(Markup.button.callback(`Tab ${j} (${count})`, `nft:t:${j}`));
    }
    rows.push(row);
  }
  rows.push([Markup.button.callback('🔙 Cancel', 'menu:main')]);
  await respond(ctx, `🖼 *NFT Transfer — ${NETWORKS[network].name}*\n\nWhich tab to scan for NFTs?`, {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard(rows),
  });
});

bot.action(/^nft:t:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum = parseInt(ctx.match[1]);
  const count  = (storage.get(ctx.from.id).walletTabs[tabNum] || []).length;
  if (count === 0) return ctx.answerCbQuery('Tab is empty!', { show_alert: true });

  setSession(ctx.from.id, { step: 'nft:selmode', nftTab: tabNum, nftTabTotal: count, nftWalletIndices: null });
  await respond(ctx,
    `🖼 *Tab ${tabNum}* has *${count}* wallets.\n\nHow do you want to select them?`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [
          Markup.button.callback('🔢 First N wallets',  'nft:sel:first'),
          Markup.button.callback('🎯 Pick by wallet ID', 'nft:sel:pick'),
        ],
        [Markup.button.callback('🔙 Cancel', 'menu:main')],
      ]),
    }
  );
});

bot.action('nft:sel:first', async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  if (session.step !== 'nft:selmode') return ctx.answerCbQuery('Session expired. Use /menu.', { show_alert: true });
  setSession(ctx.from.id, { step: 'nft:count' });
  await respond(ctx,
    `🔢 *How many wallets to scan?*\n\nEnter a number (1–${session.nftTabTotal}):`,
    { parse_mode: 'Markdown' }
  );
});

bot.action('nft:sel:pick', async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  if (session.step !== 'nft:selmode') return ctx.answerCbQuery('Session expired. Use /menu.', { show_alert: true });
  setSession(ctx.from.id, { step: 'nft:walletids' });
  await respond(ctx,
    `🎯 *Pick wallet IDs*\n\nWallets are numbered 1–${session.nftTabTotal} in Tab ${session.nftTab}.\n\nType the IDs to scan (comma-separated, ranges ok):\n\n_Examples:_ \`1,3,5\` or \`1-10\` or \`1,5-8,12\``,
    { parse_mode: 'Markdown' }
  );
});

// Wallet holder toggle keyboard
function kbNftWallets(holders, selected = []) {
  const rows = [];
  for (let i = 0; i < holders.length; i++) {
    const h  = holders[i];
    const on = selected.includes(i);
    const label = `${on ? '✅' : '⬜'} ${h.walletIndex} (${h.amount} NFT${h.amount > 1 ? 's' : ''})`;
    if (i % 2 === 0) rows.push([]);
    rows[rows.length - 1].push(Markup.button.callback(label, `nft:w:${i}`));
  }
  rows.push([Markup.button.callback(
    selected.length > 0 ? `✅ Confirm (${selected.length} wallets)` : '⬜ Select at least one',
    selected.length > 0 ? 'nft:wok' : 'nft:wnoop'
  )]);
  rows.push([Markup.button.callback('🔙 Cancel', 'menu:main')]);
  return Markup.inlineKeyboard(rows);
}

bot.action(/^nft:w:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const idx     = parseInt(ctx.match[1]);
  const session = getSession(ctx.from.id);
  const sel     = session.nftSelectedWallets || [];
  const newSel  = sel.includes(idx) ? sel.filter(i => i !== idx) : [...sel, idx];
  setSession(ctx.from.id, { nftSelectedWallets: newSel });

  const holders = session.nftScanResults.holders;
  await ctx.editMessageText(
    `🖼 *${session.nftScanResults.nftName}*\n\nSelect wallets to transfer from:`,
    { parse_mode: 'Markdown', ...kbNftWallets(holders, newSel) }
  );
});

bot.action('nft:wnoop', (ctx) => ctx.answerCbQuery('Select at least one wallet!', { show_alert: true }));

bot.action('nft:all', async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  const allIdx  = session.nftScanResults.holders.map((_, i) => i);
  setSession(ctx.from.id, { step: 'nft:dst', nftSelectedWallets: allIdx });
  await showNftDestination(ctx);
});

function getAllWalletTabScanTargets(userId, selectedTabs = null) {
  const data = storage.get(userId);
  const tabs = Array.isArray(selectedTabs) && selectedTabs.length ? selectedTabs : Array.from({ length: TOTAL_TABS }, (_, i) => i + 1);
  const wallets = [];
  for (const tab of tabs) {
    const tabWallets = data.walletTabs[tab] || [];
    for (let i = 0; i < tabWallets.length; i++) {
      const wallet = tabWallets[i];
      if (!wallet?.address) continue;
      wallets.push({
        walletIndex: `Tab ${tab} Wallet ${i + 1}`,
        tab,
        tabWalletIndex: i + 1,
        address: wallet.address,
      });
    }
  }
  return wallets;
}

async function runNftHolderCheck(ctx, userId, tokenId = null) {
  const session = getSession(userId);
  const wallets = getAllWalletTabScanTargets(userId, session.nftCheckTabs);
  if (wallets.length === 0) {
    clearSession(userId);
    return ctx.reply('No wallets found in your tabs.');
  }

  const job = await startOperationJob(ctx, 'NFT holder check');
  if (!job) return;

  const tabCount = Array.isArray(session.nftCheckTabs) ? session.nftCheckTabs.length : 0;
  const scanMsg = await ctx.reply('⏳ Scanning NFT holders... 0/' + wallets.length + '\nSelected tabs: ' + (tabCount || 'selected'), { ...cancelKeyboard() });
  let checked = 0;
  let lastSeen = 0;
  let lastProgressEditAt = 0;
  const onProgress = async (current, total, phase = 'done') => {
    if (phase === 'done') checked = current;
    else lastSeen = Math.max(lastSeen, current);

    const now = Date.now();
    const isFinal = phase === 'done' && current >= total;
    const isFirst = phase !== 'done' && current === 1;
    if (!isFinal && !isFirst && now - lastProgressEditAt < 1500) return;
    lastProgressEditAt = now;

    const display = phase === 'done' ? checked : Math.max(lastSeen, checked);
    const line = phase === 'done'
      ? '⏳ Scanning NFT holders... ' + display + '/' + total
      : '⏳ Checking wallet ' + display + '/' + total;
    await ctx.telegram.editMessageText(
      ctx.chat.id,
      scanMsg.message_id,
      null,
      line + '\nCompleted: ' + checked + '/' + total,
      { ...cancelKeyboard() }
    ).catch(() => {});
  };

  try {
    const results = await scanWalletsForNFT({
      networkName: session.network,
      contractAddress: session.nftCheckContract,
      wallets,
      tokenId,
      onProgress,
      cancellationToken: job.token,
      fastHoldersOnly: true,
    });

    if (isJobCancelled(job) || results.cancelled) {
      clearSession(userId);
      const skipped = Math.max(0, wallets.length - checked);
      return ctx.telegram.editMessageText(
        ctx.chat.id,
        scanMsg.message_id,
        null,
        buildCancellationCountSummary({ completed: checked, skipped, failed: results.issues?.length || 0 })
      ).catch(() => {});
    }

    const holders = [...results.holders].sort((a, b) => {
      const ta = Number(a.tab || String(a.walletIndex).match(/Tab (\d+)/)?.[1] || 0);
      const tb = Number(b.tab || String(b.walletIndex).match(/Tab (\d+)/)?.[1] || 0);
      const wa = Number(a.tabWalletIndex || String(a.walletIndex).match(/Wallet (\d+)/)?.[1] || 0);
      const wb = Number(b.tabWalletIndex || String(b.walletIndex).match(/Wallet (\d+)/)?.[1] || 0);
      return ta - tb || wa - wb;
    });
    const issueLines = (results.issues || []).slice(0, 8).map((issue) => `• ${issue.walletIndex}: ${issue.error}`);
    const issueBlock = issueLines.length ? `\n\nScan issues:\n${issueLines.join('\n')}` : '';

    if (holders.length === 0) {
      clearSession(userId);
      const emptyResultText = (results.issues || []).length
        ? `🔎 *${results.nftName}* (${results.nftType})\n\nNo holders were found in the completed checks, but ${(results.issues || []).length} wallet check(s) failed. Retry or lower NFT_HOLDER_SCAN_CONCURRENCY if this keeps happening.${issueBlock}`
        : `🔎 *${results.nftName}* (${results.nftType})\n\nNo wallets in your tabs hold this NFT.`;
      return ctx.telegram.editMessageText(
        ctx.chat.id,
        scanMsg.message_id,
        null,
        emptyResultText,
        { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Menu', 'menu:main')]]) }
      );
    }

    const lines = holders.map((h) => {
      const ids = Array.isArray(h.tokenIds) && h.tokenIds.length
        ? (h.tokenIds.length <= 5 ? h.tokenIds.map((id) => `#${id}`).join(', ') : `#${h.tokenIds.slice(0, 5).join(', #')}... +${h.tokenIds.length - 5} more`)
        : 'token IDs not resolved';
      return `• *${h.walletIndex}* - ${h.amount} NFT${Number(h.amount) === 1 ? '' : 's'} (${ids})\n  \`${h.address}\``;
    });
    const chunks = splitTelegramTextByLines({
      header: `🔎 *${results.nftName}* (${results.nftType})\nFound holders in *${holders.length}* wallet(s):\n`,
      lines,
      footer: `${issueBlock}\n\nSend from:`,
    });
    const kb = Markup.inlineKeyboard([
      [
        Markup.button.callback(`✅ All ${holders.length} wallets`, 'nft:all'),
        Markup.button.callback('📋 Select specific', 'nft:sel'),
      ],
      [Markup.button.callback('🏠 Menu', 'menu:main')],
    ]);
    results.holders = holders;
    setSession(userId, { nftScanResults: results, step: 'nft:pick', nftTab: null, nftWalletIndices: null });
    await editThenReplyChunks(ctx, scanMsg, chunks, { parse_mode: 'Markdown' }, kb);
  } catch (error) {
    clearSession(userId);
    await ctx.telegram.editMessageText(ctx.chat.id, scanMsg.message_id, null, `❌ NFT holder check failed: ${normalizeErrorMessage(error)}`).catch(() => {});
  } finally {
    finishJob(job, { completedItems: checked });
  }
}

bot.action('nft:sel', async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  const holders = session.nftScanResults.holders;
  setSession(ctx.from.id, { step: 'nft:wallets', nftSelectedWallets: [] });

  if (holders.length > 10) {
    const holderList = holders.map((h, i) => `${i + 1}. ${h.walletIndex}`).join('\n');
    await respond(ctx,
      `📋 Enter holder numbers to send from (comma-separated):\n\n${holderList}`,
      { parse_mode: 'Markdown' }
    );
  } else {
    await respond(ctx,
      `🖼 *${session.nftScanResults.nftName}*\n\nSelect wallets to transfer from:`,
      { parse_mode: 'Markdown', ...kbNftWallets(holders, []) }
    );
  }
});

bot.action('nft:wok', async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  if (!session.nftSelectedWallets?.length) {
    return ctx.answerCbQuery('Select at least one wallet!', { show_alert: true });
  }
  setSession(ctx.from.id, { step: 'nft:dst' });
  await showNftDestination(ctx);
});

// Runs the NFT scan and displays results
async function runNftScan(ctx, userId, tokenId) {
  const session  = getSession(userId);
  const data     = storage.get(ctx.from.id);
  const allNftTabWallets = data.walletTabs[session.nftTab] || [];
  const tabWallets = session.nftWalletIndices
    ? session.nftWalletIndices.map(idx => allNftTabWallets[idx - 1]).filter(Boolean)
    : allNftTabWallets.slice(0, session.nftScanCount);
  const wallets = tabWallets.map((w, i) => ({
    walletIndex: session.nftWalletIndices ? session.nftWalletIndices[i] : i + 1,
    address: w.address,
  }));

  const job = await startOperationJob(ctx, 'NFT scan');
  if (!job) return;

  let scanMsg;
  try {
    scanMsg = await ctx.reply(
      `⏳ Scanning ${wallets.length} wallets for NFTs...`,
      { ...cancelKeyboard() }
    );
  } catch {
    scanMsg = null;
  }

  let checked = 0;
  let lastProgressEditAt = 0;
  const onProgress = async (current, total) => {
    checked = current;
    const now = Date.now();
    if (!scanMsg || (current < total && now - lastProgressEditAt < 2000)) return;
    lastProgressEditAt = now;
    try {
      await ctx.telegram.editMessageText(
        ctx.chat.id, scanMsg.message_id, null,
        `⏳ Scanning... ${current}/${total} wallets`,
        { ...cancelKeyboard() }
      );
    } catch {}
  };

  try {
    const results = await scanWalletsForNFT({
      networkName:     session.network,
      contractAddress: session.nftContract,
      wallets,
      tokenId,
      onProgress,
      cancellationToken: job.token,
    });

    if (isJobCancelled(job) || results.cancelled) {
      clearSession(userId);
      const completed = Math.min(checked, wallets.length);
      const skipped = Math.max(0, wallets.length - completed);
      const txt = buildCancellationCountSummary({ completed, skipped, failed: results.issues?.length || 0 });
      if (scanMsg) {
        await ctx.telegram.editMessageText(ctx.chat.id, scanMsg.message_id, null, txt);
      } else {
        await ctx.reply(txt);
      }
      return;
    }

    setSession(userId, { nftScanResults: results });
    const issueLines = (results.issues || []).slice(0, 8).map((issue) => `• Wallet ${issue.walletIndex}: ${issue.error}`);
    const issueBlock = issueLines.length ? `\n\nScan issues:\n${issueLines.join('\n')}` : '';

    if (results.holders.length === 0) {
      const txt = `🖼 *${results.nftName}*\n\nNo wallets in Tab ${session.nftTab} hold this NFT.${issueBlock}`;
      if (scanMsg) {
        await ctx.telegram.editMessageText(ctx.chat.id, scanMsg.message_id, null, txt, {
          parse_mode: 'Markdown',
          ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Menu', 'menu:main')]]),
        });
      } else {
        ctx.reply(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Menu', 'menu:main')]]) });
      }
      clearSession(userId);
      return;
    }

    // Format results
    const lines = results.holders.map(h => {
      if (!h.tokenIdsResolved) {
        return `• *Wallet ${h.walletIndex}* - ${h.amount} NFT${h.amount > 1 ? 's' : ''} (token IDs will be resolved before transfer)`;
      }
      const ids = h.tokenIds.length <= 5
        ? h.tokenIds.map(id => `#${id}`).join(', ')
        : `#${h.tokenIds.slice(0, 5).join(', #')}... +${h.tokenIds.length - 5} more`;
      return `• *Wallet ${h.walletIndex}* - ${h.amount} NFT${h.amount > 1 ? 's' : ''} (${ids})`;
    });

    const chunks = splitTelegramTextByLines({
      header: `🖼 *${results.nftName}* (${results.nftType})\nFound in *${results.holders.length}* wallet(s):\n`,
      lines,
      footer: `${issueBlock}\n\nSend from:`,
    });

    const kb = Markup.inlineKeyboard([
      [
        Markup.button.callback(`✅ All ${results.holders.length} wallets`, 'nft:all'),
        Markup.button.callback('📋 Select specific', 'nft:sel'),
      ],
      [Markup.button.callback('🔙 Cancel', 'menu:main')],
    ]);

    if (scanMsg) {
      await editThenReplyChunks(ctx, scanMsg, chunks, { parse_mode: 'Markdown' }, kb);
    } else {
      for (let i = 0; i < chunks.length; i++) {
        await ctx.reply(chunks[i], {
          parse_mode: 'Markdown',
          ...(i === chunks.length - 1 ? kb : {}),
        });
      }
    }

    setSession(userId, { step: 'nft:pick' });
  } catch (e) {
    const errTxt = `❌ Scan error: ${normalizeErrorMessage(e)}`;
    if (scanMsg) {
      ctx.telegram.editMessageText(ctx.chat.id, scanMsg.message_id, null, errTxt);
    } else {
      ctx.reply(errTxt);
    }
    clearSession(userId);
  } finally {
    finishJob(job);
  }
}

async function showNftDestination(ctx) {
  const data     = storage.get(ctx.from.id);
  const profiles = data.profiles || [];
  const rows     = [];

  if (profiles.length > 0) {
    profiles.forEach((p, i) => rows.push([
      Markup.button.callback(`👤 ${p.name} — ${short(p.address)}`, `nft:pdst:${i}`),
    ]));
  }

  data.mainWallets.forEach((w, i) => rows.push([
    Markup.button.callback(`🔑 ${i + 1}. ${short(w.address)}`, `nft:dst:${i}`),
  ]));

  if (profiles.length === 0) {
    rows.push([Markup.button.callback('➕ Add Profile', 'menu:profiles')]);
  }

  rows.push([Markup.button.callback('🔙 Cancel', 'menu:main')]);

  const hint = profiles.length === 0
    ? '🔑 *Select destination wallet:*\n\n_Tip: Add profiles for named destination addresses._'
    : '🔑 *Select destination wallet:*';

  await respond(ctx, hint, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) });
}

bot.action(/^nft:pdst:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const idx     = parseInt(ctx.match[1]);
  const data    = storage.get(ctx.from.id);
  const profile = (data.profiles || [])[idx];
  if (!profile) return ctx.answerCbQuery('Profile not found.', { show_alert: true });
  setSession(ctx.from.id, { step: 'nft:gas', nftDstAddress: profile.address, nftDstLabel: profile.name });
  await showNftGasSpeed(ctx);
});

bot.action(/^nft:dst:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const dstIdx = parseInt(ctx.match[1]);
  const data   = storage.get(ctx.from.id);
  const dst    = data.mainWallets[dstIdx];
  setSession(ctx.from.id, { step: 'nft:gas', nftDstIdx: dstIdx, nftDstAddress: dst.address, nftDstLabel: `Wallet ${dstIdx + 1}` });
  await showNftGasSpeed(ctx);
});

function showNftGasSpeed(ctx) {
  return respond(ctx,
    `⛽ *Gas Speed*\n\n🐢 *Eco* — lowest fee, may confirm slower\n🐌 *Slow* — lower fees\n⚡ *Fast* — standard\n🚀 *Turbo* — priority`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [
          Markup.button.callback('🐢 Eco',   'nft:gas:eco'),
          Markup.button.callback('🐌 Slow',  'nft:gas:slow'),
          Markup.button.callback('⚡ Fast',  'nft:gas:fast'),
          Markup.button.callback('🚀 Turbo', 'nft:gas:turbo'),
        ],
        [Markup.button.callback('🔙 Cancel', 'menu:main')],
      ]),
    }
  );
}

async function getNftBurnRiskForSession(session) {
  const contractAddress = session?.nftContract || session?.nftCheckContract || session?.nftScanResults?.contractAddress;
  if (!contractAddress || !session?.network) return { risky: false, verified: false, reason: null };
  try {
    return await getVerifiedBurnOnTransferRisk(makeProvider(session.network), contractAddress);
  } catch {
    return { risky: false, verified: false, reason: null };
  }
}

function buildBurnRiskWarningBlock(results, fallbackCollection = null) {
  const collections = new Set(
    (results || [])
      .filter((result) => result.burnRisk)
      .map((result) => result.collection || fallbackCollection)
      .filter(Boolean)
  );
  if (fallbackCollection && collections.size === 0) collections.add(fallbackCollection);
  if (collections.size === 0) return '';
  return `\n\n⚠️ Burn-on-transfer warning for ${[...collections].join(', ')}:\n${BURN_ON_TRANSFER_WARNING}`;
}

async function showNftTransferSummary(ctx, gasSpeed) {
  const session  = getSession(ctx.from.id);
  const scan     = session.nftScanResults;
  const selIdx   = session.nftSelectedWallets;
  const chosen   = selIdx.map(i => scan.holders[i]);
  const totalNFTs = chosen.reduce((s, h) => s + (h.tokenIdsResolved ? h.tokenIds.length : h.amount), 0);
  const gasLabel  = { eco: '🐢 Eco', slow: '🐌 Slow', fast: '⚡ Fast', turbo: '🚀 Turbo' }[gasSpeed];
  const dstLabel  = session.nftDstLabel || short(session.nftDstAddress);
  const burnWarning = session.nftBurnRiskWarning
    ? `\n*Safety:* Burn-on-transfer override confirmed.\n${BURN_ON_TRANSFER_WARNING}\n`
    : '';

  setSession(ctx.from.id, { step: 'nft:confirm', nftGasSpeed: gasSpeed });

  await respond(ctx,
    `📋 *NFT Transfer Summary*\n\n` +
    `*Collection:* ${scan.nftName}\n` +
    `*Type:* ${scan.nftType}\n` +
    `*Network:* ${NETWORKS[session.network].name}\n` +
    `*From:* ${chosen.length} wallet(s)\n` +
    `*Total NFTs:* ${totalNFTs}\n` +
    `*To:* ${dstLabel} \`${short(session.nftDstAddress)}\`\n` +
    `*Gas:* ${gasLabel}\n` +
    `${burnWarning}\n` +
    `Confirm to start transferring.`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [
          Markup.button.callback('✅ Confirm & Send', 'nft:go'),
          Markup.button.callback('❌ Cancel', 'menu:main'),
        ],
      ]),
    }
  );
}

bot.action(/^nft:gas:(eco|slow|fast|turbo)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const gasSpeed = ctx.match[1];
  const session  = getSession(ctx.from.id);
  const scan     = session.nftScanResults;

  const burnRisk = await getNftBurnRiskForSession(session);
  if (burnRisk.risky) {
    setSession(ctx.from.id, {
      step: ALLOW_BURN_ON_TRANSFER_OVERRIDE ? 'nft:burnconfirm' : 'nft:blocked',
      nftGasSpeed: gasSpeed,
      nftBurnRiskReason: burnRisk.reason,
      nftBurnRiskWarning: BURN_ON_TRANSFER_WARNING,
      nftBurnOverrideAccepted: false,
    });

    if (!ALLOW_BURN_ON_TRANSFER_OVERRIDE) {
      await respond(ctx,
        `🛡 *Blocked for safety*\n\n` +
        `${BURN_ON_TRANSFER_WARNING}\n\n` +
        `*Collection:* ${scan.nftName}\n` +
        `*Reason:* ${burnRisk.reason || BURN_ON_TRANSFER_SKIP_REASON}\n\n` +
        `Override is disabled on this bot.\n\nNo NFTs were transferred.`,
        {
          parse_mode: 'Markdown',
          ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Menu', 'menu:main')]]),
        }
      );
      return;
    }

    await respond(ctx,
      `⚠️ *Burn-on-transfer risk detected*\n\n` +
      `${BURN_ON_TRANSFER_WARNING}\n\n` +
      `*Collection:* ${scan.nftName}\n` +
      `*Reason:* ${burnRisk.reason || BURN_ON_TRANSFER_SKIP_REASON}\n\n` +
      `To continue, type exactly:\n\`I UNDERSTAND\``,
      { parse_mode: 'Markdown' }
    );
    return;
  }

  setSession(ctx.from.id, { nftBurnRiskReason: null, nftBurnRiskWarning: null, nftBurnOverrideAccepted: false });
  await showNftTransferSummary(ctx, gasSpeed);
});

bot.action('nft:go', async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  if (session.step !== 'nft:confirm') {
    return ctx.answerCbQuery('Session expired. Use /menu.', { show_alert: true });
  }

  const job = await startOperationJob(ctx, 'NFT transfer');
  if (!job) return;

  const data    = storage.get(ctx.from.id);
  const scan    = session.nftScanResults;
  const tabWallets = session.nftTab ? (data.walletTabs[session.nftTab] || []) : null;
  const statusMsg = await ctx.reply(
    `🖼 *Preparing NFT transfer...*`,
    { parse_mode: 'Markdown', ...cancelKeyboard() }
  );

  try {
    let selectedHolders = session.nftSelectedWallets.map(i => scan.holders[i]);
    if (scan.nftType === 'ERC721' && selectedHolders.some((h) => !h.tokenIdsResolved)) {
      await ctx.telegram.editMessageText(
        ctx.chat.id, statusMsg.message_id, null,
        `🖼 *Resolving NFT token IDs...*\n\n${selectedHolders.length} wallet(s) queued.`,
        { parse_mode: 'Markdown', ...cancelKeyboard() }
      ).catch(() => {});

      const resolved = await resolveERC721TokenIdsForWallets(
        session.network,
        scan.contractAddress,
        selectedHolders.map((holder) => ({ ...holder })),
        makeProvider(session.network),
        async (done, total) => {
          await ctx.telegram.editMessageText(
            ctx.chat.id, statusMsg.message_id, null,
            `🖼 *Resolving NFT token IDs...*\n\n${Math.min(done, total)}/${total} token checks`,
            { parse_mode: 'Markdown', ...cancelKeyboard() }
          ).catch(() => {});
        },
        job.token
      );

      selectedHolders = resolved;
    }

    if (isJobCancelled(job)) {
      clearSession(ctx.from.id);
      await ctx.telegram.editMessageText(
        ctx.chat.id, statusMsg.message_id, null,
        buildCancellationCountSummary({ completed: 0, skipped: selectedHolders.length, failed: 0 })
      ).catch(() => {});
      return;
    }

    // Build transfers array — look up private keys from storage
    const preflightResults = [];
    const transfers = selectedHolders.map((holder) => {
      const sourceTabWallets = holder.tab ? (data.walletTabs[holder.tab] || []) : (tabWallets || []);
      const tabEntry = sourceTabWallets.find(w => w.address.toLowerCase() === holder.address.toLowerCase());
      if (!tabEntry?.privateKey) {
        preflightResults.push({
          walletIndex: holder.walletIndex,
          address: holder.address,
          status: 'fail',
          error: 'wallet private key missing',
        });
        return null;
      }
      if (!holder.tokenIds.length) {
        preflightResults.push({
          walletIndex: holder.walletIndex,
          address: holder.address,
          status: 'fail',
          error: 'could not resolve NFT token IDs',
        });
        return null;
      }
      return {
        walletIndex: holder.walletIndex,
        address:     holder.address,
        privateKey:  tabEntry?.privateKey,
        tokenIds:    holder.tokenIds,
        amount:      holder.amount,
      };
    }).filter(Boolean);

    clearSession(ctx.from.id);

    if (transfers.length === 0) {
      await ctx.telegram.editMessageText(
        ctx.chat.id, statusMsg.message_id, null,
        '❌ *Error:* no transferable NFTs were found. Token IDs may not have resolved, the NFT may no longer be in the wallet, or the wallet key is missing.',
        { parse_mode: 'Markdown' }
      ).catch(() => {});
      return;
    }

    await ctx.telegram.editMessageText(
      ctx.chat.id, statusMsg.message_id, null,
      `🖼 *Transferring NFTs...*\n\n${transfers.length} wallet(s) queued.`,
      { parse_mode: 'Markdown', ...cancelKeyboard() }
    ).catch(() => {});

    let log = '';
    let lastEdit = 0;

    const onProgress = async (line) => {
      log += line + '\n';
      const now = Date.now();
      if (now - lastEdit > 2000) {
        lastEdit = now;
        try {
          await ctx.telegram.editMessageText(
            ctx.chat.id, statusMsg.message_id, null,
            `🖼 *Transferring NFTs...*\n\n${log.slice(-2500)}`,
            { parse_mode: 'Markdown', disable_web_page_preview: true, ...cancelKeyboard() }
          );
        } catch {}
      }
    };

    const transferResults = await withJobTimeout(
      transferNFTs({
        networkName:     session.network,
        contractAddress: scan.contractAddress,
        nftType:         scan.nftType,
        transfers,
        destAddress:     session.nftDstAddress,
        gasSpeed:        session.nftGasSpeed,
        onProgress,
        allowBurnOnTransfer: session.nftBurnOverrideAccepted === true,
        cancellationToken: job.token,
        dryRun: DRY_RUN_MODE,
      }),
      job,
      NFT_TRANSFER_JOB_TIMEOUT_MS,
      `NFT transfer timed out after ${Math.round(NFT_TRANSFER_JOB_TIMEOUT_MS / 60000)} minute(s)`
    );
    const results = [...preflightResults, ...transferResults];

    const ok   = results.filter(r => r.status === 'ok').length;
    const fail = results.filter(r => r.status === 'fail').length;
    const skip = results.filter(r => r.status === 'skip').length;
    const dryRun = results.some((r) => r.status === 'dry-run');
    const summaryTitle =
      ok > 0
        ? (fail > 0 ? '⚠️ NFT Transfer Finished with Errors' : '✅ NFT Transfer Complete')
        : (fail > 0 ? '❌ NFT Transfer Failed' : (skip > 0 ? '🛡 NFT Transfer Blocked for Safety' : 'ℹ️ NFT Transfer Finished'));
    const burnWarningBlock = buildBurnRiskWarningBlock(
      results,
      session.nftBurnRiskWarning ? scan.nftName : null
    );
    const summary =
      `${isJobCancelled(job) ? buildCancellationSummary(results) + '\n\n' : ''}` +
      `${dryRun ? `🧪 ${DRY_RUN_TEXT}\n\n` : ''}` +
      `${summaryTitle}\n\n` +
      `📊 ${dryRun ? `Planned: ${results.filter((r) => r.status === 'dry-run').length}` : `Success: ${ok}` } | Skipped: ${skip} | Failed: ${fail}${burnWarningBlock}\n\n` +
      `${dryRun ? buildDryRunOutcomeReport(results, { maxDetailLines: 40 }) : buildWalletOutcomeReport(results, { includeSkipped: true, detailStyle: 'walletTokens', maxDetailLines: 40 })}\n\n` +
      `${log.slice(-600)}`;

    await ctx.telegram.editMessageText(
      ctx.chat.id, statusMsg.message_id, null,
      summary,
      { disable_web_page_preview: true }
    );
  } catch (e) {
    await ctx.telegram.editMessageText(
      ctx.chat.id, statusMsg.message_id, null,
      `❌ *Error:* ${normalizeErrorMessage(e)}`,
      { parse_mode: 'Markdown' }
    );
  } finally {
    finishJob(job);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// PROFILES — named destination addresses (no private keys)
// ─────────────────────────────────────────────────────────────────────────────

function showProfiles(ctx) {
  const data     = storage.get(ctx.from.id);
  const profiles = data.profiles || [];
  const rows     = [];

  if (profiles.length === 0) {
    rows.push([Markup.button.callback('➕ Add Profile', 'profiles:add')]);
  } else {
    profiles.forEach((p, i) => {
      rows.push([
        Markup.button.callback(`👤 ${p.name} — ${short(p.address)}`, `profiles:noop`),
        Markup.button.callback('🗑', `profiles:del:${i}`),
      ]);
    });
    rows.push([Markup.button.callback('➕ Add Profile', 'profiles:add')]);
  }
  rows.push([Markup.button.callback('🏠 Menu', 'menu:main')]);

  const txt = profiles.length === 0
    ? `👤 *Profiles*\n\nNo profiles yet. Add a named wallet address to use as destination.`
    : `👤 *Profiles* (${profiles.length})\n\nSaved destination addresses:`;

  return respond(ctx, txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) });
}

bot.action('menu:profiles', async (ctx) => {
  await ctx.answerCbQuery();
  clearSession(ctx.from.id);
  await showProfiles(ctx);
});

bot.action('profiles:noop', async (ctx) => { await ctx.answerCbQuery(); });

bot.action('profiles:add', async (ctx) => {
  await ctx.answerCbQuery();
  setSession(ctx.from.id, { step: 'profiles:name' });
  await respond(ctx, '👤 *Add Profile*\n\nEnter a name for this profile (e.g. "Alice", "Hot Wallet"):', {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Cancel', 'menu:profiles')]]),
  });
});

bot.action(/^profiles:del:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const idx  = parseInt(ctx.match[1]);
  const data = storage.get(ctx.from.id);
  const profiles = data.profiles || [];
  if (profiles[idx]) {
    const name = profiles[idx].name;
    profiles.splice(idx, 1);
    storage.updateUser(ctx.from.id, u => ({ ...u, profiles }));
    await ctx.answerCbQuery(`Deleted "${name}"`, { show_alert: false });
  }
  await showProfiles(ctx);
});

// ─────────────────────────────────────────────────────────────────────────────
// NFT HOLDER CHECK
// ─────────────────────────────────────────────────────────────────────────────

bot.action('menu:nftcheck', async (ctx) => {
  await ctx.answerCbQuery();
  clearSession(ctx.from.id);
  await respond(ctx, '🔎 *NFT Holder Check*\n\nSelect network:', {
    parse_mode: 'Markdown',
    ...kbNetworks('nftc:n:'),
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// SEND NFT — from main wallet to any address
// ─────────────────────────────────────────────────────────────────────────────

bot.action('menu:sendnft', async (ctx) => {
  await ctx.answerCbQuery();
  clearSession(ctx.from.id);
  const data = storage.get(ctx.from.id);
  if (data.mainWallets.length === 0) {
    return respond(ctx,
      '⚠️ *No main wallets imported.*\n\nImport a main wallet first.',
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('🔑 Import Wallet', 'mw:add'), Markup.button.callback('🔙 Cancel', 'menu:main')],
        ]),
      }
    );
  }
  setSession(ctx.from.id, { flow: 'sendnft' });
  await respond(ctx, '🖼 *Send NFT*\n\nSelect network:', {
    parse_mode: 'Markdown',
    ...kbNetworks('snft:n:'),
  });
});

bot.action(/^snft:n:(.+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const network = ctx.match[1];
  if (!NETWORKS[network]) return;
  setSession(ctx.from.id, { network });

  const data = storage.get(ctx.from.id);
  const rows = data.mainWallets.map((w, i) => [
    Markup.button.callback(`${i + 1}. ${short(w.address)}`, `snft:src:${i}`),
  ]);
  rows.push([Markup.button.callback('🔙 Cancel', 'menu:main')]);
  await respond(ctx, '🔑 *Select source wallet:*', {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard(rows),
  });
});

bot.action(/^snft:src:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const idx = parseInt(ctx.match[1]);
  setSession(ctx.from.id, { snftSrcIdx: idx, step: 'snft:contract' });
  await respond(ctx, '📝 *NFT Contract Address*\n\nPaste the NFT contract address:', {
    parse_mode: 'Markdown',
  });
});

bot.action(/^snft:gas:(eco|slow|fast|turbo)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const gasSpeed = ctx.match[1];
  const session  = getSession(ctx.from.id);
  const data     = storage.get(ctx.from.id);
  const src      = data.mainWallets[session.snftSrcIdx];
  const gasLabel = { eco: '🐢 Eco', slow: '🐌 Slow', fast: '⚡ Fast', turbo: '🚀 Turbo' }[gasSpeed];
  const typeLabel = session.snftType === 'ERC1155'
    ? `ERC-1155 (ID: ${session.snftTokenId}, Amount: ${session.snftAmount})`
    : `ERC-721 (ID: ${session.snftTokenId})`;

  setSession(ctx.from.id, { step: 'snft:confirm', snftGasSpeed: gasSpeed });
  await respond(ctx,
    `📋 *Send NFT Summary*\n\n` +
    `*Network:* ${NETWORKS[session.network].name}\n` +
    `*From:* \`${src.address}\`\n` +
    `*Contract:* \`${session.snftContract}\`\n` +
    `*Type:* ${typeLabel}\n` +
    `*To:* \`${session.snftDest}\`\n` +
    `*Gas:* ${gasLabel}\n\n` +
    `Confirm to send.`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [
          Markup.button.callback('✅ Confirm & Send', 'snft:go'),
          Markup.button.callback('❌ Cancel', 'menu:main'),
        ],
      ]),
    }
  );
});

bot.action('snft:go', async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  if (session.step !== 'snft:confirm') {
    return ctx.answerCbQuery('Session expired. Use /menu.', { show_alert: true });
  }

  const job = await startOperationJob(ctx, 'send NFT');
  if (!job) return;

  const data    = storage.get(ctx.from.id);
  const src     = data.mainWallets[session.snftSrcIdx];
  const network = resolveNetwork(session.network);
  const provider = makeProvider(session.network);
  const signer   = new ethers.Wallet(src.privateKey, provider);

  clearSession(ctx.from.id);

  const statusMsg = await ctx.reply('🖼 *Sending NFT...*', { parse_mode: 'Markdown', ...cancelKeyboard() });

  try {
    const gasOverrides = await getGasOverrides(provider, session.snftGasSpeed, session.network);
    const transfer = await sendSingleNFTWithVerification({
      signer,
      contractAddress: session.snftContract,
      nftType: session.snftType,
      fromAddress: src.address,
      destAddress: session.snftDest,
      tokenId: session.snftTokenId,
      amount: session.snftAmount,
      gasOverrides,
      cancellationToken: job.token,
      dryRun: DRY_RUN_MODE,
    });
    const doneText = DRY_RUN_MODE || transfer?.dryRun
      ? `🧪 ${DRY_RUN_TEXT}\n\n` +
        `• From: ${src.address}\n` +
        `• To: ${session.snftDest}\n` +
        `• Token: ${session.snftType === 'ERC1155' ? `${session.snftTokenId} x ${session.snftAmount}` : `#${session.snftTokenId}`}\n` +
        `• Estimated gas: ${transfer?.plannedAction?.estimatedGas || 'simulated'}`
      : (() => {
          const { tx } = transfer;
          const { url, text: linkText } = getExplorerTxLink(network, tx.hash);
          return isJobCancelled(job)
            ? buildCancellationCountSummary({ completed: 1, skipped: 0, failed: 0, txLinks: url ? [url] : [] })
            : `✅ *NFT Sent!*\n\n${linkText}`;
        })();
    await ctx.telegram.editMessageText(
      ctx.chat.id, statusMsg.message_id, null,
      doneText,
      { parse_mode: 'Markdown', disable_web_page_preview: true }
    );
  } catch (e) {
    if (e?.operationCancelled) {
      await ctx.telegram.editMessageText(
        ctx.chat.id, statusMsg.message_id, null,
        buildCancellationCountSummary({ completed: 0, skipped: 1, failed: 0 })
      );
      return;
    }
    await ctx.telegram.editMessageText(
      ctx.chat.id, statusMsg.message_id, null,
      `❌ *Failed:* ${normalizeErrorMessage(e)}`,
      { parse_mode: 'Markdown' }
    );
  } finally {
    finishJob(job);
  }
});

bot.action(/^snft:tid:(.+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tokenId = ctx.match[1];
  setSession(ctx.from.id, { snftTokenId: tokenId, step: 'snft:dst' });
  await showSnftDestination(ctx);
});

bot.action(/^snft:pdst:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const idx     = parseInt(ctx.match[1]);
  const data    = storage.get(ctx.from.id);
  const profile = (data.profiles || [])[idx];
  if (!profile) return ctx.answerCbQuery('Profile not found.', { show_alert: true });
  setSession(ctx.from.id, { snftDest: profile.address, step: 'snft:gas' });
  await showSnftGasSpeed(ctx);
});

bot.action(/^snft:dst:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const idx  = parseInt(ctx.match[1]);
  const data = storage.get(ctx.from.id);
  const dst  = data.mainWallets[idx];
  setSession(ctx.from.id, { snftDest: dst.address, step: 'snft:gas' });
  await showSnftGasSpeed(ctx);
});

async function showSnftDestination(ctx) {
  const data     = storage.get(ctx.from.id);
  const profiles = data.profiles || [];
  const rows     = [];

  if (profiles.length > 0) {
    profiles.forEach((p, i) => rows.push([
      Markup.button.callback(`👤 ${p.name} — ${short(p.address)}`, `snft:pdst:${i}`),
    ]));
  }

  data.mainWallets.forEach((w, i) => rows.push([
    Markup.button.callback(`🔑 ${i + 1}. ${short(w.address)}`, `snft:dst:${i}`),
  ]));

  if (profiles.length === 0) {
    rows.push([Markup.button.callback('➕ Add Profile', 'menu:profiles')]);
  }

  rows.push([Markup.button.callback('🔙 Cancel', 'menu:main')]);

  const hint = profiles.length === 0
    ? '🔑 *Select destination wallet:*\n\n_Tip: Add profiles for named destination addresses._'
    : '🔑 *Select destination wallet:*';

  await respond(ctx, hint, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) });
}

async function showSnftGasSpeed(ctx) {
  await respond(ctx,
    `⛽ *Gas Speed*\n\n🐢 *Eco* — lowest fee, may confirm slower\n🐌 *Slow* — lower fees\n⚡ *Fast* — standard\n🚀 *Turbo* — priority`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [
          Markup.button.callback('🐢 Eco',   'snft:gas:eco'),
          Markup.button.callback('🐌 Slow',  'snft:gas:slow'),
          Markup.button.callback('⚡ Fast',  'snft:gas:fast'),
          Markup.button.callback('🚀 Turbo', 'snft:gas:turbo'),
        ],
        [Markup.button.callback('🔙 Cancel', 'menu:main')],
      ]),
    }
  );
}

async function showDisperseSourceWallet(ctx) {
  const data = storage.get(ctx.from.id);
  if (data.mainWallets.length === 0) {
    return respond(ctx,
      '⚠️ *No main wallets imported.*\n\nImport a main wallet first.',
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('🔑 Import Wallet', 'mw:add'), Markup.button.callback('🔙 Cancel', 'menu:main')],
        ]),
      }
    );
  }
  const rows = data.mainWallets.map((w, i) => [
    Markup.button.callback(`${i + 1}. ${short(w.address)}`, `d:src:${i}`),
  ]);
  rows.push([Markup.button.callback('🔙 Cancel', 'menu:main')]);
  await respond(ctx, '🚀 *Disperse*\n\nSelect source wallet:', {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard(rows),
  });
}

// menu:dis (via menu button) — shows token type first too
bot.action('menu:dis', async (ctx) => {
  await ctx.answerCbQuery();
  resetDisperseSession(ctx.from.id);
  const data = storage.get(ctx.from.id);
  if (data.mainWallets.length === 0) {
    return respond(ctx,
      '⚠️ *No main wallets imported.*\n\nImport a main wallet first.',
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('🔑 Import Wallet', 'mw:add'), Markup.button.callback('🔙 Back', 'menu:main')],
        ]),
      }
    );
  }
  await respond(ctx,
    '🚀 *Disperse*\n\nStep 1 of 7 — What are you sending?',
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [
          Markup.button.callback('💎 Native Token', 'd:type:nat'),
          Markup.button.callback('🪙 ERC-20 Token', 'd:type:erc'),
        ],
        [
          Markup.button.callback('🖼 NFT',           'd:type:nft'),
        ],
        [Markup.button.callback('🔙 Cancel', 'menu:main')],
      ]),
    }
  );
});

bot.action(/^d:src:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const idx = parseInt(ctx.match[1]);
  const session = getSession(ctx.from.id);
  setSession(ctx.from.id, setDisperseState(session, { step: 'd:net', srcIdx: idx }));

  await respond(ctx, '🌐 *Step 2 of 6 — Select network:*', {
    parse_mode: 'Markdown',
    ...kbNetworks('d:n:'),
  });
});

bot.action(/^d:n:(.+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const network = ctx.match[1];
  const net = NETWORKS[network];
  if (!net) return;
  const session = getSession(ctx.from.id);
  setSession(ctx.from.id, setDisperseState(session, {
    network,
    step: 'd:tok',
  }));

  const disperse = getDisperseState(session);
  if (disperse?.kind === 'erc20') {
    setSession(ctx.from.id, setDisperseState(getSession(ctx.from.id), {
      network,
      step: 'd:erctok',
      amountMode: null,
      amountInput: null,
      amountUsd: null,
      amountEach: null,
    }));
    return ctx.reply(`🪙 Send the ERC-20 contract address on *${net.name}*:`, { parse_mode: 'Markdown' });
  }
  if (disperse?.kind === 'native') {
    setSession(ctx.from.id, setDisperseState(getSession(ctx.from.id), {
      network,
      step: 'd:usd_amt',
      tokenAddress: null,
      amountMode: 'usd',
      amountInput: null,
      amountUsd: null,
      amountEach: null,
    }));
    return ctx.reply(
      `💰 Enter USD amount per wallet (e.g. \`5\` or \`$5\`):\n\n_Will be converted to ${getNativeTokenLabel(network)}._`,
      { parse_mode: 'Markdown' }
    );
  }

  // Otherwise ask (when coming from menu:dis flow)
  await respond(ctx,
    `🪙 *Token Type*\n\nNetwork: *${net.name}*\n\nSend native ${getNativeTokenLabel(network)} or an ERC-20 token?`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [
          Markup.button.callback(`💎 Native ${getNativeTokenLabel(network)}`, 'd:nat'),
          Markup.button.callback('🪙 ERC-20 Token', 'd:erc'),
        ],
        [Markup.button.callback('🔙 Back', 'menu:dis')],
      ]),
    }
  );
});

bot.action('d:nat', async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  setSession(ctx.from.id, setDisperseState(session, {
    kind: 'native',
    tokenAddress: null,
    amountMode: 'usd',
    amountInput: null,
    amountUsd: null,
    amountEach: null,
    step: 'd:usd_amt',
  }));
  const sym = getNativeTokenLabel(getSession(ctx.from.id).network);
  ctx.reply(
    `💰 *Step 4 of 6 — Amount per wallet*\n\nEnter the USD amount per wallet (e.g. \`5\` or \`$5\`):\n\n_Price will be fetched from CoinGecko and converted to ${sym}._`,
    { parse_mode: 'Markdown' }
  );
});

bot.action('d:erc', async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  const net = NETWORKS[session.network];
  setSession(ctx.from.id, setDisperseState(session, {
    kind: 'erc20',
    tokenAddress: null,
    amountMode: null,
    amountInput: null,
    amountUsd: null,
    amountEach: null,
    step: 'd:erctok',
  }));
  ctx.reply(`🪙 Send the ERC-20 token contract address on *${net?.name || 'the selected network'}*:`, { parse_mode: 'Markdown' });
});

// Toggle a tab in the disperse selection
bot.action(/^d:tab:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum   = parseInt(ctx.match[1]);
  const session  = getSession(ctx.from.id);
  const disperseStep = getDisperseState(session)?.step;
  if (disperseStep !== 'd:tabs' || session.flow !== 'disperse') return;
  const disperse = getDisperseState(session);
  const selected = disperse?.selectedTabs || [];
  const newSel   = selected.includes(tabNum)
    ? selected.filter((t) => t !== tabNum)
    : [...selected, tabNum];
  setSession(ctx.from.id, setDisperseState(session, { selectedTabs: newSel }));

  await ctx.editMessageText(tabSelectionText(ctx.from.id, newSel), {
    parse_mode: 'Markdown',
    ...kbTabSelection(ctx.from.id, newSel),
  });
});

bot.action('d:tabs:noop', (ctx) =>
  ctx.answerCbQuery('Select at least one tab first!', { show_alert: true })
);

bot.action('d:tabs:ok', async (ctx) => {
  await ctx.answerCbQuery();
  const session  = getSession(ctx.from.id);
  const disperseStep = getDisperseState(session)?.step;
  if (disperseStep !== 'd:tabs' || session.flow !== 'disperse') {
    return ctx.answerCbQuery('Session expired. Use /menu.', { show_alert: true });
  }

  const disperse = getDisperseState(session);
  const selected = disperse?.selectedTabs || [];
  const data     = storage.get(ctx.from.id);
  const total    = selected.reduce((s, t) => s + (data.walletTabs[t] || []).length, 0);

  if (total === 0) {
    return ctx.answerCbQuery('Selected tabs have no wallets!', { show_alert: true });
  }

  setSession(ctx.from.id, setDisperseState(session, { step: 'd:selmode', selectedTabs: selected, totalInTabs: total }));

  await respond(ctx,
    `🎯 *Step 6 of 7 — Select wallets*\n\nSelected tabs contain *${total}* wallets total.\n\nHow do you want to pick them?`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [
          Markup.button.callback('🔢 First N wallets', 'd:sel:first'),
          Markup.button.callback('🎯 Pick by wallet ID', 'd:sel:pick'),
        ],
        [Markup.button.callback('🔙 Cancel', 'menu:main')],
      ]),
    }
  );
});

bot.action('d:sel:first', async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  const disperseStep = getDisperseState(session)?.step;
  if (disperseStep !== 'd:selmode' || session.flow !== 'disperse') return ctx.answerCbQuery('Session expired. Use /menu.', { show_alert: true });
  setSession(ctx.from.id, setDisperseState(session, { step: 'd:walletcount' }));
  const disperse = getDisperseState(session);
  await respond(ctx,
    `🔢 *How many wallets?*\n\nWill send to the first N wallets across selected tabs.\n\nEnter a number (1–${disperse?.totalInTabs}):`,
    { parse_mode: 'Markdown' }
  );
});

bot.action('d:sel:pick', async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  const disperseStep = getDisperseState(session)?.step;
  if (disperseStep !== 'd:selmode' || session.flow !== 'disperse') return ctx.answerCbQuery('Session expired. Use /menu.', { show_alert: true });
  setSession(ctx.from.id, setDisperseState(session, { step: 'd:walletids' }));
  const disperse = getDisperseState(session);
  await respond(ctx,
    `🎯 *Pick wallet IDs*\n\nWallets are numbered 1–${disperse?.totalInTabs} across your selected tabs in order.\n\nType the IDs you want (comma-separated, ranges ok):\n\n_Examples:_ \`1,3,5\` or \`1-10\` or \`1,5-8,12\``,
    { parse_mode: 'Markdown' }
  );
});

bot.action(/^d:gas:(slow|fast|turbo)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  const disperseStep = getDisperseState(session)?.step;
  if (disperseStep !== 'd:gas' || session.flow !== 'disperse') {
    return ctx.answerCbQuery('Session expired. Use /menu.', { show_alert: true });
  }

  try {
    const gasSpeed = ctx.match[1];
    const disperse = getDisperseState(session);
    const data = storage.get(ctx.from.id);
    const mw = data.mainWallets[session.srcIdx];
    const net = NETWORKS[disperse?.network || session.network];
    const plan = validateDispersePreflightState(session);
    const gasLabel = { slow: '🐌 Slow', fast: '⚡ Fast', turbo: '🚀 Turbo' }[gasSpeed];
    const modeLabel = DRY_RUN_MODE ? 'DRY RUN' : 'LIVE';
    const provider = makeProvider(disperse?.network || session.network, 'read');
    const amountInput = getDisperseAmountInput(session);
    const walletCount = getDisperseWalletCount(session);
    const recipientCount = disperse?.recipients?.length || walletCount || 0;
    const parsedAmount = Number(disperse?.amountEach);

    logDisperseDiagnostics(session, {
      action: 'confirm-summary',
      gasSpeed,
      srcIdx: session.srcIdx,
      amountInput,
      walletCount,
      tokenAddress: plan.ok ? plan.tokenAddress || null : null,
      selectedNetwork: disperse?.network || session.network,
      selectedTabs: disperse?.selectedTabs,
    });

    if (!mw?.address || !mw?.privateKey) {
      throw new Error('Source wallet is missing.');
    }
    if (!Array.isArray(disperse?.recipients) || disperse.recipients.length === 0) {
      throw new Error('No selected wallets were found.');
    }
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      throw new Error('Invalid amount. Enter a positive token amount.');
    }

    if (!plan.ok) {
      console.error('[disperse:diag] preflight guard failed:', plan.error, scrubDisperseStateForLog(disperse));
      if (plan.error === 'BUG: native disperse attempted ERC-20 preflight') {
        return respond(ctx, 'Internal flow error — please restart with /disperse');
      }
      return respond(ctx, 'Internal flow error — please restart with /disperse');
    }

    if (plan.kind === 'native') {
      const nativeSymbol = getNativeTokenLabel(disperse.network || session.network);
      const amountLine = disperse.amountUsd
        ? ("USD " + parseFloat(disperse.amountUsd).toFixed(2) + " approx " + disperse.amountEach + " " + nativeSymbol)
        : (disperse.amountEach + " " + nativeSymbol);
      const gasBalanceLine = await buildSourceGasBalanceLine(provider, disperse.network || session.network, mw.address);
      const confirmId = createConfirmId();
      setSession(ctx.from.id, setDisperseState(session, {
        gasSpeed,
        confirmId,
        step: 'd:confirm',
      }));
      await respond(ctx,
        `📋 *Native Disperse Summary*\n\n` +
        `*Mode:* ${modeLabel}\n` +
        `*From:* \`${mw.address}\`\n` +
        `*Network:* ${net.name}\n` +
        `*Token:* ${getNativeTokenLabel(disperse.network || session.network)}\n` +
        `*Amount per wallet:* ${amountLine}\n` +
        `*Total wallets:* ${recipientCount}\n` +
        `${gasBalanceLine}` +
        `*Gas speed:* ${gasLabel}\n` +
        `*Flow diagnostics:* step=${session.step} | amountInput=${amountInput || 'n/a'} | walletCount=${walletCount}\n\n` +
        `Confirm to start sending.`,
        {
          parse_mode: 'Markdown',
          ...Markup.inlineKeyboard([
            [
              Markup.button.callback('✅ Confirm & Send', 'd:go:' + confirmId),
              Markup.button.callback('❌ Cancel', 'menu:main'),
            ],
          ]),
        }
      );
      return;
    }

    const tokenAddress = plan.tokenAddress;
    const inspection = await inspectErc20Token({
      provider,
      tokenAddress,
      sourceAddress: mw.address,
      destinationAddresses: disperse.recipients,
    });
    const parsedAmountUnits = ethers.parseUnits(String(disperse.amountEach), inspection.decimals);
    const gasOverrides = await getGasOverrides(provider, gasSpeed, disperse.network || session.network);
    const signer = new ethers.Wallet(mw.privateKey, provider);
    const preflight = await preflightErc20Transfer({
      provider,
      sourceSigner: signer,
      sourceWalletAddress: mw.address,
      sourceWalletId: session.srcIdx,
      tokenAddress,
      destinationAddress: disperse.recipients[0],
      amount: parsedAmountUnits,
      networkName: disperse.network || session.network,
      gasOverrides,
    });
    if (!preflight.ok) {
      throw new Error(preflight.reason || 'ERC-20 transfer preflight failed');
    }

    const erc20Details =
      `*Token name:* ${inspection.name || 'unknown'}\n` +
      `*Token symbol:* ${inspection.symbol || 'unknown'}\n` +
      `*Token decimals:* ${inspection.decimals}\n`;
    const tokenBalanceLine = `*Source token balance:* ${ethers.formatUnits(inspection.sourceBalance ?? 0n, inspection.decimals)} ${inspection.symbol || 'TOKEN'}\n`;
      const gasBalanceLine = await buildSourceGasBalanceLine(provider, disperse.network || session.network, mw.address);
    const estimatedGasLine = `*Estimated gas:* ~${preflight.diagnostics?.estimatedGasUnits?.toString() || preflight.gasUnits?.toString() || 'unknown'} gas units\n`;
    const recipientBalanceLine = `*Recipient balances checked:* ${disperse.recipients.length} wallet(s)\n`;
    const tokenWarningsLine = inspection.warnings.length ? `*Token warnings:* ${inspection.warnings.join('; ')}\n` : '';
    const usdPerWallet = disperse.amountUsd ? `$${parseFloat(disperse.amountUsd).toFixed(2)}` : null;
    const usdTotal = disperse.amountUsd ? `$${(parseFloat(disperse.amountUsd) * disperse.recipients.length).toFixed(2)}` : null;
    const amountLine = usdPerWallet ? `${usdPerWallet} ≈ ${disperse.amountEach} ERC-20 (${short(tokenAddress)})` : `${disperse.amountEach} ERC-20 (${short(tokenAddress)})`;
    const totalLine = usdTotal ? `${usdTotal} ≈ ${(Number(disperse.amountEach) * recipientCount).toFixed(6)} ERC-20 (${short(tokenAddress)})` : `${(Number(disperse.amountEach) * recipientCount).toFixed(6)} ERC-20 (${short(tokenAddress)})`;

    const confirmId = createConfirmId();
    setSession(ctx.from.id, setDisperseState(session, {
      gasSpeed,
      confirmId,
      step: 'd:confirm',
    }));
    await respond(ctx,
      `📋 *ERC-20 Disperse Summary*\n\n` +
      `*Mode:* ${modeLabel}\n` +
      `*From:* \`${mw.address}\`\n` +
      `*Network:* ${net.name}\n` +
      `${erc20Details}` +
      `*Token:* ERC-20 (${short(tokenAddress)})\n` +
      `*Token contract:* \`${tokenAddress}\`\n` +
      `*Amount per wallet:* ${amountLine}\n` +
      `*Total wallets:* ${recipientCount}\n` +
      `*Total to send:* ${totalLine}\n` +
      `${tokenBalanceLine}` +
      `${recipientBalanceLine}` +
      `${gasBalanceLine}` +
      `${estimatedGasLine}` +
      `${tokenWarningsLine}` +
      `*Gas speed:* ${gasLabel}\n` +
      `*Flow diagnostics:* step=${session.step} | amountInput=${amountInput || 'n/a'} | walletCount=${walletCount}\n\n` +
      `Confirm to start sending.`,
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [
            Markup.button.callback('✅ Confirm & Send', 'd:go:' + confirmId),
            Markup.button.callback('❌ Cancel', 'menu:main'),
          ],
        ]),
      }
    );
  } catch (error) {
    await respond(ctx, `❌ Unable to preflight ERC-20 token: ${normalizeErrorMessage(error)}`);
  }
});

bot.action('d:go', async (ctx) => {
  await ctx.answerCbQuery('This confirm button is stale. Start again with /disperse.', { show_alert: true });
});

bot.action(/^d:go:(.+)$/, async (ctx) => {
  const session = getSession(ctx.from.id);
  const disperse = getDisperseState(session);
  const disperseStep = disperse?.step || session.step;
  if (disperseStep !== 'd:confirm') {
    return ctx.answerCbQuery('Session expired. Use /menu.', { show_alert: true });
  }
  if (!disperse?.confirmId || ctx.match[1] !== disperse.confirmId) {
    return ctx.answerCbQuery('This confirm button is stale. Start again with /disperse.', { show_alert: true });
  }
  const expectedWalletCount = Number(disperse.walletCount || 0);
  const actualWalletCount = Array.isArray(disperse.recipients) ? disperse.recipients.length : 0;
  if (!actualWalletCount || expectedWalletCount !== actualWalletCount) {
    clearSession(ctx.from.id);
    return respond(ctx, 'Disperse confirmation was invalid or stale. Please restart with /disperse.');
  }
  await ctx.answerCbQuery();
  const job = await startOperationJob(ctx, 'disperse');
  if (!job) return;

  const data = storage.get(ctx.from.id);
  const mw   = data.mainWallets[session.srcIdx];
  const network = disperse?.network || session.network;
  const tokenAddress = getDisperseTokenAddress(session);
  const amountEach = disperse?.amountEach;
  const recipients = disperse?.recipients || [];
  const gasSpeed = disperse?.gasSpeed;
  clearSession(ctx.from.id);

  const statusMsg = await ctx.reply(
    `🚀 *Starting disperse on ${NETWORKS[network]?.name}*\n\n${recipients.length} wallets queued...`,
    { parse_mode: 'Markdown', ...cancelKeyboard() }
  );

  let log = '';
  let lastEdit = 0;

  const onProgress = async (line) => {
    log += line + '\n';
    const now = Date.now();
    if (now - lastEdit > 2000) {
      lastEdit = now;
      try {
        await ctx.telegram.editMessageText(
          ctx.chat.id, statusMsg.message_id, null,
          `🚀 *Dispersing...*\n\n${log.slice(-2500)}`,
          { parse_mode: 'Markdown', disable_web_page_preview: true, ...cancelKeyboard() }
        );
      } catch {}
    }
  };

  try {
    const results = await disperseToWallets({
      networkName: network,
      privateKey: mw.privateKey,
      recipients,
      tokenAddress: tokenAddress || null,
      amountEach,
      gasSpeed,
      onProgress,
      cancellationToken: job.token,
      dryRun: DRY_RUN_MODE,
    });

    const ok = results.filter((r) => r.status === 'ok').length;
    const failed = results.filter((r) => r.status === 'fail').length;
    const dryRun = results.some((r) => r.status === 'dry-run');
    const report =
      `${isJobCancelled(job) ? buildCancellationSummary(results) + '\n\n' : ''}` +
      `${dryRun ? `🧪 ${DRY_RUN_TEXT}\n\n` : ''}` +
      `📊 Disperse Report\n` +
      `━━━━━━━━━━━━━━━\n` +
      `Network: ${NETWORKS[network]?.name}\n\n` +
      `${dryRun ? `🧪 ${results.filter((r) => r.status === 'dry-run').length} planned\n` : `✅ ${ok} successful\n`}` +
      `⏭ ${results.filter((r) => r.status === 'skip').length} skipped\n` +
      `❌ ${failed} failed\n\n` +
      `${dryRun ? buildDryRunOutcomeReport(results) : buildWalletOutcomeReport(results, { includeSkipped: true })}\n\n` +
      `Completed ${new Date().toUTCString()}`;

    await ctx.telegram.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      null,
      report,
      { disable_web_page_preview: true }
    );
  } catch (e) {
    await ctx.telegram.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      null,
  `❌ Error: ${normalizeErrorMessage(e)}`
);
} finally {
  finishJob(job);
}
});

// ─────────────────────────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────────────────────
// DOCUMENT HANDLER — CSV import
// ─────────────────────────────────────────────────────────────────────────────

bot.on('document', async (ctx) => {
  const userId  = ctx.from.id;
  const session = getSession(userId);
  if (session.step !== 't:import' && session.step !== 't:import:csv') return;

  scheduleMessageDelete(ctx, ctx.message);

  const doc = ctx.message.document;
  const fileName = String(doc.file_name || '').toLowerCase();
  if (!doc.mime_type?.includes('text') && !fileName.endsWith('.csv')) {
    return replyAutoDelete(ctx, '❌ Please send a CSV file.');
  }

  const tabNum   = session.importTab;
  const data     = storage.get(ctx.from.id);
  const existing = data.walletTabs[tabNum] || [];
  const remaining = TAB_MAX - existing.length;

  if (remaining <= 0) {
    clearSession(userId);
    await deleteMessageNow(ctx);
    return ctx.reply(`❌ Tab ${tabNum} is already full.`);
  }

  const processingMsg = await ctx.reply('⏳ Parsing CSV...');

  let csvText = '';
  try {
    const fileInfo = await ctx.telegram.getFile(doc.file_id);
    const fileUrl  = `https://api.telegram.org/file/bot${BOT_TOKEN}/${fileInfo.file_path}`;
    csvText = await new Promise((resolve, reject) => {
      https.get(fileUrl, { headers: { 'User-Agent': 'WalletDisperse/1.0' } }, (res) => {
        let buf = '';
        res.on('data', c => buf += c);
        res.on('end', () => resolve(buf));
      }).on('error', reject);
    });
  } catch (e) {
    await ctx.telegram.editMessageText(ctx.chat.id, processingMsg.message_id, null, `❌ Failed to download file: ${e.message}`);
    await deleteMessageNow(ctx);
    return;
  }

  let parsed;
  try {
    parsed = parseCsvWallets(csvText);
  } catch {
    clearSession(userId);
    await deleteMessageNow(ctx);
    await ctx.telegram.editMessageText(ctx.chat.id, processingMsg.message_id, null,
      '❌ Failed to parse CSV. Make sure it uses `Index,Address,PrivateKey` format.',
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Back', `t:v:${tabNum}:0`)]]) }
    );
    return;
  }

  const result = importWalletsToTab(userId, tabNum, parsed.wallets);
  clearSession(userId);
  await deleteMessageNow(ctx);

  if (result.imported === 0) {
    await ctx.telegram.editMessageText(ctx.chat.id, processingMsg.message_id, null,
      `⚠️ *Nothing imported.*\n\n` +
      buildImportResultText({ ...result, invalid: parsed.invalid, tabNum }),
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Back', `t:v:${tabNum}:0`)]]) }
    );
    return;
  }

  await ctx.telegram.editMessageText(ctx.chat.id, processingMsg.message_id, null, `✅ ${buildImportResultText({ ...result, invalid: parsed.invalid, tabNum })}`, {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard([[Markup.button.callback('📁 View Tab', `t:v:${tabNum}:0`), Markup.button.callback('🏠 Menu', 'menu:main')]]),
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// TEXT MESSAGE HANDLER — routes based on session.step
// ─────────────────────────────────────────────────────────────────────────────

bot.on('text', async (ctx) => {
  const userId  = ctx.from.id;
  const text    = ctx.message.text.trim();
  const session = getSession(userId);
  const disperseStep = getDisperseState(session)?.step || session.step;

  if (!session.step || text.startsWith('/')) return;

  // ── Wallet tab import by private key ─────────────────────────────────────
  if (session.step === 't:import:pk') {
    await deleteMessageNow(ctx);
    const tabNum = session.importTab;

    if (!ensureImportSessionFresh(ctx, session)) {
      return replyAutoDelete(ctx, '❌ Import expired. Start again from Import Wallets.');
    }

    if (!isValidPrivateKey(text)) {
      return replyAutoDelete(ctx, '❌ Invalid private key. Must be 64 hex characters with or without `0x`. Try again:', { parse_mode: 'Markdown' });
    }

    let wallet;
    try {
      wallet = walletFromPrivateKey(text);
    } catch {
      return replyAutoDelete(ctx, '❌ Invalid private key. Try again:');
    }

    const result = importWalletsToTab(userId, tabNum, [wallet]);
    clearSession(userId);

    await ctx.reply(`✅ ${buildImportResultText({ ...result, tabNum })}`, {
      ...Markup.inlineKeyboard([[Markup.button.callback('📁 View Tab', `t:v:${tabNum}:0`), Markup.button.callback('🏠 Menu', 'menu:main')]]),
    });
    return;
  }

  // ── Wallet tab import by recovery phrase: derivation count ───────────────
  if (session.step === 't:import:mn:count') {
    const tabNum = session.importTab;
    const data = storage.get(userId);
    const current = (data.walletTabs[tabNum] || []).length;
    const remaining = TAB_MAX - current;
    const count = Number(text);

    if (!Number.isInteger(count) || count <= 0) {
      return ctx.reply('❌ Enter a whole number greater than 0.');
    }
    if (count > remaining) {
      return ctx.reply(`❌ Tab ${tabNum} only has space for ${remaining} wallet(s). Enter a smaller number:`);
    }

    setSession(userId, {
      step: 't:import:mn:phrase',
      importCount: count,
      importExpiresAt: Date.now() + SENSITIVE_IMPORT_DELETE_MS,
    });
    const prompt = await ctx.reply(
      `📝 *Paste Recovery Phrase*\n\n` +
      `Only import wallets you own. This message will be deleted automatically.\n\n` +
      `Send the 12 or 24 word recovery phrase. The bot will derive ${count} wallet(s) from index 0 upward.`,
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Cancel', `imp:cancel:${tabNum}`)]]),
      }
    );
    scheduleMessageDelete(ctx, prompt);
    return;
  }

  // ── Wallet tab import by recovery phrase: phrase input ───────────────────
  if (session.step === 't:import:mn:phrase') {
    await deleteMessageNow(ctx);
    const tabNum = session.importTab;
    const count = session.importCount;

    if (!ensureImportSessionFresh(ctx, session)) {
      return replyAutoDelete(ctx, '❌ Import expired. Start again from Import Wallets.');
    }

    if (!isValidMnemonic(text)) {
      return replyAutoDelete(ctx, '❌ Invalid recovery phrase. Send a valid 12 or 24 word phrase, or use /cancel.');
    }

    let wallets;
    try {
      wallets = deriveWalletsFromMnemonic(text, count);
    } catch {
      return replyAutoDelete(ctx, '❌ Could not derive wallets from that recovery phrase. Try again or use /cancel.');
    }

    const result = importWalletsToTab(userId, tabNum, wallets);
    clearSession(userId);

    await ctx.reply(`✅ ${buildImportResultText({ ...result, tabNum })}`, {
      ...Markup.inlineKeyboard([[Markup.button.callback('📁 View Tab', `t:v:${tabNum}:0`), Markup.button.callback('🏠 Menu', 'menu:main')]]),
    });
    return;
  }

  // ── Import by private key ─────────────────────────────────────────────────
  if (session.step === 'mw:pk') {
    try { await ctx.deleteMessage(); } catch {}
    if (!isValidPrivateKey(text)) {
      return ctx.reply('❌ Invalid private key. Must be 64 hex characters (with or without 0x). Try again:');
    }
    try {
      const wallet = new ethers.Wallet(normalizeKey(text));
      const data   = storage.get(ctx.from.id);
      if (data.mainWallets.some((w) => w.address.toLowerCase() === wallet.address.toLowerCase())) {
        return ctx.reply('⚠️ This wallet is already imported.');
      }
      if (data.mainWallets.length >= MAIN_MAX) {
        return ctx.reply(`❌ Max ${MAIN_MAX} main wallets reached.`);
      }
      data.mainWallets.push({ address: wallet.address, privateKey: normalizeKey(text) });
      storage.setUser(ctx.from.id, data);
      clearSession(userId);
      const view = buildMainWalletsView(ctx.from.id);
      ctx.reply(`✅ Wallet imported!\n\`${wallet.address}\`\n\n${view.text}`, view.extra);
    } catch (e) {
      ctx.reply(`❌ Error: ${e.message}. Try again:`);
    }
    return;
  }

  // ── Import by recovery phrase ─────────────────────────────────────────────
  if (session.step === 'mw:mn') {
    try { await ctx.deleteMessage(); } catch {}
    if (!isValidMnemonic(text)) {
      return ctx.reply('❌ Invalid phrase. Must be 12 or 24 space-separated words. Try again:');
    }
    try {
      const wallet = ethers.Wallet.fromPhrase(text.trim());
      const data   = storage.get(ctx.from.id);
      if (data.mainWallets.some((w) => w.address.toLowerCase() === wallet.address.toLowerCase())) {
        return ctx.reply('⚠️ This wallet is already imported.');
      }
      if (data.mainWallets.length >= MAIN_MAX) {
        return ctx.reply(`❌ Max ${MAIN_MAX} main wallets reached.`);
      }
      data.mainWallets.push({ address: wallet.address, privateKey: wallet.privateKey });
      storage.setUser(ctx.from.id, data);
      clearSession(userId);
      const view = buildMainWalletsView(ctx.from.id);
      ctx.reply(`✅ Wallet imported from phrase!\n\`${wallet.address}\`\n\n${view.text}`, view.extra);
    } catch (e) {
      ctx.reply(`❌ Error: ${e.message}. Try again:`);
    }
    return;
  }

  // ── Export addresses only: parse range ───────────────────────────────────
  if (session.step === 't:xa:range') {
    const tabNum  = session.xaTab;
    const total   = session.xaTotal;
    const wallets = storage.get(userId).walletTabs[tabNum] || [];

    let indices = new Set();
    let parseError = false;

    if (text.toLowerCase() === 'all') {
      for (let i = 1; i <= total; i++) indices.add(i);
    } else {
      const parts = text.split(',').map(s => s.trim()).filter(Boolean);
      for (const part of parts) {
        const rangeMatch = part.match(/^(\d+)-(\d+)$/);
        if (rangeMatch) {
          const from = parseInt(rangeMatch[1]);
          const to   = parseInt(rangeMatch[2]);
          if (from < 1 || to < from) { parseError = true; break; }
          for (let i = from; i <= to; i++) indices.add(i);
        } else if (/^\d+$/.test(part)) {
          indices.add(parseInt(part));
        } else {
          parseError = true;
          break;
        }
      }
    }

    if (parseError || indices.size === 0) {
      return ctx.reply('❌ Invalid format. Use `all`, a range like `1-50`, or a list like `1,3,5`:', { parse_mode: 'Markdown' });
    }

    const outOfRange = [...indices].filter(n => n < 1 || n > total);
    if (outOfRange.length > 0) {
      return ctx.reply(`❌ Index(es) out of range: ${outOfRange.join(', ')} — Tab has ${total} wallets. Try again:`);
    }

    const sorted    = [...indices].sort((a, b) => a - b);
    const addresses = sorted.map(i => wallets[i - 1].address);
    const content   = addresses.join('\n');

    const tmpFile = path.join('/tmp', `tab${tabNum}_addresses_${Date.now()}.txt`);
    fs.writeFileSync(tmpFile, content);

    clearSession(userId);
    try {
      const sent = await ctx.replyWithDocument(
        { source: tmpFile, filename: `tab${tabNum}_addresses.txt` },
        { caption: `📋 Tab ${tabNum} — ${addresses.length} address(es) exported (wallets ${sorted[0]}–${sorted[sorted.length - 1]}).\n\n⚠️ This file will be auto-deleted in 3 minutes!` }
      );
      setTimeout(async () => {
        try { await ctx.telegram.deleteMessage(sent.chat.id, sent.message_id); } catch {}
      }, 3 * 60 * 1000);
    } finally {
      fs.unlinkSync(tmpFile);
    }
    return;
  }

  // ── Disperse: ERC-20 contract address ────────────────────────────────────
  if (disperseStep === 'd:erctok') {
    logDisperseDiagnostics(session, {
      action: 'token-address-input',
      expectedInputType: getDisperseExpectedInputType(session),
    });
    if (!isValidAddress(text)) {
      return ctx.reply('❌ Invalid contract address (must be 0x + 40 hex chars). Try again:');
    }
    setSession(userId, setDisperseTokenAddressAndAdvance(session, text));
    ctx.reply(
      `💰 *Step 4 of 6 — Amount per wallet*\n\nEnter the token amount per wallet (e.g. \`0.01\` or \`1\`):\n\n_Price checks are disabled for ERC-20 disperse._`,
      { parse_mode: 'Markdown' }
    );
    return;
  }

  // ── Disperse: amount input ───────────────────────────────────────────────
  if (disperseStep === 'd:usd_amt') {
    logDisperseDiagnostics(session, {
      action: 'amount-input',
      expectedInputType: getDisperseExpectedInputType(session),
    });
    const disperse = getDisperseState(session);
    if (disperse?.kind === 'erc20') {
      const parsedAmount = parseDisperseTokenAmountInput(text);
      if (!parsedAmount.ok) {
        return ctx.reply('❌ Invalid token amount. Enter a positive amount like `0.01` or `1`.');
      }

      const tokenSession = setDisperseState(session, {
        selectedTabs: [],
      });
      const nextSession = setDisperseAmount(tokenSession, {
        amountMode: 'token',
        amountEach: parsedAmount.normalizedText,
        amountUsd: null,
        amountInput: parsedAmount.normalizedText,
      });
      setSession(userId, nextSession);
      ctx.reply(tabSelectionText(userId, []), { parse_mode: 'Markdown', ...kbTabSelection(userId, []) });
      return;
    }

    const parsedUsd = parseDisperseUsdAmountInput(text);
    if (!parsedUsd.ok) {
      return ctx.reply('❌ Invalid amount. Enter a positive USD value like `5` or `$5`:');
    }
    const usdInput = parsedUsd.amount;

    const fetchMsg = await ctx.reply('⏳ Fetching live price...');
    const tokenAddress = null;
    const price = await getTokenPrice(disperse?.network || session.network);

    if (!price) {
      await ctx.telegram.editMessageText(
        ctx.chat.id, fetchMsg.message_id, null,
        `⚠️ Couldn't fetch USD price for this token.\n\nEnter the amount directly in token units (e.g. \`0.01\`):`
      );
      const nextSession = setDisperseState({
        ...session,
        step: 'd:raw_amt',
      }, {
        amountMode: 'raw',
        amountInput: text,
        amountUsd: usdInput,
        amountEach: null,
        tokenAddress,
      });
      setSession(userId, nextSession);
      return;
    }

    const tokenAmount = (usdInput / price).toFixed(8);
    const symbol = getNativeTokenLabel(disperse?.network || session.network);

    await ctx.telegram.editMessageText(
      ctx.chat.id, fetchMsg.message_id, null,
      `💱 *Price fetched*\n\n1 ${symbol} = $${price.toLocaleString('en-US', { maximumFractionDigits: 4 })}\n\n$${usdInput} ≈ *${tokenAmount} ${symbol}* per wallet`,
      { parse_mode: 'Markdown' }
    );

    const tokenSession = setDisperseState(session, {
      selectedTabs: [],
    });
    const nextSession = setDisperseAmount(tokenSession, {
      amountMode: 'usd',
      amountEach: tokenAmount,
      amountUsd: usdInput,
      amountInput: text,
    });
    setSession(userId, nextSession);
    ctx.reply(tabSelectionText(userId, []), { parse_mode: 'Markdown', ...kbTabSelection(userId, []) });
    return;
  }

  // ── Disperse: raw token amount (fallback when price unavailable) ──────────
  if (disperseStep === 'd:raw_amt') {
    logDisperseDiagnostics(session, {
      action: 'raw-amount-input',
      expectedInputType: getDisperseExpectedInputType(session),
    });
    const parsedAmount = parseDisperseUsdAmountInput(text);
    if (!parsedAmount.ok) {
      return ctx.reply('❌ Invalid amount. Enter a positive number:');
    }
    const tokenAddress = getDisperseTokenAddress(session);
    const tokenSession = setDisperseState(session, {
      selectedTabs: [],
    });
    const nextSession = setDisperseAmount(tokenSession, {
      amountMode: 'raw',
      amountEach: text,
      amountUsd: null,
      amountInput: text,
    });
    setSession(userId, nextSession);
    ctx.reply(tabSelectionText(userId, []), { parse_mode: 'Markdown', ...kbTabSelection(userId, []) });
    return;
  }

  // ── Disperse: number of wallets to send to ────────────────────────────────
  if (disperseStep === 'd:walletcount') {
    logDisperseDiagnostics(session, {
      action: 'wallet-count-input',
      expectedInputType: getDisperseExpectedInputType(session),
    });
    const disperse = getDisperseState(session);
    const plan = validateDispersePreflightState(session);
    const n = parseInt(text);
    if (isNaN(n) || n <= 0) {
      return ctx.reply('❌ Enter a valid number (e.g. `50`):');
    }
    if (n > disperse.totalInTabs) {
      return ctx.reply(`❌ Max is ${disperse.totalInTabs} wallets across selected tabs. Try again:`);
    }
    if (!plan.ok) {
      console.error('[disperse:diag] wallet-count guard failed:', plan.error, scrubDisperseStateForLog(disperse));
      return respond(ctx, 'Internal flow error — please restart with /disperse');
    }

    // Build recipients: take first N wallets across selected tabs in order
    const data = storage.get(ctx.from.id);
    const allAddresses = (disperse.selectedTabs || []).flatMap(
      (t) => (data.walletTabs[t] || []).map((w) => w.address)
    );
    const recipients = allAddresses.slice(0, n).map((address, idx) => ({
      walletIndex: idx + 1,
      address,
    }));

    const nextSession = setDisperseRecipients(session, { walletCount: n, recipients });
    setSession(userId, nextSession);

    ctx.reply(
      `⛽ *Step 7 of 7 — Gas Speed*\n\n` +
      `🐌 *Slow* — lower fees, slower confirmation\n` +
      `⚡ *Fast* — standard market rate\n` +
      `🚀 *Turbo* — priority fee, fastest confirmation`,
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [
            Markup.button.callback('🐌 Slow',  'd:gas:slow'),
            Markup.button.callback('⚡ Fast',  'd:gas:fast'),
            Markup.button.callback('🚀 Turbo', 'd:gas:turbo'),
          ],
          [Markup.button.callback('🔙 Cancel', 'menu:main')],
        ]),
      }
    );
    return;
  }

  // ── Disperse: pick specific wallet IDs ───────────────────────────────────
  if (disperseStep === 'd:walletids') {
    logDisperseDiagnostics(session, {
      action: 'wallet-ids-input',
      expectedInputType: getDisperseExpectedInputType(session),
    });
    const disperse = getDisperseState(session);
    // Parse "1,3,5-10,12" into a sorted unique list of 1-based indices
    const parts = text.split(',').map(s => s.trim()).filter(Boolean);
    const indices = new Set();
    let parseError = false;
    for (const part of parts) {
      if (part.includes('-')) {
        const [a, b] = part.split('-').map(Number);
        if (isNaN(a) || isNaN(b) || a < 1 || b < a) { parseError = true; break; }
        for (let x = a; x <= b; x++) indices.add(x);
      } else {
        const n = Number(part);
        if (isNaN(n) || n < 1) { parseError = true; break; }
        indices.add(n);
      }
    }
    if (parseError || indices.size === 0) {
      return ctx.reply('❌ Invalid format. Use comma-separated numbers or ranges, e.g. `1,3,5-10`:',
        { parse_mode: 'Markdown' });
    }
    const outOfRange = [...indices].filter(n => n > disperse.totalInTabs);
    if (outOfRange.length > 0) {
      return ctx.reply(`❌ Wallet ID(s) out of range: ${outOfRange.join(', ')} — max is ${disperse.totalInTabs}. Try again:`);
    }

    const data = storage.get(ctx.from.id);
    const allAddresses = (disperse.selectedTabs || []).flatMap(
      (t) => (data.walletTabs[t] || []).map((w) => w.address)
    );
    const sorted = [...indices].sort((a, b) => a - b);
    const recipients = sorted.map(i => ({ walletIndex: i, address: allAddresses[i - 1] }));

    const nextSession = setDisperseRecipients(session, { walletCount: recipients.length, recipients, selectedWalletIds: sorted });
    setSession(userId, nextSession);
    ctx.reply(
      `✅ *${recipients.length} wallet(s) selected* (IDs: ${sorted.join(', ')})\n\n` +
      `⛽ *Gas Speed*\n\n🐌 Slow — lower fees\n⚡ Fast — standard\n🚀 Turbo — priority`,
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [
            Markup.button.callback('🐌 Slow',  'd:gas:slow'),
            Markup.button.callback('⚡ Fast',  'd:gas:fast'),
            Markup.button.callback('🚀 Turbo', 'd:gas:turbo'),
          ],
          [Markup.button.callback('🔙 Cancel', 'menu:main')],
        ]),
      }
    );
    return;
  }

  // ── NFT: burn-on-transfer manual override confirmation ───────────────────
  if (session.step === 'nft:burnconfirm') {
    if (text !== 'I UNDERSTAND') {
      return ctx.reply(
        `⚠️ This NFT contract may burn/destroy NFTs during transfer. Only continue if you understand the risk.\n\nType exactly:\n\`I UNDERSTAND\``,
        { parse_mode: 'Markdown' }
      );
    }
    setSession(userId, { nftBurnOverrideAccepted: true });
    await showNftTransferSummary(ctx, session.nftGasSpeed);
    return;
  }

  // ── NFT: wallet count to scan ────────────────────────────────────────────
  if (session.step === 'nft:count') {
    const n = parseInt(text);
    if (isNaN(n) || n <= 0) return ctx.reply('❌ Enter a valid number:');
    if (n > session.nftTabTotal) return ctx.reply(`❌ Max is ${session.nftTabTotal}. Try again:`);
    setSession(userId, { step: 'nft:contract', nftScanCount: n });
    ctx.reply(
      `🖼 Scanning *${n}* wallets from Tab ${session.nftTab}.\n\nSend the NFT contract address:`,
      { parse_mode: 'Markdown' }
    );
    return;
  }

  // ── NFT: pick specific wallet IDs to scan ────────────────────────────────
  if (session.step === 'nft:walletids') {
    const parts = text.split(',').map(s => s.trim()).filter(Boolean);
    const indices = new Set();
    let parseError = false;
    for (const part of parts) {
      if (part.includes('-')) {
        const [a, b] = part.split('-').map(Number);
        if (isNaN(a) || isNaN(b) || a < 1 || b < a) { parseError = true; break; }
        for (let x = a; x <= b; x++) indices.add(x);
      } else {
        const n = Number(part);
        if (isNaN(n) || n < 1) { parseError = true; break; }
        indices.add(n);
      }
    }
    if (parseError || indices.size === 0) {
      return ctx.reply('❌ Invalid format. Use comma-separated numbers or ranges, e.g. `1,3,5-10`:', { parse_mode: 'Markdown' });
    }
    const outOfRange = [...indices].filter(n => n > session.nftTabTotal);
    if (outOfRange.length > 0) {
      return ctx.reply(`❌ Wallet ID(s) out of range: ${outOfRange.join(', ')} — max is ${session.nftTabTotal}. Try again:`);
    }
    const sorted = [...indices].sort((a, b) => a - b);
    setSession(userId, { step: 'nft:contract', nftScanCount: sorted.length, nftWalletIndices: sorted });
    ctx.reply(
      `✅ *${sorted.length} wallet(s) selected*\n\nSend the NFT contract address:`,
      { parse_mode: 'Markdown' }
    );
    return;
  }

  // ── NFT holder check: contract address input ───────────────────────────
  if (session.step === 'nftc:contract') {
    if (!isValidAddress(text)) {
      return ctx.reply('❌ Invalid contract address. Try again:');
    }

    const detectMsg = await ctx.reply('⏳ Detecting NFT type...');
    let nftType;
    try {
      const provider = makeProvider(session.network);
      nftType = await detectNFTType(text, provider);
    } catch {
      nftType = 'ERC721';
    }

    setSession(userId, { nftCheckContract: text, nftCheckType: nftType });

    if (nftType === 'ERC1155') {
      await ctx.telegram.editMessageText(
        ctx.chat.id,
        detectMsg.message_id,
        null,
        '🪙 Detected *ERC-1155*\n\nEnter the token ID to check in the selected wallet tabs:',
        { parse_mode: 'Markdown' }
      );
      setSession(userId, { step: 'nftc:1155id' });
    } else {
      await ctx.telegram.editMessageText(
        ctx.chat.id,
        detectMsg.message_id,
        null,
        '🖼 Detected *ERC-721*\n\nScanning selected wallet tabs...',
        { parse_mode: 'Markdown' }
      );
      await runNftHolderCheck(ctx, userId, null);
    }
    return;
  }

  // ── NFT holder check: ERC-1155 token ID ─────────────────────────────────
  if (session.step === 'nftc:1155id') {
    const tokenId = text.trim();
    if (isNaN(tokenId) || parseInt(tokenId) < 0) {
      return ctx.reply('❌ Invalid token ID. Enter a number, e.g. 1:');
    }
    setSession(userId, { step: 'nftc:scanning' });
    await runNftHolderCheck(ctx, userId, tokenId);
    return;
  }

  // ── NFT: contract address input ───────────────────────────────────────────
  if (session.step === 'nft:contract') {
    if (!isValidAddress(text)) {
      return ctx.reply('❌ Invalid contract address. Try again:');
    }

    const detectMsg = await ctx.reply('⏳ Detecting NFT type...');
    let nftType;
    try {
      const { detectNFTType } = require('./nft');
      const provider = makeProvider(session.network);
      nftType = await detectNFTType(text, provider);
    } catch {
      nftType = 'ERC721';
    }

    setSession(userId, { nftContract: text, nftType });

    if (nftType === 'ERC1155') {
      await ctx.telegram.editMessageText(
        ctx.chat.id, detectMsg.message_id, null,
        `🪙 Detected *ERC-1155*\n\nEnter the token ID to scan for:`,
        { parse_mode: 'Markdown' }
      );
      setSession(userId, { step: 'nft:1155id' });
    } else {
      await ctx.telegram.editMessageText(
        ctx.chat.id, detectMsg.message_id, null,
        `🖼 Detected *ERC-721*\n\nScanning wallets...`,
        { parse_mode: 'Markdown' }
      );
      await runNftScan(ctx, userId, null);
    }
    return;
  }

  // ── NFT: ERC-1155 token ID ────────────────────────────────────────────────
  if (session.step === 'nft:1155id') {
    const tokenId = text.trim();
    if (isNaN(tokenId) || parseInt(tokenId) < 0) {
      return ctx.reply('❌ Invalid token ID. Enter a number (e.g. `1`):');
    }
    setSession(userId, { step: 'nft:scanning' });
    ctx.reply('⏳ Scanning wallets...');
    await runNftScan(ctx, userId, tokenId);
    return;
  }

  // ── NFT: manual wallet number input (when >10 holders) ───────────────────
  if (session.step === 'nft:wallets') {
    const holders = session.nftScanResults.holders;
    const input   = text.split(',').map(s => parseInt(s.trim())).filter(n => !isNaN(n));
    if (input.length === 0) return ctx.reply('❌ Enter wallet numbers separated by commas:');

    // Map holder list numbers to holder indices.
    const selIdx = [];
    const notFound = [];
    for (const holderNum of input) {
      const idx = holderNum - 1;
      if (idx < 0 || idx >= holders.length) notFound.push(holderNum);
      else if (!selIdx.includes(idx)) selIdx.push(idx);
    }

    if (notFound.length > 0) {
      return ctx.reply(`❌ Holder numbers not found: ${notFound.join(', ')}\n\nAvailable: 1-${holders.length}`);
    }

    setSession(userId, { step: 'nft:dst', nftSelectedWallets: selIdx });
    const data = storage.get(ctx.from.id);
    const rows = data.mainWallets.map((w, i) => [
      Markup.button.callback(`${i + 1}. ${short(w.address)}`, `nft:dst:${i}`),
    ]);
    rows.push([Markup.button.callback('🔙 Cancel', 'menu:main')]);
    ctx.reply('🔑 *Select destination main wallet:*', {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard(rows),
    });
    return;
  }

  // ── Send NFT: contract address → scan wallet for token IDs ──────────────
  if (session.step === 'snft:contract') {
    if (!isValidAddress(text)) {
      return ctx.reply('❌ Invalid contract address. Try again:');
    }
    const detectMsg = await ctx.reply('⏳ Detecting NFT type...');
    try {
      const provider = makeProvider(session.network);
      const nftType  = await detectNFTType(text, provider);
      setSession(userId, { snftContract: text, snftType: nftType });

      if (nftType === 'ERC721') {
        const scanJob = await startOperationJob(ctx, 'NFT scan');
        if (!scanJob) return;
        await ctx.telegram.editMessageText(
          ctx.chat.id, detectMsg.message_id, null,
          `🖼 Detected *ERC-721*\n\nScanning your wallet for tokens...`,
          { parse_mode: 'Markdown', ...cancelKeyboard() }
        );
        const data = storage.get(ctx.from.id);
        const src  = data.mainWallets[session.snftSrcIdx];
        let results;
        let scanChecked = 0;
        try {
          results = await scanWalletsForNFT({
            networkName: session.network,
            contractAddress: text,
            wallets: [{ walletIndex: 1, address: src.address }],
            onProgress: async (done, total) => {
              scanChecked = done;
              await ctx.telegram.editMessageText(
                ctx.chat.id, detectMsg.message_id, null,
                `🖼 Scanning your wallet for tokens... ${done}/${total}`,
                { ...cancelKeyboard() }
              ).catch(() => {});
            },
            cancellationToken: scanJob.token,
          });
        } finally {
          finishJob(scanJob);
        }
        if (isJobCancelled(scanJob) || results.cancelled) {
          await ctx.telegram.editMessageText(
            ctx.chat.id, detectMsg.message_id, null,
            buildCancellationCountSummary({ completed: scanChecked, skipped: Math.max(0, 1 - scanChecked), failed: results.issues?.length || 0 })
          );
          clearSession(userId);
          return;
        }
        const holder = results.holders[0];
        if (!holder || holder.tokenIds.length === 0) {
          await ctx.telegram.editMessageText(
            ctx.chat.id, detectMsg.message_id, null,
            `🖼 *${results.nftName}*\n\nNo tokens found in this wallet.`,
            { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Menu', 'menu:main')]]) }
          );
          clearSession(userId);
          return;
        }
        setSession(userId, { snftNftName: results.nftName });
        const tokenIds = holder.tokenIds;
        if (tokenIds.length <= 24) {
          const rows = [];
          for (let i = 0; i < tokenIds.length; i += 3) {
            rows.push(tokenIds.slice(i, i + 3).map(id => Markup.button.callback(`#${id}`, `snft:tid:${id}`)));
          }
          rows.push([Markup.button.callback('🔙 Cancel', 'menu:main')]);
          await ctx.telegram.editMessageText(
            ctx.chat.id, detectMsg.message_id, null,
            `🖼 *${results.nftName}* — ${tokenIds.length} token(s)\n\nSelect token to send:`,
            { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }
          );
          setSession(userId, { step: 'snft:picktid' });
        } else {
          const preview = tokenIds.slice(0, 30).map(id => `#${id}`).join(', ') + (tokenIds.length > 30 ? ` +${tokenIds.length - 30} more` : '');
          await ctx.telegram.editMessageText(
            ctx.chat.id, detectMsg.message_id, null,
            `🖼 *${results.nftName}* — ${tokenIds.length} tokens\n\n${preview}\n\nEnter token ID to send:`,
            { parse_mode: 'Markdown' }
          );
          setSession(userId, { step: 'snft:tokenid' });
        }
      } else {
        await ctx.telegram.editMessageText(
          ctx.chat.id, detectMsg.message_id, null,
          `🪙 Detected *ERC-1155*\n\nEnter the token ID:`,
          { parse_mode: 'Markdown' }
        );
        setSession(userId, { step: 'snft:tokenid' });
      }
    } catch (e) {
      await ctx.telegram.editMessageText(ctx.chat.id, detectMsg.message_id, null, `❌ Error: ${e.message}`);
      clearSession(userId);
    }
    return;
  }

  // ── Send NFT: waiting for token ID button tap ────────────────────────────
  if (session.step === 'snft:picktid') {
    return ctx.reply('👆 Tap a token ID button above to select it.');
  }

  // ── Send NFT: token ID (typed — ERC-1155 or large ERC-721 list) ──────────
  if (session.step === 'snft:tokenid') {
    const tokenId = text.trim();
    if (!/^\d+$/.test(tokenId)) {
      return ctx.reply('❌ Invalid token ID. Enter a number (e.g. `1` or `42`):');
    }
    setSession(userId, { snftTokenId: tokenId });
    if (session.snftType === 'ERC1155') {
      setSession(userId, { step: 'snft:amount' });
      ctx.reply('🔢 *How many to send?*\n\nEnter amount (e.g. `1`):', { parse_mode: 'Markdown' });
    } else {
      setSession(userId, { step: 'snft:dst' });
      await showSnftDestination(ctx);
    }
    return;
  }

  // ── Send NFT: ERC-1155 amount ─────────────────────────────────────────────
  if (session.step === 'snft:amount') {
    const amount = parseInt(text.trim());
    if (isNaN(amount) || amount <= 0) {
      return ctx.reply('❌ Invalid amount. Enter a positive number:');
    }
    setSession(userId, { snftAmount: amount, step: 'snft:dst' });
    await showSnftDestination(ctx);
    return;
  }

  // ── Profiles: name input ──────────────────────────────────────────────────
  if (session.step === 'profiles:name') {
    const name = text.trim();
    if (!name || name.length > 30) return ctx.reply('❌ Name must be 1–30 characters. Try again:');
    setSession(userId, { step: 'profiles:addr', pendingProfileName: name });
    return ctx.reply(`✅ Name: *${name}*\n\nNow enter the wallet address:`, { parse_mode: 'Markdown' });
  }

  // ── Profiles: address input ───────────────────────────────────────────────
  if (session.step === 'profiles:addr') {
    if (!isValidAddress(text)) return ctx.reply('❌ Invalid address. Must be 0x + 40 hex chars. Try again:');
    const name    = session.pendingProfileName;
    const address = text.trim();
    storage.updateUser(userId, u => ({
      ...u,
      profiles: [...(u.profiles || []), { name, address }],
    }));
    clearSession(userId);
    await ctx.reply(`✅ Profile *${name}* saved!`, { parse_mode: 'Markdown' });
    return showProfiles(ctx);
  }

  // ── Balance: wallet count from tab (via /balance command) ────────────────
  if (session.step === 'bal:wcount') {
    const n = parseInt(text);
    if (isNaN(n) || n <= 0) return ctx.reply('❌ Enter a valid number:');
    if (n > session.balTabTotal) return ctx.reply(`❌ Max is ${session.balTabTotal}. Try again:`);
    const job = await startOperationJob(ctx, 'balance scan');
    if (!job) return;

    const data      = storage.get(ctx.from.id);
    const wallets   = (data.walletTabs[session.balTab] || []).slice(0, n);
    const addresses = wallets.map(w => w.address);
    clearSession(userId);

    const progressMsg = await ctx.reply(
      `⏳ Checking *${n}* wallets across all networks...\n_Slow RPCs will be skipped automatically._`,
      { parse_mode: 'Markdown', ...cancelKeyboard() }
    );

    try {
      const updateProgress = async (checked, skippedNetworks) => {
        const skippedNames = formatSkippedNetworkNames(skippedNetworks);
        const lines = [`⏳ Checked *${checked}/${n}* wallets...`];
        if (skippedNames) {
          lines.push(`⚠️ Skipping slow RPCs: ${skippedNames}`);
        }
        try {
          await ctx.telegram.editMessageText(
            ctx.chat.id, progressMsg.message_id, null,
            lines.join('\n'),
            { parse_mode: 'Markdown', ...cancelKeyboard() }
          );
        } catch {}
      };

      // Fetch all native prices once upfront
      const prices = await fetchAllNativePrices();
      const { withBalance, noBalanceCount, skippedNetworks, checked } = await scanWalletsAcrossNetworks(addresses, prices, updateProgress, job.token);

      if (isJobCancelled(job)) {
        await ctx.telegram.editMessageText(
          ctx.chat.id, progressMsg.message_id, null,
          `Operation cancelled by user\n\n✅ Completed: ${checked}\n⏭ Skipped/not attempted: ${Math.max(0, n - checked)}\n❌ Failed: 0`,
          { parse_mode: 'Markdown' }
        );
        return;
      }

      // Build result messages (split if too long)
      if (withBalance.length === 0) {
        await ctx.telegram.editMessageText(
          ctx.chat.id, progressMsg.message_id, null,
          buildBalanceEmptyState(n, skippedNetworks),
          { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Menu', 'menu:main')]]) }
        );
        return;
      }

      // Format results
      const lines = withBalance.map(w => {
        const netLines = w.networks.map(n => {
          const usdStr = n.usd != null ? ` ≈ $${n.usd.toFixed(2)}` : '';
          return `  • ${n.name}: ${n.balance.toFixed(6)} ${n.symbol}${usdStr}`;
        }).join('\n');
        return `*Wallet ${w.index}* \`${short(w.address)}\`\n${netLines}`;
      });

      const header = `📊 *Balance Results* — Tab ${session.balTab || ''}\n`;
      const footer = buildBalanceFooter(withBalance.length, noBalanceCount, skippedNetworks);

      // Split into chunks of ~3500 chars to stay under Telegram limit
      const chunks = [];
      let current = header;
      for (const line of lines) {
        if ((current + '\n\n' + line).length > 3500) {
          chunks.push(current);
          current = line;
        } else {
          current += (current === header ? '' : '\n\n') + line;
        }
      }
      current += footer;
      chunks.push(current);

      // Send first chunk by editing the progress message
      await ctx.telegram.editMessageText(
        ctx.chat.id, progressMsg.message_id, null,
        chunks[0],
        { parse_mode: 'Markdown', disable_web_page_preview: true,
          ...(chunks.length === 1 ? Markup.inlineKeyboard([[Markup.button.callback('🏠 Menu', 'menu:main')]]) : {}) }
      );

      // Send remaining chunks as new messages
      for (let i = 1; i < chunks.length; i++) {
        await ctx.reply(chunks[i], {
          parse_mode: 'Markdown',
          disable_web_page_preview: true,
          ...(i === chunks.length - 1 ? Markup.inlineKeyboard([[Markup.button.callback('🏠 Menu', 'menu:main')]]) : {}),
        });
      }
    } finally {
      finishJob(job);
    }

    return;
  }

  // ── Balance: address input (single address via menu) ──────────────────────
  if (session.step === 'bal:addr') {
    if (!isValidAddress(text)) {
      return ctx.reply('❌ Invalid address. Must be 0x + 40 hex chars. Try again:');
    }
    const msg = await ctx.reply('⏳ Fetching balances...');
    try {
      const balances = await getFastBalances(session.network, text);
      const lines    = balances.map((b) => `• *${b.symbol}*: \`${b.balance}\``).join('\n');
      await ctx.telegram.editMessageText(
        ctx.chat.id, msg.message_id, null,
        `📊 *Balances on ${NETWORKS[session.network]?.name}*\n\`${text}\`\n\n${lines}`,
        {
          parse_mode: 'Markdown',
          ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Menu', 'menu:main')]]),
        }
      );
    } catch (e) {
      await ctx.telegram.editMessageText(ctx.chat.id, msg.message_id, null, `❌ Error: ${e.message}`);
    }
    clearSession(userId);
    return;
  }

  // ── Sweep: wallet count ───────────────────────────────────────────────────
  if (session.step === 'swx:token') {
    if (!isValidAddress(text)) {
      return ctx.reply('❌ Invalid contract address. Must be 0x + 40 hex chars. Try again:');
    }
    const addr = text.trim();
    const provider = makeProvider(session.swxNetwork, 'read');
    try {
      const info = await inspectErc20Token({ provider, tokenAddress: addr });
      setSession(userId, {
        swxTokenAddress: addr,
        swxTokenInfo: {
          name: info.name,
          symbol: info.symbol,
          decimals: info.decimals,
          warnings: info.warnings,
        },
        step: 'swx:tab',
      });
      await ctx.reply(
        `✅ *Token validated*\n\n` +
        `*Name:* ${info.name || 'unknown'}\n` +
        `*Symbol:* ${info.symbol || 'unknown'}\n` +
        `*Decimals:* ${info.decimals}\n\n` +
        `*Select source tab:*`,
        { parse_mode: 'Markdown', ...kbSweepTab(userId, 'swx:t:') }
      );
    } catch (error) {
      return ctx.reply(`❌ ${normalizeErrorMessage(error)}`);
    }
    return;
  }

  if (session.step === 'swx:count') {
    const n = parseInt(text);
    if (isNaN(n) || n <= 0) return ctx.reply('❌ Enter a valid number:');
    if (n > session.swxTabTotal) return ctx.reply(`❌ Max is ${session.swxTabTotal}. Try again:`);
    setSession(userId, { swxCount: n, step: 'swx:dest' });
    await showErc20OnlyDestination(ctx);
    return;
  }

  if (session.step === 'swx:walletids') {
    const parts = text.split(',').map(s => s.trim()).filter(Boolean);
    const indices = new Set();
    let parseError = false;
    for (const part of parts) {
      if (part.includes('-')) {
        const [a, b] = part.split('-').map(Number);
        if (isNaN(a) || isNaN(b) || a < 1 || b < a) { parseError = true; break; }
        for (let x = a; x <= b; x++) indices.add(x);
      } else {
        const n = Number(part);
        if (isNaN(n) || n < 1) { parseError = true; break; }
        indices.add(n);
      }
    }
    if (parseError || indices.size === 0) {
      return ctx.reply('❌ Invalid format. Use comma-separated numbers or ranges, e.g. `1,3,5-10`:', { parse_mode: 'Markdown' });
    }
    const outOfRange = [...indices].filter(n => n > session.swxTabTotal);
    if (outOfRange.length > 0) {
      return ctx.reply(`❌ Wallet ID(s) out of range: ${outOfRange.join(', ')} — max is ${session.swxTabTotal}. Try again:`);
    }
    const sorted = [...indices].sort((a, b) => a - b);
    setSession(userId, { swxCount: sorted.length, swxWalletIndices: sorted, step: 'swx:dest' });
    await ctx.reply(`✅ *${sorted.length} wallet(s) selected* (IDs: ${sorted.join(', ')})`, {
      parse_mode: 'Markdown',
    });
    await showErc20OnlyDestination(ctx);
    return;
  }

  if (session.step === 'swx:customdest') {
    if (!isValidAddress(text)) {
      return ctx.reply('❌ Invalid address. Paste a valid 0x address:');
    }
    const addr = text.trim();
    if (await isContract(session.swxNetwork, addr)) {
      setSession(userId, { swxDest: addr, swxContractWarnNext: 'swgas' });
      return ctx.reply(
        `⚠️ *Contract Detected*\n\n\`${addr}\` is a smart contract, not a wallet.\n\nSending ERC-20 tokens to a contract address may result in permanent loss.\n\nAre you sure?`,
        { parse_mode: 'Markdown', ...Markup.inlineKeyboard([
          [Markup.button.callback('✅ Yes, Proceed', 'swx:cw:proceed'), Markup.button.callback('❌ Change Address', 'swx:cw:back')],
        ]) }
      );
    }
    setSession(userId, { swxDest: addr, step: 'swx:gas' });
    await showErc20OnlyGasSpeed(ctx);
    return;
  }

  if (session.step === 'swx:override') {
    if (text.trim() !== 'I UNDERSTAND') {
      return ctx.reply(
        `⚠️ Simulation failed with no reason. To continue, type exactly:\n\`I UNDERSTAND\``,
        { parse_mode: 'Markdown' }
      );
    }
    setSession(userId, { step: 'swx:confirm', swxSimulationOverrideAccepted: true });
    await respond(ctx,
      `⚠️ Simulation override accepted.\n\nPress Confirm Sweep to attempt the live transfer.`,
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('✅ Confirm Sweep', 'swx:go'), Markup.button.callback('❌ Cancel', 'menu:main')],
        ]),
      }
    );
    return;
  }

  if (session.step === 'sw:count') {
    const n = parseInt(text);
    if (isNaN(n) || n <= 0) return ctx.reply('❌ Enter a valid number:');
    if (n > session.swTabTotal) return ctx.reply(`❌ Max is ${session.swTabTotal}. Try again:`);
    setSession(userId, { swCount: n });
    ctx.reply('🧹 *What to sweep?*', {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('🔷 Native Only',     'sw:mode:nat')],
        [Markup.button.callback('🪙 Native + ERC-20', 'sw:mode:erc')],
        [Markup.button.callback('🖼 NFTs Only',       'sw:mode:nftonly')],
        [Markup.button.callback('🖼 Native + NFTs',   'sw:mode:nft')],
        [Markup.button.callback('🌐 Everything',      'sw:mode:all')],
        [Markup.button.callback('🔙 Cancel',          'menu:main')],
      ]),
    });
    return;
  }

  // ── Sweep: pick specific wallet IDs ──────────────────────────────────────
  if (session.step === 'sw:walletids') {
    const parts = text.split(',').map(s => s.trim()).filter(Boolean);
    const indices = new Set();
    let parseError = false;
    for (const part of parts) {
      if (part.includes('-')) {
        const [a, b] = part.split('-').map(Number);
        if (isNaN(a) || isNaN(b) || a < 1 || b < a) { parseError = true; break; }
        for (let x = a; x <= b; x++) indices.add(x);
      } else {
        const n = Number(part);
        if (isNaN(n) || n < 1) { parseError = true; break; }
        indices.add(n);
      }
    }
    if (parseError || indices.size === 0) {
      return ctx.reply('❌ Invalid format. Use comma-separated numbers or ranges, e.g. `1,3,5-10`:', { parse_mode: 'Markdown' });
    }
    const outOfRange = [...indices].filter(n => n > session.swTabTotal);
    if (outOfRange.length > 0) {
      return ctx.reply(`❌ Wallet ID(s) out of range: ${outOfRange.join(', ')} — max is ${session.swTabTotal}. Try again:`);
    }
    const sorted = [...indices].sort((a, b) => a - b);
    setSession(userId, { swCount: sorted.length, swWalletIndices: sorted });
    ctx.reply(`✅ *${sorted.length} wallet(s) selected* (IDs: ${sorted.join(', ')})\n\n🧹 *What to sweep?*`, {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('🔷 Native Only',     'sw:mode:nat')],
        [Markup.button.callback('🪙 Native + ERC-20', 'sw:mode:erc')],
        [Markup.button.callback('🖼 NFTs Only',       'sw:mode:nftonly')],
        [Markup.button.callback('🖼 Native + NFTs',   'sw:mode:nft')],
        [Markup.button.callback('🌐 Everything',      'sw:mode:all')],
        [Markup.button.callback('🔙 Cancel',          'menu:main')],
      ]),
    });
    return;
  }

  // ── Sweep: custom destination address (tab wallet sweep → typed address) ─
  if (session.step === 'sw:customdest') {
    if (!isValidAddress(text)) {
      return ctx.reply('❌ Invalid address. Paste a valid 0x address:');
    }
    const addr = text.trim();
    if (await isContract(session.swNetwork, addr)) {
      setSession(userId, { swDest: addr, swDstIdx: undefined, swContractWarnNext: 'swgas' });
      return ctx.reply(
        `⚠️ *Contract Detected*\n\n\`${addr}\` is a smart contract, not a wallet.\n\nSending funds to a contract address may result in permanent loss.\n\nAre you sure?`,
        { parse_mode: 'Markdown', ...Markup.inlineKeyboard([
          [Markup.button.callback('✅ Yes, Proceed', 'sw:cw:proceed'), Markup.button.callback('❌ Change Address', 'sw:cw:back')],
        ]) }
      );
    }
    setSession(userId, { swDest: addr, swDstIdx: undefined, step: 'sw:gas' });
    await showSweepGasSpeed(ctx);
    return;
  }

  // ── Sweep: main wallet destination address ───────────────────────────────
  if (session.step === 'sw:mwdest') {
    if (!isValidAddress(text)) {
      return ctx.reply('❌ Invalid address. Paste a valid 0x address:');
    }
    const addr = text.trim();
    if (await isContract(session.swNetwork, addr)) {
      setSession(userId, { swDest: addr, swContractWarnNext: 'swmode' });
      return ctx.reply(
        `⚠️ *Contract Detected*\n\n\`${addr}\` is a smart contract, not a wallet.\n\nSending funds to a contract address may result in permanent loss.\n\nAre you sure?`,
        { parse_mode: 'Markdown', ...Markup.inlineKeyboard([
          [Markup.button.callback('✅ Yes, Proceed', 'sw:cw:proceed'), Markup.button.callback('❌ Change Address', 'sw:cw:back')],
        ]) }
      );
    }
    setSession(userId, { swDest: addr });
    ctx.reply('🧹 *What to sweep?*', {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('🔷 Native Only',     'sw:mode:nat')],
        [Markup.button.callback('🪙 Native + ERC-20', 'sw:mode:erc')],
        [Markup.button.callback('🖼 NFTs Only',       'sw:mode:nftonly')],
        [Markup.button.callback('🖼 Native + NFTs',   'sw:mode:nft')],
        [Markup.button.callback('🌐 Everything',      'sw:mode:all')],
        [Markup.button.callback('🔙 Cancel',          'menu:main')],
      ]),
    });
    return;
  }

  // ── Sweep: ERC-20 contract addresses ─────────────────────────────────────
  if (session.step === 'sw:erc20') {
    const addrs = text.split(/[\n,]+/).map(a => a.trim()).filter(a => isValidAddress(a));
    if (addrs.length === 0) {
      return ctx.reply('❌ No valid addresses found. Paste 0x contract addresses, one per line or comma-separated:');
    }
    setSession(userId, { swErc20Contracts: addrs });
    if (session.swMode === 'all') {
      setSession(userId, { step: 'sw:nftaddr' });
      ctx.reply('🖼 Now paste NFT contract addresses to sweep (one per line or comma-separated):');
    } else if (session.swSource === 'main') {
      await showSweepGasSpeed(ctx);
    } else {
      await runSweepHealthCheck(ctx);
    }
    return;
  }

  // ── Sweep: NFT contract addresses ────────────────────────────────────────
  if (session.step === 'sw:nftaddr') {
    const addrs = text.split(/[\n,]+/).map(a => a.trim()).filter(a => isValidAddress(a));
    if (addrs.length === 0) {
      return ctx.reply('❌ No valid addresses found. Paste 0x contract addresses:');
    }
    const provider = makeProvider(session.swNetwork);
    const unsupported = [];
    for (const addr of addrs) {
      try {
        const nftType = await detectNFTType(addr, provider);
        if (nftType !== 'ERC721') unsupported.push(`${addr} (${nftType})`);
      } catch {}
    }
    if (unsupported.length > 0) {
      return ctx.reply(
        `❌ NFT sweep currently supports ERC-721 contracts only.\nUnsupported:\n${unsupported.map((line) => `• ${line}`).join('\n')}\n\nUse the Send NFT flow for ERC-1155 token IDs.`,
        { parse_mode: 'Markdown' }
      );
    }
    setSession(userId, { swNftContracts: addrs });
    if (session.swSource === 'main') {
      await showSweepGasSpeed(ctx);
    } else if (session.swMode === 'nftonly') {
      await showSweepDestination(ctx);
    } else {
      await runSweepHealthCheck(ctx);
    }
    return;
  }

  // ── Health Check: wallet count ────────────────────────────────────────────
  if (session.step === 'hc:count') {
    const n = parseInt(text);
    if (isNaN(n) || n <= 0) return ctx.reply('❌ Enter a valid number:');
    if (n > session.hcTabTotal) return ctx.reply(`❌ Max is ${session.hcTabTotal}. Try again:`);

    const data = storage.get(ctx.from.id);
    const tabWallets = (data.walletTabs[session.hcTab] || []).slice(0, n);
    const wallets    = tabWallets.map((w, i) => ({ walletIndex: i + 1, address: w.address }));

    const job = await startOperationJob(ctx, 'health check');
    if (!job) return;

    const msg = await ctx.reply('⏳ Checking gas health...', { ...cancelKeyboard() });
    try {
      const { sufficient, insufficient, neededWei, network } = await checkGasHealth(
        session.hcNetwork, wallets, 'fast', job.token
      );
      if (isJobCancelled(job)) {
        const completed = sufficient.length + insufficient.length;
        await ctx.telegram.editMessageText(
          ctx.chat.id, msg.message_id, null,
          buildCancellationCountSummary({ completed, skipped: Math.max(0, wallets.length - completed), failed: 0 })
        );
        clearSession(userId);
        return;
      }

      let result = `🏥 *Health Check — ${NETWORKS[session.hcNetwork]?.name}*\n` +
        `*Tab ${session.hcTab} (${n} wallets)*\n\n` +
        `✅ *${sufficient.length}* wallets have enough gas\n` +
        `⚠️ *${insufficient.length}* wallets need gas\n`;

      if (insufficient.length > 0) {
        const neededGas = parseFloat(ethers.formatUnits(neededWei, network.decimals ?? 18)).toFixed(6);
        result += `\n_Each needs ~${neededGas} ${getNativeTokenLabel(session.hcNetwork)}_\n\n*Insufficient wallets:*\n`;
        const listed = insufficient.slice(0, 20).map(w => `• Wallet ${w.walletIndex}: \`${short(w.address)}\``).join('\n');
        result += listed;
        if (insufficient.length > 20) result += `\n_...and ${insufficient.length - 20} more_`;

        await ctx.telegram.editMessageText(ctx.chat.id, msg.message_id, null, result, {
          parse_mode: 'Markdown',
          ...Markup.inlineKeyboard([
            [Markup.button.callback('⛽ Go to Gas Top-Up', 'menu:topup')],
            [Markup.button.callback('🏠 Menu', 'menu:main')],
          ]),
        });
      } else {
        await ctx.telegram.editMessageText(ctx.chat.id, msg.message_id, null,
          result + '\n✨ All wallets are healthy!',
          { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Menu', 'menu:main')]]) }
        );
      }
    } catch (e) {
      ctx.telegram.editMessageText(ctx.chat.id, msg.message_id, null, `❌ ${e.message}`);
    } finally {
      finishJob(job);
    }
    clearSession(userId);
    return;
  }

  // ── Gas Top-Up: wallet count ──────────────────────────────────────────────
  if (session.step === 'tu:count') {
    const n = parseInt(text);
    if (isNaN(n) || n <= 0) return ctx.reply('❌ Enter a valid number:');
    if (n > session.tuTabTotal) return ctx.reply(`❌ Max is ${session.tuTabTotal}. Try again:`);

    const data = storage.get(ctx.from.id);
    const tabWallets = (data.walletTabs[session.tuTab] || []).slice(0, n);
    const wallets    = tabWallets.map((w, i) => ({ walletIndex: i + 1, address: w.address }));

    const job = await startOperationJob(ctx, 'gas top-up check');
    if (!job) return;

    const msg = await ctx.reply('⏳ Checking which wallets need gas...', { ...cancelKeyboard() });
    try {
      const { sufficient, insufficient, neededWei, network } = await checkGasHealth(
        session.tuNetwork, wallets, 'fast', job.token
      );
      if (isJobCancelled(job)) {
        const completed = sufficient.length + insufficient.length;
        await ctx.telegram.editMessageText(
          ctx.chat.id, msg.message_id, null,
          buildCancellationCountSummary({ completed, skipped: Math.max(0, wallets.length - completed), failed: 0 })
        );
        clearSession(userId);
        return;
      }

      if (insufficient.length === 0) {
        await ctx.telegram.editMessageText(ctx.chat.id, msg.message_id, null,
          `✅ *All ${n} wallets have enough gas!*\nNo top-up needed.`,
          { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Menu', 'menu:main')]]) }
        );
        clearSession(userId);
        return;
      }

      const neededGas = parseFloat(ethers.formatUnits(neededWei, network.decimals ?? 18)).toFixed(6);
      setSession(userId, { tuInsufficient: insufficient, tuCount: n });

      await ctx.telegram.editMessageText(ctx.chat.id, msg.message_id, null,
        `⛽ *${insufficient.length}* wallets need ~${neededGas} ${getNativeTokenLabel(session.tuNetwork)} each.\n\nSelect source main wallet:`,
        { parse_mode: 'Markdown' }
      );

      const rows = data.mainWallets.map((w, i) => [
        Markup.button.callback(`${i + 1}. ${short(w.address)}`, `tu:src:${i}`),
      ]);
      rows.push([Markup.button.callback('🔙 Cancel', 'menu:main')]);
      ctx.reply('🔑 *Choose funding wallet:*', { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) });
    } catch (e) {
      ctx.telegram.editMessageText(ctx.chat.id, msg.message_id, null, `❌ ${e.message}`);
    } finally {
      finishJob(job);
    }
    return;
  }

  // ── Auto Disperse: wallet count ───────────────────────────────────────────
  if (session.step === 'auto:wcount') {
    const n = parseInt(text);
    if (isNaN(n) || n <= 0) return ctx.reply('❌ Enter a valid number:');
    if (n > session.autoTabTotal) return ctx.reply(`❌ Max is ${session.autoTabTotal}. Try again:`);
    setSession(userId, { autoWCount: n });

    if (session.autoMode === 'watch') {
      await showAutoDstSelection(ctx);
    } else {
      ctx.reply('🪙 *Token type to disperse:*', {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('🔷 Native Token', 'auto:tok:nat')],
          [Markup.button.callback('🪙 ERC-20 Token', 'auto:tok:erc')],
          [Markup.button.callback('🔙 Cancel', 'menu:auto')],
        ]),
      });
    }
    return;
  }

  // ── Auto Disperse: ERC-20 contract address ────────────────────────────────
  if (session.step === 'auto:erctok') {
    if (!isValidAddress(text)) return ctx.reply('❌ Invalid contract address. Must be 0x + 40 hex chars. Try again:');
    setSession(userId, { autoTokenAddr: text, step: 'auto:amt' });
    ctx.reply(`💰 Amount per wallet in tokens (e.g. \`10\` or \`0.5\`):`);
    return;
  }

  // ── Auto Disperse: amount per wallet ─────────────────────────────────────
  if (session.step === 'auto:amt') {
    const amt = parseFloat(text);
    if (isNaN(amt) || amt <= 0) return ctx.reply('❌ Invalid amount. Enter a positive number:');
    setSession(userId, { autoAmtEach: text });
    await showAutoDstSelection(ctx);
    return;
  }

  // ── Auto Disperse: one-time datetime ─────────────────────────────────────
  if (session.step === 'auto:datetime') {
    const match = text.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})$/);
    if (!match) {
      return ctx.reply('❌ Invalid format. Use `YYYY-MM-DD HH:MM` (UTC).\nExample: `2025-06-15 14:30`:', { parse_mode: 'Markdown' });
    }
    const runAt = new Date(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:00Z`).getTime();
    if (isNaN(runAt) || runAt <= Date.now()) {
      return ctx.reply('❌ Date must be in the future. Try again:');
    }
    const chatId = autoDisperse.getChatId(userId) || ctx.chat.id;
    autoDisperse.createJob({
      userId,
      chatId,
      mode: 'once',
      network: session.autoNetwork,
      srcTab: session.autoTab,
      walletCount: session.autoWCount,
      tokenType: session.autoTokenType || 'native',
      tokenAddress: session.autoTokenAddr || null,
      amountEach: session.autoAmtEach,
      destMainWalletIdx: session.autoDstIdx,
      gasSpeed: session.autoGasSpeed,
      runAt,
    });
    clearSession(userId);
    ctx.reply(
      `✅ *One-time job created!*\n\nRuns at: ${new Date(runAt).toUTCString()}\nNetwork: ${NETWORKS[session.autoNetwork]?.name}`,
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🤖 View Jobs', 'menu:auto'), Markup.button.callback('🏠 Menu', 'menu:main')]]) }
    );
    return;
  }

  // ── Auto Disperse: recurring interval ────────────────────────────────────
  if (session.step === 'auto:interval') {
    const hours = parseFloat(text);
    if (isNaN(hours) || hours <= 0) return ctx.reply('❌ Enter a positive number of hours (e.g. `24`):');
    const chatId = autoDisperse.getChatId(userId) || ctx.chat.id;
    autoDisperse.createJob({
      userId,
      chatId,
      mode: 'interval',
      network: session.autoNetwork,
      srcTab: session.autoTab,
      walletCount: session.autoWCount,
      tokenType: session.autoTokenType || 'native',
      tokenAddress: session.autoTokenAddr || null,
      amountEach: session.autoAmtEach,
      destMainWalletIdx: session.autoDstIdx,
      gasSpeed: session.autoGasSpeed,
      intervalHours: hours,
    });
    clearSession(userId);
    ctx.reply(
      `✅ *Recurring job created!*\n\nRuns every *${hours}h*\nNetwork: ${NETWORKS[session.autoNetwork]?.name}`,
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🤖 View Jobs', 'menu:auto'), Markup.button.callback('🏠 Menu', 'menu:main')]]) }
    );
    return;
  }

  // ── Auto Disperse: watch & sweep threshold ────────────────────────────────
  if (session.step === 'auto:threshold') {
    const threshold = parseFloat(text);
    if (isNaN(threshold) || threshold <= 0) return ctx.reply('❌ Invalid amount. Enter a positive number (e.g. `0.01`):');
    const chatId = autoDisperse.getChatId(userId) || ctx.chat.id;
    autoDisperse.createJob({
      userId,
      chatId,
      mode: 'watch',
      network: session.autoNetwork,
      srcTab: session.autoTab,
      walletCount: session.autoWCount,
      destMainWalletIdx: session.autoDstIdx,
      gasSpeed: session.autoGasSpeed,
      watchThreshold: threshold,
    });
    clearSession(userId);
    ctx.reply(
      `✅ *Watch & Sweep job created!*\n\nTriggers when balance > *${threshold} ${getNativeTokenLabel(session.autoNetwork)}*\nNetwork: ${NETWORKS[session.autoNetwork]?.name}`,
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🤖 View Jobs', 'menu:auto'), Markup.button.callback('🏠 Menu', 'menu:main')]]) }
    );
    return;
  }


  // Solana text inputs
  if (session.flow === 'sol_mw' && session.step === 'sol:mw:add') {
    if (!isValidSolanaPrivateKey(text)) return ctx.reply('Invalid Solana private key.');
    try {
      const wallet = solanaWalletFromPrivateKey(text);
      const data = storage.get(userId);
      data.solanaMainWallets = data.solanaMainWallets || [];
      if (data.solanaMainWallets.length >= SOL_MAIN_MAX) return ctx.reply('Max ' + SOL_MAIN_MAX + ' main wallets.');
      if (data.solanaMainWallets.some((w) => w.address === wallet.address)) return ctx.reply('Already added.');
      data.solanaMainWallets.push(wallet);
      storage.setUser(userId, data);
      clearSession(userId);
      return ctx.reply('Added: ' + wallet.address + '', { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('Back', 'sol:mw')]]) });
    } catch (e) { return ctx.reply('Error: ' + e.message); }
  }
  if (session.flow === 'sol_import' && session.step === 'sol:imp:pk') {
    if (!isValidSolanaPrivateKey(text)) return ctx.reply('Invalid Solana private key (base58, 88 chars).');
    const tabNum = session.solImpTab;
    try {
      const wallet = solanaWalletFromPrivateKey(text);
      const data = storage.get(userId);
      data.solanaWalletTabs = data.solanaWalletTabs || {};
      const existing = data.solanaWalletTabs[tabNum] || [];
      if (existing.some((w) => w.address === wallet.address)) return ctx.reply('Already in tab.');
      if (existing.length >= SOL_TAB_MAX) return ctx.reply('Tab full.');
      data.solanaWalletTabs[tabNum] = [...existing, wallet];
      storage.setUser(userId, data);
      clearSession(userId);
      return ctx.reply('Imported ' + wallet.address + ' into SOL Tab ' + tabNum + '.', { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('View Tab', 'sol:v:' + tabNum + ':0')]]) });
    } catch (e) { return ctx.reply('Error: ' + e.message); }
  }
  if (session.flow === 'sol_dis' && session.step === 'sol:dis:amt') {
    const amt = parseFloat(text);
    if (isNaN(amt) || amt <= 0) return ctx.reply('Enter a valid SOL amount (e.g. 0.05).');
    const lamports = Math.round(amt * Number(SOL_LAMPORTS));
    setSession(userId, { ...session, solDisAmt: lamports, solDisAmtSol: amt, step: 'sol:dis:confirm' });
    const data = storage.get(userId);
    const mw = (data.solanaMainWallets || [])[session.solDisSrc];
    const dests = ((data.solanaWalletTabs || {})[session.solDisTab] || []);
    return ctx.reply(
      'SOL Disperse: ' + amt + ' SOL x ' + dests.length + ' wallets = ' + (amt * dests.length).toFixed(4) + ' SOL total.\n\nConfirm?',
      { ...Markup.inlineKeyboard([[Markup.button.callback('Confirm', 'sol:dis:go'), Markup.button.callback('Cancel', 'menu:sol')]]) }
    );
  }
  if (session.step && !text.startsWith('/')) {
    clearSession(userId);
    return ctx.reply("I’m not expecting that input here. Use /menu to restart.");
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────────────────────
// SWEEP
// ─────────────────────────────────────────────────────────────────────────────

function kbSweepTab(userId, prefix = 'sw:t:') {
  const data = storage.get(userId);
  const rows = [];
  for (let i = 1; i <= TOTAL_TABS; i += 2) {
    const row = [];
    for (let j = i; j <= Math.min(i + 1, TOTAL_TABS); j++) {
      const count = (data.walletTabs[j] || []).length;
      row.push(Markup.button.callback(`Tab ${j} (${count})`, `${prefix}${j}`));
    }
    rows.push(row);
  }
  rows.push([Markup.button.callback('🔑 Main Wallets', 'sw:t:main')]);
  rows.push([Markup.button.callback('🔙 Cancel', 'menu:main')]);
  return Markup.inlineKeyboard(rows);
}

function buildErc20OnlySourceWallets(data, session) {
  const allTabWallets = data.walletTabs[session.swxTab] || [];
  const tabWallets = session.swxWalletIndices
    ? session.swxWalletIndices.map((idx) => allTabWallets[idx - 1]).filter(Boolean)
    : allTabWallets.slice(0, session.swxCount);
  return tabWallets.map((w, i) => ({
    walletIndex: session.swxWalletIndices ? session.swxWalletIndices[i] : i + 1,
    address: w.address,
    privateKey: w.privateKey,
  })).filter((w) => w.address);
}

function isDisperseFlow(session) {
  return session?.flow === 'disperse' || session?.step?.startsWith('d:') || false;
}

function isSweepFlow(session) {
  return session?.flow === 'sweep' || session?.step?.startsWith('sw:') || session?.step?.startsWith('swx:') || false;
}

function resetDisperseSession(userId, extra = {}) {
  clearSession(userId);
  startSession(userId, createFreshDisperseSession(extra));
}

function resetSweepSession(userId, extra = {}) {
  startSession(userId, { flow: 'sweep', ...extra });
}

function logDisperseDiagnostics(session, extra = {}) {
  const disperse = getDisperseState(session);
  console.info('[disperse:diag]', {
    currentStep: disperse?.step || null,
    expectedInputType: getDisperseExpectedInputType(session),
    tokenAddressPresent: Boolean(disperse?.tokenAddress),
    amountInputPresent: Boolean(disperse?.amountInput || disperse?.amountUsd || disperse?.amountEach),
    walletCount: disperse?.walletCount || session?.swCount || session?.swxCount || session?.totalInTabs || disperse?.recipients?.length || null,
    network: disperse?.network || session?.swNetwork || null,
    flowType: session?.flow || null,
    selectedTabs: session?.selectedTabs || session?.swxTab || session?.swTab || null,
    ...extra,
  });
}

async function showErc20OnlyDestination(ctx) {
  const data = storage.get(ctx.from.id);
  const profiles = data.profiles || [];
  const rows = [];

  if (profiles.length > 0) {
    profiles.forEach((p, i) => rows.push([
      Markup.button.callback(`👤 ${p.name} — ${short(p.address)}`, `swx:pdst:${i}`),
    ]));
  }

  data.mainWallets.forEach((w, i) => rows.push([
    Markup.button.callback(`🔑 ${i + 1}. ${short(w.address)}`, `swx:dst:${i}`),
  ]));

  rows.push([Markup.button.callback('📝 Enter Address', 'swx:dst:custom')]);
  if (profiles.length === 0) {
    rows.push([Markup.button.callback('➕ Add Profile', 'menu:profiles')]);
  }
  rows.push([Markup.button.callback('🔙 Cancel', 'menu:main')]);

  const hint = profiles.length === 0
    ? '🔑 *Select destination wallet:*\n\n_Tip: Add profiles for named destination addresses._'
    : '🔑 *Select destination wallet:*';

  await respond(ctx, hint, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) });
}

async function showErc20OnlyGasSpeed(ctx) {
  await respond(ctx, '⛽ *Sweep Gas Speed:*', {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard([
      [Markup.button.callback('🐌 Slow', 'swx:gas:slow'), Markup.button.callback('⚡ Fast', 'swx:gas:fast'), Markup.button.callback('🚀 Turbo', 'swx:gas:turbo')],
      [Markup.button.callback('🔙 Cancel', 'menu:main')],
    ]),
  });
}

bot.action('menu:sweep', async (ctx) => {
  await ctx.answerCbQuery();
  resetSweepSession(ctx.from.id);
  await respond(ctx, '🧹 *Sweep*\n\nChoose a sweep type:', {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard([
      [Markup.button.callback('🧹 Mixed Sweep', 'sw:menu:mixed')],
      [Markup.button.callback('🪙 Sweep ERC-20 Token Only', 'swx:start')],
      [Markup.button.callback('🔙 Cancel', 'menu:main')],
    ]),
  });
});

bot.action('sw:menu:mixed', async (ctx) => {
  await ctx.answerCbQuery();
  resetSweepSession(ctx.from.id);
  await respond(ctx, '🧹 *Sweep*\n\nSelect network:', {
    parse_mode: 'Markdown', ...kbNetworks('sw:n:'),
  });
});

bot.action('swx:start', async (ctx) => {
  await ctx.answerCbQuery();
  resetSweepSession(ctx.from.id, { swxFlow: true });
  await respond(ctx, '🪙 *Sweep ERC-20 Token Only*\n\nSelect network:', {
    parse_mode: 'Markdown', ...kbNetworks('swx:n:'),
  });
});

bot.action(/^swx:n:(.+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const network = ctx.match[1];
  if (!NETWORKS[network]) return;
  setSession(ctx.from.id, { swxNetwork: network, step: 'swx:token' });
  await respond(ctx, `🪙 *Sweep ERC-20 Token Only — ${NETWORKS[network].name}*\n\nPaste the ERC-20 token contract address:`, {
    parse_mode: 'Markdown',
  });
});

bot.action(/^swx:t:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum = parseInt(ctx.match[1]);
  const count  = (storage.get(ctx.from.id).walletTabs[tabNum] || []).length;
  if (count === 0) return ctx.answerCbQuery('Tab is empty!', { show_alert: true });
  setSession(ctx.from.id, { step: 'swx:selmode', swxTab: tabNum, swxTabTotal: count, swxWalletIndices: null });
  await respond(ctx,
    `🪙 *Tab ${tabNum}* has *${count}* wallets.\n\nHow do you want to select them?`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [
          Markup.button.callback('🔢 First N wallets', 'swx:sel:first'),
          Markup.button.callback('🎯 Pick by wallet ID', 'swx:sel:pick'),
        ],
        [Markup.button.callback('🔙 Cancel', 'menu:main')],
      ]),
    }
  );
});

bot.action('swx:sel:first', async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  if (session.step !== 'swx:selmode') return ctx.answerCbQuery('Session expired. Use /menu.', { show_alert: true });
  setSession(ctx.from.id, { step: 'swx:count' });
  await respond(ctx,
    `🔢 *How many wallets to sweep?*\n\nWill sweep the first N wallets in Tab ${session.swxTab}.\n\nEnter a number (1–${session.swxTabTotal}):`,
    { parse_mode: 'Markdown' }
  );
});

bot.action('swx:sel:pick', async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  if (session.step !== 'swx:selmode') return ctx.answerCbQuery('Session expired. Use /menu.', { show_alert: true });
  setSession(ctx.from.id, { step: 'swx:walletids' });
  await respond(ctx,
    `🎯 *Pick wallet IDs*\n\nWallets are numbered 1–${session.swxTabTotal} in Tab ${session.swxTab}.\n\nType the IDs you want (comma-separated, ranges ok):\n\n_Examples:_ \`1,3,5\` or \`1-10\` or \`1,5-8,12\``,
    { parse_mode: 'Markdown' }
  );
});

bot.action('swx:dst:custom', async (ctx) => {
  await ctx.answerCbQuery();
  setSession(ctx.from.id, { step: 'swx:customdest' });
  await respond(ctx, '📬 *Destination Address*\n\nPaste the address to sweep ERC-20 tokens to:', { parse_mode: 'Markdown' });
});

bot.action(/^swx:dst:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const idx = parseInt(ctx.match[1]);
  const data = storage.get(ctx.from.id);
  const dst = data.mainWallets[idx];
  if (!dst) return ctx.answerCbQuery('Wallet not found.', { show_alert: true });
  setSession(ctx.from.id, { swxDest: dst.address, swxDstIdx: idx, swxDstLabel: `Wallet ${idx + 1}`, step: 'swx:gas' });
  await showErc20OnlyGasSpeed(ctx);
});

bot.action(/^swx:pdst:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const idx = parseInt(ctx.match[1]);
  const data = storage.get(ctx.from.id);
  const profile = (data.profiles || [])[idx];
  if (!profile) return ctx.answerCbQuery('Profile not found.', { show_alert: true });
  setSession(ctx.from.id, { swxDest: profile.address, swxDstLabel: profile.name, step: 'swx:gas' });
  await showErc20OnlyGasSpeed(ctx);
});

bot.action('swx:cw:proceed', async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  if (session.swxContractWarnNext === 'swgas') {
    setSession(ctx.from.id, { step: 'swx:gas', swxContractWarnNext: null });
    await showErc20OnlyGasSpeed(ctx);
  } else {
    setSession(ctx.from.id, { swxContractWarnNext: null, step: 'swx:customdest' });
    await respond(ctx, '📬 *Destination Address*\n\nPaste the address to sweep ERC-20 tokens to:', { parse_mode: 'Markdown' });
  }
});

bot.action('swx:cw:back', async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  const step = session.swxContractWarnNext === 'swgas' ? 'swx:customdest' : 'swx:token';
  setSession(ctx.from.id, { swxDest: null, swxContractWarnNext: null, step });
  if (step === 'swx:token') {
    await respond(ctx, '🪙 *Sweep ERC-20 Token Only*\n\nPaste the ERC-20 token contract address:', { parse_mode: 'Markdown' });
  } else {
    await respond(ctx, '📬 *Destination Address*\n\nPaste the address to sweep ERC-20 tokens to:', { parse_mode: 'Markdown' });
  }
});

bot.action(/^swx:gas:(slow|fast|turbo)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const gasSpeed = ctx.match[1];
  const session = getSession(ctx.from.id);
  const data = storage.get(ctx.from.id);
  const sourceWallets = buildErc20OnlySourceWallets(data, session);
  const destination = session.swxDest;
  const provider = makeProvider(session.swxNetwork, 'read');
  const network = NETWORKS[session.swxNetwork];
  const modeLabel = DRY_RUN_MODE ? 'DRY RUN' : 'LIVE';
  const nativeLabel = getNativeTokenLabel(session.swxNetwork);

  if (!destination) {
    return ctx.answerCbQuery('Destination missing.', { show_alert: true });
  }
  if (!session.swxTokenAddress || sourceWallets.length === 0) {
    return ctx.answerCbQuery('Source wallets or token missing.', { show_alert: true });
  }

  try {
    const inspection = await inspectErc20Token({
      provider,
      tokenAddress: session.swxTokenAddress,
      sourceAddress: sourceWallets[0].address,
      destinationAddresses: [destination],
    });
    const decimals = inspection.decimals;
    const symbol = inspection.symbol || 'TOKEN';
    const gasOverrides = await getGasOverrides(provider, gasSpeed, session.swxNetwork);

    const walletChecks = await Promise.all(sourceWallets.map(async (wallet) => {
      const [tokenBalance, nativeBalance] = await Promise.all([
        new ethers.Contract(session.swxTokenAddress, [
          'function balanceOf(address) view returns (uint256)',
        ], provider).balanceOf(wallet.address),
        getNativeBalance(provider, session.swxNetwork, wallet.address),
      ]);
      return {
        ...wallet,
        tokenBalance,
        nativeBalance,
      };
    }));

    const withToken = walletChecks.filter((w) => w.tokenBalance > 0n);
    const noToken = walletChecks.filter((w) => w.tokenBalance === 0n);
    if (withToken.length === 0) {
      await respond(ctx,
        `📋 *ERC-20 Token Sweep Summary*\n\n` +
        `*Mode:* ${modeLabel}\n` +
        `*Network:* ${network?.name || session.swxNetwork} (chainId ${network?.chainId ?? 'unknown'})\n` +
        `*Token name:* ${inspection.name || 'unknown'}\n` +
        `*Token symbol:* ${inspection.symbol || 'unknown'}\n` +
        `*Token contract:* \`${session.swxTokenAddress}\`\n` +
        `*Selected wallet count:* ${walletChecks.length}\n` +
        `*Destination:* \`${destination}\`\n\n` +
        `No sweepable token balance was found.`,
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Menu', 'menu:main')]]),
      });
      return;
    }

    const preflightCandidate = walletChecks.find((w) => w.tokenBalance > 0n && w.nativeBalance > 0n)
      || walletChecks.find((w) => w.tokenBalance > 0n)
      || walletChecks[0];
    const preflightProbeLabel = `Wallet ${preflightCandidate.walletIndex}`;
    const sourceSigner = new ethers.Wallet(preflightCandidate.privateKey, provider);
    const preflight = await preflightErc20Transfer({
      provider,
      sourceSigner,
      sourceWalletId: preflightCandidate.walletIndex,
      sourceWalletAddress: preflightCandidate.address,
      tokenAddress: session.swxTokenAddress,
      destinationAddress: destination,
      amount: preflightCandidate.tokenBalance,
      networkName: session.swxNetwork,
      gasOverrides,
      simulationOverrideAllowed: SIMULATION_OVERRIDE_ENABLED,
    });

    const estimatedGasWei = preflight.gasCostWei ?? 0n;
    const estimatedGasNative = preflight.gasCostNative ?? estimatedGasWei;
    const estimatedGasText = preflight.diagnostics?.estimatedGasCostFormatted || ethers.formatUnits(estimatedGasNative, network.decimals ?? 18);
    const hasGas = walletChecks.filter((w) => w.nativeBalance >= estimatedGasNative);
    const noGas = walletChecks.filter((w) => w.nativeBalance < estimatedGasNative);
    const sweepableWallets = withToken.filter((w) => w.nativeBalance >= estimatedGasNative);
    const totalSelected = walletChecks.length;
    const totalSweepable = sweepableWallets.length;
    const totalEstimatedSweepAmountUnits = sweepableWallets.reduce((sum, w) => sum + w.tokenBalance, 0n);
    const totalEstimatedSweepAmount = ethers.formatUnits(totalEstimatedSweepAmountUnits, decimals);
    const tokenBalanceLines = withToken.map((w) => `• ${w.walletIndex}: ${ethers.formatUnits(w.tokenBalance, decimals)} ${symbol}`).join('\n') || '• none';
    const sweepableLines = sweepableWallets.map((w) => `• Wallet ${w.walletIndex} \`${w.address}\` - ${ethers.formatUnits(w.tokenBalance, decimals)} ${symbol}`).join('\n') || '• none';
    const gasReadyLines = hasGas.map((w) => `• Wallet ${w.walletIndex} \`${w.address}\``).join('\n') || '• none';
    const noTokenLines = noToken.map((w) => `• ${w.walletIndex}`).join('\n') || '• none';
    const noGasLines = noGas.map((w) => `• ${w.walletIndex}`).join('\n') || '• none';

    const summaryText =
      `📋 *ERC-20 Token Sweep Summary*\n\n` +
      `*Mode:* ${modeLabel}\n` +
      `*Network:* ${network?.name || session.swxNetwork} (chainId ${network?.chainId ?? 'unknown'})\n` +
      `*Token name:* ${inspection.name || 'unknown'}\n` +
      `*Token symbol:* ${inspection.symbol || 'unknown'}\n` +
      `*Token contract:* \`${session.swxTokenAddress}\`\n` +
      `*Selected wallet count:* ${totalSelected}\n` +
      `*Preflight probe wallet:* ${preflightProbeLabel} \`${preflight.diagnostics?.sourceWalletAddress || preflightCandidate.address}\`\n` +
      `*Probe signer address:* \`${preflight.diagnostics?.sourceSignerAddress || sourceSigner.address}\`\n` +
      `*Signer equals source wallet:* ${preflight.diagnostics?.signerMatchesSource ? 'true' : 'false'}\n` +
      `*Signer address:* \`${preflight.diagnostics?.sourceSignerAddress || sourceSigner.address}\`\n` +
      `*Exact method:* ${preflight.diagnostics?.method || 'transfer(address,uint256)'}\n` +
      `*Exact amount:* ${preflight.diagnostics?.amountFormatted || ethers.formatUnits(inspection.sourceBalance ?? 0n, decimals)} ${symbol}\n` +
      `*Source token balance raw:* ${String(preflight.diagnostics?.sourceTokenBalanceRaw ?? inspection.sourceBalance ?? 0n)}\n` +
      `*Source token balance formatted:* ${preflight.diagnostics?.sourceTokenBalanceFormatted || ethers.formatUnits(inspection.sourceBalance ?? 0n, decimals)} ${symbol}\n` +
      `*Destination token balance formatted:* ${preflight.diagnostics?.destinationTokenBalanceFormatted || 'unreadable'} ${symbol}\n` +
      `*Source native gas balance on Base:* ${preflight.diagnostics?.sourceNativeBalanceFormatted || ethers.formatUnits(walletChecks[0]?.nativeBalance ?? 0n, network?.decimals ?? 18)} ${nativeLabel}\n` +
      `*Estimated gas for ERC20 transfer:* ${preflight.diagnostics?.estimatedGasUnits?.toString() || 'unknown'} gas units\n` +
      `*Gas cost estimate:* ${estimatedGasText} ${nativeLabel}\n` +
      `*Final sweepable wallet count:* ${totalSweepable}\n` +
      `*Total estimated sweep amount:* ${totalEstimatedSweepAmount} ${symbol}\n` +
      `*Only these wallets will be swept:*\n${sweepableLines}\n` +
      `*Wallets with token balance:*\n${tokenBalanceLines}\n` +
      `*Wallets with enough ${nativeLabel} gas:*\n${gasReadyLines}\n` +
      `*Wallets with no token balance:*\n${noTokenLines}\n` +
      `*Wallets missing ${nativeLabel} gas:*\n${noGasLines}\n` +
      `*Destination:* \`${destination}\`\n`;

    if (!preflight.ok && preflight.canOverride) {
      setSession(ctx.from.id, {
        step: 'swx:override',
        swxGasSpeed: gasSpeed,
        swxTokenInfo: {
          name: inspection.name,
          symbol: inspection.symbol,
          decimals: inspection.decimals,
          estimatedGasWei,
          warnings: inspection.warnings,
        },
        swxSimulationOverrideAccepted: false,
      });
      await respond(ctx,
        `${summaryText}\n${preflight.reason}\n\n${preflight.diagnosticText}\n\nSimulation failed with no reason. Type exactly:\n\`I UNDERSTAND\` to attempt live transfer.`,
        { parse_mode: 'Markdown' }
      );
      return;
    }

    if (!preflight.ok) {
      const preflightNote = preflight.status === 'skip'
        ? `\n\nPreflight note: ${preflight.reason}`
        : '';
      setSession(ctx.from.id, {
        step: 'swx:confirm',
        swxGasSpeed: gasSpeed,
        swxTokenInfo: {
          name: inspection.name,
          symbol: inspection.symbol,
          decimals: inspection.decimals,
          estimatedGasWei,
          warnings: inspection.warnings,
        },
      });
      await respond(ctx, `${summaryText}${preflightNote}\n\n${preflight.diagnosticText}\n\nConfirm to start sweeping only this ERC-20 token.`, {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('✅ Confirm Sweep', 'swx:go'), Markup.button.callback('❌ Cancel', 'menu:main')],
        ]),
      });
      return;
    }

    setSession(ctx.from.id, {
      step: 'swx:confirm',
      swxGasSpeed: gasSpeed,
      swxTokenInfo: {
        name: inspection.name,
        symbol: inspection.symbol,
        decimals: inspection.decimals,
        estimatedGasWei,
        warnings: inspection.warnings,
      },
    });

    await respond(ctx,
      `${summaryText}\nConfirm to start sweeping only this ERC-20 token.`,
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('✅ Confirm Sweep', 'swx:go'), Markup.button.callback('❌ Cancel', 'menu:main')],
        ]),
      }
    );
  } catch (error) {
    await respond(ctx, `❌ Unable to preflight ERC-20 token sweep: ${normalizeErrorMessage(error)}`);
  }
});

bot.action(/^swx:override:(.+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  if (session.step !== 'swx:override') {
    return ctx.answerCbQuery('Session expired. Use /menu.', { show_alert: true });
  }
  if (ctx.match[1] !== 'ack') return;
  setSession(ctx.from.id, { step: 'swx:confirm', swxSimulationOverrideAccepted: true });
  await respond(ctx, '⚠️ Simulation override accepted. Press Confirm Sweep to attempt the live transfer.', {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard([
      [Markup.button.callback('✅ Confirm Sweep', 'swx:go'), Markup.button.callback('❌ Cancel', 'menu:main')],
    ]),
  });
});

bot.action('swx:go', async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  if (session.step !== 'swx:confirm') return ctx.answerCbQuery('Session expired.', { show_alert: true });

  const job = await startOperationJob(ctx, 'erc20-only sweep');
  if (!job) return;

  const data = storage.get(ctx.from.id);
  const sourceWallets = buildErc20OnlySourceWallets(data, session);
  const destAddress = session.swxDest;
  clearSession(ctx.from.id);

  const statusMsg = await ctx.reply(`🪙 Sweeping ERC-20 token from ${sourceWallets.length} wallet(s)...`, { ...cancelKeyboard() });
  let log = '';
  let lastEdit = 0;
  const onProgress = async (line) => {
    log += line + '\n';
    if (Date.now() - lastEdit > 2000) {
      lastEdit = Date.now();
      try {
        await ctx.telegram.editMessageText(
          ctx.chat.id,
          statusMsg.message_id,
          null,
          `🪙 Sweeping ERC-20 token...\n\n${log.slice(-2000)}`,
          { disable_web_page_preview: true, ...cancelKeyboard() }
        );
      } catch {}
    }
  };

  try {
    const results = await sweepERC20({
      networkName: session.swxNetwork,
      contractAddresses: [session.swxTokenAddress],
      wallets: sourceWallets,
      destAddress,
      gasSpeed: session.swxGasSpeed,
      onProgress,
      cancellationToken: job.token,
      dryRun: DRY_RUN_MODE,
      simulationOverrideAccepted: Boolean(session.swxSimulationOverrideAccepted),
      simulationOverrideAllowed: SIMULATION_OVERRIDE_ENABLED,
    });

    const primaryResults = DRY_RUN_MODE
      ? results.filter((r) => r.status === 'dry-run')
      : results.filter((r) => r.status === 'ok');
    const cancelled = isJobCancelled(job);
    const skippedZero = results.filter((r) => r.status === 'skip' && /no token balance/i.test(r.reason || ''));
    const skippedGas = results.filter((r) => r.status === 'skip' && /gas/i.test(r.reason || ''));
    const failed = results.filter((r) => r.status === 'fail');
    const totalSweptUnits = primaryResults.reduce((sum, r) => {
      try {
        return sum + ethers.parseUnits(r.amount || '0', session.swxTokenInfo?.decimals ?? 18);
      } catch {
        return sum;
      }
    }, 0n);
    const totalSwept = ethers.formatUnits(totalSweptUnits, session.swxTokenInfo?.decimals ?? 18);
    const txLines = primaryResults
      .filter((r) => r.url)
      .map((r) => `• Wallet ${r.walletIndex}: ${r.url}`)
      .join('\n') || '• none';
    const successIds = primaryResults.map((r) => r.walletIndex).join(', ') || 'none';
    const noticeLines = primaryResults
      .map((r) => r.notice)
      .filter(Boolean)
      .map((notice) => `• ${notice}`);
    const zeroIds = skippedZero.map((r) => r.walletIndex).join(', ') || 'none';
    const gasIds = skippedGas.map((r) => r.walletIndex).join(', ') || 'none';
    const failIds = failed.map((r) => `Wallet ${r.walletIndex}`).join(', ') || 'none';
    const failureDetails = failed.length ? failed.map(formatTokenSweepFailureLine).join('\n\n') : '• none';
    const failureDebug = DEBUG_TOKEN_TRANSFERS && failed.length
      ? failed.map(formatTokenSweepFailureDebugBlock).join('\n\n')
      : '';
    const report =
      `${DRY_RUN_MODE ? `${DRY_RUN_TEXT}\n\n` : ''}` +
      `${cancelled ? `${OPERATION_CANCELLED_TEXT}\n\n` : ''}` +
      `📊 ERC-20 Token Sweep Report\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `Network: ${NETWORKS[session.swxNetwork]?.name || session.swxNetwork}\n` +
      `Token: ${session.swxTokenInfo?.name || 'unknown'} (${session.swxTokenInfo?.symbol || 'unknown'})\n` +
      `Destination: ${destAddress}\n` +
      `Selected wallet count: ${sourceWallets.length}\n` +
      `Final sweepable wallet count: ${primaryResults.length}\n` +
      `${DRY_RUN_MODE ? 'Planned wallet IDs' : 'Successful wallet IDs'}: ${successIds}\n` +
      `Skipped zero-balance wallet IDs: ${zeroIds}\n` +
      `Skipped no-gas wallet IDs: ${gasIds}\n` +
      `Failed wallet IDs: ${failIds}\n` +
      `${noticeLines.length ? `Status notes:\n${noticeLines.join('\n')}\n` : ''}` +
      `Total tokens swept: ${totalSwept} ${session.swxTokenInfo?.symbol || 'TOKEN'}\n` +
      `Tx links:\n${txLines}\n` +
      `Failure details:\n${failureDetails}\n` +
      `Final status: ${cancelled ? 'cancelled' : (DRY_RUN_MODE ? 'dry run complete' : 'completed')}`;

    await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, null, report, {
      disable_web_page_preview: true,
    });

    if (failureDebug) {
      const debugHeader = '📋 Detailed failure debug:\n';
      const fullDebug = `${debugHeader}${failureDebug}`;
      const CHUNK = 3200;
      for (let i = 0; i < fullDebug.length; i += CHUNK) {
        await ctx.reply(fullDebug.slice(i, i + CHUNK), { disable_web_page_preview: true });
      }
    }
  } catch (error) {
    await ctx.telegram.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      null,
      `❌ Error: ${normalizeErrorMessage(error)}`
    );
  } finally {
    finishJob(job);
  }
});

bot.action(/^sw:n:(.+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const network = ctx.match[1];
  if (!NETWORKS[network]) return;
  setSession(ctx.from.id, { swNetwork: network });
  await respond(ctx, `🧹 *Sweep — ${NETWORKS[network].name}*\n\nSelect tab to sweep:`, {
    parse_mode: 'Markdown', ...kbSweepTab(ctx.from.id),
  });
});

bot.action(/^sw:t:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum = parseInt(ctx.match[1]);
  const count  = (storage.get(ctx.from.id).walletTabs[tabNum] || []).length;
  if (count === 0) return ctx.answerCbQuery('Tab is empty!', { show_alert: true });
  setSession(ctx.from.id, { step: 'sw:selmode', swTab: tabNum, swTabTotal: count, swWalletIndices: null });
  await respond(ctx,
    `🧹 *Tab ${tabNum}* has *${count}* wallets.\n\nHow do you want to select them?`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [
          Markup.button.callback('🔢 First N wallets', 'sw:sel:first'),
          Markup.button.callback('🎯 Pick by wallet ID', 'sw:sel:pick'),
        ],
        [Markup.button.callback('🔙 Cancel', 'menu:main')],
      ]),
    }
  );
});

bot.action('sw:t:main', async (ctx) => {
  await ctx.answerCbQuery();
  const data = storage.get(ctx.from.id);
  if (data.mainWallets.length === 0) {
    return ctx.answerCbQuery('No main wallets imported!', { show_alert: true });
  }
  setSession(ctx.from.id, { swSource: 'main', swWalletIndices: null });
  const rows = [
    [Markup.button.callback('✅ All main wallets', 'sw:mw:all')],
    ...data.mainWallets.map((w, i) => [
      Markup.button.callback(`${i + 1}. ${short(w.address)}`, `sw:mw:${i}`),
    ]),
    [Markup.button.callback('🔙 Cancel', 'menu:main')],
  ];
  await respond(ctx, '🔑 *Sweep from Main Wallets*\n\nSelect which wallets to sweep:', {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard(rows),
  });
});

bot.action('sw:mw:all', async (ctx) => {
  await ctx.answerCbQuery();
  const data = storage.get(ctx.from.id);
  const indices = data.mainWallets.map((_, i) => i);
  setSession(ctx.from.id, { swMwIndices: indices, swCount: indices.length, step: 'sw:mwdest' });
  await respond(ctx, '📬 *Destination Address*\n\nPaste the address to sweep funds to:', { parse_mode: 'Markdown' });
});

bot.action(/^sw:mw:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const idx = parseInt(ctx.match[1]);
  setSession(ctx.from.id, { swMwIndices: [idx], swCount: 1, step: 'sw:mwdest' });
  await respond(ctx, '📬 *Destination Address*\n\nPaste the address to sweep funds to:', { parse_mode: 'Markdown' });
});

bot.action('sw:sel:first', async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  if (session.step !== 'sw:selmode') return ctx.answerCbQuery('Session expired. Use /menu.', { show_alert: true });
  setSession(ctx.from.id, { step: 'sw:count' });
  await respond(ctx,
    `🔢 *How many wallets to sweep?*\n\nWill sweep the first N wallets in Tab ${session.swTab}.\n\nEnter a number (1–${session.swTabTotal}):`,
    { parse_mode: 'Markdown' }
  );
});

bot.action('sw:sel:pick', async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  if (session.step !== 'sw:selmode') return ctx.answerCbQuery('Session expired. Use /menu.', { show_alert: true });
  setSession(ctx.from.id, { step: 'sw:walletids' });
  await respond(ctx,
    `🎯 *Pick wallet IDs*\n\nWallets are numbered 1–${session.swTabTotal} in Tab ${session.swTab}.\n\nType the IDs you want (comma-separated, ranges ok):\n\n_Examples:_ \`1,3,5\` or \`1-10\` or \`1,5-8,12\``,
    { parse_mode: 'Markdown' }
  );
});

bot.action(/^sw:mode:(.+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const mode    = ctx.match[1]; // nat | erc | nft | all
  const session = getSession(ctx.from.id);
  const isMain  = session.swSource === 'main';
  setSession(ctx.from.id, { swMode: mode, swErc20Contracts: [], swNftContracts: [] });

  if (mode === 'nat') {
    // Main wallet sweep: skip health check, go straight to gas speed
    if (isMain) await showSweepGasSpeed(ctx);
    else await runSweepHealthCheck(ctx);
  } else if (mode === 'erc' || mode === 'all') {
    setSession(ctx.from.id, { step: 'sw:erc20' });
    await respond(ctx, '🪙 Paste ERC-20 contract addresses to sweep (one per line or comma-separated):', { parse_mode: 'Markdown' });
  } else if (mode === 'nft' || mode === 'nftonly') {
    setSession(ctx.from.id, { step: 'sw:nftaddr' });
    await respond(ctx, '🖼 Paste NFT contract address(es) to sweep (one per line or comma-separated):', { parse_mode: 'Markdown' });
  }
});

async function showSweepGasSpeed(ctx) {
  await respond(ctx, '⛽ *Sweep Gas Speed:*', {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard([
      [Markup.button.callback('🐌 Slow', 'sw:gas:slow'), Markup.button.callback('⚡ Fast', 'sw:gas:fast'), Markup.button.callback('🚀 Turbo', 'sw:gas:turbo')],
      [Markup.button.callback('🔙 Cancel', 'menu:main')],
    ]),
  });
}

async function runSweepHealthCheck(ctx) {
  const session = getSession(ctx.from.id);
  const data    = storage.get(ctx.from.id);
  const allTabWallets = data.walletTabs[session.swTab] || [];
  const tabWallets = session.swWalletIndices
    ? session.swWalletIndices.map(idx => allTabWallets[idx - 1]).filter(Boolean)
    : allTabWallets.slice(0, session.swCount);
  const wallets = tabWallets.map((w, i) => ({ walletIndex: session.swWalletIndices ? session.swWalletIndices[i] : i + 1, address: w.address }));

  const job = await startOperationJob(ctx, 'sweep health check');
  if (!job) return;

  const msg = await ctx.reply('⏳ Checking gas health...', { ...cancelKeyboard() });
  try {
    const { sufficient, insufficient, neededWei, network } = await checkGasHealth(
      session.swNetwork, wallets, 'fast', job.token
    );
    if (isJobCancelled(job)) {
      const completed = sufficient.length + insufficient.length;
      await ctx.telegram.editMessageText(
        ctx.chat.id, msg.message_id, null,
        buildCancellationCountSummary({ completed, skipped: Math.max(0, wallets.length - completed), failed: 0 })
      );
      clearSession(ctx.from.id);
      return;
    }
    setSession(ctx.from.id, { swInsufficient: insufficient, swSufficient: sufficient, step: 'sw:dst' });

    let text = `🏥 *Gas Health Check*\n\n✅ ${sufficient.length} wallets ready\n`;
    if (insufficient.length > 0) {
      text += `⚠️ ${insufficient.length} wallets need gas (need ~${ethers.formatUnits(neededWei, network.decimals ?? 18)} ${getNativeTokenLabel(session.swNetwork)} each)\n\n`;
      text += `Top up first?`;
      await ctx.telegram.editMessageText(ctx.chat.id, msg.message_id, null, text, {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('⛽ Yes, Top Up First', 'sw:topup'), Markup.button.callback('⏭ Skip, Proceed', 'sw:skiptr')],
          [Markup.button.callback('🔙 Cancel', 'menu:main')],
        ]),
      });
    } else {
      await ctx.telegram.editMessageText(ctx.chat.id, msg.message_id, null, text + '\nAll wallets have enough gas!', { parse_mode: 'Markdown' });
      await showSweepDestination(ctx);
    }
  } catch (e) {
    ctx.telegram.editMessageText(ctx.chat.id, msg.message_id, null, `❌ ${e.message}`);
  } finally {
    finishJob(job);
  }
}

bot.action('sw:topup', async (ctx) => {
  await ctx.answerCbQuery();
  const data = storage.get(ctx.from.id);
  const rows = data.mainWallets.map((w, i) => [
    Markup.button.callback(`${i + 1}. ${short(w.address)}`, `sw:tu:${i}`),
  ]);
  rows.push([Markup.button.callback('🔙 Cancel', 'menu:main')]);
  await respond(ctx, '⛽ *Top-Up Gas*\n\nWhich main wallet to fund from?', {
    parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows),
  });
});

bot.action(/^sw:tu:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  setSession(ctx.from.id, { swTopupSrc: parseInt(ctx.match[1]) });
  await respond(ctx, '⛽ *Gas Speed for Top-Up:*', {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard([
      [Markup.button.callback('🐌 Slow', 'sw:tugas:slow'), Markup.button.callback('⚡ Fast', 'sw:tugas:fast'), Markup.button.callback('🚀 Turbo', 'sw:tugas:turbo')],
      [Markup.button.callback('🔙 Cancel', 'menu:main')],
    ]),
  });
});

bot.action(/^sw:tugas:(slow|fast|turbo)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const gasSpeed = ctx.match[1];
  const session  = getSession(ctx.from.id);
  const data     = storage.get(ctx.from.id);
  const srcWallet = data.mainWallets[session.swTopupSrc];
  const allSwTopupWallets = data.walletTabs[session.swTab] || [];
  const tabWallets = session.swWalletIndices
    ? session.swWalletIndices.map(idx => allSwTopupWallets[idx - 1]).filter(Boolean)
    : allSwTopupWallets.slice(0, session.swCount);

  const job = await startOperationJob(ctx, 'sweep gas top-up');
  if (!job) return;

  const msg = await ctx.reply(
    `⛽ Topping up ${session.swInsufficient?.length || 0} wallets...`,
    { ...cancelKeyboard() }
  );
  let log = '';
  try {
    const results = await topUpGas({
      networkName: session.swNetwork,
      sourcePrivateKey: srcWallet.privateKey,
      wallets: session.swInsufficient || [],
      gasSpeed,
      onProgress: async (line) => {
        log += line + '\n';
        try { await ctx.telegram.editMessageText(ctx.chat.id, msg.message_id, null, `⛽ Topping up...\n\n${log.slice(-2000)}`, { parse_mode: 'Markdown', disable_web_page_preview: true, ...cancelKeyboard() }); } catch {}
      },
      cancellationToken: job.token,
    });
    if (isJobCancelled(job)) {
      await ctx.telegram.editMessageText(
        ctx.chat.id, msg.message_id, null,
        `${buildCancellationSummary(results)}\n\n${log.slice(-1500)}`,
        { parse_mode: 'Markdown', disable_web_page_preview: true }
      );
      clearSession(ctx.from.id);
      return;
    }
    const ok = results.filter(r => r.status === 'ok').length;
    await ctx.telegram.editMessageText(ctx.chat.id, msg.message_id, null,
      `✅ *Top-Up Complete*\n\n${ok}/${results.length} wallets topped up.\n\n${log.slice(-1500)}`,
      { parse_mode: 'Markdown', disable_web_page_preview: true }
    );
    await showSweepDestination(ctx);
  } catch (e) {
    ctx.telegram.editMessageText(ctx.chat.id, msg.message_id, null, `❌ ${e.message}`);
  } finally {
    finishJob(job);
  }
});

bot.action('sw:skiptr', async (ctx) => {
  await ctx.answerCbQuery();
  await showSweepDestination(ctx);
});

async function showSweepDestination(ctx) {
  const data = storage.get(ctx.from.id);
  const rows = data.mainWallets.map((w, i) => [
    Markup.button.callback(`${i + 1}. ${short(w.address)}`, `sw:dst:${i}`),
  ]);
  rows.push([Markup.button.callback('📝 Enter Address', 'sw:dst:custom')]);
  rows.push([Markup.button.callback('🔙 Cancel', 'menu:main')]);
  await respond(ctx, '🔑 *Select destination wallet:*', {
    parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows),
  });
}

// Contract warning: proceed or go back
bot.action('sw:cw:proceed', async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  if (session.swContractWarnNext === 'swgas') {
    setSession(ctx.from.id, { step: 'sw:gas', swContractWarnNext: null });
    await showSweepGasSpeed(ctx);
  } else {
    // swmode — main wallet sweep, show mode selection
    setSession(ctx.from.id, { swContractWarnNext: null });
    await respond(ctx, '🧹 *What to sweep?*', {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('🔷 Native Only',     'sw:mode:nat')],
        [Markup.button.callback('🪙 Native + ERC-20', 'sw:mode:erc')],
        [Markup.button.callback('🖼 NFTs Only',       'sw:mode:nftonly')],
        [Markup.button.callback('🖼 Native + NFTs',   'sw:mode:nft')],
        [Markup.button.callback('🌐 Everything',      'sw:mode:all')],
        [Markup.button.callback('🔙 Cancel',          'menu:main')],
      ]),
    });
  }
});

bot.action('sw:cw:back', async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  const step = session.swContractWarnNext === 'swgas' ? 'sw:customdest' : 'sw:mwdest';
  setSession(ctx.from.id, { swDest: null, swContractWarnNext: null, step });
  await respond(ctx, '📬 *Destination Address*\n\nPaste the address to sweep funds to:', { parse_mode: 'Markdown' });
});

bot.action('sw:dst:custom', async (ctx) => {
  await ctx.answerCbQuery();
  setSession(ctx.from.id, { step: 'sw:customdest' });
  await respond(ctx, '📬 *Destination Address*\n\nPaste the address to sweep funds to:', { parse_mode: 'Markdown' });
});

bot.action(/^sw:dst:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  setSession(ctx.from.id, { swDstIdx: parseInt(ctx.match[1]), step: 'sw:gas' });
  await respond(ctx, '⛽ *Sweep Gas Speed:*', {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard([
      [Markup.button.callback('🐌 Slow', 'sw:gas:slow'), Markup.button.callback('⚡ Fast', 'sw:gas:fast'), Markup.button.callback('🚀 Turbo', 'sw:gas:turbo')],
      [Markup.button.callback('🔙 Cancel', 'menu:main')],
    ]),
  });
});

bot.action(/^sw:gas:(slow|fast|turbo)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const gasSpeed  = ctx.match[1];
  const session   = getSession(ctx.from.id);
  const data      = storage.get(ctx.from.id);
  const isMain    = session.swSource === 'main';
  const dst       = session.swDest || data.mainWallets[session.swDstIdx]?.address;
  const fromLabel = isMain
    ? `Main wallets (${session.swCount})`
    : `Tab ${session.swTab} (${session.swCount} wallets)`;
  const gasLabel  = { slow: '🐌 Slow', fast: '⚡ Fast', turbo: '🚀 Turbo' }[gasSpeed];
  const modeLabel = { nat: 'Native only', erc: 'Native + ERC-20', nftonly: 'NFTs only', nft: 'Native + NFTs', all: 'Everything' }[session.swMode];
  const runModeLabel = DRY_RUN_MODE ? 'DRY RUN' : 'LIVE';

  setSession(ctx.from.id, { step: 'sw:confirm', swGasSpeed: gasSpeed });
  await respond(ctx,
    `📋 *Sweep Summary*\n\n` +
    `*Mode:* ${runModeLabel}\n` +
    `*Network:* ${NETWORKS[session.swNetwork]?.name}\n` +
    `*From:* ${fromLabel}\n` +
    `*Sweep:* ${modeLabel}\n` +
    `*To:* \`${dst}\`\n` +
    `*Gas:* ${gasLabel}\n\nConfirm sweep?`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('✅ Confirm Sweep', 'sw:go'), Markup.button.callback('❌ Cancel', 'menu:main')],
      ]),
    }
  );
});

bot.action('sw:go', async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  if (session.step !== 'sw:confirm') return ctx.answerCbQuery('Session expired.', { show_alert: true });

  const job = await startOperationJob(ctx, 'sweep');
  if (!job) return;

  const data       = storage.get(ctx.from.id);
  const isMain  = session.swSource === 'main';
  // destAddress: main sweep → typed swDest; tab sweep → selected main wallet OR typed swDest
  const destAddress = session.swDest || data.mainWallets[session.swDstIdx]?.address;

  let wallets;
  if (isMain) {
    wallets = (session.swMwIndices || []).map((idx, i) => {
      const w = data.mainWallets[idx];
      return { walletIndex: i + 1, address: w.address, privateKey: w.privateKey };
    }).filter(w => w.address);
  } else {
    const allSwWallets = data.walletTabs[session.swTab] || [];
    const tabWallets   = session.swWalletIndices
      ? session.swWalletIndices.map(idx => allSwWallets[idx - 1]).filter(Boolean)
      : allSwWallets.slice(0, session.swCount);
    wallets = tabWallets.map((w, i) => ({ walletIndex: session.swWalletIndices ? session.swWalletIndices[i] : i + 1, address: w.address, privateKey: w.privateKey }));
  }
  clearSession(ctx.from.id);

  const statusMsg = await ctx.reply(`🧹 Sweeping ${wallets.length} wallets...`, { ...cancelKeyboard() });
  let log = '';
  let lastEdit = 0;
  const onProgress = async (line) => {
    log += line + '\n';
    if (Date.now() - lastEdit > 2000) {
      lastEdit = Date.now();
      try { await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, null, `🧹 Sweeping...\n\n${log.slice(-1500)}`, { disable_web_page_preview: true, ...cancelKeyboard() }); } catch {}
    }
  };

  try {
    const allResults = [];
    if (['nat', 'erc', 'nft', 'all'].includes(session.swMode)) { // nftonly excluded — no native sweep
      const r = await sweepNative({ networkName: session.swNetwork, wallets, destAddress, gasSpeed: session.swGasSpeed, onProgress, cancellationToken: job.token, dryRun: DRY_RUN_MODE });
      allResults.push(...r);
    }
    if (isJobCancelled(job) && ['erc', 'all'].includes(session.swMode) && session.swErc20Contracts?.length) {
      pushNotAttempted(allResults, wallets, OPERATION_CANCELLED_TEXT, { symbol: 'ERC-20' });
    }
    if (!isJobCancelled(job) && ['erc', 'all'].includes(session.swMode) && session.swErc20Contracts?.length) {
      const r = await sweepERC20({ networkName: session.swNetwork, contractAddresses: session.swErc20Contracts, wallets, destAddress, gasSpeed: session.swGasSpeed, onProgress, cancellationToken: job.token, dryRun: DRY_RUN_MODE });
      allResults.push(...r);
    }
    if (isJobCancelled(job) && ['nft', 'nftonly', 'all'].includes(session.swMode) && session.swNftContracts?.length) {
      pushNotAttempted(allResults, wallets, OPERATION_CANCELLED_TEXT, { collection: 'NFT' });
    }
    if (!isJobCancelled(job) && ['nft', 'nftonly', 'all'].includes(session.swMode) && session.swNftContracts?.length) {
      const r = await sweepNFTs({ networkName: session.swNetwork, contractAddresses: session.swNftContracts, wallets, destAddress, gasSpeed: session.swGasSpeed, onProgress, cancellationToken: job.token, dryRun: DRY_RUN_MODE });
      allResults.push(...r);
    }

    const ok   = allResults.filter(r => r.status === 'ok').length;
    const fail = allResults.filter(r => r.status === 'fail').length;
    const skip = allResults.filter(r => r.status === 'skip').length;
    const dryRun = allResults.some((r) => r.status === 'dry-run');

    const networkName = NETWORKS[session.swNetwork]?.name || session.swNetwork || 'Unknown';
    const burnWarningBlock = buildBurnRiskWarningBlock(allResults);

    const summary =
      `${isJobCancelled(job) ? buildCancellationSummary(allResults) + '\n\n' : ''}` +
      `${dryRun ? `🧪 ${DRY_RUN_TEXT}\n\n` : ''}` +
      `📊 Sweep Report\n━━━━━━━━━━━━━━━\nNetwork: ${networkName}\n\n` +
      `${dryRun ? `🧪 ${allResults.filter((r) => r.status === 'dry-run').length} planned\n` : `✅ ${ok} transferred\n`}` +
      `⏭ ${skip} skipped\n` +
      `❌ ${fail} failed${burnWarningBlock}\n\n` +
      `${dryRun ? buildDryRunOutcomeReport(allResults, { maxDetailLines: 40 }) : buildWalletOutcomeReport(allResults, { includeSkipped: true, detailStyle: 'walletTokens', maxDetailLines: 40 })}\n` +
      `\nCompleted ${new Date().toUTCString()}`;

    await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, null, summary,
      { disable_web_page_preview: true }
    );

    if (log.trim()) {
      // Split log into ≤3500-char chunks to stay under Telegram's 4096-char limit
      const CHUNK = 3500;
      const full  = log.trim();
      for (let i = 0; i < full.length; i += CHUNK) {
        await ctx.reply(`📋 Log:\n${full.slice(i, i + CHUNK)}`, { disable_web_page_preview: true });
      }
    }
  } catch (e) {
    console.error('[sw:go ERROR]', e);
    try {
      await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, null, `❌ Error: ${normalizeErrorMessage(e)}`);
    } catch (e2) {
      console.error('[sw:go ERROR edit failed]', e2.message);
      await ctx.reply(`❌ Error: ${normalizeErrorMessage(e)}`);
    }
  } finally {
    finishJob(job);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// HEALTH CHECK
// ─────────────────────────────────────────────────────────────────────────────

bot.action('menu:health', async (ctx) => {
  await ctx.answerCbQuery();
  clearSession(ctx.from.id);
  await respond(ctx, '🏥 *Health Check*\n\nSelect network:', {
    parse_mode: 'Markdown', ...kbNetworks('hc:n:'),
  });
});

bot.action(/^hc:n:(.+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const network = ctx.match[1];
  setSession(ctx.from.id, { hcNetwork: network });
  const data = storage.get(ctx.from.id);
  const rows = [];
  for (let i = 1; i <= TOTAL_TABS; i += 2) {
    const row = [];
    for (let j = i; j <= Math.min(i + 1, TOTAL_TABS); j++) {
      const count = (data.walletTabs[j] || []).length;
      row.push(Markup.button.callback(`Tab ${j} (${count})`, `hc:t:${j}`));
    }
    rows.push(row);
  }
  rows.push([Markup.button.callback('🔙 Cancel', 'menu:main')]);
  await respond(ctx, `🏥 Select tab to check:`, { ...Markup.inlineKeyboard(rows) });
});

bot.action(/^hc:t:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum = parseInt(ctx.match[1]);
  const count  = (storage.get(ctx.from.id).walletTabs[tabNum] || []).length;
  if (count === 0) return ctx.answerCbQuery('Tab is empty!', { show_alert: true });
  setSession(ctx.from.id, { step: 'hc:count', hcTab: tabNum, hcTabTotal: count });
  await respond(ctx, `🏥 Tab ${tabNum} has *${count}* wallets.\n\nHow many to check? (1–${count}):`, { parse_mode: 'Markdown' });
});

// ─────────────────────────────────────────────────────────────────────────────
// GAS TOP-UP (standalone)
// ─────────────────────────────────────────────────────────────────────────────

bot.action('menu:topup', async (ctx) => {
  await ctx.answerCbQuery();
  clearSession(ctx.from.id);
  await respond(ctx, '⛽ *Gas Top-Up*\n\nSelect network:', {
    parse_mode: 'Markdown', ...kbNetworks('tu:n:'),
  });
});

bot.action(/^tu:n:(.+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const network = ctx.match[1];
  setSession(ctx.from.id, { tuNetwork: network });
  const data = storage.get(ctx.from.id);
  const rows = [];
  for (let i = 1; i <= TOTAL_TABS; i += 2) {
    const row = [];
    for (let j = i; j <= Math.min(i + 1, TOTAL_TABS); j++) {
      const count = (data.walletTabs[j] || []).length;
      row.push(Markup.button.callback(`Tab ${j} (${count})`, `tu:t:${j}`));
    }
    rows.push(row);
  }
  rows.push([Markup.button.callback('🔙 Cancel', 'menu:main')]);
  await respond(ctx, `⛽ Select tab:`, { ...Markup.inlineKeyboard(rows) });
});

bot.action(/^tu:t:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum = parseInt(ctx.match[1]);
  const count  = (storage.get(ctx.from.id).walletTabs[tabNum] || []).length;
  if (count === 0) return ctx.answerCbQuery('Tab is empty!', { show_alert: true });
  setSession(ctx.from.id, { step: 'tu:count', tuTab: tabNum, tuTabTotal: count });
  await respond(ctx, `⛽ Tab ${tabNum} has *${count}* wallets.\n\nHow many to check? (1–${count}):`, { parse_mode: 'Markdown' });
});

bot.action(/^tu:src:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  setSession(ctx.from.id, { tuSrcIdx: parseInt(ctx.match[1]), step: 'tu:gas' });
  await respond(ctx, '⛽ *Gas speed for top-up:*', {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard([
      [Markup.button.callback('🐌 Slow', 'tu:gas:slow'), Markup.button.callback('⚡ Fast', 'tu:gas:fast'), Markup.button.callback('🚀 Turbo', 'tu:gas:turbo')],
      [Markup.button.callback('🔙 Cancel', 'menu:main')],
    ]),
  });
});

bot.action(/^tu:gas:(slow|fast|turbo)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const gasSpeed = ctx.match[1];
  const session  = getSession(ctx.from.id);
  const data     = storage.get(ctx.from.id);
  const src      = data.mainWallets[session.tuSrcIdx];

  setSession(ctx.from.id, { step: 'tu:confirm', tuGasSpeed: gasSpeed });
  await respond(ctx,
    `📋 *Top-Up Summary*\n\n*From:* \`${short(src.address)}\`\n*Wallets:* ${session.tuInsufficient?.length || 0} need gas\n*Speed:* ${{ slow:'🐌', fast:'⚡', turbo:'🚀' }[gasSpeed]}\n\nConfirm?`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('✅ Top Up', 'tu:go'), Markup.button.callback('❌ Cancel', 'menu:main')],
      ]),
    }
  );
});

bot.action('tu:go', async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  const job = await startOperationJob(ctx, 'gas top-up');
  if (!job) return;
  const data    = storage.get(ctx.from.id);
  const src     = data.mainWallets[session.tuSrcIdx];
  clearSession(ctx.from.id);

  const msg = await ctx.reply(
    `⛽ Topping up ${session.tuInsufficient?.length || 0} wallets...`,
    { ...cancelKeyboard() }
  );
  let log = '';
  try {
    const results = await topUpGas({
      networkName: session.tuNetwork,
      sourcePrivateKey: src.privateKey,
      wallets: session.tuInsufficient || [],
      gasSpeed: session.tuGasSpeed,
      onProgress: async (line) => {
        log += line + '\n';
        try { await ctx.telegram.editMessageText(ctx.chat.id, msg.message_id, null, `⛽ Topping up...\n\n${log.slice(-2000)}`, { parse_mode: 'Markdown', disable_web_page_preview: true, ...cancelKeyboard() }); } catch {}
      },
      cancellationToken: job.token,
      dryRun: DRY_RUN_MODE,
    });
    if (isJobCancelled(job)) {
      await ctx.telegram.editMessageText(
        ctx.chat.id, msg.message_id, null,
        `${buildCancellationSummary(results)}\n\n${log.slice(-1500)}`,
        { parse_mode: 'Markdown', disable_web_page_preview: true }
      );
      return;
    }
    const ok = results.filter(r => r.status === 'ok').length;
    const dryRun = results.some((r) => r.status === 'dry-run');
    await ctx.telegram.editMessageText(ctx.chat.id, msg.message_id, null,
      `${dryRun ? `🧪 ${DRY_RUN_TEXT}\n\n` : ''}` +
      `📊 *Top-Up Report*\n\n${dryRun ? `🧪 ${results.filter((r) => r.status === 'dry-run').length}/${results.length} wallets planned\n` : `✅ ${ok}/${results.length} wallets topped up\n\n`}${dryRun ? buildDryRunOutcomeReport(results, { maxDetailLines: 40 }) : log.slice(-1500)}`,
      { parse_mode: 'Markdown', disable_web_page_preview: true }
    );
  } catch (e) {
    ctx.telegram.editMessageText(ctx.chat.id, msg.message_id, null, `❌ ${e.message}`);
  } finally {
    finishJob(job);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// AUTO DISPERSE
// ─────────────────────────────────────────────────────────────────────────────

bot.action('menu:auto', async (ctx) => {
  await ctx.answerCbQuery();
  clearSession(ctx.from.id);
  const jobs = autoDisperse.getJobs(ctx.from.id);
  let text   = `🤖 *Auto Disperse*\n\n`;

  if (jobs.length === 0) {
    text += '_No jobs yet._\n\n';
  } else {
    text += jobs.map((j, i) => {
      const modeLabel = { once: '⏰ One-time', interval: '🔁 Recurring', watch: '👁 Watch & Sweep' }[j.mode];
      const nextLabel = j.nextRun ? new Date(j.nextRun).toUTCString() : '-';
      return `${i + 1}. ${modeLabel}\nNetwork: ${j.network} | Tab ${j.srcTab}\nNext: ${nextLabel}\nStatus: ${j.active ? '✅ Active' : '⏸ Paused'}`;
    }).join('\n\n');
  }

  const delBtns = jobs.map((j, i) => Markup.button.callback(`🗑️ Delete #${i + 1}`, `auto:del:${j.id}`));
  const rows = [[Markup.button.callback('➕ New Job', 'auto:new')]];
  for (let i = 0; i < delBtns.length; i += 3) rows.push(delBtns.slice(i, i + 3));
  rows.push([Markup.button.callback('🔙 Back', 'menu:main')]);

  await respond(ctx, text, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) });
});

bot.action(/^auto:del:(.+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  autoDisperse.deleteJob(ctx.from.id, ctx.match[1]);
  ctx.answerCbQuery('Job deleted.', { show_alert: true });
  // Refresh the list
  const jobs = autoDisperse.getJobs(ctx.from.id);
  await respond(ctx, `🤖 *Auto Disperse*\n\n${jobs.length === 0 ? '_No jobs._' : `${jobs.length} job(s) active.`}`, {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard([
      [Markup.button.callback('➕ New Job', 'auto:new'), Markup.button.callback('🔙 Back', 'menu:main')],
    ]),
  });
});

bot.action('auto:new', async (ctx) => {
  await ctx.answerCbQuery();
  clearSession(ctx.from.id);
  await respond(ctx,
    `🤖 *New Auto Job*\n\nSelect trigger mode:\n\n` +
    `⏰ *One-time* — runs once at a set date/time\n` +
    `🔁 *Recurring* — runs every X hours\n` +
    `👁 *Watch & Sweep* — monitors wallets, auto-sweeps when balance detected`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('⏰ One-time',     'auto:m:once')],
        [Markup.button.callback('🔁 Recurring',    'auto:m:interval')],
        [Markup.button.callback('👁 Watch & Sweep','auto:m:watch')],
        [Markup.button.callback('🔙 Cancel',       'menu:auto')],
      ]),
    }
  );
});

bot.action(/^auto:m:(once|interval|watch)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const mode = ctx.match[1];
  setSession(ctx.from.id, { autoMode: mode });
  await respond(ctx, `🌐 *Select network:*`, { parse_mode: 'Markdown', ...kbNetworks('auto:n:') });
});

bot.action(/^auto:n:(.+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const network = ctx.match[1];
  if (!NETWORKS[network]) return;
  setSession(ctx.from.id, { autoNetwork: network });
  const data = storage.get(ctx.from.id);
  const rows = [];
  for (let i = 1; i <= TOTAL_TABS; i += 2) {
    const row = [];
    for (let j = i; j <= Math.min(i + 1, TOTAL_TABS); j++) {
      const count = (data.walletTabs[j] || []).length;
      row.push(Markup.button.callback(`Tab ${j} (${count})`, `auto:t:${j}`));
    }
    rows.push(row);
  }
  rows.push([Markup.button.callback('🔙 Cancel', 'menu:auto')]);
  await respond(ctx, `📁 Select source tab:`, { ...Markup.inlineKeyboard(rows) });
});

bot.action(/^auto:t:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum = parseInt(ctx.match[1]);
  const count  = (storage.get(ctx.from.id).walletTabs[tabNum] || []).length;
  if (count === 0) return ctx.answerCbQuery('Tab is empty!', { show_alert: true });
  setSession(ctx.from.id, { step: 'auto:wcount', autoTab: tabNum, autoTabTotal: count });
  await respond(ctx, `Tab ${tabNum} has *${count}* wallets.\n\nHow many wallets? (1–${count}):`, { parse_mode: 'Markdown' });
});

bot.action(/^auto:dst:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  setSession(ctx.from.id, { autoDstIdx: parseInt(ctx.match[1]) });
  await respond(ctx, '⛽ *Gas speed:*', {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard([
      [Markup.button.callback('🐌 Slow', 'auto:gas:slow'), Markup.button.callback('⚡ Fast', 'auto:gas:fast'), Markup.button.callback('🚀 Turbo', 'auto:gas:turbo')],
    ]),
  });
});

bot.action(/^auto:gas:(slow|fast|turbo)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const gasSpeed = ctx.match[1];
  const session  = getSession(ctx.from.id);
  setSession(ctx.from.id, { autoGasSpeed: gasSpeed });

  if (session.autoMode === 'once') {
    setSession(ctx.from.id, { step: 'auto:datetime' });
    ctx.reply('⏰ Enter date and time to run (UTC):\n\nFormat: `YYYY-MM-DD HH:MM`\nExample: `2025-06-15 14:30`', { parse_mode: 'Markdown' });
  } else if (session.autoMode === 'interval') {
    setSession(ctx.from.id, { step: 'auto:interval' });
    ctx.reply('🔁 Run every how many hours? (e.g. `24` for daily, `6` for every 6 hours):');
  } else {
    setSession(ctx.from.id, { step: 'auto:threshold' });
    ctx.reply(`👁 Minimum balance to trigger sweep (in ${getNativeTokenLabel(session.autoNetwork)}):\n\nExample: \`0.01\` — sweeps any wallet with more than 0.01`, { parse_mode: 'Markdown' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// AUTO DISPERSE — token type & destination helpers
// ─────────────────────────────────────────────────────────────────────────────

async function showAutoDstSelection(ctx) {
  const data = storage.get(ctx.from.id);
  if (data.mainWallets.length === 0) {
    return ctx.reply('❌ No main wallets imported. Add one via Main Wallets first.', Markup.inlineKeyboard([[Markup.button.callback('🏠 Menu', 'menu:main')]]));
  }
  const rows = data.mainWallets.map((w, i) => [
    Markup.button.callback(`${i + 1}. ${short(w.address)}`, `auto:dst:${i}`),
  ]);
  rows.push([Markup.button.callback('🔙 Cancel', 'menu:auto')]);
  await ctx.reply('🔑 *Select destination main wallet:*', {
    parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows),
  });
}

bot.action('auto:tok:nat', async (ctx) => {
  await ctx.answerCbQuery();
  setSession(ctx.from.id, { autoTokenType: 'native', step: 'auto:amt' });
  const net = getSession(ctx.from.id).autoNetwork;
  await respond(ctx, `💰 Amount per wallet in *${getNativeTokenLabel(net)}* (e.g. \`0.01\`):`, { parse_mode: 'Markdown' });
});

bot.action('auto:tok:erc', async (ctx) => {
  await ctx.answerCbQuery();
  setSession(ctx.from.id, { autoTokenType: 'erc20', step: 'auto:erctok' });
  await respond(ctx, '🪙 Paste the ERC-20 contract address:');
});

// ─────────────────────────────────────────────────────────────────────────────
// LAUNCH
// ─────────────────────────────────────────────────────────────────────────────

﻿// =============================================================================
// SOLANA WALLET SYSTEM
// =============================================================================

function kbSolTabs(userId) {
  const data = storage.get(userId);
  const rows = [];
  for (let i = 1; i <= SOL_TOTAL_TABS; i += 2) {
    const row = [];
    for (let j = i; j <= Math.min(i + 1, SOL_TOTAL_TABS); j++) {
      const count = ((data.solanaWalletTabs || {})[j] || []).length;
      row.push(Markup.button.callback(`SOL Tab ${j} (${count})`, `sol:v:${j}:0`));
    }
    rows.push(row);
  }
  rows.push([Markup.button.callback('🔙 Back', 'menu:sol')]);
  return Markup.inlineKeyboard(rows);
}

function kbSolTabActions(tabNum, page, total) {
  const totalPages = Math.max(1, Math.ceil(total / SOL_PAGE_SIZE));
  const p = Math.min(page, totalPages - 1);
  const rows = [];
  const nav = [];
  if (p > 0) nav.push(Markup.button.callback('⬅️ Prev', `sol:v:${tabNum}:${p - 1}`));
  if (p < totalPages - 1) nav.push(Markup.button.callback('Next ➡️', `sol:v:${tabNum}:${p + 1}`));
  if (nav.length) rows.push(nav);
  rows.push([
    Markup.button.callback('➕ Generate', `sol:g:${tabNum}`),
    Markup.button.callback('📥 Import',   `sol:i:${tabNum}`),
    Markup.button.callback('📤 Export',   `sol:x:${tabNum}`),
    Markup.button.callback('🗑️ Clear',    `sol:cl:${tabNum}`),
  ]);
  rows.push([Markup.button.callback('📋 Addresses Only', `sol:xa:${tabNum}`)]);
  rows.push([Markup.button.callback('🔙 Back', 'sol:tabs')]);
  return Markup.inlineKeyboard(rows);
}

function parseSolanaCsvWallets(csvText) {
  const rows = parseCsv(csvText, { bom: true, skip_empty_lines: true, trim: true, relax_column_count: true });
  if (!rows.length) return { wallets: [], invalid: 0 };
  const first = rows[0].map((v) => String(v || '').toLowerCase().replace(/\s+/g, ''));
  const hasHeader = first.includes('address') && (first.includes('privatekey') || first.includes('privkey'));
  const addrIdx = hasHeader ? first.indexOf('address') : null;
  const pkIdx = hasHeader ? (first.includes('privatekey') ? first.indexOf('privatekey') : first.indexOf('privkey')) : null;
  const dataRows = hasHeader ? rows.slice(1) : rows;
  const wallets = [];
  let invalid = 0;
  for (const row of dataRows) {
    const address = hasHeader ? row[addrIdx]?.trim() : (row.length >= 3 ? row[1]?.trim() : row[0]?.trim());
    const privateKey = hasHeader ? row[pkIdx]?.trim() : (row.length >= 3 ? row[2]?.trim() : row[1]?.trim());
    if (!address || !privateKey || !isValidSolanaAddress(address) || !isValidSolanaPrivateKey(privateKey)) {
      invalid++;
      continue;
    }
    try {
      const wallet = solanaWalletFromPrivateKey(privateKey);
      if (wallet.address !== address) { invalid++; continue; }
      wallets.push(wallet);
    } catch { invalid++; }
  }
  return { wallets, invalid };
}

// ── Solana Main Menu ──────────────────────────────────────────────────────────

bot.action('menu:sol', async (ctx) => {
  await ctx.answerCbQuery();
  clearSession(ctx.from.id);
  const data = storage.get(ctx.from.id);
  const totalWallets = Object.values(data.solanaWalletTabs || {}).reduce((s, t) => s + t.length, 0);
  const mainCount = (data.solanaMainWallets || []).length;
  await respond(ctx,
    `🟣 *Solana*\n\nWallet tabs: *${totalWallets}* wallets across tabs\nMain wallets: *${mainCount}/${SOL_MAIN_MAX}*`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [
          Markup.button.callback('📁 Wallet Tabs',   'sol:tabs'),
          Markup.button.callback('🔑 Main Wallets',  'sol:mw'),
        ],
        [
          Markup.button.callback('🚀 Disperse SOL',  'sol:dis'),
        ],
        [Markup.button.callback('🔙 Back', 'menu:main')],
      ]),
    }
  );
});

// ── Solana Tabs ───────────────────────────────────────────────────────────────

bot.action('sol:tabs', async (ctx) => {
  await ctx.answerCbQuery();
  await respond(ctx, '📁 *Solana Wallet Tabs*\n\nSelect a tab to manage:', {
    parse_mode: 'Markdown',
    ...kbSolTabs(ctx.from.id),
  });
});

bot.action(/^sol:v:(\d+):(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum = parseInt(ctx.match[1]);
  const page   = parseInt(ctx.match[2]);
  const data   = storage.get(ctx.from.id);
  const wallets = (data.solanaWalletTabs || {})[tabNum] || [];
  const total   = wallets.length;
  const totalPages = Math.max(1, Math.ceil(total / SOL_PAGE_SIZE));
  const p = Math.min(page, totalPages - 1);
  const slice = wallets.slice(p * SOL_PAGE_SIZE, p * SOL_PAGE_SIZE + SOL_PAGE_SIZE);
  let text = `📁 *SOL Tab ${tabNum}* — ${total}/${SOL_TAB_MAX} wallets\n\n`;
  if (total === 0) {
    text += '_No wallets yet. Tap ➕ Generate to add some._';
  } else {
    text += slice.map((w, i) => `\`${p * SOL_PAGE_SIZE + i + 1}. ${w.address}\``).join('\n');
    text += `\n\n_Page ${p + 1} of ${totalPages}_`;
  }
  await respond(ctx, text, { parse_mode: 'Markdown', ...kbSolTabActions(tabNum, p, total) });
});

// ── Generate ──────────────────────────────────────────────────────────────────

bot.action(/^sol:g:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum  = parseInt(ctx.match[1]);
  const data    = storage.get(ctx.from.id);
  const current = ((data.solanaWalletTabs || {})[tabNum] || []).length;
  const remaining = SOL_TAB_MAX - current;
  if (remaining <= 0) {
    return respond(ctx, `❌ SOL Tab ${tabNum} is full (${SOL_TAB_MAX} max).`, {
      ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Back', 'sol:tabs')]]),
    });
  }
  let opts = SOL_GEN_OPTIONS.filter((n) => n <= remaining);
  if (opts.length === 0) opts = [remaining];
  const rows = [];
  for (let i = 0; i < opts.length; i += 2) {
    rows.push(opts.slice(i, i + 2).map((n) => Markup.button.callback(`+${n} wallets`, `sol:gen:${tabNum}:${n}`)));
  }
  rows.push([Markup.button.callback('🔙 Back', `sol:v:${tabNum}:0`)]);
  await respond(ctx,
    `➕ *Generate Solana Wallets in SOL Tab ${tabNum}*\n\nCurrent: ${current}/${SOL_TAB_MAX}\nAvailable: ${remaining}\n\nHow many?`,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }
  );
});

bot.action(/^sol:gen:(\d+):(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum = parseInt(ctx.match[1]);
  const count  = parseInt(ctx.match[2]);
  const data   = storage.get(ctx.from.id);
  data.solanaWalletTabs = data.solanaWalletTabs || {};
  const current = data.solanaWalletTabs[tabNum] || [];
  const remaining = SOL_TAB_MAX - current.length;
  if (count > remaining) return ctx.answerCbQuery(`Only ${remaining} spots left`, { show_alert: true });
  const progressMsg = await ctx.reply(`⏳ Generating ${count} Solana wallets...`);
  const newWallets = generateSolanaWallets(count);
  data.solanaWalletTabs[tabNum] = [...current, ...newWallets];
  storage.setUser(ctx.from.id, data);
  await ctx.telegram.editMessageText(ctx.chat.id, progressMsg.message_id, null,
    `✅ Generated *${count}* Solana wallets in SOL Tab ${tabNum}\n\nTotal: *${data.solanaWalletTabs[tabNum].length}/${SOL_TAB_MAX}*`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('➕ Generate More', `sol:g:${tabNum}`), Markup.button.callback('📁 View Tab', `sol:v:${tabNum}:0`)],
        [Markup.button.callback('🏠 Menu', 'menu:main')],
      ]),
    }
  );
});

// ── Export CSV ────────────────────────────────────────────────────────────────

bot.action(/^sol:x:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum = parseInt(ctx.match[1]);
  const count  = ((storage.get(ctx.from.id).solanaWalletTabs || {})[tabNum] || []).length;
  if (count === 0) return ctx.answerCbQuery('Tab is empty!', { show_alert: true });
  await respond(ctx,
    `⚠️ *Security Warning*\n\nThe export contains *plain-text Solana private keys*.\nStore the file safely and delete it after use.\n\nExport *${count}* wallets from SOL Tab ${tabNum}?`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('✅ Export Anyway', `sol:xok:${tabNum}`), Markup.button.callback('❌ Cancel', `sol:v:${tabNum}:0`)],
      ]),
    }
  );
});

bot.action(/^sol:xok:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery('Preparing export...');
  const tabNum  = parseInt(ctx.match[1]);
  const wallets = (storage.get(ctx.from.id).solanaWalletTabs || {})[tabNum] || [];
  if (wallets.length === 0) return;
  const csv = 'Index,Address,PrivateKey\n' + wallets.map((w, i) => `${i + 1},${w.address},${w.privateKey}`).join('\n');
  const tmpFile = path.join('/tmp', `sol_tab${tabNum}_${Date.now()}.csv`);
  fs.writeFileSync(tmpFile, csv);
  try {
    const sent = await ctx.replyWithDocument(
      { source: tmpFile, filename: `sol_tab${tabNum}_wallets.csv` },
      { caption: `📤 SOL Tab ${tabNum} — ${wallets.length} Solana wallets exported.\n\n⚠️ File auto-deletes in 3 minutes!` }
    );
    setTimeout(async () => {
      try { await ctx.telegram.deleteMessage(sent.chat.id, sent.message_id); } catch {}
    }, 3 * 60 * 1000);
  } finally {
    fs.unlinkSync(tmpFile);
  }
});

// ── Export Addresses Only ─────────────────────────────────────────────────────

bot.action(/^sol:xa:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum  = parseInt(ctx.match[1]);
  const wallets = (storage.get(ctx.from.id).solanaWalletTabs || {})[tabNum] || [];
  if (wallets.length === 0) return ctx.answerCbQuery('Tab is empty!', { show_alert: true });
  const csv = 'Index,Address\n' + wallets.map((w, i) => `${i + 1},${w.address}`).join('\n');
  const tmpFile = path.join('/tmp', `sol_tab${tabNum}_addrs_${Date.now()}.csv`);
  fs.writeFileSync(tmpFile, csv);
  try {
    const sent = await ctx.replyWithDocument(
      { source: tmpFile, filename: `sol_tab${tabNum}_addresses.csv` },
      { caption: `📋 SOL Tab ${tabNum} — ${wallets.length} addresses exported.` }
    );
    setTimeout(async () => {
      try { await ctx.telegram.deleteMessage(sent.chat.id, sent.message_id); } catch {}
    }, 3 * 60 * 1000);
  } finally {
    fs.unlinkSync(tmpFile);
  }
});

// ── Import ────────────────────────────────────────────────────────────────────

bot.action(/^sol:i:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum  = parseInt(ctx.match[1]);
  const current = ((storage.get(ctx.from.id).solanaWalletTabs || {})[tabNum] || []).length;
  const remaining = SOL_TAB_MAX - current;
  if (remaining <= 0) return ctx.answerCbQuery(`SOL Tab ${tabNum} is full`, { show_alert: true });
  clearSession(ctx.from.id);
  setSession(ctx.from.id, { step: 'sol:imp', solImpTab: tabNum, flow: 'sol_import' });
  await respond(ctx,
    `📥 *Import Solana Wallets to SOL Tab ${tabNum}*\n\nCurrent: *${current}/${SOL_TAB_MAX}*\n\nChoose import method:`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('📄 Upload CSV', `sol:icsv:${tabNum}`)],
        [Markup.button.callback('🔑 Paste private key', `sol:ipk:${tabNum}`)],
        [Markup.button.callback('🔙 Back', `sol:v:${tabNum}:0`)],
      ]),
    }
  );
});

bot.action(/^sol:icsv:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum = parseInt(ctx.match[1]);
  setSession(ctx.from.id, { step: 'sol:imp:csv', solImpTab: tabNum, flow: 'sol_import' });
  await respond(ctx, `📄 Upload a CSV file with Solana wallets.\n\nFormat: \`Index,Address,PrivateKey\`\n\nPaste or send the file now.`,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Cancel', `sol:i:${tabNum}`)]]) }
  );
});

bot.action(/^sol:ipk:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum = parseInt(ctx.match[1]);
  setSession(ctx.from.id, { step: 'sol:imp:pk', solImpTab: tabNum, flow: 'sol_import' });
  await respond(ctx, `🔑 Paste a Solana private key (base58, 88 chars):`,
    { ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Cancel', `sol:i:${tabNum}`)]]) }
  );
});

// ── Clear Tab ─────────────────────────────────────────────────────────────────

bot.action(/^sol:cl:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum = parseInt(ctx.match[1]);
  const count  = ((storage.get(ctx.from.id).solanaWalletTabs || {})[tabNum] || []).length;
  if (count === 0) return ctx.answerCbQuery('Tab already empty', { show_alert: true });
  await respond(ctx,
    `🗑️ Clear SOL Tab ${tabNum}?\n\nThis will permanently delete *${count}* wallets.`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('✅ Clear', `sol:clok:${tabNum}`), Markup.button.callback('❌ Cancel', `sol:v:${tabNum}:0`)],
      ]),
    }
  );
});

bot.action(/^sol:clok:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum = parseInt(ctx.match[1]);
  const data   = storage.get(ctx.from.id);
  data.solanaWalletTabs = data.solanaWalletTabs || {};
  data.solanaWalletTabs[tabNum] = [];
  storage.setUser(ctx.from.id, data);
  await respond(ctx, `✅ SOL Tab ${tabNum} cleared.`, {
    ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Back', 'sol:tabs')]]),
  });
});

// ── Main Wallets (SOL) ────────────────────────────────────────────────────────

bot.action('sol:mw', async (ctx) => {
  await ctx.answerCbQuery();
  const data = storage.get(ctx.from.id);
  const mw   = data.solanaMainWallets || [];
  let text   = `🔑 *Solana Main Wallets* (${mw.length}/${SOL_MAIN_MAX})\n\n`;
  if (mw.length === 0) {
    text += '_No main wallets yet. Add one to use disperse._';
  } else {
    text += mw.map((w, i) => `${i + 1}. \`${w.address}\``).join('\n');
  }
  const rows = [];
  if (mw.length < SOL_MAIN_MAX) rows.push([Markup.button.callback('➕ Add Main Wallet', 'sol:mw:add')]);
  if (mw.length > 0)            rows.push([Markup.button.callback('🗑️ Remove', 'sol:mw:rm')]);
  rows.push([Markup.button.callback('🔙 Back', 'menu:sol')]);
  await respond(ctx, text, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) });
});

bot.action('sol:mw:add', async (ctx) => {
  await ctx.answerCbQuery();
  setSession(ctx.from.id, { step: 'sol:mw:add', flow: 'sol_mw' });
  await respond(ctx, `🔑 Paste your Solana main wallet private key (base58):`,
    { ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Cancel', 'sol:mw')]]) }
  );
});

bot.action('sol:mw:rm', async (ctx) => {
  await ctx.answerCbQuery();
  const data = storage.get(ctx.from.id);
  const mw   = data.solanaMainWallets || [];
  const rows = mw.map((w, i) => [Markup.button.callback(`Remove #${i + 1}: ${w.address.slice(0, 8)}...`, `sol:mw:rmok:${i}`)]);
  rows.push([Markup.button.callback('🔙 Back', 'sol:mw')]);
  await respond(ctx, '🗑️ Which main wallet to remove?', { ...Markup.inlineKeyboard(rows) });
});

bot.action(/^sol:mw:rmok:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const idx  = parseInt(ctx.match[1]);
  const data = storage.get(ctx.from.id);
  data.solanaMainWallets = data.solanaMainWallets || [];
  data.solanaMainWallets.splice(idx, 1);
  storage.setUser(ctx.from.id, data);
  await respond(ctx, '✅ Main wallet removed.', { ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Back', 'sol:mw')]]) });
});

// ── Solana Disperse ───────────────────────────────────────────────────────────

bot.action('sol:dis', async (ctx) => {
  await ctx.answerCbQuery();
  clearSession(ctx.from.id);
  const data = storage.get(ctx.from.id);
  const mw   = data.solanaMainWallets || [];
  if (mw.length === 0) {
    return respond(ctx, '⚠️ *No Solana main wallets.*\n\nAdd a main wallet first under 🔑 Main Wallets.',
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🔑 Main Wallets', 'sol:mw'), Markup.button.callback('🔙 Back', 'menu:sol')]]) }
    );
  }
  const rows = mw.map((w, i) => [Markup.button.callback(`Wallet ${i + 1}: ${w.address.slice(0, 8)}...`, `sol:dis:src:${i}`)]);
  rows.push([Markup.button.callback('🔙 Back', 'menu:sol')]);
  await respond(ctx, '🚀 *Solana Disperse*\n\nStep 1 — Select source wallet:', { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) });
});

bot.action(/^sol:dis:src:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const srcIdx = parseInt(ctx.match[1]);
  setSession(ctx.from.id, { step: 'sol:dis:tabs', solDisSrc: srcIdx, flow: 'sol_dis' });
  const data = storage.get(ctx.from.id);
  const rows = [];
  for (let i = 1; i <= SOL_TOTAL_TABS; i += 2) {
    const row = [];
    for (let j = i; j <= Math.min(i + 1, SOL_TOTAL_TABS); j++) {
      const count = ((data.solanaWalletTabs || {})[j] || []).length;
      row.push(Markup.button.callback(`SOL Tab ${j} (${count})`, `sol:dis:tab:${j}`));
    }
    rows.push(row);
  }
  rows.push([Markup.button.callback('🔙 Back', 'sol:dis')]);
  await respond(ctx, '🚀 *Solana Disperse*\n\nStep 2 — Select destination tab:', { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) });
});

bot.action(/^sol:dis:tab:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const tabNum = parseInt(ctx.match[1]);
  const session = getSession(ctx.from.id);
  setSession(ctx.from.id, { ...session, solDisTab: tabNum, step: 'sol:dis:amt' });
  const data = storage.get(ctx.from.id);
  const count = ((data.solanaWalletTabs || {})[tabNum] || []).length;
  await respond(ctx,
    `🚀 *Solana Disperse*\n\nStep 3 — Enter SOL amount per wallet:\n\n_Destination: SOL Tab ${tabNum} (${count} wallets)_\n\nExample: \`0.01\``,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Back', `sol:dis:src:${session.solDisSrc || 0}`)]]) }
  );
});

// ── Incoming text handler for Solana sessions ─────────────────────────────────



bot.on('document', async (ctx, next) => {
  const session = getSession(ctx.from.id);
  if (!session || session.step !== 'sol:imp:csv' || session.flow !== 'sol_import') return next();
  const tabNum = session.solImpTab;
  const file   = ctx.message.document;
  if (!file.file_name?.toLowerCase().endsWith('.csv')) return ctx.reply('❌ Please upload a .csv file.');
  try {
    const fileLink = await ctx.telegram.getFileLink(file.file_id);
    const resp = await fetch(fileLink.href);
    const text = await resp.text();
    const { wallets, invalid } = parseSolanaCsvWallets(text);
    if (wallets.length === 0) return ctx.reply('❌ No valid Solana wallets found in that CSV.');
    const data = storage.get(ctx.from.id);
    data.solanaWalletTabs = data.solanaWalletTabs || {};
    const existing = data.solanaWalletTabs[tabNum] || [];
    const existingAddrs = new Set(existing.map((w) => w.address));
    const toAdd = wallets.filter((w) => !existingAddrs.has(w.address)).slice(0, SOL_TAB_MAX - existing.length);
    data.solanaWalletTabs[tabNum] = [...existing, ...toAdd];
    storage.setUser(ctx.from.id, data);
    clearSession(ctx.from.id);
    return ctx.reply(
      `✅ Imported *${toAdd.length}* Solana wallet(s) into SOL Tab ${tabNum}.\nSkipped ${wallets.length - toAdd.length} duplicate(s). Invalid rows: ${invalid}.`,
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('📁 View Tab', `sol:v:${tabNum}:0`)]]) }
    );
  } catch (e) {
    return ctx.reply(`❌ Import failed: ${e.message}`);
  }
});

// ── Execute Disperse ──────────────────────────────────────────────────────────

bot.action('sol:dis:go', async (ctx) => {
  await ctx.answerCbQuery();
  const session = getSession(ctx.from.id);
  if (!session || session.step !== 'sol:dis:confirm') return ctx.reply('Session expired. Use /menu.');
  clearSession(ctx.from.id);
  const data   = storage.get(ctx.from.id);
  const mw     = (data.solanaMainWallets || [])[session.solDisSrc];
  const dests  = ((data.solanaWalletTabs || {})[session.solDisTab] || []).map((w) => w.address);
  if (!mw || dests.length === 0) return ctx.reply('❌ Source wallet or destinations missing.');
  const RPC_URL = process.env.SOLANA_RPC_URL || '';
  const progressMsg = await ctx.reply(`⏳ Dispersing ${session.solDisAmtSol} SOL to ${dests.length} wallets...`);
  try {
    const results = await disperseSOL(RPC_URL, mw.privateKey, dests, session.solDisAmt);
    const ok      = results.filter((r) => r.status === 'ok').length;
    const fail    = results.filter((r) => r.status === 'error').length;
    await ctx.telegram.editMessageText(ctx.chat.id, progressMsg.message_id, null,
      `✅ *Solana Disperse Complete*\n\n` +
      `✅ Success: ${ok}\n❌ Failed: ${fail}\n\n` +
      (results.find((r) => r.sig) ? `Tx: \`${results.find((r) => r.sig).sig}\`` : ''),
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Back', 'menu:sol')]]) }
    );
  } catch (e) {
    await ctx.telegram.editMessageText(ctx.chat.id, progressMsg.message_id, null,
      `❌ Disperse failed: ${e.message}`,
      { ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Back', 'menu:sol')]]) }
    );
  }
});

async function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  releasePidLock();
  if (!isBotRunning) {
    isShuttingDown = false;
    return;
  }
  try {
    isBotRunning = false;
    await bot.stop(signal);
  } catch (error) {
    if (error?.message !== 'Bot is not running!') {
      console.error(`[shutdown] ${signal}: ${error.message}`);
    }
  } finally {
    isShuttingDown = false;
  }
}

async function startBot() {
  await acquirePidLock();
  try {
    await bot.launch({ dropPendingUpdates: true });
    autoDisperse.startScheduler();
    isBotRunning = true;
    console.log('🤖 WalletDisperse bot is running...');
  } catch (error) {
    releasePidLock();
    if (error?.response?.error_code === 409) {
      console.error('Telegram rejected startup: another bot instance is already polling updates.');
      console.error('Stop the other process or let this process own the shared token lock before starting again.');
      process.exit(STARTUP_CONFLICT_EXIT_CODE);
    }
    throw error;
  }
}

startBot().catch((error) => {
  console.error('Bot startup failed:', error.message);
  process.exit(1);
});

process.once('SIGINT',  () => { shutdown('SIGINT').finally(() => process.exit(0)); });
process.once('SIGTERM', () => { shutdown('SIGTERM').finally(() => process.exit(0)); });
