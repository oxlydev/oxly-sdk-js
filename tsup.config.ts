import { defineConfig } from 'tsup';
export default defineConfig({
	entry: { index: 'src/index.ts', evm: 'src/evm.ts', solana: 'src/solana.ts' },
	format: ['esm', 'cjs'], dts: true, clean: true, sourcemap: false, splitting: true, target: 'es2022',
});
