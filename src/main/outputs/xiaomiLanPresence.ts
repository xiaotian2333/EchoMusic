/**
 * 小米音箱「是否处于当前内网」检测。
 *
 * 判据不依赖设备名称模糊匹配（同名音箱易误判），也不靠云端公网出口 IP 或纯子网猜测
 * （手机热点/家用路由器网段重叠时不可靠）：
 * 1. 云端 device_list 提供音箱物理 `mac`；
 * 2. 本机局域网发送 SSDP M-SEARCH（约 800ms），邻居音箱回包既暴露当前内网 IP，也会刷新 Windows ARP 缓存；
 * 3. 读取本机原生 ARP 表（Windows GetIpNetTable2 / macOS sysctl / Linux /proc/net/arp），
 *    匹配 MAC 且 IP 落在本机物理网卡私网子网内的条目。
 *
 * 未匹配到（异地音箱、未开启局域网响应或旧原生二进制无 ARP 导出）一律按「不在内网」处理，
 * 自动模式据此回退公网直链，保证异地仍能正常出声。
 */
import dgram from 'node:dgram';
import os from 'node:os';

export interface LanArpEntry {
  ip: string;
  mac: string;
}

export interface LocalIpv4Net {
  address: string;
  netmask: string;
  name: string;
}

export interface SpeakerLanStatus {
  onLan: boolean;
  ip: string | null;
  reason: string;
}

