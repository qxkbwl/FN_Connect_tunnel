package com.fnconnect.fn_tunnel

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.VpnService
import android.os.Build
import android.os.ParcelFileDescriptor
import hev.htproxy.TProxyService
import java.io.File

/**
 * Android virtual network interface (VpnService) backed by hev-socks5-tunnel.
 *
 * The Flutter UI starts this service with a whitelist of CIDR routes; every
 * packet matching them is handed to hev, which forwards it through the local
 * SOCKS5 listener of the running tunnel client. The app's own traffic is
 * excluded so the tunnel's WebSocket and SOCKS connections never loop back
 * into the VPN.
 */
class TunnelVpnService : VpnService() {

    private var tunFd: ParcelFileDescriptor? = null
    private var configFile: File? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> startTunnel(intent)
            ACTION_STOP -> releaseResources(stopService = true)
            else -> if (tunFd == null) stopSelf()
        }
        return START_NOT_STICKY
    }

    private fun startTunnel(intent: Intent) {
        if (tunFd != null) return

        val socksHost = intent.getStringExtra(EXTRA_SOCKS_HOST) ?: DEFAULT_SOCKS_HOST
        if (!isSafeHost(socksHost)) {
            stopSelf()
            return
        }
        val socksPort = intent.getIntExtra(EXTRA_SOCKS_PORT, DEFAULT_SOCKS_PORT)
        if (socksPort !in 1..65535) {
            stopSelf()
            return
        }
        val mtu = intent.getIntExtra(EXTRA_MTU, DEFAULT_MTU).coerceIn(1280, 9000)
        val address = intent.getStringExtra(EXTRA_ADDRESS) ?: DEFAULT_ADDRESS
        val routes = intent.getStringArrayListExtra(EXTRA_ROUTES).orEmpty()
        if (routes.isEmpty() || !isSafeAddress(address)) {
            stopSelf()
            return
        }

        val builder = Builder()
            .setSession(getString(R.string.vpn_session))
            .setMtu(mtu)
            .setBlocking(false)
            .addAddress(address, 32)

        var hasIpv6 = false
        for (route in routes) {
            val parsed = splitCidr(route) ?: continue
            try {
                builder.addRoute(parsed.first, parsed.second)
                if (parsed.first.contains(':')) hasIpv6 = true
            } catch (_: IllegalArgumentException) {
                // Invalid route is ignored rather than failing the whole VPN.
            }
        }
        if (hasIpv6) {
            builder.addAddress(DEFAULT_IPV6_ADDRESS, 128)
        }
        try {
            builder.addDisallowedApplication(packageName)
        } catch (_: Exception) {
            // The package is always known at runtime; nothing to recover from.
        }

        val fd = try {
            builder.establish()
        } catch (_: Exception) {
            null
        }
        if (fd == null) {
            stopSelf()
            return
        }
        tunFd = fd

        val conf = File(cacheDir, "vpn-hev.yml")
        try {
            conf.writeText(
                buildString {
                    appendLine("tunnel:")
                    appendLine("  mtu: $mtu")
                    appendLine("  icmp: 'off'")
                    appendLine("socks5:")
                    appendLine("  address: '$socksHost'")
                    appendLine("  port: $socksPort")
                    appendLine("  domain-address-type: 'unspec'")
                    appendLine("  udp: 'udp'")
                },
            )
        } catch (_: Exception) {
            conf.delete()
            releaseResources(stopService = true)
            return
        }
        configFile = conf

        val started = try {
            TProxyService.TProxyStartService(conf.absolutePath, fd.fd)
        } catch (_: Throwable) {
            false
        }
        if (!started) {
            releaseResources(stopService = true)
            return
        }
        try {
            startForegroundNotification()
        } catch (_: Exception) {
            // If the notification/foreground promotion fails, stop the native
            // tunnel and release the tun fd instead of leaving an untracked
            // VPN running.
            releaseResources(stopService = true)
        }
    }

    private fun startForegroundNotification() {
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(
                CHANNEL_ID,
                getString(R.string.vpn_notification_channel),
                NotificationManager.IMPORTANCE_LOW,
            ),
        )
        val pending = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE,
        )
        val notification: Notification = Notification.Builder(this, CHANNEL_ID)
            .setContentTitle(getString(R.string.vpn_notification_title))
            .setContentText(getString(R.string.vpn_notification_text))
            .setSmallIcon(R.drawable.ic_vpn_notification)
            .setContentIntent(pending)
            .build()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun releaseResources(stopService: Boolean) {
        if (tunFd == null && !stopService) return
        try {
            TProxyService.TProxyStopService()
        } catch (_: Throwable) {
            // The native layer may already be gone; the fd cleanup below matters.
        }
        try {
            tunFd?.close()
        } catch (_: Exception) {
            // Closing an already closed fd is harmless.
        }
        tunFd = null
        configFile?.delete()
        configFile = null
        stopForeground(STOP_FOREGROUND_REMOVE)
        if (stopService) stopSelf()
    }

    override fun onRevoke() {
        releaseResources(stopService = true)
        super.onRevoke()
    }

    override fun onDestroy() {
        releaseResources(stopService = false)
        super.onDestroy()
    }

    private fun splitCidr(cidr: String): Pair<String, Int>? {
        val slash = cidr.lastIndexOf('/')
        if (slash <= 0 || slash == cidr.length - 1) return null
        val host = cidr.substring(0, slash)
        if (!isSafeAddress(host)) return null
        val prefix = cidr.substring(slash + 1).toIntOrNull() ?: return null
        val max = if (host.contains(':')) 128 else 32
        if (prefix !in 0..max) return null
        return host to prefix
    }

    companion object {
        const val ACTION_START = "com.fnconnect.fn_tunnel.VPN_START"
        const val ACTION_STOP = "com.fnconnect.fn_tunnel.VPN_STOP"
        const val EXTRA_SOCKS_HOST = "socksHost"
        const val EXTRA_SOCKS_PORT = "socksPort"
        const val EXTRA_ROUTES = "routes"
        const val EXTRA_MTU = "mtu"
        const val EXTRA_ADDRESS = "address"

        private const val CHANNEL_ID = "fn_tunnel_vpn"
        private const val NOTIFICATION_ID = 1
        private const val DEFAULT_SOCKS_HOST = "127.0.0.1"
        private const val DEFAULT_SOCKS_PORT = 1080
        private const val DEFAULT_MTU = 1500
        private const val DEFAULT_ADDRESS = "198.18.0.1"
        private const val DEFAULT_IPV6_ADDRESS = "fc00::1"

        private fun isSafeHost(host: String): Boolean {
            if (host.isEmpty() || host.length > 64) return false
            for (c in host) {
                val allowed = c.isLetterOrDigit() || c == '.' || c == ':' ||
                    c == '[' || c == ']' || c == '-' || c == '_'
                if (!allowed) return false
            }
            return true
        }

        private fun isSafeAddress(value: String): Boolean {
            if (value.isEmpty() || value.length > 64) return false
            for (c in value) {
                val allowed = c in '0'..'9' || c in 'a'..'f' || c in 'A'..'F' ||
                    c == ':' || c == '.'
                if (!allowed) return false
            }
            return true
        }
    }
}
