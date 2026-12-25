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

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
pub fn read_arp_entries() -> Vec<ArpEntry> {
    Vec::new()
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
}
