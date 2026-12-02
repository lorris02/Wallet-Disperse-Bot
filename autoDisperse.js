const storage = require('./storage');
const { resolveNetwork, makeProvider, getNativeBalance } = require('./networks');
const { buildWalletOutcomeReport, buildDryRunOutcomeReport, normalizeErrorMessage } = require('./resultUtils');
const { isDryRunMode } = require('./runtimeConfig');

const DRY_RUN_MODE = isDryRunMode();
const DRY_RUN_TEXT = 'Dry run complete — no transactions sent.';

// Auto-disperse job modes
const MODES = { ONCE: 'once', INTERVAL: 'interval', WATCH: 'watch' };

let _bot = null; // set via init()
const _runningJobs = new Set();
let _schedulerStarted = false;

function init(botInstance) {
  _bot = botInstance;
}

// ─── Job CRUD ─────────────────────────────────────────────────────────────────

function getJobs(userId) {
  if (userId === undefined || userId === null) return [];
  return storage.getUser(userId).autoJobs || [];
}

function saveJob(userId, job) {
  storage.updateUser(userId, (d) => {
    if (!d.autoJobs) d.autoJobs = [];
    const idx = d.autoJobs.findIndex(j => j.id === job.id);
    if (idx >= 0) d.autoJobs[idx] = job;
    else d.autoJobs.push(job);
    return d;
  });
}

function deleteJob(userId, id) {
  if (userId === undefined || userId === null) return;
  storage.updateUser(userId, (d) => {
    d.autoJobs = (d.autoJobs || []).filter(j => j.id !== id);
    return d;
  });
}

