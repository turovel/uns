using System;
using System.IO;
using System.Diagnostics;
using System.Windows.Forms;
using System.Reflection;

// Изолированная проверка без входа, рабочего профиля, пользовательских ключей и платных вызовов.
class Verify
{
    static void Check(bool ok, string step)
    {
        if (!ok) throw new Exception(step);
        Console.WriteLine("OK " + step);
    }

    [STAThread]
    public static void Main()
    {
        var temp = Path.Combine(Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location), "Проверка UNS (test)");
        Directory.CreateDirectory(temp);
        Console.WriteLine(temp);
        var install = new Installer(temp, Console.WriteLine);
        install.EnsureNode(true);
        Console.WriteLine(install.Run(install.Node, "--version", temp));
        install.InstallApp();
        install.EnsureCodex(true);
        Console.WriteLine(install.Run(install.Codex, "--version", temp));
        Check(install.Run(install.Codex, "exec --help", temp).Contains("--ignore-user-config"), "CLI");
        Check(!File.Exists(install.EnvFile), "no .env in distribution");
        var sample = Path.Combine(temp, "тестовый файл.env");
        File.WriteAllText(sample, "GOOGLE_PLACES_API_KEY=\n");
        Check(!install.ValidKeys(sample), "empty key rejected");
        File.WriteAllText(sample, "GOOGLE_PLACES_API_KEY=sample-for-install-test\nNODE_OPTIONS=--version\n");
        Check(!install.ValidKeys(sample), "runtime overrides rejected");
        File.WriteAllText(sample, "GOOGLE_PLACES_API_KEY=sample-for-install-test\n");
        install.ImportKeys(sample);
        var data = Directory.CreateDirectory(Path.Combine(install.App, "hvac-runs")).FullName;
        var marker = Path.Combine(data, "test.txt");
        File.WriteAllText(marker, "kept");
        install.InstallApp();
        Check(File.ReadAllText(marker) == "kept" && File.ReadAllText(sample) == File.ReadAllText(install.EnvFile), "repeat install");
        install.MakeShortcut(temp);
        Check(File.Exists(Path.Combine(temp, "UNS - HVAC Research.lnk")), "shortcut");
        var result = install.Run(install.Node, "--test hvac/research.test.mjs", install.App);
        Check(System.Text.RegularExpressions.Regex.IsMatch(result, @"\bpass [1-9]\d*\b"), "tests");
        Check(install.Run(install.Node, "--env-file=.env hvac/cli.mjs --owner-provider codex --help", install.App).Contains("--owner-provider"), "entry point");
    }
}
