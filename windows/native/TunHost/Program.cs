// TunHost: the privileged half of the Windows TUN feature.
//
// Installing the TUN adapter, routing into it and running hev-socks5-tunnel
// all need Administrator rights. Instead of elevating the whole client, this
// small helper is installed once as an auto-start Windows service (one UAC
// prompt from the web UI) and afterwards the unprivileged Node client only
// talks to it over loopback TCP with a per-user token.
//
// Protocol: newline-delimited JSON.
//   {"token":"<hex>"}                                  first line, required
//   {"cmd":"status"}
//   {"cmd":"start","name":"FNTunnel","mtu":1500,"ipv4":"198.51.100.1",
//    "ipv6":"fc00::1","socksHost":"127.0.0.1","socksPort":1080,
//    "routes":["192.168.1.0/24"],"logLevel":"warn"}
//   {"cmd":"stop"}
// Every reply is one JSON object: {"ok":true,...status} or {"ok":false,"error":"..."}.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace FnTunnel
{
    internal sealed class Options
    {
        public string Mode = "";
        public string TokenFile = "";
        public string HevDir = "";
        public int Port = 18091;

        public static Options Parse(string[] args)
        {
            var o = new Options();
            if (args.Length == 0) throw new ArgumentException("missing mode (service|console)");
            o.Mode = args[0];
            if (o.Mode != "service" && o.Mode != "console")
                throw new ArgumentException("unknown mode: " + o.Mode);
            for (int i = 1; i < args.Length; i += 2)
            {
                if (i + 1 >= args.Length) throw new ArgumentException("missing value for " + args[i]);
                string k = args[i], v = args[i + 1];
                if (k == "--token-file") o.TokenFile = v;
                else if (k == "--hev-dir") o.HevDir = v;
                else if (k == "--port") o.Port = int.Parse(v);
                else throw new ArgumentException("unknown option: " + k);
            }
            if (o.TokenFile.Length == 0) throw new ArgumentException("--token-file is required");
            if (o.HevDir.Length == 0) throw new ArgumentException("--hev-dir is required");
            return o;
        }
    }

    internal static class Program
    {
        private static int Main(string[] args)
        {
            Options opts;
            try { opts = Options.Parse(args); }
            catch (Exception ex) { Console.Error.WriteLine(ex.Message); return 64; }

            var host = new TunHost(opts);
            if (opts.Mode == "console")
            {
                host.Start();
                Console.WriteLine("TunHost listening on 127.0.0.1:" + opts.Port);
                Thread.Sleep(Timeout.Infinite);
                return 0;
            }
            ServiceBase.Run(new TunService(host));
            return 0;
        }
    }

    internal sealed class TunService : ServiceBase
    {
        private readonly TunHost _host;

        public TunService(TunHost host)
        {
            _host = host;
            ServiceName = "FNTunnelTun";
        }

        protected override void OnStart(string[] args) { _host.Start(); }
        protected override void OnStop() { _host.Stop(); }
    }

    internal sealed class TunHost
    {
        // Bumped whenever the host protocol or its behaviour changes. The
        // client compares it against the version it ships with, so a service
        // still running an old image cannot silently pretend to be current.
        public const string HostVersion = "4";

        // The same pins as src/tun.js: the service runs as SYSTEM, so a swapped
        // binary next to it must fail closed instead of running elevated.
        private static readonly Dictionary<string, string> Pinned = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            { "hev-socks5-tunnel.exe", "E4F3BDBDE1BB7449C31B0C84894BC2C494482B3284A99C021479DBFCF5806578" },
            { "wintun.dll", "E5DA8447DC2C320EDC0FC52FA01885C103DE8C118481F683643CACC3220DAFCE" },
        };

        private readonly Options _opts;
        private readonly object _lock = new object();
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();
        private TcpListener _listener;
        private Thread _thread;
        private Process _child;
        private string _configPath;
        private readonly List<string> _routes = new List<string>();
        private string _lastError;
        private string _tunName = "FNTunnel";
        private volatile bool _stopping;

        public TunHost(Options opts) { _opts = opts; }

        public void Start()
        {
            _listener = new TcpListener(IPAddress.Loopback, _opts.Port);
            _listener.Start();
            _thread = new Thread(AcceptLoop) { IsBackground = true, Name = "tunhost" };
            _thread.Start();
            Log("listening on 127.0.0.1:" + _opts.Port);
        }

        public void Stop()
        {
            _stopping = true;
            try { if (_listener != null) _listener.Stop(); } catch { }
            lock (_lock) StopTunnel();
            Log("stopped");
        }

        private void AcceptLoop()
        {
            while (!_stopping)
            {
                TcpClient client;
                try { client = _listener.AcceptTcpClient(); }
                catch { if (_stopping) return; continue; }
                ThreadPool.QueueUserWorkItem(delegate { Handle(client); });
            }
        }

        private void Handle(TcpClient client)
        {
            try
            {
                using (client)
                using (var stream = client.GetStream())
                using (var reader = new StreamReader(stream, new UTF8Encoding(false)))
                using (var writer = new StreamWriter(stream, new UTF8Encoding(false)) { AutoFlush = true })
                {
                    string authLine = reader.ReadLine();
                    if (authLine == null || !CheckToken(authLine))
                    {
                        writer.WriteLine("{\"ok\":false,\"error\":\"unauthorized\"}");
                        return;
                    }
                    writer.WriteLine("{\"ok\":true}");
                    string line;
                    while ((line = reader.ReadLine()) != null)
                    {
                        string reply;
                        try { reply = HandleCommand(line); }
                        catch (Exception ex) { reply = Error(ex.Message); }
                        writer.WriteLine(reply);
                    }
                }
            }
            catch (Exception ex) { Log("connection failed: " + ex.Message); }
        }

        private bool CheckToken(string line)
        {
            Dictionary<string, object> msg;
            try { msg = _json.Deserialize<Dictionary<string, object>>(line); }
            catch { return false; }
            object token;
            if (msg == null || !msg.TryGetValue("token", out token) || !(token is string)) return false;
            string expected;
            try { expected = File.ReadAllText(_opts.TokenFile).Trim(); }
            catch { return false; }
            if (expected.Length == 0) return false;
            return FixedEquals((string)token, expected);
        }

        private static bool FixedEquals(string a, string b)
        {
            if (a.Length != b.Length) return false;
            int diff = 0;
            for (int i = 0; i < a.Length; i++) diff |= a[i] ^ b[i];
            return diff == 0;
        }

        private string HandleCommand(string line)
        {
            Dictionary<string, object> msg;
            try { msg = _json.Deserialize<Dictionary<string, object>>(line); }
            catch { return Error("invalid json"); }
            if (msg == null) return Error("invalid json");
            object cmdValue;
            msg.TryGetValue("cmd", out cmdValue);
            string cmd = cmdValue as string;
            lock (_lock)
            {
                if (cmd == "status") return StatusReply();
                if (cmd == "start")
                {
                    Log("command: start");
                    StartTunnel(msg);
                    return StatusReply();
                }
                if (cmd == "stop")
                {
                    Log("command: stop");
                    StopTunnel();
                    return StatusReply();
                }
            }
            return Error("unknown cmd");
        }

        private static string SafeExitCode(Process p)
        {
            try { return p.ExitCode.ToString(); } catch { return "unknown"; }
        }

        private string StatusReply()
        {
            bool running = _child != null && !_child.HasExited;
            object exitCode = null;
            if (_child != null && _child.HasExited)
            {
                try { exitCode = _child.ExitCode; } catch { }
            }
            var d = new Dictionary<string, object>
            {
                { "ok", true },
                { "version", HostVersion },
                { "running", running },
                { "pid", running ? (object)_child.Id : null },
                { "hevExitCode", exitCode },
                { "name", _tunName },
                { "routes", new List<string>(_routes) },
                { "lastError", _lastError },
            };
            return _json.Serialize(d);
        }

        private static string Error(string message)
        {
            return new JavaScriptSerializer().Serialize(
                new Dictionary<string, object> { { "ok", false }, { "error", message } });
        }

        private void StartTunnel(Dictionary<string, object> msg)
        {
            if (_child != null)
            {
                if (!_child.HasExited) return;
                Log("previous hev exited code=" + SafeExitCode(_child));
                _child = null;
            }
            _lastError = null;
            string name = Str(msg, "name", "FNTunnel");
            if (!System.Text.RegularExpressions.Regex.IsMatch(name, @"^[\w][\w .-]{0,63}$"))
                throw new Exception("invalid tun name");
            _tunName = name;
            int mtu = Int(msg, "mtu", 1500);
            string ipv4 = Str(msg, "ipv4", "198.51.100.1");
            string ipv6 = Str(msg, "ipv6", "fc00::1");
            string socksHost = Str(msg, "socksHost", "127.0.0.1");
            int socksPort = Int(msg, "socksPort", 1080);
            string logLevel = Str(msg, "logLevel", "info");
            var routes = StringList(msg, "routes");
            Log("start request: name=" + name + " ipv4=" + ipv4 + " socks=" + socksHost + ":" + socksPort
                + " routes=[" + string.Join(",", routes.ToArray()) + "] logLevel=" + logLevel);

            string hevExe = Path.Combine(_opts.HevDir, "hev-socks5-tunnel.exe");
            string wintun = Path.Combine(_opts.HevDir, "wintun.dll");
            VerifyPinned(hevExe);
            VerifyPinned(wintun);

            string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "FNTunnel");
            Directory.CreateDirectory(dir);
            _configPath = Path.Combine(dir, "hev.yml");
            string cfg = HevConfig(name, mtu, ipv4, ipv6, socksHost, socksPort, logLevel);
            File.WriteAllText(_configPath, cfg);
            Log("hev config: " + cfg.Replace("\r", "").Replace("\n", " | "));

            var psi = new ProcessStartInfo(hevExe, "\"" + _configPath + "\"")
            {
                WorkingDirectory = _opts.HevDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };
            var child = new Process { StartInfo = psi };
            child.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) Log("hev: " + e.Data); };
            child.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) Log("hev err: " + e.Data); };
            child.Start();
            child.EnableRaisingEvents = true;
            child.Exited += delegate { Log("hev exited code=" + SafeExitCode(child)); };
            child.BeginOutputReadLine();
            child.BeginErrorReadLine();
            _child = child;
            Log("hev started pid=" + child.Id);

            var startedAt = Stopwatch.StartNew();
            try
            {
                WaitForInterface(name);
                Log("interface ready after " + startedAt.ElapsedMilliseconds + "ms");
                LogInterfaceRows(name);
                foreach (string cidr in routes)
                {
                    AddRoute(cidr, name);
                    _routes.Add(cidr);
                    Log("route added: " + cidr + " on " + name);
                    LogRouteRows(cidr, name);
                }
                LogRouteTableSnapshot();
            }
            catch (Exception ex)
            {
                _lastError = ex.Message;
                Log("start failed: " + ex.Message);
                StopTunnel();
                throw;
            }
        }

        private void StopTunnel()
        {
            var child = _child;
            _child = null;
            if (child != null)
            {
                Log("stop: killing hev pid=" + child.Id + " hasExited=" + child.HasExited);
                try { if (!child.HasExited) child.Kill(); } catch { }
                try { child.WaitForExit(5000); } catch { }
            }
            foreach (string cidr in _routes.ToArray())
            {
                try
                {
                    RunNetsh(RouteArgs("delete", cidr, _tunName));
                    Log("route deleted: " + cidr);
                }
                catch (Exception ex) { Log("route delete failed: " + cidr + ": " + ex.Message); }
            }
            _routes.Clear();
            if (_configPath != null)
            {
                try { File.Delete(_configPath); } catch { }
                _configPath = null;
            }
        }

        private void WaitForInterface(string name)
        {
            for (int i = 0; i < 60; i++)
            {
                if (_child == null || _child.HasExited)
                    throw new Exception("hev exited before the TUN interface appeared");
                try
                {
                    // netsh exits 0 with empty output for an interface that does
                    // not exist yet, so an actual IPv4 address is the readiness
                    // signal - otherwise routes are added against a missing
                    // adapter and fail with a misleading "element not found".
                    string text = RunNetsh(new[] { "interface", "ipv4", "show", "addresses", name });
                    if (System.Text.RegularExpressions.Regex.IsMatch(text, @"\b\d{1,3}(\.\d{1,3}){3}\b"))
                    {
                        Log("interface ready: " + Flatten(text));
                        return;
                    }
                }
                catch { }
                Thread.Sleep(500);
            }
            Log("interface wait failed: no IPv4 address on " + name + " after 20 attempts");
            throw new Exception("TUN interface \"" + name + "\" did not appear");
        }

        private static string Flatten(string text)
        {
            var parts = new List<string>();
            foreach (string raw in (text ?? "").Split('\n'))
            {
                string t = raw.Trim();
                if (t.Length > 0) parts.Add(t);
            }
            return string.Join(" | ", parts.ToArray());
        }

        // Diagnostics for remote support: record what Windows actually sees for
        // the adapter and the routes, so a "traffic is not captured" report can
        // be judged from tunhost.log alone.
        private void LogInterfaceRows(string name)
        {
            try
            {
                string ifs = RunNetsh(new[] { "interface", "ipv4", "show", "interfaces" });
                foreach (string raw in ifs.Split('\n'))
                {
                    string t = raw.Trim();
                    if (t.Length > 0 && t.IndexOf(name, StringComparison.OrdinalIgnoreCase) >= 0)
                        Log("interface row: " + t);
                }
            }
            catch (Exception ex) { Log("interface table read failed: " + ex.Message); }
        }

        private void LogRouteRows(string cidr, string ifName)
        {
            try
            {
                string family = cidr.Contains(":") ? "ipv6" : "ipv4";
                string table = RunNetsh(new[] { "interface", family, "show", "route" });
                foreach (string raw in table.Split('\n'))
                {
                    string t = raw.Trim();
                    if (t.Length == 0) continue;
                    if (t.IndexOf(cidr, StringComparison.OrdinalIgnoreCase) >= 0 ||
                        t.IndexOf(ifName, StringComparison.OrdinalIgnoreCase) >= 0)
                        Log("route row: " + t);
                }
            }
            catch (Exception ex) { Log("route table read failed: " + ex.Message); }
        }

        private void LogRouteTableSnapshot()
        {
            try
            {
                string table = RunNetsh(new[] { "interface", "ipv4", "show", "route" });
                int count = 0;
                foreach (string raw in table.Split('\n'))
                {
                    string t = raw.Trim();
                    if (t.Length == 0) continue;
                    count++;
                    if (count <= 80) Log("route table: " + t);
                }
                if (count > 80) Log("route table truncated at 80 of " + count + " rows");
            }
            catch (Exception ex) { Log("route table snapshot failed: " + ex.Message); }
        }

        private static string[] RouteArgs(string action, string cidr, string ifName)
        {
            string addr = cidr;
            int prefix = 32;
            string family = "ipv4";
            int slash = cidr.IndexOf('/');
            if (slash >= 0) { addr = cidr.Substring(0, slash); prefix = int.Parse(cidr.Substring(slash + 1)); }
            if (addr.Contains(":")) { family = "ipv6"; }
            // Routes on an interface are on-link, so no nexthop is specified:
            // specifying nexthop=0.0.0.0 does not match the stored route, which
            // makes delete fail with "element not found".
            return new[] {
                "interface", family, action, "route",
                "prefix=" + addr + "/" + prefix,
                "interface=" + ifName,
                "store=active",
            };
        }

        private void AddRoute(string cidr, string ifName)
        {
            // The adapter can accept a name lookup before it is ready to take
            // routes, so "element not found" here is usually a race, not a
            // permanent error: retry, and treat an already-installed route as
            // success.
            Exception last = null;
            for (int i = 0; i < 20; i++)
            {
                if (_child == null || _child.HasExited)
                    throw new Exception("hev exited before the route could be added");
                if (RouteInstalled(cidr, ifName)) return;
                try
                {
                    RunNetsh(RouteArgs("add", cidr, ifName));
                    last = null;
                    break;
                }
                catch (Exception ex)
                {
                    last = ex;
                    Thread.Sleep(500);
                }
            }
            if (last != null)
                throw new Exception("could not add route " + cidr + " on " + ifName + ": " + last.Message);
            // netsh can report success while the route is silently dropped;
            // only trust a route that reads back from the live table.
            if (!RouteInstalled(cidr, ifName))
                throw new Exception("route " + cidr + " was not installed on " + ifName);
        }

        private bool RouteInstalled(string cidr, string ifName)
        {
            string family = cidr.Contains(":") ? "ipv6" : "ipv4";
            string table = RunNetsh(new[] { "interface", family, "show", "route" });
            foreach (string line in table.Split('\n'))
            {
                if (line.IndexOf(cidr, StringComparison.OrdinalIgnoreCase) >= 0 &&
                    line.IndexOf(ifName, StringComparison.OrdinalIgnoreCase) >= 0)
                    return true;
            }
            return false;
        }

        private static string RunNetsh(string[] args)
        {
            string full = string.Join(" ", QuoteEach(args));
            var psi = new ProcessStartInfo("netsh.exe", full)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = OemEncoding,
                StandardErrorEncoding = OemEncoding,
            };
            using (var p = Process.Start(psi))
            {
                string stdout = p.StandardOutput.ReadToEnd();
                string stderr = p.StandardError.ReadToEnd();
                p.WaitForExit();
                if (p.ExitCode != 0)
                    throw new Exception("netsh failed: " + (stderr.Length > 0 ? stderr : stdout).Trim());
                return stdout;
            }
        }

        private static IEnumerable<string> QuoteEach(string[] args)
        {
            foreach (string a in args)
            {
                if (a.IndexOf(' ') >= 0) yield return "\"" + a + "\"";
                else yield return a;
            }
        }

        private static void VerifyPinned(string file)
        {
            if (!File.Exists(file)) throw new Exception("missing " + Path.GetFileName(file));
            string expected;
            if (!Pinned.TryGetValue(Path.GetFileName(file), out expected))
                throw new Exception("no pinned hash for " + Path.GetFileName(file));
            using (var sha = SHA256.Create())
            using (var fs = File.OpenRead(file))
            {
                string actual = BitConverter.ToString(sha.ComputeHash(fs)).Replace("-", "");
                if (!string.Equals(actual, expected, StringComparison.OrdinalIgnoreCase))
                    throw new Exception("refusing to run " + Path.GetFileName(file) + ": SHA-256 mismatch");
            }
        }

        private static string HevConfig(string name, int mtu, string ipv4, string ipv6, string socksHost, int socksPort, string logLevel)
        {
            var sb = new StringBuilder();
            sb.AppendLine("tunnel:");
            sb.AppendLine("  name: " + name);
            sb.AppendLine("  mtu: " + mtu);
            sb.AppendLine("  multi-queue: false");
            sb.AppendLine("  ipv4: " + ipv4);
            if (!string.IsNullOrEmpty(ipv6)) sb.AppendLine("  ipv6: '" + ipv6 + "'");
            sb.AppendLine("  icmp: 'off'");
            sb.AppendLine();
            sb.AppendLine("socks5:");
            sb.AppendLine("  address: " + socksHost);
            sb.AppendLine("  port: " + socksPort);
            sb.AppendLine("  domain-address-type: unspec");
            sb.AppendLine("  udp: 'udp'");
            sb.AppendLine();
            sb.AppendLine("misc:");
            sb.AppendLine("  log-level: " + logLevel);
            return sb.ToString();
        }

        private static string Str(Dictionary<string, object> msg, string key, string fallback)
        {
            object v;
            if (msg.TryGetValue(key, out v) && v is string && ((string)v).Length > 0) return (string)v;
            return fallback;
        }

        private static int Int(Dictionary<string, object> msg, string key, int fallback)
        {
            object v;
            if (msg.TryGetValue(key, out v) && v != null)
            {
                try { return Convert.ToInt32(v); } catch { }
            }
            return fallback;
        }

        private static List<string> StringList(Dictionary<string, object> msg, string key)
        {
            var list = new List<string>();
            object v;
            if (msg.TryGetValue(key, out v))
            {
                var s = v as string;
                if (s != null) { list.Add(s); return list; }
                var arr = v as System.Collections.IEnumerable;
                if (arr != null)
                    foreach (object o in arr)
                    {
                        var item = o as string;
                        if (item != null) list.Add(item);
                    }
            }
            return list;
        }

        private static readonly object LogLock = new object();

        // netsh writes in the console (OEM) code page, so read it back with the
        // same encoding instead of .NET's default UTF-8, which mangles CJK text.
        private static readonly Encoding OemEncoding =
            Encoding.GetEncoding(System.Globalization.CultureInfo.CurrentCulture.TextInfo.OEMCodePage);

        private static void Log(string line)
        {
            try
            {
                string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "FNTunnel");
                Directory.CreateDirectory(dir);
                lock (LogLock)
                {
                    string file = Path.Combine(dir, "tunhost.log");
                    var info = new FileInfo(file);
                    if (info.Exists && info.Length > 1024 * 1024) File.Delete(file);
                    File.AppendAllText(file, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ") + line + "\r\n");
                }
            }
            catch { }
        }
    }
}