function createJob({ userId, chatId, mode, network, srcTab, walletCount, tokenType, tokenAddress,
  amountEach, destMainWalletIdx, gasSpeed, runAt, intervalHours, watchThreshold }) {
  if (userId === undefined || userId === null) throw new Error('userId is required');
  const id  = `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const now = Date.now();
  const job = {
    id, userId, chatId, mode, network, srcTab, walletCount, tokenType,
    tokenAddress: tokenAddress || null,
    amountEach:   amountEach   || null,
    destMainWalletIdx, gasSpeed,
    runAt:         mode === MODES.ONCE     ? runAt         : null,
    intervalHours: mode === MODES.INTERVAL ? intervalHours : null,
    watchThreshold:mode === MODES.WATCH    ? watchThreshold: null,
    nextRun: mode === MODES.ONCE     ? runAt
           : mode === MODES.INTERVAL ? now + intervalHours * 3600000
           : now + 5 * 60000, // watch polls every 5 min
    lastRun: null, active: true, createdAt: now,
  };
  saveJob(userId, job);
  return job;
}

function saveChatId(userId, chatId) {
  if (userId === undefined || userId === null) return;
  storage.updateUser(userId, (d) => { d.userChatId = chatId; return d; });
}

function getChatId(userId) {
  if (userId === undefined || userId === null) return null;
  return storage.getUser(userId).userChatId || null;
}

// ─── Job execution ────────────────────────────────────────────────────────────

async function runJob(job) {
  if (!_bot || !job.active || _runningJobs.has(job.id)) return;
  const chatId = job.chatId || getChatId(job.userId);
  if (!chatId) return;

  const send = (text) => _bot.telegram.sendMessage(chatId, text, {
    parse_mode: 'Markdown', disable_web_page_preview: true,
  }).catch(() => {});

  _runningJobs.add(job.id);
  try {
    const data = storage.getUser(job.userId);
    const mw   = data.mainWallets[job.destMainWalletIdx];
    if (!mw) return;

    const tabWallets = (data.walletTabs[job.srcTab] || []).slice(0, job.walletCount);
    if (tabWallets.length === 0) return;

    await send(`🤖 *Auto Disperse Running*\nJob: ${job.id.slice(0, 12)}...\nNetwork: ${job.network}\nWallets: ${tabWallets.length}`);

    if (job.mode === MODES.WATCH) {
      // Watch & Sweep — check for balance then sweep
      const { sweepNative } = require('./sweep');
      const { ethers } = require('ethers');
      const net      = resolveNetwork(job.network);
      if (!net) { await send(`❌ Unknown network: ${job.network}`); return; }
      const provider = makeProvider(job.network);
      const threshold = ethers.parseUnits(String(job.watchThreshold || '0'), net.decimals ?? 18);

      const walletsWithBalance = [];
      for (const w of tabWallets) {
        try {
          const bal = await getNativeBalance(provider, job.network, w.address);
          if (bal > threshold) walletsWithBalance.push(w);
        } catch {}
      }

      if (walletsWithBalance.length === 0) return; // nothing to sweep yet

      const results = await sweepNative({
        networkName: job.network,
        wallets: walletsWithBalance.map((w) => ({ walletIndex: w.walletIndex, address: w.address, privateKey: w.privateKey })),
        destAddress: mw.address,
        gasSpeed: job.gasSpeed,
        onProgress: null,
        dryRun: DRY_RUN_MODE,
      });

      await sendReport(send, 'Auto Sweep', job.network, results);

    } else {
      // Regular disperse (once or interval)
      const { disperseToWallets } = require('./disperse');
      const recipients = tabWallets.map((w, i) => ({
        walletIndex: w.walletIndex ?? i + 1,
        address: w.address,
      }));
      const results = await disperseToWallets({
        networkName:  job.network,
        privateKey:   mw.privateKey,
        recipients,
        tokenAddress: job.tokenAddress,
        amountEach:   job.amountEach,
        gasSpeed:     job.gasSpeed,
        onProgress:   null,
        dryRun: DRY_RUN_MODE,
      });

      await sendReport(send, 'Auto Disperse', job.network, results);

      // Deactivate one-time jobs after they run
      if (job.mode === MODES.ONCE) {
        storage.updateUser(job.userId, (d) => {
          const j = d.autoJobs.find(x => x.id === job.id);
          if (j) { j.active = false; j.lastRun = Date.now(); }
          return d;
        });
        return;
      }
    }

    // Update nextRun for interval and watch jobs
    storage.updateUser(job.userId, (d) => {
      const j = d.autoJobs.find(x => x.id === job.id);
      if (j) {
        j.lastRun = Date.now();
        j.nextRun = job.mode === MODES.INTERVAL
          ? Date.now() + job.intervalHours * 3600000
          : Date.now() + 5 * 60000;
      }
      return d;
    });

  } catch (e) {
    send(`❌ Auto job error: ${normalizeErrorMessage(e)}`).catch(() => {});
  } finally {
    _runningJobs.delete(job.id);
  }
}

async function sendReport(send, title, network, results) {
  const ok   = results.filter(r => r.status === 'ok');
  const fail = results.filter(r => r.status === 'fail' || r.status === 'skip');
  const dryRun = results.some((r) => r.status === 'dry-run');
  let msg =
    `${dryRun ? `🧪 ${DRY_RUN_TEXT}\n\n` : ''}` +
    `📊 *${title} Report*\nNetwork: ${network}\n\n` +
    `${dryRun ? `🧪 Planned: ${results.filter((r) => r.status === 'dry-run').length}\n` : `✅ Success: ${ok.length}\n`}` +
    `❌ Failed/Skipped: ${fail.length}\n\n` +
    (dryRun
      ? buildDryRunOutcomeReport(results, { maxDetailLines: 8 })
      : buildWalletOutcomeReport(results, { includeSkipped: true, maxDetailLines: 8 }));
  await send(msg);
}

// ─── Scheduler loop ───────────────────────────────────────────────────────────

function startScheduler() {
  if (_schedulerStarted) return;
  _schedulerStarted = true;
  setInterval(async () => {
    const raw = storage.getRaw() || {};
    const users = raw.users || {};
    for (const userId of Object.keys(users)) {
      const jobs = getJobs(userId).filter(j => j.active && j.nextRun && Date.now() >= j.nextRun);
      for (const job of jobs) {
        runJob(job).catch(() => {});
      }
    }
  }, 60000); // check every minute
}

module.exports = { init, createJob, getJobs, deleteJob, saveChatId, getChatId, startScheduler, MODES };
