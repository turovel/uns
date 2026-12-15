using System;
using System.IO;
using System.IO.Compression;
using System.Diagnostics;
using System.Text;
using System.Text.RegularExpressions;
using System.Net;
using System.Linq;
using System.Management;
using System.Reflection;
using System.Security.Cryptography;
using System.Collections.Generic;
using System.Threading.Tasks;
using System.Windows.Forms;

internal sealed class Installer
{
    internal static readonly string Local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
    internal static readonly string GoogleProfile = Path.Combine(Local, "GoogleMapsReviewExport", "Chrome");
    internal readonly string Root, App, Revision;
    internal string EnvFile { get { return Path.Combine(App, ".env"); } }
    internal string Node, Codex;
    private readonly Action<string> status;
    private readonly Dictionary<string,string> files = new Dictionary<string,string>();
    private readonly string arch = Environment.GetEnvironmentVariable("PROCESSOR_ARCHITECTURE") == "ARM64" ? "arm64" : "x64";

    internal Installer(string root, Action<string> notify)
    {
        Root = root;
        App = Path.Combine(root, "app");
        status = notify;
        ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
        using (var input = new StreamReader(Assembly.GetExecutingAssembly().GetManifestResourceStream("files"))) {
            Revision = input.ReadLine();
            string line;
            while ((line = input.ReadLine()) != null) files.Add(line.Substring(65), line.Substring(0,64));
        }
    }

    internal static string Quote(string s) { return "\"" + s + "\""; }

    static string Hash(string path)
    {
        using (var sha = SHA256.Create())
        using (var stream = File.OpenRead(path))
            return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
    }

