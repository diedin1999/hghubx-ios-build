//! Native topology-based LAN NIC enumeration, virtual/VPN/FakeIP filtering, and 3-tier UDP discovery.
//!
//! Security boundary:
//! - Strictly filters out loopback (`127.0.0.0/8`), unspecified (`0.0.0.0/8`), link-local (`169.254.0.0/16`),
//!   FakeIP (`198.18.0.0/15`), CGNAT (`100.64.0.0/10`), multicast/reserved (`224.0.0.0/3`),
//!   `/30`–`/32` point-to-point subnets, and virtual/VPN/cellular adapters.
//! - Local physical Wi-Fi/Ethernet NICs (and gateway-backed bridged fallback NICs) are accepted based on
//!   OS interface topology + subnet mask (`/16`–`/29` for non-RFC1918 subnets, `< /30` for RFC1918),
//!   prioritizing standard RFC1918 private LANs ahead of custom router subnets (e.g. `192.0.0.0/24`).
//! - Inbound and outbound LAN peers are restricted to RFC1918, RFC 6890 non-global `192.0.0.0/24`,
//!   or the active local LAN NIC's exact on-link subnet (plus `127.0.0.1` only under `#[cfg(test)]`).
//! - UDP v2 beacons never include `pairedIds`, `pair_key`, `token`, or `code`.

use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use serde_json::json;
use socket2::{Domain, Protocol, Socket, Type};
use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket as StdUdpSocket};
use std::sync::Mutex;
use tokio::net::UdpSocket as TokioUdpSocket;

pub(crate) const PREFERRED_TCP_PORT: u16 = 17656;
pub(crate) const DISCOVERY_UDP_PORT: u16 = 17655;
pub(crate) const DISCOVERY_V1_MAGIC: &[u8] = b"HGHUBX_DISCOVER_V1";
pub(crate) const DISCOVERY_V2_PREFIX: &[u8] = b"HGHUBX_PEER_V2\n";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LanInterface {
    pub(crate) name: String,
    pub(crate) ip: Ipv4Addr,
    pub(crate) netmask: Ipv4Addr,
    pub(crate) broadcast: Ipv4Addr,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PlatformLanInterfaceInput {
    #[serde(default)]
    pub(crate) name: String,
    pub(crate) ip: String,
    #[serde(default = "default_platform_prefix_len")]
    pub(crate) prefix_len: u8,
    #[serde(default)]
    pub(crate) transport: String,
    #[serde(default)]
    pub(crate) has_gateway: bool,
}

fn default_platform_prefix_len() -> u8 {
    24
}

#[derive(Debug, Clone)]
struct CandidateInterface {
    iface: LanInterface,
    /// `0` = physical / OS-authoritative Wi-Fi or Ethernet; `1` = bridged / external vSwitch / VM guest NIC.
    tier: u8,
    /// Whether the OS reports a non-zero IPv4 gateway on this interface.
    has_gateway: bool,
    /// `0` = Wi-Fi, `1` = Ethernet, `2` = other.
    media_rank: u8,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NicClass {
    Physical,
    SoftVirtual,
    HardExcluded,
}

#[derive(Debug, Default, Clone)]
struct LanDetectStats {
    method: &'static str,
    platform_count: usize,
    raw_v4_count: usize,
    primary_count: usize,
    soft_with_gw_count: usize,
    soft_no_gw_count: usize,
    dropped_down: usize,
    dropped_invalid_ip: usize,
    dropped_p2p_mask: usize,
    dropped_hard_nic: usize,
    fallback_used: bool,
    fallback_on_link_count: usize,
    fallback_routed_count: usize,
    selected_count: usize,
    selected_subnet_class: &'static str,
}

#[derive(Default)]
struct NativeEnumResult {
    primary: Vec<CandidateInterface>,
    soft_virtual: Vec<CandidateInterface>,
    hard_excluded_ips: HashSet<Ipv4Addr>,
    stats: LanDetectStats,
}

static PLATFORM_LAN_INTERFACES: Lazy<Mutex<Vec<CandidateInterface>>> =
    Lazy::new(|| Mutex::new(Vec::new()));

/// Cached custom (non-RFC1918 / non-`192.0.0/24`) on-link local subnets `(network_u32, mask_u32)`
/// derived from active local LAN interfaces so peer validation stays strictly on-link without
/// re-invoking OS enumeration on every packet.
static ACTIVE_LAN_SUBNETS: Lazy<Mutex<(Option<std::time::Instant>, Vec<(u32, u32)>)>> =
    Lazy::new(|| Mutex::new((None, Vec::new())));

const LAN_IFACE_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(8);

static CACHED_LAN_INTERFACES: Lazy<Mutex<Option<(std::time::Instant, Vec<LanInterface>)>>> =
    Lazy::new(|| Mutex::new(None));

pub(crate) fn invalidate_lan_interface_cache() {
    if let Ok(mut guard) = CACHED_LAN_INTERFACES.lock() {
        *guard = None;
    }
    if let Ok(mut subnet_guard) = ACTIVE_LAN_SUBNETS.lock() {
        subnet_guard.0 = None;
    }
}

fn prefix_len_to_ipv4_netmask(prefix: u8) -> Ipv4Addr {
    if prefix == 0 || prefix > 32 {
        Ipv4Addr::new(255, 255, 255, 0)
    } else {
        Ipv4Addr::from((!0u32).checked_shl(32 - prefix as u32).unwrap_or(0))
    }
}

fn subnet_class_label(ip: Ipv4Addr) -> &'static str {
    match ip.octets() {
        [192, 168, ..] => "192.168/16",
        [10, ..] => "10/8",
        [172, b, ..] if (16..=31).contains(&b) => "172.16/12",
        [192, 0, 0, ..] => "192.0.0/24",
        _ => "custom",
    }
}

/// Accepts OS-reported Wi-Fi/Ethernet interfaces (e.g. from Android `ConnectivityManager.allNetworks`),
/// strictly re-validating every entry inside Rust against forbidden ranges, subnet mask, and non-VPN rules.
pub(crate) fn set_platform_lan_interfaces(raw: Vec<PlatformLanInterfaceInput>) {
    let mut validated = Vec::new();
    let mut seen = HashSet::new();
    for entry in raw.into_iter().take(16) {
        let Ok(ip) = entry.ip.trim().parse::<Ipv4Addr>() else {
            continue;
        };
        let netmask = prefix_len_to_ipv4_netmask(entry.prefix_len);
        if !is_lan_interface_candidate_ip(ip, netmask) {
            continue;
        }
        let transport = entry.transport.trim().to_ascii_lowercase();
        if matches!(transport.as_str(), "vpn" | "cellular" | "mobile" | "loopback") {
            continue;
        }
        let clean_name: String = entry
            .name
            .trim()
            .chars()
            .filter(|c| !c.is_control())
            .take(64)
            .collect();
        let name = if clean_name.is_empty() {
            if transport == "ethernet" {
                "eth0".to_string()
            } else {
                "wlan0".to_string()
            }
        } else {
            clean_name
        };
        if classify_nic_name(&name, false) == NicClass::HardExcluded {
            continue;
        }
        if !seen.insert(ip) {
            continue;
        }
        let media_rank = match transport.as_str() {
            "wifi" | "wi-fi" | "wlan" => 0,
            "ethernet" | "eth" => 1,
            _ => nic_priority(&name),
        };
        let broadcast = compute_broadcast(ip, netmask);
        validated.push(CandidateInterface {
            iface: LanInterface {
                name,
                ip,
                netmask,
                broadcast,
            },
            tier: 0,
            has_gateway: entry.has_gateway,
            media_rank,
        });
    }
    let mut guard = PLATFORM_LAN_INTERFACES
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    *guard = validated;
    drop(guard);
    invalidate_lan_interface_cache();
}

fn platform_lan_candidates() -> Vec<CandidateInterface> {
    PLATFORM_LAN_INTERFACES
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LanBeaconPacket {
    pub(crate) v: u8,
    #[serde(rename = "type")]
    pub(crate) msg_type: String,
    pub(crate) device_id: String,
    pub(crate) name: String,
    pub(crate) kind: String,
    pub(crate) edition: String,
    pub(crate) app_version: String,
    #[serde(default)]
    pub(crate) proto: Vec<u8>,
    pub(crate) port: u16,
    #[serde(default)]
    pub(crate) caps: Vec<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub(crate) background_only: bool,
}

pub(crate) fn is_rfc1918_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 10 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168)
}

/// RFC 6890 IETF Protocol Assignments (`192.0.0.0/24`), non-globally-routable and commonly
/// configured as a home/soft-router LAN subnet (cellular 464XLAT/CLAT `/32` tunnels are still
/// blocked via interface transport/name filtering and `/30`–`/32` netmask rejection).
pub(crate) fn is_non_global_reserved_lan_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    a == 192 && b == 0 && c == 0
}

pub(crate) fn is_fake_ip_v4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 198 && (b == 18 || b == 19)
}

pub(crate) fn is_cgnat_v4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 100 && (64..=127).contains(&b)
}

pub(crate) fn is_link_local_v4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 169 && b == 254
}

/// IPv4 addresses that are never valid LAN unicast peers or local LAN interfaces.
pub(crate) fn is_forbidden_lan_ipv4(ip: Ipv4Addr) -> bool {
    let [a, _, _, _] = ip.octets();
    a == 0
        || ip.is_loopback()
        || is_link_local_v4(ip)
        || is_fake_ip_v4(ip)
        || is_cgnat_v4(ip)
        || ip.is_multicast()
        || a >= 240
}

fn netmask_prefix_len(netmask: Ipv4Addr) -> Option<u8> {
    let m = u32::from(netmask);
    if m == 0 {
        return None;
    }
    let ones = m.leading_ones();
    if ones == 0 {
        return None;
    }
    if ones == 32 {
        return Some(32);
    }
    let expected = !0u32 << (32 - ones);
    if m == expected {
        Some(ones as u8)
    } else {
        None
    }
}

