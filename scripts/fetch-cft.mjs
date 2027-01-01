import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const version = readFileSync(join(root, 'cft.version'), 'utf8').trim();
if (!/^\d+\.\d+\.\d+\.\d+$/.test(version)) throw new Error('cft.version 版本号无效');
const arch = process.arch === 'arm64' ? 'mac-arm64' : 'mac-x64';
const file = `chrome-${arch}-${version}.zip`;
const targetDir = join(root, 'src-tauri', 'resources', 'cft');
const target = join(targetDir, file);

mkdirSync(targetDir, { recursive: true });
if (existsSync(target)) {
    process.stdout.write(`CfT already cached: ${target}\n`);
    process.exit(0);
}

const temp = `${target}.${process.pid}.download`;
const validZip = (path) => spawnSync('unzip', ['-tq', path], { stdio: 'ignore' }).status === 0;
try {
    const cached = ['debug', 'release']
        .map((profile) => join(root, 'src-tauri', 'target', profile, 'resources', 'cft', file))
        .find((path) => existsSync(path) && validZip(path));
    if (cached) {
        process.stdout.write(`Restoring CfT from ${cached}\n`);
        copyFileSync(cached, temp);
    } else {
        const url = `https://storage.googleapis.com/chrome-for-testing-public/${version}/${arch}/chrome-${arch}.zip`;
        process.stdout.write(`Downloading ${url}\n`);
        const curl = spawnSync('curl', ['-fL', '--retry', '3', '--connect-timeout', '15', '-o', temp, url], { stdio: 'inherit' });
        if (curl.status !== 0 || !validZip(temp)) throw new Error(`CfT ${version} 下载或校验失败`);
    }
    renameSync(temp, target);
    process.stdout.write(`CfT ready: ${target}\n`);
} finally {
    rmSync(temp, { force: true });
}
