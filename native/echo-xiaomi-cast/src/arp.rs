//! 本机 ARP 邻居表读取：用于判断音箱物理 MAC 是否出现在当前局域网二层邻居中。
//!
//! 不使用 shell / arp 命令行子进程：Windows 走原生 IP Helper `GetIpNetTable2`，Linux 读 `/proc/net/arp`。
//! 上层会先发送一轮局域网 SSDP M-SEARCH 触发邻居回包（回包会刷新对应 IP 的 ARP 缓存），再查本表。

#![allow(unsafe_code)]

use napi_derive::napi;

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ArpEntry {
    pub ip: String,
    pub mac: String,
}

#[cfg(target_os = "windows")]
pub fn read_arp_entries() -> Vec<ArpEntry> {
    use windows::Win32::Foundation::NO_ERROR;
    use windows::Win32::NetworkManagement::IpHelper::{
        FreeMibTable, GetIpNetTable2, MIB_IPNET_TABLE2,
    };
    use windows::Win32::Networking::WinSock::{ADDRESS_FAMILY, AF_INET};

    struct MibTableGuard(*mut MIB_IPNET_TABLE2);
    impl Drop for MibTableGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { FreeMibTable(self.0 as *const std::ffi::c_void) };
            }
        }
    }

    let mut raw_table: *mut MIB_IPNET_TABLE2 = std::ptr::null_mut();
    let err = unsafe { GetIpNetTable2(AF_INET as ADDRESS_FAMILY, &mut raw_table) };
    if err != NO_ERROR || raw_table.is_null() {
        return Vec::new();
    }
    let _guard = MibTableGuard(raw_table);

    let count = unsafe { (*raw_table).NumEntries as usize };
    let rows = unsafe { std::slice::from_raw_parts((*raw_table).Table.as_ptr(), count) };
    let mut out = Vec::new();
    for row in rows {
        let len = (row.PhysicalAddressLength as usize).min(row.PhysicalAddress.len());
        if len != 6 {
            continue;
        }
        let b = &row.PhysicalAddress[..6];
        if b.iter().all(|byte| *byte == 0) {
            continue;
        }
        let family = unsafe { row.Address.si_family };
        if family != AF_INET {
            continue;
        }
        let addr_u32 = unsafe { row.Address.Ipv4.sin_addr.S_un.S_addr };
        let octets = addr_u32.to_ne_bytes();
        if octets == [0, 0, 0, 0] || octets[0] == 127 {
            continue;
        }
        let ip = format!("{}.{}.{}.{}", octets[0], octets[1], octets[2], octets[3]);
        let mac = format!(
            "{:02X}:{:02X}:{:02X}:{:02X}:{:02X}:{:02X}",
            b[0], b[1], b[2], b[3], b[4], b[5]
        );
        out.push(ArpEntry { ip, mac });
    }
    out
}

#[cfg(target_os = "linux")]
pub fn read_arp_entries() -> Vec<ArpEntry> {
    let Ok(text) = std::fs::read_to_string("/proc/net/arp") else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for line in text.lines().skip(1) {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 4 || cols[3] == "00:00:00:00:00:00" {
            continue;
        }
        if !cols[0].starts_with("127.") {
            out.push(ArpEntry {
                ip: cols[0].to_string(),
                mac: cols[3].to_uppercase(),
            });
        }
    }
    out
}

#[cfg(target_os = "macos")]
pub fn read_arp_entries() -> Vec<ArpEntry> {
    macos_arp::read()
}

#[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
pub fn read_arp_entries() -> Vec<ArpEntry> {
    Vec::new()
}

/// macOS 原生 `sysctl(NET_RT_FLAGS, RTF_LLINFO)` ARP 路由表读取（等价原生 arp -an，不起子进程）。
#[cfg(target_os = "macos")]
mod macos_arp {
    use super::{parse_darwin_arp_buffer, ArpEntry};
    use std::os::raw::{c_int, c_uint, c_void};

    // 来自 XNU <sys/sysctl.h> / <net/route.h> / <sys/socket.h> 的稳定 ABI 常量。
    const CTL_NET: c_int = 4;
    const PF_ROUTE: c_int = 17;
    const NET_RT_FLAGS: c_int = 2;
    const RTF_LLINFO: c_int = 0x400;
    const AF_INET_NUM: c_int = 2;
    const ENOMEM: i32 = 12;

    extern "C" {
        fn sysctl(
            name: *mut c_int,
            namelen: c_uint,
            oldp: *mut c_void,
            oldlenp: *mut usize,
            newp: *mut c_void,
            newlen: usize,
        ) -> c_int;
    }

