// WebView2 login bridge for the FN Connect tunnel client.
//
// Opens the FN Connect entry in an embedded WebView2 window so the user can
// sign in normally. A small bridge object is injected ONLY on the approved
// tunnel origin and only into the top-level document; the FN login pages never
// see it. The bridge can do exactly one thing: hand a device token to the
// local client. It never exposes files, processes, shell or the cookie jar.
//
// The token is protected with DPAPI (current user) before it touches disk and
// is delivered to the loopback control server with a one-time nonce.

using System;
using System.Drawing;
using System.IO;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using WebView2Control = Microsoft.Web.WebView2.WinForms.WebView2;

namespace FnTunnel
{
    internal sealed class Options
    {
        public string Mode = "";
        public string Url = "";
        public string Origin = "";
        public string Callback = "";
        public string Nonce = "";
        public string TokenFile = "";
        public string UserDataDir = "";

        public const string Usage =
            "usage:\n" +
            "  WebViewLogin.exe login --url <https-url> --origin <https-origin>\n" +
            "      [--callback <http://127.0.0.1:port/path> --nonce <hex>]\n" +
            "      [--token-file <path>] [--user-data-dir <dir>]\n" +
            "  WebViewLogin.exe read-token --token-file <path>\n" +
            "  WebViewLogin.exe save-token --token-file <path>   (token from stdin)\n" +
            "  WebViewLogin.exe clear-token --token-file <path>";

        public static Options Parse(string[] args)
        {
            var opts = new Options();
            if (args.Length == 0) throw new ArgumentException("missing mode");
            opts.Mode = args[0];
            if (opts.Mode != "login" && opts.Mode != "read-token" && opts.Mode != "save-token" && opts.Mode != "clear-token")
                throw new ArgumentException("unknown mode: " + opts.Mode);

            for (int i = 1; i < args.Length; i += 2)
            {
                if (i + 1 >= args.Length) throw new ArgumentException("missing value for " + args[i]);
                string key = args[i];
                string value = args[i + 1];
                switch (key)
                {
                    case "--url": opts.Url = value; break;
                    case "--origin": opts.Origin = value; break;
                    case "--callback": opts.Callback = value; break;
                    case "--nonce": opts.Nonce = value; break;
                    case "--token-file": opts.TokenFile = value; break;
                    case "--user-data-dir": opts.UserDataDir = value; break;
                    default: throw new ArgumentException("unknown option: " + key);
                }
            }

            if (opts.Mode == "login")
            {
                Uri url = RequireAbsolute(opts.Url, "--url");
                if (url.Scheme != Uri.UriSchemeHttps && !IsLoopbackHost(url.Host))
                    throw new ArgumentException("--url must be https");
                Uri origin = RequireAbsolute(opts.Origin, "--origin");
                if (origin.AbsolutePath != "/" || origin.Query.Length > 0 || origin.Fragment.Length > 0)
                    throw new ArgumentException("--origin must be scheme://host[:port] without a path");
                opts.Origin = origin.GetLeftPart(UriPartial.Authority);
                if (opts.Callback.Length > 0)
                {
                    Uri cb = RequireAbsolute(opts.Callback, "--callback");
                    if (cb.Scheme != Uri.UriSchemeHttp || !IsLoopbackHost(cb.Host))
                        throw new ArgumentException("--callback must be a loopback http URL");
                    if (!IsHex(opts.Nonce) || opts.Nonce.Length < 32)
                        throw new ArgumentException("--nonce must be at least 32 hex characters");
                }
                if (opts.UserDataDir.Length == 0)
                {
                    opts.UserDataDir = Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                        "FNTunnel", "WebView2");
                }
            }
            else
            {
                if (opts.TokenFile.Length == 0) throw new ArgumentException("--token-file is required");
            }
            return opts;
        }

        private static Uri RequireAbsolute(string value, string name)
        {
            Uri uri;
            if (string.IsNullOrEmpty(value) || !Uri.TryCreate(value, UriKind.Absolute, out uri))
                throw new ArgumentException(name + " must be an absolute URL");
            return uri;
        }

        private static bool IsLoopbackHost(string host)
        {
            return host == "127.0.0.1" || host == "::1" || host == "localhost";
        }

