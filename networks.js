// Supported networks configuration
// rpcUrls: first entry is primary (or from env), rest are public fallbacks
function splitEnvUrls(value) {
  return String(value || '')
    .split(/[\s,;]+/)
    .map((url) => url.trim())
    .filter(Boolean);
}

function uniqueUrls(urls) {
  return [...new Set((urls || []).filter(Boolean))];
}

function buildReadWriteRpcUrls(envPrefix, publicUrls = []) {
  const legacyPrimary = splitEnvUrls(
    process.env[`${envPrefix}_RPC_URL`] || process.env[`${envPrefix}_RPC`]
  );
  const readPrimary = splitEnvUrls(process.env[`${envPrefix}_READ_RPC_URL`]);
  const writePrimary = splitEnvUrls(process.env[`${envPrefix}_WRITE_RPC_URL`]);
  const extraRead = splitEnvUrls(process.env[`${envPrefix}_EXTRA_READ_RPC_URLS`]);
  const extraWrite = splitEnvUrls(process.env[`${envPrefix}_EXTRA_WRITE_RPC_URLS`]);
  const seed = splitEnvUrls(publicUrls);

  const readRpcUrls = uniqueUrls([
    ...legacyPrimary,
    ...readPrimary,
    ...writePrimary,
    ...extraRead,
    ...extraWrite,
    ...seed,
  ]);
  const writeRpcUrls = uniqueUrls([
    ...legacyPrimary,
    ...writePrimary,
    ...readPrimary,
    ...extraWrite,
    ...extraRead,
    ...seed,
  ]);

  return {
    envPrefix,
    readRpcUrls,
    writeRpcUrls,
    rpcUrls: readRpcUrls,
    rpcUrl: readRpcUrls[0],
  };
}

function buildExplorerUrls(primary, fallbacks = []) {
  return uniqueUrls([primary, ...fallbacks]);
}

