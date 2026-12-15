import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { collectAssets } from './assets.mjs';

const [grid, api, assets] = await Promise.all([
  readFile(new URL('./rank-grid.mjs', import.meta.url), 'utf8'),
  readFile(new URL('./api.mjs', import.meta.url), 'utf8'),
  collectAssets(),
]);

const apiWithoutGridImport = api.replace(/^import [^\r\n]+['"]\.\/rank-grid\.mjs['"];\r?\n/, '');
if (apiWithoutGridImport === api) throw new Error('Не найдена строка импорта rank-grid.mjs.');

const bundle = Object.fromEntries([...assets].map(([route, { type, body }]) => [route, {
  type, body: body.toString('base64'),
}]));

const worker = `${grid}\n${apiWithoutGridImport}\nconst assets = ${JSON.stringify(bundle)};
const serveApi = createApi();

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith('/api/')) return serveApi(request, env);

    const asset = Object.hasOwn(assets, pathname) ? assets[pathname] : null;
    if (!asset || !['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 404 });

    const body = request.method === 'HEAD' ? null : Uint8Array.from(atob(asset.body), char => char.charCodeAt(0));
    return new Response(body, { headers: { 'content-type': asset.type } });
  },
};
`;

const output = new URL('./dist/', import.meta.url);
await Promise.all([
  mkdir(new URL('server/', output), { recursive: true }),
  mkdir(new URL('.openai/', output), { recursive: true }),
]);
await Promise.all([
  writeFile(new URL('server/index.js', output), worker),
  copyFile(new URL('./.openai/hosting.json', import.meta.url), new URL('.openai/hosting.json', output))
    .catch(error => { if (error.code !== 'ENOENT') throw error; }),
]);