        private static bool IsHex(string s)
        {
            if (string.IsNullOrEmpty(s)) return false;
            foreach (char c in s)
            {
                if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'))) return false;
            }
            return true;
        }
    }

    internal static class TokenStore
    {
        private static readonly byte[] Entropy = Encoding.UTF8.GetBytes("FnTunnel/device-token/v1");

        public static void Save(string file, string token)
        {
            string full = Path.GetFullPath(file);
            string dir = Path.GetDirectoryName(full);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            byte[] data = ProtectedData.Protect(
                Encoding.UTF8.GetBytes(token), Entropy, DataProtectionScope.CurrentUser);
            File.WriteAllBytes(full, data);
        }

        public static int Read(string file)
        {
            try
            {
                byte[] data = File.ReadAllBytes(file);
                string token = Encoding.UTF8.GetString(
                    ProtectedData.Unprotect(data, Entropy, DataProtectionScope.CurrentUser));
                Console.Out.Write(token);
                return 0;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("read-token failed: " + ex.Message);
                return 1;
            }
        }

        public static int Clear(string file)
        {
            try
            {
                if (File.Exists(file)) File.Delete(file);
                return 0;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("clear-token failed: " + ex.Message);
                return 1;
            }
        }

        public static int SaveFromStdin(string file)
        {
            try
            {
                string token = (Console.In.ReadToEnd() ?? "").Trim();
                if (token.Length == 0) throw new ArgumentException("no token on stdin");
                Save(file, token);
                return 0;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("save-token failed: " + ex.Message);
                return 1;
            }
        }
    }

    internal sealed class LoginForm : Form
    {
        private const string TokenPrefix = "fn-tunnel-token:";

        // Injected only after a successful top-level navigation to the
        // approved origin. ES5 so it also works on older EdgeHTML fallbacks.
        private const string BridgeScript =
            "(function () {\n" +
            "  if (window.__fnTunnelBridge) return;\n" +
            "  function post(m) { try { window.chrome.webview.postMessage(m); } catch (e) {} }\n" +
            "  window.__fnTunnelBridge = {\n" +
            "    postToken: function (t) { post('fn-tunnel-token:' + String(t || '')); },\n" +
            "    ready: function () { post('fn-tunnel-ready'); }\n" +
            "  };\n" +
            "  post('fn-tunnel-ready');\n" +
            "  try { document.dispatchEvent(new Event('fn-tunnel-bridge-ready')); } catch (e) {}\n" +
            "})();";

        private readonly Options _opts;
        private readonly Uri _approved;
        private readonly WebView2Control _view;
        public int ExitCode = 2;

        public LoginForm(Options opts)
        {
            _opts = opts;
            _approved = new Uri(opts.Origin);
            Text = "FN Connect 登录";
            Width = 1024;
            Height = 768;
            MinimumSize = new Size(640, 480);
            StartPosition = FormStartPosition.CenterScreen;
            _view = new WebView2Control();
            _view.Dock = DockStyle.Fill;
            Controls.Add(_view);
            Shown += OnShown;
        }

        private async void OnShown(object sender, EventArgs e)
        {
            try
            {
                CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(
                    null, _opts.UserDataDir, null);
                await _view.EnsureCoreWebView2Async(env);
                CoreWebView2 core = _view.CoreWebView2;
                CoreWebView2Settings settings = core.Settings;
                settings.AreHostObjectsAllowed = false;
                settings.IsWebMessageEnabled = true;
                settings.AreDevToolsEnabled = false;
                settings.AreDefaultContextMenusEnabled = false;
                settings.IsStatusBarEnabled = false;
                core.WebMessageReceived += OnWebMessage;
                core.NavigationCompleted += OnNavigationCompleted;
                core.Navigate(_opts.Url);
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "无法启动内置浏览器:\n" + ex.Message,
                    "FN Connect 登录", MessageBoxButtons.OK, MessageBoxIcon.Error);
                ExitCode = 3;
                Close();
            }
        }

        private void OnNavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            CoreWebView2 core = _view.CoreWebView2;
            if (core == null || !e.IsSuccess) return;
            if (!IsApprovedOrigin(core.Source)) return;
            core.ExecuteScriptAsync(BridgeScript);
        }

        private void OnWebMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            // Only the approved origin may talk to the bridge, and only from
            // the top-level document (a subframe must not impersonate it).
            if (!IsApprovedOrigin(e.Source)) return;
            if (!IsTopLevelDocument(e.Source)) return;

            string message;
            try { message = e.TryGetWebMessageAsString(); }
            catch { return; }
            if (message == null) return;

            if (message == "fn-tunnel-ready")
            {
                Text = "FN Connect 登录 - 已就绪";
                return;
            }
            if (!message.StartsWith(TokenPrefix, StringComparison.Ordinal)) return;

            string token = message.Substring(TokenPrefix.Length).Trim();
            if (!ValidToken(token))
            {
                MessageBox.Show(this, "收到的设备令牌格式无效,已忽略。",
                    "FN Connect 登录", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            try
            {
                if (_opts.TokenFile.Length > 0) TokenStore.Save(_opts.TokenFile, token);
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "无法保存设备令牌:\n" + ex.Message,
                    "FN Connect 登录", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }

            string callback = _opts.Callback;
            string nonce = _opts.Nonce;
            ThreadPool.QueueUserWorkItem(delegate
            {
                string error = null;
                if (callback.Length > 0)
                {
                    try { PostToken(callback, nonce, token); }
                    catch (Exception ex) { error = ex.Message; }
                }
                BeginInvoke(new Action(delegate
                {
                    if (error != null)
                    {
                        MessageBox.Show(this, "无法通知本地客户端:\n" + error,
                            "FN Connect 登录", MessageBoxButtons.OK, MessageBoxIcon.Error);
                        return;
                    }
                    ExitCode = 0;
                    Close();
                }));
            });
        }

        private bool IsApprovedOrigin(string uriText)
        {
            Uri uri;
            if (!Uri.TryCreate(uriText, UriKind.Absolute, out uri)) return false;
            return uri.Scheme == _approved.Scheme
                && string.Equals(uri.Host, _approved.Host, StringComparison.OrdinalIgnoreCase)
                && uri.Port == _approved.Port;
        }

        private bool IsTopLevelDocument(string uriText)
        {
            Uri source, top;
            if (!Uri.TryCreate(uriText, UriKind.Absolute, out source)) return false;
            if (!Uri.TryCreate(_view.CoreWebView2.Source, UriKind.Absolute, out top)) return false;
            return source.Scheme == top.Scheme
                && string.Equals(source.Host, top.Host, StringComparison.OrdinalIgnoreCase)
                && source.Port == top.Port
                && source.AbsolutePath == top.AbsolutePath
                && source.Query == top.Query;
        }

        private static bool ValidToken(string token)
        {
            if (token == null) return false;
            string t = token.Trim();
            if (t.Length < 8 || t.Length > 512) return false;
            foreach (char c in t)
            {
                if (char.IsControl(c) || char.IsWhiteSpace(c)) return false;
            }
            return true;
        }

        private static void PostToken(string callback, string nonce, string token)
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(callback);
            req.Method = "POST";
            req.ContentType = "application/json";
            req.Headers["X-FN-Tunnel-Nonce"] = nonce;
            req.Timeout = 5000;
            req.ReadWriteTimeout = 5000;
            byte[] body = Encoding.UTF8.GetBytes("{\"token\":\"" + EscapeJson(token) + "\"}");
            req.ContentLength = body.Length;
            using (Stream s = req.GetRequestStream()) s.Write(body, 0, body.Length);
            using (HttpWebResponse res = (HttpWebResponse)req.GetResponse())
            {
                if ((int)res.StatusCode < 200 || (int)res.StatusCode > 299)
                    throw new IOException("HTTP " + (int)res.StatusCode);
            }
        }

        private static string EscapeJson(string s)
        {
            var sb = new StringBuilder(s.Length + 8);
            foreach (char c in s)
            {
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
                        else sb.Append(c);
                        break;
                }
            }
            return sb.ToString();
        }
    }

    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            Options opts;
            try { opts = Options.Parse(args); }
            catch (ArgumentException ex)
            {
                Console.Error.WriteLine(ex.Message);
                Console.Error.WriteLine(Options.Usage);
                return 64;
            }

            if (opts.Mode == "read-token") return TokenStore.Read(opts.TokenFile);
            if (opts.Mode == "save-token") return TokenStore.SaveFromStdin(opts.TokenFile);
            if (opts.Mode == "clear-token") return TokenStore.Clear(opts.TokenFile);

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            using (var form = new LoginForm(opts))
            {
                Application.Run(form);
                return form.ExitCode;
            }
        }
    }
}
