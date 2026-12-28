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
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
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
        public string EntryCallback = "";
        public string Nonce = "";
        public string TokenFile = "";
        public string CookieFile = "";
        public string UserDataDir = "";
        public string ProbeFile = "";

        public const string Usage =
            "usage:\n" +
            "  WebViewLogin.exe login --url <https-url | http://lan-host> --origin <origin>\n" +
            "      [--callback <http://127.0.0.1:port/path> --nonce <hex>]\n" +
            "      [--entry-callback <http://127.0.0.1:port/path>]\n" +
            "      [--token-file <path>] [--cookie-file <path>] [--user-data-dir <dir>]\n" +
            "  WebViewLogin.exe read-token --token-file <path>\n" +
            "  WebViewLogin.exe save-token --token-file <path>   (token from stdin)\n" +
            "  WebViewLogin.exe clear-token --token-file <path>\n" +
            "  WebViewLogin.exe read-cookies --cookie-file <path>\n" +
            "  WebViewLogin.exe save-cookies --cookie-file <path>   (cookie header from stdin)\n" +
            "  WebViewLogin.exe clear-cookies --cookie-file <path>";

        private static readonly string[] Modes = {
            "login", "read-token", "save-token", "clear-token",
            "read-cookies", "save-cookies", "clear-cookies",
        };

        public static Options Parse(string[] args)
        {
            var opts = new Options();
            if (args.Length == 0) throw new ArgumentException("missing mode");
            opts.Mode = args[0];
            if (Array.IndexOf(Modes, opts.Mode) < 0)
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
                    case "--entry-callback": opts.EntryCallback = value; break;
                    case "--nonce": opts.Nonce = value; break;
                    case "--token-file": opts.TokenFile = value; break;
                    case "--cookie-file": opts.CookieFile = value; break;
                    case "--user-data-dir": opts.UserDataDir = value; break;
                    case "--probe-file": opts.ProbeFile = value; break;
                    default: throw new ArgumentException("unknown option: " + key);
                }
            }

            if (opts.Mode == "login")
            {
                Uri url = RequireAbsolute(opts.Url, "--url");
                // https anywhere; plain http only for loopback or private LAN
                // hosts, where the gateway has no certificate.
                bool https = url.Scheme == Uri.UriSchemeHttps;
                bool lanHttp = url.Scheme == Uri.UriSchemeHttp && IsPrivateHost(url.Host);
                if (!https && !lanHttp)
                    throw new ArgumentException("--url must be https, or http on a loopback/private host");
                Uri origin = RequireAbsolute(opts.Origin, "--origin");
                if (origin.AbsolutePath != "/" || origin.Query.Length > 0 || origin.Fragment.Length > 0)
                    throw new ArgumentException("--origin must be scheme://host[:port] without a path");
                opts.Origin = origin.GetLeftPart(UriPartial.Authority);
                if (opts.Callback.Length > 0 || opts.EntryCallback.Length > 0)
                {
                    if (opts.Callback.Length == 0)
                        throw new ArgumentException("--entry-callback requires --callback");
                    Uri cb = RequireAbsolute(opts.Callback, "--callback");
                    if (cb.Scheme != Uri.UriSchemeHttp || !IsLoopbackHost(cb.Host))
                        throw new ArgumentException("--callback must be a loopback http URL");
                    if (opts.EntryCallback.Length > 0)
                    {
                        Uri entryCb = RequireAbsolute(opts.EntryCallback, "--entry-callback");
                        if (entryCb.Scheme != Uri.UriSchemeHttp || !IsLoopbackHost(entryCb.Host))
                            throw new ArgumentException("--entry-callback must be a loopback http URL");
                    }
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
                bool cookieMode = opts.Mode.EndsWith("cookies", StringComparison.Ordinal);
                if (cookieMode)
                {
                    if (opts.CookieFile.Length == 0) throw new ArgumentException("--cookie-file is required");
                }
                else if (opts.TokenFile.Length == 0) throw new ArgumentException("--token-file is required");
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

        private static bool IsPrivateHost(string host)
        {
            if (IsLoopbackHost(host)) return true;
            System.Net.IPAddress ip;
            if (!System.Net.IPAddress.TryParse(host, out ip)) return false;
            byte[] b = ip.GetAddressBytes();
            if (b.Length == 4)
            {
                return b[0] == 10
                    || (b[0] == 172 && b[1] >= 16 && b[1] <= 31)
                    || (b[0] == 192 && b[1] == 168)
                    || (b[0] == 169 && b[1] == 254);
            }
            if (b.Length == 16)
            {
                // fc00::/7 unique local, fe80::/10 link local
                return (b[0] & 0xfe) == 0xfc || (b[0] == 0xfe && (b[1] & 0xc0) == 0x80);
            }
            return false;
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

    internal static class CookieStore
    {
        private const string V2Header = "FnTunnelCookies/v2";
        private static readonly byte[] Entropy = Encoding.UTF8.GetBytes("FnTunnel/session-cookie/v1");

        internal sealed class Record
        {
            public string Domain = "";
            public string Path = "/";
            public string Name = "";
            public string Value = "";
            public string SameSite = "";
            public bool Secure;
            public bool HttpOnly;
            public bool Session = true;
            public long ExpiresTicks;
        }

        private static void SavePlain(string file, string text)
        {
            string full = Path.GetFullPath(file);
            string dir = Path.GetDirectoryName(full);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            byte[] data = ProtectedData.Protect(
                Encoding.UTF8.GetBytes(text), Entropy, DataProtectionScope.CurrentUser);
            File.WriteAllBytes(full, data);
        }

        private static string ReadPlain(string file)
        {
            byte[] data = File.ReadAllBytes(file);
            return Encoding.UTF8.GetString(
                ProtectedData.Unprotect(data, Entropy, DataProtectionScope.CurrentUser));
        }

        private static string B64(string s)
        {
            return Convert.ToBase64String(Encoding.UTF8.GetBytes(s ?? ""));
        }

        private static string UnB64(string s)
        {
            try { return Encoding.UTF8.GetString(Convert.FromBase64String(s ?? "")); }
            catch { return ""; }
        }

        public static string SerializeRecords(List<Record> records)
        {
            StringBuilder sb = new StringBuilder();
            sb.Append(V2Header).Append('\n');
            if (records != null)
            {
                foreach (Record rec in records)
                {
                    if (rec == null || string.IsNullOrEmpty(rec.Name)) continue;
                    sb.Append(B64(rec.Domain)).Append('\t')
                        .Append(B64(string.IsNullOrEmpty(rec.Path) ? "/" : rec.Path)).Append('\t')
                        .Append(B64(rec.Name)).Append('\t')
                        .Append(B64(rec.Value)).Append('\t')
                        .Append(rec.Secure ? "1" : "0").Append('\t')
                        .Append(rec.HttpOnly ? "1" : "0").Append('\t')
                        .Append(rec.Session ? "1" : "0").Append('\t')
                        .Append(rec.ExpiresTicks.ToString(System.Globalization.CultureInfo.InvariantCulture)).Append('\t')
                        .Append(B64(rec.SameSite)).Append('\n');
                }
            }
            return sb.ToString();
        }

        public static bool TryParseRecords(string text, out List<Record> records)
        {
            records = new List<Record>();
            if (text == null) return false;
            string[] lines = text.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n');
            if (lines.Length == 0 || lines[0] != V2Header) return false;
            for (int i = 1; i < lines.Length; i++)
            {
                string line = lines[i];
                if (line.Length == 0) continue;
                string[] parts = line.Split('\t');
                if (parts.Length < 9) return false;
                Record rec = new Record();
                rec.Domain = UnB64(parts[0]);
                rec.Path = UnB64(parts[1]);
                rec.Name = UnB64(parts[2]);
                rec.Value = UnB64(parts[3]);
                rec.Secure = parts[4] == "1";
                rec.HttpOnly = parts[5] == "1";
                rec.Session = parts[6] != "0";
                long ticks = 0;
                long.TryParse(parts[7], out ticks);
                rec.ExpiresTicks = ticks;
                rec.SameSite = UnB64(parts[8]);
                if (rec.Path.Length == 0) rec.Path = "/";
                if (rec.Name.Length > 0) records.Add(rec);
            }
            return true;
        }

        internal static bool IsDomainRecord(Record rec)
        {
            string d = rec == null ? "" : (rec.Domain ?? "").Trim();
            return d.StartsWith(".", StringComparison.Ordinal);
        }

        internal static string BaseDomain(string domain)
        {
            return (domain ?? "").Trim().TrimStart('.');
        }

        internal static bool HostCoveredByDomain(string host, string domain)
        {
            string h = (host ?? "").Trim().TrimStart('.').ToLowerInvariant();
            string d = BaseDomain(domain).ToLowerInvariant();
            if (h.Length == 0 || d.Length == 0) return false;
            return h == d || h.EndsWith("." + d, StringComparison.Ordinal);
        }

        // FN Connect issues entry-token on a parent domain, but an older
        // host-only copy can linger in the WebView profile for the entry host.
        // Prefer the parent-domain record (longest domain first) and drop
        // same-named host-only duplicates so the edge never sees the stale copy.
        public static List<Record> EffectiveRecords(List<Record> records)
        {
            var result = new List<Record>();
            if (records == null) return result;
            var domains = new List<Record>();
            var hosts = new List<Record>();
            foreach (Record rec in records)
            {
                if (rec == null || string.IsNullOrEmpty(rec.Name)) continue;
                if (IsDomainRecord(rec)) domains.Add(rec);
                else hosts.Add(rec);
            }
            domains.Sort(delegate (Record a, Record b)
            {
                return BaseDomain(b.Domain).Length.CompareTo(BaseDomain(a.Domain).Length);
            });
            var used = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (Record rec in domains)
            {
                if (used.Add(rec.Name)) result.Add(rec);
            }
            foreach (Record rec in hosts)
            {
                if (used.Add(rec.Name)) result.Add(rec);
            }
            return result;
        }

        public static string BuildHeader(List<Record> records)
        {
            StringBuilder sb = new StringBuilder();
            foreach (Record rec in EffectiveRecords(records))
            {
                if (sb.Length > 0) sb.Append("; ");
                sb.Append(rec.Name).Append('=').Append(rec.Value ?? "");
            }
            return sb.ToString();
        }

        public static void SaveRecords(string file, List<Record> records)
        {
            SavePlain(file, SerializeRecords(EffectiveRecords(records)));
        }

        public static void Save(string file, string cookie)
        {
            SavePlain(file, cookie);
        }

        public static List<Record> LoadRecords(string file)
        {
            var records = new List<Record>();
            try
            {
                if (!File.Exists(file)) return records;
                string plain = ReadPlain(file);
                List<Record> parsed;
                if (TryParseRecords(plain, out parsed)) return EffectiveRecords(parsed);
                // Legacy flat header: apply each name=value pair to the login hosts.
                foreach (string pair in plain.Split(';'))
                {
                    string p = pair.Trim();
                    if (p.Length == 0) continue;
                    int eq = p.IndexOf('=');
                    if (eq <= 0) continue;
                    Record rec = new Record();
                    rec.Name = p.Substring(0, eq).Trim();
                    rec.Value = p.Substring(eq + 1).Trim();
                    rec.Path = "/";
                    rec.Session = true;
                    if (rec.Name.Length > 0) records.Add(rec);
                }
                return EffectiveRecords(records);
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("cookie load failed: " + ex.Message);
                return records;
            }
        }

        public static int Read(string file)
        {
            try
            {
                string plain = ReadPlain(file);
                List<Record> records;
                if (TryParseRecords(plain, out records)) plain = BuildHeader(records);
                Console.Out.Write(plain);
                return 0;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("read-cookies failed: " + ex.Message);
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
                Console.Error.WriteLine("clear-cookies failed: " + ex.Message);
                return 1;
            }
        }

        public static int SaveFromStdin(string file)
        {
            try
            {
                string cookie = (Console.In.ReadToEnd() ?? "").Trim();
                if (cookie.Length == 0) throw new ArgumentException("no cookie on stdin");
                // When the Node side saves a cookie header captured by the login
                // helper, keep any structured (domain/path/flags) records already
                // on disk so restoring the WebView can put each cookie back on the
                // right host. Unknown pairs are kept as host-less records.
                List<Record> existing = null;
                try
                {
                    if (File.Exists(file))
                    {
                        string plain = ReadPlain(file);
                        List<Record> parsed;
                        if (TryParseRecords(plain, out parsed)) existing = parsed;
                    }
                }
                catch { }
                if (existing != null && existing.Count > 0)
                {
                    foreach (string pair in cookie.Split(';'))
                    {
                        string p = pair.Trim();
                        if (p.Length == 0) continue;
                        int eq = p.IndexOf('=');
                        if (eq <= 0) continue;
                        string name = p.Substring(0, eq).Trim();
                        string value = p.Substring(eq + 1).Trim();
                        if (name.Length == 0) continue;
                        bool foundExact = false;
                        int firstMatch = -1;
                        bool multiple = false;
                        for (int i = 0; i < existing.Count; i++)
                        {
                            if (existing[i].Name != name) continue;
                            if (existing[i].Value == value) { foundExact = true; break; }
                            if (firstMatch < 0) firstMatch = i;
                            else multiple = true;
                        }
                        if (foundExact) continue;
                        if (firstMatch >= 0 && !multiple)
                        {
                            existing[firstMatch].Value = value;
                        }
                        else
                        {
                            Record rec = new Record();
                            rec.Name = name;
                            rec.Value = value;
                            rec.Path = "/";
                            rec.Session = true;
                            existing.Add(rec);
                        }
                    }
                    SaveRecords(file, existing);
                }
                else
                {
                    Save(file, cookie);
                }
                return 0;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("save-cookies failed: " + ex.Message);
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

        // Runs on every top-level page in the login window. Once the fnOS
        // desktop appears it opens Docker, loads the container list, hovers the
        // fn-tunnel-gateway shortcut and captures window.open's gateway URL.
        // Only the loopback Node side validates and derives the entry URL.
        private const string DiscoveryScript = @"
(function () {
  if (window.__fnTunnelAutoDiscovery) return;
  var state = {
    reportedLogin: false,
    reportedGateway: false,
    reportedTimeout: false,
    loginAt: 0,
    dockerClickedAt: 0,
    iframeNavAt: 0,
    hoverAt: 0,
    clickAt: 0,
    stage: 'waiting',
    lastStage: ''
  };
  window.__fnTunnelAutoDiscovery = state;
  function post(m) { try { window.chrome.webview.postMessage(m); } catch (e) {} }
  function status(s) {
    if (state.lastStage === s) return;
    state.lastStage = s;
    state.stage = s;
    post('fn-tunnel-discovery-stage:' + s);
  }
  function synth(win, el, types) {
    if (!el || !win) return;
    var r = el.getBoundingClientRect();
    var x = r.left + r.width / 2;
    var y = r.top + r.height / 2;
    var base = {
      bubbles: true, cancelable: true, composed: true, view: win,
      clientX: x, clientY: y, screenX: x, screenY: y,
      button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true
    };
    for (var i = 0; i < types.length; i++) {
      var t = types[i];
      try {
        if (t.indexOf('pointer') === 0) {
          if (typeof win.PointerEvent === 'function') el.dispatchEvent(new win.PointerEvent(t, base));
        } else {
          el.dispatchEvent(new win.MouseEvent(t, base));
        }
      } catch (e) {}
    }
  }
  function findDockerIcon() {
    var items = document.querySelectorAll('[data-desktop-item-id]');
    var fallback = null;
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      var txt = (item.textContent || '').trim();
      if (txt === 'Docker') {
        return item.querySelector('[data-desktop-item-context-hotspot=""true""]') || item;
      }
      if (!fallback && txt.indexOf('Docker') >= 0) fallback = item;
    }
    if (!fallback) return null;
    return fallback.querySelector('[data-desktop-item-context-hotspot=""true""]') || fallback;
  }
  function getDockerFrame() {
    var frames = document.querySelectorAll('iframe');
    for (var i = 0; i < frames.length; i++) {
      var src = frames[i].src || '';
      if (src.indexOf('/apps/docker/') >= 0) return frames[i];
    }
    for (var j = 0; j < frames.length; j++) {
      try {
        var p = frames[j].contentWindow && frames[j].contentWindow.location.pathname;
        if (p && p.indexOf('/apps/docker/') === 0) return frames[j];
      } catch (e) {}
    }
    return null;
  }
  function postGateway(url) {
    if (!url || state.reportedGateway) return;
    state.reportedGateway = true;
    status('gateway');
    post('fn-tunnel-gateway:' + String(url));
  }
  function forceHover(el) {
    for (var n = 0, cur = el; cur && n < 3; n++, cur = cur.parentElement) {
      if (cur.__fnTunnelHoverForced) continue;
      (function (node) {
        try {
          var orig = node.matches;
          node.matches = function (sel) {
            if (sel === ':hover') return true;
            return orig ? orig.call(this, sel) : false;
          };
          node.__fnTunnelHoverForced = true;
        } catch (e) {}
      })(cur);
    }
  }
  function pickItem(items) {
    for (var i = 0; i < items.length; i++) {
      var label = (items[i].textContent || '').trim();
      if (label.split(':')[0] === '18081') return items[i];
    }
    return items[0] || null;
  }
  function tick() {
    try {
      if (state.reportedGateway) return;
      if (state.reportedLogin && !state.reportedTimeout && Date.now() - state.loginAt > 60000) {
        state.reportedTimeout = true;
        status('timeout');
        post('fn-tunnel-discovery-failed:timeout');
      }
      var frame = getDockerFrame();
      if (!frame) {
        var icon = findDockerIcon();
        if (!icon) return;
        if (!state.reportedLogin) {
          state.reportedLogin = true;
          state.loginAt = Date.now();
          post('fn-tunnel-login-ok');
          status('opening-docker');
        }
        if (!state.dockerClickedAt || Date.now() - state.dockerClickedAt > 6000) {
          state.dockerClickedAt = Date.now();
          synth(window, icon, ['pointerover', 'mouseover', 'pointerenter', 'mouseenter', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']);
        }
        return;
      }
      if (!state.reportedLogin) {
        state.reportedLogin = true;
        state.loginAt = Date.now();
        post('fn-tunnel-login-ok');
      }
      var d, w;
      try {
        d = frame.contentDocument;
        w = frame.contentWindow;
      } catch (e) { return; }
      if (!d || !w) return;
      var href = '';
      try { href = String(w.location.href || ''); } catch (e) {}
      if (state.stage === 'opening-docker' || state.stage === 'waiting') status('docker');
      if (href.indexOf('/apps/docker/container') < 0) {
        if (!state.iframeNavAt || Date.now() - state.iframeNavAt > 8000) {
          state.iframeNavAt = Date.now();
          var target = '/apps/docker/container';
          try {
            var o = w.location.origin;
            if (o && o !== 'null') target = o + target;
          } catch (e) {}
          try { frame.src = target; } catch (e) {}
        }
        return;
      }
      var titleEl = d.querySelector('[title=""fn-tunnel-gateway""]');
      if (!titleEl) {
        status('finding-gateway');
        return;
      }
      var card = titleEl;
      var btn = null;
      for (var up = 0; up < 8 && card; up++) {
        if (card.querySelector) btn = card.querySelector('button[title=""快捷访问""]');
        if (btn) break;
        card = card.parentElement;
      }
      if (!btn) {
        status('finding-gateway');
        return;
      }
      if (!w.__fnTunnelOpenPatched) {
        try {
          Object.defineProperty(w, 'open', {
            configurable: true,
            value: function (u) { postGateway(u); return null; }
          });
          w.__fnTunnelOpenPatched = true;
        } catch (e) {}
      }
      var items = d.querySelectorAll('li.semi-dropdown-item');
      var picked = items.length ? pickItem(items) : null;
      if (!picked) {
        state.clickAt = 0;
        if (!state.hoverAt || Date.now() - state.hoverAt > 2500) {
          state.hoverAt = Date.now();
          status('hovering');
          forceHover(btn);
          synth(w, btn, ['pointerover', 'mouseover', 'pointerenter', 'mouseenter', 'pointermove', 'mousemove']);
        }
        return;
      }
      if (!state.clickAt || Date.now() - state.clickAt > 3000) {
        state.clickAt = Date.now();
        status('clicking');
        synth(w, picked, ['pointerover', 'mouseover', 'pointerenter', 'mouseenter', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']);
      }
    } catch (e) {
      post('fn-tunnel-discovery-error:' + String(e && e.message ? e.message : e));
    }
  }
  state.timer = setInterval(tick, 500);
  tick();
})();";

        private readonly Options _opts;
        private readonly Uri _approved;
        private readonly WebView2Control _view;
        private bool _cookieSaved;
        private bool _closing;
        private bool _autoClosing;
        private bool _gatewayPending;
        private string _pendingEntryOrigin = "";
        private System.Windows.Forms.Timer _entryTimer;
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
            Load += OnLoad;
        }

        private int _raiseTries;
        private System.Windows.Forms.Timer _raiseTimer;
        private bool _everForeground;

        // The login window is spawned by a background node process, so Windows
        // keeps it behind whatever the user is looking at. Keep re-raising for
        // a few seconds (WebView2 init can steal the foreground again) until we
        // actually own the foreground.
        private void StartRaise()
        {
            if (_raiseTimer != null) return;
            _raiseTries = 0;
            _raiseTimer = new System.Windows.Forms.Timer { Interval = 300 };
            _raiseTimer.Tick += delegate { RaiseFront(); };
            _raiseTimer.Start();
            RaiseFront();
        }

        private void RaiseFront()
        {
            if (NativeMethods.IsForeground(Handle))
            {
                _everForeground = true;
                StopRaise();
                return;
            }
            NativeMethods.BringToFront(Handle);
            if (++_raiseTries >= 20) StopRaise();
        }

        private void StopRaise()
        {
            if (_raiseTimer == null) return;
            _raiseTimer.Stop();
            _raiseTimer.Dispose();
            _raiseTimer = null;
        }

        private void OnLoad(object sender, EventArgs e)
        {
            StartRaise();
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
                if (_opts.ProbeFile.Length > 0)
                {
                    try { System.IO.File.WriteAllText(_opts.ProbeFile, ""); } catch { }
                }
                // The login origin only keeps the session when the cookies are
                // present before the first request; restore the DPAPI-protected
                // jar (including session cookies the WebView2 profile drops).
                int restored = RestoreSavedCookies(core);
                if (restored > 0) Console.Error.WriteLine("cookies restored before navigation: " + restored);
                await RemoveStaleHostOnlyCookies(_opts.Url);
                await RemoveStaleHostOnlyCookies(_opts.Origin);
                core.Navigate(_opts.Url);
                // The startup timer already raised the window once. Raise again
                // here only if it never reached the foreground (a background
                // spawn can be blocked by Windows); never pin topmost and never
                // steal focus back after the user switches away.
                if (!IsDisposed && !_everForeground) NativeMethods.BringToFront(Handle);
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "无法启动内置浏览器:\n" + ex.Message,
                    "FN Connect 登录", MessageBoxButtons.OK, MessageBoxIcon.Error);
                ExitCode = 3;
                Close();
            }
        }

        private async void OnNavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            CoreWebView2 core = _view.CoreWebView2;
            if (core == null) return;
            RememberOrigin(core.Source);
            if (_pendingEntryOrigin.Length > 0)
            {
                if (SameOrigin(core.Source, _pendingEntryOrigin)) FinishAutoEntry();
                return;
            }
            if (!e.IsSuccess) return;
            if (IsApprovedOrigin(core.Source)) await core.ExecuteScriptAsync(BridgeScript);
            if (_opts.EntryCallback.Length > 0) await core.ExecuteScriptAsync(DiscoveryScript);
            if (_opts.ProbeFile.Length > 0 && IsFiveDdd(core.Source) && _probedOrigins.Add(core.Source))
                await ProbeOnce(core.Source);
        }

        private static bool SameOrigin(string source, string origin)
        {
            Uri a, b;
            if (!Uri.TryCreate(source, UriKind.Absolute, out a)) return false;
            if (!Uri.TryCreate(origin, UriKind.Absolute, out b)) return false;
            return a.Scheme == b.Scheme
                && string.Equals(a.Host, b.Host, StringComparison.OrdinalIgnoreCase)
                && a.Port == b.Port;
        }

        private void StartEntryTimer()
        {
            StopEntryTimer();
            _entryTimer = new System.Windows.Forms.Timer { Interval = 12000 };
            _entryTimer.Tick += delegate
            {
                StopEntryTimer();
                FinishAutoEntry();
            };
            _entryTimer.Start();
        }

        private void StopEntryTimer()
        {
            if (_entryTimer == null) return;
            _entryTimer.Stop();
            _entryTimer.Dispose();
            _entryTimer = null;
        }

        private void FinishAutoEntry()
        {
            if (_autoClosing) return;
            _autoClosing = true;
            StopEntryTimer();
            Console.Error.WriteLine("gateway entry loaded, saving cookies and closing");
            ExitCode = 0;
            _closing = true;
            CaptureCookiesAndClose();
        }

        private static bool IsFiveDdd(string source)
        {
            Uri u;
            if (!Uri.TryCreate(source, UriKind.Absolute, out u)) return false;
            return u.Scheme == "https" && (u.Host == "5ddd.com" || u.Host.EndsWith(".5ddd.com", StringComparison.OrdinalIgnoreCase));
        }

        private readonly System.Collections.Generic.HashSet<string> _probedOrigins =
            new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase);

        private readonly System.Collections.Generic.HashSet<string> _seenOrigins =
            new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase);

        private void RememberOrigin(string source)
        {
            Uri u;
            if (!Uri.TryCreate(source, UriKind.Absolute, out u)) return;
            if (u.Scheme != "http" && u.Scheme != "https") return;
            _seenOrigins.Add(u.Scheme + "://" + u.Authority);
        }

        // Debug aid: record what the page keeps its session in (JS-visible
        // cookies, localStorage keys) plus the cookie jar, without the values.
        // On a real FN Connect page it also asks the FN Connect layer directly:
        // a same-origin GET /wisp/ (what status does the layer answer?) and a
        // WebSocket upgrade from the browser session (does the layer let a
        // browser open it at all?).
        private async System.Threading.Tasks.Task ProbeOnce(string source, bool deep = true)
        {
            try
            {
                CoreWebView2 core = _view.CoreWebView2;
                if (core == null) return;
                string js = await core.ExecuteScriptAsync(ProbeScript);
                var sb = new StringBuilder();
                sb.AppendLine("[" + DateTime.Now.ToString("HH:mm:ss") + "] source=" + source);
                sb.AppendLine("script=" + js);
                Console.Error.WriteLine("probe source=" + source);
                if (deep)
                {
                    await core.ExecuteScriptAsync(DeepProbeScript);
                    await System.Threading.Tasks.Task.Delay(6500);
                    string fetchResult = await core.ExecuteScriptAsync("window.__fnFetchProbe");
                    string wsResult = await core.ExecuteScriptAsync("window.__fnWsProbe");
                    sb.AppendLine("wisp_fetch=" + fetchResult);
                    sb.AppendLine("wisp_ws=" + wsResult);
                    Console.Error.WriteLine("probe wisp_fetch=" + fetchResult);
                    Console.Error.WriteLine("probe wisp_ws=" + wsResult);
                }
                var cookies = await CollectCookies();
                foreach (CoreWebView2Cookie c in cookies)
                    sb.AppendLine("cookie domain=" + c.Domain + " path=" + c.Path + " name=" + c.Name +
                        " valueLen=" + (c.Value == null ? 0 : c.Value.Length) +
                        " httpOnly=" + c.IsHttpOnly + " session=" + c.IsSession + " expires=" + c.Expires);
                System.IO.File.AppendAllText(_opts.ProbeFile, sb.ToString());
            }
            catch (Exception ex)
            {
                try { System.IO.File.AppendAllText(_opts.ProbeFile, "probe failed: " + ex.Message + "\n"); } catch { }
            }
        }

        private const string DeepProbeScript =
            "(function () {\n" +
            "  window.__fnFetchProbe = 'pending';\n" +
            "  window.__fnWsProbe = 'pending';\n" +
            "  try {\n" +
            "    fetch('/wisp/', { credentials: 'include' }).then(function (r) {\n" +
            "      return r.text().then(function (t) { window.__fnFetchProbe = r.status + ' ' + t.slice(0, 200); });\n" +
            "    }).catch(function (e) { window.__fnFetchProbe = 'error:' + e; });\n" +
            "    var ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/wisp/');\n" +
            "    var timer = setTimeout(function () { window.__fnWsProbe = 'timeout'; try { ws.close(); } catch (e) {} }, 6000);\n" +
            "    ws.onopen = function () { clearTimeout(timer); window.__fnWsProbe = 'open'; try { ws.close(); } catch (e) {} };\n" +
            "    ws.onerror = function () { if (window.__fnWsProbe === 'pending') window.__fnWsProbe = 'error'; };\n" +
            "    ws.onclose = function (ev) { clearTimeout(timer); if (window.__fnWsProbe === 'pending') window.__fnWsProbe = 'close:' + ev.code; };\n" +
            "  } catch (e) { window.__fnWsProbe = 'exception:' + e; }\n" +
            "})()";

        private const string ProbeScript =
            "(function () {\n" +
            "  var out = { href: location.href, title: document.title, cookie: document.cookie, ls: {}, ss: {} };\n" +
            "  try { for (var i = 0; i < localStorage.length; i++) { var k = localStorage.key(i); out.ls[k] = String(localStorage.getItem(k)).slice(0, 160); } } catch (e) { out.lsError = String(e); }\n" +
            "  try { for (var j = 0; j < sessionStorage.length; j++) { var k2 = sessionStorage.key(j); out.ss[k2] = String(sessionStorage.getItem(k2)).slice(0, 160); } } catch (e2) { out.ssError = String(e2); }\n" +
            "  return JSON.stringify(out);\n" +
            "})()";

        // The login page has no reason to speak the bridge protocol, so a user
        // who logs in and just closes the window would lose the session. Grab
        // the cookie jar once on close and persist it before exiting.
        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            StopRaise();
            StopEntryTimer();
            if (!_closing && !_cookieSaved && _opts.CookieFile.Length > 0 && _view.CoreWebView2 != null)
            {
                e.Cancel = true;
                _closing = true;
                CaptureCookiesAndClose();
                return;
            }
            base.OnFormClosing(e);
        }

        private int RestoreSavedCookies(CoreWebView2 core)
        {
            if (_opts.CookieFile.Length == 0 || !File.Exists(_opts.CookieFile)) return 0;
            List<CookieStore.Record> records = CookieStore.LoadRecords(_opts.CookieFile);
            if (records.Count == 0) return 0;

            var targets = new List<Uri>();
            var targetHosts = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            Action<string> addTarget = delegate (string value)
            {
                Uri uri;
                if (!Uri.TryCreate(value, UriKind.Absolute, out uri)) return;
                if (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps) return;
                if (!targetHosts.Add(uri.Host)) return;
                targets.Add(uri);
            };
            addTarget(_opts.Url);
            addTarget(_opts.Origin);

            CoreWebView2CookieManager manager = core.CookieManager;
            int restored = 0;
            foreach (CookieStore.Record rec in records)
            {
                if (rec == null || string.IsNullOrEmpty(rec.Name)) continue;
                if (!string.IsNullOrEmpty(rec.Domain))
                {
                    if (AddRestoredCookie(manager, rec, rec.Domain, rec.Path)) restored++;
                    continue;
                }
                // Flat cookie jars from older versions (or host-less merges) are
                // scoped to the login hosts.
                foreach (Uri target in targets)
                {
                    if (AddRestoredCookie(manager, rec, target.Host, "/")) restored++;
                }
            }
            return restored;
        }

        // The WebView2 profile persists across runs, so a stale host-only copy
        // can survive even after the DPAPI jar is sanitized. Delete host-only
        // cookies whose name is already covered by a parent-domain cookie.
        private async System.Threading.Tasks.Task RemoveStaleHostOnlyCookies(string urlOrOrigin)
        {
            try
            {
                CoreWebView2 core = _view.CoreWebView2;
                if (core == null || string.IsNullOrEmpty(urlOrOrigin)) return;
                Uri uri;
                if (!Uri.TryCreate(urlOrOrigin, UriKind.Absolute, out uri)) return;
                if (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps) return;
                string origin = uri.Scheme + "://" + uri.Authority;
                var cookies = await core.CookieManager.GetCookiesAsync(origin);
                var parentDomains = new System.Collections.Generic.Dictionary<string, System.Collections.Generic.List<string>>(StringComparer.OrdinalIgnoreCase);
                foreach (CoreWebView2Cookie c in cookies)
                {
                    if (c == null || string.IsNullOrEmpty(c.Name) || !IsDomainCookie(c)) continue;
                    System.Collections.Generic.List<string> list;
                    if (!parentDomains.TryGetValue(c.Name, out list))
                    {
                        list = new System.Collections.Generic.List<string>();
                        parentDomains[c.Name] = list;
                    }
                    list.Add(c.Domain);
                }
                if (parentDomains.Count == 0) return;
                int removed = 0;
                foreach (CoreWebView2Cookie c in cookies)
                {
                    if (c == null || string.IsNullOrEmpty(c.Name) || IsDomainCookie(c)) continue;
                    System.Collections.Generic.List<string> parents;
                    if (!parentDomains.TryGetValue(c.Name, out parents)) continue;
                    string host = (c.Domain ?? "").Trim();
                    if (host.Length == 0) host = uri.Host;
                    bool covered = false;
                    foreach (string parent in parents)
                    {
                        if (HostCoveredByDomain(host, parent)) { covered = true; break; }
                    }
                    if (!covered) continue;
                    core.CookieManager.DeleteCookie(c);
                    removed++;
                }
                if (removed > 0)
                    Console.Error.WriteLine("stale host-only cookies removed (" + origin + "): " + removed);
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("cookie cleanup skipped: " + ex.Message);
            }
        }

        private static bool AddRestoredCookie(
            CoreWebView2CookieManager manager,
            CookieStore.Record rec,
            string domain,
            string path)
        {
            try
            {
                if (string.IsNullOrEmpty(domain)) return false;
                DateTime expires = DateTime.MinValue;
                if (!rec.Session && rec.ExpiresTicks > 0)
                {
                    expires = new DateTime(rec.ExpiresTicks, DateTimeKind.Utc);
                    if (expires <= DateTime.UtcNow) return false;
                }
                CoreWebView2Cookie cookie = manager.CreateCookie(
                    rec.Name, rec.Value ?? "", domain, string.IsNullOrEmpty(path) ? "/" : path);
                if (cookie == null) return false;
                cookie.IsHttpOnly = rec.HttpOnly;
                cookie.IsSecure = rec.Secure;
                try
                {
                    if (rec.SameSite == "None" || rec.SameSite == "Lax" || rec.SameSite == "Strict")
                    {
                        cookie.SameSite = (CoreWebView2CookieSameSiteKind)Enum.Parse(
                            typeof(CoreWebView2CookieSameSiteKind), rec.SameSite, true);
                    }
                }
                catch { }
                if (!rec.Session && expires != DateTime.MinValue)
                {
                    cookie.Expires = expires;
                }
                manager.AddOrUpdateCookie(cookie);
                return true;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("cookie restore skipped (" + rec.Name + "): " + ex.Message);
                return false;
            }
        }

        private static List<CookieStore.Record> BuildRecords(List<CoreWebView2Cookie> cookies)
        {
            var records = new List<CookieStore.Record>();
            if (cookies == null) return records;
            foreach (CoreWebView2Cookie c in cookies)
            {
                if (c == null || string.IsNullOrEmpty(c.Name)) continue;
                CookieStore.Record rec = new CookieStore.Record();
                rec.Domain = c.Domain ?? "";
                rec.Path = string.IsNullOrEmpty(c.Path) ? "/" : c.Path;
                rec.Name = c.Name;
                rec.Value = c.Value ?? "";
                rec.Secure = c.IsSecure;
                rec.HttpOnly = c.IsHttpOnly;
                rec.Session = c.IsSession;
                rec.SameSite = c.SameSite.ToString();
                if (!c.IsSession)
                {
                    DateTime exp = c.Expires;
                    if (exp.Kind == DateTimeKind.Local) exp = exp.ToUniversalTime();
                    else if (exp.Kind == DateTimeKind.Unspecified)
                        exp = DateTime.SpecifyKind(exp, DateTimeKind.Utc);
                    rec.ExpiresTicks = exp.Ticks;
                }
                records.Add(rec);
            }
            return records;
        }

        private async void CaptureCookiesAndClose()
        {
            try
            {
                if (_opts.ProbeFile.Length > 0) await ProbeOnce("close", false);
                var cookies = EffectiveCookies(await CollectCookies());
                string header = BuildCookieHeader(cookies);
                var domains = new SortedSet<string>();
                var names = new List<string>();
                foreach (CoreWebView2Cookie c in cookies)
                {
                    domains.Add(c.Domain);
                    names.Add(c.Name);
                }
                Console.Error.WriteLine("cookie jar: " + cookies.Count + " cookies; domains=" +
                    string.Join(",", new List<string>(domains).ToArray()) +
                    "; names=" + string.Join(",", names.ToArray()));
                var records = BuildRecords(cookies);
                if (header.Length > 0 && records.Count > 0)
                {
                    CookieStore.SaveRecords(_opts.CookieFile, records);
                    _cookieSaved = true;
                    Console.Error.WriteLine("cookies saved on close (" + header.Length + " bytes, " +
                        records.Count + " records)");
                }
                else
                {
                    Console.Error.WriteLine("no cookies captured on close");
                }
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("cookie capture failed: " + ex.Message);
            }
            Close();
        }

        // The session may live on the approved origin, on the entry host (the
        // same site served through FN Connect), or on whatever host the login
        // flow actually redirected to (e.g. the NAS LAN address), so gather the
        // cookie jar for every origin the window visited.
        private System.Collections.Generic.List<string> CookieOrigins()
        {
            var list = new System.Collections.Generic.List<string>();
            Action<string> add = delegate (string s)
            {
                Uri u;
                if (!Uri.TryCreate(s, UriKind.Absolute, out u)) return;
                string scheme = (u.Scheme == "https" || u.Scheme == "wss") ? "https" : "http";
                string origin = scheme + "://" + u.Authority;
                if (!list.Contains(origin)) list.Add(origin);
            };
            if (_opts.Origin.Length > 0) add(_opts.Origin);
            if (_opts.Url.Length > 0) add(_opts.Url);
            foreach (string seen in _seenOrigins) add(seen);
            return list;
        }

        private async System.Threading.Tasks.Task<System.Collections.Generic.List<CoreWebView2Cookie>> CollectCookies()
        {
            var all = new System.Collections.Generic.List<CoreWebView2Cookie>();
            var seen = new System.Collections.Generic.HashSet<string>();
            foreach (string origin in CookieOrigins())
            {
                try
                {
                    var cookies = await _view.CoreWebView2.CookieManager.GetCookiesAsync(origin);
                    Console.Error.WriteLine("cookie origin " + origin + ": " + cookies.Count);
                    foreach (CoreWebView2Cookie c in cookies)
                        if (seen.Add(c.Domain + "|" + c.Path + "|" + c.Name)) all.Add(c);
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine("cookie origin failed (" + origin + "): " + ex.Message);
                }
            }
            return all;
        }

        private async void OnWebMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            // Only the top-level document may talk to the bridge (a subframe
            // must not impersonate it); token messages additionally must come
            // from the approved origin.
            if (!IsTopLevelDocument(e.Source)) return;

            string message;
            try { message = e.TryGetWebMessageAsString(); }
            catch { return; }
            if (message == null) return;

            if (message == "fn-tunnel-login-ok")
            {
                Text = "FN Connect 登录 - 登录成功，正在自动查找网关服务...";
                return;
            }
            if (message.StartsWith("fn-tunnel-discovery-stage:", StringComparison.Ordinal))
            {
                string stage = message.Substring("fn-tunnel-discovery-stage:".Length).Trim();
                Console.Error.WriteLine("discovery stage " + stage);
                Text = "FN Connect 登录 - " + DiscoveryStageText(stage);
                return;
            }
            if (message.StartsWith("fn-tunnel-discovery-failed:", StringComparison.Ordinal))
            {
                Console.Error.WriteLine("discovery failed: " + message.Substring("fn-tunnel-discovery-failed:".Length));
                Text = "FN Connect 登录 - 未自动找到网关，请手动关闭网页";
                return;
            }
            if (message.StartsWith("fn-tunnel-discovery-error:", StringComparison.Ordinal))
            {
                Console.Error.WriteLine("discovery error: " + message.Substring("fn-tunnel-discovery-error:".Length));
                return;
            }
            if (message.StartsWith("fn-tunnel-gateway:", StringComparison.Ordinal))
            {
                OnGatewayDiscovered(message.Substring("fn-tunnel-gateway:".Length));
                return;
            }

            if (!IsApprovedOrigin(e.Source)) return;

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

            // The tunnel entry authenticates with the login session, so hand
            // over the cookie jar of the approved origin as well. Best effort:
            // the token alone still works for gateways that only check it.
            string cookie = "";
            try
            {
                var cookies = await _view.CoreWebView2.CookieManager.GetCookiesAsync(_opts.Origin);
                cookie = BuildCookieHeader(cookies);
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("cookie capture failed: " + ex.Message);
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
                    try { PostToken(callback, nonce, token, cookie); }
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

        private static string DiscoveryStageText(string stage)
        {
            if (stage == "opening-docker") return "正在打开飞牛 Docker 应用，请勿关闭网页，完成后会自动关闭...";
            if (stage == "docker") return "正在加载容器列表，请勿关闭网页，完成后会自动关闭...";
            if (stage == "finding-gateway") return "正在查找 fn-tunnel-gateway 容器，请勿关闭网页，完成后会自动关闭...";
            if (stage == "hovering") return "正在获取 fn-tunnel-gateway 的快捷访问地址，请勿关闭网页，完成后会自动关闭...";
            if (stage == "clicking") return "正在读取网关地址，请勿关闭网页，完成后会自动关闭...";
            return "正在自动获取网关地址，请勿关闭网页，完成后会自动关闭...";
        }

        private void OnGatewayDiscovered(string rawUrl)
        {
            string gatewayUrl = (rawUrl ?? "").Trim();
            if (_gatewayPending || _autoClosing || _pendingEntryOrigin.Length > 0) return;
            if (gatewayUrl.Length < 8 || gatewayUrl.Length > 2048) return;
            if (gatewayUrl.IndexOf('\n') >= 0 || gatewayUrl.IndexOf('\r') >= 0) return;
            string entryCallback = _opts.EntryCallback;
            string nonce = _opts.Nonce;
            if (entryCallback.Length == 0) return;
            _gatewayPending = true;
            ThreadPool.QueueUserWorkItem(delegate
            {
                string entryUrl = "";
                string entryOrigin = "";
                string error = null;
                try { PostEntry(entryCallback, nonce, gatewayUrl, out entryUrl, out entryOrigin); }
                catch (Exception ex) { error = ex.Message; }
                try
                {
                    BeginInvoke(new Action(async delegate
                    {
                        _gatewayPending = false;
                        if (error != null)
                        {
                            Console.Error.WriteLine("gateway entry failed: " + error);
                            Text = "FN Connect 登录 - 无法识别网关地址，请检查登录页地址";
                            return;
                        }
                        if (_autoClosing || _pendingEntryOrigin.Length > 0) return;
                        Console.Error.WriteLine("gateway discovered: " + entryUrl);
                        _seenOrigins.Add(entryOrigin);
                        _pendingEntryOrigin = entryOrigin;
                        Text = "FN Connect 登录 - 已自动填入网关地址，正在保存登录状态...";
                        StartEntryTimer();
                        try
                        {
                            await RemoveStaleHostOnlyCookies(entryOrigin);
                            _view.CoreWebView2.Navigate(entryOrigin + "/");
                        }
                        catch { FinishAutoEntry(); }
                    }));
                }
                catch (Exception ex) { Console.Error.WriteLine("gateway entry ui failed: " + ex.Message); }
            });
        }

        private static void PostEntry(string callback, string nonce, string gatewayUrl, out string entryUrl, out string entryOrigin)
        {
            entryUrl = "";
            entryOrigin = "";
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(callback);
            req.Method = "POST";
            req.ContentType = "application/json";
            req.Headers["X-FN-Tunnel-Nonce"] = nonce;
            req.Timeout = 5000;
            req.ReadWriteTimeout = 5000;
            byte[] body = Encoding.UTF8.GetBytes("{\"gatewayUrl\":\"" + EscapeJson(gatewayUrl) + "\"}");
            req.ContentLength = body.Length;
            using (Stream s = req.GetRequestStream()) s.Write(body, 0, body.Length);
            string text;
            using (HttpWebResponse res = (HttpWebResponse)req.GetResponse())
            using (StreamReader sr = new StreamReader(res.GetResponseStream(), Encoding.UTF8))
                text = sr.ReadToEnd();
            entryUrl = ReadJsonString(text, "entryUrl");
            entryOrigin = ReadJsonString(text, "entryOrigin");
            if (string.IsNullOrEmpty(entryUrl) || string.IsNullOrEmpty(entryOrigin))
                throw new IOException("invalid entry response");
            Uri originUri;
            if (!Uri.TryCreate(entryOrigin, UriKind.Absolute, out originUri) || originUri.AbsolutePath != "/")
                throw new IOException("invalid entry origin");
        }

        private static string ReadJsonString(string json, string key)
        {
            if (json == null) return null;
            int idx = json.IndexOf("\"" + key + "\"", StringComparison.Ordinal);
            if (idx < 0) return null;
            idx = json.IndexOf(':', idx + key.Length + 2);
            if (idx < 0) return null;
            idx = json.IndexOf('"', idx + 1);
            if (idx < 0) return null;
            var sb = new StringBuilder();
            for (int i = idx + 1; i < json.Length; i++)
            {
                char c = json[i];
                if (c == '"') return sb.ToString();
                if (c == '\\' && i + 1 < json.Length)
                {
                    char esc = json[++i];
                    switch (esc)
                    {
                        case 'n': sb.Append('\n'); break;
                        case 'r': sb.Append('\r'); break;
                        case 't': sb.Append('\t'); break;
                        case 'b': sb.Append('\b'); break;
                        case 'f': sb.Append('\f'); break;
                        case 'u':
                            if (i + 4 < json.Length)
                            {
                                int code;
                                if (int.TryParse(json.Substring(i + 1, 4),
                                    System.Globalization.NumberStyles.HexNumber,
                                    System.Globalization.CultureInfo.InvariantCulture, out code))
                                {
                                    sb.Append((char)code);
                                    i += 4;
                                }
                            }
                            break;
                        default: sb.Append(esc); break;
                    }
                }
                else sb.Append(c);
            }
            return null;
        }

        private static bool IsDomainCookie(CoreWebView2Cookie c)
        {
            string d = c == null ? "" : (c.Domain ?? "").Trim();
            return d.StartsWith(".", StringComparison.Ordinal);
        }

        private static string BaseDomain(string domain)
        {
            return (domain ?? "").Trim().TrimStart('.');
        }

        private static bool HostCoveredByDomain(string host, string domain)
        {
            string h = (host ?? "").Trim().TrimStart('.').ToLowerInvariant();
            string d = BaseDomain(domain).ToLowerInvariant();
            if (h.Length == 0 || d.Length == 0) return false;
            return h == d || h.EndsWith("." + d, StringComparison.Ordinal);
        }

        private static System.Collections.Generic.List<CoreWebView2Cookie> EffectiveCookies(
            System.Collections.Generic.IEnumerable<CoreWebView2Cookie> cookies)
        {
            var result = new System.Collections.Generic.List<CoreWebView2Cookie>();
            if (cookies == null) return result;
            var domains = new System.Collections.Generic.List<CoreWebView2Cookie>();
            var hosts = new System.Collections.Generic.List<CoreWebView2Cookie>();
            foreach (CoreWebView2Cookie c in cookies)
            {
                if (c == null || string.IsNullOrEmpty(c.Name)) continue;
                if (IsDomainCookie(c)) domains.Add(c);
                else hosts.Add(c);
            }
            domains.Sort(delegate (CoreWebView2Cookie a, CoreWebView2Cookie b)
            {
                return BaseDomain(b.Domain).Length.CompareTo(BaseDomain(a.Domain).Length);
            });
            var used = new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (CoreWebView2Cookie c in domains)
            {
                if (used.Add(c.Name)) result.Add(c);
            }
            foreach (CoreWebView2Cookie c in hosts)
            {
                if (used.Add(c.Name)) result.Add(c);
            }
            return result;
        }

        private static string BuildCookieHeader(System.Collections.Generic.IEnumerable<CoreWebView2Cookie> cookies)
        {
            var sb = new StringBuilder();
            foreach (CoreWebView2Cookie c in EffectiveCookies(cookies))
            {
                if (sb.Length > 0) sb.Append("; ");
                sb.Append(c.Name).Append('=').Append(c.Value ?? "");
            }
            return sb.ToString();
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

        private static void PostToken(string callback, string nonce, string token, string cookie)
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(callback);
            req.Method = "POST";
            req.ContentType = "application/json";
            req.Headers["X-FN-Tunnel-Nonce"] = nonce;
            req.Timeout = 5000;
            req.ReadWriteTimeout = 5000;
            byte[] body = Encoding.UTF8.GetBytes(
                "{\"token\":\"" + EscapeJson(token) + "\",\"cookie\":\"" + EscapeJson(cookie) + "\"}");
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

    // Win32 helpers for raising the login window above other applications.
    internal static class NativeMethods
    {
        private const int SW_RESTORE = 9;

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        private static extern bool BringWindowToTop(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr lpdwProcessId);

        [DllImport("user32.dll")]
        private static extern IntPtr SetFocus(IntPtr hWnd);

        public static bool IsForeground(IntPtr hWnd)
        {
            return hWnd != IntPtr.Zero && GetForegroundWindow() == hWnd;
        }

        public static void BringToFront(IntPtr hWnd)
        {
            try
            {
                ShowWindow(hWnd, SW_RESTORE);

                IntPtr fg = GetForegroundWindow();
                uint fgThread = GetWindowThreadProcessId(fg, IntPtr.Zero);
                uint myThread = GetWindowThreadProcessId(hWnd, IntPtr.Zero);
                bool attached = false;
                if (fgThread != 0 && fgThread != myThread)
                    attached = AttachThreadInput(myThread, fgThread, true);
                try
                {
                    BringWindowToTop(hWnd);
                    SetForegroundWindow(hWnd);
                    SetFocus(hWnd);
                }
                finally
                {
                    if (attached) AttachThreadInput(myThread, fgThread, false);
                }
            }
            catch (Exception)
            {
                // Bringing the window forward is a nicety; never fail the login.
            }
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
            if (opts.Mode == "read-cookies") return CookieStore.Read(opts.CookieFile);
            if (opts.Mode == "save-cookies") return CookieStore.SaveFromStdin(opts.CookieFile);
            if (opts.Mode == "clear-cookies") return CookieStore.Clear(opts.CookieFile);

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