/// Concrete local broadcast subnet mask (`/16`–`/29`) required when accepting non-RFC1918
/// custom router LAN subnets (rules out `/30`–`/32` PPPoE/TUN/CLAT links and overly broad `/8`–`/15` masks).
fn is_custom_lan_prefix(netmask: Ipv4Addr) -> bool {
    matches!(netmask_prefix_len(netmask), Some(16..=29))
}

pub(crate) fn is_lan_interface_candidate_ip(ip: Ipv4Addr, netmask: Ipv4Addr) -> bool {
    if is_forbidden_lan_ipv4(ip) || is_point_to_point_netmask(netmask) {
        return false;
    }
    if is_rfc1918_ipv4(ip) {
        return true;
    }
    is_custom_lan_prefix(netmask)
}

fn update_active_lan_subnets(ifaces: &[LanInterface]) {
    let subnets: Vec<(u32, u32)> = ifaces
        .iter()
        .filter(|i| {
            !is_forbidden_lan_ipv4(i.ip)
                && !is_rfc1918_ipv4(i.ip)
                && !is_non_global_reserved_lan_ipv4(i.ip)
                && is_custom_lan_prefix(i.netmask)
        })
        .map(|i| {
            let m = u32::from(i.netmask);
            (u32::from(i.ip) & m, m)
        })
        .collect();
    if let Ok(mut guard) = ACTIVE_LAN_SUBNETS.lock() {
        *guard = (Some(std::time::Instant::now()), subnets);
    }
}

fn is_in_active_local_lan_subnet(ip: Ipv4Addr) -> bool {
    if is_forbidden_lan_ipv4(ip) {
        return false;
    }
    let ip_u32 = u32::from(ip);
    let needs_refresh = {
        let guard = ACTIVE_LAN_SUBNETS
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        match guard.0 {
            Some(ts) if ts.elapsed() < std::time::Duration::from_secs(5) => {
                return guard.1.iter().any(|&(net, mask)| (ip_u32 & mask) == net);
            }
            _ => true,
        }
    };
    if needs_refresh {
        let ifaces = enumerate_lan_interfaces();
        return ifaces.iter().any(|i| {
            !is_forbidden_lan_ipv4(i.ip)
                && !is_rfc1918_ipv4(i.ip)
                && !is_non_global_reserved_lan_ipv4(i.ip)
                && is_custom_lan_prefix(i.netmask)
                && {
                    let m = u32::from(i.netmask);
                    (ip_u32 & m) == (u32::from(i.ip) & m)
                }
        });
    }
    false
}

/// Validates a LAN peer IPv4 address.
/// Accepts standard RFC1918 private LANs, RFC 6890 non-global `192.0.0.0/24`, or any unicast
/// host inside an active local physical LAN NIC's exact on-link subnet (plus `127.0.0.1`
/// strictly under `#[cfg(test)]`), while always rejecting loopback, link-local, FakeIP, CGNAT,
/// multicast, and unrelated public internet addresses.
pub(crate) fn is_allowed_lan_ipv4(ip: Ipv4Addr) -> bool {
    #[cfg(test)]
    if ip.is_loopback() {
        return true;
    }
    if is_forbidden_lan_ipv4(ip) {
        return false;
    }
    if is_rfc1918_ipv4(ip) || is_non_global_reserved_lan_ipv4(ip) {
        return true;
    }
    is_in_active_local_lan_subnet(ip)
}

/// Validates inbound TCP/UDP peer source IP. Accepts allowed LAN IPv4 (and IPv4-mapped IPv6),
/// plus `127.0.0.1` strictly under `#[cfg(test)]`.
pub(crate) fn is_allowed_lan_peer_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_allowed_lan_ipv4(v4),
        IpAddr::V6(v6) => v6.to_ipv4_mapped().is_some_and(is_allowed_lan_ipv4),
    }
}

pub(crate) fn normalize_peer_ipv4(ip: IpAddr) -> Option<Ipv4Addr> {
    match ip {
        IpAddr::V4(v4) => Some(v4),
        IpAddr::V6(v6) => v6.to_ipv4_mapped(),
    }
}

fn starts_with_iface_token(lower: &str, prefix: &str) -> bool {
    if !lower.starts_with(prefix) {
        return false;
    }
    if prefix.ends_with('-') || prefix.ends_with('_') || lower.len() == prefix.len() {
        return true;
    }
    matches!(
        lower.as_bytes()[prefix.len()],
        b'0'..=b'9' | b'-' | b'_' | b'.' | b':' | b' '
    )
}

fn is_loopback_nic_name(lower: &str) -> bool {
    lower == "lo"
        || lower.starts_with("lo:")
        || (lower.len() >= 3
            && lower.starts_with("lo")
            && lower.as_bytes()[2].is_ascii_digit())
        || lower.contains("loopback")
        || lower.contains("pseudo-interface")
}

/// Classifies an interface name or Windows hardware description into:
/// - `HardExcluded`: loopback, VPN/TUN/proxy, cellular baseband, container-internal, host-only VM switches.
/// - `SoftVirtual`: bridged / Hyper-V External Switch / VM guest adapters that may carry the real router LAN IP
///   when no separate physical NIC holds an IPv4 address.
/// - `Physical`: normal Wi-Fi / Ethernet / USB-LAN adapters.
fn classify_nic_name(raw: &str, is_description: bool) -> NicClass {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return NicClass::Physical;
    }
    if is_loopback_nic_name(&lower) {
        return NicClass::HardExcluded;
    }

    const HARD_CONTAINS: &[&str] = &[
        // VPN / TUN / proxy adapters
        "wintun",
        "wireguard",
        "tailscale",
        "zerotier",
        "tap-windows",
        "openvpn",
        "mihomo",
        "sing-box",
        "clash",
        "flclash",
        "nekobox",
        "nekoray",
        "v2ray",
        "xray",
        "shadowsocks",
        "shadowrocket",
        "surge",
        "stash",
        "nordlynx",
        "mullvad",
        "protonvpn",
        "cloudflarewarp",
        "tun2socks",
        "utun",
        "vpn",
        "teredo",
        "6to4",
        "isatap",
        "ip-https",
        "wan miniport",
        // Cellular / mobile baseband
        "rmnet",
        "ccmni",
        "seth_lte",
        "pdp_ip",
        "wwan",
        "mobile broadband",
        "cellular",
        // Host-only / container-only virtual switches (never external router LAN)
        "vethernet (wsl",
        "vethernet (default switch",
        "wsl (hyper-v",
        "vmware network adapter vmnet",
        "virtualbox host-only",
        "host-only",
        "docker",
        "podman",
        "flannel",
        "calico",
        "kube",
        "npcap",
        "wi-fi direct",
        "wifi direct",
        "bluetooth",
        "kernel debug",
    ];
    if HARD_CONTAINS.iter().any(|s| lower.contains(s)) {
        return NicClass::HardExcluded;
    }

    if !is_description {
        const HARD_IFACE_TOKENS: &[&str] = &[
            "docker",
            "br-",
            "veth",
            "virbr",
            "vmnet",
            "vboxnet",
            "utun",
            "tun",
            "tap",
            "wg",
            "vpn",
            "ipsec",
            "xfrm",
            "iwlan",
            "epdg",
            "p2p",
            "clat",
            "v4-",
            "sit",
            "gre",
            "ip6tnl",
            "vti",
            "rmnet",
            "seth_lte",
            "pdp_ip",
            "ccmni",
            "tailscale",
            "zt",
            "awdl",
            "llw",
            "anpi",
            "ppp",
            "dummy",
            "lxc",
            "lxd",
            "incus",
            "cni",
            "flannel",
            "podman",
        ];
        if HARD_IFACE_TOKENS
            .iter()
            .any(|p| starts_with_iface_token(&lower, p))
        {
            return NicClass::HardExcluded;
        }
    }

    const SOFT_VIRTUAL_CONTAINS: &[&str] = &[
        "vethernet",
        "hyper-v",
        "vmware",
        "virtualbox",
        "parallels",
        "qemu",
        "virtio",
        "xen",
        "bridge",
        "网桥",
        "桥接",
        "virtual ethernet",
    ];
    if SOFT_VIRTUAL_CONTAINS.iter().any(|s| lower.contains(s))
        || (!is_description && starts_with_iface_token(&lower, "br"))
    {
        return NicClass::SoftVirtual;
    }

    NicClass::Physical
}

pub(crate) fn is_excluded_nic_name(raw: &str) -> bool {
    classify_nic_name(raw, false) == NicClass::HardExcluded
}

fn nic_priority(name: &str) -> u8 {
    let lower = name.trim().to_ascii_lowercase();
    if lower == "en0"
        || lower.starts_with("wlan")
        || lower.starts_with("wi-fi")
        || lower.starts_with("wifi")
        || lower.starts_with("wl")
        || lower.contains("wi-fi")
        || lower.contains("wifi")
        || lower.contains("wlan")
        || lower.contains("无线")
    {
        0
    } else if lower.starts_with("en")
        || lower.starts_with("eth")
        || lower.starts_with("ethernet")
        || lower.starts_with("local area connection")
        || lower.contains("ethernet")
        || lower.contains("以太网")
        || lower.contains("本地连接")
        || lower.contains("有线")
    {
        1
    } else {
        2
    }
}

fn subnet_rank(ip: Ipv4Addr) -> u8 {
    match ip.octets() {
        [192, 168, ..] => 0,
        [10, ..] => 1,
        [172, b, ..] if (16..=31).contains(&b) => 2,
        [192, 0, 0, ..] => 3,
        _ => 4,
    }
}

/// Rejects `/30` (`255.255.255.252`), `/31` (`255.255.255.254`), and `/32` (`255.255.255.255`)
/// subnets: a `/30` only holds 2 host addresses (gateway + 1 client, impossible for a multi-device
/// LAN) and `/30`–`/32` is the standard signature of Android/desktop VPN TUN interfaces
/// (e.g. `172.17.1.1/30`, `172.19.0.1/30`, `10.0.0.2/32`).
pub(crate) fn is_point_to_point_netmask(netmask: Ipv4Addr) -> bool {
    u32::from(netmask) >= 0xffff_fffc
}