const NETWORKS = {
  ethereum: {
    name: 'Ethereum',
    chainId: 1,
    rpcUrls: process.env.ETH_RPC
      ? [...splitEnvUrls(process.env.ETH_RPC), 'https://eth.llamarpc.com', 'https://ethereum.publicnode.com', 'https://eth.drpc.org']
      : ['https://eth.llamarpc.com', 'https://ethereum.publicnode.com', 'https://eth.drpc.org', 'https://1rpc.io/eth'],
    symbol: 'ETH',
    decimals: 18,
    explorer: 'https://etherscan.io/tx/',
  },
  megaeth: {
    name: 'MegaETH',
    chainId: 4326,
    ...buildReadWriteRpcUrls('MEGAETH', ['https://mainnet.megaeth.com/rpc']),
    symbol: 'ETH',
    decimals: 18,
    explorer: 'https://mega.etherscan.io/tx/',
    explorerUrls: buildExplorerUrls('https://mega.etherscan.io/tx/', ['https://megaeth.blockscout.com/tx/']),
  },
  base: {
    name: 'Base',
    chainId: 8453,
    ...buildReadWriteRpcUrls('BASE', ['https://mainnet.base.org', 'https://base.drpc.org', 'https://base.publicnode.com']),
    symbol: 'ETH',
    nativeTokenLabel: 'Base ETH',
    decimals: 18,
    explorer: 'https://basescan.org/tx/',
    explorerUrls: buildExplorerUrls('https://basescan.org/tx/', ['https://base.blockscout.com/tx/']),
  },
  bsc: {
    name: 'BNB Smart Chain',
    chainId: 56,
    rpcUrls: process.env.BSC_RPC
      ? [...splitEnvUrls(process.env.BSC_RPC), 'https://bsc-dataseed.binance.org', 'https://bsc.drpc.org']
      : ['https://bsc-dataseed.binance.org', 'https://bsc-dataseed1.defibit.io', 'https://bsc.drpc.org'],
    symbol: 'BNB',
    decimals: 18,
    explorer: 'https://bscscan.com/tx/',
  },
  polygon: {
    name: 'Polygon',
    chainId: 137,
    rpcUrls: process.env.POLYGON_RPC
      ? [...splitEnvUrls(process.env.POLYGON_RPC), 'https://polygon-rpc.com', 'https://polygon.drpc.org']
      : ['https://polygon-rpc.com', 'https://polygon.drpc.org', 'https://polygon.publicnode.com'],
    symbol: 'MATIC',
    decimals: 18,
    explorer: 'https://polygonscan.com/tx/',
  },
  arbitrum: {
    name: 'Arbitrum One',
    chainId: 42161,
    rpcUrls: process.env.ARBITRUM_RPC
      ? [...splitEnvUrls(process.env.ARBITRUM_RPC), 'https://arb1.arbitrum.io/rpc', 'https://arbitrum.drpc.org']
      : ['https://arb1.arbitrum.io/rpc', 'https://arbitrum.drpc.org', 'https://arbitrum.publicnode.com'],
    symbol: 'ETH',
    nativeTokenLabel: 'Arbitrum ETH',
    decimals: 18,
    explorer: 'https://arbiscan.io/tx/',
  },
  optimism: {
    name: 'Optimism',
    chainId: 10,
    rpcUrls: process.env.OPTIMISM_RPC
      ? [...splitEnvUrls(process.env.OPTIMISM_RPC), 'https://mainnet.optimism.io', 'https://optimism.drpc.org']
      : ['https://mainnet.optimism.io', 'https://optimism.drpc.org', 'https://optimism.publicnode.com'],
    symbol: 'ETH',
    nativeTokenLabel: 'Optimism ETH',
    decimals: 18,
    explorer: 'https://optimistic.etherscan.io/tx/',
  },
  avalanche: {
    name: 'Avalanche',
    chainId: 43114,
    rpcUrls: process.env.AVALANCHE_RPC
      ? [...splitEnvUrls(process.env.AVALANCHE_RPC), 'https://api.avax.network/ext/bc/C/rpc', 'https://avalanche.drpc.org']
      : ['https://api.avax.network/ext/bc/C/rpc', 'https://avalanche.drpc.org', 'https://avalanche.publicnode.com'],
    symbol: 'AVAX',
    decimals: 18,
    explorer: 'https://snowtrace.io/tx/',
  },
  fantom: {
    name: 'Fantom',
    chainId: 250,
    rpcUrls: process.env.FANTOM_RPC
      ? [...splitEnvUrls(process.env.FANTOM_RPC), 'https://rpc.ftm.tools', 'https://fantom.drpc.org']
      : ['https://rpc.ftm.tools', 'https://fantom.drpc.org', 'https://fantom.publicnode.com'],
    symbol: 'FTM',
    decimals: 18,
    explorer: 'https://ftmscan.com/tx/',
  },
  apechain: {
    name: 'ApeChain',
    chainId: 33139,
    rpcUrls: process.env.APECHAIN_RPC
      ? [process.env.APECHAIN_RPC, 'https://rpc.apechain.com/http', 'https://apechain.drpc.org']
      : ['https://rpc.apechain.com/http', 'https://apechain.drpc.org'],
    symbol: 'APE',
    decimals: 18,
    explorer: 'https://apescan.io/tx/',
  },
  abstract: {
    name: 'Abstract',
    chainId: 2741,
    rpcUrls: process.env.ABSTRACT_RPC
      ? [process.env.ABSTRACT_RPC, 'https://api.mainnet.abs.xyz']
      : ['https://api.mainnet.abs.xyz'],
    symbol: 'ETH',
    nativeTokenLabel: 'Abstract ETH',
    decimals: 18,
    explorer: 'https://explorer.mainnet.abs.xyz/tx/',
  },
  ink: {
    name: 'Ink',
    chainId: 57073,
    rpcUrls: process.env.INK_RPC
      ? [process.env.INK_RPC, 'https://rpc-gel.inkonchain.com', 'https://rpc.inkonchain.com']
      : ['https://rpc-gel.inkonchain.com', 'https://rpc.inkonchain.com'],
    symbol: 'ETH',
    nativeTokenLabel: 'Ink ETH',
    decimals: 18,
    explorer: 'https://explorer.inkonchain.com/tx/',
  },
  tempo: {
    name: 'Tempo',
    chainId: 4217,
    rpcUrls: process.env.TEMPO_RPC
      ? [process.env.TEMPO_RPC, 'https://rpc-tempo.t.conduit.xyz/', 'https://1rpc.io/tempo', 'https://rpc.tempo.xyz', 'https://tempo-mainnet.drpc.org', 'https://tempo-mainnet.g.alchemy.com/v2/tP_cBKB6S8gsUabyU6bK0']
      : ['https://rpc-tempo.t.conduit.xyz/', 'https://1rpc.io/tempo', 'https://rpc.tempo.xyz', 'https://tempo-mainnet.drpc.org', 'https://tempo-mainnet.g.alchemy.com/v2/tP_cBKB6S8gsUabyU6bK0'],
    symbol: 'PATHUSD',
    decimals: 6,
    // Tempo has no native token — PATHUSD is the gas token, sent via ERC-20
    nativeContract: '0x20c0000000000000000000000000000000000000',
    explorer: 'https://explore.tempo.xyz/tx/',
  },
  monad: {
    name: 'Monad',
    chainId: 143,
    rpcUrls: [...splitEnvUrls(process.env.MONAD_RPC), 'https://rpc.monad.xyz', 'https://rpc1.monad.xyz', 'https://rpc2.monad.xyz', 'https://rpc3.monad.xyz'],
    symbol: 'MON',
    decimals: 18,
    explorer: 'https://monadscan.com/tx/',
    explorerUrls: ['https://monadscan.com/tx/', 'https://monadvision.com/tx/', 'https://monad.socialscan.io/tx/'],
    useOwnerScanFirst: true,
  },
};

