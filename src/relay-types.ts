/** EIP-712 types of the OxlyRelayer contract and EIP-2612 permits. */
export const PLACE_ORDER_TYPES = {
	PlaceOrder: [
		{ name: 'trader', type: 'address' }, { name: 'side', type: 'uint8' },
		{ name: 'baseToken', type: 'address' }, { name: 'quoteToken', type: 'address' },
		{ name: 'price', type: 'uint256' }, { name: 'amount', type: 'uint256' },
		{ name: 'nonce', type: 'uint256' }, { name: 'expiry', type: 'uint256' },
		{ name: 'maxFeePerGas', type: 'uint256' }, { name: 'deadline', type: 'uint256' },
	],
} as const;
export const CANCEL_ORDER_TYPES = {
	CancelOrder: [
		{ name: 'trader', type: 'address' }, { name: 'orderId', type: 'bytes32' },
		{ name: 'maxFeePerGas', type: 'uint256' }, { name: 'deadline', type: 'uint256' },
	],
} as const;
export const PERMIT_TYPES = {
	Permit: [
		{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' },
		{ name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' },
	],
} as const;
