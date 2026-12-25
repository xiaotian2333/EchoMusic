import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

const require = createRequire(import.meta.url);
const code = transformSync(
  readFileSync(new URL('../src/main/outputs/xiaomiLanPresence.ts', import.meta.url), 'utf8'),
  { loader: 'ts', format: 'cjs' },
).code;
const mod = { exports: {} };
new Function('require', 'module', 'exports', code)(require, mod, mod.exports);
const { createSpeakerLanDetector, isIpv4OnLocalNets, isPrivateIpv4, normalizeSpeakerMac } =
  mod.exports;

test('normalizeSpeakerMac 归一化分隔符与大小写并拒绝非法 MAC', () => {
  assert.equal(normalizeSpeakerMac('a4:39:b3:37:9e:ab'), 'A439B3379EAB');
  assert.equal(normalizeSpeakerMac('A4-39-B3-37-9E-AB'), 'A439B3379EAB');
  assert.equal(normalizeSpeakerMac('a439b3379eab'), 'A439B3379EAB');
  assert.equal(normalizeSpeakerMac('00:00:00:00:00:00'), '');
  assert.equal(normalizeSpeakerMac('FF:FF:FF:FF:FF:FF'), '');
  assert.equal(normalizeSpeakerMac(''), '');
  assert.equal(normalizeSpeakerMac(undefined), '');
});

test('内网 IP 判定排除多播/公网并严格按子网匹配（防同网段异网误判）', () => {
  const nets = [{ address: '192.168.1.9', netmask: '255.255.255.0', name: 'WLAN' }];
  assert.equal(isPrivateIpv4('224.0.0.22'), false);
  assert.equal(isPrivateIpv4('59.152.39.168'), false);
  assert.equal(isIpv4OnLocalNets('224.0.0.22', nets), false);
  assert.equal(isIpv4OnLocalNets('192.168.1.50', nets), true);
  // 手机热点/小米路由常用 192.168.31.x：不在本机 192.168.1.x 子网内不算当前内网。
  assert.equal(isIpv4OnLocalNets('192.168.31.50', nets), false);
});

test('内网检测：音箱 MAC 命中本机局域网 ARP 才算在内网，优先选 SSDP 有响应的 IP', async () => {
  const speakerMac = 'A4:39:B3:37:9E:AB';
  const arp = [
    { ip: '224.0.0.22', mac: '01:00:5E:00:00:16' },
    { ip: '192.168.1.50', mac: speakerMac },
  ];
  let probeCalls = 0;
  let clock = 1_000_000;
  const detector = createSpeakerLanDetector({
    getArpEntries: () => arp,
    sendSsdpProbe: async () => {
      probeCalls += 1;
      return ['192.168.1.50'];
    },
    getLocalIpv4Nets: () => [{ address: '192.168.1.9', netmask: '255.255.255.0', name: 'WLAN' }],
    now: () => clock,
  });

  const [first, second] = await Promise.all([
    detector({ deviceId: 'spk-1', mac: speakerMac }),
    detector({ deviceId: 'spk-1', mac: speakerMac.toLowerCase() }),
  ]);
  assert.equal(first.onLan, true);
  assert.equal(first.ip, '192.168.1.50');
  assert.equal(second.onLan, true);
  assert.equal(probeCalls, 1, '并发请求应共用同一次探测 flight');

  // TTL 内复用缓存不再发包，过期后重新探测。
  clock += 5_000;
  await detector({ deviceId: 'spk-1', mac: speakerMac });
  assert.equal(probeCalls, 1);
  clock += 6_000;
  await detector({ deviceId: 'spk-1', mac: speakerMac });
  assert.equal(probeCalls, 2);
});

test('内网检测：音箱不在本机子网 ARP、无 MAC 或 ARP 为空时判为不在内网（回退直链）', async () => {
  const speakerMac = 'A4:39:B3:37:9E:AB';
  const nets = [{ address: '192.168.31.9', netmask: '255.255.255.0', name: 'Hotspot' }];
  const run = (arp, mac = speakerMac, ssdp = []) =>
    createSpeakerLanDetector({
      getArpEntries: () => arp,
      sendSsdpProbe: async () => ssdp,
      getLocalIpv4Nets: () => nets,
      cacheTtlMs: 0,
    })({ deviceId: 'spk', mac });

  assert.equal((await run([])).onLan, false);
  assert.equal(
    (await run([{ ip: '192.168.31.20', mac: 'AA:BB:CC:DD:EE:FF' }], speakerMac)).onLan,
    false,
  );
  // 同子网但 MAC 属于别的设备：绝不相误配。
  assert.equal((await run([{ ip: '192.168.31.20', mac: 'AA:BB:CC:DD:EE:FF' }])).onLan, false);

  // 缺少 MAC 时直接返回 false，不发组播探测。
  let probed = false;
  const noMac = createSpeakerLanDetector({
    getArpEntries: () => [{ ip: '192.168.31.20', mac: speakerMac }],
    sendSsdpProbe: async () => {
      probed = true;
      return ['192.168.31.20'];
    },
    getLocalIpv4Nets: () => nets,
  });
  assert.equal((await noMac({ deviceId: 'spk', mac: '' })).onLan, false);
  assert.equal(probed, false);
});
