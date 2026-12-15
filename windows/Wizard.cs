using System;
using System.IO;
using System.Drawing;
using System.Windows.Forms;
using System.Threading;
using System.Threading.Tasks;
using System.Diagnostics;
using System.Reflection;

[assembly: AssemblyTitle("UNS · HVAC Research")]
[assembly: AssemblyProduct("UNS")]
[assembly: AssemblyVersion("1.0.0.0")]

internal sealed class Wizard : Form
{
    static readonly Color Ink = Color.FromArgb(22, 42, 63), Teal = Color.FromArgb(0, 111, 104),
        Muted = Color.FromArgb(78, 99, 118), Paper = Color.FromArgb(241, 246, 248);
    static readonly string Root = Path.Combine(Installer.Local, "UNS");
    readonly Installer setup;
    readonly Label title, copy, note, number;
    readonly Button next, other;
    readonly ProgressBar bar;
    readonly Panel[] segments = new Panel[5];
    int step;
    bool busy;

    [STAThread]
    static void Main(string[] args)
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        try {
            if (!Environment.Is64BitOperatingSystem) throw new Exception("Нужна 64-разрядная версия Windows 10 или 11.");
            if (args.Length == 1 && args[0] == "--start") {
                new Installer(Root, delegate(string s) {}).Start();
                return;
            }
            using (var mutex = new Mutex(false, @"Local\UNS.Windows.Install")) {
                if (!mutex.WaitOne(0)) throw new Exception("Мастер установки уже открыт.");
                try { Application.Run(new Wizard()); } finally { mutex.ReleaseMutex(); }
            }
        } catch (Exception ex) { MessageBox.Show(ex.Message, "UNS · HVAC Research", MessageBoxButtons.OK, MessageBoxIcon.Warning); }
    }

    Label TextAt(string text, int x, int y, int width, int height, float points, Color color, bool bold = false)
    {
        var label = new Label { Text = text, Bounds = new Rectangle(x,y,width,height), ForeColor = color,
            Font = new Font("Segoe UI", points, bold ? FontStyle.Bold : FontStyle.Regular), UseMnemonic = false };
        Controls.Add(label);
        return label;
    }

    Button ActionAt(int x, int width, bool primary)
    {
        var b = new Button { Bounds = new Rectangle(x, 368, width, 43), FlatStyle = FlatStyle.Flat, Cursor = Cursors.Hand,
            Font = new Font("Segoe UI", 10, FontStyle.Bold), ForeColor = primary ? Color.White : Ink,
            BackColor = primary ? Teal : Paper, UseVisualStyleBackColor = false };
        b.FlatAppearance.BorderSize = 0;
        Controls.Add(b);
        return b;
    }

    public Wizard()
    {
        SuspendLayout();
        AutoScaleDimensions = new SizeF(96,96);
        AutoScaleMode = AutoScaleMode.Dpi;
        ClientSize = new Size(632,440);
        Text = "UNS   /   Установка";
        BackColor = Color.White;
        FormBorderStyle = FormBorderStyle.FixedSingle;
        StartPosition = FormStartPosition.CenterScreen;
        MaximizeBox = false;
        TextAt("UNS    /    HVAC Research", 30, 22, 370, 30, 13, Ink, true);
        number = TextAt("", 431, 25, 167, 24, 10, Teal, true);
        number.TextAlign = ContentAlignment.TopRight;
        for (int i = 0; i < segments.Length; i++) {
            segments[i] = new Panel { Bounds = new Rectangle(34 + i*114,64,108,5), BackColor = Paper };
            Controls.Add(segments[i]);
        }
        title = TextAt("", 28, 94, 576, 48, 20, Ink, true);
        copy = TextAt("", 31, 155, 567, 115, 11, Ink);
        note = TextAt("", 31, 275, 567, 64, 10, Muted);
        bar = new ProgressBar { Bounds = new Rectangle(34, 340, 564, 5), Style = ProgressBarStyle.Marquee, Visible = false };
        Controls.Add(bar);
        other = ActionAt(34, 212, false);
        next = ActionAt(362, 236, true);
        next.Click += async (sender, e) => await Advance();
        other.Click += async (sender, e) => {
            if (step == 1) { Page(0); await Advance(); }
            else if (step == 4) Process.Start("explorer.exe", Installer.Quote(setup.App));
            else Close();
        };
        FormClosing += (sender, e) => { if (busy && e.CloseReason == CloseReason.UserClosing) e.Cancel = true; };
        setup = new Installer(Root, s => BeginInvoke(new Action(() => note.Text = s)));
        Page(0);
        ResumeLayout(false);
    }

    internal void Page(int index)
    {
        step = index;
        number.Text = "Шаг " + (step+1) + " из 5";
        for (int i = 0; i < segments.Length; i++) segments[i].BackColor = i <= step ? Teal : Paper;
        other.Text = "Закрыть";
        note.ForeColor = Muted;
        switch (step) {
            case 0:
                title.Text = "Подготовка компьютера";
                copy.Text = "Сначала откроется Google Maps в отдельном профиле Chrome. Затем мастер загрузит проект с GitHub и проверит Node.js и Codex CLI.\n\nПодготовьте файл .env, который вам передали отдельно.";
                note.Text = "Если Chrome не установлен, откроется его установка. Во время настройки платные запросы не выполняются.";
                next.Text = "Открыть Google Maps";
                break;
            case 1:
                title.Text = "Войдите в Google Maps";
                copy.Text = "В открывшемся Chrome нажмите «Войти» и выберите отдельный рабочий аккаунт Google. Убедитесь, что в правом верхнем углу появился значок аккаунта.\n\nЗатем закройте все окна этого профиля Chrome.";
                note.Text = "Ваш обычный профиль можно оставить открытым. Пароль вводите только на странице Google.";
                other.Text = "Снова открыть карты";
                next.Text = "Я вошёл и закрыл окно";
                break;
            case 2:
                title.Text = "Проект и вход в Codex";
                copy.Text = "Мастер скачает проверенную версию проекта. Если Node.js или Codex CLI отсутствуют, мастер установит их в вашу папку UNS.\n\nЕсли Codex попросит войти, выберите «Войти через ChatGPT» и завершите вход в браузере.";
                note.Text = "Папка установки\n" + Root;
                next.Text = "Установить и войти";
                break;
            case 3:
                title.Text = "Ключи для Google Maps";
                copy.Text = "Выберите полученный от отправителя файл .env. Нужен ключ Google Places. Мастер проверит наличие ключа и сохранит файл на этом компьютере.\n\nНе выбирайте пустой шаблон .env.example.";
                note.Text = File.Exists(setup.EnvFile) ? "Можно оставить текущий .env. Для замены потребуется ваше подтверждение." :
                    "Выбирайте файл только от доверенного отправителя. Проверка не расходует средства Google.";
                next.Text = File.Exists(setup.EnvFile) ? "Проверить настройки" : "Выбрать файл .env";
                break;
            default:
                title.Text = "Всё готово";
                copy.Text = "На рабочем столе появился ярлык «UNS - HVAC Research». Он открывает меню выбора города и продолжения прогона.\n\nПоиск начинается только после выбора территории. Он расходует лимит ChatGPT и может использовать платные запросы Google.";
                note.Text = "Отчёты будут сохраняться в папке\n" + Path.Combine(setup.App,"hvac-runs");
                other.Text = "Открыть папку";
                next.Text = "Запустить программу";
                break;
        }
    }

    void Finish()
    {
        setup.MakeShortcut(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory));
        Page(4);
    }

    void SelectEnv()
    {
        if (File.Exists(setup.EnvFile) && setup.ValidKeys(setup.EnvFile)) {
            var answer = MessageBox.Show(this, "Оставить уже настроенный файл .env? Чтобы выбрать другой, нажмите «Нет».",
                Text, MessageBoxButtons.YesNoCancel, MessageBoxIcon.Question);
            if (answer == DialogResult.Cancel) return;
            if (answer == DialogResult.Yes) { Finish(); return; }
        }
        using (var select = new OpenFileDialog { Filter = "Файлы настроек|.env;*.env;*.env.txt|Все файлы|*.*",
            Title = "Выберите полученный файл .env", CheckFileExists = true, RestoreDirectory = true }) {
            if (select.ShowDialog(this) != DialogResult.OK) return;
            if (File.Exists(setup.EnvFile) && MessageBox.Show(this, "Заменить текущий .env выбранным файлом?", Text,
                MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return;
            setup.ImportKeys(select.FileName);
            Finish();
        }
    }

    async Task Advance()
    {
        if (busy) return;
        busy = true;
        other.Enabled = next.Enabled = false;
        bar.Visible = true;
        note.ForeColor = Muted;
        bool exit = false;
        try {
            switch (step) {
                case 0:
                    note.Text = "Проверяю Chrome…";
                    await Task.Run(() => { setup.GetChrome(); Installer.OpenMaps(); });
                    Page(1);
                    break;
                case 1:
                    if (await Task.Run(() => Installer.ProfileOpen()))
                        throw new Exception("Окно рабочего профиля ещё открыто. Закройте его, подождите несколько секунд и повторите шаг.");
                    Page(2);
                    break;
                case 2:
                    note.Text = "Проверяю Node.js…";
                    await Task.Run(() => {
                        setup.EnsureNode(false);
                        setup.InstallApp();
                        setup.EnsureCodex(false);
                        setup.Login();
                    });
                    Page(3);
                    break;
                case 3: SelectEnv(); break;
                case 4:
                    await Task.Run(() => setup.Start());
                    exit = true;
                    break;
            }
        } catch (Exception ex) {
            note.ForeColor = Color.FromArgb(159, 58, 34);
            note.Text = "Шаг не завершён. Можно повторить.";
            MessageBox.Show(this, ex.Message, Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
        } finally {
            busy = false;
            bar.Visible = false;
            other.Enabled = next.Enabled = true;
            if (exit) Close();
        }
    }
}