const NATIVE_TOKEN_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function transfer(address to, uint256 amount) returns (bool)',
];

const NETWORK_ALIASES = {
  eth: 'ethereum',
  ether: 'ethereum',
  mainnet: 'ethereum',
  bnb: 'bsc',
  'bnb chain': 'bsc',
  'smart chain': 'bsc',
  matic: 'polygon',
  arb: 'arbitrum',
  op: 'optimism',
  megaeth: 'megaeth',
  'mega eth': 'megaeth',
  avax: 'avalanche',
  ftm: 'fantom',
  ape: 'apechain',
  'ape chain': 'apechain',
  abs: 'abstract',
  'abstract chain': 'abstract',
  inkonchain: 'ink',
  'tempo chain': 'tempo',
  tempochain: 'tempo',
  mon: 'monad',
  'monad testnet': 'monad',
  monadtestnet: 'monad',
};

function resolveNetwork(name) {
  if (!name) return null;
  if (typeof name === 'object') return name;
  const key = String(name).toLowerCase().trim();
  const net = NETWORKS[key] || NETWORKS[NETWORK_ALIASES[key]];
  if (!net) return null;
  // Provide a .rpcUrl shim so old code still works
  return {
    ...net,
    rpcUrl: net.rpcUrl || net.rpcUrls?.[0],
    readRpcUrls: net.readRpcUrls || net.rpcUrls || [],
    writeRpcUrls: net.writeRpcUrls || net.rpcUrls || [],
  };
}

function resolveNetworkKey(name) {
  if (!name) return null;
  const key = String(name).toLowerCase().trim();
  return NETWORKS[key] ? key : (NETWORK_ALIASES[key] || null);
}

function getNativeTokenLabel(name) {
  const network = typeof name === 'string' ? resolveNetwork(name) : name;
  if (!network) return 'native token';
  if (network.nativeTokenLabel) return network.nativeTokenLabel;

  const key = typeof name === 'string' ? resolveNetworkKey(name) : null;
  if (network.symbol === 'ETH' && key && key !== 'ethereum') {
    return `${network.name} ETH`;
  }
  return network.symbol;
}

const { ethers, FetchRequest } = require('ethers');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function getRetryableRpcErrorStatus(e) {
  const msg = (e?.message || e?.error?.message || '').toLowerCase();
  if (
    e?.code === 429 ||
    e?.error?.code === 429 ||
    msg.includes('429') ||
    msg.includes('rate limit') ||
    msg.includes('rate_limit') ||
    msg.includes('free tier') ||
    msg.includes('under the free') ||
    msg.includes('upgrade your plan') ||
    msg.includes('compute units')
  ) {
    return 429;
  }
  if (
    e?.statusCode === 403 ||
    e?.response?.status === 403 ||
    msg.includes('403') ||
    msg.includes('forbidden')
  ) {
    return 403;
  }
  return null;
}

/**
 * A JsonRpcProvider that retries transient RPC rejections with exponential backoff,
 * then falls back to the next URL in the list.
 */