    pub fn read() -> Vec<ArpEntry> {
        let mut mib = [CTL_NET, PF_ROUTE, 0, AF_INET_NUM, NET_RT_FLAGS, RTF_LLINFO];
        let mut size: usize = 0;
        let probe_rc = unsafe {
            sysctl(
                mib.as_mut_ptr(),
                6,
                std::ptr::null_mut(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        };
        if probe_rc != 0 || size == 0 {
            return Vec::new();
        }

        // 两次读取之间 ARP 表可能增长（ENOMEM），按内核回报的新长度扩容重试（上限 16MB 防御）。
        for _ in 0..4 {
            if size > 16 * 1024 * 1024 {
                break;
            }
            let mut buf = vec![0u8; size];
            let mut len = size;
            let rc = unsafe {
                sysctl(
                    mib.as_mut_ptr(),
                    6,
                    buf.as_mut_ptr() as *mut c_void,
                    &mut len,
                    std::ptr::null_mut(),
                    0,
                )
            };
            if rc == 0 {
                if len > buf.len() {
                    // 内核写满但未越界时 len 不会超过分配长度；异常值防御性截断。
                    buf.truncate(buf.len());
                } else {
                    buf.truncate(len);
                }
                return parse_darwin_arp_buffer(&buf);
            }
            let errno = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
            if errno != ENOMEM {
                break;
            }
            size = size.saturating_mul(2).max(len);
        }
        Vec::new()
    }
}

/// Darwin 64 位 `struct rt_msghdr` 布局锚点（sizeof = 152，align = 8）。
/// 仅用于 `size_of` 确定首部偏移；步长始终以每条消息自身的 rtm_msglen 为准。
#[cfg(any(target_os = "macos", test))]
#[allow(dead_code)]
#[repr(C)]
struct DarwinRtMsghdr {
    rtm_msglen: u16,
    rtm_version: u8,
    rtm_type: u8,
    rtm_index: u16,
    rtm_flags: i32,
    rtm_addrs: i32,
    rtm_pid: i32,
    rtm_seq: i32,
    rtm_errno: i32,
    rtm_use: i32,
    rtm_inits: u64,
    rtm_rmx: [u64; 14],
}

#[cfg(any(target_os = "macos", test))]
fn round_up_8(n: usize) -> usize {
    let rem = n % 8;
    if rem == 0 {
        n
    } else {
        n + (8 - rem)
    }
}

/// 解析 macOS sysctl `RTM_GET` 消息流：`rt_msghdr` + `sockaddr_in` + `sockaddr_dl`。
/// 纯字节切片读取，不依赖宿主结构体布局，便于在非 macOS 平台做确定性单测。
#[cfg(any(target_os = "macos", test))]
fn parse_darwin_arp_buffer(buf: &[u8]) -> Vec<ArpEntry> {
    const RTM_GET: u8 = 0x10;
    const RTF_LLINFO: i32 = 0x400;
    const AF_INET_U8: u8 = 2;
    const AF_LINK_U8: u8 = 18;

    let header_len = core::mem::size_of::<DarwinRtMsghdr>();
    let mut offset = 0usize;
    let mut out = Vec::new();

    while offset + header_len <= buf.len() {
        let msglen = u16::from_ne_bytes([buf[offset], buf[offset + 1]]) as usize;
        if msglen < header_len || offset + msglen > buf.len() {
            break;
        }
        let rtm_type = buf[offset + 3];
        let flags = i32::from_ne_bytes(
            buf[offset + 8..offset + 12]
                .try_into()
                .expect("header bounds checked"),
        );
        if rtm_type == RTM_GET && (flags & RTF_LLINFO) != 0 {
            let body = &buf[offset + header_len..offset + msglen];
            // sockaddr_in：sin_len(0)、sin_family(1)、sin_port(2..4)、sin_addr(4..8)。
            if body.len() >= 16 && body[1] == AF_INET_U8 && (body[0] as usize) >= 16 {
                let ip_octets = [body[4], body[5], body[6], body[7]];
                let sin_len = body[0] as usize;
                let sin_stride = round_up_8(if sin_len == 0 { 8 } else { sin_len });
                if sin_stride <= body.len() {
                    let sdl = &body[sin_stride..];
                    // sockaddr_dl：sdl_len(0)、sdl_family(1)、sdl_index(2..4)、
                    // sdl_nlen(4)、sdl_alen(5)、sdl_slen(6)、sdl_data(7..)。
                    if sdl.len() >= 7 && sdl[1] == AF_LINK_U8 {
                        let sdl_len = (sdl[0] as usize).min(sdl.len());
                        let nlen = sdl[4] as usize;
                        let alen = sdl[5] as usize;
                        let mac_start = 7 + nlen;
                        let mac_end = mac_start + alen;
                        if alen == 6 && mac_end <= sdl_len {
                            let m = &sdl[mac_start..mac_end];
                            let zero_mac = m.iter().all(|b| *b == 0);
                            let bcast_mac = m.iter().all(|b| *b == 0xFF);
                            let invalid_ip = ip_octets == [0, 0, 0, 0] || ip_octets[0] == 127;
                            if !zero_mac && !bcast_mac && !invalid_ip {
                                out.push(ArpEntry {
                                    ip: format!(
                                        "{}.{}.{}.{}",
                                        ip_octets[0], ip_octets[1], ip_octets[2], ip_octets[3]
                                    ),
                                    mac: format!(
                                        "{:02X}:{:02X}:{:02X}:{:02X}:{:02X}:{:02X}",
                                        m[0], m[1], m[2], m[3], m[4], m[5]
                                    ),
                                });
                            }
                        }
                    }
                }
            }
        }
        offset += msglen;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arp_reader_runs_without_panic() {
        let entries = read_arp_entries();
        for entry in entries {
            assert!(!entry.ip.is_empty());
            assert!(!entry.mac.is_empty());
        }
    }

    #[cfg(any(target_os = "macos", test))]
    fn build_rtm_message(flags: i32, ip: [u8; 4], if_name: &[u8], mac: [u8; 6]) -> Vec<u8> {
        let header_len = core::mem::size_of::<DarwinRtMsghdr>();
        assert_eq!(header_len, 152, "Darwin 64 位 rt_msghdr 必须为 152 字节");
        let nlen = if_name.len();
        let sdl_len = 7 + nlen + 6;
        let body_len = 16 + round_up_8(sdl_len);
        let msglen = round_up_8(header_len + body_len);
        let mut buf = vec![0u8; msglen];

        // rt_msghdr
        buf[0..2].copy_from_slice(&(msglen as u16).to_ne_bytes());
        buf[3] = 0x10; // RTM_GET
        buf[8..12].copy_from_slice(&flags.to_ne_bytes());

        // sockaddr_in at offset 152
        let sin = header_len;
        buf[sin] = 16;
        buf[sin + 1] = 2; // AF_INET
        buf[sin + 4..sin + 8].copy_from_slice(&ip);

        // sockaddr_dl at offset 152 + round_up_8(16)
        let sdl = sin + 16;
        buf[sdl] = sdl_len as u8;
        buf[sdl + 1] = 18; // AF_LINK
        buf[sdl + 4] = nlen as u8;
        buf[sdl + 5] = 6;
        buf[sdl + 7..sdl + 7 + nlen].copy_from_slice(if_name);
        buf[sdl + 7 + nlen..sdl + 7 + nlen + 6].copy_from_slice(&mac);
        buf
    }

    #[test]
    fn darwin_arp_parser_extracts_ip_mac_across_varied_nlen_and_padding() {
        let m1 = build_rtm_message(
            0x401,
            [192, 168, 1, 50],
            b"en0\0",
            [0xA4, 0x39, 0xB3, 0x37, 0x9E, 0xAB],
        );
        // 非 LLINFO 普通路由项应被跳过。
        let m2 = build_rtm_message(
            0x1,
            [192, 168, 1, 1],
            b"en0\0",
            [0x11, 0x22, 0x33, 0x44, 0x55, 0x66],
        );
        // 接口名长度不同（en1 -> nlen=3）且 sdl_len 正好无额外对齐尾字节。
        let m3 = build_rtm_message(
            0x400,
            [192, 168, 31, 9],
            b"en1",
            [0x50, 0xD2, 0xF5, 0xA9, 0xC8, 0xA3],
        );
        // 未解析完成的空 MAC 邻居项应被忽略。
        let m4 = build_rtm_message(0x400, [192, 168, 1, 99], b"en0\0", [0; 6]);

        let mut buf = Vec::new();
        buf.extend_from_slice(&m1);
        buf.extend_from_slice(&m2);
        buf.extend_from_slice(&m3);
        buf.extend_from_slice(&m4);
        // 附加一段残缺尾部消息（声明的 msglen 超出缓冲），解析器必须安全停止并保留前面结果。
        buf.extend_from_slice(&[0xFF, 0xFF, 0x10, 0x00]);

        let entries = parse_darwin_arp_buffer(&buf);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].ip, "192.168.1.50");
        assert_eq!(entries[0].mac, "A4:39:B3:37:9E:AB");
        assert_eq!(entries[1].ip, "192.168.31.9");
        assert_eq!(entries[1].mac, "50:D2:F5:A9:C8:A3");
    }

    #[test]
    fn darwin_arp_parser_handles_empty_and_short_inputs() {
        assert!(parse_darwin_arp_buffer(&[]).is_empty());
        assert!(parse_darwin_arp_buffer(&[0u8; 40]).is_empty());
    }
}
