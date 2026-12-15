import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { createApi, readWeeklyCards } from './api.mjs';
import { collectAssets } from './assets.mjs';
import { BROWSER_CONCURRENCY, browserParallelism, createBrowserScanner } from './browser-maps.mjs';
import { createBrowserGrid } from './browser-grid.mjs';
import { BROWSER_DEPTH, parsePlaceId } from './rank-grid.mjs';
import { WEEKLY_KEYWORDS } from './weekly-places.mjs';
import weeklyArea from './weekly-area.json' with { type: 'json' };

const host = '127.0.0.1';
const port = Number(process.env.PORT ?? 4310);
const browser = createBrowserScanner();
const cacheDirectory = new URL('./.rank-cache/', import.meta.url);
const cardIds = readWeeklyCards(process.env.WEEKLY_COMPARISON_CARDS).map(({ id }) => id);
const defaultId = parsePlaceId(process.env.WEEKLY_DEFAULT_PLACE_ID ?? '');
const browserGrid = await createBrowserGrid({
  points: weeklyArea.points,
  placeIds: [...new Set([...cardIds, defaultId].filter(Boolean))],
  directory: cacheDirectory,
  scanGroup: browser.scanGroup,
  concurrency: BROWSER_CONCURRENCY,
  depth: BROWSER_DEPTH,
});
const api = createApi({
  scanInBrowser: browser.scan,
  browserParallelism,
  browserGrid: browserGrid.serve,
  weeklyArea: { ...weeklyArea, keywords: WEEKLY_KEYWORDS, depth: BROWSER_DEPTH },
});
const assets = await collectAssets({ home: 'weekly.html' });

const server = createServer(async (incoming, outgoing) => {
  const authority = incoming.headers.host;
  if (authority !== `${host}:${port}` && authority !== `localhost:${port}`) {
    outgoing.writeHead(403).end();
    return;
  }

  const origin = `http://${authority}`;
  const url = new URL(incoming.url, origin);
  if (url.origin !== origin) {
    outgoing.writeHead(403).end();
    return;
  }

  if (!url.pathname.startsWith('/api/')) {
    const asset = assets.get(url.pathname);
    if (!asset || !['GET', 'HEAD'].includes(incoming.method)) {
      outgoing.writeHead(404).end();
      return;
    }
    outgoing.writeHead(200, { 'content-type': asset.type });
    outgoing.end(incoming.method === 'HEAD' ? undefined : asset.body);
    return;
  }

  const controller = new AbortController();
  outgoing.once('close', () => controller.abort());
  try {
    const request = new Request(url, {
      method: incoming.method,
      headers: incoming.headers,
      signal: controller.signal,
      ...(['GET', 'HEAD'].includes(incoming.method) ? {} : { body: Readable.toWeb(incoming), duplex: 'half' }),
    });
    const response = await api(request, process.env);
    if (outgoing.destroyed) return;
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    if (outgoing.destroyed) return;
    console.error(error.message);
    outgoing.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
    outgoing.end(JSON.stringify({ error: 'Ошибка сервера.' }));
  }
});

server.listen(port, host, () => {
  console.log(`Локальный ранг: http://${host}:${port}`);
  browserGrid.schedule();
});
server.on('close', () => {
  void browserGrid.close().then(browser.close);
});
