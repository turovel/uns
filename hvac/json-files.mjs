import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export async function readJson(path, fallback) {
  try {
    return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code === 'ENOENT' && arguments.length === 2) return fallback;
    throw error;
  }
}

export async function writeAtomic(path, content) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(tmp, content, 'utf8');
    await rename(tmp, path);
  } finally {
    await unlink(tmp).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

export function writeJson(path, value) {
  return writeAtomic(path, JSON.stringify(value, null, 2) + '\n');
}

export async function lockRun(folder) {
  await mkdir(folder, { recursive: true });
  const path = join(folder, 'run.lock');
  let handle;
  try {
    handle = await open(path, 'wx');
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const owner = await readJson(path, null).catch(() => null);
    if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0) throw new Error('Папка прогона занята другим процессом.');
    try {
      process.kill(owner.pid, 0);
    } catch (checkError) {
      if (checkError.code !== 'ESRCH') throw checkError;
      const recoveryPath = join(folder, 'run.lock.recovery');
      const recovery = await open(recoveryPath, 'wx');
      try {
        const current = await readJson(path, null);
        if (current?.pid !== owner.pid) throw new Error('Папка прогона уже открыта другим процессом.');
        await unlink(path);
        handle = await open(path, 'wx');
      } finally {
        await recovery.close();
        await unlink(recoveryPath);
      }
    }
    if (!handle) throw new Error('Этот прогон уже открыт процессом ' + owner.pid + '.');
  }
  await handle.writeFile(JSON.stringify({ pid: process.pid }));
  return async () => {
    await handle.close();
    await unlink(path);
  };
}
