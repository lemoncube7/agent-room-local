using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("Agent Room")]
[assembly: AssemblyProduct("Agent Room")]
[assembly: AssemblyVersion("1.1.0.0")]

// The hub writes its real address to local/hub.json (it picks another port when 4317 is taken).
// Only a loopback http address is accepted; otherwise the default port is used.
static class HubAddress {
    const string Default = "http://127.0.0.1:4317";
    public static string Url {
        get {
            string exeDir = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
            string[] dirs = { Path.Combine(exeDir, "app", "local"), Path.Combine(exeDir, "local") };
            foreach (string dir in dirs) {
                try {
                    string file = Path.Combine(dir, "hub.json");
                    if (!File.Exists(file)) continue;
                    Match m = Regex.Match(File.ReadAllText(file), @"""url""\s*:\s*""(http://127\.0\.0\.1:\d{1,5})""");
                    if (m.Success) return m.Groups[1].Value;
                } catch { }
            }
            return Default;
        }
    }
}

static class Program {
    static string Dir { get { return Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location); } }
    static string AppDir { get { string sub = Path.Combine(Dir, "app"); return Directory.Exists(sub) ? sub : Dir; } }

    static string Quote(string s) {
        return "\"" + s.Replace("\"", "\\\"") + "\"";
    }

    internal static void LogError(Exception ex) {
        try { File.WriteAllText(Path.Combine(Path.GetTempPath(), "agent-room-launcher-error.log"), ex.ToString()); } catch { }
    }

    [STAThread]
    static int Main(string[] args) {
        try {
            if (args.Length >= 2 && args[0] == "--window") return AppWindow.Run(args[1]);
            return StartLauncher(args);
        } catch (Exception ex) {
            LogError(ex);
            return 1;
        }
    }

    // Default mode: run start.ps1 hidden. start.ps1 starts the hub and opens the client
    // (this exe in --window mode when WebView2 is available, otherwise the browser).
    static int StartLauncher(string[] args) {
        string script = Path.Combine(AppDir, "start.ps1");
        if (!File.Exists(script)) {
            MessageBox.Show(
                "start.ps1 파일을 찾을 수 없습니다.\n\n" +
                "ZIP 압축 파일 안에서 바로 실행한 경우 정상 동작하지 않습니다.\n" +
                "먼저 일반 폴더(예: D:\\Agent-Room)에 압축을 모두 푼 뒤 Agent Room.exe를 실행해 주세요.",
                "Agent Room - 압축 해제 필요",
                MessageBoxButtons.OK,
                MessageBoxIcon.Warning
            );
            return 1;
        }
        string ps = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), @"WindowsPowerShell\v1.0\powershell.exe");
        if (!File.Exists(ps)) ps = "powershell.exe";
        var sb = new StringBuilder();
        sb.Append("-NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File ");
        sb.Append(Quote(script));
        foreach (string a in args) {
            sb.Append(' ');
            sb.Append(Quote(a));
        }
        var psi = new ProcessStartInfo(ps, sb.ToString()) {
            WorkingDirectory = AppDir,
            UseShellExecute = false,
            CreateNoWindow = true,
            WindowStyle = ProcessWindowStyle.Hidden
        };
        using (var p = Process.Start(psi)) {
            if (Array.Exists(args, x => string.Equals(x, "-Check", StringComparison.OrdinalIgnoreCase))) {
                p.WaitForExit(15000);
                return p.HasExited ? p.ExitCode : 0;
            }
        }
        return 0;
    }
}

// Native app window that hosts the existing local UI in WebView2. WebView2 types are only
// touched inside Host so the launcher still runs on machines without the SDK files.
static class AppWindow {
    const string Title = "Agent Room";
    static string BaseUrl { get { return HubAddress.Url; } }

    [DllImport("user32.dll")] static extern IntPtr FindWindow(string cls, string title);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int cmd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

    static void EnableHighDpi() {
        try {
            if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; // Per-Monitor V2
        } catch { }
        try { SetProcessDPIAware(); } catch { }
    }

