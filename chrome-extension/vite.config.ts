import { defineConfig } from 'vite';
import { resolve } from 'path';

const outDir = resolve('./src-tauri/resources/chrome-extension/dist');

export default defineConfig({
    resolve: {
        alias: [{ find: '@shared', replacement: resolve('./shared'), },],
    },
    build: {
        outDir,
        emptyOutDir: true,
        target: 'chrome120',
        rollupOptions: {
            input: {
                background: resolve('./chrome-extension/src/background/index.ts'),
                sidepanel: resolve('./chrome-extension/src/sidepanel/index.ts'),
            },
            output: {
                entryFileNames: '[name].js',
                format: 'es',
            },
        },
    },
});
