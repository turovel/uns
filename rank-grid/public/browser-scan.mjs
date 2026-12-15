export async function scanWithBrowser(points, keywords, placeId, signal, onProgress, parallelism = 1) {
  const scans = keywords.map((keyword) => ({ keyword, total: points.length, points: new Array(points.length) }));
  const jobs = scans.flatMap((scan) => points.map((point, index) => ({ scan, point, index })));
  const controller = new AbortController();
  const running = AbortSignal.any([signal, controller.signal]);
  let next = 0;
  let done = 0;
  let error;

  function stop(message) {
    error = message;
    controller.abort();
  }

  async function worker() {
    try {
      while (!running.aborted && next < jobs.length) {
        const { scan, point, index } = jobs[next++];
        const response = await fetch('/api/browser-point', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...point, keyword: scan.keyword, placeId }),
          signal: running,
        });
        const result = await response.json();
        if (running.aborted) return;
        if (!response.ok) return stop(result.error || 'Сервер остановил браузерный замер.');
        if (!['ranked', 'not_found', 'error'].includes(result.status)) {
          return stop('Сервер прислал неполный результат браузерного замера.');
        }
        const placeIds = Array.isArray(result.placeIds) && result.placeIds.every(Boolean) ? result.placeIds : undefined;
        scan.points[index] = { ...point, status: result.status, rank: result.rank, placeIds, message: result.message };
        onProgress(++done, jobs.length);
        if (result.stop) return stop(result.message || 'Браузерный замер остановлен.');
      }
    } catch {
      if (!running.aborted) stop('Связь с локальным сервером прервалась.');
    }
  }

  await Promise.all(Array.from({ length: Math.min(parallelism, jobs.length) }, worker));
  for (const scan of scans) scan.points = scan.points.filter(Boolean);
  return { scans, error, cancelled: signal.aborted };
}