    static string Dir { get { return Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location); } }
    static string AppDir { get { string sub = Path.Combine(Dir, "app"); return Directory.Exists(sub) ? sub : Dir; } }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool DeleteFile(string lpFileName);

    static void UnblockSdk(string dir) {
        if (!Directory.Exists(dir)) return;
        try {
            foreach (string file in Directory.GetFiles(dir, "*.dll")) {
                try { DeleteFile(file + ":Zone.Identifier"); } catch { }
            }
        } catch { }
    }

    public static int Run(string url) {
        if (!url.StartsWith(BaseUrl + "/", StringComparison.Ordinal)) return 2;
        bool created;
        using (var mutex = new Mutex(true, "AgentRoom.Window", out created)) {
            if (!created) {
                // Already open: bring the existing window to the front instead of opening another.
                IntPtr hwnd = FindWindow(null, Title);
                if (hwnd != IntPtr.Zero) {
                    if (IsIconic(hwnd)) ShowWindow(hwnd, 9);
                    SetForegroundWindow(hwnd);
                }
                return 0;
            }
            string sdk = Path.Combine(AppDir, "webview2");
            UnblockSdk(sdk);
            AppDomain.CurrentDomain.AssemblyResolve += (s, e) => {
                string file = Path.Combine(sdk, new AssemblyName(e.Name).Name + ".dll");
                return File.Exists(file) ? Assembly.LoadFrom(file) : null;
            };
            EnableHighDpi();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            try {
                Application.Run(Host.Create(url, sdk));
                return 0;
            } catch (Exception ex) {
                Program.LogError(ex);
                try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { }
                return 0;
            }
        }
    }
}

static class Host {
    static string BaseUrl { get { return HubAddress.Url; } }

