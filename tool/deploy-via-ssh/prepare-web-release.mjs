import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import sharp from 'sharp';

const [next, current, release, profile] = process.argv.slice(2);
if (!/^[a-f0-9]{32}$/.test(release) || !/^[a-z0-9_.-]{1,64}$/i.test(profile)) {
  throw Error('Web 发布 ID 或 Profile 无效');
}
const desktop = join(dirname(next), 'desktop');
const desktopUpdate = await readFile(join(desktop, 'desktop-update.json'), 'utf8').catch(error => {
  if (error.code !== 'ENOENT') throw error;
});
if (desktopUpdate) {
  const info = JSON.parse(desktopUpdate);
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(join(desktop, 'CodexCH.exe'))) {
    hash.update(chunk);
    size += chunk.length;
  }
  if (info.profile !== profile || !/^\d{8}\.\d{6}\.\d{3}$/.test(info.build) ||
      !/^[A-Za-z0-9+/]{512}$/.test(info.signature) || info.sha256 !== hash.digest('hex') || info.size !== size) {
    throw Error('桌面客户端发布信息与安装包不一致。');
  }
  console.log('桌面客户端编译版本号', info.build, 'SHA-256', info.sha256);
}
const web_build_id = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Singapore' }).format(new Date()).replaceAll('-', '') + '-' + release;
const assetName = /^assets\/[\w.-]+-[\w-]{8}\.[\w]+$/;
const manifest = JSON.parse(await readFile(join(next, '.vite/manifest.json'), 'utf8'));
const core = new Set();
function addEntry(name) {
  const entry = manifest[name];
  if (!entry || core.has(entry.file)) return;
  for (const asset of [entry.file, ...(entry.css ?? []), ...(entry.assets ?? [])]) core.add(asset);
  for (const dependency of entry.imports ?? []) addEntry(dependency);
}
for (const name of Object.keys(manifest)) if (manifest[name].isEntry) addEntry(name);
const fileNames = (await readdir(join(next, 'assets'))).map(name => 'assets/' + name).filter(name => assetName.test(name));
const hashes = {};
for (const name of fileNames) {
  const hash = createHash('sha256');
  for await (const data of createReadStream(join(next, name))) hash.update(data);
  hashes['/' + name] = 'sha256-' + hash.digest('base64');
}
if (!core.size || [...core].some(asset => !hashes['/' + asset])) throw Error('Web 启动资源不完整');
let previous = [];
try {
  const info = JSON.parse(await readFile(join(current, 'web-release.json'), 'utf8'));
  previous = info.history.slice(0, 4);
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  const legacy = await readdir(join(current, 'assets')).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  if (legacy.length) previous = [{ id: 'legacy', files: legacy.map(name => 'assets/' + name).filter(name => assetName.test(name)) }];
}
const known = new Set(fileNames);
for (const { files } of previous) for (const file of files) {
  if (!assetName.test(file)) throw Error('旧 Web 资源清单无效');
  if (known.has(file)) continue;
  await mkdir(dirname(join(next, file)), { recursive: true });
  await copyFile(join(current, file), join(next, file));
  known.add(file);
}
const history = [{ id: web_build_id, files: fileNames }, ...previous];
const index = join(next, 'index.html');
const html = (await readFile(index, 'utf8')).replace('</head>', '<meta name="codex-web-build" content="' + web_build_id + '"></head>');
await writeFile(index, html);
hashes['/'] = 'sha256-' + createHash('sha256').update(html).digest('base64');
const worker = await readFile(new URL('./service-worker.js', import.meta.url), 'utf8');
await writeFile(join(next, 'service-worker.js'), 'const release = ' + JSON.stringify({
  id: web_build_id, hashes, core: [...core].map(asset => '/' + asset).concat('/'), keep: history.map(entry => entry.id),
}) + ';\n' + worker);
const title = 'Codex 托儿所 (' + profile + ')';
const icons = await Promise.all([192, 512].map(async size => {
  const file = 'pwa-icon-' + size + '.png';
  await sharp(join(next, 'favicon.png')).resize(size, size).png().toFile(join(next, file));
  return { src: '/' + file, sizes: size + 'x' + size, type: 'image/png' };
}));
await writeFile(join(next, 'manifest.webmanifest'), JSON.stringify({
  id: '/', name: title, short_name: title, start_url: '/', scope: '/', display: 'standalone',
  background_color: '#f5f8fd', theme_color: '#e1e9f5',
  icons,
}));
await writeFile(join(next, 'web-release.json'), JSON.stringify({ web_build_id, profile, history }));
