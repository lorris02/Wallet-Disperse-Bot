function getErrorMessage(errorLike) {
  if (!errorLike) return 'unknown error';
  if (typeof errorLike === 'string') return errorLike;
  return (
    errorLike.displayMessage ||
    errorLike.shortMessage ||
    errorLike.reason ||
    errorLike.error?.message ||
    errorLike.info?.error?.message ||
    errorLike.message ||
    String(errorLike)
  );
}

function normalizeErrorMessage(errorLike) {
  const original = getErrorMessage(errorLike).replace(/\s+/g, ' ').trim();
  const lower = original.toLowerCase();

  if (!original) return 'unknown error';
  if (lower.includes('insufficient funds') || lower.includes('intrinsic gas too low') || lower.includes('gas required exceeds allowance')) {
    return 'low gas or insufficient native token for gas';
  }
  if (lower.includes('balance too low after gas reserve')) return 'balance too low after gas reserve';
  if (lower.includes('balance too low')) return 'balance too low';
  if (lower.includes('nonce too low')) return 'nonce too low';
  if (lower.includes('replacement fee too low')) return 'replacement fee too low';
  if (lower.includes('already known')) return 'transaction already pending';
  if (lower.includes('user rejected')) return 'transaction rejected';
  if (lower.includes('timeout')) return 'rpc timeout while checking the chain';

  if (
    lower.includes('erc721incorrectowner') ||
    lower.includes('transfer from incorrect owner') ||
    lower.includes('caller is not token owner or approved') ||
    lower.includes('transfer caller is not owner nor approved') ||
    lower.includes('not owner nor approved') ||
    lower.includes('erc721insufficientapproval')
  ) {
    return 'NFT not in wallet or not approved';
  }

  if (
    lower.includes('erc721nonexistenttoken') ||
    lower.includes('nonexistent token') ||
    lower.includes('owner query for nonexistent token') ||
    lower.includes('invalid token id')
  ) {
    return 'NFT token does not exist';
  }

  if (
    lower.includes('safe transfer to non erc721receiver implementer') ||
    lower.includes('transfer to non erc721receiver implementer') ||
    lower.includes('erc721receiver')
  ) {
    return 'destination cannot receive this NFT';
  }

  if (
    lower.includes('erc1155') &&
    (lower.includes('insufficient balance') || lower.includes('exceeds balance'))
  ) {
    return 'NFT amount not in wallet';
  }

  const reverted = original.match(/execution reverted(?::\s*"?([^"]+?)"?)?(?:$| \()/i);
  if (reverted) {
    return reverted[1]?.trim() || 'transaction reverted on-chain';
  }

  return original;
}

function formatWalletIdList(ids) {
  return ids.length ? ids.join(', ') : 'none';
}

function uniqueSorted(values) {
  return [...new Set(values)].sort((a, b) => a - b);
}

function buildIssueLine(result) {
  const assetBits = [];
  if (result.collection) assetBits.push(result.collection);
  if (result.symbol && !assetBits.includes(result.symbol)) assetBits.push(result.symbol);
  if (result.tokenId != null) assetBits.push(`#${result.tokenId}`);
  const assetLabel = assetBits.length ? ` (${assetBits.join(' | ')})` : '';
  const message = normalizeErrorMessage(result.error || result.reason || 'failed');
  return `• Wallet ${result.walletIndex}${assetLabel}: ${message}`;
}

function buildGroupedWalletTokenIssueLines(results, includeSkipped) {
  const groups = new Map();

  for (const result of results) {
    if (result.walletIndex == null) continue;
    if (result.status !== 'fail' && !(includeSkipped && result.status === 'skip')) continue;

    const assetBits = [];
    if (result.collection) assetBits.push(result.collection);
    if (result.symbol && !assetBits.includes(result.symbol)) assetBits.push(result.symbol);
    const assetLabel = assetBits.length ? ` (${assetBits.join(' | ')})` : '';
    const message = normalizeErrorMessage(result.error || result.reason || 'failed');
    const key = `${result.status}|${result.walletIndex}|${assetLabel}|${message}`;
    const entry = groups.get(key) || {
      walletIndex: result.walletIndex,
      assetLabel,
      message,
      tokenIds: [],
    };

    if (result.tokenId != null) {
      entry.tokenIds.push(result.tokenId);
    }
    groups.set(key, entry);
  }

  return [...groups.values()]
    .sort((a, b) => a.walletIndex - b.walletIndex || a.message.localeCompare(b.message))
    .map((entry) => {
      const tokenIds = uniqueSorted(entry.tokenIds).map((tokenId) => `#${tokenId}`).join(', ');
      const tokenPart = tokenIds ? `${tokenIds} — ` : '';
      return `• Wallet ${entry.walletIndex}${entry.assetLabel}: ${tokenPart}${entry.message}`;
    });
}

