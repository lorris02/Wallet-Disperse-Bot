# walletdisperse

Multi-chain Telegram bot for bulk token and NFT distribution. Supports native tokens, ERC-20s, and NFT batch transfers across EVM chains (Ethereum, Base, BSC, Polygon, Arbitrum, Optimism, Avalanche, Fantom, Monad) and Solana.

## Features
- Bulk disperse ETH/tokens to hundreds of wallets in one command
- NFT batch transfers with holder scanning
- Gas speed control: eco / slow / fast / turbo
- Dry-run mode for safe testing
- CSV wallet import
- Encrypted wallet storage
- Multi-user access control via Telegram user IDs
- Uses disperse.app contract for efficient EVM transfers

## Stack
- Node.js + ethers.js v6
- @solana/web3.js
- Telegraf (Telegram bot framework)
- SQLite session management

## Setup
```bash
cp .env.example .env
npm install
node bot.js
```