export interface SpeakerLanDetectorDeps {
  getArpEntries: () => LanArpEntry[];
  sendSsdpProbe?: (timeoutMs: number) => Promise<string[]>;
  getLocalIpv4Nets?: () => LocalIpv4Net[];
  now?: () => number;
  cacheTtlMs?: number;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

const VIRTUAL_IFACE_PATTERNS =
  /vEthernet|hyper-v|hyperv|vmware|virtualbox|vbox|^loopback|^ws-?l|wsl|docker|virbr|zerotier|tailscale|^tap-|^tun\d|tunnel/i;

const DEFAULT_CACHE_TTL_MS = 10_000;
const DEFAULT_PROBE_TIMEOUT_MS = 800;

export function normalizeSpeakerMac(value?: string | null): string {
  if (!value) return '';
  const hex = value.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  if (hex.length !== 12 || hex === '000000000000' || hex === 'FFFFFFFFFFFF') return '';
  return hex;
}

function ipv4ToInt(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip.trim());
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (parts.some((p) => p < 0 || p > 255)) return null;
  return (((parts[0] << 24) >>> 0) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

export function isPrivateIpv4(ip: string): boolean {
  const value = ipv4ToInt(ip);
  if (value === null) return false;
  const a = (value >>> 24) & 0xff;
  const b = (value >>> 16) & 0xff;
  if (a === 127) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function isIpv4OnLocalNets(ip: string, nets: readonly LocalIpv4Net[]): boolean {
  const target = ipv4ToInt(ip);
  if (target === null || !isPrivateIpv4(ip)) return false;
  for (const net of nets) {
    const addr = ipv4ToInt(net.address);
    const mask = ipv4ToInt(net.netmask || '255.255.255.0');
    if (addr === null || mask === null || mask === 0) continue;
    if ((target & mask) >>> 0 === (addr & mask) >>> 0) return true;
  }
  return false;
}

function defaultLocalIpv4Nets(): LocalIpv4Net[] {
  const nets: LocalIpv4Net[] = [];
  for (const [name, ifaces] of Object.entries(os.networkInterfaces() ?? {})) {
    if (VIRTUAL_IFACE_PATTERNS.test(name)) continue;
    for (const iface of ifaces ?? []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        nets.push({ address: iface.address, netmask: iface.netmask, name });
      }
    }
  }
  return nets;
}

/** 发送一轮局域网 M-SEARCH，收集响应源 IPv4 列表（默认 800ms）。 */
export function sendLanSsdpProbe(timeoutMs = DEFAULT_PROBE_TIMEOUT_MS): Promise<string[]> {
  return new Promise((resolve) => {
    let socket: dgram.Socket | null = null;
    const sources = new Set<string>();
    const finish = () => {
      const out = [...sources];
      try {
        socket?.close();
      } catch {
        // 已关闭时忽略。
      }
      socket = null;
      resolve(out);
    };
    const timer = setTimeout(finish, Math.max(100, timeoutMs));
    timer.unref?.();

    try {
      socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      socket.on('message', (_msg, rinfo) => {
        if (rinfo.address && isPrivateIpv4(rinfo.address)) sources.add(rinfo.address);
      });
      socket.on('error', () => {
        clearTimeout(timer);
        finish();
      });
      socket.bind(0, () => {
        const makePacket = (st: string) =>
          Buffer.from(
            [
              'M-SEARCH * HTTP/1.1',
              'HOST: 239.255.255.250:1900',
              'MAN: "ssdp:discover"',
              'MX: 1',
              `ST: ${st}`,
              '',
              '',
            ].join('\r\n'),
            'utf8',
          );
        for (const st of ['upnp:rootdevice', 'ssdp:all']) {
          const packet = makePacket(st);
          // 发送失败不立刻结束：仍等其他已发组播的响应回来。
          socket?.send(packet, 1900, '239.255.255.250', () => undefined);
        }
      });
    } catch {
      clearTimeout(timer);
      finish();
    }
  });
}

export type SpeakerLanDetector = (speaker: {
  deviceId: string;
  mac?: string | null;
}) => Promise<SpeakerLanStatus>;

export function createSpeakerLanDetector(deps: SpeakerLanDetectorDeps): SpeakerLanDetector {
  const now = deps.now ?? Date.now;
  const cacheTtlMs = deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const log = deps.log ?? (() => {});
  const cache = new Map<string, { at: number; value: SpeakerLanStatus }>();
  const flights = new Map<string, Promise<SpeakerLanStatus>>();
  const sendProbe = deps.sendSsdpProbe ?? sendLanSsdpProbe;
  const getLocalNets = deps.getLocalIpv4Nets ?? defaultLocalIpv4Nets;

  return (speaker) => {
    const key = `${speaker.deviceId}`;
    const cached = cache.get(key);
    if (cached && now() - cached.at < cacheTtlMs) return Promise.resolve(cached.value);
    const running = flights.get(key);
    if (running) return running;

    const flight = (async (): Promise<SpeakerLanStatus> => {
      const targetMac = normalizeSpeakerMac(speaker.mac);
      if (!targetMac) {
        return { onLan: false, ip: null, reason: '云端未提供音箱 MAC，未确认处于当前内网' };
      }
      const localNets = getLocalNets();
      if (localNets.length === 0) {
        return { onLan: false, ip: null, reason: '本机无可用局域网网卡，音箱不在当前内网' };
      }

      let ssdpSources: string[] = [];
      try {
        ssdpSources = await sendProbe(DEFAULT_PROBE_TIMEOUT_MS);
      } catch {
        ssdpSources = [];
      }
      let arpEntries: LanArpEntry[] = [];
      try {
        arpEntries = deps.getArpEntries() ?? [];
      } catch {
        arpEntries = [];
      }
      const sourceSet = new Set(ssdpSources);
      const matches = arpEntries.filter(
        (entry) =>
          normalizeSpeakerMac(entry.mac) === targetMac && isIpv4OnLocalNets(entry.ip, localNets),
      );
      // 优先选本轮 SSDP 有响应的地址（刚刚从该内网 IP 收到真实回包）。
      const chosen = matches.find((entry) => sourceSet.has(entry.ip)) ?? matches[0];
      if (chosen) {
        return {
          onLan: true,
          ip: chosen.ip,
          reason: `本机局域网 ARP 匹配到音箱 MAC（内网 IP ${chosen.ip}${sourceSet.has(chosen.ip) ? '，SSDP 可达' : ''}）`,
        };
      }
      return {
        onLan: false,
        ip: null,
        reason: '本机局域网 ARP 未匹配到音箱 MAC，判定音箱不在当前内网',
      };
    })().then(
      (value) => {
        if (cacheTtlMs > 0 && normalizeSpeakerMac(speaker.mac)) {
          cache.set(key, { at: now(), value });
        }
        log(
          'info',
          `小米音箱内网检测: target=${speaker.deviceId}, onLan=${value.onLan}, ${value.reason}`,
        );
        return value;
      },
      () => ({ onLan: false, ip: null, reason: '内网检测异常，按不在内网处理' }),
    );

    flights.set(key, flight);
    void flight.finally(() => {
      if (flights.get(key) === flight) flights.delete(key);
    });
    return flight;
  };
}
