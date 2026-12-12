import { defineConfig } from 'vite';
import { resolve } from 'path';

export default defineConfig({
    resolve: {
        alias: [{ find: '@shared', replacement: resolve('./shared'), },],
    },
    build: {
        outDir: resolve('./src-tauri/resources/chrome-extension/dist'),
        emptyOutDir: false,
        target: 'chrome120',
        rollupOptions: {
            input: { content: resolve('./chrome-extension/src/content/index.ts'), },
            output: {
                entryFileNames: 'content.js',
                format: 'iife',
                name: 'MailAssistantContent',
            },
        },
    },
});
