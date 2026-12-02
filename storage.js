const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'store.enc');

let _key = null;
let _cache = null;

function _normalizeUserId(userId) {
  if (userId === undefined || userId === null) return null;
  return String(userId);
}

function init(secret) {
  // Prefer a dedicated ENCRYPTION_SECRET env var over the bot token
  const keySource = process.env.ENCRYPTION_SECRET || secret;
  _key = crypto.createHash('sha256').update(keySource).digest();
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  _cache = _load();
}

function _defaultUser() {
  return { walletTabs: {}, mainWallets: [], autoJobs: [], userChatId: null, profiles: [], solanaWalletTabs: {}, solanaMainWallets: [] };
}

function _default() {
  return { users: {} };
}

function _load() {
  if (!fs.existsSync(DATA_FILE)) return _default();
  try {
    const buf = Buffer.from(fs.readFileSync(DATA_FILE, 'utf8'), 'base64');
    const iv = buf.subarray(0, 16);
    const tag = buf.subarray(16, 32);
    const ct = buf.subarray(32);
    const dec = crypto.createDecipheriv('aes-256-gcm', _key, iv);
    dec.setAuthTag(tag);
    return JSON.parse(dec.update(ct, null, 'utf8') + dec.final('utf8'));
  } catch (e) {
    console.error('Storage load error:', e.message);
    return _default();
  }
}

function _persist() {
  const plain = JSON.stringify(_cache);
  const iv = crypto.randomBytes(16);
  const enc = crypto.createCipheriv('aes-256-gcm', _key, iv);
  const ct = Buffer.concat([enc.update(plain, 'utf8'), enc.final()]);
  const tag = enc.getAuthTag();
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, Buffer.concat([iv, tag, ct]).toString('base64'), 'utf8');
  fs.renameSync(tmp, DATA_FILE);
}

function _ensureUser(userId) {
  const id = _normalizeUserId(userId);
  if (!id) return _defaultUser();

  if (!_cache.users) _cache.users = {};
  if (!_cache.users[id]) _cache.users[id] = _defaultUser();
  else {
    _cache.users[id].walletTabs ||= {};
    _cache.users[id].mainWallets ||= [];
    _cache.users[id].autoJobs ||= [];
    _cache.users[id].solanaWalletTabs ||= {};
    _cache.users[id].solanaMainWallets ||= [];
    _cache.users[id].profiles ||= [];
    if (!Object.prototype.hasOwnProperty.call(_cache.users[id], 'userChatId')) {
      _cache.users[id].userChatId = null;
    }
  }
  return _cache.users[id];
}

function getRaw() {
  return _cache;
}

function get(userId) {
  if (userId === undefined) return _cache;
  return _ensureUser(userId);
}

function set(data) {
  _cache = data;
  _persist();
}

function update(fn) {
  _cache = fn(_cache);
  _persist();
}

function getUser(userId) {
  return get(userId);
}

function setUser(userId, data) {
  const id = _normalizeUserId(userId);
  if (!id) throw new Error('userId is required');
  if (!_cache.users) _cache.users = {};
  _cache.users[id] = {
    ..._defaultUser(),
    ...data,
    walletTabs: data.walletTabs || {},
    mainWallets: data.mainWallets || [],
    autoJobs: data.autoJobs || [],
    userChatId: data.userChatId || null,
    solanaWalletTabs: data.solanaWalletTabs || {},
    solanaMainWallets: data.solanaMainWallets || [],
  };
  _persist();
}

function updateUser(userId, fn) {
  const id = _normalizeUserId(userId);
  if (!id) throw new Error('userId is required');
  const current = _ensureUser(id);
  const next = fn(current);
  _cache.users[id] = next || current;
  _persist();
}

module.exports = { init, get, set, update, getRaw, getUser, setUser, updateUser };
