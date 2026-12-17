// KEYPAIR=~/.config/solana/id.json node examples/trade-solana.mjs
// Places a sell far above the market and cancels it again.
import { readFileSync } from 'node:fs';
import { Keypair } from '@solana/web3.js';
import { OxlyClient } from '@oxly/sdk';
import { OxlySolana } from '@oxly/sdk/solana';

const wallet = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.KEYPAIR, 'utf8'))));
const oxly = new OxlyClient('sol-devnet');
const trader = await OxlySolana.create({ client: oxly, wallet });
await trader.login();

const order = await trader.placeOrder({ market: 'TEST/USDC', side: 'sell', price: '900', amount: '0.01', expiresIn: 3600 });
console.log('placed', order.orderId, order.txHash);
console.log('status', (await oxly.waitForOrder(order.orderId)).status);
console.log('cancelled', (await trader.cancelOrder(order)).txHash);
