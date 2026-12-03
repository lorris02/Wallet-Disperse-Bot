# Wallet Disperse Bot

Sending tokens or NFTs to hundreds of wallets one by one takes forever and costs a lot in gas. This Telegram bot does it in one command, across EVM chains (Ethereum, Base, BSC, Polygon, Arbitrum, Optimism, Avalanche, Fantom, Monad) and Solana.

> Always try a dry run first, and never share your `.env` or wallet keys.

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

## License

MIT, see [LICENSE](LICENSE).

---

[GitHub](https://github.com/lorris02) • [Portfolio](https://jonathanilori.com/) • [Email](mailto:ilorijonathan947@gmail.com)
