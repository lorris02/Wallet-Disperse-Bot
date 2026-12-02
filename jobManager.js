const crypto = require('crypto');

const activeJobs = new Map();

function jobKey(chatId, userId) {
  return `${chatId || 'chat'}:${userId || 'user'}`;
}

function createJobToken(job) {
  return {
    id: job.id,
    chatId: job.chatId,
    userId: job.userId,
    type: job.type,
    isCancelled: () => job.cancelled,
    get cancelledAt() {
      return job.cancelledAt;
    },
    get reason() {
      return job.cancelReason;
    },
    recordCompleted: (count = 1) => {
      job.completedItems += count;
    },
    getCompleted: () => job.completedItems,
    onCancel: (handler) => {
      if (typeof handler !== 'function') return () => {};
      if (job.cancelled) {
        handler(job.cancelReason);
        return () => {};
      }
      job.cancelHandlers.add(handler);
      return () => job.cancelHandlers.delete(handler);
    },
  };
}


function startJob({ chatId, userId, type }) {
  const key = jobKey(chatId, userId);
  const existing = activeJobs.get(key);
  if (existing && !existing.finished) return null;

  const job = {
    id: `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`,
    key,
    chatId,
    userId,
    type,
    startedAt: new Date(),
    cancelled: false,
    cancelledAt: null,
    cancelReason: null,
    finished: false,
    completedItems: 0,
    cancelHandlers: new Set(),
  };
  job.token = createJobToken(job);
  activeJobs.set(key, job);
  console.log(`[job] started jobId=${job.id} chatId=${chatId} userId=${userId} type=${type}`);
  return job;
}

function getActiveJob({ chatId, userId }) {
  const job = activeJobs.get(jobKey(chatId, userId));
  return job && !job.finished ? job : null;
}

function cancelJob({ chatId, userId, reason = 'Operation cancelled by user' }) {
  const job = getActiveJob({ chatId, userId });
  if (!job) return null;
  if (!job.cancelled) {
    job.cancelled = true;
    job.cancelledAt = new Date();
    job.cancelReason = reason;
    console.log(
      `[job] cancelled jobId=${job.id} chatId=${chatId} userId=${userId} type=${job.type} cancelledAt=${job.cancelledAt.toISOString()} completed=${job.completedItems}`
    );
    for (const handler of job.cancelHandlers) {
      try {
        handler(job.cancelReason);
      } catch (error) {
        console.error(`[job] cancel handler failed jobId=${job.id}: ${error.message}`);
      }
    }
    job.cancelHandlers.clear();
  }
  return job;
}

function finishJob(job, { completedItems } = {}) {
  if (!job || job.finished) return;
  if (completedItems != null) job.completedItems = completedItems;
  job.finished = true;
  job.cancelHandlers.clear();
  activeJobs.delete(job.key);
  console.log(
    `[job] finished jobId=${job.id} chatId=${job.chatId} userId=${job.userId} type=${job.type} cancelled=${job.cancelled} completed=${job.completedItems}`
  );
}

module.exports = {
  startJob,
  getActiveJob,
  cancelJob,
  finishJob,
};
