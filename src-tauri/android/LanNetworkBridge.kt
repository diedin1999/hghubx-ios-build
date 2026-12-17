package com.hghubx.app

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Build
import java.net.Inet4Address
import org.json.JSONArray
import org.json.JSONObject

/**
 * Authoritative Android LAN IPv4 enumerator backed by public `ConnectivityManager` + `LinkProperties`.
 *
 * Avoids raw `NETLINK_ROUTE` / socket `ioctl` restrictions under Android 11+ (`targetSdk >= 30`)
 * SELinux policy and cleanly extracts physical Wi-Fi / Ethernet links even when a `TRANSPORT_VPN`
 * tunnel or `TRANSPORT_CELLULAR` interface is active concurrently.
 */
object LanNetworkBridge {
  @Suppress("DEPRECATION")
  fun getLanInterfacesJson(context: Context): String {
    return try {
      val cm = context.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE)
        as? ConnectivityManager ?: return "[]"
      val networks = LinkedHashSet<Network>()
      try {
        cm.allNetworks?.forEach { net ->
          if (net != null) networks.add(net)
        }
      } catch (_: Throwable) {}
      try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
          cm.activeNetwork?.let { networks.add(it) }
        }
      } catch (_: Throwable) {}

      val arr = JSONArray()
      val seenIps = HashSet<String>()
      for (net in networks) {
        val caps = try {
          cm.getNetworkCapabilities(net)
        } catch (_: Throwable) {
          null
        } ?: continue
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) continue
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) continue
        val isWifi = caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
        val isEth = caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
        if (!isWifi && !isEth) continue

        val lp = try {
          cm.getLinkProperties(net)
        } catch (_: Throwable) {
          null
        } ?: continue
        val ifaceName = lp.interfaceName?.trim().takeUnless { it.isNullOrEmpty() }
          ?: if (isWifi) "wlan0" else "eth0"
        val hasGateway = try {
          lp.routes.any { route ->
            try {
              val gw = route.gateway
              route.isDefaultRoute || (gw != null && !gw.isAnyLocalAddress)
            } catch (_: Throwable) {
              false
            }
          }
        } catch (_: Throwable) {
          false
        }
        val transport = if (isWifi) "wifi" else "ethernet"

        for (linkAddr in lp.linkAddresses) {
          val inet = linkAddr.address as? Inet4Address ?: continue
          if (inet.isLoopbackAddress || inet.isLinkLocalAddress || inet.isAnyLocalAddress) continue
          val prefixLen = linkAddr.prefixLength
          if (prefixLen in 30..32) continue
          val ip = inet.hostAddress?.trim() ?: continue
          if (ip.isEmpty() || !seenIps.add(ip)) continue
          val obj = JSONObject()
          obj.put("name", ifaceName)
          obj.put("ip", ip)
          obj.put("prefixLen", if (prefixLen in 1..32) prefixLen else 24)
          obj.put("transport", transport)
          obj.put("hasGateway", hasGateway)
          arr.put(obj)
        }
      }
      arr.toString()
    } catch (_: Throwable) {
      "[]"
    }
  }
}
