// FN Connect Tunnel tray launcher for Windows.
//
// Hosts the Node client without a console window and keeps a NotifyIcon in the
// system tray. Management stays in the browser control page
// (http://127.0.0.1:18090/): double-click the tray icon or use the menu to open
// it. The tray menu also toggles per-user boot auto-start and exits the client.
//
// Layouts supported:
//   dev:       <root>\bin\FNTunnel.exe  (node from PATH, root = <root>)
//   installed: <app>\bin\FNTunnel.exe   (node.exe and config.json live in <app>)
//              or <app>\FNTunnel.exe    (flat layout, node next to the exe)
//
// Node stdout/stderr are appended to %LOCALAPPDATA%\FNTunnel\client.log.
// Flags:
//   --config <path>   use an explicit config.json
//   --selftest        start the client, wait for the UI port, stop, report in log
//   --minimized       started at boot: tray only, no welcome balloon
//   --autostart-on    write the HKCU Run entry and exit (script/CLI toggle)
//   --autostart-off   remove the HKCU Run entry and exit
//   --headless        accepted for compatibility; the tray is already windowless

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net.Sockets;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;

internal static class Launcher
{
    private const string DefaultUi = "http://127.0.0.1:18090/";
    private const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string RunValue = "FNTunnel";
    private const string MutexName = @"Local\FNTunnel-Tray-Mutex";

    [STAThread]
    private static int Main(string[] args)
    {
        Application.EnableVisualStyles();

        var exeDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
        var selftest = false;
        var startedMinimized = false;
        var configOverridden = false;
        bool? cliAutoStart = null;
        var configPath = Path.Combine(exeDir, "config.json");

        for (var i = 0; i < args.Length; i++)
        {
            if ((args[i] == "--config" || args[i] == "-c") && i + 1 < args.Length)
            {
                configPath = Path.GetFullPath(args[i + 1]);
                configOverridden = true;
            }
            else if (args[i] == "--selftest")
            {
                selftest = true;
            }
            else if (args[i] == "--minimized" || args[i] == "--autostart")
            {
                startedMinimized = true;
            }
            else if (args[i] == "--autostart-on")
            {
                cliAutoStart = true;
            }
            else if (args[i] == "--autostart-off")
            {
                cliAutoStart = false;
            }
            else if (args[i] == "--headless" || args[i] == "--no-browser" || args[i] == "--no-window")
            {
                // The tray host has no main window; accepted so old shortcuts keep working.
            }
        }

        if (cliAutoStart.HasValue)
        {
            try
            {
                SetAutoStart(cliAutoStart.Value);
                AppendLog("autostart " + (cliAutoStart.Value ? "enabled" : "disabled") + " via command line");
                return 0;
            }
            catch (Exception err)
            {
                AppendLog("autostart command failed: " + err.Message);
                return 5;
            }
        }

        // Locate the app root (the directory containing src\main.js): the exe
        // directory, or its parent when the launcher lives in a bin\ subfolder.
        string root = null;
        var parentDir = Path.GetDirectoryName(exeDir);
        var rootCandidates = new List<string> { exeDir };
        if (!string.IsNullOrEmpty(parentDir)) rootCandidates.Add(parentDir);
        foreach (var candidate in rootCandidates)
        {
            if (File.Exists(Path.Combine(candidate, "src", "main.js")))
            {
                root = candidate;
                break;
            }
        }
        if (root == null) root = exeDir;

        string node = null;
        foreach (var dir in new[] { exeDir, root })
        {
            var candidate = Path.Combine(dir, "node.exe");
            if (File.Exists(candidate))
            {
                node = candidate;
                break;
            }
        }
        if (node == null) node = FindOnPath("node.exe");

        var main = Path.Combine(root, "src", "main.js");

        if (node == null)
        {
            Fail("node.exe was not found next to the launcher, in the app directory, or on PATH.");
            return 2;
        }
        if (!File.Exists(main))
        {
            Fail("src\\main.js was not found under " + root + ".");
            return 2;
        }

        if (!configOverridden)
        {
            var rootConfig = Path.Combine(root, "config.json");
            var exeConfig = Path.Combine(exeDir, "config.json");
            if (File.Exists(rootConfig)) configPath = rootConfig;
            else if (File.Exists(exeConfig)) configPath = exeConfig;
            else configPath = rootConfig;
        }
        if (!File.Exists(configPath))
        {
            Fail("config.json was not found. Copy config.example.json to config.json and edit it.");
            return 2;
        }

        var ui = ControlUiUrl(configPath);

        if (PortOpen(ui))
        {
            // A client is already running (this tray, another launcher or a
            // standalone node): surface its management page, never a second node.
            if (selftest)
            {
                AppendLog("selftest ok: already running at " + ui);
                return 0;
            }
            OpenBrowser(ui);
            return 0;
        }

        bool createdNew;
        var mutex = new Mutex(true, MutexName, out createdNew);
        if (!createdNew)
        {
            // Another launcher is still starting the client. Wait for its UI and
            // open it; this process must not start a second node or own the mutex.
            if (WaitPort(ui, 20000)) OpenBrowser(ui);
            return 0;
        }

        Process child = null;
        try
        {
            child = StartClient(node, main, configPath, root);
            if (child == null) return 3;

            if (selftest)
            {
                var up = WaitPort(ui, 15000);
                AppendLog(up ? "selftest ok: " + ui : "selftest failed: " + ui + " did not open");
                KillTree(child);
                return up ? 0 : 4;
            }

            RunTray(ui, child, startedMinimized);
            return 0;
        }
        finally
        {
            // Safety net: the Exit menu already kills the tree; this covers an
            // unexpected tray exit and the selftest path.
            try { if (child != null) KillTree(child); } catch { }
            try { mutex.ReleaseMutex(); } catch { }
            mutex.Dispose();
        }
    }

