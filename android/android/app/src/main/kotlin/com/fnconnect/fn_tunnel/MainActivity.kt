package com.fnconnect.fn_tunnel

import android.app.Activity
import android.content.Intent
import android.net.VpnService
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
        startActivityForResult(consent, VPN_REQUEST_CODE)
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != VPN_REQUEST_CODE) return
        val pending = pendingVpnConsent
        pendingVpnConsent = null
        pending?.success(resultCode == Activity.RESULT_OK)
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
        private const val VPN_REQUEST_CODE = 0x5601
    }
}
