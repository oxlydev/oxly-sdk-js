// PRIVATE_KEY=0x... node examples/trade-evm.mjs [bsc-testnet|arb-sepolia]
// Places a sell far above the market and cancels it again.
import { OxlyClient } from '@oxly/sdk';
import { OxlyEvm } from '@oxly/sdk/evm';

const network = process.argv[2] ?? 'bsc-testnet';
const [name, amount] = network === 'bsc-testnet' ? ['BNB/USDT', '0.002'] : ['ETH/USDT', '0.001'];
const oxly = new OxlyClient(network);
const trader = await OxlyEvm.fromPrivateKey(oxly, process.env.PRIVATE_KEY);
await trader.login();

const market = await oxly.market(name);
const order = await trader.placeOrder({ market: name, side: 'sell', price: '90000', amount, expiresIn: 3600 });
console.log('placed', order.orderId, 'at', market.formatPrice(order.price));
console.log('status', (await oxly.waitForOrder(order.orderId)).status);

const { txHash, refund } = await trader.cancelOrder(order);
console.log('cancelled', txHash, 'refund', market.formatAmount(refund));