    static string Dir { get { return Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location); } }
    static string AppDir { get { string sub = Path.Combine(Dir, "app"); return Directory.Exists(sub) ? sub : Dir; } }
    static string StateFile { get { return Path.Combine(Dir, "local", "window.txt"); } }

    [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int val, int size);

    static void ApplyWindowTheme(Form form, string theme) {
        try {
            bool light = string.Equals(theme, "light", StringComparison.OrdinalIgnoreCase);
            bool midnight = string.Equals(theme, "midnight", StringComparison.OrdinalIgnoreCase);
            int dark = light ? 0 : 1;
            DwmSetWindowAttribute(form.Handle, 20, ref dark, 4); // DWMWA_USE_IMMERSIVE_DARK_MODE
            int captionColor = light ? 0x00FBF6F4 : midnight ? 0x000E0907 : 0x0017110F; // BGR
            DwmSetWindowAttribute(form.Handle, 35, ref captionColor, 4); // DWMWA_CAPTION_COLOR (Win11)
            form.BackColor = light ? Color.FromArgb(244, 246, 251) : midnight ? Color.FromArgb(7, 9, 14) : Color.FromArgb(15, 17, 23);
        } catch { }
    }

    public static Form Create(string url, string sdk) {
        Microsoft.Web.WebView2.Core.CoreWebView2Environment.SetLoaderDllFolderPath(sdk);
        var form = new Form { Text = "Agent Room", Width = 1280, Height = 860, StartPosition = FormStartPosition.CenterScreen, BackColor = Color.FromArgb(15, 17, 23) };
        try { form.Icon = Icon.ExtractAssociatedIcon(Assembly.GetExecutingAssembly().Location); } catch { }
        var notifier = new NotifyIcon { Icon = form.Icon ?? SystemIcons.Application, Text = "Agent Room", Visible = true };
        notifier.BalloonTipClicked += (s, e) => { if (form.WindowState == FormWindowState.Minimized) form.WindowState = FormWindowState.Normal; form.Show(); form.Activate(); };
        form.FormClosed += (s, e) => notifier.Dispose();
        RestoreBounds(form);
        form.HandleCreated += (s, e) => ApplyWindowTheme(form, "dark");
        var view = new Microsoft.Web.WebView2.WinForms.WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = Color.FromArgb(15, 17, 23) };
        // Separate profile so cookies (the local access key) persist across launches.
        string profile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "AgentRoom", "WebView2");
        view.CreationProperties = new Microsoft.Web.WebView2.WinForms.CoreWebView2CreationProperties { UserDataFolder = profile };
        form.Controls.Add(view);
        view.CoreWebView2InitializationCompleted += (s, e) => {
            if (!e.IsSuccess) {
                MessageBox.Show(form, "앱 창을 열지 못했어요. 브라우저로 엽니다.\n" + e.InitializationException.Message, "Agent Room");
                Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
                form.Close();
                return;
            }
            var core = view.CoreWebView2;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.AreDevToolsEnabled = true;
            // Links outside the local hub open in the default browser, never inside the app.
            core.NewWindowRequested += (o, a) => { a.Handled = true; OpenExternal(a.Uri); };
            core.NavigationStarting += (o, a) => {
                if (!a.Uri.StartsWith(BaseUrl + "/", StringComparison.Ordinal) && a.Uri != BaseUrl) { a.Cancel = true; OpenExternal(a.Uri); }
            };
            core.PermissionRequested += (o, a) => {
                if (a.PermissionKind == Microsoft.Web.WebView2.Core.CoreWebView2PermissionKind.Notifications
                    || a.PermissionKind == Microsoft.Web.WebView2.Core.CoreWebView2PermissionKind.ClipboardRead)
                    a.State = Microsoft.Web.WebView2.Core.CoreWebView2PermissionState.Allow;
            };
            core.DocumentTitleChanged += (o, a) => { form.Text = string.IsNullOrEmpty(core.DocumentTitle) ? "Agent Room" : core.DocumentTitle.StartsWith("Agent Room") ? core.DocumentTitle : "Agent Room"; };
            core.WebMessageReceived += (o, a) => {
                try {
                    string msg = a.TryGetWebMessageAsString();
                    if (msg != null && msg.StartsWith("theme:", StringComparison.Ordinal)) {
                        ApplyWindowTheme(form, msg.Substring(6));
                    }
                    if (msg == "flash" && !form.ContainsFocus) {
                        FlashTaskbar(form);
                    }
                    if (msg == "restart_hub" && (a.Source == BaseUrl || a.Source.StartsWith(BaseUrl + "/", StringComparison.Ordinal))) {
                        RestartHubFromWindow(form, view);
                    }
                    if (msg != null && msg.StartsWith("notify:", StringComparison.Ordinal) && (a.Source == BaseUrl || a.Source.StartsWith(BaseUrl + "/", StringComparison.Ordinal))) {
                        if (!form.ContainsFocus) FlashTaskbar(form);
                        string[] parts = msg.Substring(7).Split(new[]{':'}, 2);
                        if (parts.Length == 2) {
                            string title = Uri.UnescapeDataString(parts[0]), body = Uri.UnescapeDataString(parts[1]);
                            notifier.ShowBalloonTip(8000, title, body, ToolTipIcon.Info);
                        }
                    }
                } catch { }
            };
        };
        form.Shown += (s, e) => { view.Source = new Uri(url); };
        form.FormClosing += (s, e) => SaveBounds(form);
        return form;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct FLASHWINFO {
        public uint cbSize;
        public IntPtr hwnd;
        public uint dwFlags;
        public uint uCount;
        public uint dwTimeout;
    }
    [DllImport("user32.dll")]
    static extern bool FlashWindowEx(ref FLASHWINFO pwfi);
    static void FlashTaskbar(Form form) {
        try {
            if (form == null || form.IsDisposed || !form.IsHandleCreated) return;
            var info = new FLASHWINFO {
                cbSize = (uint)Marshal.SizeOf(typeof(FLASHWINFO)),
                hwnd = form.Handle,
                dwFlags = 3u | 12u, // FLASHW_ALL | FLASHW_TIMERNOFG (flashes taskbar orange until foreground)
                uCount = uint.MaxValue,
                dwTimeout = 0
            };
            FlashWindowEx(ref info);
        } catch { }
    }

    static void RestartHubFromWindow(Form form, Microsoft.Web.WebView2.WinForms.WebView2 view) {
        System.Threading.ThreadPool.QueueUserWorkItem(_ => {
            try {
                string hubJson = Path.Combine(AppDir, "local", "hub.json");
                if (File.Exists(hubJson)) {
                    try {
                        string raw = File.ReadAllText(hubJson);
                        var m = System.Text.RegularExpressions.Regex.Match(raw, "\"pid\"\\s*:\\s*(\\d+)");
                        if (m.Success) {
                            int pid;
                            if (int.TryParse(m.Groups[1].Value, out pid) && pid > 0) {
                                try {
                                    var proc = Process.GetProcessById(pid);
                                    if (!proc.HasExited) { proc.Kill(); proc.WaitForExit(3000); }
                                } catch { }
                            }
                        }
                    } catch { }
                }
                string node = "node.exe";
                string pfNode = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe");
                if (File.Exists(pfNode)) node = pfNode;
                string hubScript = Path.Combine(AppDir, "hub.cjs");
                if (File.Exists(hubScript)) {
                    var psi = new ProcessStartInfo(node, "\"" + hubScript + "\"") {
                        WorkingDirectory = AppDir,
                        UseShellExecute = false,
                        CreateNoWindow = true,
                        WindowStyle = ProcessWindowStyle.Hidden
                    };
                    psi.EnvironmentVariables["AGENT_ROOM_NO_UPDATE_RECOVERY"] = "1";
                    Process.Start(psi);
                }
                for (int i = 0; i < 20; i++) {
                    System.Threading.Thread.Sleep(500);
                    try {
                        var req = System.Net.WebRequest.Create(BaseUrl + "/health");
                        req.Timeout = 1000;
                        using (var resp = req.GetResponse()) { break; }
                    } catch { }
                }
                if (form != null && !form.IsDisposed && form.IsHandleCreated) {
                    form.BeginInvoke((Action)(() => {
                        try { if (view != null && view.CoreWebView2 != null) view.CoreWebView2.Reload(); } catch { }
                    }));
                }
            } catch { }
        });
    }

    static void OpenExternal(string uri) {
        if (string.IsNullOrEmpty(uri)) return;
        if (!(uri.StartsWith("http://", StringComparison.OrdinalIgnoreCase) || uri.StartsWith("https://", StringComparison.OrdinalIgnoreCase) || uri.StartsWith("mailto:", StringComparison.OrdinalIgnoreCase))) return;
        try { Process.Start(new ProcessStartInfo(uri) { UseShellExecute = true }); } catch { }
    }

    static void RestoreBounds(Form form) {
        try {
            string[] p = File.ReadAllText(StateFile).Trim().Split(',');
            var r = new Rectangle(int.Parse(p[0]), int.Parse(p[1]), int.Parse(p[2]), int.Parse(p[3]));
            bool visible = false;
            foreach (var screen in Screen.AllScreens) if (screen.WorkingArea.IntersectsWith(r)) visible = true;
            if (visible && r.Width >= 480 && r.Height >= 360) { form.StartPosition = FormStartPosition.Manual; form.Bounds = r; }
            if (p.Length > 4 && p[4] == "max") form.WindowState = FormWindowState.Maximized;
        } catch { }
    }

    static void SaveBounds(Form form) {
        try {
            var r = form.WindowState == FormWindowState.Normal ? form.Bounds : form.RestoreBounds;
            Directory.CreateDirectory(Path.GetDirectoryName(StateFile));
            File.WriteAllText(StateFile, r.X + "," + r.Y + "," + r.Width + "," + r.Height + (form.WindowState == FormWindowState.Maximized ? ",max" : ""));
        } catch { }
    }
}
