import { copyFileSync } from 'node:fs';
import { readdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'src-tauri', 'resources', 'chrome-extension', 'dist');
for (const name of readdirSync(outDir)) {
    if (name.endsWith('.svg') || name.startsWith('.')) {
        rmSync(join(outDir, name), { recursive: true, force: true, });
    }
}
copyFileSync(join(root, 'chrome-extension', 'src', 'manifest.json'), join(outDir, 'manifest.json'));
copyFileSync(join(root, 'chrome-extension', 'sidepanel.html'), join(outDir, 'sidepanel.html'));
process.stdout.write('Chrome extension assets ready\n');
