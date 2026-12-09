import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { deflateRawSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = await realpath(fileURLToPath(new URL('..', import.meta.url)));
const output = path.join(root, 'dist');

// Read only explicitly distributed files, including when building without Git.
async function releaseFiles() {
  const list = 'scripts/package-files.json';
  const readEntry = async name => {
    const file = path.join(root, name);
    if (!(await lstat(file)).isFile() || await realpath(file) !== file) {
      throw new Error(`发布文件必须是仓库内的普通文件：${name}`);
    }
    return { name, bytes: await readFile(file) };
  };
  const inventory = await readEntry(list);
  const names = JSON.parse(inventory.bytes);
  if (!Array.isArray(names) || new Set(names).size !== names.length || !names.includes(list) ||
    names.some(name => typeof name !== 'string' || !/^[\w./-]+$/.test(name) ||
      name.split('/').some(part => !part || part === '.' || part === '..'))) {
    throw new Error('发布文件清单无效。');
  }
  return Promise.all(names.map(name => name === list ? inventory : readEntry(name)));
}

const table = Array.from({ length: 256 }, (_, n) => {
  let crc = n;
  for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ crc >>> 1 : crc >>> 1;
  return crc >>> 0;
});
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = table[(crc ^ byte) & 255] ^ crc >>> 8;
  return (crc ^ 0xffffffff) >>> 0;
}

async function zip(name, entries) {
  const parts = [], central = [];
  let offset = 0;
  for (const entry of entries) {
    const fileName = Buffer.from(entry.name);
    const compressed = deflateRawSync(entry.bytes);
    const crc = crc32(entry.bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(8, 8); local.writeUInt16LE(33, 12); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(entry.bytes.length, 22); local.writeUInt16LE(fileName.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0); record.writeUInt16LE(20, 4); record.writeUInt16LE(20, 6);
    record.writeUInt16LE(0x800, 8); record.writeUInt16LE(8, 10); record.writeUInt16LE(33, 14);
    record.writeUInt32LE(crc, 16); record.writeUInt32LE(compressed.length, 20); record.writeUInt32LE(entry.bytes.length, 24);
    record.writeUInt16LE(fileName.length, 28); record.writeUInt32LE(offset, 42);
    parts.push(local, fileName, compressed); central.push(record, fileName);
    offset += local.length + fileName.length + compressed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  const bytes = Buffer.concat([...parts, directory, end]);
  await writeFile(path.join(output, name), bytes);
  return `${createHash('sha256').update(bytes).digest('hex')}  ${name}`;
}

const sourceFiles = await releaseFiles();
const manifest = JSON.parse(sourceFiles.find(entry => entry.name === 'extension/manifest.json').bytes);
const publicDocs = new Set(['README.md', 'README.en.md', 'VALIDATION.md', 'REVIEW.md', 'LICENSE', 'docs/RELEASING.md']);
const extensionFiles = sourceFiles.flatMap(entry => {
  if (entry.name.startsWith('extension/')) return [{ ...entry, name: entry.name.slice('extension/'.length) }];
  return publicDocs.has(entry.name) ? [entry] : [];
});
await mkdir(output, { recursive: true });
const extensionHash = await zip(`BookMarkSync-extension-${manifest.version}.zip`, extensionFiles);
const sourceHash = await zip(`BookMarkSync-source-${manifest.version}.zip`, sourceFiles);
await writeFile(path.join(output, 'SHA256SUMS.txt'), `${extensionHash}\n${sourceHash}\n`);
console.log(`已生成扩展包和源码包：${output}`);
