const { ethers } = require('ethers');

const DEFAULT_DISPERSE_STATE = {
  step: null,
  kind: null,
  network: null,
  tokenAddress: null,
  amountMode: null,
  amountInput: null,
  amountUsd: null,
  amountEach: null,
  walletCount: null,
  selectedWalletIds: null,
  selectedTabs: null,
  recipients: null,
  sourceWalletIndex: null,
  gasSpeed: null,
};

const DISPERSE_TOP_LEVEL_FIELDS = new Set([
  'kind',
  'network',
  'tokenAddress',
  'amountMode',
  'amountInput',
  'amountUsd',
  'amountEach',
  'walletCount',
  'selectedWalletIds',
  'selectedTabs',
  'recipients',
  'sourceWalletIndex',
  'gasSpeed',
  'tokenAddress',
  'disperseTokenAddress',
  'contract',
  'address',
  'input',
  'token',
]);

function createDisperseSessionState(overrides = {}) {
  const { disperse = {}, ...rest } = overrides;
  const session = {
    flow: 'disperse',
    ...rest,
    disperse: {
      ...DEFAULT_DISPERSE_STATE,
      ...disperse,
    },
  };

  for (const field of DISPERSE_TOP_LEVEL_FIELDS) {
    delete session[field];
  }

  if (rest.step !== undefined && session.disperse.step === null) {
    session.disperse.step = rest.step;
  }

  session.step = session.disperse.step || null;

  return session;
}

function createFreshDisperseSession(overrides = {}) {
  return createDisperseSessionState(overrides);
}

function getDisperseState(session) {
  return session?.disperse || null;
}

function setDisperseState(session, patch = {}) {
  const { step, srcIdx, flow, ...dispersePatch } = patch;
  return createDisperseSessionState({
    ...session,
    ...(flow !== undefined ? { flow } : {}),
    ...(step !== undefined ? { step } : {}),
    ...(srcIdx !== undefined ? { srcIdx } : {}),
    disperse: {
      ...DEFAULT_DISPERSE_STATE,
      ...(session?.disperse || {}),
      ...dispersePatch,
      ...(step !== undefined ? { step } : {}),
    },
  });
}

function setDisperseTokenAddress(session, tokenAddress) {
  return setDisperseState(session, {
    kind: 'erc20',
    tokenAddress,
  });
}

function setDisperseTokenAddressAndAdvance(session, tokenAddress) {
  return setDisperseState(session, {
    kind: 'erc20',
    tokenAddress,
    amountMode: 'usd',
    step: 'd:usd_amt',
  });
}

function setDisperseAmount(session, { amountInput = null, amountUsd = null, amountEach = null, amountMode = 'usd' } = {}) {
  return setDisperseState(session, {
    amountMode,
    amountInput,
    amountUsd,
    amountEach,
    step: 'd:tabs',
  });
}

function setDisperseRecipients(session, { walletCount = 0, recipients = [], selectedWalletIds = null } = {}) {
  return setDisperseState(session, {
    walletCount,
    recipients,
    selectedWalletIds,
    step: 'd:gas',
  });
}

function getDisperseTokenAddress(session) {
  return session?.disperse?.tokenAddress || null;
}

function getDisperseAmountInput(session) {
  return session?.disperse?.amountInput || session?.disperse?.amountUsd || session?.disperse?.amountEach || null;
}

function getDisperseExpectedInputType(session) {
  const step = session?.disperse?.step || session?.step;
  switch (step) {
    case 'd:erctok':
      return 'tokenAddress';
    case 'd:usd_amt':
    case 'd:raw_amt':
      return 'amount';
    case 'd:walletcount':
      return 'walletCount';
    case 'd:walletids':
      return 'walletIds';
    case 'd:addresses':
      return 'addresses';
    case 'd:gas':
      return 'gasSpeed';
    default:
      return 'unknown';
  }
}

function parseDisperseUsdAmountInput(text) {
  const raw = String(text ?? '').trim();
  if (!raw) {
    return { ok: false, amount: null, normalizedText: '' };
  }

  const stripped = raw.replace(/^\$/, '').replace(/\$$/, '').trim();
  if (!stripped || stripped.includes('$')) {
    return { ok: false, amount: null, normalizedText: stripped };
  }

  const amount = Number(stripped);
  if (!Number.isFinite(amount) || amount <= 0) {
    return { ok: false, amount: null, normalizedText: stripped };
  }

  return { ok: true, amount, normalizedText: stripped };
}

function parseDisperseTokenAmountInput(text) {
  const raw = String(text ?? '').trim();
  if (!raw) {
    return { ok: false, amount: null, normalizedText: '' };
  }

  if (raw.includes('$')) {
    return { ok: false, amount: null, normalizedText: raw };
  }

  const normalizedText = raw.replace(/,/g, '');
  const amount = Number(normalizedText);
  if (!Number.isFinite(amount) || amount <= 0) {
    return { ok: false, amount: null, normalizedText };
  }

  return { ok: true, amount, normalizedText };
}

function getDisperseWalletCount(session) {
  return session?.disperse?.walletCount || session?.disperse?.recipients?.length || 0;
}

function scrubDisperseStateForLog(disperse) {
  const state = disperse || {};
  const {
    tokenAddress,
    amountInput,
    amountUsd,
    amountEach,
    recipients,
    selectedWalletIds,
    ...rest
  } = state;

  return {
    ...rest,
    hasTokenAddress: Boolean(tokenAddress),
    recipientsCount: Array.isArray(recipients) ? recipients.length : 0,
    selectedWalletIdsCount: Array.isArray(selectedWalletIds) ? selectedWalletIds.length : 0,
    amountInputPresent: Boolean(amountInput || amountUsd || amountEach),
  };
}

function validateDispersePreflightState(session) {
  const disperse = getDisperseState(session);
  const kind = disperse?.kind || null;

  if (kind === 'native') {
    if (disperse?.tokenAddress) {
      return {
        ok: false,
        kind,
        error: 'BUG: native disperse attempted ERC-20 preflight',
      };
    }
    return { ok: true, kind };
  }

  if (kind === 'erc20') {
    const tokenAddress = disperse?.tokenAddress || null;
    if (!ethers.isAddress(tokenAddress || '')) {
      return {
        ok: false,
        kind,
        error: 'Invalid ERC-20 token address',
        state: scrubDisperseStateForLog(disperse),
      };
    }
    return {
      ok: true,
      kind,
      tokenAddress: ethers.getAddress(tokenAddress),
    };
  }

  return {
    ok: false,
    kind,
    error: 'Disperse kind is not set',
    state: scrubDisperseStateForLog(disperse),
  };
}

module.exports = {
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
};
