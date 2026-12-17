# Oxly SDK for TypeScript

Oxly is an exchange with a real order book that lives on chain: orders wait in a smart contract and your funds never pass
through a company account. This SDK reads the market, streams it live and trades straight from your own wallet.

Works in Node.js 20+ and in the browser, with ES modules and CommonJS. Also available for [Python](https://github.com/oxlydev/oxly-sdk-python) · [Go](https://github.com/oxlydev/oxly-sdk-go).

> Oxly runs on testnets today: tokens have no value, and it is the right moment to build.

## Install

```bash
npm install @oxly/sdk
npm install viem              # to trade on BSC and Arbitrum
npm install @solana/web3.js   # to trade on Solana
```

## Read the market

No account and no key needed.

```ts
import { OxlyClient } from '@oxly/sdk';

const oxly = new OxlyClient('bsc-testnet');

const market = await oxly.market('BNB/USDT');
const ticker = await oxly.ticker('BNB/USDT');
console.log('last price', market.formatPrice(ticker.last));

const book = await oxly.depth('BNB/USDT', 10);
for (const [price, amount] of book.asks) console.log(market.formatPrice(price), market.formatAmount(amount));
```

## Trade on BSC and Arbitrum

```ts
import { OxlyClient } from '@oxly/sdk';
import { OxlyEvm } from '@oxly/sdk/evm';

const oxly = new OxlyClient('arb-sepolia');
const trader = await OxlyEvm.fromPrivateKey(oxly, process.env.PRIVATE_KEY as `0x${string}`);

const order = await trader.placeOrder({ market: 'ETH/USDT', side: 'buy', price: '1500', amount: '0.01' });
console.log(order.orderId, order.txHash);

await trader.cancelOrder(order);
```

When the exchange may not use your token yet, the SDK sends an approval first, for this order's amount only. Pass
`{ approve: 'max' }` to approve once, or `{ approve: 'never' }` to handle it yourself.

In a browser, use the connected wallet:

```ts
const trader = await OxlyEvm.create({ client: oxly, wallet: walletClient });   // a viem WalletClient
```

## Trade on Solana

```ts
import { Keypair } from '@solana/web3.js';
import { OxlyClient } from '@oxly/sdk';
import { OxlySolana } from '@oxly/sdk/solana';

const oxly = new OxlyClient('sol-devnet');
const trader = await OxlySolana.create({ client: oxly, wallet: keypair });     // or a wallet adapter (Phantom, Solflare…)

const order = await trader.placeOrder({ market: 'TEST/USDC', side: 'sell', price: '150', amount: '0.1' });
await trader.cancelOrder(order);
```

One signature, no approval. `trader.settle('TEST/USDC')` collects unclaimed balances.

## Trade without gas

On BSC you can sign an order and let Oxly send it. You pay with OXG, which you earn by staking OXLY. If OXG runs short, the
rest is paid in OXLY, and `maxOxlyFee` caps that. `0n` means OXG only.

```ts
if (await trader.relay.available()) {
  const order = await trader.relay.placeOrder(
    { market: 'BTCB/USDT', side: 'buy', price: '60000', amount: '0.001' },
    { maxOxlyFee: 25n * 10n ** 18n },   // at most 25 OXLY
  );
  await trader.relay.cancelOrder(order);
}
```

## Your orders and trades

Signing in is a signature, not a transaction. One login works on every network for 24 hours.

```ts
await trader.login();

const open = await oxly.orders({ state: 'wait' });
const trades = await oxly.userTrades({ market: 'ETH/USDT' });
const filled = await oxly.waitForOrder(order.orderId, { status: ['FILLED'] });
```

## Live data

```ts
const stream = oxly.stream();

stream.trades('ETH/USDT', (t) => console.log(t.p, t.q));
stream.depth('ETH/USDT', (book) => console.log(book.bids[0], book.asks[0]));   // a full snapshot every time
stream.orders(trader.address, (e) => console.log(e));                          // needs a login
stream.on('reconnect', () => { /* reload over REST what you may have missed */ });
stream.on('error', (e) => console.error(e.code, e.message));

stream.close();
```

The stream reconnects by itself and subscribes again.

Browsers and Node.js 22+ have WebSocket built in. On Node.js 20, install `ws` and hand it over:

```ts
import { WebSocket } from 'ws';

const stream = oxly.stream({ WebSocket });
```

## Networks

| Key | Network | Status |
| --- | --- | --- |
| `bsc-testnet` | BNB Smart Chain testnet | live |
| `arb-sepolia` | Arbitrum Sepolia | live |
| `sol-devnet` | Solana devnet | live |
| `bsc`, `arbitrum`, `solana` | Mainnet | not launched yet |

The mainnet entries are ready in the SDK, so going live will be a change of one word in your code. Until Oxly launches on
mainnet, calls to them fail with `network_error`.

You never configure contract addresses. The SDK reads them from the network you picked, and refuses to work when the server
turns out to serve a different chain.

## Prices and amounts

Write prices and amounts the way people do: `"650.25"`, `"0.1"`. A price is the quote token per one base token.

* They are **strings**, never floating point numbers. `0.1 + 0.2` has no place in an order.
* The SDK checks precision and minimums before it sends anything. It never rounds your order silently: use `market.roundPrice()` and `market.roundAmount()` when you want that.
* Values that come back from the API are raw integers in text form. Turn them into text with `market.formatPrice()` and `market.formatAmount()`. A `bigint` you pass in is taken as raw.

## Errors

Every failure has a stable `code`. It is the API's code, the exact name of the contract's error, or one of the SDK's own.

```ts
import { OxlyError } from '@oxly/sdk';

try {
  await trader.placeOrder(request);
} catch (e) {
  if (e instanceof OxlyError && e.code === 'OrderValueBelowMinimum') console.log('a little more, please');
  else throw e;
}
```

| Code | Meaning |
| --- | --- |
| `InvalidPricePrecision`, `InvalidAmountPrecision` | more decimals than the market allows |
| `OrderValueBelowMinimum`, `AmountBelowMinimum` | the order is too small |
| `ERC20InsufficientBalance`, `insufficient_funds` | not enough tokens, or not enough coins for gas |
| `OrderNotFound`, `NotYourOrder` | nothing to cancel |
| `TooManyOrders` | 24 open orders in this market (Solana) |
| `not_logged_in`, `unauthorized` | log in first, or again after 24 hours |
| `rate_limited`, `timeout`, `network_error`, `rpc_error` | temporary, reads were already repeated |
| `receipt_timeout` | **the transaction was sent** but is not confirmed yet: look at its hash before you try again |
| `tx_expired` | Solana dropped the transaction, sending a new one is safe |

Reads are repeated after a temporary failure. Orders never are, so a network problem cannot turn one order into two.

## Good to know

* **Orders expire.** The default is 30 days and the maximum is 365.
* **The older order is the maker.** A trade always happens at the maker's price, so a buy above the best ask fills at the ask.
* **The fee is 0.10 %** for maker and taker, taken from what you receive. Selling and buying cost nothing extra up front.
* **Your funds stay in the contract** only while an order is open. Cancelling works even when trading is paused.
* **Solana** allows 24 open orders per wallet and market. When a book is full, the worst-priced order makes room for a better
  one. Its owner gets the money back as an unclaimed balance, which `settle` collects.
* **Rate limit:** 100 requests per second per IP. Prefer the stream over polling.

## Examples

Runnable programs are in [`examples/`](examples). `npm test` runs the unit tests, and `npm run test:live` trades on the testnets
with your own test wallets.

## Security

Your private key stays in your process and only signs. Use a separate wallet for a bot, keep its key in an environment
variable or a secret manager, and never commit it.

Found a vulnerability? Please report it privately through
[GitHub security advisories](https://github.com/oxlydev/oxly-sdk-js/security/advisories/new).

## License

MIT
