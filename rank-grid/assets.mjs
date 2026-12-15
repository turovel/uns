import { readdir, readFile } from 'node:fs/promises';
import { extname } from 'node:path';

const types = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

async function* walk(directory, base = '') {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const relative = `${base}${entry.name}`;
    if (entry.isDirectory()) yield* walk(new URL(`${entry.name}/`, directory), `${relative}/`);
    if (entry.isFile()) yield [relative, new URL(entry.name, directory)];
  }
}

export async function collectAssets({ home = 'index.html' } = {}) {
  const assets = new Map();
  for await (const [file, url] of walk(new URL('./public/', import.meta.url))) {
    const type = types[extname(file)];
    if (type) assets.set(`/${file}`, { type, body: await readFile(url) });
  }
  const homePage = assets.get(`/${home}`);
  if (!homePage) throw new Error(`В public отсутствует ${home}.`);
  assets.set('/', homePage);
  const sharedGrid = await readFile(new URL('./rank-grid.mjs', import.meta.url));
  assets.set('/rank-grid.mjs', { type: types['.mjs'], body: sharedGrid });
  return assets;
}
