/**
 * In-memory session store for multi-step Telegram bot conversations.
 * Keyed by Telegram user ID. Sessions auto-expire after SESSION_TTL_MS of inactivity.
 */
const SESSION_TTL_MS = 10 * 60 * 1000; // 10 minutes

const sessions = new Map();
const lastActivity = new Map();

// Periodically clean up expired sessions (every 5 minutes)
setInterval(() => {
  const now = Date.now();
  for (const [userId, ts] of lastActivity.entries()) {
    if (now - ts > SESSION_TTL_MS) {
      sessions.delete(userId);
      lastActivity.delete(userId);
    }
  }
}, 5 * 60 * 1000).unref();

function touch(userId) {
  lastActivity.set(userId, Date.now());
}

function getSession(userId) {
  if (!sessions.has(userId)) sessions.set(userId, {});
  touch(userId);
  return sessions.get(userId);
}

function setSession(userId, data) {
  sessions.set(userId, { ...getSession(userId), ...data });
  touch(userId);
}

function clearSession(userId) {
  sessions.set(userId, {});
  lastActivity.delete(userId);
}

function startSession(userId, data = {}) {
  sessions.set(userId, { ...data });
  touch(userId);
}

module.exports = { getSession, setSession, clearSession, startSession };
