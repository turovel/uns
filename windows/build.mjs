// Сборка установщика из чистого опубликованного коммита. Нужны Git, Node.js и .NET Framework 4.8.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('../', import.meta.url)));
const git = (...args) => execFileSync('git', args, { maxBuffer: 8 * 1024 * 1024 });
const ref = process.argv[2] ?? 'HEAD';
const revision = git('rev-parse', '--verify', ref + '^{commit}').toString().trim();
const listing = git('ls-tree', '-rz', revision).toString().split('\0').filter(Boolean);
const manifest = [revision];
for (const item of listing) {
  const [meta, name] = item.split('\t');
  if (name.startsWith('windows/') && !name.startsWith('windows/tools/')) continue;
  if (!/^100(644|755) blob /.test(meta) || !/^[a-zA-Z0-9._/-]+$/.test(name) ||
      /(^|\/)(\.env(?!\.example$)|\.git\/|hvac-runs\/|node_modules\/|\.rank-cache\/|\.\.\/)/.test(name)) {
    throw new Error('Неожиданный файл в сборке ' + name);
  }
  // GitHub применяет правила .gitattributes при упаковке архива.
  const blob = git('cat-file', 'blob', meta.split(' ')[2]);
  const bytes = name.endsWith('.cmd') ? Buffer.from(blob.toString().replace(/\r?\n/g, '\r\n')) : blob;
  manifest.push(createHash('sha256').update(bytes).digest('hex') + ' ' + name);
}
const temp = mkdtempSync(join(tmpdir(), 'uns-build-'));
const list = join(temp, 'files.txt');
writeFileSync(list, manifest.join('\n'));
const csc = join(process.env.WINDIR, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const testing = process.argv.includes('--test');
const output = testing ? join(temp, 'Verify.exe') : join('windows', 'UNS-Setup.exe');
execFileSync(csc, ['/nologo', '/optimize+', '/codepage:65001', '/platform:anycpu', '/target:' + (testing ? 'exe' : 'winexe'),
  '/out:' + output, '/win32manifest:' + join('windows', 'app.manifest'), '/resource:' + list + ',files',
  ...['System.Windows.Forms', 'System.Drawing', 'System.IO.Compression', 'System.IO.Compression.FileSystem', 'System.Management']
    .map(name => '/reference:' + name + '.dll'),
  join('windows', 'Installer.cs'), join('windows', testing ? 'Verify.cs' : 'Wizard.cs')], { stdio: 'inherit' });
console.log(output, revision, manifest.length - 1, 'files');
if (testing) execFileSync(output, [], { stdio: 'inherit' });