class RetryProvider extends ethers.JsonRpcProvider {
  constructor(urls, network) {
    const staticNetwork = network
      ? { name: network.name.toLowerCase(), chainId: network.chainId }
      : undefined;
    super(urls[0], staticNetwork, { staticNetwork: !!staticNetwork });
    this._urls = urls;
    this._urlIndex = 0;
  }

  _getConnection() {
    return new FetchRequest(this._urls[this._urlIndex]);
  }

  async send(method, params) {
    const delays = [1000, 2000, 4000];
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        return await super.send(method, params);
      } catch (e) {
        const retryStatus = getRetryableRpcErrorStatus(e);
        if (retryStatus && attempt < delays.length) {
          if (retryStatus === 403 && this._urlIndex + 1 < this._urls.length) {
            this._urlIndex++;
            continue;
          }
          await sleep(delays[attempt]);
          // If we've retried twice on this URL, switch to the next fallback
          if (attempt === 1 && this._urlIndex + 1 < this._urls.length) {
            this._urlIndex++;
          }
          continue;
        }
        throw e;
      }
    }
  }
}

/**
 * Create a RetryProvider for a network.
 * Uses the primary URL first (Alchemy if set), falls back through configured RPCs on retryable provider errors.
 */
function makeProvider(networkName, purpose = 'read') {
  const net = resolveNetwork(networkName);
  if (!net) throw new Error(`Unknown network: ${networkName}`);
  const urls = purpose === 'write'
    ? (net.writeRpcUrls?.length ? net.writeRpcUrls : net.rpcUrls)
    : (net.readRpcUrls?.length ? net.readRpcUrls : net.rpcUrls);
  if (!urls || urls.length === 0) {
    throw new Error(`No RPC URLs configured for ${net.name}`);
  }
  return new RetryProvider(urls, net);
}

function getExplorerTxUrl(networkName, txHash) {
  const net = typeof networkName === 'string' ? resolveNetwork(networkName) : networkName;
  if (!net) throw new Error(`Unknown network: ${networkName}`);
  if (!txHash) return null;

  const explorerUrls = [
    ...(Array.isArray(net.explorerUrls) ? net.explorerUrls : []),
    ...(typeof net.explorer === 'string' ? [net.explorer] : []),
  ].filter(Boolean);

  if (explorerUrls.length === 0) return null;
  return `${explorerUrls[0]}${txHash}`;
}

function getExplorerTxLink(networkName, txHash) {
  const net = typeof networkName === 'string' ? resolveNetwork(networkName) : networkName;
  if (!net) throw new Error(`Unknown network: ${networkName}`);
  const url = getExplorerTxUrl(net, txHash);
  const explorerUrls = [
    ...(Array.isArray(net.explorerUrls) ? net.explorerUrls : []),
    ...(typeof net.explorer === 'string' ? [net.explorer] : []),
  ].filter(Boolean);
  const explorerBase = explorerUrls[0] || null;
  return {
    url,
    text: url
      ? `🔗 ${url}`
      : `⚠️ Explorer unavailable for ${net.name}${explorerBase ? ` (${explorerBase})` : ''}`,
  };
}

function getNativeTokenContract(target, networkName) {
  const net = resolveNetwork(networkName);
  if (!net?.nativeContract) return null;
  return new ethers.Contract(net.nativeContract, NATIVE_TOKEN_ABI, target);
}

async function getNativeBalance(provider, networkName, address) {
  const token = getNativeTokenContract(provider, networkName);
  if (token) return token.balanceOf(address);
  return provider.getBalance(address);
}

function convertGasWeiToNativeUnits(networkName, gasCostWei) {
  const net = resolveNetwork(networkName);
  if (!net?.nativeContract) return gasCostWei;

  const decimals = BigInt(net.decimals ?? 18);
  if (decimals === 18n) return gasCostWei;
  if (decimals > 18n) return gasCostWei * (10n ** (decimals - 18n));

  const divisor = 10n ** (18n - decimals);
  return (gasCostWei + divisor - 1n) / divisor;
}

module.exports = {
  NETWORKS,
  resolveNetwork,
  resolveNetworkKey,
  getNativeTokenLabel,
  makeProvider,
  getExplorerTxUrl,
  getExplorerTxLink,
  getNativeTokenContract,
  getNativeBalance,
  convertGasWeiToNativeUnits,
};
