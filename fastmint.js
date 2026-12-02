/**
 * FAST MINT — usage:
 *   node fastmint.js <contractAddress> <signerApiUrl> [walletsCSV]
 *
 * API must accept POST { minter: "0x..." } and return { isFree, mintIndex, expires, nonce, sig }
 * Wallets CSV: Index,Address,PrivateKey
 *
 * Examples:
 *   node fastmint.js 0x6e9Ff...  https://www.obol-ash.xyz/api/summon
 *   node fastmint.js 0x6e9Ff...  https://api.project.xyz/passcode  ./mywallets.csv
 */

const { ethers } = require("ethers");
const https = require("https");
const http  = require("http");
const fs    = require("fs");
const path  = require("path");
const { URL } = require("url");

// ─── Config ────────────────────────────────────────────────────────────────────
const [,, CONTRACT, SIGNER_URL, WALLETS_CSV] = process.argv;
if (!CONTRACT || !SIGNER_URL) {
  console.error("Usage: node fastmint.js <contract> <signerApiUrl> [wallets.csv]");
  process.exit(1);
}
const CSV_PATH = WALLETS_CSV || path.join(__dirname, "wallets.csv");

const RPC_URLS = [
  "https://ethereum-rpc.publicnode.com",
  "https://rpc.ankr.com/eth",
  "https://1rpc.io/eth",
];

const ABI = [
  // Obol-style (backend issues signed passcodes)
  "function summonWithCode(bool isFree, uint256 mintIndex, uint256 expires, uint256 nonce, bytes calldata sig) external payable",
  // Generic fallback fields for price/state reads
  "function pricePerSoul() external view returns (uint256)",
  "function price() external view returns (uint256)",
  "function cost() external view returns (uint256)",
  "function mintPrice() external view returns (uint256)",
  "function saleActive() external view returns (bool)",
  "function paused() external view returns (bool)",
  "function totalMinted() external view returns (uint256)",
  "function totalSupply() external view returns (uint256)",
  "function mintedPerWallet(address) external view returns (uint256)",
  "function maxMintsPerWallet() external view returns (uint256)",
];

const CONCURRENCY = 25;

// ─── Provider ──────────────────────────────────────────────────────────────────
async function makeProvider() {
  for (const url of RPC_URLS) {
    try {
      const p = new ethers.JsonRpcProvider(url);
      await p.getBlockNumber();
      return p;
    } catch { continue; }
  }
  throw new Error("All RPCs failed");
}

// ─── API call (follows 1 redirect, sends browser headers) ─────────────────────
function apiCall(rawUrl, body) {
  return new Promise((resolve, reject) => {
    const doRequest = (urlStr, redirectsLeft) => {
      const u = new URL(urlStr);
      const mod = u.protocol === "https:" ? https : http;
      const data = JSON.stringify(body);
      const opts = {
        hostname: u.hostname,
        port: u.port || (u.protocol === "https:" ? 443 : 80),
        path: u.pathname + u.search,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(data),
          "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0",
          "origin": u.origin,
          "referer": u.origin + "/",
          "accept": "application/json, */*",
        }
      };
      const req = mod.request(opts, res => {
        if ((res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 307 || res.statusCode === 308)
            && res.headers.location && redirectsLeft > 0) {
          const next = res.headers.location.startsWith("http") ? res.headers.location : u.origin + res.headers.location;
          res.resume();
          doRequest(next, redirectsLeft - 1);
          return;
        }
        let d = "";
        res.on("data", c => d += c);
        res.on("end", () => {
          try { resolve(JSON.parse(d)); }
          catch { reject(new Error("bad JSON (" + res.statusCode + "): " + d.slice(0, 100))); }
        });
      });
      req.on("error", reject);
      req.setTimeout(12000, () => req.destroy(new Error("api timeout")));
      req.write(data);
      req.end();
    };
    doRequest(rawUrl, 3);
  });
}

// ─── Get price per soul from contract ─────────────────────────────────────────
async function getPrice(contract) {
  for (const fn of ["pricePerSoul", "price", "cost", "mintPrice"]) {
    try { return await contract[fn](); } catch {}
  }
  return 0n;
}