pub(crate) fn compute_broadcast(ip: Ipv4Addr, netmask: Ipv4Addr) -> Ipv4Addr {
    let mask_u32 = u32::from(netmask);
    let effective_mask = if mask_u32 == 0 {
        u32::from(Ipv4Addr::new(255, 255, 255, 0))
    } else {
        mask_u32
    };
    Ipv4Addr::from(u32::from(ip) | !effective_mask)
}

#[cfg(unix)]
fn iface_flags_allow_lan(flags: i64) -> bool {
    // On Android 11+ (targetSdk >= 30), SELinux denies `RTM_GETLINK`, so Bionic's
    // `getifaddrs()` may return `AF_INET` entries with `ifa_flags == 0`. When flags
    // are unavailable even after `SIOCGIFFLAGS`, keep the entry and rely on RFC1918
    // + loopback + virtual-NIC name filtering instead of dropping `wlan0`/`eth0`.
    if flags == 0 {
        return true;
    }
    let is_up = (flags & (libc::IFF_UP as i64)) != 0;
    let is_loopback = (flags & (libc::IFF_LOOPBACK as i64)) != 0;
    let is_p2p = (flags & (libc::IFF_POINTOPOINT as i64)) != 0;
    is_up && !is_loopback && !is_p2p
}

#[cfg(any(target_os = "linux", target_os = "android"))]
struct OwnedRawFd(libc::c_int);

#[cfg(any(target_os = "linux", target_os = "android"))]
impl OwnedRawFd {
    fn open_inet_dgram() -> Option<Self> {
        // SAFETY: creating an AF_INET UDP socket for read-only interface ioctls.
        let fd = unsafe { libc::socket(libc::AF_INET, libc::SOCK_DGRAM | libc::SOCK_CLOEXEC, 0) };
        if fd >= 0 {
            Some(Self(fd))
        } else {
            None
        }
    }

    fn as_raw(&self) -> libc::c_int {
        self.0
    }
}