    private static void RunTray(string ui, Process child, bool startedMinimized)
    {
        MigrateLegacyAutoStart();

        var context = new ApplicationContext();
        var menu = new ContextMenuStrip();

        var openItem = new ToolStripMenuItem("打开管理页面(&O)");
        var autoItem = new ToolStripMenuItem("开机自动启动(&A)")
        {
            Checked = IsAutoStartEnabled(),
        };
        var exitItem = new ToolStripMenuItem("退出(&X)");

        menu.Items.Add(openItem);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(autoItem);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(exitItem);

        var icon = new NotifyIcon
        {
            Icon = SystemIcons.Application,
            Text = "FN Connect Tunnel",
            Visible = true,
            ContextMenuStrip = menu,
        };

        // Hidden UI-thread invoker so the node Exited callback can touch the tray.
        var invoker = new Control();
        var forceHandle = invoker.Handle;

        Action openManagement = delegate
        {
            Task.Run(() =>
            {
                try { if (!PortOpen(ui)) WaitPort(ui, 12000); }
                catch { }
                OpenBrowser(ui);
            });
        };

        openItem.Click += (s, e) => openManagement();
        icon.DoubleClick += (s, e) => openManagement();

        autoItem.Click += (s, e) =>
        {
            try
            {
                var enable = !IsAutoStartEnabled();
                SetAutoStart(enable);
                autoItem.Checked = IsAutoStartEnabled();
                AppendLog("autostart " + (enable ? "enabled" : "disabled") + " from tray");
            }
            catch (Exception err)
            {
                AppendLog("autostart toggle failed: " + err.Message);
                MessageBox.Show("无法更新开机自启设置：" + err.Message, "FN Connect Tunnel",
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
                try { autoItem.Checked = IsAutoStartEnabled(); } catch { }
            }
        };

        var exiting = false;

        exitItem.Click += (s, e) =>
        {
            exiting = true;
            try { KillTree(child); } catch { }
            try { icon.Visible = false; } catch { }
            context.ExitThread();
        };

        child.EnableRaisingEvents = true;
        child.Exited += (s, e) =>
        {
            try
            {
                invoker.BeginInvoke((MethodInvoker) delegate
                {
                    if (exiting) return;
                    AppendLog("client process exited unexpectedly");
                    try
                    {
                        icon.ShowBalloonTip(3000, "FN Connect Tunnel", "客户端已停止运行。", ToolTipIcon.Warning);
                    }
                    catch { }

                    var timer = new System.Windows.Forms.Timer { Interval = 1500 };
                    timer.Tick += (ts, te) =>
                    {
                        timer.Stop();
                        timer.Dispose();
                        try { icon.Visible = false; } catch { }
                        context.ExitThread();
                    };
                    timer.Start();
                });
            }
            catch { }
        };

        if (!startedMinimized)
        {
            try
            {
                icon.ShowBalloonTip(4000, "FN Connect Tunnel",
                    "正在后台运行。双击托盘图标打开管理页面；右键可设置开机自启或退出。",
                    ToolTipIcon.Info);
            }
            catch { }
        }

        Application.Run(context);

        icon.Visible = false;
        icon.Dispose();
        menu.Dispose();
        invoker.Dispose();
    }

    private static bool IsAutoStartEnabled()
    {
        try
        {
            using (var key = Registry.CurrentUser.OpenSubKey(RunKey, false))
            {
                if (key == null) return false;
                var value = key.GetValue(RunValue) as string;
                return !string.IsNullOrEmpty(value);
            }
        }
        catch
        {
            return false;
        }
    }

    private static void SetAutoStart(bool enabled)
    {
        using (var key = Registry.CurrentUser.OpenSubKey(RunKey, true)
                         ?? Registry.CurrentUser.CreateSubKey(RunKey))
        {
            if (key == null) throw new InvalidOperationException("cannot open the Run registry key");
            if (enabled)
            {
                key.SetValue(RunValue, Quote(Application.ExecutablePath) + " --minimized");
            }
            else
            {
                key.DeleteValue(RunValue, false);
            }
        }
    }

    // v1.0.0 installers wrote a Run entry that launched node.exe directly, which
    // popped a console window. Rewrite it to the windowless tray launcher.
    private static void MigrateLegacyAutoStart()
    {
        try
        {
            using (var key = Registry.CurrentUser.OpenSubKey(RunKey, true))
            {
                if (key == null) return;
                var value = key.GetValue(RunValue) as string;
                if (string.IsNullOrEmpty(value)) return;
                if (value.IndexOf("node.exe", StringComparison.OrdinalIgnoreCase) >= 0 &&
                    value.IndexOf("main.js", StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    key.SetValue(RunValue, Quote(Application.ExecutablePath) + " --minimized");
                    AppendLog("migrated legacy node.exe autostart entry to the tray launcher");
                }
            }
        }
        catch (Exception err)
        {
            AppendLog("autostart migration failed: " + err.Message);
        }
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
            if (child == null || child.HasExited) return;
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
            var path = Path.Combine(dir, "client.log");
            // Match the long-lived client writer's ReadWrite sharing so a short
            // line can still be appended while node is running (AppendAllText's
            // default Read share would collide with the open StreamWriter).
            using (var fs = new FileStream(path, FileMode.Append, FileAccess.Write, FileShare.ReadWrite))
            using (var writer = new StreamWriter(fs))
            {
                writer.WriteLine(line);
            }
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