function buildWalletOutcomeReport(results, { includeSkipped = false, maxDetailLines = 12, detailStyle = 'default' } = {}) {
  const perWallet = new Map();
  const issueLines = [];

  for (const result of results) {
    if (result.walletIndex == null) continue;
    const entry = perWallet.get(result.walletIndex) || { ok: 0, fail: 0, skip: 0 };
    if (result.status === 'ok') entry.ok += 1;
    if (result.status === 'fail') {
      entry.fail += 1;
      issueLines.push(buildIssueLine(result));
    }
    if (result.status === 'skip') {
      entry.skip += 1;
      if (includeSkipped) issueLines.push(buildIssueLine(result));
    }
    perWallet.set(result.walletIndex, entry);
  }

  const success = [];
  const lowGas = [];
  const partial = [];
  const failed = [];
  const skipped = [];

  for (const result of results) {
    if (result.walletIndex != null && result.status === 'skip' && result.reason === 'low gas or insufficient native token for gas') {
      lowGas.push(result.walletIndex);
    }
  }

  for (const [walletIndex, entry] of perWallet.entries()) {
    if (entry.fail > 0 && entry.ok > 0) partial.push(walletIndex);
    else if (entry.fail > 0) failed.push(walletIndex);
    else if (entry.ok > 0) success.push(walletIndex);
    else if (entry.skip > 0) skipped.push(walletIndex);
  }

  let text =
    `✅ Successful wallet IDs: ${formatWalletIdList(uniqueSorted(success))}\n` +
    `⚠️ Partial wallet IDs: ${formatWalletIdList(uniqueSorted(partial))}\n` +
    `❌ Failed wallet IDs: ${formatWalletIdList(uniqueSorted(failed))}` +
    (lowGas.length ? `\n⛽ Low gas (need ETH top-up): ${formatWalletIdList(uniqueSorted(lowGas))}` : '');

  if (includeSkipped) {
    text += `\n⏭ Skipped wallet IDs: ${formatWalletIdList(uniqueSorted(skipped))}`;
  }

  const uniqueIssueLines = (
    detailStyle === 'walletTokens'
      ? buildGroupedWalletTokenIssueLines(results, includeSkipped)
      : [...new Set(issueLines)]
  ).slice(0, maxDetailLines);
  if (uniqueIssueLines.length) {
    text += `\n\nIssue details:\n${uniqueIssueLines.join('\n')}`;
  }

  return text;
}

function buildDryRunOutcomeReport(results, { maxDetailLines = 20 } = {}) {
  const lines = [];
  const seen = new Set();

  for (const result of results) {
    if (!result || result.status !== 'dry-run') continue;
    const plan = result.plan || {};
    const walletLabel = result.walletIndex != null ? `Wallet ${result.walletIndex}` : 'Wallet';
    const assetBits = [];
    if (result.collection) assetBits.push(result.collection);
    if (result.symbol && !assetBits.includes(result.symbol)) assetBits.push(result.symbol);
    if (result.tokenId != null) assetBits.push(`#${result.tokenId}`);
    const assetLabel = assetBits.length ? ` (${assetBits.join(' | ')})` : '';
    const details = [];
    if (plan.from) details.push(`from ${plan.from}`);
    if (plan.to) details.push(`to ${plan.to}`);
    if (plan.tokenId != null && String(plan.tokenId) !== String(result.tokenId ?? '')) {
      details.push(`token ${plan.tokenId}`);
    }
    if (plan.amount != null) details.push(`amount ${plan.amount}${plan.symbol ? ` ${plan.symbol}` : ''}`);
    else if (result.tokenId != null) details.push(`tokenId #${result.tokenId}`);
    if (plan.estimatedGas != null) details.push(`estimated gas ${plan.estimatedGas}`);
    const line = `• ${walletLabel}${assetLabel}: ${plan.action || 'planned action'}${details.length ? ` (${details.join(', ')})` : ''}`;
    if (!seen.has(line)) {
      seen.add(line);
      lines.push(line);
    }
  }

  return lines.slice(0, maxDetailLines).join('\n');
}

module.exports = {
  normalizeErrorMessage,
  buildWalletOutcomeReport,
  buildDryRunOutcomeReport,
  formatWalletIdList,
  uniqueSorted,
};