#[cfg(any(target_os = "linux", target_os = "android"))]
impl Drop for OwnedRawFd {
    fn drop(&mut self) {
        if self.0 >= 0 {
            // SAFETY: `self.0` is an owned file descriptor.
            unsafe {
                libc::close(self.0);
            }
        }
    }
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[allow(clippy::unnecessary_cast)]
fn make_ifreq(name: &str) -> Option<libc::ifreq> {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() >= libc::IFNAMSIZ {
        return None;
    }
    // SAFETY: `libc::ifreq` is a plain C struct; zero-initialization is valid.
    let mut ifr: libc::ifreq = unsafe { std::mem::zeroed() };
    for (idx, &b) in bytes.iter().enumerate() {
        ifr.ifr_name[idx] = b as libc::c_char;
    }
    Some(ifr)
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[allow(clippy::unnecessary_cast)]
fn query_iface_flags(fd: libc::c_int, name: &str) -> Option<i64> {
    let mut ifr = make_ifreq(name)?;
    // SAFETY: `fd` is a valid AF_INET socket and `ifr` is a NUL-terminated `ifreq`.
    if unsafe { libc::ioctl(fd, libc::SIOCGIFFLAGS as libc::Ioctl, &mut ifr) } == 0 {
        // SAFETY: kernel wrote `ifru_flags` on `SIOCGIFFLAGS` success.
        Some(unsafe { ifr.ifr_ifru.ifru_flags as i64 })
    } else {
        None
    }
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[allow(clippy::unnecessary_cast)]
fn query_iface_netmask(fd: libc::c_int, name: &str) -> Option<Ipv4Addr> {
    let mut ifr = make_ifreq(name)?;
    // SAFETY: `fd` is a valid AF_INET socket and `ifr` is a NUL-terminated `ifreq`.
    if unsafe { libc::ioctl(fd, libc::SIOCGIFNETMASK as libc::Ioctl, &mut ifr) } != 0 {
        return None;
    }
    // SAFETY: kernel wrote `ifru_netmask` on `SIOCGIFNETMASK` success.
    let sa = unsafe { ifr.ifr_ifru.ifru_netmask };
    if sa.sa_family as i32 != libc::AF_INET {
        return None;
    }
    // SAFETY: `sa_family == AF_INET`, so `sa` holds a `sockaddr_in`.
    let sa_in = unsafe { *(&sa as *const libc::sockaddr as *const libc::sockaddr_in) };
    Some(Ipv4Addr::from(u32::from_be(sa_in.sin_addr.s_addr)))
}

#[cfg(unix)]
fn enumerate_getifaddrs_interfaces(res: &mut NativeEnumResult) {
    use std::ffi::CStr;

    let mut ifap: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: `getifaddrs` allocates a linked list freed unconditionally by `freeifaddrs` below.
    if unsafe { libc::getifaddrs(&mut ifap) } != 0 || ifap.is_null() {
        return;
    }

    #[cfg(any(target_os = "linux", target_os = "android"))]
    let mut ioctl_sock: Option<OwnedRawFd> = None;

    let mut cur = ifap;
    while !cur.is_null() {
        // SAFETY: `cur` walks the valid linked list returned by `getifaddrs`.
        let ifa = unsafe { &*cur };
        cur = ifa.ifa_next;

        if ifa.ifa_addr.is_null() || ifa.ifa_name.is_null() {
            continue;
        }
        // SAFETY: checked `ifa_addr != null`.
        let family = unsafe { (*ifa.ifa_addr).sa_family } as i32;
        if family != libc::AF_INET {
            continue;
        }
        res.stats.raw_v4_count += 1;
        // SAFETY: `sa_family == AF_INET`, so `ifa_addr` points to a `sockaddr_in`.
        let sa_in = unsafe { &*(ifa.ifa_addr as *const libc::sockaddr_in) };
        let ip = Ipv4Addr::from(u32::from_be(sa_in.sin_addr.s_addr));
        if is_forbidden_lan_ipv4(ip) {
            res.stats.dropped_invalid_ip += 1;
            continue;
        }
        // SAFETY: `ifa_name` is a NUL-terminated C string provided by the OS.
        let name = unsafe { CStr::from_ptr(ifa.ifa_name) }
            .to_string_lossy()
            .into_owned();
        let nic_class = classify_nic_name(&name, false);
        if nic_class == NicClass::HardExcluded {
            res.hard_excluded_ips.insert(ip);
            res.stats.dropped_hard_nic += 1;
            continue;
        }

        #[cfg(any(target_os = "linux", target_os = "android"))]
        let flags = {
            let raw_flags = ifa.ifa_flags as i64;
            if raw_flags == 0 {
                if ioctl_sock.is_none() {
                    ioctl_sock = OwnedRawFd::open_inet_dgram();
                }
                ioctl_sock
                    .as_ref()
                    .and_then(|sock| query_iface_flags(sock.as_raw(), &name))
                    .unwrap_or(0)
            } else {
                raw_flags
            }
        };
        #[cfg(not(any(target_os = "linux", target_os = "android")))]
        let flags = ifa.ifa_flags as i64;
        if !iface_flags_allow_lan(flags) {
            let is_up = flags == 0 || (flags & (libc::IFF_UP as i64)) != 0;
            if !is_up {
                res.stats.dropped_down += 1;
            } else {
                res.hard_excluded_ips.insert(ip);
                res.stats.dropped_hard_nic += 1;
            }
            continue;
        }

        let netmask = if !ifa.ifa_netmask.is_null()
            && (unsafe { (*ifa.ifa_netmask).sa_family } as i32) == libc::AF_INET
        {
            let nm_in = unsafe { &*(ifa.ifa_netmask as *const libc::sockaddr_in) };
            Ipv4Addr::from(u32::from_be(nm_in.sin_addr.s_addr))
        } else {
            Ipv4Addr::new(255, 255, 255, 0)
        };
        if is_point_to_point_netmask(netmask) {
            res.hard_excluded_ips.insert(ip);
            res.stats.dropped_p2p_mask += 1;
            continue;
        }
        if !is_lan_interface_candidate_ip(ip, netmask) {
            res.stats.dropped_invalid_ip += 1;
            continue;
        }
        let broadcast = compute_broadcast(ip, netmask);
        let media_rank = nic_priority(&name);
        let candidate = CandidateInterface {
            iface: LanInterface {
                name,
                ip,
                netmask,
                broadcast,
            },
            tier: if nic_class == NicClass::SoftVirtual { 1 } else { 0 },
            has_gateway: false,
            media_rank,
        };
        if nic_class == NicClass::SoftVirtual {
            res.soft_virtual.push(candidate);
        } else {
            res.primary.push(candidate);
        }
    }

    // SAFETY: frees the linked list allocated by `getifaddrs`.
    unsafe { libc::freeifaddrs(ifap) };
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[allow(clippy::unnecessary_cast)]
fn enumerate_siocgifconf_interfaces(res: &mut NativeEnumResult) {
    let Some(sock) = OwnedRawFd::open_inet_dgram() else {
        return;
    };
    let mut cap = 32usize;
    let ifreq_size = std::mem::size_of::<libc::ifreq>();
    if ifreq_size == 0 {
        return;
    }
    let (buf, count) = loop {
        // SAFETY: zeroed `libc::ifreq` elements are valid for kernel writes.
        let mut buf: Vec<libc::ifreq> = (0..cap).map(|_| unsafe { std::mem::zeroed() }).collect();
        let byte_len = (cap * ifreq_size).min(libc::c_int::MAX as usize) as libc::c_int;
        let mut ifc = libc::ifconf {
            ifc_len: byte_len,
            ifc_ifcu: libc::__c_anonymous_ifc_ifcu {
                ifcu_req: buf.as_mut_ptr(),
            },
        };
        // SAFETY: `buf` is valid for `byte_len` bytes.
        if unsafe { libc::ioctl(sock.as_raw(), libc::SIOCGIFCONF as libc::Ioctl, &mut ifc) } != 0 {
            return;
        }
        let written = ifc.ifc_len.max(0) as usize;
        if written + ifreq_size >= byte_len as usize && cap < 512 {
            cap *= 2;
            continue;
        }
        let count = (written / ifreq_size).min(buf.len());
        break (buf, count);
    };

    for ifr in &buf[..count] {
        // SAFETY: kernel populated `ifru_addr` for each returned entry.
        let sa = unsafe { ifr.ifr_ifru.ifru_addr };
        if sa.sa_family as i32 != libc::AF_INET {
            continue;
        }
        res.stats.raw_v4_count += 1;
        // SAFETY: `sa_family == AF_INET`, so `sa` holds a `sockaddr_in`.
        let sa_in = unsafe { *(&sa as *const libc::sockaddr as *const libc::sockaddr_in) };
        let ip = Ipv4Addr::from(u32::from_be(sa_in.sin_addr.s_addr));
        if is_forbidden_lan_ipv4(ip) {
            res.stats.dropped_invalid_ip += 1;
            continue;
        }
        let raw_name = &ifr.ifr_name;
        let name_len = raw_name.iter().position(|&c| c == 0).unwrap_or(raw_name.len());
        let name_bytes: Vec<u8> = raw_name[..name_len].iter().map(|&c| c as u8).collect();
        let name = String::from_utf8_lossy(&name_bytes).into_owned();
        if name.is_empty() {
            continue;
        }
        let nic_class = classify_nic_name(&name, false);
        if nic_class == NicClass::HardExcluded {
            res.hard_excluded_ips.insert(ip);
            res.stats.dropped_hard_nic += 1;
            continue;
        }
        let flags = query_iface_flags(sock.as_raw(), &name).unwrap_or(0);
        if !iface_flags_allow_lan(flags) {
            let is_up = flags == 0 || (flags & (libc::IFF_UP as i64)) != 0;
            if !is_up {
                res.stats.dropped_down += 1;
            } else {
                res.hard_excluded_ips.insert(ip);
                res.stats.dropped_hard_nic += 1;
            }
            continue;
        }
        let netmask =
            query_iface_netmask(sock.as_raw(), &name).unwrap_or(Ipv4Addr::new(255, 255, 255, 0));
        if is_point_to_point_netmask(netmask) {
            res.hard_excluded_ips.insert(ip);
            res.stats.dropped_p2p_mask += 1;
            continue;
        }
        if !is_lan_interface_candidate_ip(ip, netmask) {
            res.stats.dropped_invalid_ip += 1;
            continue;
        }
        let broadcast = compute_broadcast(ip, netmask);
        let media_rank = nic_priority(&name);
        let candidate = CandidateInterface {
            iface: LanInterface {
                name,
                ip,
                netmask,
                broadcast,
            },
            tier: if nic_class == NicClass::SoftVirtual { 1 } else { 0 },
            has_gateway: false,
            media_rank,
        };
        if nic_class == NicClass::SoftVirtual {
            res.soft_virtual.push(candidate);
        } else {
            res.primary.push(candidate);
        }
    }
}

/// Netlink `RTM_GETADDR`-only IPv4 fallback: avoids `RTM_GETLINK` (blocked by Android 11+
/// SELinux for `targetSdk >= 30`) so physical Wi-Fi/Ethernet addresses remain discoverable
/// even on ROMs where both `getifaddrs()` and `SIOCGIFCONF` are restricted.
#[cfg(any(target_os = "linux", target_os = "android"))]
fn enumerate_netlink_rtm_getaddr_interfaces(res: &mut NativeEnumResult) {
    #[repr(C)]
    struct NlAddrReq {
        nlmsg_len: u32,
        nlmsg_type: u16,
        nlmsg_flags: u16,
        nlmsg_seq: u32,
        nlmsg_pid: u32,
        ifa_family: u8,
        ifa_prefixlen: u8,
        ifa_flags: u8,
        ifa_scope: u8,
        ifa_index: u32,
    }

    #[repr(C)]
    struct SockAddrNl {
        nl_family: u16,
        nl_pad: u16,
        nl_pid: u32,
        nl_groups: u32,
    }

    const NETLINK_ROUTE_PROTO: libc::c_int = 0;
    const NLM_F_REQUEST_FLAG: u16 = 0x0001;
    const NLM_F_DUMP_FLAG: u16 = 0x0100 | 0x0200;
    const RTM_NEWADDR_TYPE: u16 = 20;
    const RTM_GETADDR_TYPE: u16 = 22;
    const NLMSG_ERROR_TYPE: u16 = 2;
    const NLMSG_DONE_TYPE: u16 = 3;
    const IFA_ADDRESS_TYPE: u16 = 1;
    const IFA_LOCAL_TYPE: u16 = 2;
    const IFA_LABEL_TYPE: u16 = 3;

    // SAFETY: creating a NETLINK_ROUTE socket for read-only `RTM_GETADDR`.
    let raw_fd = unsafe {
        libc::socket(
            libc::AF_NETLINK,
            libc::SOCK_DGRAM | libc::SOCK_CLOEXEC,
            NETLINK_ROUTE_PROTO,
        )
    };
    if raw_fd < 0 {
        return;
    }
    let nl_sock = OwnedRawFd(raw_fd);
    let tv = libc::timeval {
        tv_sec: 0,
        tv_usec: 150_000,
    };
    // SAFETY: setting a bounded receive timeout on our owned socket.
    unsafe {
        libc::setsockopt(
            nl_sock.as_raw(),
            libc::SOL_SOCKET,
            libc::SO_RCVTIMEO,
            &tv as *const libc::timeval as *const libc::c_void,
            std::mem::size_of::<libc::timeval>() as libc::socklen_t,
        );
    }

    let req = NlAddrReq {
        nlmsg_len: std::mem::size_of::<NlAddrReq>() as u32,
        nlmsg_type: RTM_GETADDR_TYPE,
        nlmsg_flags: NLM_F_REQUEST_FLAG | NLM_F_DUMP_FLAG,
        nlmsg_seq: 1,
        nlmsg_pid: 0,
        ifa_family: libc::AF_INET as u8,
        ifa_prefixlen: 0,
        ifa_flags: 0,
        ifa_scope: 0,
        ifa_index: 0,
    };
    let dst = SockAddrNl {
        nl_family: libc::AF_NETLINK as u16,
        nl_pad: 0,
        nl_pid: 0,
        nl_groups: 0,
    };
    // SAFETY: `req` and `dst` are valid C-layout structs with matching lengths.
    let sent = unsafe {
        libc::sendto(
            nl_sock.as_raw(),
            &req as *const NlAddrReq as *const libc::c_void,
            std::mem::size_of::<NlAddrReq>(),
            0,
            &dst as *const SockAddrNl as *const libc::sockaddr,
            std::mem::size_of::<SockAddrNl>() as libc::socklen_t,
        )
    };
    if sent < 0 {
        return;
    }

    let ioctl_sock = OwnedRawFd::open_inet_dgram();
    let mut buf = [0u8; 8192];
    for _ in 0..32 {
        // SAFETY: `buf` is a valid writable byte array of length 8192.
        let n = unsafe {
            libc::recv(
                nl_sock.as_raw(),
                buf.as_mut_ptr() as *mut libc::c_void,
                buf.len(),
                0,
            )
        };
        if n <= 0 {
            break;
        }
        let data = &buf[..(n as usize).min(buf.len())];
        let mut offset = 0usize;
        let mut done = false;
        while offset + 16 <= data.len() {
            let nlmsg_len = u32::from_ne_bytes([
                data[offset],
                data[offset + 1],
                data[offset + 2],
                data[offset + 3],
            ]) as usize;
            let nlmsg_type = u16::from_ne_bytes([data[offset + 4], data[offset + 5]]);
            if nlmsg_len < 16 || offset + nlmsg_len > data.len() {
                done = true;
                break;
            }
            if nlmsg_type == NLMSG_DONE_TYPE || nlmsg_type == NLMSG_ERROR_TYPE {
                done = true;
                break;
            }
            if nlmsg_type == RTM_NEWADDR_TYPE && nlmsg_len >= 24 {
                let payload = &data[offset + 16..offset + nlmsg_len];
                let ifa_family = payload[0] as i32;
                let ifa_prefixlen = payload[1];
                let ifa_index = u32::from_ne_bytes([payload[4], payload[5], payload[6], payload[7]]);
                if ifa_family == libc::AF_INET {
                    res.stats.raw_v4_count += 1;
                    let mut local_ip: Option<Ipv4Addr> = None;
                    let mut addr_ip: Option<Ipv4Addr> = None;
                    let mut label: Option<String> = None;
                    let mut attr_off = 8usize;
                    while attr_off + 4 <= payload.len() {
                        let rta_len = u16::from_ne_bytes([payload[attr_off], payload[attr_off + 1]]) as usize;
                        let rta_type = u16::from_ne_bytes([payload[attr_off + 2], payload[attr_off + 3]]) & 0x3fff;
                        if rta_len < 4 || attr_off + rta_len > payload.len() {
                            break;
                        }
                        let val = &payload[attr_off + 4..attr_off + rta_len];
                        match rta_type {
                            IFA_LOCAL_TYPE if val.len() >= 4 => {
                                local_ip = Some(Ipv4Addr::new(val[0], val[1], val[2], val[3]));
                            }
                            IFA_ADDRESS_TYPE if val.len() >= 4 => {
                                addr_ip = Some(Ipv4Addr::new(val[0], val[1], val[2], val[3]));
                            }
                            IFA_LABEL_TYPE => {
                                let nul = val.iter().position(|&b| b == 0).unwrap_or(val.len());
                                let s = String::from_utf8_lossy(&val[..nul]).into_owned();
                                if !s.is_empty() {
                                    label = Some(s);
                                }
                            }
                            _ => {}
                        }
                        let aligned = (rta_len + 3) & !3;
                        if aligned == 0 {
                            break;
                        }
                        attr_off = attr_off.saturating_add(aligned);
                    }

                    if let Some(ip) = local_ip.or(addr_ip) {
                        if !is_forbidden_lan_ipv4(ip) {
                            let name = label.unwrap_or_else(|| {
                                let mut name_buf = [0; libc::IFNAMSIZ];
                                // SAFETY: `name_buf` has size `IFNAMSIZ` as required by `if_indextoname`.
                                let ptr = unsafe {
                                    libc::if_indextoname(ifa_index, name_buf.as_mut_ptr())
                                };
                                if ptr.is_null() {
                                    String::new()
                                } else {
                                    // SAFETY: `if_indextoname` NUL-terminates `name_buf` on success.
                                    unsafe { std::ffi::CStr::from_ptr(ptr) }
                                        .to_string_lossy()
                                        .into_owned()
                                }
                            });
                            let nic_class = classify_nic_name(&name, false);
                            if nic_class == NicClass::HardExcluded {
                                res.hard_excluded_ips.insert(ip);
                                res.stats.dropped_hard_nic += 1;
                            } else {
                                let flags = ioctl_sock
                                    .as_ref()
                                    .and_then(|s| query_iface_flags(s.as_raw(), &name))
                                    .unwrap_or(0);
                                let netmask = prefix_len_to_ipv4_netmask(ifa_prefixlen);
                                if !iface_flags_allow_lan(flags) {
                                    let is_up = flags == 0 || (flags & (libc::IFF_UP as i64)) != 0;
                                    if !is_up {
                                        res.stats.dropped_down += 1;
                                    } else {
                                        res.hard_excluded_ips.insert(ip);
                                        res.stats.dropped_hard_nic += 1;
                                    }
                                } else if is_point_to_point_netmask(netmask) {
                                    res.hard_excluded_ips.insert(ip);
                                    res.stats.dropped_p2p_mask += 1;
                                } else if !is_lan_interface_candidate_ip(ip, netmask) {
                                    res.stats.dropped_invalid_ip += 1;
                                } else {
                                    let broadcast = compute_broadcast(ip, netmask);
                                    let resolved_name =
                                        if name.is_empty() { "lan".into() } else { name };
                                    let media_rank = nic_priority(&resolved_name);
                                    let candidate = CandidateInterface {
                                        iface: LanInterface {
                                            name: resolved_name,
                                            ip,
                                            netmask,
                                            broadcast,
                                        },
                                        tier: if nic_class == NicClass::SoftVirtual { 1 } else { 0 },
                                        has_gateway: false,
                                        media_rank,
                                    };
                                    if nic_class == NicClass::SoftVirtual {
                                        res.soft_virtual.push(candidate);
                                    } else {
                                        res.primary.push(candidate);
                                    }
                                }
                            }
                        } else {
                            res.stats.dropped_invalid_ip += 1;
                        }
                    }
                }
            }
            let aligned = (nlmsg_len + 3) & !3;
            if aligned == 0 {
                break;
            }
            offset = offset.saturating_add(aligned);
        }
        if done {
            break;
        }
    }
}

#[cfg(unix)]
fn enumerate_native_interfaces() -> NativeEnumResult {
    let mut res = NativeEnumResult::default();
    res.stats.method = "getifaddrs";
    enumerate_getifaddrs_interfaces(&mut res);
    if !res.primary.is_empty() {
        return res;
    }
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        res.stats.method = "siocgifconf";
        enumerate_siocgifconf_interfaces(&mut res);
        if !res.primary.is_empty() {
            return res;
        }
        res.stats.method = "rtm_getaddr";
        enumerate_netlink_rtm_getaddr_interfaces(&mut res);
    }
    res
}

#[cfg(target_os = "windows")]
fn enumerate_native_interfaces() -> NativeEnumResult {
    use windows_sys::Win32::Foundation::{ERROR_BUFFER_OVERFLOW, ERROR_SUCCESS};
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetAdaptersAddresses, GAA_FLAG_INCLUDE_GATEWAYS, GAA_FLAG_SKIP_ANYCAST,
        GAA_FLAG_SKIP_DNS_SERVER, GAA_FLAG_SKIP_MULTICAST, IF_TYPE_ETHERNET_CSMACD,
        IF_TYPE_IEEE80211, IF_TYPE_SOFTWARE_LOOPBACK, IF_TYPE_TUNNEL, IP_ADAPTER_ADDRESSES_LH,
    };
    use windows_sys::Win32::NetworkManagement::Ndis::IfOperStatusUp;
    use windows_sys::Win32::Networking::WinSock::{AF_INET, SOCKADDR_IN};

    // Standard IANA interface types for virtual/VPN TUN (Wintun) and cellular WWAN modems.
    const IF_TYPE_PROP_VIRTUAL: u32 = 53;
    const IF_TYPE_WWANPP: u32 = 243;
    const IF_TYPE_WWANPP2: u32 = 244;

    unsafe fn wide_to_string(ptr: *const u16) -> String {
        if ptr.is_null() {
            return String::new();
        }
        let mut len = 0usize;
        while len < 512 && *ptr.add(len) != 0 {
            len += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len))
    }

    unsafe fn adapter_has_ipv4_gateway(adapter: &IP_ADAPTER_ADDRESSES_LH) -> bool {
        let mut gw = adapter.FirstGatewayAddress;
        while !gw.is_null() {
            let entry = &*gw;
            gw = entry.Next;
            let sa = entry.Address.lpSockaddr;
            if sa.is_null() || (*sa).sa_family != AF_INET {
                continue;
            }
            let sa_in = &*(sa as *const SOCKADDR_IN);
            if sa_in.sin_addr.S_un.S_addr != 0 {
                return true;
            }
        }
        false
    }

    let mut res = NativeEnumResult::default();
    res.stats.method = "GetAdaptersAddresses";
    let flags = GAA_FLAG_SKIP_ANYCAST
        | GAA_FLAG_SKIP_MULTICAST
        | GAA_FLAG_SKIP_DNS_SERVER
        | GAA_FLAG_INCLUDE_GATEWAYS;
    let mut buf_len: u32 = 32 * 1024;
    // 8-byte aligned storage for `IP_ADAPTER_ADDRESSES_LH`.
    let mut buf: Vec<u64> = vec![0u64; (buf_len as usize).div_ceil(8)];

    for _ in 0..4 {
        // SAFETY: `buf` is 8-byte aligned and holds at least `buf_len` bytes.
        let ret = unsafe {
            GetAdaptersAddresses(
                AF_INET as u32,
                flags,
                std::ptr::null(),
                buf.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH,
                &mut buf_len,
            )
        };
        if ret == ERROR_BUFFER_OVERFLOW {
            buf.resize((buf_len as usize).div_ceil(8), 0);
            continue;
        }
        if ret != ERROR_SUCCESS {
            return res;
        }

        let mut cur = buf.as_ptr() as *const IP_ADAPTER_ADDRESSES_LH;
        while !cur.is_null() {
            // SAFETY: valid linked list inside `buf`.
            let adapter = unsafe { &*cur };
            cur = adapter.Next;

            if adapter.OperStatus != IfOperStatusUp {
                res.stats.dropped_down += 1;
                continue;
            }
            if adapter.IfType == IF_TYPE_SOFTWARE_LOOPBACK {
                continue;
            }

            let friendly = unsafe { wide_to_string(adapter.FriendlyName) };
            let desc = unsafe { wide_to_string(adapter.Description) };
            let friendly_class = classify_nic_name(&friendly, false);
            let desc_class = classify_nic_name(&desc, true);
            let hard_excluded = adapter.IfType == IF_TYPE_TUNNEL
                || adapter.IfType == IF_TYPE_PROP_VIRTUAL
                || adapter.IfType == IF_TYPE_WWANPP
                || adapter.IfType == IF_TYPE_WWANPP2
                || friendly_class == NicClass::HardExcluded
                || desc_class == NicClass::HardExcluded;
            let is_soft_virtual = !hard_excluded
                && (friendly_class == NicClass::SoftVirtual || desc_class == NicClass::SoftVirtual);
            let has_gateway = unsafe { adapter_has_ipv4_gateway(adapter) };
            let media_rank = if adapter.IfType == IF_TYPE_IEEE80211 {
                0
            } else if adapter.IfType == IF_TYPE_ETHERNET_CSMACD {
                1
            } else {
                nic_priority(&friendly).min(nic_priority(&desc))
            };

            let mut ua = adapter.FirstUnicastAddress;
            while !ua.is_null() {
                let addr = unsafe { &*ua };
                ua = addr.Next;
                let sa = addr.Address.lpSockaddr;
                if sa.is_null() {
                    continue;
                }
                if unsafe { (*sa).sa_family } != AF_INET {
                    continue;
                }
                res.stats.raw_v4_count += 1;
                let sa_in = unsafe { &*(sa as *const SOCKADDR_IN) };
                let ip = Ipv4Addr::from(u32::from_be(unsafe { sa_in.sin_addr.S_un.S_addr }));
                if is_forbidden_lan_ipv4(ip) {
                    res.stats.dropped_invalid_ip += 1;
                    continue;
                }
                let netmask = prefix_len_to_ipv4_netmask(addr.OnLinkPrefixLength);
                if hard_excluded {
                    res.hard_excluded_ips.insert(ip);
                    res.stats.dropped_hard_nic += 1;
                    continue;
                }
                if is_point_to_point_netmask(netmask) {
                    res.hard_excluded_ips.insert(ip);
                    res.stats.dropped_p2p_mask += 1;
                    continue;
                }
                if !is_lan_interface_candidate_ip(ip, netmask) {
                    res.stats.dropped_invalid_ip += 1;
                    continue;
                }
                let broadcast = compute_broadcast(ip, netmask);
                let candidate = CandidateInterface {
                    iface: LanInterface {
                        name: if friendly.is_empty() {
                            desc.clone()
                        } else {
                            friendly.clone()
                        },
                        ip,
                        netmask,
                        broadcast,
                    },
                    tier: if is_soft_virtual { 1 } else { 0 },
                    has_gateway,
                    media_rank,
                };
                if is_soft_virtual {
                    res.soft_virtual.push(candidate);
                } else {
                    res.primary.push(candidate);
                }
            }
        }
        break;
    }
    res
}

#[cfg(not(any(unix, target_os = "windows")))]
fn enumerate_native_interfaces() -> NativeEnumResult {
    NativeEnumResult::default()
}

fn probe_udp_local_ipv4(target: &str) -> Option<Ipv4Addr> {
    let sock = StdUdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect(target).ok()?;
    match sock.local_addr().ok()?.ip() {
        IpAddr::V4(ip) => Some(ip),
        IpAddr::V6(_) => None,
    }
}

fn is_same_probe_subnet(ip: Ipv4Addr, target: &str, netmask: Ipv4Addr) -> bool {
    let Ok(sock_addr) = target.parse::<SocketAddr>() else {
        return false;
    };
    let IpAddr::V4(dst) = sock_addr.ip() else {
        return false;
    };
    let mask_u32 = u32::from(netmask);
    if mask_u32 != 0 && mask_u32 != u32::from(Ipv4Addr::new(255, 255, 255, 0)) {
        return (u32::from(ip) & mask_u32) == (u32::from(dst) & mask_u32);
    }
    let [ia, ib, ic, _] = ip.octets();
    let [da, db, dc, _] = dst.octets();
    if da == 172 && (16..=31).contains(&db) {
        ia == da && ib == db
    } else if da == 10 {
        ia == da
    } else {
        ia == da && ib == db && ic == dc
    }
}

/// Reads on-link LAN subnet probe targets (including custom non-RFC1918 `/16`–`/29` subnets)
/// from `/proc/net/route` on Linux/Android/HarmonyOS when readable, skipping hard-excluded
/// adapters and `/30`–`/32` point-to-point routes.
#[cfg(any(target_os = "linux", target_os = "android"))]
fn proc_net_route_probe_targets() -> Vec<(String, Ipv4Addr)> {
    let Ok(raw) = std::fs::read_to_string("/proc/net/route") else {
        return Vec::new();
    };
    let mut targets = Vec::new();
    let mut seen = HashSet::new();
    for line in raw.lines().skip(1) {
        let mut cols = line.split_whitespace();
        let Some(iface) = cols.next() else { continue };
        let Some(dest_hex) = cols.next() else { continue };
        let _gw_hex = cols.next();
        let Some(flags_hex) = cols.next() else { continue };
        let _refcnt = cols.next();
        let _use = cols.next();
        let _metric = cols.next();
        let Some(mask_hex) = cols.next() else { continue };

        if classify_nic_name(iface, false) == NicClass::HardExcluded {
            continue;
        }
        let Ok(flags) = u32::from_str_radix(flags_hex, 16) else {
            continue;
        };
        // RTF_UP = 0x1; skip down routes.
        if (flags & 0x1) == 0 {
            continue;
        }
        let (Ok(dest_raw), Ok(mask_raw)) = (
            u32::from_str_radix(dest_hex, 16),
            u32::from_str_radix(mask_hex, 16),
        ) else {
            continue;
        };
        let dest = Ipv4Addr::from(u32::from_be(dest_raw));
        let mask = Ipv4Addr::from(u32::from_be(mask_raw));
        if dest.is_unspecified() || !is_lan_interface_candidate_ip(dest, mask) {
            continue;
        }
        let probe_ip = Ipv4Addr::from(u32::from(dest) | 1);
        if seen.insert(probe_ip) {
            targets.push((format!("{probe_ip}:80"), mask));
        }
    }
    targets
}

fn fallback_lan_interfaces(
    hard_excluded_ips: &HashSet<Ipv4Addr>,
    stats: &mut LanDetectStats,
) -> Vec<CandidateInterface> {
    stats.fallback_used = true;
    // Pure local kernel route lookup (UDP connect sends zero packets) to identify which
    // local IP carries the default internet route (e.g. a VPN TUN IP such as 172.17.1.1).
    let default_route_ip =
        probe_udp_local_ipv4("1.1.1.1:80").or_else(|| probe_udp_local_ipv4("223.5.5.5:80"));
    let mut on_link = Vec::new();
    let mut routed = Vec::new();
    let mut seen_on_link = HashSet::new();
    let mut seen_routed = HashSet::new();

    let mut try_target = |target: &str, netmask: Ipv4Addr, allow_custom: bool| -> bool {
        let Some(ip) = probe_udp_local_ipv4(target) else {
            return false;
        };
        if !is_lan_interface_candidate_ip(ip, netmask) || hard_excluded_ips.contains(&ip) {
            return false;
        }
        if !allow_custom && !is_rfc1918_ipv4(ip) && !is_non_global_reserved_lan_ipv4(ip) {
            return false;
        }
        let candidate = CandidateInterface {
            iface: LanInterface {
                name: "lan".into(),
                ip,
                netmask,
                broadcast: compute_broadcast(ip, netmask),
            },
            tier: 1,
            has_gateway: default_route_ip == Some(ip),
            media_rank: 2,
        };
        if is_same_probe_subnet(ip, target, netmask) {
            if seen_on_link.insert(ip) {
                on_link.push(candidate);
            }
            true
        } else {
            if seen_routed.insert(ip) {
                routed.push(candidate);
            }
            false
        }
    };

    let mut found_on_link = false;
    let default_mask = Ipv4Addr::new(255, 255, 255, 0);

    #[cfg(any(target_os = "linux", target_os = "android"))]
    for (target, mask) in proc_net_route_probe_targets() {
        if try_target(&target, mask, true) {
            found_on_link = true;
        }
    }

    const FAST_TARGETS: &[&str] = &[
        "192.168.1.1:80",
        "192.168.0.1:80",
        "192.168.8.1:80",
        "192.168.3.1:80",
        "192.168.31.1:80",
        "192.168.50.1:80",
        "192.168.2.1:80",
        "192.168.5.1:80",
        "192.168.6.1:80",
        "192.168.10.1:80",
        "192.168.11.1:80",
        "192.168.68.1:80",
        "192.168.88.1:80",
        "192.168.99.1:80",
        "192.168.100.1:80",
        "192.168.123.1:80",
        "192.168.199.1:80",
        "192.0.0.1:80",
        "10.0.0.1:80",
        "10.0.1.1:80",
        "10.1.1.1:80",
        "172.16.0.1:80",
        "172.16.1.1:80",
        "172.31.0.1:80",
    ];
    for target in FAST_TARGETS {
        if try_target(target, default_mask, false) {
            found_on_link = true;
        }
    }

    // If none of the common router subnets matched on-link (e.g. a VPN intercepts default routes
    // and the router uses an uncommon `192.168.X.0/24` or `172.Y.0.0/16` subnet), run a fast
    // zero-packet local route table sweep across all `192.168.0..=255.1` and `172.16..=31.0.1`.
    if !found_on_link {
        for third in 0u8..=255u8 {
            if matches!(
                third,
                0 | 1 | 2 | 3 | 5 | 6 | 8 | 10 | 11 | 31 | 50 | 68 | 88 | 99 | 100 | 123 | 199
            ) {
                continue;
            }
            let target = format!("192.168.{third}.1:80");
            if try_target(&target, default_mask, false) {
                found_on_link = true;
                break;
            }
        }
    }
    if !found_on_link {
        for second in 17u8..=30u8 {
            let target = format!("172.{second}.0.1:80");
            if try_target(&target, default_mask, false) {
                break;
            }
        }
    }

    stats.fallback_on_link_count = on_link.len();
    stats.fallback_routed_count = routed.len();

    if !on_link.is_empty() {
        let non_default_on_link: Vec<CandidateInterface> = on_link
            .iter()
            .filter(|c| default_route_ip != Some(c.iface.ip))
            .cloned()
            .collect();
        if !non_default_on_link.is_empty() {
            return non_default_on_link;
        }
        return on_link;
    }
    if !routed.is_empty() {
        return routed;
    }
    if let Some(ip) = default_route_ip {
        if !is_forbidden_lan_ipv4(ip)
            && (is_rfc1918_ipv4(ip) || is_non_global_reserved_lan_ipv4(ip))
            && !hard_excluded_ips.contains(&ip)
        {
            let netmask = Ipv4Addr::new(255, 255, 255, 0);
            return vec![CandidateInterface {
                iface: LanInterface {
                    name: "lan".into(),
                    ip,
                    netmask,
                    broadcast: compute_broadcast(ip, netmask),
                },
                tier: 1,
                has_gateway: true,
                media_rank: 2,
            }];
        }
    }
    Vec::new()
}

fn finalize_candidates(mut candidates: Vec<CandidateInterface>) -> Vec<LanInterface> {
    candidates.retain(|c| {
        is_lan_interface_candidate_ip(c.iface.ip, c.iface.netmask)
            && classify_nic_name(&c.iface.name, false) != NicClass::HardExcluded
    });
    candidates.sort_by(|a, b| {
        a.tier
            .cmp(&b.tier)
            .then_with(|| b.has_gateway.cmp(&a.has_gateway))
            .then_with(|| (!is_rfc1918_ipv4(a.iface.ip)).cmp(&!is_rfc1918_ipv4(b.iface.ip)))
            .then_with(|| a.media_rank.cmp(&b.media_rank))
            .then_with(|| subnet_rank(a.iface.ip).cmp(&subnet_rank(b.iface.ip)))
            .then_with(|| a.iface.ip.cmp(&b.iface.ip))
    });
    let mut seen = HashSet::new();
    candidates
        .into_iter()
        .filter(|c| seen.insert(c.iface.ip))
        .map(|c| c.iface)
        .collect()
}

fn enumerate_lan_interfaces_with_stats() -> (Vec<LanInterface>, LanDetectStats) {
    let platform = platform_lan_candidates();
    let mut native = enumerate_native_interfaces();
    native.stats.platform_count = platform.len();
    native.stats.primary_count = native.primary.len();
    native.stats.soft_with_gw_count = native.soft_virtual.iter().filter(|c| c.has_gateway).count();
    native.stats.soft_no_gw_count = native
        .soft_virtual
        .iter()
        .filter(|c| !c.has_gateway)
        .count();

    let mut chosen: Vec<CandidateInterface> = Vec::new();
    chosen.extend(platform);
    chosen.extend(native.primary);

    // Promote bridged / Hyper-V External Switch / VM guest adapters ONLY when no physical or
    // OS-authoritative Wi-Fi/Ethernet adapter provided an IPv4 address.
    if chosen.is_empty() && !native.soft_virtual.is_empty() {
        let with_gw: Vec<CandidateInterface> = native
            .soft_virtual
            .iter()
            .filter(|c| c.has_gateway)
            .cloned()
            .collect();
        if !with_gw.is_empty() {
            chosen = with_gw;
        } else {
            #[cfg(not(target_os = "windows"))]
            {
                // On Unix (`getifaddrs` carries no gateway flag), match bridge/VM interfaces
                // against kernel route probing before accepting them.
                let probed =
                    fallback_lan_interfaces(&native.hard_excluded_ips, &mut native.stats);
                let probed_ips: HashSet<Ipv4Addr> = probed.iter().map(|c| c.iface.ip).collect();
                let routed_soft: Vec<CandidateInterface> = native
                    .soft_virtual
                    .iter()
                    .filter(|c| probed_ips.contains(&c.iface.ip))
                    .cloned()
                    .collect();
                if !routed_soft.is_empty() {
                    chosen = routed_soft;
                } else if !probed.is_empty() {
                    chosen = probed;
                }
            }
        }
    }

    if chosen.is_empty() {
        chosen = fallback_lan_interfaces(&native.hard_excluded_ips, &mut native.stats);
    }

    let list = finalize_candidates(chosen);
    update_active_lan_subnets(&list);
    if let Ok(mut cache) = CACHED_LAN_INTERFACES.lock() {
        *cache = Some((std::time::Instant::now(), list.clone()));
    }
    native.stats.selected_count = list.len();
    native.stats.selected_subnet_class = list
        .first()
        .map(|i| subnet_class_label(i.ip))
        .unwrap_or("none");
    (list, native.stats)
}

fn cached_lan_interfaces_fresh() -> Option<Vec<LanInterface>> {
    let guard = CACHED_LAN_INTERFACES
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    guard
        .as_ref()
        .filter(|(ts, _)| ts.elapsed() < LAN_IFACE_CACHE_TTL)
        .map(|(_, list)| list.clone())
}

pub(crate) fn enumerate_lan_interfaces() -> Vec<LanInterface> {
    if let Some(cached) = cached_lan_interfaces_fresh() {
        return cached;
    }
    enumerate_lan_interfaces_with_stats().0
}

pub(crate) async fn enumerate_lan_interfaces_async() -> Vec<LanInterface> {
    if let Some(cached) = cached_lan_interfaces_fresh() {
        return cached;
    }
    tokio::task::spawn_blocking(|| enumerate_lan_interfaces_with_stats().0)
        .await
        .unwrap_or_default()
}

pub(crate) fn filter_and_sort_interfaces(mut list: Vec<LanInterface>) -> Vec<LanInterface> {
    list.retain(|iface| {
        is_lan_interface_candidate_ip(iface.ip, iface.netmask) && !is_excluded_nic_name(&iface.name)
    });
    list.sort_by(|a, b| {
        nic_priority(&a.name)
            .cmp(&nic_priority(&b.name))
            .then_with(|| (!is_rfc1918_ipv4(a.ip)).cmp(&!is_rfc1918_ipv4(b.ip)))
            .then_with(|| subnet_rank(a.ip).cmp(&subnet_rank(b.ip)))
            .then_with(|| a.ip.cmp(&b.ip))
    });
    let mut seen = HashSet::new();
    list.retain(|iface| seen.insert(iface.ip));
    list
}

pub(crate) fn detect_lan_ipv4s() -> Vec<String> {
    enumerate_lan_interfaces()
        .into_iter()
        .map(|i| i.ip.to_string())
        .collect()
}

/// Detects local LAN IPv4 addresses and records a sanitized, IP-free summary in `playback_log`
/// when diagnostics logging is enabled (no MACs, SSIDs, interface names, or raw IPs).
pub(crate) fn detect_lan_ipv4s_with_diag() -> Vec<String> {
    let (list, stats) = enumerate_lan_interfaces_with_stats();
    if crate::playback_log::enabled() {
        crate::playback_log::record(
            "lan.detect",
            json!({
                "method": stats.method,
                "platform": stats.platform_count,
                "raw_v4": stats.raw_v4_count,
                "primary": stats.primary_count,
                "soft_gw": stats.soft_with_gw_count,
                "soft_no_gw": stats.soft_no_gw_count,
                "drop_down": stats.dropped_down,
                "drop_invalid_ip": stats.dropped_invalid_ip,
                "drop_p2p_mask": stats.dropped_p2p_mask,
                "drop_hard": stats.dropped_hard_nic,
                "fallback": stats.fallback_used,
                "fb_on_link": stats.fallback_on_link_count,
                "fb_routed": stats.fallback_routed_count,
                "selected": stats.selected_count,
                "subnet": stats.selected_subnet_class,
            }),
        );
    }
    list.into_iter().map(|i| i.ip.to_string()).collect()
}

/// Async fresh LAN IPv4 detection (invalidates cache and offloads OS/fallback probes
/// to `spawn_blocking`, warming `CACHED_LAN_INTERFACES` for immediate UDP pulses).
pub(crate) async fn detect_lan_ipv4s_with_diag_async() -> Vec<String> {
    invalidate_lan_interface_cache();
    tokio::task::spawn_blocking(detect_lan_ipv4s_with_diag)
        .await
        .unwrap_or_default()
}

pub(crate) fn detect_lan_ipv4() -> String {
    detect_lan_ipv4s().into_iter().next().unwrap_or_default()
}

pub(crate) fn encode_v2_beacon(packet: &LanBeaconPacket) -> Result<Vec<u8>, String> {
    let json = serde_json::to_vec(packet)
        .map_err(|_| crate::i18n_err::key("error.lanBeaconEncodeFailed"))?;
    let mut out = Vec::with_capacity(DISCOVERY_V2_PREFIX.len() + json.len());
    out.extend_from_slice(DISCOVERY_V2_PREFIX);
    out.extend_from_slice(&json);
    Ok(out)
}

pub(crate) fn decode_v2_beacon(buf: &[u8]) -> Option<LanBeaconPacket> {
    let rest = buf.strip_prefix(DISCOVERY_V2_PREFIX)?;
    let pkt: LanBeaconPacket = serde_json::from_slice(rest).ok()?;
    if pkt.v != 2 || pkt.device_id.trim().is_empty() || pkt.device_id.len() > 64 {
        return None;
    }
    if pkt.msg_type != "bye" && pkt.msg_type != "probe" && pkt.port < 1024 {
        return None;
    }
    Some(pkt)
}

#[cfg(target_os = "windows")]
fn disable_udp_connreset(sock: &Socket) {
    use std::os::windows::io::AsRawSocket;
    use windows_sys::Win32::Networking::WinSock::{SIO_UDP_CONNRESET, SOCKET};
    #[link(name = "ws2_32")]
    extern "system" {
        fn WSAIoctl(
            s: SOCKET,
            dw_io_control_code: u32,
            lpv_in_buffer: *const core::ffi::c_void,
            cb_in_buffer: u32,
            lpv_out_buffer: *mut core::ffi::c_void,
            cb_out_buffer: u32,
            lpcb_bytes_returned: *mut u32,
            lp_overlapped: *mut core::ffi::c_void,
            lp_completion_routine: *const core::ffi::c_void,
        ) -> i32;
    }
    let enable: u32 = 0; // FALSE
    let mut bytes_returned: u32 = 0;
    // SAFETY: `sock` is a valid UDP SOCKET, `enable` is a 4-byte BOOL buffer,
    // and NULL overlapped/completion args invoke synchronous ioctl.
    unsafe {
        let _ = WSAIoctl(
            sock.as_raw_socket() as SOCKET,
            SIO_UDP_CONNRESET,
            (&enable as *const u32).cast(),
            core::mem::size_of::<u32>() as u32,
            core::ptr::null_mut(),
            0,
            &mut bytes_returned,
            core::ptr::null_mut(),
            core::ptr::null(),
        );
    }
}

pub(crate) fn bind_udp_discovery_socket(preferred_port: u16) -> Result<TokioUdpSocket, String> {
    let try_bind = |port: u16| -> Result<TokioUdpSocket, std::io::Error> {
        let sock = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
        let _ = sock.set_reuse_address(true);
        let _ = sock.set_broadcast(true);
        #[cfg(target_os = "windows")]
        disable_udp_connreset(&sock);
        let addr = SocketAddr::from((Ipv4Addr::UNSPECIFIED, port));
        sock.bind(&addr.into())?;
        sock.set_nonblocking(true)?;
        let std_sock: StdUdpSocket = sock.into();
        TokioUdpSocket::from_std(std_sock)
    };
    if preferred_port > 0 {
        if let Ok(sock) = try_bind(preferred_port) {
            return Ok(sock);
        }
    }
    try_bind(0).map_err(|e| {
        crate::i18n_err::fmt1(
            "error.lanDiscoverFailed",
            crate::net::redact_error_proxy_auth(&e.to_string()),
        )
    })
}

/// Checks whether a socket error indicates OS local-network permission denial (Apple macOS 15+ / iOS).
pub(crate) fn classify_local_network_error(err: &std::io::Error) -> Option<String> {
    let raw = err.raw_os_error();
    let denied = err.kind() == std::io::ErrorKind::PermissionDenied
        || matches!(raw, Some(1 | 13 | 65)); // EPERM(1), EACCES(13), EHOSTUNREACH(65 on Darwin)
    if denied {
        #[cfg(target_os = "macos")]
        return Some(crate::i18n_err::key("error.lanLocalNetworkDeniedMac"));
        #[cfg(target_os = "ios")]
        return Some(crate::i18n_err::key("error.lanLocalNetworkDeniedIos"));
        #[cfg(not(any(target_os = "macos", target_os = "ios")))]
        return Some(crate::i18n_err::key("error.lanLocalNetworkDeniedOther"));
    }
    None
}

/// Sends a single discovery pulse across the 3-tier strategy:
/// - Non-iOS: per-NIC RFC1918 directed broadcast (bypassing VPN default route) + 255.255.255.255
/// - All platforms: unicast to known paired peers' `last_ip:17655`
/// - iOS: rate-limited `/24` unicast UDP sweep on active physical Wi-Fi interface (TN3179 compliant)
///   when `ios_subnet_sweep` is true (skipped on rapid follow-up bursts to avoid back-to-back 253-host sweeps).
pub(crate) async fn send_discovery_pulse(
    udp: &TokioUdpSocket,
    v2_probe: &[u8],
    known_peer_ips: &[Ipv4Addr],
    include_v1_probe: bool,
    ios_subnet_sweep: bool,
) -> Option<String> {
    #[cfg(not(target_os = "ios"))]
    let _ = ios_subnet_sweep;
    let nics = enumerate_lan_interfaces_async().await;
    let mut local_net_err: Option<String> = None;
    let mut any_sent = false;

    // Tier (a): Non-iOS per-NIC directed broadcast + limited broadcast.
    #[cfg(not(target_os = "ios"))]
    {
        let global_bcast = SocketAddr::from((Ipv4Addr::BROADCAST, DISCOVERY_UDP_PORT));
        match udp.send_to(v2_probe, global_bcast).await {
            Ok(_) => any_sent = true,
            Err(e) => {
                if local_net_err.is_none() {
                    local_net_err = classify_local_network_error(&e);
                }
            }
        }
        if include_v1_probe {
            let _ = udp.send_to(DISCOVERY_V1_MAGIC, global_bcast).await;
        }

        // Send per-NIC directed subnet broadcasts directly from the listening `udp` socket
        // so the OS routes via each NIC's on-link subnet route (bypassing VPN default routes)
        // while keeping `src_addr` bound to our listening port so replies are never dropped.
        let mut sent_bcasts: HashSet<Ipv4Addr> = HashSet::new();
        for nic in &nics {
            if !sent_bcasts.insert(nic.broadcast) {
                continue;
            }
            let dst = SocketAddr::from((nic.broadcast, DISCOVERY_UDP_PORT));
            match udp.send_to(v2_probe, dst).await {
                Ok(_) => any_sent = true,
                Err(e) => {
                    if local_net_err.is_none() {
                        local_net_err = classify_local_network_error(&e);
                    }
                }
            }
            if include_v1_probe {
                let _ = udp.send_to(DISCOVERY_V1_MAGIC, dst).await;
            }
        }
    }

    // Tier (b1): Symmetric unicast probe to all saved paired peers' `last_ip:17655`.
    let mut probed_ips: HashSet<Ipv4Addr> = HashSet::new();
    for &ip in known_peer_ips {
        if is_allowed_lan_ipv4(ip) && probed_ips.insert(ip) {
            let dst = SocketAddr::from((ip, DISCOVERY_UDP_PORT));
            match udp.send_to(v2_probe, dst).await {
                Ok(_) => any_sent = true,
                Err(e) => {
                    if local_net_err.is_none() {
                        local_net_err = classify_local_network_error(&e);
                    }
                }
            }
            if include_v1_probe {
                let _ = udp.send_to(DISCOVERY_V1_MAGIC, dst).await;
            }
        }
    }

    // Tier (b2): iOS rate-limited /24 unicast sweep on active physical Wi-Fi NIC (~300ms for 254 hosts).
    #[cfg(target_os = "ios")]
    if ios_subnet_sweep {
        if let Some(primary) = nics.first() {
            let [a, b, c, self_d] = primary.ip.octets();
            let mut batch_count = 0u32;
            for host in 1u8..=254u8 {
                if host == self_d {
                    continue;
                }
                let target_ip = Ipv4Addr::new(a, b, c, host);
                if probed_ips.contains(&target_ip) {
                    continue;
                }
                let dst = SocketAddr::from((target_ip, DISCOVERY_UDP_PORT));
                match udp.send_to(v2_probe, dst).await {
                    Ok(_) => any_sent = true,
                    Err(e) => {
                        if let Some(msg) = classify_local_network_error(&e) {
                            local_net_err = Some(msg);
                            break;
                        }
                    }
                }
                batch_count += 1;
                if batch_count % 16 == 0 {
                    tokio::time::sleep(std::time::Duration::from_millis(18)).await;
                }
            }
        }
    }

    if any_sent {
        None
    } else {
        local_net_err
    }
}

pub(crate) async fn send_bye_burst(udp: &TokioUdpSocket, bye_pkt: &[u8], peer_ips: &[Ipv4Addr]) {
    let nics = enumerate_lan_interfaces_async().await;
    for _ in 0..2 {
        #[cfg(not(target_os = "ios"))]
        {
            let _ = udp
                .send_to(bye_pkt, SocketAddr::from((Ipv4Addr::BROADCAST, DISCOVERY_UDP_PORT)))
                .await;
            for nic in &nics {
                let _ = udp
                    .send_to(bye_pkt, SocketAddr::from((nic.broadcast, DISCOVERY_UDP_PORT)))
                    .await;
            }
        }
        #[cfg(target_os = "ios")]
        let _ = &nics;

        for &ip in peer_ips {
            if is_allowed_lan_ipv4(ip) {
                let _ = udp
                    .send_to(bye_pkt, SocketAddr::from((ip, DISCOVERY_UDP_PORT)))
                    .await;
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc1918_fakeip_and_virtual_nic_filtering() {
        // RFC1918 accepted
        assert!(is_rfc1918_ipv4(Ipv4Addr::new(10, 0, 0, 5)));
        assert!(is_rfc1918_ipv4(Ipv4Addr::new(172, 16, 1, 2)));
        assert!(is_rfc1918_ipv4(Ipv4Addr::new(172, 31, 255, 1)));
        assert!(is_rfc1918_ipv4(Ipv4Addr::new(192, 168, 1, 42)));

        // Non-RFC1918 / FakeIP / CGNAT / Link-local rejected
        assert!(!is_rfc1918_ipv4(Ipv4Addr::new(198, 18, 0, 1)));
        assert!(!is_rfc1918_ipv4(Ipv4Addr::new(198, 19, 10, 2)));
        assert!(is_fake_ip_v4(Ipv4Addr::new(198, 18, 0, 1)));
        assert!(!is_rfc1918_ipv4(Ipv4Addr::new(100, 64, 0, 1)));
        assert!(!is_rfc1918_ipv4(Ipv4Addr::new(169, 254, 1, 2)));
        assert!(!is_rfc1918_ipv4(Ipv4Addr::new(8, 8, 8, 8)));
        assert!(!is_rfc1918_ipv4(Ipv4Addr::new(172, 32, 0, 1)));

        // Virtual / VPN / cellular adapters excluded
        for bad in [
            "docker0",
            "br-a1b2c3",
            "veth1234",
            "virbr0",
            "vmnet8",
            "vboxnet0",
            "utun3",
            "tun0",
            "wg0",
            "rmnet_data0",
            "pdp_ip0",
            "vEthernet (WSL)",
            "Tailscale",
            "Clash Meta TUN",
        ] {
            assert!(is_excluded_nic_name(bad), "should exclude {bad}");
        }
        for good in ["en0", "wlan0", "eth0", "enp3s0", "Wi-Fi", "Ethernet"] {
            assert!(!is_excluded_nic_name(good), "should allow {good}");
        }

        // Interface filtering + sorting prioritizes physical Wi-Fi/Ethernet and drops FakeIP/Docker
        let filtered = filter_and_sort_interfaces(vec![
            LanInterface {
                name: "docker0".into(),
                ip: Ipv4Addr::new(172, 17, 0, 1),
                netmask: Ipv4Addr::new(255, 255, 0, 0),
                broadcast: Ipv4Addr::new(172, 17, 255, 255),
            },
            LanInterface {
                name: "utun2".into(),
                ip: Ipv4Addr::new(198, 18, 0, 1),
                netmask: Ipv4Addr::new(255, 254, 0, 0),
                broadcast: Ipv4Addr::new(198, 19, 255, 255),
            },
            LanInterface {
                name: "eth0".into(),
                ip: Ipv4Addr::new(192, 168, 50, 12),
                netmask: Ipv4Addr::new(255, 255, 255, 0),
                broadcast: Ipv4Addr::new(192, 168, 50, 255),
            },
            LanInterface {
                name: "en0".into(),
                ip: Ipv4Addr::new(192, 168, 1, 88),
                netmask: Ipv4Addr::new(255, 255, 255, 0),
                broadcast: Ipv4Addr::new(192, 168, 1, 255),
            },
        ]);
        assert_eq!(filtered.len(), 2);
        assert_eq!(filtered[0].name, "en0");
        assert_eq!(filtered[1].name, "eth0");
        assert_eq!(
            compute_broadcast(Ipv4Addr::new(10, 12, 3, 4), Ipv4Addr::new(255, 255, 0, 0)),
            Ipv4Addr::new(10, 12, 255, 255)
        );
    }

    #[test]
    fn inbound_peer_ip_rejects_public_fakeip_cgnat() {
        assert!(is_allowed_lan_peer_ip(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 20))));
        assert!(is_allowed_lan_peer_ip(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)))); // allowed under cfg(test)
        assert!(!is_allowed_lan_peer_ip(IpAddr::V4(Ipv4Addr::new(198, 18, 0, 1))));
        assert!(!is_allowed_lan_peer_ip(IpAddr::V4(Ipv4Addr::new(100, 64, 1, 1))));
        assert!(!is_allowed_lan_peer_ip(IpAddr::V4(Ipv4Addr::new(169, 254, 1, 1))));
        assert!(!is_allowed_lan_peer_ip(IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1))));
    }
}
