package com.fnconnect.fn_tunnel

import android.app.Activity
import android.content.Intent
import android.net.ConnectivityManager
import android.net.VpnService
import android.webkit.CookieManager
import hev.htproxy.TProxyService
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

/**
 * Hosts the Flutter UI and bridges the VPN controls to [TunnelVpnService].
 *
 * `prepare` shows the system consent dialog when needed; `start`/`stop`
 * drive the service and `status` reports whether the hev native tunnel is
 * running.
 */
class MainActivity : FlutterActivity() {

    private var pendingVpnConsent: MethodChannel.Result? = null

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, VPN_CHANNEL)
            .setMethodCallHandler { call, result ->
                when (call.method) {
                    "prepare" -> requestVpnConsent(result)
                    "start" -> {
                        val args = call.arguments as? Map<*, *>
                        if (args == null) {
                            result.error("bad_args", "missing VPN start arguments", null)
                        } else {
                            startVpn(args)
                            result.success(true)
                        }
                    }
                    "stop" -> {
                        startService(
                            Intent(this, TunnelVpnService::class.java)
                                .setAction(TunnelVpnService.ACTION_STOP),
                        )
                        result.success(true)
                    }
                    "status" -> result.success(mapOf("running" to isVpnRunning()))
                    else -> result.notImplemented()
                }
            }
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, NETWORK_CHANNEL)
            .setMethodCallHandler { call, result ->
                when (call.method) {
                    "localNetwork" -> result.success(localNetwork())
                    else -> result.notImplemented()
                }
            }
        val cookies = CookieManager.getInstance()
        cookies.setAcceptCookie(true)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, COOKIE_CHANNEL)
            .setMethodCallHandler { call, result ->
                val args = call.arguments as? Map<*, *>
                when (call.method) {
                    "getCookies" -> {
                        val url = args?.get("url") as? String
                        if (url == null) {
                            result.error("bad_args", "missing url", null)
                        } else {
                            try {
                                result.success(cookies.getCookie(url) ?: "")
                            } catch (e: Exception) {
                                // Report failure so the Dart side keeps the stored jar intact.
                                result.error("cookie_error", e.message ?: "getCookie failed", null)
                            }
                        }
                    }
                    "setCookies" -> {
                        val url = args?.get("url") as? String
                        val cookie = args?.get("cookie") as? String
                        val domainArg = (args?.get("domain") as? String)?.trim().orEmpty()
                        if (url == null || cookie == null) {
                            result.error("bad_args", "missing url or cookie", null)
                        } else {
                            try {
                                val pairs = cookie.split(';')
                                    .map { it.trim() }
                                    .filter { it.contains('=') }
                                val domain = if (validCookieDomain(domainArg)) "; Domain=$domainArg" else ""
                                val secure = if (url.startsWith("https://")) "; Secure" else ""
                                for (pair in pairs) {
                                    cookies.setCookie(url, "$pair; Path=/$domain$secure")
                                }
                                cookies.flush()
                                result.success(pairs.size)
                            } catch (e: Exception) {
                                result.error("cookie_error", e.message ?: "setCookie failed", null)
                            }
                        }
                    }
                    "removeHostCookies" -> {
                        val url = args?.get("url") as? String
                        val names = (args?.get("names") as? List<*>)
                            ?.filterIsInstance<String>()
                            .orEmpty()
                        if (url == null) {
                            result.error("bad_args", "missing url", null)
                        } else {
                            try {
                                val secure = if (url.startsWith("https://")) "; Secure" else ""
                                var removed = 0
                                for (name in names) {
                                    if (!COOKIE_NAME.matches(name)) continue
                                    // Expire only the host-only cookie; a Domain cookie
                                    // with the same name is a separate key and survives.
                                    cookies.setCookie(
                                        url,
                                        "$name=; Path=/; Max-Age=0; " +
                                            "Expires=Thu, 01 Jan 1970 00:00:00 GMT$secure",
                                    )
                                    removed++
                                }
                                cookies.flush()
                                result.success(removed)
                            } catch (e: Exception) {
                                result.error("cookie_error", e.message ?: "removeCookie failed", null)
                            }
                        }
                    }
                    "flushCookies" -> {
                        cookies.flush()
                        result.success(true)
                    }
                    "clearCookies" -> {
                        cookies.removeAllCookies { removed ->
                            cookies.flush()
                            result.success(removed ?: true)
                        }
                    }
                    else -> result.notImplemented()
                }
            }
    }

    private fun localNetwork(): Map<String, Any> {
        val connectivity = getSystemService(ConnectivityManager::class.java)
        val network = connectivity?.activeNetwork
        val properties = if (network == null) {
            null
        } else {
            connectivity?.getLinkProperties(network)
        }
        if (properties == null) return mapOf("addresses" to emptyList<String>())
        val addresses = properties.linkAddresses.mapNotNull { link ->
            val raw = link.address?.hostAddress ?: return@mapNotNull null
            val host = raw.substringBefore('%')
            if (host.isEmpty()) return@mapNotNull null
            "$host/${link.prefixLength}"
        }
        return mapOf("addresses" to addresses)
    }

    private fun validCookieDomain(domain: String): Boolean {
        if (!domain.startsWith(".") || domain.length <= 1 || domain.contains("..")) return false
        return domain.drop(1).all { it.isLetterOrDigit() || it == '.' || it == '-' }
    }

    private fun requestVpnConsent(result: MethodChannel.Result) {
        val consent = VpnService.prepare(this)
        if (consent == null) {
            result.success(true)
            return
        }
        if (pendingVpnConsent != null) {
            result.error("busy", "VPN consent request already pending", null)
            return
        }
        pendingVpnConsent = result
        try {
            startActivityForResult(consent, VPN_REQUEST_CODE)
        } catch (e: Exception) {
            pendingVpnConsent = null
            result.error("consent_error", e.message ?: "failed to show VPN consent", null)
        }
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != VPN_REQUEST_CODE) return
        val pending = pendingVpnConsent
        pendingVpnConsent = null
        pending?.success(resultCode == Activity.RESULT_OK)
    }

    override fun onDestroy() {
        // Never leave the Dart await prepare() hanging or retain its Result
        // when the activity goes away with the consent dialog still open.
        val pending = pendingVpnConsent
        pendingVpnConsent = null
        pending?.error("cancelled", "activity destroyed before VPN consent result", null)
        super.onDestroy()
    }

    private fun startVpn(args: Map<*, *>) {
        val routes = (args["routes"] as? List<*>)
            ?.filterIsInstance<String>()
            ?.toCollection(ArrayList())
            ?: arrayListOf()
        val intent = Intent(this, TunnelVpnService::class.java)
            .setAction(TunnelVpnService.ACTION_START)
            .putExtra(TunnelVpnService.EXTRA_SOCKS_HOST, args["socksHost"] as? String ?: "127.0.0.1")
            .putExtra(TunnelVpnService.EXTRA_SOCKS_PORT, (args["socksPort"] as? Number)?.toInt() ?: 1080)
            .putExtra(TunnelVpnService.EXTRA_MTU, (args["mtu"] as? Number)?.toInt() ?: 1500)
            .putExtra(TunnelVpnService.EXTRA_ADDRESS, args["address"] as? String ?: "198.18.0.1")
            .putStringArrayListExtra(TunnelVpnService.EXTRA_ROUTES, routes)
        startService(intent)
    }

    private fun isVpnRunning(): Boolean = try {
        TProxyService.TProxyIsRunning()
    } catch (_: Throwable) {
        false
    }

    companion object {
        private const val VPN_CHANNEL = "fn_tunnel/vpn"
        private const val NETWORK_CHANNEL = "fn_tunnel/network"
        private const val COOKIE_CHANNEL = "fn_tunnel/cookies"
        private const val VPN_REQUEST_CODE = 0x5601
        private val COOKIE_NAME = Regex("^[A-Za-z0-9_.-]+$")
    }
}