    static string Find(string name)
    {
        foreach (var item in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';')) {
            string dir = item.Trim().Trim('"');
            if (dir.Length < 3 || !Path.IsPathRooted(dir)) continue;
            try {
                var path = Path.Combine(dir, name);
                if (File.Exists(path)) return path;
            } catch (ArgumentException) {}
        }
        return null;
    }

    internal static string Chrome()
    {
        foreach (var folder in new[]{Environment.SpecialFolder.ProgramFiles, Environment.SpecialFolder.ProgramFilesX86,
                                    Environment.SpecialFolder.LocalApplicationData}) {
            var path = Path.Combine(Environment.GetFolderPath(folder), "Google", "Chrome", "Application", "chrome.exe");
            if (File.Exists(path)) return path;
        }
        return Find("chrome.exe");
    }

    internal static bool ProfileOpen()
    {
        try {
            using (var searcher = new ManagementObjectSearcher("SELECT CommandLine FROM Win32_Process WHERE Name='chrome.exe'"))
            using (var results = searcher.Get()) {
                foreach (ManagementObject row in results) {
                    var command = row["CommandLine"] as string;
                    if (command != null && command.IndexOf(GoogleProfile, StringComparison.OrdinalIgnoreCase) >= 0) return true;
                }
            }
        } catch (ManagementException) {} catch (UnauthorizedAccessException) {}
        return false;
    }

    internal static void OpenMaps()
    {
        Process.Start(new ProcessStartInfo(Chrome(), "--user-data-dir=" + Quote(GoogleProfile) +
            " --no-first-run --no-default-browser-check --new-window https://www.google.com/maps/") { UseShellExecute = false });
    }

    // Не используем командную оболочку для npm, логина и чтения конфигурации.
    internal string Run(string exe, string arguments, string dir, bool visible = false, bool required = true)
    {
        var info = new ProcessStartInfo(exe, arguments) {
            WorkingDirectory = dir, UseShellExecute = false, CreateNoWindow = !visible,
            RedirectStandardOutput = !visible, RedirectStandardError = !visible
        };
        foreach (string key in new[]{"OPENAI_API_KEY","CODEX_API_KEY","OPENROUTER_API_KEY","EXPLABS_API_KEY",
                                     "GOOGLE_MAPS_BROWSER_KEY","GOOGLE_PLACES_API_KEY"})
            info.EnvironmentVariables.Remove(key);
        if (Node != null) info.EnvironmentVariables["PATH"] = Path.GetDirectoryName(Node) + ";" + info.EnvironmentVariables["PATH"];
        using (var p = Process.Start(info)) {
            var stdout = visible ? null : p.StandardOutput.ReadToEndAsync();
            var stderr = visible ? null : p.StandardError.ReadToEndAsync();
            p.WaitForExit();
            string output = visible ? "" : (stdout.Result + "\n" + stderr.Result).Trim();
            if (p.ExitCode == 0) return output;
            if (!required) return "";
            string hint = output.Split('\n').FirstOrDefault(s => s.Contains("npm error code")) ?? "";
            throw new Exception(Path.GetFileName(exe) + " завершился с кодом " + p.ExitCode + ". " + hint);
        }
    }

    internal void GetChrome()
    {
        if (Chrome() != null) return;
        var winget = Find("winget.exe");
        if (winget != null)
            Run(winget, "install --exact --id Google.Chrome --source winget --interactive", Local, true, false);
        if (Chrome() == null) {
            Process.Start("https://www.google.com/chrome/");
            throw new Exception("Установите Google Chrome с открывшейся страницы, затем повторите шаг.");
        }
    }

    private void Download(string url, string dest, string label)
    {
        status(label);
        using (var client = new WebClient()) {
            client.Headers[HttpRequestHeader.UserAgent] = "UNS-Setup/1.0";
            using (var src = client.OpenRead(url))
            using (var sink = File.Create(dest)) {
                byte[] buffer = new byte[131072];
                int n;
                long total = 0, last = 0;
                while ((n = src.Read(buffer, 0, buffer.Length)) > 0) {
                    sink.Write(buffer, 0, n);
                    total += n;
                    if (total - last >= 2097152) {
                        status(label + "  ·  " + (total / 1048576) + " МБ");
                        last = total;
                    }
                }
            }
        }
    }

    static string Npm(string node) {
        return Path.Combine(Path.GetDirectoryName(node), "node_modules", "npm", "bin", "npm-cli.js");
    }

    private bool Compatible(string node)
    {
        if (String.IsNullOrEmpty(node) || !File.Exists(node) || !File.Exists(Npm(node))) return false;
        Version v;
        return Version.TryParse(Run(node, "--version", Root, false, false).TrimStart('v'), out v) && v >= new Version(22,9,0);
    }

    internal void EnsureNode(bool forcePortable)
    {
        Directory.CreateDirectory(Root);
        var target = Path.Combine(Root, "node-v24.24.0-win-" + arch);
        Node = Path.Combine(target, "node.exe");
        if (Compatible(Node)) return;
        if (!forcePortable) {
            var system = Find("node.exe");
            if (Compatible(system)) { Node = system; return; }
        }
        var zip = Path.GetFileName(target) + ".zip";
        var scratch = Temp();
        try {
            var dest = Path.Combine(scratch, zip);
            Download("https://nodejs.org/dist/v24.24.0/" + zip, dest, "Загружаю Node.js для Windows");
            var checksum = arch == "arm64" ? "e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f"
                                           : "97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc";
            if (Hash(dest) != checksum) throw new Exception("Не совпала контрольная сумма Node.js. Установка остановлена.");
            status("Распаковываю Node.js");
            ZipFile.ExtractToDirectory(dest, scratch);
            Directory.Move(Path.Combine(scratch, Path.GetFileName(target)), target);
            if (!Compatible(Node)) throw new Exception("Не удалось запустить Node.js.");
        } finally { Cleanup(scratch); }
    }

    private string Temp()
    {
        return Directory.CreateDirectory(Path.Combine(Root, ".setup-" + Guid.NewGuid().ToString("N"))).FullName;
    }

    private void Cleanup(string path)
    {
        if (Path.GetDirectoryName(path) != Root || !Regex.IsMatch(Path.GetFileName(path), @"^\.setup-[a-f0-9]{32}$")) return;
        try { Directory.Delete(path, true); } catch (IOException) {} catch (UnauthorizedAccessException) {}
    }

    private void NpmCi(string dir)
    {
        Run(Node, Quote(Npm(Node)) + " ci --ignore-scripts --include=optional --no-audit --no-fund", dir);
    }

    internal void InstallApp()
    {
        string marker = Path.Combine(App, ".uns-version");
        if (Directory.Exists(App) && !File.Exists(marker))
            throw new Exception("В папке " + App + " уже есть другая установка. Файлы оставлены на месте.");
        if (File.Exists(marker) && File.ReadAllText(marker) == Revision &&
            files.All(f => File.Exists(Path.Combine(App, f.Key)) && Hash(Path.Combine(App, f.Key)) == f.Value)) {
            status("Проверяю установленную программу");
            if (Run(Node, "hvac/cli.mjs --help", App, false, false).Contains("HVAC Research")) return;
        }
        var scratch = Temp();
        try {
            var zip = Path.Combine(scratch, "uns.zip");
            var stage = Path.Combine(scratch, "app");
            Download("https://codeload.github.com/turovel/uns/zip/" + Revision, zip, "Скачиваю проект с GitHub");
            status("Проверяю файлы проекта");
            using (var archive = ZipFile.OpenRead(zip)) {
                foreach (var file in files) {
                    var entry = archive.GetEntry("uns-" + Revision + "/" + file.Key);
                    if (entry == null) throw new Exception("В архиве отсутствует " + file.Key);
                    string to = Path.Combine(stage, file.Key);
                    Directory.CreateDirectory(Path.GetDirectoryName(to));
                    entry.ExtractToFile(to);
                    if (Hash(to) != file.Value) throw new Exception("Не совпала контрольная сумма файла " + file.Key);
                }
            }
            status("Устанавливаю зависимости проекта");
            NpmCi(stage);
            Run(Node, "hvac/cli.mjs --help", stage);
            Run(Node, "-e \"require('playwright-core');require('exceljs')\"", stage);
            File.WriteAllText(Path.Combine(stage, ".uns-version"), Revision);
            if (!Directory.Exists(App)) Directory.Move(stage, App);
            else {
                // Обновляются только файлы поставки. Ключи, результаты и пользовательские данные не перемещаются.
                foreach (string name in files.Keys) {
                    var path = Path.Combine(App, name);
                    Directory.CreateDirectory(Path.GetDirectoryName(path));
                    File.Copy(Path.Combine(stage, name), path, true);
                }
                NpmCi(App);
                Run(Node, "hvac/cli.mjs --help", App);
                File.WriteAllText(marker, Revision);
            }
        } finally { Cleanup(scratch); }
    }

    private string LocalCodex()
    {
        return Path.Combine(App, "windows", "tools", "node_modules", "@openai", "codex-win32-" + arch, "vendor",
            (arch == "arm64" ? "aarch64" : "x86_64") + "-pc-windows-msvc", "bin", "codex.exe");
    }

    private bool CompatibleCodex(string file)
    {
        if (String.IsNullOrEmpty(file) || !File.Exists(file)) return false;
        try {
            var help = Run(file, "exec --help", App, false, false);
            return help.Contains("--ignore-user-config") && help.Contains("--ephemeral");
        } catch (System.ComponentModel.Win32Exception) { return false; }
    }

    internal void EnsureCodex(bool forceLocal)
    {
        Codex = LocalCodex();
        if (CompatibleCodex(Codex)) return;
        var system = forceLocal ? null : Find("codex.exe");
        if (CompatibleCodex(system)) { Codex = system; return; }
        status("Загружаю Codex CLI. Это может занять несколько минут.");
        NpmCi(Path.Combine(App, "windows", "tools"));
        if (!CompatibleCodex(Codex)) throw new Exception("Не удалось установить Codex CLI. Проверьте доступ к registry.npmjs.org.");
    }

    internal bool LoggedIn()
    {
        return Run(Codex, "login status", App, false, false).IndexOf("ChatGPT", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    internal void Login()
    {
        if (LoggedIn()) return;
        status("Завершите вход в ChatGPT в браузере. Окно входа Codex можно закрыть после авторизации.");
        Run(Codex, "login -c forced_login_method=\\\"chatgpt\\\"", App, true);
        if (!LoggedIn()) throw new Exception("Вход в ChatGPT не подтверждён. Повторите вход с нужной учётной записью.");
    }

    internal bool ValidKeys(string file)
    {
        if (!File.Exists(file) || new FileInfo(file).Length > 1048576) return false;
        // parseEnv читает только данные. Настройки NODE_OPTIONS из входного файла не исполняются.
        return Run(Node, "-e \"const v=require('node:util').parseEnv(require('node:fs').readFileSync(process.argv[1],'utf8'));" +
            "if(Object.keys(v).some(k=>/^(NODE_|PATH$|CODEX_HOME$)/i.test(k)))console.log('UNSAFE');" +
            "else if((v.GOOGLE_PLACES_API_KEY||v.GOOGLE_MAPS_BROWSER_KEY||'').trim())console.log('VALID')\" " + Quote(file), App, false, false) == "VALID";
    }

    internal void ImportKeys(string file)
    {
        if (!ValidKeys(file)) throw new Exception("Нужен файл .env в UTF-8 с заполненным GOOGLE_PLACES_API_KEY или GOOGLE_MAPS_BROWSER_KEY. Уберите из файла настройки NODE_*, PATH и CODEX_HOME.");
        if (String.Equals(Path.GetFullPath(file), EnvFile, StringComparison.OrdinalIgnoreCase)) return;
        var temp = Path.Combine(App, ".env." + Guid.NewGuid().ToString("N"));
        try {
            File.Copy(file, temp);
            if (File.Exists(EnvFile)) File.Replace(temp, EnvFile, null);
            else File.Move(temp, EnvFile);
        } finally { if (File.Exists(temp)) File.Delete(temp); }
    }

    internal void MakeShortcut(string desktop)
    {
        // Ярлык вызывает этот же файл в режиме запуска. Код и ключи остаются в LocalAppData.
        string exe = Path.Combine(Root, "UNS.exe");
        var self = Assembly.GetExecutingAssembly().Location;
        if (!String.Equals(self, exe, StringComparison.OrdinalIgnoreCase)) File.Copy(self, exe, true);
        dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
        dynamic shortcut = shell.CreateShortcut(Path.Combine(desktop, "UNS - HVAC Research.lnk"));
        shortcut.TargetPath = exe;
        shortcut.Arguments = "--start";
        shortcut.WorkingDirectory = App;
        shortcut.Description = "HVAC Research с Codex";
        shortcut.Save();
    }

    internal void Start()
    {
        Node = Path.Combine(Root, "node-v24.24.0-win-" + arch, "node.exe");
        if (!Compatible(Node)) Node = Find("node.exe");
        Codex = LocalCodex();
        if (!CompatibleCodex(Codex)) Codex = Find("codex.exe");
        if (!Compatible(Node) || !CompatibleCodex(Codex) || Chrome() == null || !ValidKeys(EnvFile))
            throw new Exception("Повторно запустите UNS-Setup.exe для проверки программ и файла .env.");
        if (ProfileOpen()) throw new Exception("Закройте окно рабочего профиля Google Maps и снова откройте ярлык.");
        if (!LoggedIn()) Login();
        var info = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "cmd.exe"),
            @"/d /k chcp 65001 >nul && node --env-file=.env hvac\cli.mjs --owner-provider codex") {
            WorkingDirectory = App, UseShellExecute = false, CreateNoWindow = false
        };
        info.EnvironmentVariables["PATH"] = Path.GetDirectoryName(Node) + ";" + Path.GetDirectoryName(Codex) + ";" +
            info.EnvironmentVariables["PATH"];
        Process.Start(info);
    }
}
