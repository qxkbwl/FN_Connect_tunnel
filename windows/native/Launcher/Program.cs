// FN Connect Tunnel launcher for Windows.
//
// Starts the Node client without a console window and shows its control UI
// inside a WebView2 window. If the WebView2 runtime is missing, the UI is
// opened in the default browser instead.
//
// Layout it supports:
//   dev:       <root>\bin\FNTunnel.exe     (node from PATH, WebView2 from bin)
//   installed: <root>\FNTunnel.exe         (node.exe next to the launcher)
//
// Node's stdout/stderr are appended to %LOCALAPPDATA%\FNTunnel\client.log.
// Flags: --config <path>  --headless (start the client only, no window)
//        --selftest      (start, wait for the UI port, stop, report in the log)

using System;
using System.Diagnostics;
using System.IO;
using System.Net.Sockets;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal static class Launcher
{
    private const string DefaultUi = "http://127.0.0.1:18090/";

    [STAThread]
    private static int Main(string[] args)
    {
        var exeDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
        var headless = false;
        var selftest = false;
        var configPath = Path.Combine(exeDir, "config.json");

        for (var i = 0; i < args.Length; i++)
        {
            if ((args[i] == "--config" || args[i] == "-c") && i + 1 < args.Length)
            {
                configPath = Path.GetFullPath(args[i + 1]);
            }
            else if (args[i] == "--headless" || args[i] == "--no-browser" || args[i] == "--no-window")
            {
                headless = true;
            }
            else if (args[i] == "--selftest")
            {
                headless = true;
                selftest = true;
            }
        }

        var root = exeDir;
        string node;
        if (File.Exists(Path.Combine(exeDir, "node.exe")))
        {
            node = Path.Combine(exeDir, "node.exe");
        }
        else
        {
            if (string.Equals(Path.GetFileName(exeDir), "bin", StringComparison.OrdinalIgnoreCase))
            {
                root = Path.GetDirectoryName(exeDir);
            }
            node = FindOnPath("node.exe");
            if (node == null)
            {
                Fail("node.exe was not found next to the launcher or on PATH.");
                return 2;
            }
        }

        var main = Path.Combine(root, "src", "main.js");
        if (!File.Exists(main))
        {
            Fail("src\\main.js was not found under " + root + ".");
            return 2;
        }
        if (!File.Exists(configPath))
        {
            Fail("config.json was not found. Copy config.example.json to config.json and edit it.");
            return 2;
        }

        var ui = ControlUiUrl(configPath);
        if (PortOpen(ui))
        {
            // Already running: surface its UI instead of starting a second one.
            if (selftest) AppendLog("selftest ok: already running at " + ui);
            else if (!headless) ShowWindow(ui, null);
            return 0;
        }

        var child = StartClient(node, main, configPath, root);
        if (child == null) return 3;

        if (selftest)
        {
            var up = WaitPort(ui, 15000);
            AppendLog(up ? "selftest ok: " + ui : "selftest failed: " + ui + " did not open");
            KillTree(child);
            return up ? 0 : 4;
        }
        if (headless) return 0;

        ShowWindow(ui, child);
        return 0;
    }

    private static Process StartClient(string node, string main, string configPath, string root)
    {
        var logDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "FNTunnel");
        Directory.CreateDirectory(logDir);
        var writer = new StreamWriter(
            new FileStream(Path.Combine(logDir, "client.log"), FileMode.Append, FileAccess.Write, FileShare.ReadWrite))
        {
            AutoFlush = true,
        };

        var psi = new ProcessStartInfo(node, Quote(main) + " --config " + Quote(configPath))
        {
            WorkingDirectory = root,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        Process child;
        try
        {
            child = Process.Start(psi);
        }
        catch (Exception err)
        {
            Fail("Could not start the tunnel client: " + err.Message);
            return null;
        }
        if (child == null)
        {
            Fail("Could not start the tunnel client.");
            return null;
        }
        child.OutputDataReceived += (s, e) => AppendLog(writer, e.Data);
        child.ErrorDataReceived += (s, e) => AppendLog(writer, e.Data);
        child.BeginOutputReadLine();
        child.BeginErrorReadLine();
        return child;
    }

    // WebView2 window around the control UI; falls back to the browser.
    private static void ShowWindow(string ui, Process child)
    {
        var form = new Form
        {
            Text = "FN Connect Tunnel",
            StartPosition = FormStartPosition.CenterScreen,
            ClientSize = new System.Drawing.Size(980, 720),
            MinimumSize = new System.Drawing.Size(680, 480),
        };
        var view = new WebView2 { Dock = DockStyle.Fill };
        form.Controls.Add(view);

        form.Shown += async (s, e) =>
        {
            var ready = false;
            try
            {
                var dataDir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "FNTunnel", "webview2");
                var env = await CoreWebView2Environment.CreateAsync(null, dataDir);
                await view.EnsureCoreWebView2Async(env);
                ready = true;
            }
            catch
            {
                // Runtime missing or initialization failed: use the browser.
            }
            if (!ready)
            {
                OpenBrowser(ui);
                form.Close();
                return;
            }
            var navigated = await Task.Run(() => WaitPort(ui, 15000));
            if (!form.IsDisposed)
            {
                if (navigated) view.CoreWebView2.Navigate(ui);
                else form.BeginInvoke(new Action(() => form.Close()));
            }
        };

        form.FormClosed += (s, e) =>
        {
            // The window owns the client it started: closing stops it.
            if (child != null) KillTree(child);
        };
        Application.Run(form);
    }

    private static bool WaitPort(string url, int timeoutMs)
    {
        var deadline = Environment.TickCount + timeoutMs;
        while (Environment.TickCount < deadline)
        {
            if (PortOpen(url)) return true;
            Thread.Sleep(200);
        }
        return false;
    }

    // Read controlUi.listen out of config.json without a JSON dependency.
    private static string ControlUiUrl(string configPath)
    {
        try
        {
            var text = File.ReadAllText(configPath);
            var match = Regex.Match(
                text,
                "\"controlUi\"\\s*:\\s*\\{[^}]*?\"listen\"\\s*:\\s*\"([^\"]+)\"",
                RegexOptions.Singleline);
            if (match.Success)
            {
                var listen = match.Groups[1].Value;
                var colon = listen.LastIndexOf(':');
                if (colon > 0)
                {
                    var host = listen.Substring(0, colon).Trim('[', ']');
                    var port = listen.Substring(colon + 1);
                    if (host == "0.0.0.0" || host == "::" || host == "*") host = "127.0.0.1";
                    if (host.Contains(":")) host = "[" + host + "]";
                    return "http://" + host + ":" + port + "/";
                }
            }
        }
        catch
        {
            // Fall back to the documented default.
        }
        return DefaultUi;
    }

    private static bool PortOpen(string url)
    {
        try
        {
            var uri = new Uri(url);
            using (var client = new TcpClient())
            {
                var connect = client.BeginConnect(uri.Host, uri.Port, null, null);
                if (!connect.AsyncWaitHandle.WaitOne(300)) return false;
                client.EndConnect(connect);
                return true;
            }
        }
        catch
        {
            return false;
        }
    }

    private static void OpenBrowser(string url)
    {
        try
        {
            Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
        }
        catch
        {
            // No default browser: the log still has everything.
        }
    }

    private static void KillTree(Process child)
    {
        try
        {
            if (child.HasExited) return;
            var killer = Process.Start(new ProcessStartInfo(
                Path.Combine(Environment.SystemDirectory, "taskkill.exe"),
                "/PID " + child.Id + " /T /F")
            {
                UseShellExecute = false,
                CreateNoWindow = true,
            });
            if (killer != null) killer.WaitForExit(5000);
        }
        catch
        {
            // Already gone.
        }
    }

    private static string FindOnPath(string fileName)
    {
        var path = Environment.GetEnvironmentVariable("PATH") ?? "";
        foreach (var dir in path.Split(';'))
        {
            if (dir.Trim().Length == 0) continue;
            try
            {
                var candidate = Path.Combine(dir.Trim(), fileName);
                if (File.Exists(candidate)) return candidate;
            }
            catch
            {
                // Malformed PATH entry: skip it.
            }
        }
        return null;
    }

    private static string Quote(string value)
    {
        return "\"" + value.Replace("\"", "\\\"") + "\"";
    }

    private static void AppendLog(string line)
    {
        if (line == null) return;
        try
        {
            var dir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "FNTunnel");
            Directory.CreateDirectory(dir);
            File.AppendAllText(Path.Combine(dir, "client.log"), line + Environment.NewLine);
        }
        catch
        {
            // Logging must never take the app down.
        }
    }

    private static void AppendLog(StreamWriter writer, string line)
    {
        if (line == null) return;
        try
        {
            lock (writer) writer.WriteLine(line);
        }
        catch
        {
            // Logging must never take the app down.
        }
    }

    private static void Fail(string message)
    {
        MessageBox.Show(message, "FN Connect Tunnel", MessageBoxButtons.OK, MessageBoxIcon.Error);
    }
}
