const { ethers } = require('ethers');
const { normalizeErrorMessage } = require('./resultUtils');

const OPENSEA_TRANSFER_HELPER_ADDRESS = '0x0000000000c2d145a2526bD8C716263bFeBe1A72';
const OPENSEA_CONDUIT_ADDRESS = '0x1E0049783F008A0085193E00003D00cd54003c71';
const OPENSEA_CONDUIT_KEY = '0x0000007b02230091a7ed01230072f7006a004d60a8d4e71d599b8104250f0000';
const ERC721_APPROVAL_ABI = [
  'function isApprovedForAll(address owner, address operator) view returns (bool)',
];
const ERC721_SETAPPROVAL_ABI = [
  'function setApprovalForAll(address operator, bool approved)',
];
const TRANSFER_HELPER_ABI = [
  'function bulkTransfer(((uint8 itemType,address token,uint256 identifier,uint256 amount)[] items,address recipient,bool validateERC721Receiver)[] items, bytes32 conduitKey) returns (bytes4 magicValue)',
];
const transferHelperSupportCache = new Map();

async function hasOpenSeaTransferHelper(provider) {
  const network = await provider.getNetwork();
  const cacheKey = network.chainId.toString();
  if (transferHelperSupportCache.has(cacheKey)) {
    return transferHelperSupportCache.get(cacheKey);
  }

  try {
    const code = await provider.getCode(OPENSEA_TRANSFER_HELPER_ADDRESS);
    const supported = Boolean(code && code !== '0x');
    transferHelperSupportCache.set(cacheKey, supported);
    return supported;
  } catch {
    return false;
  }
}

async function getOpenSeaBatchAvailability({ provider, contractAddress, ownerAddress }) {
  if (!await hasOpenSeaTransferHelper(provider)) {
    return { available: false, reason: 'OpenSea batch helper is not deployed on this network' };
  }

  try {
    const contract = new ethers.Contract(contractAddress, ERC721_APPROVAL_ABI, provider);
    const approved = await contract.isApprovedForAll(ownerAddress, OPENSEA_CONDUIT_ADDRESS);
    if (!approved) {
      return { available: false, reason: 'OpenSea conduit is not approved for this collection' };
    }
    return { available: true };
  } catch (e) {
    return { available: false, reason: normalizeErrorMessage(e) };
  }
}

async function batchTransferERC721ViaOpenSea({
  signer,
  contractAddress,
  tokenIds,
  destAddress,
  gasOverrides,
  validateERC721Receiver = true,
}) {
  const helper = new ethers.Contract(OPENSEA_TRANSFER_HELPER_ADDRESS, TRANSFER_HELPER_ABI, signer);
  return helper.bulkTransfer(
    [{
      items: tokenIds.map((tokenId) => ({
        itemType: 2,
        token: contractAddress,
        identifier: tokenId,
        amount: 1,
      })),
      recipient: destAddress,
      validateERC721Receiver,
    }],
    OPENSEA_CONDUIT_KEY,
    gasOverrides
  );
}

async function approveOpenSeaConduit({ signer, contractAddress, gasOverrides }) {
  const contract = new ethers.Contract(contractAddress, ERC721_SETAPPROVAL_ABI, signer);
  return contract.setApprovalForAll(OPENSEA_CONDUIT_ADDRESS, true, gasOverrides);
}

module.exports = {
  getOpenSeaBatchAvailability,
  batchTransferERC721ViaOpenSea,
  approveOpenSeaConduit,
};
