import { invalid } from './errors.js';

export type NetworkType = 'evm' | 'solana';
export type Environment = 'testnet' | 'mainnet';
export type NetworkKey = 'bsc-testnet' | 'arb-sepolia' | 'sol-devnet' | 'bsc' | 'arbitrum' | 'solana';

export interface NetworkConfig {
	key: string;
	name: string;
	type: NetworkType;
	environment: Environment;
	/** EVM chain id. On Solana this is only a label used by the API (103 devnet, 101 mainnet). */
	chainId: number;
	/** REST base URL of this network. */
	apiUrl: string;
	wsUrl: string;
	/** REST base URL of the platform service (login, account, news), shared by every network of the environment. */
	platformUrl: string;
}

const make = (key: NetworkKey, name: string, type: NetworkType, environment: Environment, chainId: number, host: string): NetworkConfig => ({
	key, name, type, environment, chainId,
	apiUrl: `https://${host}`, wsUrl: `wss://${host}/ws`,
	platformUrl: environment === 'mainnet' ? 'https://api.oxly.xyz' : 'https://api-testnet.oxly.xyz',
});

/**
 * Known networks. Contract addresses are deliberately not listed: the SDK reads them from
 * `GET /api/v2/public/network`, so a redeployment never needs an SDK update.
 *
 * The mainnet entries hold the planned hosts; they start answering when Oxly launches on mainnet.
 */
export const NETWORKS: Readonly<Record<NetworkKey, NetworkConfig>> = Object.freeze({
	'bsc-testnet': make('bsc-testnet', 'BSC Testnet', 'evm', 'testnet', 97, 'bsc-testnet-api.oxly.xyz'),
	'arb-sepolia': make('arb-sepolia', 'Arbitrum Sepolia', 'evm', 'testnet', 421614, 'arb-testnet-api.oxly.xyz'),
	'sol-devnet': make('sol-devnet', 'Solana Devnet', 'solana', 'testnet', 103, 'sol-testnet-api.oxly.xyz'),
	bsc: make('bsc', 'BNB Smart Chain', 'evm', 'mainnet', 56, 'bsc-api.oxly.xyz'),
	arbitrum: make('arbitrum', 'Arbitrum One', 'evm', 'mainnet', 42161, 'arb-api.oxly.xyz'),
	solana: make('solana', 'Solana', 'solana', 'mainnet', 101, 'sol-api.oxly.xyz'),
});

/** A network key, or a full config (private deployment, changed host). */
export function resolveNetwork(network: NetworkKey | NetworkConfig): NetworkConfig {
	if (typeof network !== 'string') return network;
	const n = Object.hasOwn(NETWORKS, network) ? NETWORKS[network] : undefined;
	if (!n) throw invalid(`unknown network "${network}", use one of: ${Object.keys(NETWORKS).join(', ')}`);
	return n;
}