// ─── Load wallets ──────────────────────────────────────────────────────────────
function loadWallets() {
  const lines = fs.readFileSync(CSV_PATH, "utf8").trim().split("\n");
  // skip header
  const start = lines[0].toLowerCase().includes("address") ? 1 : 0;
  return lines.slice(start).map(l => {
    const cols = l.split(",");
    const address = cols.find(c => /^0x[0-9a-fA-F]{40}$/.test(c.trim()))?.trim();
    const pk      = cols.find(c => /^0x[0-9a-fA-F]{64}$/.test(c.trim()))?.trim();
    return address && pk ? { address, pk } : null;
  }).filter(Boolean);
}

// ─── Mint one wallet ───────────────────────────────────────────────────────────
async function mintOne(wallet, provider, pricePerSoul) {
  const addr = wallet.address;
  try {
    const pc = await apiCall(SIGNER_URL, { minter: addr });
    if (pc.error) return { addr, s: "api", d: pc.error };

    const value    = pc.isFree ? 0n : BigInt(pricePerSoul);
    const balance  = await provider.getBalance(addr);
    const feeData  = await provider.getFeeData();
    const gasPrice = (feeData.gasPrice * 13n) / 10n;   // +30% buffer
    const gasEst   = 140000n;
    const needed   = value + gasEst * gasPrice;

    if (balance < needed) {
      return { addr, s: "low", d: `${parseFloat(ethers.formatEther(balance)).toFixed(6)} (need ${parseFloat(ethers.formatEther(needed)).toFixed(6)})` };
    }

    const signer   = new ethers.Wallet(wallet.pk, provider);
    const contract = new ethers.Contract(CONTRACT, ABI, signer);

    const tx = await contract.summonWithCode(
      pc.isFree,
      BigInt(pc.mintIndex),
      BigInt(pc.expires),
      BigInt(pc.nonce),
      pc.sig,
      { value, gasLimit: gasEst, gasPrice }
    );
    await tx.wait();
    return { addr, s: "ok", hash: tx.hash, free: pc.isFree };
  } catch (err) {
    const msg = err.shortMessage || err.reason || err.message || String(err);
    return { addr, s: "err", d: msg.slice(0, 100) };
  }
}

// ─── Main ──────────────────────────────────────────────────────────────────────
async function main() {
  const t0 = Date.now();
  console.log(`\n🚀 FastMint  contract=${CONTRACT.slice(0,10)}  api=${SIGNER_URL}\n`);

  const provider = await makeProvider();
  const contract = new ethers.Contract(CONTRACT, ABI, provider);
  const wallets  = loadWallets();

  console.log(`Loaded ${wallets.length} wallets from ${path.basename(CSV_PATH)}`);

  const priceWei = await getPrice(contract);
  let totalMinted = 0n, supply = "?";
  try { totalMinted = await contract.totalMinted(); } catch {}
  try { supply = (await contract.maxMintsPerWallet?.() ?? "?").toString(); } catch {}
  // try totalSupply as supply cap
  let cap = 10000n;
  try { cap = await contract.totalSupply(); if (cap === 0n) cap = 10000n; } catch {}

  const remaining = Number(cap) - Number(totalMinted);
  console.log(`Price: ${ethers.formatEther(priceWei)} ETH | Minted: ${totalMinted}/${cap} | Remaining: ${remaining}\n`);

  let ok = 0, fail = 0, low = 0;

  for (let i = 0; i < wallets.length; i += CONCURRENCY) {
    if (ok >= remaining) { console.log("\n🔴 SOLD OUT — stopping"); break; }
    const batch   = wallets.slice(i, i + CONCURRENCY);
    const results = await Promise.all(batch.map(w => mintOne(w, provider, priceWei)));
    for (const r of results) {
      if      (r.s === "ok")  { ok++;   console.log(`✅ ${r.addr.slice(0,10)} ${r.free ? "FREE" : "PAID"} ${r.hash.slice(0,14)}`); }
      else if (r.s === "low") { low++;  console.log(`💸 ${r.addr.slice(0,10)} ${r.d}`); }
      else                    { fail++; console.log(`❌ ${r.addr.slice(0,10)} ${r.d}`); }
    }
    const done = Math.min(i + CONCURRENCY, wallets.length);
    console.log(`  [${done}/${wallets.length}] ✅${ok} ❌${fail} 💸${low}  ~${remaining - ok} left\n`);
  }

  console.log(`\nDONE in ${((Date.now()-t0)/1000).toFixed(1)}s — ✅${ok} minted | ❌${fail} failed | 💸${low} no gas\n`);
}

main().catch(e => { console.error("Fatal:", e.message); process.exit(1); });