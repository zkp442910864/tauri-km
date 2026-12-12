import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const version = readFileSync(join(root, 'cft.version'), 'utf8').trim();
const source = 'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json';
const arch = process.arch === 'arm64' ? 'mac-arm64' : 'mac-x64';
const targetDir = join(root, 'src-tauri', 'resources', 'cft');
const target = join(targetDir, `chrome-${arch}-${version}.zip`);

mkdirSync(targetDir, { recursive: true });
if (existsSync(target)) {
    process.stdout.write(`CfT already cached: ${target}\n`);
    process.exit(0);
}

const metadataPath = join(targetDir, 'last-known-good-versions.json');
const metadata = spawnSync('curl', ['-fsSL', '--retry', '3', '-o', metadataPath, source], { stdio: 'inherit' });
if (metadata.status !== 0) {
    throw new Error('无法获取 CfT 版本信息');
}
const data = JSON.parse(readFileSync(metadataPath, 'utf8'));
const download = data.channels.Stable.downloads.chrome.find((item) => item.platform === arch);
if (!download) {
    throw new Error(`找不到 ${arch} 的 CfT 下载地址`);
}
if (!download.url.includes(`/${version}/`)) {
    throw new Error(`cft.version(${version}) 与官方 Stable(${download.url}) 不一致，请更新版本号`);
}

process.stdout.write(`Downloading ${download.url}\n`);
const temp = `${target}.download`;
const curl = spawnSync('curl', ['-fL', '--retry', '3', '-o', temp, download.url], { stdio: 'inherit' });
if (curl.status !== 0) {
    throw new Error('CfT 下载失败');
}
const rename = spawnSync('mv', [temp, target], { stdio: 'inherit' });
if (rename.status !== 0) {
    throw new Error('CfT 文件写入失败');
}
process.stdout.write(`CfT ready: ${target}\n`);
