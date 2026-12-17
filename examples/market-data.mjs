// node examples/market-data.mjs [network] [market]
import { OxlyClient } from '@oxly/sdk';

const [network = 'bsc-testnet', name = 'BNB/USDT'] = process.argv.slice(2);
const oxly = new OxlyClient(network);
const market = await oxly.market(name);
const ticker = await oxly.ticker(name);
console.log(market.symbol, 'last', market.formatPrice(ticker.last));

const book = await oxly.depth(name, 5);
for (const [price, amount] of book.asks.toReversed()) console.log('ask', market.formatPrice(price), market.formatAmount(amount));
for (const [price, amount] of book.bids) console.log('bid', market.formatPrice(price), market.formatAmount(amount));

const stream = oxly.stream();
stream.on('error', (e) => console.error(e.code, e.message));
stream.trades(name, (t) => console.log('trade', market.formatPrice(t.p), market.formatAmount(t.q)));
console.log('waiting for trades, Ctrl+C to stop');
