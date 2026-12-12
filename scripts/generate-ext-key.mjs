import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const keyPath = join(root, '.mail-extension-key');
const manifestPath = join(root, 'chrome-extension', 'src', 'manifest.json');

if (!existsSync(keyPath)) {
    const tempDir = mkdtempSync(join(tmpdir(), 'mail-ext-key-'));
    try {
        const privateKey = join(tempDir, 'mail-ext.pem');
        const publicKey = join(tempDir, 'mail-ext.pub');
        spawnSync('openssl', ['genrsa', '-out', privateKey, '2048'], { stdio: 'ignore' });
        spawnSync('openssl', ['rsa', '-in', privateKey, '-pubout', '-outform', 'DER', '-out', publicKey], { stdio: 'ignore' });
        const base64 = readFileSync(publicKey).toString('base64');
        writeFileSync(keyPath, base64);
    }
    finally {
        rmSync(tempDir, { recursive: true, force: true, });
    }
}

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const key = readFileSync(keyPath, 'utf8').trim();
manifest.key = key;
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 4)}\n`);
copyFileSync(manifestPath, join(root, 'src-tauri', 'resources', 'chrome-extension', 'dist', 'manifest.json'));
process.stdout.write('Chrome extension key generated\n');
