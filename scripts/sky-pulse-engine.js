'use strict';

/**
 * ============================================================================
 * 台灣天空飛機 × 國際郵輪靠港 × 演唱會散場爆量預警引擎 (Sky & Surge Radar V2)
 * ----------------------------------------------------------------------------
 * 100% 真實公開資料源、零外部 NPM 套件、防 SSRF、Single-Flight 併發去重、6MB OOM 保護：
 * 1. 台灣天空即時飛機雷達：
 *    - Primary:  ADSB.lol 公開 ADS-B 社區雷達（含機型、註冊號、category 旋翼機與 dbFlags 軍機識別）
 *    - Fallback: OpenSky Network 公開航跡 API（地面高度歸零防護）
 *    - 結合 data/foreign-pulse.json 桃機／松機／小港／台中真實機場班表雙向精準配對
 * 2. 台灣國際郵輪靠港預警：
 *    - Primary:  臺灣港務股份有限公司官方郵輪船期預報（含 IPv4 優先 DNS 容錯、重試與前版有效船期保護）
 *    - News:     Google News RSS 台灣郵輪動態（過濾選舉／政治雜訊）
 * 3. 全台演唱會／大巨蛋／小巨蛋／世運／青埔賽事散場爆量預警：
 *    - Source A: 臺北小巨蛋官方展演檔期（動態年份、跨年進位、連日區間展開與萬人場保底配額）
 *    - Source B: 文化部全國藝文 Open Data API（各分類狀態紀錄、23:59 佔位時間防呆、各廳精準席次、驟降前版保留合併）
 *    - Source C: 大巨蛋／高雄世運／桃園青埔／林口體育館獨立分組即時快訊（去重聚類＋防過期舊聞）
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns');
const net = require('net');

const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const SNAPSHOT_FILE = path.join(DATA_DIR, 'sky-pulse.json');
const FOREIGN_SNAPSHOT_FILE = path.join(DATA_DIR, 'foreign-pulse.json');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 TaiwanSkyPulse/2.0';
const TAIWAN_TZ_OFFSET_MS = 8 * 60 * 60 * 1000;
const MAX_FETCH_BYTES = 6 * 1024 * 1024;
const AIRPORT_PROXIMITY_KM = 60;

// ============================================================================
// 一、安全抓取工具（SSRF 公網驗證、IPv4 優先 DNS 快取容錯、6MB 體積上限）
// ============================================================================
const validatedHostCache = new Map();

function decodeIpv4MappedIpv6(s) {
  // 支援 ::ffff:127.0.0.1 與 Node URL 正規化後之 ::ffff:7f00:1
  if (!s.startsWith('::ffff:')) return null;
  const tail = s.slice(7);
  if (net.isIPv4(tail)) return tail;
  const m = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (!m) return null;
  const hi = parseInt(m[1], 16);
  const lo = parseInt(m[2], 16);
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

function isPrivateOrBlockedIp(ip) {
  const s = String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!s) return true;
  if (net.isIPv4(s)) {
    const p = s.split('.').map(Number);
    if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
    if (p[0] >= 224) return true;
    return false;
  }
  if (net.isIPv6(s)) {
    const mapped = decodeIpv4MappedIpv6(s);
    if (mapped) return isPrivateOrBlockedIp(mapped);
    if (s === '::1' || s === '::') return true;
    // 完整封鎖 IPv6 Link-Local (fe80::/10)、Unique Local (fc00::/7)、Multicast (ff00::/8)、NAT64 (64:ff9b::/96)、6to4 (2002::/16) 與展開式迴路/未指定位址
    if (/^(fe[89ab][0-9a-f]:|f[cd][0-9a-f]{2}:|ff[0-9a-f]{2}:|64:ff9b:|2002:|0*:0*:0*:0*:0*:0*:0*:[01]$)/i.test(s)) return true;
    return false;
  }
  return true;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function assertPublicHost(urlStr) {
  let u;
  try { u = new URL(urlStr); } catch (_) { throw new Error('無效網址'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('不支援的通訊協定');
  if (u.username || u.password) throw new Error('拒絕含認證憑證之網址');
  const host = String(u.hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('拒絕存取本機主機');
  }
  if (net.isIP(host)) {
    if (isPrivateOrBlockedIp(host)) throw new Error('拒絕存取私有位址');
    return;
  }

  const now = Date.now();
  const cached = validatedHostCache.get(host);
  if (cached && now < cached.expireAt) return;

  // Dual-Stack 雙檢驗：同時檢查 A 與 AAAA（避免「公網 A + 私有 AAAA」繞過），同時對無 AAAA 的台灣政府 CDN 保持容錯
  let ips = [];
  const tryLookup = async () => {
    const [r4, r6] = await Promise.allSettled([
      dns.promises.resolve4(host),
      dns.promises.resolve6(host)
    ]);
    const list = [];
    if (r4.status === 'fulfilled' && Array.isArray(r4.value)) list.push(...r4.value);
    if (r6.status === 'fulfilled' && Array.isArray(r6.value)) list.push(...r6.value);
    if (list.length) return list;
    const lk4 = await dns.promises.lookup(host, { all: true, family: 4 }).catch(() => []);
    if (lk4.length) return lk4.map((r) => r.address);
    const lkAll = await dns.promises.lookup(host, { all: true }).catch(() => []);
    return lkAll.map((r) => r.address);
  };

  ips = await tryLookup();
  if (!ips.length) {
    await sleep(300);
    ips = await tryLookup();
  }
  if (!ips.length) {
    await sleep(700);
    ips = await tryLookup();
  }
  if (!ips.length) throw new Error(`DNS 解析失敗 (${host})`);
  for (const addr of ips) {
    if (isPrivateOrBlockedIp(addr)) throw new Error('拒絕存取私有位址');
  }
  if (validatedHostCache.size > 120) validatedHostCache.clear();
  validatedHostCache.set(host, { expireAt: now + 60000 });
}

async function readResponseTextWithLimit(res, maxBytes = MAX_FETCH_BYTES) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const txt = await res.text();
    if (Buffer.byteLength(txt, 'utf8') > maxBytes) throw new Error('上游回應體積超過安全上限');
    return txt;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch (_) {}
        throw new Error('上游回應體積超過安全上限');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { reader.releaseLock(); } catch (_) {}
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function safeFetch(url, options = {}) {
  const timeoutMs = Number(options.timeoutMs) || 10000;
  let currentUrl = String(url);
  let reqHeaders = {
    'User-Agent': USER_AGENT,
    'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8',
    ...(options.headers || {})
  };
  let method = options.method || 'GET';

  for (let hop = 0; hop <= 3; hop += 1) {
    await assertPublicHost(currentUrl);
    const prevOrigin = new URL(currentUrl).origin;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(currentUrl, {
        method,
        headers: reqHeaders,
        redirect: 'manual',
        signal: ctrl.signal
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        try { await res.body?.cancel(); } catch (_) {}
        if (!loc) return { ok: false, status: res.status, text: '' };
        const nextUrl = new URL(loc, currentUrl).toString();
        if (new URL(nextUrl).origin !== prevOrigin) {
          // 跨網域轉址清除敏感認證標頭
          const cleaned = {};
          for (const [k, v] of Object.entries(reqHeaders)) {
            if (!/^(authorization|cookie|x-api-key|x-goog-api-key|deepl-auth-key)$/i.test(k)) cleaned[k] = v;
          }
          reqHeaders = cleaned;
        }
        if (res.status === 303) method = 'GET';
        currentUrl = nextUrl;
        continue;
      }
      // 逾時保護涵蓋完整 Header + Body 串流讀取，防止 Slowloris 鎖死 Single-Flight
      const text = await readResponseTextWithLimit(res, MAX_FETCH_BYTES);
      return { ok: res.ok, status: res.status, text };
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error('轉址次數過多');
}

function sha1Short(str, len = 10) {
  return crypto.createHash('sha1').update(String(str || '')).digest('hex').slice(0, len);
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      const cp = parseInt(h, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_, d) => {
      const cp = parseInt(d, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&ldquo;/gi, '「')
    .replace(/&rdquo;/gi, '」')
    .replace(/&mdash;|&ndash;/gi, '—');
}

function stripTags(html) {
  return decodeHtmlEntities(String(html || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function normalizeHttpUrl(rawUrl, fallbackUrl = '') {
  const s = String(rawUrl || '').trim();
  if (/^https?:\/\//i.test(s)) return s;
  if (/^www\.[a-z0-9.-]+\.[a-z]{2,}/i.test(s)) return `https://${s}`;
  return fallbackUrl || '';
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function getTaiwanDateParts(ms = Date.now()) {
  const tw = new Date(ms + TAIWAN_TZ_OFFSET_MS);
  const y = tw.getUTCFullYear();
  const m = String(tw.getUTCMonth() + 1).padStart(2, '0');
  const d = String(tw.getUTCDate()).padStart(2, '0');
  const hh = String(tw.getUTCHours()).padStart(2, '0');
  const mm = String(tw.getUTCMinutes()).padStart(2, '0');
  return {
    year: y,
    month: tw.getUTCMonth() + 1,
    day: tw.getUTCDate(),
    hour: tw.getUTCHours(),
    minute: tw.getUTCMinutes(),
    dateStr: `${y}-${m}-${d}`,
    clockStr: `${hh}:${mm}`,
    weekdayIdx: tw.getUTCDay()
  };
}

function parseTaiwanDateTimeToMs(dateStr, timeStr = '19:30') {
  const dm = String(dateStr || '').match(/(\d{4})[\/.-](\d{1,2})[\/.-](\d{1,2})/);
  if (!dm) return null;
  const tm = String(timeStr || '19:30').match(/(\d{1,2}):(\d{2})/);
  const hh = tm ? Number(tm[1]) : 19;
  const mm = tm ? Number(tm[2]) : 30;
  const utcMs = Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]), hh, mm, 0) - TAIWAN_TZ_OFFSET_MS;
  return Number.isFinite(utcMs) ? utcMs : null;
}

function taiwanCalendarDayDiff(targetDateStr, nowMs) {
  const todayStr = getTaiwanDateParts(nowMs).dateStr;
  const t1 = parseTaiwanDateTimeToMs(targetDateStr, '00:00');
  const t0 = parseTaiwanDateTimeToMs(todayStr, '00:00');
  if (!Number.isFinite(t1) || !Number.isFinite(t0)) return 0;
  return Math.round((t1 - t0) / 86400000);
}

// ============================================================================
// 二、台灣航空、11 座機場、7 座商港、郵輪規格與 12 大爆量場館（全面實地核實版）
// ============================================================================

const TAIWAN_AIRPORTS = [
  { code: 'TPE', name: '桃園國際機場（青埔旁）', shortName: '桃園 TPE', lat: 25.0777, lon: 121.2328, region: 'north', camKeywords: ['桃園', '青埔', '機場', '大園', '國道二號'] },
  { code: 'TSA', name: '台北松山機場', shortName: '松山 TSA', lat: 25.0694, lon: 121.5525, region: 'north', camKeywords: ['台北', '大直', '內湖', '松山', '象山'] },
  { code: 'KHH', name: '高雄小港國際機場', shortName: '高雄 KHH', lat: 22.5771, lon: 120.3500, region: 'south', camKeywords: ['高雄', '小港', '愛河', '壽山', '旗津'] },
  { code: 'RMQ', name: '台中國際機場（清泉崗）', shortName: '台中 RMQ', lat: 24.2647, lon: 120.6210, region: 'central', camKeywords: ['台中', '高美', '沙鹿', '望高寮'] },
  { code: 'HUN', name: '花蓮機場', shortName: '花蓮 HUN', lat: 24.0231, lon: 121.6178, region: 'east', camKeywords: ['花蓮', '七星潭'] },
  { code: 'MZG', name: '澎湖馬公機場', shortName: '澎湖 MZG', lat: 23.5687, lon: 119.6283, region: 'islands', camKeywords: ['澎湖', '馬公', '山水'] },
  { code: 'TNN', name: '台南機場', shortName: '台南 TNN', lat: 22.9504, lon: 120.2058, region: 'south', camKeywords: ['台南', '安平'] },
  { code: 'TTT', name: '台東豐年機場', shortName: '台東 TTT', lat: 22.7550, lon: 121.1017, region: 'east', camKeywords: ['台東', '多良', '三仙台'] },
  { code: 'KNH', name: '金門尚義機場', shortName: '金門 KNH', lat: 24.4279, lon: 118.3592, region: 'islands', camKeywords: ['金門', '澎湖', '離島'] },
  { code: 'LZN', name: '馬祖南竿機場', shortName: '馬祖 LZN', lat: 26.1598, lon: 119.9583, region: 'islands', camKeywords: ['馬祖', '基隆', '離島'] },
  { code: 'MFK', name: '馬祖北竿機場', shortName: '北竿 MFK', lat: 26.2242, lon: 120.0028, region: 'islands', camKeywords: ['馬祖', '基隆', '離島'] }
];

// ICAO 3碼（含 2 碼德安 DA）呼號 → 航空公司名稱、國旗與 IATA 2碼（補齊德安、普萊米婭、星悅、天馬、首爾、越竹、越旅、捷星亞洲、菲航快運、嘉魯達、英航、郵政貨機等）
const ICAO_AIRLINE_MAP = {
  EVA: { iata: 'BR', name: '長榮航空', flag: '🇹🇼', isTaiwan: true },
  CAL: { iata: 'CI', name: '中華航空', flag: '🇹🇼', isTaiwan: true },
  SJX: { iata: 'JX', name: '星宇航空', flag: '🇹🇼', isTaiwan: true },
  TTW: { iata: 'IT', name: '台灣虎航', flag: '🇹🇼', isTaiwan: true },
  MDA: { iata: 'AE', name: '華信航空', flag: '🇹🇼', isTaiwan: true },
  UIA: { iata: 'B7', name: '立榮航空', flag: '🇹🇼', isTaiwan: true },
  DAC: { iata: 'DA', name: '德安航空', flag: '🇹🇼', isTaiwan: true },
  DA:  { iata: 'DA', name: '德安航空', flag: '🇹🇼', isTaiwan: true },
  GRA: { iata: '', name: '凌天航空（台灣直升機）', flag: '🚁', isTaiwan: true, isHeli: true },
  ANA: { iata: 'NH', name: '全日空 ANA', flag: '🇯🇵' },
  JAL: { iata: 'JL', name: '日本航空 JAL', flag: '🇯🇵' },
  JTA: { iata: 'NU', name: '日本越洋航空', flag: '🇯🇵' },
  APJ: { iata: 'MM', name: '樂桃航空', flag: '🇯🇵' },
  JJP: { iata: 'GK', name: '捷星日本', flag: '🇯🇵' },
  AJX: { iata: 'NQ', name: 'AirJapan', flag: '🇯🇵' },
  TZP: { iata: 'ZG', name: 'ZIPAIR Tokyo', flag: '🇯🇵' },
  SFJ: { iata: '7G', name: '星悅航空', flag: '🇯🇵' },
  SKY: { iata: 'BC', name: '天馬航空', flag: '🇯🇵' },
  KAL: { iata: 'KE', name: '大韓航空', flag: '🇰🇷' },
  AAR: { iata: 'OZ', name: '韓亞航空', flag: '🇰🇷' },
  JJA: { iata: '7C', name: '濟州航空', flag: '🇰🇷' },
  JNA: { iata: 'LJ', name: '真航空', flag: '🇰🇷' },
  TWB: { iata: 'TW', name: '德威航空', flag: '🇰🇷' },
  ABL: { iata: 'BX', name: '釜山航空', flag: '🇰🇷' },
  ESR: { iata: 'ZE', name: '易斯達航空', flag: '🇰🇷' },
  EOK: { iata: 'RF', name: '可依航空', flag: '🇰🇷' },
  APZ: { iata: 'YP', name: '普萊米婭航空 Air Premia', flag: '🇰🇷' },
  ASV: { iata: 'RS', name: '首爾航空', flag: '🇰🇷' },
  CPA: { iata: 'CX', name: '國泰航空', flag: '🇭🇰' },
  HKE: { iata: 'UO', name: '香港快運', flag: '🇭🇰' },
  CRK: { iata: 'HX', name: '香港航空', flag: '🇭🇰' },
  HGB: { iata: 'HB', name: '大灣區航空', flag: '🇭🇰' },
  AMU: { iata: 'NX', name: '澳門航空', flag: '🇲🇴' },
  SIA: { iata: 'SQ', name: '新加坡航空', flag: '🇸🇬' },
  TGW: { iata: 'TR', name: '酷航 Scoot', flag: '🇸🇬' },
  JSA: { iata: '3K', name: '捷星亞洲', flag: '🇸🇬' },
  MAS: { iata: 'MH', name: '馬來西亞航空', flag: '🇲🇾' },
  AXM: { iata: 'AK', name: '亞洲航空 AirAsia', flag: '🇲🇾' },
  XAX: { iata: 'D7', name: '亞航長途', flag: '🇲🇾' },
  MXD: { iata: 'OD', name: '峇迪航空', flag: '🇲🇾' },
  THA: { iata: 'TG', name: '泰國國際航空', flag: '🇹🇭' },
  AIQ: { iata: 'FD', name: '泰國亞洲航空', flag: '🇹🇭' },
  TAX: { iata: 'XJ', name: '泰亞航長途', flag: '🇹🇭' },
  TVJ: { iata: 'VZ', name: '泰越捷航空', flag: '🇹🇭' },
  TLM: { iata: 'SL', name: '泰國獅子航空', flag: '🇹🇭' },
  BKP: { iata: 'PG', name: '曼谷航空', flag: '🇹🇭' },
  NOK: { iata: 'DD', name: '酷鳥航空', flag: '🇹🇭' },
  HVN: { iata: 'VN', name: '越南航空', flag: '🇻🇳' },
  VJC: { iata: 'VJ', name: '越捷航空', flag: '🇻🇳' },
  BAV: { iata: 'QH', name: '越竹航空', flag: '🇻🇳' },
  VAG: { iata: 'VU', name: '越旅航空', flag: '🇻🇳' },
  PAL: { iata: 'PR', name: '菲律賓航空', flag: '🇵🇭' },
  CEB: { iata: '5J', name: '宿霧太平洋航空', flag: '🇵🇭' },
  APG: { iata: 'Z2', name: '菲亞航', flag: '🇵🇭' },
  GAP: { iata: '2P', name: '菲航快運', flag: '🇵🇭' },
  RBA: { iata: 'BI', name: '汶萊皇家航空', flag: '🇧🇳' },
  GIA: { iata: 'GA', name: '嘉魯達印尼航空', flag: '🇮🇩' },
  UAL: { iata: 'UA', name: '聯合航空', flag: '🇺🇸' },
  DAL: { iata: 'DL', name: '達美航空', flag: '🇺🇸' },
  AAL: { iata: 'AA', name: '美國航空', flag: '🇺🇸' },
  ACA: { iata: 'AC', name: '加拿大航空', flag: '🇨🇦' },
  KLM: { iata: 'KL', name: '荷蘭皇家航空', flag: '🇳🇱' },
  AFR: { iata: 'AF', name: '法國航空', flag: '🇫🇷' },
  DLH: { iata: 'LH', name: '漢莎航空', flag: '🇩🇪' },
  BAW: { iata: 'BA', name: '英國航空', flag: '🇬🇧' },
  UAE: { iata: 'EK', name: '阿聯酋航空', flag: '🇦🇪' },
  ETD: { iata: 'EY', name: '阿提哈德航空', flag: '🇦🇪' },
  QTR: { iata: 'QR', name: '卡達航空', flag: '🇶🇦' },
  THY: { iata: 'TK', name: '土耳其航空', flag: '🇹🇷' },
  ANZ: { iata: 'NZ', name: '紐西蘭航空', flag: '🇳🇿' },
  QFA: { iata: 'QF', name: '澳洲航空', flag: '🇦🇺' },
  VJT: { iata: '', name: '維思達公務機 VistaJet', flag: '🛩️' },
  CCA: { iata: 'CA', name: '中國國際航空', flag: '🇨🇳' },
  CES: { iata: 'MU', name: '中國東方航空', flag: '🇨🇳' },
  CSN: { iata: 'CZ', name: '中國南方航空', flag: '🇨🇳' },
  CXA: { iata: 'MF', name: '廈門航空', flag: '🇨🇳' },
  CSZ: { iata: 'ZH', name: '深圳航空', flag: '🇨🇳' },
  CQH: { iata: '9C', name: '春秋航空', flag: '🇨🇳' },
  DKH: { iata: 'HO', name: '吉祥航空', flag: '🇨🇳' },
  CSH: { iata: 'FM', name: '上海航空', flag: '🇨🇳' },
  CHH: { iata: 'HU', name: '海南航空', flag: '🇨🇳' },
  CSC: { iata: '3U', name: '四川航空', flag: '🇨🇳' },
  CDG: { iata: 'SC', name: '山東航空', flag: '🇨🇳' },
  FDX: { iata: 'FX', name: '聯邦快遞貨機', flag: '📦', isCargo: true },
  UPS: { iata: '5X', name: 'UPS 優比速貨機', flag: '📦', isCargo: true },
  GTI: { iata: '5Y', name: '亞特拉斯貨機', flag: '📦', isCargo: true },
  PAC: { iata: 'PO', name: '博立貨運航空', flag: '📦', isCargo: true },
  CLX: { iata: 'CV', name: '盧森堡貨運航空', flag: '📦', isCargo: true },
  NCR: { iata: 'N8', name: '國家航空貨機', flag: '📦', isCargo: true },
  CKS: { iata: 'K4', name: '卡利塔貨機', flag: '📦', isCargo: true },
  AHK: { iata: 'LD', name: '香港華民貨機', flag: '📦', isCargo: true },
  HKC: { iata: 'RH', name: '香港貨運航空', flag: '📦', isCargo: true },
  NCA: { iata: 'KZ', name: '日本貨物航空', flag: '📦', isCargo: true },
  BOX: { iata: '3S', name: '德國邏輯貨機', flag: '📦', isCargo: true },
  CSS: { iata: 'O3', name: '順豐航空貨機', flag: '📦', isCargo: true },
  SQC: { iata: 'SQ', name: '新加坡航空貨機', flag: '📦', isCargo: true },
  CKK: { iata: 'CK', name: '中國貨運航空', flag: '📦', isCargo: true },
  CAO: { iata: 'CA', name: '中國國際貨運', flag: '📦', isCargo: true },
  CYZ: { iata: 'CF', name: '中國郵政航空貨機', flag: '📦', isCargo: true },
  GEC: { iata: 'LH', name: '漢莎貨運航空', flag: '📦', isCargo: true }
};

const CARGO_AIRCRAFT_TYPES = new Set(['B748', 'B744', 'B74F', 'B77L', 'B77F', 'B76F', 'MD11', 'A306', 'A33F']);
const HELI_AIRCRAFT_TYPES = new Set(['B407', 'B412', 'B212', 'B206', 'AS65', 'AS50', 'UH60', 'H60', 'AW139', 'A139', 'S76', 'S70', 'EC35', 'EC45', 'EC55', 'BK17', 'R44', 'R66', 'H145', 'H135']);
// 松山機場（TSA）受跑道長度限制無法起降之重型廣體／超大型機型
const WIDEBODY_NO_TSA_TYPES = new Set(['A359', 'A35K', 'B77W', 'B773', 'B77L', 'B77F', 'B78X', 'B789', 'A388', 'B744', 'B748', 'B74F']);

const AIRCRAFT_TYPE_MAP = {
  A359: 'Airbus A350-900 廣體客機',
  A35K: 'Airbus A350-1000 旗艦廣體機',
  A339: 'Airbus A330-900neo 廣體客機',
  A333: 'Airbus A330-300 廣體客機',
  A332: 'Airbus A330-200 廣體客機',
  A388: 'Airbus A380-800 雙層巨無霸客機',
  A21N: 'Airbus A321neo 窄體客機',
  A321: 'Airbus A321 客機',
  A20N: 'Airbus A320neo 客機',
  A320: 'Airbus A320 客機',
  A319: 'Airbus A319 客機',
  B77W: 'Boeing 777-300ER 旗艦廣體機',
  B773: 'Boeing 777-300 廣體客機',
  B77L: 'Boeing 777F 遠程貨機',
  B772: 'Boeing 777-200 廣體客機',
  B78X: 'Boeing 787-10 夢幻客機',
  B789: 'Boeing 787-9 夢幻客機',
  B788: 'Boeing 787-8 夢幻客機',
  B748: 'Boeing 747-8F 珍寶貨機',
  B744: 'Boeing 747-400F 珍寶貨機',
  B763: 'Boeing 767-300',
  B738: 'Boeing 737-800 客機',
  B38M: 'Boeing 737 MAX 8 客機',
  B39M: 'Boeing 737 MAX 9 客機',
  AT76: 'ATR 72-600 區域螺旋槳客機',
  DHC6: 'DHC-6 雙水獺離島螺旋槳客機',
  E190: 'Embraer E190 區域客機',
  BE40: 'Beechjet 400 商務噴射機',
  B350: 'Beechcraft King Air 350 航遙測／公務機',
  GL7T: 'Bombardier Global 7500 頂級商務機',
  G650: 'Gulfstream G650 遠程商務機',
  GLF6: 'Gulfstream G650ER 遠程商務機',
  C56X: 'Cessna Citation Excel 商務噴射機',
  FA7X: 'Dassault Falcon 7X 商務噴射機',
  B407: 'Bell 407 旋翼直升機',
  A139: 'Leonardo AW139 搜救／商務直升機',
  UH60: 'UH-60 黑鷹直升機'
};

// 台灣七大郵輪商港（經緯度與客運路線全面實地勘誤版）
const TAIWAN_CRUISE_PORTS = {
  keelung: {
    id: 'keelung',
    name: '基隆港',
    enName: 'Port of Keelung',
    city: '基隆市',
    region: 'north',
    lat: 25.1345,
    lon: 121.7418,
    berths: '東岸旅客中心（東02–04）／西岸旅客中心（西02–04）',
    transitNote: '出碼頭步行 5–8 分即達台鐵基隆站、國光客運 1813（直達臺北車站）與大都會客運 2088（直達市府轉運站）；大型郵輪靠泊日國道 1 號大華系統與中正路易壅塞',
    spilloverSpots: ['基隆廟口夜市', '九份老街', '十分放天燈', '台北 101', '故宮博物院', '西門町'],
    camKeywords: ['基隆', '九份', '八斗子', '和平島', '潮境'],
    officialUrl: 'https://cruise.twport.com.tw/Articles.aspx?a=2591&l=1'
  },
  kaohsiung: {
    id: 'kaohsiung',
    name: '高雄港',
    enName: 'Port of Kaohsiung',
    city: '高雄市',
    region: 'south',
    lat: 22.6105,
    lon: 120.2925,
    berths: '高雄港旅運中心（19–20 號碼頭）／蓬萊商港區（9 號碼頭）',
    transitNote: '碼頭直結高雄輕軌 C9 旅運中心站，轉乘高捷紅線三多商圈或左營高鐵站快速便利；靠港日愛河灣與駁二遊覽車車潮大增',
    spilloverSpots: ['駁二藝術特區', '旗津海岸', '蓮池潭龍虎塔', '愛河灣高流', '六合／瑞豐夜市', '佛光山'],
    camKeywords: ['高雄', '愛河', '壽山', '旗津', '駁二'],
    officialUrl: 'https://cruise.twport.com.tw/Articles.aspx?a=2594&l=1'
  },
  hualien: {
    id: 'hualien',
    name: '花蓮港',
    enName: 'Port of Hualien',
    city: '花蓮縣',
    region: 'east',
    lat: 23.9876,
    lon: 121.6248,
    berths: '花蓮港 14／23 號旅客碼頭',
    transitNote: '碼頭距花蓮市區與東大門夜市約 10 分車程，岸上觀光遊覽車集中往七星潭、花東縱谷與鯉魚潭',
    spilloverSpots: ['七星潭風景區', '東大門夜市', '松園別館', '慶修院', '鯉魚潭'],
    camKeywords: ['花蓮', '七星潭', '東大門'],
    officialUrl: 'https://cruise.twport.com.tw/Articles.aspx?a=2595&l=1'
  },
  penghu: {
    id: 'penghu',
    name: '澎湖港',
    enName: 'Port of Penghu (Magong)',
    city: '澎湖縣',
    region: 'islands',
    lat: 23.5625,
    lon: 119.5665,
    berths: '馬公港 1 號郵輪碼頭（大型船採接駁小艇上岸）',
    transitNote: '下船即進馬公市區中正路商圈，靠泊日跨海大橋與奎壁山遊覽車與機車租借爆量',
    spilloverSpots: ['馬公中央老街', '跨海大橋', '二崁聚落', '奎壁山摩西分海', '山水沙灘'],
    camKeywords: ['澎湖', '馬公', '山水'],
    officialUrl: 'https://cruise.twport.com.tw/Articles.aspx?a=2596&l=1'
  },
  taichung: {
    id: 'taichung',
    name: '臺中港',
    enName: 'Port of Taichung',
    city: '台中市',
    region: 'central',
    lat: 24.2625,
    lon: 120.5175,
    berths: '臺中港旅客服務中心（19A 碼頭）／大型郵輪 8A、9 號碼頭',
    transitNote: '鄰近三井 Outlet 台中港與高美濕地，進市區逢甲／日月潭需搭接駁車或遊覽車約 45–90 分',
    spilloverSpots: ['高美濕地', '台中港三井 Outlet', '宮原眼科', '逢甲夜市', '日月潭'],
    camKeywords: ['台中', '高美', '日月潭'],
    officialUrl: 'https://cruise.twport.com.tw/Articles.aspx?a=2592&l=1'
  },
  anping: {
    id: 'anping',
    name: '安平港',
    enName: 'Port of Anping',
    city: '台南市',
    region: 'south',
    lat: 22.9692,
    lon: 120.1650,
    berths: '安平港旅客服務中心（南區新港路）',
    transitNote: '主打中小型精品探索郵輪，下船 10 分直達安平古堡與中西區古蹟美食圈',
    spilloverSpots: ['安平古堡', '安平老街', '赤崁樓', '神農街', '國華街美食'],
    camKeywords: ['台南', '安平'],
    officialUrl: 'https://cruise.twport.com.tw/Articles.aspx?a=2593&l=1'
  },
  suao: {
    id: 'suao',
    name: '蘇澳港',
    enName: 'Port of Suao',
    city: '宜蘭縣',
    region: 'east',
    lat: 24.5961,
    lon: 121.8733,
    berths: '蘇澳港旅運中心（11 號碼頭）',
    transitNote: '距南方澳漁港與蘇澳冷泉步行可達，靠泊日遊覽車往宜蘭傳藝中心與礁溪溫泉集中',
    spilloverSpots: ['南方澳漁港', '蘇澳冷泉', '宜蘭傳統藝術中心', '羅東夜市', '礁溪溫泉'],
    camKeywords: ['宜蘭', '蘇澳', '南方澳', '頭城'],
    officialUrl: 'https://cruise.twport.com.tw/Articles.aspx?a=3914&l=1'
  }
};

// 真實來台國際郵輪噸位與官方載客規模表（依船公司公告雙人標準／滿載載客口徑細分船型）
const CRUISE_SHIP_SPECS = [
  { re: /MSC\s*BELLISSIMA|地中海榮耀|榮耀號/i, tonnage: 171598, capacity: 5655, tier: 'mega', originHint: '台／日／韓／港澳主力母港巨輪', highlight: '亞洲最大級 17.2 萬噸巨輪，靠港日基隆西岸碼頭與九份人潮爆表' },
  { re: /SPECTRUM\s+OF\s+THE\s+SEAS|海洋光譜/i, tonnage: 169379, capacity: 5622, tier: 'mega', originHint: '港澳／新加坡／歐美旅客為主', highlight: '皇家加勒比超量子級 16.9 萬噸巨輪，單航次湧入逾 5 千名國際客' },
  { re: /OVATION\s+OF\s+THE\s+SEAS|海洋贊禮/i, tonnage: 168666, capacity: 4905, tier: 'mega', originHint: '澳紐／歐美／新加坡國際客', highlight: '16.8 萬噸量子級郵輪，下船專車大量集中台北 101 與九份' },
  { re: /COSTA\s*SERENA|歌詩達莎倫娜|莎倫娜號/i, tonnage: 114147, capacity: 3780, tier: 'mega', originHint: '台灣母港＋韓日航線客群', highlight: '11.4 萬噸義式主題郵輪，母港登離船時段基隆站與國道 1 號極易壅塞' },
  { re: /DISCOVERY\s+PRINCESS|尋夢公主|MAJESTIC\s+PRINCESS|盛世公主/i, tonnage: 145000, capacity: 3660, tier: 'mega', originHint: '歐美／日澳掛靠國際客', highlight: '14.5 萬噸旗艦公主遊輪，單日帶來逾 3,600 名高消費外籍旅客' },
  { re: /DIAMOND\s+PRINCESS|鑽石公主/i, tonnage: 115875, capacity: 2706, tier: 'large', originHint: '日本／歐美／澳紐掛靠國際客', highlight: '11.6 萬噸日製經典郵輪，掛靠日 07:00–18:00 大量外籍團客湧入九份、故宮與 101' },
  { re: /NORWEGIAN\s+JADE|挪威翡翠/i, tonnage: 93558, capacity: 2402, tier: 'large', originHint: '歐美／日本／亞太國際客', highlight: '9.4 萬噸寶石級大型郵輪（標準雙人 2,402 人、滿載近 3,500 人），基隆／高雄靠泊日接駁車隊密集' },
  { re: /CELEBRITY\s+SOLSTICE|名人極致/i, tonnage: 121878, capacity: 2852, tier: 'large', originHint: '歐美／澳紐高消費國際客', highlight: '12.2 萬噸精緻大型郵輪，停靠當日大批歐美團客湧入市區與故宮' },
  { re: /CELEBRITY\s+MILLENNIUM|名人千禧/i, tonnage: 91000, capacity: 2218, tier: 'large', originHint: '歐美／澳紐高消費國際客', highlight: '9.1 萬噸千禧級精緻郵輪，常安排停靠基隆或高雄進行整日市區岸上觀光' },
  { re: /QUEEN\s+MARY\s*2|瑪麗皇后/i, tonnage: 149215, capacity: 2695, tier: 'large', originHint: '英國／歐美／日本頂級國際客', highlight: '14.9 萬噸跨洋郵輪傳奇旗艦，靠港往往吸引大批攝影迷與郵輪迷到港邊朝聖' },
  { re: /QUEEN\s+ELIZABETH|伊麗莎白女王/i, tonnage: 90900, capacity: 2081, tier: 'large', originHint: '英國／歐美／日本頂級國際客', highlight: '冠達郵輪英倫經典旗艦，靠港常吸引大批攝影迷到港邊拍攝' },
  { re: /NORWEGIAN\s+SPIRIT|挪威奮進|NORWEGIAN\s+SUN|挪威太陽/i, tonnage: 76000, capacity: 2018, tier: 'medium', originHint: '歐美／台灣母港與掛靠旅客', highlight: '7.6 萬噸自由閒逸風格郵輪，靠泊當日基隆港與雙北景點接駁巴士密集' },
  { re: /STAR\s+VOYAGER|領航星號/i, tonnage: 77441, capacity: 1944, tier: 'medium', originHint: '台灣／香港／東南亞華語及外籍客', highlight: '7.7 萬噸麗星旗艦郵輪，靠離泊當日港區旅客中心與聯外道路車流大增' },
  { re: /STAR\s+NAVIGATOR|探索星號|RESORTS\s+WORLD\s+ONE|名勝世界壹號/i, tonnage: 75338, capacity: 1856, tier: 'medium', originHint: '台灣／香港／東南亞華語及外籍客', highlight: '7.5 萬噸麗星經典航線（基隆／高雄⇄沖繩石垣／與那國／香港），週五與週日靠離頻繁' },
  { re: /WESTERDAM|威士特丹|NOORDAM|諾丹|ZUIDERDAM/i, tonnage: 82500, capacity: 1964, tier: 'medium', originHint: '荷美航運歐美熟齡高端客', highlight: '8.2 萬噸歐美高端客群，特別偏好故宮、大稻埕、茶藝與台灣深度文化半日遊' },
  { re: /ASUKA|飛鳥/i, tonnage: 50142, capacity: 872, tier: 'boutique', originHint: '日本頂級客群為主', highlight: '5 萬噸日本頂級郵輪，旅客偏好永康街、九份、大稻埕與老字號台菜' },
  { re: /MITSUI\s+OCEAN\s+FUJI|三井海洋富士/i, tonnage: 32477, capacity: 458, tier: 'boutique', originHint: '日本高端精品客群', highlight: '3.2 萬噸全套房日式精品郵輪，旅客以高消費自由行與精緻包車為主' },
  { re: /NIPPON\s+MARU|日本丸/i, tonnage: 22472, capacity: 524, tier: 'boutique', originHint: '日本美食主題客群', highlight: '2.2 萬噸日本美食郵輪，靠泊常深入在地老街與特色台菜餐廳' },
  { re: /VIKING|維京/i, tonnage: 47800, capacity: 930, tier: 'boutique', originHint: '歐美熟齡高端文化客', highlight: '4.7 萬噸北歐極簡高端郵輪，偏好故宮、古蹟與台灣茶文化深度導覽' },
  { re: /REGATTA|大洋|SEABOURN|銀海|SILVER|SEVEN\s+SEAS|麗晶/i, tonnage: 32000, capacity: 600, tier: 'boutique', originHint: '歐美頂級奢華客群', highlight: '超奢華小型探索郵輪，客群消費力極強，多採專屬小包車深度遊覽' }
];

// 全台 12 大演唱會／賽事／展覽爆量場館（座標、官網與繞道事實全面實地勘誤版）
const MAJOR_VENUES = [
  {
    id: 'taipei-dome',
    name: '臺北大巨蛋',
    enName: 'Taipei Dome',
    city: '台北市',
    region: 'north',
    lat: 25.0422,
    lon: 121.5600,
    capacity: 40000,
    surgeTier: 'extreme',
    surgeLabel: '🔴 4 萬人核彈級散場',
    primaryStation: '捷運國父紀念館站（板南線 5 號出口）',
    affectedLines: ['北捷板南線（藍線）', '忠孝東路四段公車走廊', '光復南路／市民大道'],
    congestedRoads: '忠孝東路四段、光復南路、逸仙路、市民大道五段（散場後 45–75 分鐘極度壅塞）',
    bypassTip: '散場勿全擠國父紀念館站 5 號出口！往東步行 8 分至「市政府站」或往西走 10 分至「忠孝敦化站」上車，常可省下 20–35 分鐘排隊時間；搭計程車建議走至市民大道或仁愛路攔車。',
    typicalStart: '19:00',
    typicalDurationMin: 165,
    keywords: ['台北大巨蛋', '臺北大巨蛋', '大巨蛋', 'taipei dome'],
    camKeywords: ['台北101', '信義', '國父紀念館', '忠孝', '市府', '台北'],
    officialUrl: 'https://www.farglorydome.com.tw/'
  },
  {
    id: 'kaohsiung-national-stadium',
    name: '高雄國家體育場（世運主場館）',
    enName: 'Kaohsiung National Stadium',
    city: '高雄市',
    region: 'south',
    lat: 22.7028,
    lon: 120.2952,
    capacity: 55000,
    surgeTier: 'extreme',
    surgeLabel: '🔴 5.5 萬人全台最大級散場',
    primaryStation: '高捷 R17 世運站（紅線 1 號出口）',
    affectedLines: ['高捷紅線（加開區間加班車）', '高鐵左營站末班北上車次', '世運大道免費接駁專車'],
    congestedRoads: '世運大道（管制封閉）、軍校路、左楠路、翠華路往高鐵左營方向',
    bypassTip: '高捷世運站散場會啟動分流引導（約需 60–90 分鐘全數疏散）；若要趕搭高鐵左營站北上末班車，務必於安可尾聲提前移動，或搭乘官方「高鐵左營線」接駁專車。',
    typicalStart: '18:30',
    typicalDurationMin: 165,
    keywords: ['高雄國家體育場', '高雄世運', '世運主場館', 'kaohsiung national stadium'],
    camKeywords: ['高雄', '左營', '蓮池潭', '愛河', '壽山'],
    officialUrl: 'https://sports.kcg.gov.tw/ArenaIntroduction/NationalStadium'
  },
  {
    id: 'taipei-arena',
    name: '臺北小巨蛋',
    enName: 'Taipei Arena',
    city: '台北市',
    region: 'north',
    lat: 25.0512,
    lon: 121.5500,
    capacity: 15000,
    surgeTier: 'high',
    surgeLabel: '🟠 1.5 萬人黃金商圈散場',
    primaryStation: '捷運台北小巨蛋站（松山新店線 2 號出口）',
    affectedLines: ['北捷松山新店線（綠線）', '南京東路公車專用道', '敦化北路'],
    congestedRoads: '南京東路四段、敦化北路、北寧路（21:45–22:45 散場人潮集中）',
    bypassTip: '綠線 2 號出口進站尖峰約 15–25 分；若往板南／文湖方向，步行 9 分至「南京復興站」轉乘反而更快，周邊微風南京與遼寧夜市宵夜人潮亦會瞬間湧入。',
    typicalStart: '19:30',
    typicalDurationMin: 150,
    keywords: ['台北小巨蛋', '臺北小巨蛋', '小巨蛋', 'taipei arena'],
    camKeywords: ['台北', '南京', '敦化', '松山', '象山'],
    officialUrl: 'https://www.arena.taipei/News_Photo.aspx?n=2E1489AFE4B1BEA1&sms=F9A95D3F5A5C2C68'
  },
  {
    id: 'taoyuan-qingpu-hub',
    name: '桃園青埔場館群（樂天棒球場／桃園會展中心）',
    enName: 'Rakuten Taoyuan Stadium & Messe Taoyuan (A19)',
    city: '桃園市',
    region: 'north',
    lat: 25.0005,
    lon: 121.2008,
    capacity: 20000,
    surgeTier: 'high',
    surgeLabel: '🟠 2 萬人青埔機捷 A19 爆量',
    primaryStation: '桃園機捷 A19 桃園體育園區站（緊鄰雙埔生活圈！）',
    affectedLines: ['桃園機場捷運（A19 往 A18 高鐵／A1 台北方向）', '高鐵桃園站北上／南下末班車', '高鐵南路二段／領航北路'],
    congestedRoads: '高鐵南路二段、領航北路一段、文康路、中正東路往大竹交流道（散場車流常回堵 30–50 分）',
    bypassTip: '【青埔在地秘訣】散場時 A19 站月台極易大排長龍！若往台北或板橋，可沿「高鐵南路二段」騎 YouBike 約 8–10 分（步行約 20–25 分）直達「A18 高鐵桃園站」搶搭高鐵，或往中壢市區避開大竹交流道塞車。',
    typicalStart: '18:35',
    typicalDurationMin: 190,
    keywords: ['樂天桃園棒球場', '桃園棒球場', '桃園國際棒球場', '桃園會展中心', '桃園陽光劇場', '青埔棒球場', '青埔演唱會', '機捷a19', '桃園a19'],
    camKeywords: ['青埔', '桃園', '高鐵桃園', '中壢', '大園'],
    officialUrl: 'https://www.messetaoyuan.com.tw/'
  },
  {
    id: 'kaohsiung-arena',
    name: '高雄巨蛋（K-Arena）',
    enName: 'Kaohsiung Arena',
    city: '高雄市',
    region: 'south',
    lat: 22.6692,
    lon: 120.3019,
    capacity: 15000,
    surgeTier: 'high',
    surgeLabel: '🟠 1.5 萬人北高雄商圈爆量',
    primaryStation: '高捷 R14 巨蛋站（紅線 5 號出口）',
    affectedLines: ['高捷紅線（往左營高鐵／市區）', '漢神巨蛋停車場出場車潮'],
    congestedRoads: '博愛二路、新莊仔路、裕誠路（緊鄰瑞豐夜市，週末散場車流與夜市人潮雙重疊加）',
    bypassTip: '往左營高鐵僅 2 站（約 4 分），但 5 號出口進站需排隊 15–20 分；散場後瑞豐夜市步行 5 分即達，餐飲攤位排隊時間會倍增。',
    typicalStart: '19:30',
    typicalDurationMin: 150,
    keywords: ['高雄巨蛋', 'k-arena', '漢神巨蛋體育館'],
    camKeywords: ['高雄', '巨蛋', '愛河', '壽山'],
    officialUrl: 'https://www.kaoarena.com.tw/'
  },
  {
    id: 'linkou-arena',
    name: '林口體育館（國立體大綜合體育館）',
    enName: 'NTSU Arena (Linkou)',
    city: '桃園市',
    region: 'north',
    lat: 25.0349,
    lon: 121.3837,
    capacity: 15000,
    surgeTier: 'high',
    surgeLabel: '🟠 1.5 萬人機捷 A7 單線瓶頸',
    primaryStation: '桃園機捷 A7 體育大學站',
    affectedLines: ['桃園機場捷運普通車（單一軌道出口壓力極大！）', '文化一路公車走廊'],
    congestedRoads: '文化一路、青山路、國道 1 號林口交流道（散場後極易全面回堵）',
    bypassTip: '機捷 A7 站僅停普通車（無直達車），萬人散場常排隊逾 40 分鐘進站！建議提前確認機捷加開加班車時刻，或預約共乘／往林口長庚 A8 方向移動。',
    typicalStart: '18:00',
    typicalDurationMin: 150,
    keywords: ['林口體育館', '林口演唱會', '林口開唱', '國立體育大學綜合體育館', '國體大體育館', 'ntsu arena'],
    camKeywords: ['林口', '桃園', '泰山', '新莊'],
    officialUrl: 'https://www.ntsu.edu.tw/'
  },
  {
    id: 'tainex',
    name: '台北南港展覽館 1＆2 館',
    enName: 'TaiNEX 1 & 2',
    city: '台北市',
    region: 'north',
    lat: 25.0562,
    lon: 121.6181,
    capacity: 30000,
    surgeTier: 'high',
    surgeLabel: '🟠 3 萬人國際展覽＆大型演出',
    primaryStation: '捷運南港展覽館站（板南線＋文湖線雙線端點）',
    affectedLines: ['北捷板南線（藍線）', '北捷文湖線（棕線）', '高鐵／台鐵南港站'],
    congestedRoads: '經貿二路、南港路一段、環東大道交流道（17:00–19:00 閉展＋下班雙重尖峰）',
    bypassTip: '大展閉館（17:00–18:00）遇上內科／南軟下班潮，南港展覽館站往市區常需等 2–3 班車；要搭高鐵可步行或搭 1 站至「南港站」。',
    typicalStart: '10:00',
    typicalDurationMin: 480,
    keywords: ['南港展覽館', '台北南港展覽館', 'tainex'],
    camKeywords: ['南港', '內湖', '台北'],
    officialUrl: 'https://www.tainex.com.tw/'
  },
  {
    id: 'tmc-taipei',
    name: '臺北流行音樂中心（北流）',
    enName: 'Taipei Music Center',
    city: '台北市',
    region: 'north',
    lat: 25.0525,
    lon: 121.5985,
    capacity: 5000,
    surgeTier: 'medium',
    surgeLabel: '🟡 5,000 人精緻演出散場',
    primaryStation: '捷運昆陽站（板南線 4 號出口）／南港站',
    affectedLines: ['北捷板南線（昆陽／南港）', '高鐵南港站'],
    congestedRoads: '市民大道八段、忠孝東路六／七段、向陽路',
    bypassTip: '昆陽站步行 8 分最近但進站集中；若需搭高鐵或台鐵，直接往東步行 10 分至「南港站」最順暢。',
    typicalStart: '19:30',
    typicalDurationMin: 140,
    keywords: ['臺北流行音樂中心', '台北流行音樂中心', '北流', 'legacy tera'],
    camKeywords: ['南港', '台北', '信義'],
    officialUrl: 'https://www.tmc.taipei/'
  },
  {
    id: 'kmc-kaohsiung',
    name: '高雄流行音樂中心（高流海音館）',
    enName: 'Kaohsiung Music Center',
    city: '高雄市',
    region: 'south',
    lat: 22.6186,
    lon: 120.2874,
    capacity: 6000,
    surgeTier: 'medium',
    surgeLabel: '🟡 6,000 人愛河灣散場',
    primaryStation: '高雄輕軌 C11 真愛碼頭站／高捷 O2 鹽埕埔站',
    affectedLines: ['高雄輕軌（C11／C10 運量有限）', '高捷橘線 O2 鹽埕埔站'],
    congestedRoads: '海邊路、五福三路、公園二路（愛河灣周邊）',
    bypassTip: '輕軌單列車載客有限，萬勿苦等輕軌！海音館與鹽埕埔站同在愛河灣西側（無需過大港橋），散場沿大勇路步行約 10–12 分（800 公尺）即達「高捷 O2 鹽埕埔站」，或步行約 18–22 分往中央公園站。',
    typicalStart: '19:30',
    typicalDurationMin: 140,
    keywords: ['高雄流行音樂中心', '高流', '海音館', 'live warehouse'],
    camKeywords: ['高雄', '愛河', '駁二', '旗津'],
    officialUrl: 'https://kpmc.com.tw/program/'
  },
  {
    id: 'ntch-taipei',
    name: '國家兩廳院（國家音樂廳／戲劇院）',
    enName: 'National Theater & Concert Hall',
    city: '台北市',
    region: 'north',
    lat: 25.0363,
    lon: 121.5190,
    capacity: 2022,
    surgeTier: 'medium',
    surgeLabel: '🟡 兩廳院晚場藝文散場',
    primaryStation: '捷運中正紀念堂站（淡水信義線＋松山新店線 5 號出口）',
    affectedLines: ['北捷淡水信義線（紅線）', '北捷松山新店線（綠線）'],
    congestedRoads: '中山南路、愛國東路、信義路一段（地下停車場 21:20–22:00 離場尖峰）',
    bypassTip: '雙線轉乘站疏運快，但地下停車場離場容易排隊 15 分；建議先用悠遊卡／行動支付繳費再取車。',
    typicalStart: '19:30',
    typicalDurationMin: 120,
    keywords: ['國家音樂廳', '國家戲劇院', '國家兩廳院', '國家兩廳院演奏廳', '國家兩廳院實驗劇場', '兩廳院演奏廳', '兩廳院實驗劇場'],
    camKeywords: ['台北', '中正紀念堂', '西門'],
    officialUrl: 'https://npac-ntch.org/'
  },
  {
    id: 'weiwuying-kaohsiung',
    name: '衛武營國家藝術文化中心',
    enName: 'Weiwuying National Kaohsiung Center',
    city: '高雄市',
    region: 'south',
    lat: 22.6228,
    lon: 120.3422,
    capacity: 2236,
    surgeTier: 'medium',
    surgeLabel: '🟡 衛武營旗艦藝文散場',
    primaryStation: '高捷 O10 衛武營站（橘線 6 號出口直達）',
    affectedLines: ['高捷橘線（往美麗島轉紅線）', '三多一路／國道 1 號中正交流道'],
    congestedRoads: '三多一路、輜汽路、南京路',
    bypassTip: '6 號出口地下通道直通場館超便利；多廳同時散場時地下停車場出口較慢，建議提前於大廳繳費機結清。',
    typicalStart: '19:30',
    typicalDurationMin: 120,
    keywords: ['衛武營國家藝術文化中心', '衛武營'],
    camKeywords: ['高雄', '鳳山', '愛河'],
    officialUrl: 'https://www.npac-weiwuying.org/'
  },
  {
    id: 'ntt-taichung',
    name: '臺中國家歌劇院',
    enName: 'National Taichung Theater',
    city: '台中市',
    region: 'central',
    lat: 24.1627,
    lon: 120.6403,
    capacity: 2007,
    surgeTier: 'medium',
    surgeLabel: '🟡 歌劇院七期商圈散場',
    primaryStation: '台中捷運市政府站（綠線步行約 10–15 分）',
    affectedLines: ['台中捷運綠線（往高鐵台中站）', '台灣大道優化公車'],
    congestedRoads: '惠來路二段、市政北二路、台灣大道三段（緊鄰新光三越／大遠百，週末散場車潮極密集）',
    bypassTip: '七期週末晚間車流極大，散場搭高鐵建議步行至「中捷市政府站」直達高鐵台中站，遠比開車上台 74 或台灣大道穩定。',
    typicalStart: '19:30',
    typicalDurationMin: 120,
    keywords: ['臺中國家歌劇院', '台中國家歌劇院', '國家歌劇院'],
    camKeywords: ['台中', '望高寮', '高美'],
    officialUrl: 'https://www.npac-ntt.org/'
  }
];

function estimateHallCapacity(venue, locName) {
  const s = String(locName || '');
  if (venue.id === 'ntch-taipei') {
    if (/演奏廳/.test(s)) return 354;
    if (/實驗劇場/.test(s)) return 240;
    if (/國家戲劇院|戲劇院/.test(s)) return 1498;
    return 2022; // 國家音樂廳
  }
  if (venue.id === 'weiwuying-kaohsiung') {
    if (/表演廳/.test(s)) return 434;
    if (/戲劇院/.test(s)) return 1209;
    if (/音樂廳/.test(s)) return 1981;
    if (/歌劇院/.test(s)) return 2236;
    return 1981;
  }
  if (venue.id === 'ntt-taichung') {
    if (/小劇場/.test(s)) return 200;
    if (/中劇院/.test(s)) return 794;
    return 2007; // 大劇院
  }
  if (/小劇場|演奏廳|實驗劇場|黑盒子/.test(s)) return Math.min(450, Math.round(venue.capacity * 0.2));
  if (/表演廳|中劇院/.test(s)) return Math.min(900, Math.round(venue.capacity * 0.35));
  return venue.capacity;
}

// ============================================================================
// 三、1. 台灣天空即時飛機雷達（正確雙向機場班表配對、排除福建內陸、支援直升機／軍機／金馬機場）
// ============================================================================

const foreignAirportFlightsCache = { mtimeMs: -1, size: -1, index: new Map() };

function loadForeignAirportFlightsIndex() {
  try {
    if (!fs.existsSync(FOREIGN_SNAPSHOT_FILE)) return new Map();
    const st = fs.statSync(FOREIGN_SNAPSHOT_FILE);
    if (foreignAirportFlightsCache.mtimeMs === st.mtimeMs && foreignAirportFlightsCache.size === st.size) {
      return foreignAirportFlightsCache.index;
    }
    const index = new Map();
    const pushItem = (code, norm) => {
      if (!code || !norm.twAirport || !norm.remoteIata || norm.twAirport === norm.remoteIata) return;
      const arr = index.get(code) || [];
      if (!arr.some((x) => x.dir === norm.dir && x.twAirport === norm.twAirport && x.remoteIata === norm.remoteIata)) {
        arr.push(norm);
        index.set(code, arr);
      }
    };
    const raw = JSON.parse(fs.readFileSync(FOREIGN_SNAPSHOT_FILE, 'utf8'));
    const flt = raw?.intel?.flights || {};

    const normalizeFlightKey = (rawNo) => {
      const s = String(rawNo || '').replace(/\s+/g, '').toUpperCase();
      const m = s.match(/^([A-Z0-9]{2,3}?)0*([0-9]+[A-Z]?)$/);
      return m ? `${m[1]}${m[2]}` : s;
    };

    // 優先載入已標準化之 upcomingTimeline，再補 inboundList / outboundList（統一去除班號前導零）
    for (const f of (Array.isArray(flt.upcomingTimeline) ? flt.upcomingTimeline : [])) {
      const code = normalizeFlightKey(f.flightNo);
      pushItem(code, {
        dir: f.dir === 'out' ? 'out' : 'in',
        flightNo: code,
        airline: f.airline || '',
        flag: f.flag || '',
        twAirport: String(f.twAirport || f.airport || '').toUpperCase(),
        remoteIata: String(f.remoteIata || '').toUpperCase(),
        remoteName: String(f.remoteName || '').trim(),
        countryName: f.countryName || '',
        scheduledTime: f.scheduledTime || '',
        estimatedTime: f.estimatedTime || '',
        terminal: f.terminal || '',
        gate: f.gate || '',
        statusText: f.statusText || ''
      });
    }
    for (const f of (Array.isArray(flt.inboundList) ? flt.inboundList : [])) {
      const code = normalizeFlightKey(f.flightNo);
      pushItem(code, {
        dir: 'in',
        flightNo: code,
        airline: f.airline || '',
        flag: f.flag || '',
        twAirport: String(f.destIata || f.twAirport || f.airport || '').toUpperCase(),
        remoteIata: String(f.originIata || f.remoteIata || '').toUpperCase(),
        remoteName: String(f.originName || f.remoteName || f.originCity || '').trim(),
        countryName: f.countryName || '',
        scheduledTime: f.scheduledTime || '',
        estimatedTime: f.estimatedTime || '',
        terminal: f.terminal || '',
        gate: f.gate || '',
        statusText: f.statusText || ''
      });
    }
    for (const f of (Array.isArray(flt.outboundList) ? flt.outboundList : [])) {
      const code = normalizeFlightKey(f.flightNo);
      pushItem(code, {
        dir: 'out',
        flightNo: code,
        airline: f.airline || '',
        flag: f.flag || '',
        twAirport: String(f.originIata || f.twAirport || f.airport || '').toUpperCase(),
        remoteIata: String(f.destIata || f.remoteIata || '').toUpperCase(),
        remoteName: String(f.destName || f.remoteName || f.destCity || '').trim(),
        countryName: f.countryName || '',
        scheduledTime: f.scheduledTime || '',
        estimatedTime: f.estimatedTime || '',
        terminal: f.terminal || '',
        gate: f.gate || '',
        statusText: f.statusText || ''
      });
    }
    foreignAirportFlightsCache.mtimeMs = st.mtimeMs;
    foreignAirportFlightsCache.size = st.size;
    foreignAirportFlightsCache.index = index;
    return index;
  } catch (_) {
    return foreignAirportFlightsCache.index || new Map();
  }
}

function isWithinTaiwanFirDisplayBox(lat, lon) {
  if (lat < 21.0 || lat > 26.6 || lon < 118.0 || lon > 123.6) return false;
  // 精準保留大小金門（切於金廈水道以東 lon >= 118.21，排除廈門高崎機場 XMN）與馬祖列嶼（排除福州連江沿岸）
  const distKnh = haversineKm(lat, lon, 24.4279, 118.3592);
  const distMatsu = haversineKm(lat, lon, 26.18, 119.98);
  if ((distKnh <= 15 && lon >= 118.21) || (distMatsu <= 22 && lon >= 119.82)) return true;
  // 台灣海峽中線西側福建陸域排除線（南起 119.0°E，北至 119.8°E）
  const westCutoff = 118.95 + Math.max(0, (lat - 22.0) * 0.24);
  if (lon < westCutoff) return false;
  return true;
}

function resolveTaiwanHexCarrier(hex, registration) {
  if (!/^899[0-9a-f]{3}$/i.test(String(hex || '').trim())) return null;
  const reg = String(registration || '').toUpperCase();
  if (/^B-(16[2-7]|17\d)/.test(reg)) return { iata: 'BR', name: '長榮航空', flag: '🇹🇼', isTaiwan: true };
  if (/^B-168/.test(reg)) return { iata: 'AE', name: '華信航空', flag: '🇹🇼', isTaiwan: true };
  if (/^B-18/.test(reg)) return { iata: 'CI', name: '中華航空', flag: '🇹🇼', isTaiwan: true };
  if (/^B-500/.test(reg)) return { iata: 'IT', name: '台灣虎航', flag: '🇹🇼', isTaiwan: true };
  if (/^B-58/.test(reg)) return { iata: 'JX', name: '星宇航空', flag: '🇹🇼', isTaiwan: true };
  if (/^B-555/.test(reg)) return { iata: 'DA', name: '德安航空', flag: '🇹🇼', isTaiwan: true };
  if (/^B-36/.test(reg)) return { iata: '', name: '農林航測所（台灣公務機）', flag: '🇹🇼', isTaiwan: true };
  return { iata: '', name: '台灣籍專機／公務機', flag: '🇹🇼', isTaiwan: true };
}

function enrichAircraftItem(raw, airportFlightsIdx) {
  const lat = Number(raw.lat);
  const lon = Number(raw.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (!isWithinTaiwanFirDisplayBox(lat, lon)) return null;

  const rawCallsign = String(raw.callsign || '').replace(/\s+/g, '').toUpperCase();
  const registration = String(raw.registration || '').trim().toUpperCase();
  // 過濾機場地面測試車輛／拖車呼號（如 BR01T、GND、FOLLOW）
  if (/^(GND|TUG|FOLLOW|TEST|BR\d{2}T|CI\d{2}T)$/.test(rawCallsign)) return null;

  const displayCallsign = rawCallsign || registration || String(raw.hex || 'UNKNOWN').toUpperCase();
  const icaoPrefix = rawCallsign.match(/^([A-Z]{3})/)?.[1] || '';
  const twoLetterPrefix = (!icaoPrefix && /^DA\d+/.test(rawCallsign)) ? 'DA' : '';
  const numPart = rawCallsign.match(/^[A-Z]{2,3}0*([0-9]+[A-Z]?)$/)?.[1] || '';
  const airlineMeta = ICAO_AIRLINE_MAP[icaoPrefix] || (twoLetterPrefix ? ICAO_AIRLINE_MAP[twoLetterPrefix] : null) || resolveTaiwanHexCarrier(raw.hex, registration);
  const computedIata = airlineMeta && airlineMeta.iata && numPart ? `${airlineMeta.iata}${numPart}` : displayCallsign;

  const toFiniteStrict = (v) => (v !== null && v !== undefined && v !== '' && typeof v !== 'boolean' && Number.isFinite(Number(v))) ? Number(v) : null;
  const isGround = Boolean(raw.onGround) || raw.altFt === 'ground';
  const rawAltNum = toFiniteStrict(raw.altFt);
  const altFt = isGround ? 0 : (rawAltNum !== null ? Math.max(0, Math.round(rawAltNum)) : null);
  const altM = altFt !== null ? Math.round(altFt * 0.3048) : null;
  const rawSpeedNum = toFiniteStrict(raw.speedKt);
  const speedKt = rawSpeedNum !== null ? Math.round(rawSpeedNum) : null;
  const speedKmh = speedKt !== null ? Math.round(speedKt * 1.852) : null;
  const rawTrackNum = toFiniteStrict(raw.track);
  const track = rawTrackNum !== null ? ((Math.round(rawTrackNum) % 360) + 360) % 360 : null;
  const rawVRateNum = toFiniteStrict(raw.vRateFpm);
  const vRateFpm = (!isGround && rawVRateNum !== null) ? Math.round(rawVRateNum) : 0;

  // 計算最近台灣機場與距離
  let nearestAirport = TAIWAN_AIRPORTS[0];
  let minDist = Infinity;
  for (const ap of TAIWAN_AIRPORTS) {
    const d = haversineKm(lat, lon, ap.lat, ap.lon);
    if (d < minDist) {
      minDist = d;
      nearestAirport = ap;
    }
  }
  const distKm = Math.round(minDist * 10) / 10;

  // 偵測直升機、軍／公務機、貨機
  const aircraftCode = String(raw.aircraftType || '').trim().toUpperCase();
  const category = String(raw.category || '').trim().toUpperCase();
  const dbFlags = Number(raw.dbFlags || 0);
  const isHeli = Boolean(airlineMeta?.isHeli) || category === 'A7' || HELI_AIRCRAFT_TYPES.has(aircraftCode);
  const isMilitary = Boolean(dbFlags & 1) || /^(RCH|REACH|FORTE|NAF|ROCAF)/.test(rawCallsign);
  const isCargo = Boolean(airlineMeta?.isCargo) || CARGO_AIRCRAFT_TYPES.has(aircraftCode);

  // 第一步：先判定基礎飛行意圖（70 km 外高空下降／爬升歸入 cruise 確保 phase 與 approachingCount 一致）
  let rawIntent = 'cruise';
  let phase = 'cruise';
  if (isGround || (altFt !== null && altFt <= 300 && (speedKt === null || speedKt < 65))) {
    rawIntent = 'ground';
    phase = 'ground';
  } else if (isHeli) {
    rawIntent = 'heli';
    phase = 'low';
  } else if (altFt !== null && altFt < 14000 && vRateFpm <= -250) {
    rawIntent = 'approach';
    phase = distKm <= 70 ? 'approach' : 'cruise';
  } else if (altFt !== null && altFt < 16000 && vRateFpm >= 300) {
    rawIntent = 'climb';
    phase = distKm <= 70 ? 'climb' : 'cruise';
  } else if (altFt !== null && altFt < 10000) {
    rawIntent = 'low';
    phase = 'low';
  }

  // 第二步：先進行雙向機場班表配對，再以配對機場組裝 phaseLabel（杜絕「進場 RMQ」卻配對 TPE 的矛盾）
  const schedCandidates = (computedIata && airportFlightsIdx.get(computedIata)) ||
    (rawCallsign && airportFlightsIdx.get(rawCallsign)) || [];
  let schedMatch = null;
  if (schedCandidates.length === 1) {
    schedMatch = schedCandidates[0];
  } else if (schedCandidates.length > 1) {
    const preferDir = rawIntent === 'approach' ? 'in' : (rawIntent === 'climb' ? 'out' : '');
    schedMatch = schedCandidates.find((c) => c.dir === preferDir && c.twAirport === nearestAirport.code) ||
      schedCandidates.find((c) => c.dir === preferDir) ||
      schedCandidates.find((c) => c.twAirport === nearestAirport.code) ||
      schedCandidates[0];
  }

  const distTpe = haversineKm(lat, lon, 25.0777, 121.2328);
  const distTsa = haversineKm(lat, lon, 25.0694, 121.5525);
  const isWideNoTsa = WIDEBODY_NO_TSA_TYPES.has(aircraftCode);

  const resolvePhaseAirportCode = (intentDir) => {
    if (schedMatch && schedMatch.twAirport && (!intentDir || schedMatch.dir === intentDir)) {
      return schedMatch.twAirport;
    }
    if (nearestAirport.code === 'TSA' && isWideNoTsa) {
      return distTpe <= 65 ? 'TPE' : '';
    }
    // 無班表配對且距機場逾 25 km 且高度 >= 6,000 ft，避免強行冠上 TSA/RMQ（常見於桃機離進場航道經過上空）
    if (!schedMatch && distKm > 25 && altFt !== null && altFt >= 6000 && (nearestAirport.code === 'TSA' || nearestAirport.code === 'RMQ')) {
      return '';
    }
    return distKm <= 70 ? nearestAirport.code : '';
  };

  let phaseLabel = '✈️ 高空巡航';
  if (rawIntent === 'ground') {
    const apCode = (schedMatch && schedMatch.twAirport) || (distKm <= 18 ? nearestAirport.code : '');
    phaseLabel = apCode ? `🛑 ${apCode} 地面滑行` : '🛑 地面滑行';
  } else if (rawIntent === 'heli') {
    phaseLabel = distKm <= 60 ? `🚁 直升機作業（${nearestAirport.shortName}周邊）` : '🚁 低空直升機作業';
  } else if (rawIntent === 'approach') {
    const apCode = resolvePhaseAirportCode('in');
    if (apCode) {
      phase = 'approach';
      phaseLabel = `🛬 進場降落 ${apCode}`;
    } else {
      phase = 'cruise';
      phaseLabel = '✈️ 區域下降航行';
    }
  } else if (rawIntent === 'climb') {
    const apCode = resolvePhaseAirportCode('out');
    if (apCode) {
      phase = 'climb';
      phaseLabel = `🛫 起飛爬升 ${apCode}`;
    } else {
      phase = 'cruise';
      phaseLabel = '✈️ 區域爬升航行';
    }
  } else if (rawIntent === 'low') {
    phaseLabel = distKm <= 70 ? `🛩️ 低空飛越 ${nearestAirport.shortName}` : '✈️ 區域低空航行';
  }

  const aircraftModel = AIRCRAFT_TYPE_MAP[aircraftCode] || (aircraftCode || '');
  // 嚴格區分「青埔空中觀機圈」與「台北市區上空」，排除靜止地面停機坪航機，防止松山飛機混入青埔
  const isNearQingpu = phase !== 'ground' && nearestAirport.code === 'TPE' && distTpe <= 25 && (altFt === null || altFt <= 15000);
  const isOverTaipei = phase !== 'ground' && distTsa <= 16 && (altFt === null || altFt <= 14000);

  const displayAirline = airlineMeta ? airlineMeta.name
    : (schedMatch?.airline || (isMilitary ? '軍／公務機' : (isHeli ? '台灣旋翼直升機' : (raw.originCountry ? `${raw.originCountry} 航機` : '國際過境航機'))));
  const displayFlag = isHeli ? '🚁' : (isMilitary ? '🛡️' : (isCargo ? '📦' : (airlineMeta ? airlineMeta.flag : (schedMatch?.flag || '✈️'))));

  return {
    hex: String(raw.hex || '').toLowerCase(),
    callsign: displayCallsign,
    iataFlightNo: schedMatch ? schedMatch.flightNo : computedIata,
    airline: displayAirline,
    flag: displayFlag,
    isTaiwanCarrier: Boolean(airlineMeta?.isTaiwan),
    isCargo,
    isHeli,
    isMilitary,
    registration,
    aircraftType: aircraftCode,
    aircraftModel,
    lat: Math.round(lat * 10000) / 10000,
    lon: Math.round(lon * 10000) / 10000,
    altFt,
    altM,
    speedKt,
    speedKmh,
    track,
    vRateFpm,
    phase,
    phaseLabel,
    nearestAirport: nearestAirport.code,
    nearestAirportName: nearestAirport.shortName,
    distToAirportKm: distKm,
    isNearQingpu,
    isOverTaipei,
    squawk: String(raw.squawk || ''),
    routeMatched: schedMatch ? {
      dir: schedMatch.dir,
      twAirport: schedMatch.twAirport,
      remoteIata: schedMatch.remoteIata,
      remoteName: schedMatch.remoteName || schedMatch.remoteIata,
      countryName: schedMatch.countryName || '',
      scheduledTime: schedMatch.scheduledTime || '',
      estimatedTime: schedMatch.estimatedTime || '',
      terminal: schedMatch.terminal || '',
      gate: schedMatch.gate || '',
      statusText: schedMatch.statusText || ''
    } : null
  };
}

async function fetchTaiwanSkyRadar() {
  const airportFlightsIdx = loadForeignAirportFlightsIndex();
  const sourcesTried = [];
  let rawPlanes = [];
  let provider = '';

  // Primary: ADSB.lol
  try {
    const res = await safeFetch('https://api.adsb.lol/v2/point/23.7/121.0/250', {
      timeoutMs: 9000,
      headers: { Accept: 'application/json' }
    });
    if (res.ok) {
      const json = JSON.parse(res.text);
      const list = Array.isArray(json.ac) ? json.ac : [];
      rawPlanes = list.map((a) => {
        const onGround = a.alt_baro === 'ground';
        let altVal = a.alt_baro ?? a.alt_geom;
        // 若空中航機氣壓高度異常 <= 0 但幾何高度有效 > 0（常見於低氣壓短五邊），自動改取幾何高度
        if (!onGround && Number.isFinite(Number(a.alt_baro)) && Number(a.alt_baro) <= 0 && Number.isFinite(Number(a.alt_geom)) && Number(a.alt_geom) > 0) {
          altVal = a.alt_geom;
        }
        return {
          hex: a.hex,
          callsign: a.flight,
          registration: a.r,
          aircraftType: a.t,
          category: a.category || '',
          dbFlags: a.dbFlags || 0,
          lat: a.lat,
          lon: a.lon,
          altFt: altVal,
          onGround,
          speedKt: a.gs,
          track: a.track,
          vRateFpm: a.baro_rate ?? a.geom_rate ?? 0,
          squawk: a.squawk || ''
        };
      });
      provider = 'ADSB.lol 即時雷達';
      sourcesTried.push(`adsb.lol:OK(${rawPlanes.length})`);
    } else {
      sourcesTried.push(`adsb.lol:HTTP_${res.status}`);
    }
  } catch (err) {
    sourcesTried.push(`adsb.lol:ERR(${err.message})`);
  }

  // Fallback: OpenSky Network
  if (rawPlanes.length === 0) {
    try {
      const res = await safeFetch('https://opensky-network.org/api/states/all?lamin=21.0&lomin=118.2&lamax=26.5&lomax=123.5', {
        timeoutMs: 9500,
        headers: { Accept: 'application/json' }
      });
      if (res.ok) {
        const json = JSON.parse(res.text);
        const states = Array.isArray(json.states) ? json.states : [];
        rawPlanes = states.map((s) => ({
          hex: s[0],
          callsign: s[1],
          originCountry: s[2],
          lon: s[5],
          lat: s[6],
          altFt: s[8] ? 0 : (Number.isFinite(s[7]) ? Math.max(0, s[7] * 3.28084) : null),
          onGround: Boolean(s[8]),
          speedKt: Number.isFinite(s[9]) ? s[9] * 1.94384 : null,
          track: s[10],
          vRateFpm: Number.isFinite(s[11]) ? s[11] * 196.85 : 0,
          squawk: s[14] || ''
        }));
        provider = 'OpenSky Network 公開雷達';
        sourcesTried.push(`opensky:OK(${rawPlanes.length})`);
      } else {
        sourcesTried.push(`opensky:HTTP_${res.status}`);
      }
    } catch (err) {
      sourcesTried.push(`opensky:ERR(${err.message})`);
    }
  }

  const enriched = rawPlanes
    .map((p) => enrichAircraftItem(p, airportFlightsIdx))
    .filter(Boolean)
    .sort((a, b) => {
      const score = (x) => (x.phase === 'approach' && x.distToAirportKm <= 70 ? 420 : x.phase === 'climb' && x.distToAirportKm <= 70 ? 330 : x.phase === 'low' ? 240 : x.phase === 'ground' ? 80 : 0) +
        (x.routeMatched ? 170 : 0) +
        (x.isNearQingpu || x.isOverTaipei ? 120 : 0) -
        Math.min(200, x.distToAirportKm);
      return score(b) - score(a);
    })
    .slice(0, 120);

  const approaching = enriched.filter((p) => p.phase === 'approach' && p.distToAirportKm <= 70);
  const lowAltitude = enriched.filter((p) => p.phase === 'low');
  const climbing = enriched.filter((p) => p.phase === 'climb' && p.distToAirportKm <= 70);
  const nearQingpu = enriched.filter((p) => p.isNearQingpu);
  const overTaipei = enriched.filter((p) => p.isOverTaipei);
  const matchedRoutes = enriched.filter((p) => Boolean(p.routeMatched));

  const byAirport = {};
  for (const ap of TAIWAN_AIRPORTS.slice(0, 4)) {
    byAirport[ap.code] = enriched.filter((p) => p.nearestAirport === ap.code && p.distToAirportKm <= AIRPORT_PROXIMITY_KM).length;
  }

  return {
    ok: enriched.length > 0,
    provider: provider || '無即時訊號',
    sourcesTried,
    updatedAt: new Date().toISOString(),
    airportProximityKm: AIRPORT_PROXIMITY_KM,
    totalInTaiwanFir: enriched.length,
    approachingCount: approaching.length,
    lowAltitudeCount: lowAltitude.length,
    climbingCount: climbing.length,
    nearQingpuCount: nearQingpu.length,
    overTaipeiCount: overTaipei.length,
    matchedRoutesCount: matchedRoutes.length,
    byAirport,
    airports: TAIWAN_AIRPORTS,
    aircraft: enriched
  };
}

// ============================================================================
// 四、2. 台灣國際郵輪靠港預警（臺灣港務公司官方船期＋郵輪快訊）
// ============================================================================

function matchPortMeta(portNameRaw) {
  const s = String(portNameRaw || '').trim();
  if (/基隆|keelung/i.test(s)) return TAIWAN_CRUISE_PORTS.keelung;
  if (/高雄|kaohsiung/i.test(s)) return TAIWAN_CRUISE_PORTS.kaohsiung;
  if (/花蓮|hualien/i.test(s)) return TAIWAN_CRUISE_PORTS.hualien;
  if (/澎湖|馬公|penghu|magong/i.test(s)) return TAIWAN_CRUISE_PORTS.penghu;
  if (/臺中|台中|taichung/i.test(s)) return TAIWAN_CRUISE_PORTS.taichung;
  if (/安平|台南|臺南|anping|tainan/i.test(s)) return TAIWAN_CRUISE_PORTS.anping;
  if (/蘇澳|宜蘭|suao|yilan/i.test(s)) return TAIWAN_CRUISE_PORTS.suao;
  return null;
}

function normalizePortDisplayName(s) {
  return String(s || '').replace(/高枝/g, '高知').trim();
}

function lookupShipSpecs(shipName, lineName) {
  const hay = `${shipName || ''} ${lineName || ''}`;
  for (const sp of CRUISE_SHIP_SPECS) {
    if (sp.re.test(hay)) return sp;
  }
  return {
    tonnage: 65000,
    capacity: 1800,
    tier: 'medium',
    originHint: '國際航線旅客',
    highlight: '國際郵輪靠泊，建議留意港區周邊接駁巴士與熱門景點人潮'
  };
}

function parseTipcCruiseRows(html) {
  const arrivals = [];
  const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let m;
  while ((m = rowRe.exec(html)) !== null) {
    const cells = [...m[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((c) => stripTags(c[1]));
    if (cells.length < 7) continue;
    const portRaw = cells[0];
    const shipName = cells[1];
    if (!portRaw || !shipName || /港別|無航班|查無資料/.test(portRaw + shipName)) continue;

    const port = matchPortMeta(portRaw);
    if (!port) continue; // 不把未知港名靜默誤歸基隆

    const lineName = cells[2] || '';
    const mode = cells[3] || '掛靠港';
    const arrivalRaw = cells[4] || '';
    const departureRaw = cells[5] || '';
    const berth = cells[6] || '';
    const prevPort = normalizePortDisplayName(cells[7] || '');
    const nextPort = normalizePortDisplayName(cells[8] || '');

    const arrDateM = arrivalRaw.match(/(\d{4})[\/.-](\d{1,2})[\/.-](\d{1,2})\s*(\d{1,2}:\d{2})?/);
    const depDateM = departureRaw.match(/(\d{4})[\/.-](\d{1,2})[\/.-](\d{1,2})\s*(\d{1,2}:\d{2})?/);
    if (!arrDateM) continue;

    const arrDate = `${arrDateM[1]}-${String(Number(arrDateM[2])).padStart(2, '0')}-${String(Number(arrDateM[3])).padStart(2, '0')}`;
    const arrTime = arrDateM[4] ? arrDateM[4].padStart(5, '0') : '07:00';
    let depDate = depDateM ? `${depDateM[1]}-${String(Number(depDateM[2])).padStart(2, '0')}-${String(Number(depDateM[3])).padStart(2, '0')}` : arrDate;
    let depTime = depDateM?.[4] ? depDateM[4].padStart(5, '0') : '18:00';

    const arrMs = parseTaiwanDateTimeToMs(arrDate, arrTime);
    let depMs = parseTaiwanDateTimeToMs(depDate, depTime);
    if (!depMs || (arrMs && depMs <= arrMs)) {
      depMs = arrMs ? arrMs + 10 * 3600000 : null;
      if (depMs) {
        const dp = getTaiwanDateParts(depMs);
        depDate = dp.dateStr;
        depTime = dp.clockStr;
      }
    }

    const spec = lookupShipSpecs(shipName, lineName);
    const surgeLevel = spec.capacity >= 3500 ? 'extreme' : (spec.capacity >= 1800 ? 'high' : 'medium');
    const surgeLabel = surgeLevel === 'extreme'
      ? `🔴 超巨型爆量（約 ${spec.capacity.toLocaleString('en-US')} 人）`
      : surgeLevel === 'high'
        ? `🟠 大型人潮（約 ${spec.capacity.toLocaleString('en-US')} 人）`
        : `🟡 精品郵輪（約 ${spec.capacity.toLocaleString('en-US')} 人）`;

    arrivals.push({
      id: `cruise_${sha1Short(`${port.id}|${shipName}|${arrDate}|${arrTime}`, 10)}`,
      portId: port.id,
      portName: port.name,
      city: port.city,
      region: port.region,
      lat: port.lat,
      lon: port.lon,
      shipName,
      cruiseLine: lineName,
      mode,
      isTransitCall: /掛靠/.test(mode),
      arrivalDate: arrDate,
      arrivalTime: arrTime,
      arrivalDisplay: arrivalRaw.replace(/\s+/g, ' ').trim(),
      departureDate: depDate,
      departureTime: depTime,
      departureDisplay: departureRaw.replace(/\s+/g, ' ').trim(),
      arrivalMs: arrMs,
      departureMs: depMs,
      berth: berth || '旅客碼頭',
      prevPort,
      nextPort,
      tonnage: spec.tonnage,
      estPassengers: spec.capacity,
      originHint: spec.originHint,
      highlight: spec.highlight,
      surgeLevel,
      surgeLabel,
      transitNote: port.transitNote,
      spilloverSpots: port.spilloverSpots,
      camKeywords: port.camKeywords,
      officialUrl: port.officialUrl,
      sourceLabel: '臺灣港務公司官方船期'
    });
  }
  return arrivals;
}

function titleBigrams(str) {
  const clean = String(str || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const set = new Set();
  for (let i = 0; i < clean.length - 1; i += 1) set.add(clean.slice(i, i + 2));
  return set;
}

function titleSimilarity2Gram(a, b) {
  const sA = titleBigrams(a);
  const sB = titleBigrams(b);
  if (!sA.size || !sB.size) return 0;
  let inter = 0;
  for (const g of sA) if (sB.has(g)) inter += 1;
  return (2 * inter) / (sA.size + sB.size);
}

function parseRssBasic(xml, limit = 10) {
  const items = [];
  const re = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = re.exec(xml)) !== null && items.length < limit) {
    const blk = m[1];
    const getTag = (t) => {
      const mm = blk.match(new RegExp(`<${t}\\b[^>]*>([\\s\\S]*?)<\\/${t}>`, 'i'));
      return mm ? decodeHtmlEntities(mm[1]).trim() : '';
    };
    const title = getTag('title');
    const link = getTag('link');
    const pubDate = getTag('pubDate');
    const source = getTag('source');
    if (!title || !link) continue;
    let cleanTitle = source && title.endsWith(` - ${source}`) ? title.slice(0, -(` - ${source}`.length)).trim() : title;
    // 清除新聞媒體附加之「| 生活 | CTWANT」或「- 生活新聞」尾綴
    cleanTitle = cleanTitle.replace(/\s*\|\s*[^|]{1,14}(?:\s*\|\s*[^|]{1,18})?$/, '').replace(/\s*-\s*(?:生活新聞|地方新聞|娛樂新聞|影劇新聞|即時新聞)$/, '').trim();
    const dt = pubDate ? new Date(pubDate) : new Date();
    items.push({
      title: cleanTitle,
      url: link,
      source: source || 'Google News',
      publishedAt: Number.isNaN(dt.getTime()) ? new Date().toISOString() : dt.toISOString()
    });
  }
  return items;
}

function computeCruiseLiveStatus(c, nowMs) {
  const arrMs = c.arrivalMs || 0;
  const depMs = c.departureMs || (arrMs + 10 * 3600000);
  if (nowMs >= arrMs && nowMs <= depMs) {
    const remainMin = Math.max(0, Math.round((depMs - nowMs) / 60000));
    const depHint = remainMin < 60
      ? `約 ${remainMin} 分鐘後離港`
      : `約 ${Math.round(remainMin / 60)} 小時後離港`;
    return { status: 'docked', statusLabel: `⚓ 現正靠泊在港中（${depHint}）`, priority: 100 };
  }
  if (nowMs > depMs) {
    return { status: 'departed', statusLabel: '已離港', priority: 0 };
  }
  const diffDays = taiwanCalendarDayDiff(c.arrivalDate, nowMs);
  if (diffDays <= 0) {
    const remainMin = Math.max(1, Math.round((arrMs - nowMs) / 60000));
    const etaText = remainMin < 60
      ? `約 ${remainMin} 分鐘後`
      : `約 ${(remainMin / 60).toFixed(remainMin < 180 ? 1 : 0).replace(/\.0$/, '')} 小時後`;
    return { status: 'today', statusLabel: `🚨 今日 ${c.arrivalTime} 靠港（${etaText}）`, priority: 90 };
  }
  if (diffDays === 1) {
    return { status: 'tomorrow', statusLabel: `🔥 明日 ${c.arrivalTime} 靠港`, priority: 80 };
  }
  if (diffDays > 1 && diffDays <= 7) {
    return { status: 'soon', statusLabel: `🚢 ${diffDays} 天後靠港（${c.arrivalDate.slice(5)}）`, priority: 70 - diffDays };
  }
  return { status: 'upcoming', statusLabel: `📅 ${c.arrivalDate.slice(5)} 靠港`, priority: 40 };
}

function computeCruisePeakDay(arrivals) {
  const byDate = new Map();
  for (const c of (Array.isArray(arrivals) ? arrivals : [])) {
    const key = String(c?.arrivalDate || '').trim();
    if (!key) continue;
    const prev = byDate.get(key) || { date: key, passengers: 0, shipCount: 0 };
    prev.passengers += Number(c.estPassengers) || 0;
    prev.shipCount += 1;
    byDate.set(key, prev);
  }
  let best = { peakDayDate: '', peakDayPassengers: 0, peakDayShipCount: 0 };
  for (const entry of byDate.values()) {
    if (entry.passengers > best.peakDayPassengers) {
      best = {
        peakDayDate: entry.date,
        peakDayPassengers: entry.passengers,
        peakDayShipCount: entry.shipCount
      };
    }
  }
  return best;
}

function buildPortsSummary(arrivals) {
  return Object.values(TAIWAN_CRUISE_PORTS).map((p) => {
    const list = arrivals.filter((c) => c.portId === p.id);
    const peak = computeCruisePeakDay(list);
    return {
      ...p,
      upcomingCount: list.length,
      estPassengersSum: list.reduce((s, x) => s + (x.estPassengers || 0), 0),
      peakDayDate: peak.peakDayDate,
      peakDayPassengers: peak.peakDayPassengers,
      peakDayShipCount: peak.peakDayShipCount,
      nextShip: list[0] ? {
        id: list[0].id,
        shipName: list[0].shipName,
        arrivalDate: list[0].arrivalDate,
        arrivalTime: list[0].arrivalTime,
        estPassengers: list[0].estPassengers,
        status: list[0].status,
        statusLabel: list[0].statusLabel
      } : null
    };
  });
}

async function fetchTaiwanCruiseRadar(nowMs = Date.now()) {
  const sourcesTried = [];
  let arrivals = [];
  let news = [];

  // 1. 臺灣港務公司官方船期預報（失敗自動重試 1 次，對抗 HiNet GSLB 瞬斷）
  let tipcOk = false;
  let lastTipcErr = '';
  for (let attempt = 0; attempt < 2 && !tipcOk; attempt += 1) {
    if (attempt > 0) await sleep(500);
    try {
      const res = await safeFetch('https://cruise.twport.com.tw/Articles.aspx?a=2587&l=1', { timeoutMs: 11000 });
      if (res.ok) {
        arrivals = parseTipcCruiseRows(res.text);
        sourcesTried.push(`tipc_official:OK(${arrivals.length})`);
        tipcOk = true;
      } else {
        lastTipcErr = `HTTP_${res.status}`;
      }
    } catch (err) {
      lastTipcErr = err.message;
    }
  }
  if (!tipcOk) sourcesTried.push(`tipc_official:ERR(${lastTipcErr})`);

  // 2. 台灣郵輪靠港即時新聞（嚴格限定台灣港口／航線相關、排除政治與中國國產船新聞、2-gram 去重並按時間降冪）
  try {
    const url = 'https://news.google.com/rss/search?q=(%E5%9F%BA%E9%9A%86%E6%B8%AF+%E9%83%B5%E8%BC%AA+OR+%E9%AB%98%E9%9B%84%E6%B8%AF+%E9%83%B5%E8%BC%AA+OR+%E8%8A%B1%E8%93%AE%E6%B8%AF+%E9%83%B5%E8%BC%AA+OR+%E6%A6%AE%E8%80%80%E8%99%9F+OR+%E9%91%BD%E7%9F%B3%E5%85%AC%E4%B8%BB)+when:14d&hl=zh-TW&gl=TW&ceid=TW:zh-Hant';
    const res = await safeFetch(url, { timeoutMs: 8500 });
    if (res.ok) {
      const rawNews = parseRssBasic(res.text, 16)
        .filter((it) => {
          if (!/郵輪|遊輪/.test(it.title)) return false;
          if (!/基隆|高雄|花蓮|台中港|臺中港|澎湖|安平|蘇澳|台灣|臺灣|港務公司|撤台|在台|麗星|榮耀號|探索星號|領航星號|鑽石公主|莎倫娜|翡翠號/.test(it.title)) return false;
          if (/選舉|候選人|九合一|政見|藍綠|市長參選|議長|童子瑋|罷免|立法院|陸國產|愛達·?花城/.test(it.title)) return false;
          if (/^Facebook$/i.test(it.source)) return false;
          return true;
        })
        .sort((a, b) => (Date.parse(b.publishedAt || '') || 0) - (Date.parse(a.publishedAt || '') || 0));
      const dedupNews = [];
      for (const it of rawNews) {
        if (dedupNews.some((ex) => titleSimilarity2Gram(ex.title, it.title) >= 0.42)) continue;
        dedupNews.push(it);
      }
      news = dedupNews;
      sourcesTried.push(`cruise_news:OK(${news.length})`);
    } else {
      sourcesTried.push(`cruise_news:HTTP_${res.status}`);
    }
  } catch (err) {
    sourcesTried.push(`cruise_news:ERR(${err.message})`);
  }

  const enriched = arrivals
    .map((c) => ({ ...c, ...computeCruiseLiveStatus(c, nowMs) }))
    .filter((c) => c.status !== 'departed')
    .sort((a, b) => (a.arrivalMs || 0) - (b.arrivalMs || 0));

  const peak = computeCruisePeakDay(enriched);
  return {
    ok: enriched.length > 0 || news.length > 0,
    sourcesTried,
    updatedAt: new Date(nowMs).toISOString(),
    upcomingCount: enriched.length,
    dockedNowCount: enriched.filter((c) => c.status === 'docked').length,
    totalEstPassengers: enriched.reduce((sum, c) => sum + (c.estPassengers || 0), 0),
    peakDayDate: peak.peakDayDate,
    peakDayPassengers: peak.peakDayPassengers,
    peakDayShipCount: peak.peakDayShipCount,
    ports: buildPortsSummary(enriched),
    arrivals: enriched,
    news: news.slice(0, 8)
  };
}

// ============================================================================
// 五、3. 全台演唱會／大巨蛋／小巨蛋／世運／青埔賽事散場爆量預警
// ============================================================================

function matchMajorVenue(text) {
  const hay = String(text || '').toLowerCase();
  for (const v of MAJOR_VENUES) {
    if (v.keywords.some((kw) => hay.includes(kw.toLowerCase()))) return v;
  }
  return null;
}

// 嚴格詞邊界，徹底防止 A:LIVE 誤判為 IVE 或 STADIUM 誤判為 IU；同步涵蓋 i-dle、MAMAMOO、台灣巡迴／台灣站等國際藝人
function isInternationalArtistHint(title) {
  const s = String(title || '');
  if (/(?<![A-Za-z])(BTS|IU|IVE|EXO|NCT|TXT|Ado|RBW|XLOV)(?![A-Za-z])/.test(s)) return true;
  return /(\bMr\.?\s*Children\b|\bBLACKPINK\b|\bTWICE\b|\bSEVENTEEN\b|\bStray\s*Kids\b|\baespa\b|\bNewJeans\b|\bYOASOBI\b|\bKing\s*Gnu\b|\bONE\s*OK\s*ROCK\b|\bBruno\s*Mars\b|\bColdplay\b|\bEd\s*Sheeran\b|\bMaroon\s*5\b|\bBIGBANG\b|\bG-DRAGON\b|\bSuper\s*Junior\b|\bENHYPEN\b|\bLE\s*SSERAFIM\b|\bG-?IDLE\b|\bI-dle\b|\bMAMAMOO\b|\bBABYMONSTER\b|\bKATSEYE\b|\bHIMARI\b|\bWorld\s*Tour\b|\bAsia\s*Tour\b|權恩妃|田小娟|鄭晟河|安德烈亞|日職|台日交流|WBC|世界巡迴|台灣巡迴|台灣站|義大利|維也納|柏林愛樂|日本天團|韓團|韓星)/i.test(s);
}

function computeEventLivePhase(ev, nowMs) {
  const startMs = ev.startMs;
  const endMs = ev.endMs || (startMs ? startMs + 150 * 60000 : null);
  if (!startMs) {
    return { phase: 'news', phaseLabel: '📰 重大場館快訊', surgeNow: false, priority: 30 };
  }
  if (nowMs >= endMs - 15 * 60000 && nowMs <= endMs + 55 * 60000) {
    return { phase: 'dispersing', phaseLabel: '🔴 正在散場爆量中！', surgeNow: true, priority: 125 };
  }
  if (nowMs >= startMs && nowMs < endMs - 15 * 60000) {
    const minsLeft = Math.max(5, Math.round((endMs - nowMs) / 60000));
    return { phase: 'ongoing', phaseLabel: `🟠 開演中（約 ${minsLeft} 分後散場爆量）`, surgeNow: true, priority: 115 };
  }
  if (nowMs >= startMs - 120 * 60000 && nowMs < startMs) {
    const minsToStart = Math.max(1, Math.round((startMs - nowMs) / 60000));
    return { phase: 'ingress', phaseLabel: `🟡 進場人潮湧入中（${minsToStart} 分後開演）`, surgeNow: true, priority: 105 };
  }
  if (nowMs > endMs + 55 * 60000) {
    return { phase: 'ended', phaseLabel: '已結束', surgeNow: false, priority: 0 };
  }
  const diffDays = taiwanCalendarDayDiff(ev.dateStr, nowMs);
  if (diffDays <= 0) {
    return { phase: 'today', phaseLabel: `⚡ 今日 ${ev.startTime} 開演 → 預估 ${ev.estDispersalTime} 散場`, surgeNow: false, priority: 95 };
  }
  if (diffDays === 1) {
    return { phase: 'tomorrow', phaseLabel: `🔥 明日 ${ev.startTime} 開演`, surgeNow: false, priority: 85 };
  }
  if (diffDays > 1 && diffDays <= 14) {
    return { phase: 'soon', phaseLabel: `📅 ${diffDays} 天後開演（${ev.dateStr.slice(5)}）`, surgeNow: false, priority: 72 - diffDays };
  }
  if (diffDays > 14 && diffDays <= 180) {
    return { phase: 'upcoming', phaseLabel: `🗓️ ${ev.dateStr} 場次`, surgeNow: false, priority: 48 };
  }
  return { phase: 'far', phaseLabel: `🗓️ ${ev.dateStr} 遠期預告`, surgeNow: false, priority: 25 };
}

function buildDispersalRange(endMs) {
  if (!endMs) return { estDispersalTime: '22:00', dispersalWindow: '21:50–23:00' };
  const pEnd = getTaiwanDateParts(endMs);
  const pAfter = getTaiwanDateParts(endMs + 50 * 60000);
  return {
    estDispersalTime: pEnd.clockStr,
    dispersalWindow: `${pEnd.clockStr}–${pAfter.clockStr}`
  };
}

// A. 解析臺北小巨蛋官方活動表（動態年份、跨年進位、~ 區間自動展開）
async function fetchTaipeiArenaOfficialEvents(nowMs) {
  const venue = MAJOR_VENUES.find((v) => v.id === 'taipei-arena');
  const events = [];
  const url = 'https://www.arena.taipei/News_Photo.aspx?n=2E1489AFE4B1BEA1&sms=F9A95D3F5A5C2C68';
  const res = await safeFetch(url, { timeoutMs: 9500 });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const curYear = getTaiwanDateParts(nowMs).year;
  const seen = new Set();
  const linkRe = /<a[^>]+href=["']([^"']*News_Content\.aspx[^"']*)["'][^>]*title=["']([^"']+)["']/gi;
  let m;
  while ((m = linkRe.exec(res.text)) !== null) {
    const rawHref = decodeHtmlEntities(m[1]).trim();
    const rawTitle = decodeHtmlEntities(m[2]).trim();
    const yearM = rawTitle.match(/\b(20\d{2})\//);
    if (!yearM || seen.has(rawTitle)) continue;
    const baseYear = Number(yearM[1]);
    if (baseYear < curYear - 1 || baseYear > curYear + 2) continue;
    seen.add(rawTitle);

    const fullUrl = rawHref.startsWith('http') ? rawHref : `https://www.arena.taipei/${rawHref.replace(/^\/+/, '')}`;
    const prefixPart = rawTitle.split(/[《「【]/)[0] || rawTitle.slice(0, 44);
    const showName = (rawTitle.match(/[《「【](.+)[》」】]/)?.[1] || rawTitle.replace(/^[\d\/、,~\-\s]+/, '')).trim();

    // 支援區間（先壓平 ~／～／- 前後空白避免被空白切斷）與多日並列（12/31、1/1 跨年自動進位）
    const dates = [];
    const normalizedPrefix = prefixPart.replace(/\s*([~～-])\s*/g, '$1');
    const tokens = normalizedPrefix.split(/[、,，\s]+/).filter(Boolean);
    let activeYear = baseYear;
    let prevMonth = 0;
    for (const tk of tokens) {
      const rangeM = tk.match(/(?:(20\d{2})\/)?(\d{1,2})\/(\d{1,2})[~～-](?:(20\d{2})\/)?(?:(\d{1,2})\/)?(\d{1,2})/);
      if (rangeM) {
        let y1 = rangeM[1] ? Number(rangeM[1]) : activeYear;
        const m1 = Number(rangeM[2]);
        const d1 = Number(rangeM[3]);
        const m2 = rangeM[5] ? Number(rangeM[5]) : m1;
        const d2 = Number(rangeM[6]);
        if (m1 < 1 || m1 > 12 || d1 < 1 || d1 > 31 || m2 < 1 || m2 > 12 || d2 < 1 || d2 > 31) continue;
        if (!rangeM[1] && prevMonth > 0 && m1 < prevMonth) y1 += 1;
        const y2 = rangeM[4] ? Number(rangeM[4]) : (m2 < m1 ? y1 + 1 : y1);
        const ms1 = parseTaiwanDateTimeToMs(`${y1}-${String(m1).padStart(2, '0')}-${String(d1).padStart(2, '0')}`, '12:00');
        const ms2 = parseTaiwanDateTimeToMs(`${y2}-${String(m2).padStart(2, '0')}-${String(d2).padStart(2, '0')}`, '12:00');
        if (ms1 && ms2 && ms2 >= ms1 && (ms2 - ms1) <= 14 * 86400000) {
          for (let cur = ms1; cur <= ms2; cur += 86400000) {
            const ds = getTaiwanDateParts(cur).dateStr;
            if (!dates.includes(ds)) dates.push(ds);
          }
          activeYear = y2;
          prevMonth = m2;
          continue;
        }
      }
      const singleM = tk.match(/(?:(20\d{2})\/)?(\d{1,2})\/(\d{1,2})/);
      if (singleM) {
        let y = singleM[1] ? Number(singleM[1]) : activeYear;
        const mo = Number(singleM[2]);
        const da = Number(singleM[3]);
        if (mo < 1 || mo > 12 || da < 1 || da > 31) continue;
        if (!singleM[1] && prevMonth > 0 && mo < prevMonth) y += 1;
        activeYear = y;
        prevMonth = mo;
        const ds = `${y}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`;
        if (!dates.includes(ds)) dates.push(ds);
      }
    }
    if (!dates.length) continue;

    const totalShows = dates.length;
    for (let idx = 0; idx < dates.length; idx += 1) {
      const ds = dates[idx];
      const startTime = '19:30';
      const startMs = parseTaiwanDateTimeToMs(ds, startTime);
      const endMs = startMs ? startMs + venue.typicalDurationMin * 60000 : null;
      if (!startMs || endMs < nowMs - 3600000) continue;
      const disp = buildDispersalRange(endMs);
      const isIntl = isInternationalArtistHint(showName);
      events.push({
        id: `arena_${sha1Short(`${ds}|${showName}`, 10)}`,
        sourceKey: 'taipei_arena',
        title: totalShows > 1 ? `${showName}（第 ${idx + 1}/${totalShows} 場）` : showName,
        category: 'concert',
        categoryLabel: isIntl ? '🌍 國際級萬人演唱會' : '🎤 萬人大型演唱會',
        isInternational: isIntl,
        venueId: venue.id,
        venueName: venue.name,
        city: venue.city,
        region: venue.region,
        lat: venue.lat,
        lon: venue.lon,
        estCrowd: venue.capacity,
        surgeTier: venue.surgeTier,
        dateStr: ds,
        startTime,
        startMs,
        endMs,
        estDispersalTime: disp.estDispersalTime,
        dispersalWindow: disp.dispersalWindow,
        primaryStation: venue.primaryStation,
        affectedLines: venue.affectedLines,
        congestedRoads: venue.congestedRoads,
        bypassTip: venue.bypassTip,
        camKeywords: venue.camKeywords,
        url: fullUrl,
        sourceLabel: '臺北小巨蛋官方檔期'
      });
    }
  }
  return events;
}

// B. 文化部全國藝文 Open Data（回報各分類狀態、修正 23:59 佔位時間、精準各廳席次與跨夜演出）
async function fetchCultureMinistryMajorEvents(nowMs) {
  const urls = [
    { key: 'cat17', cat: 'concert', label: '🎤 演唱會', url: 'https://cloud.culture.tw/frontsite/trans/SearchShowAction.do?method=doFindTypeJ&category=17' },
    { key: 'cat1', cat: 'music', label: '🎼 音樂會', url: 'https://cloud.culture.tw/frontsite/trans/SearchShowAction.do?method=doFindTypeJ&category=1' },
    { key: 'cat6', cat: 'expo', label: '🏛️ 大型展覽', url: 'https://cloud.culture.tw/frontsite/trans/SearchShowAction.do?method=doFindTypeJ&category=6' }
  ];
  const results = await Promise.allSettled(urls.map(async (u) => {
    const res = await safeFetch(u.url, { timeoutMs: 10000 });
    if (!res.ok) throw new Error(`HTTP_${res.status}`);
    return { ...u, items: JSON.parse(res.text) };
  }));

  const events = [];
  const catStatuses = [];
  const seenKey = new Set();
  const maxFutureMs = nowMs + 45 * 86400000;
  const todayStr = getTaiwanDateParts(nowMs).dateStr;

  for (let i = 0; i < results.length; i += 1) {
    const r = results[i];
    const meta = urls[i];
    if (r.status !== 'fulfilled' || !Array.isArray(r.value.items)) {
      catStatuses.push(`${meta.key}:ERR(${r.reason?.message || 'fail'})`);
      continue;
    }
    const { cat, label, items } = r.value;
    let keptInCat = 0;
    for (const item of items) {
      const title = String(item.title || '').replace(/\s+/g, ' ').trim();
      if (!title) continue;
      const showInfos = Array.isArray(item.showInfo) ? item.showInfo : [];
      for (const si of showInfos) {
        const locName = String(si.locationName || '').trim();
        const locAddr = String(si.location || '').trim();
        // 嚴格僅以真實場館名稱與地址比對，避免活動標題誤觸他館關鍵字，亦防止「高雄市音樂館演奏廳」錯配為台北兩廳院
        const venue = matchMajorVenue(`${locName} ${locAddr}`);
        if (!venue) continue;

        const timeRaw = String(si.time || '').trim();
        const endRaw = String(si.endTime || '').trim();
        const sm = timeRaw.match(/(\d{4})[\/.-](\d{1,2})[\/.-](\d{1,2})\s*(\d{1,2}:\d{2})?/);
        if (!sm) continue;
        let ds = `${sm[1]}-${String(Number(sm[2])).padStart(2, '0')}-${String(Number(sm[3])).padStart(2, '0')}`;
        const startTime = sm[4] ? sm[4].padStart(5, '0') : venue.typicalStart;
        let startMs = parseTaiwanDateTimeToMs(ds, startTime);
        if (!startMs) continue;

        const em = endRaw.match(/(\d{4})[\/.-](\d{1,2})[\/.-](\d{1,2})\s*(\d{1,2}:\d{2})?/);
        const eds = em ? `${em[1]}-${String(Number(em[2])).padStart(2, '0')}-${String(Number(em[3])).padStart(2, '0')}` : '';
        const endClock = em?.[4] ? em[4].padStart(5, '0') : '';
        let fullEndMs = eds ? parseTaiwanDateTimeToMs(eds, endClock || '18:00') : null;

        // 短期多日大展（<= 14 天，如南港展覽館／青埔會展中心）若正值展期進行中，同步投影今日開閉館時間
        if (cat === 'expo' && fullEndMs && startMs < nowMs && fullEndMs >= nowMs && (fullEndMs - startMs) <= 14 * 86400000) {
          ds = todayStr;
          startMs = parseTaiwanDateTimeToMs(todayStr, startTime || '10:00');
          const dailyCloseClock = (endClock && endClock < '23:55' && endClock > (startTime || '10:00')) ? endClock : '18:00';
          fullEndMs = parseTaiwanDateTimeToMs(todayStr, dailyCloseClock);
        }
        if (startMs > maxFutureMs) continue;

        let endMs = null;
        const isNewYearEveLate = ds.endsWith('-12-31') && startTime >= '20:00';
        const isPlaceholder2359 = endClock && (endClock >= '23:55') && !isNewYearEveLate;
        if (fullEndMs && !isPlaceholder2359 && fullEndMs > startMs) {
          const durHrs = (fullEndMs - startMs) / 3600000;
          // 單場演出合理時長 <= 5 小時（跨年晚場容許 <= 16 小時）；展覽容許 <= 12 小時
          const maxHrs = cat === 'expo' ? 12 : (isNewYearEveLate ? 16 : 5);
          if (durHrs <= maxHrs) endMs = fullEndMs;
        }
        if (!endMs || endMs <= startMs) {
          endMs = startMs + venue.typicalDurationMin * 60000;
        }
        if (endMs < nowMs - 3600000) continue;

        const dedupKey = `${venue.id}|${ds}|${startTime}|${title.slice(0, 24)}`;
        if (seenKey.has(dedupKey)) continue;
        seenKey.add(dedupKey);

        const disp = buildDispersalRange(endMs);
        const isIntl = isInternationalArtistHint(title);
        const estCrowd = estimateHallCapacity(venue, locName);

        events.push({
          id: `cul_${sha1Short(`${item.UID || ''}|${ds}|${startTime}|${venue.id}`, 10)}`,
          sourceKey: 'culture_opendata',
          title,
          category: cat,
          categoryLabel: isIntl ? `🌍 國際演出 ‧ ${label}` : label,
          isInternational: isIntl,
          venueId: venue.id,
          venueName: locName || venue.name,
          city: venue.city,
          region: venue.region,
          lat: venue.lat,
          lon: venue.lon,
          estCrowd,
          surgeTier: estCrowd >= 15000 ? 'high' : (estCrowd >= 1800 ? 'medium' : 'low'),
          dateStr: ds,
          startTime,
          startMs,
          endMs,
          estDispersalTime: disp.estDispersalTime,
          dispersalWindow: disp.dispersalWindow,
          primaryStation: venue.primaryStation,
          affectedLines: venue.affectedLines,
          congestedRoads: venue.congestedRoads,
          bypassTip: venue.bypassTip,
          camKeywords: venue.camKeywords,
          url: normalizeHttpUrl(item.sourceWebPromote || item.webSales, venue.officialUrl),
          sourceLabel: '文化部全國展演官方資料'
        });
        keptInCat += 1;
      }
    }
    catStatuses.push(`${meta.key}:OK(${keptInCat}/${items.length})`);
  }
  return { events, catStatuses };
}

// C. 指標超大場館即時快訊（各查詢組獨立配額、優先歸屬查詢場館、2-gram 去重並過濾 Facebook 與已過期活動）
function isExpiredHeadlineDate(title, nowMs) {
  const tw = getTaiwanDateParts(nowMs);
  // 僅針對明確寫出單一日期（如「11/28演唱會有哪些」「11/26開賣」且無未來年份字樣）檢查是否已早於今日超過 2 天
  if (/202[789]|明年|27年/.test(title)) return false;
  const m = title.match(/(?<!\d)(\d{1,2})\/(\d{1,2})(?!\d)/);
  if (!m) return false;
  const mo = Number(m[1]);
  const da = Number(m[2]);
  if (mo < 1 || mo > 12 || da < 1 || da > 31) return false;
  // 若目前為 11/12 月且新聞寫 1–4 月，視為明年檔期（非過期）
  if (tw.month >= 10 && mo <= 4) return false;
  const candMs = parseTaiwanDateTimeToMs(`${tw.year}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`, '23:59');
  if (!candMs) return false;
  return (nowMs - candMs) > 2 * 86400000 && /(演唱會有哪些|倒數|開賣|搶票|登場|開唱)/.test(title);
}

async function fetchMegaVenueNewsIntel(nowMs) {
  const queries = [
    {
      key: 'dome',
      quota: 6,
      preferredVenueIds: ['taipei-dome', 'taipei-arena'],
      url: 'https://news.google.com/rss/search?q=(%E5%A4%A7%E5%B7%A8%E8%9B%8B+%E6%BC%94%E5%94%B1%E6%9C%83+OR+%E5%A4%A7%E5%B7%A8%E8%9B%8B+%E7%90%83%E8%B3%BD+OR+%E5%A4%A7%E5%B7%A8%E8%9B%8B+%E9%96%8B%E5%94%B1)+when:12d&hl=zh-TW&gl=TW&ceid=TW:zh-Hant'
    },
    {
      key: 'kh_mega',
      quota: 5,
      preferredVenueIds: ['kaohsiung-national-stadium', 'kaohsiung-arena', 'kmc-kaohsiung'],
      url: 'https://news.google.com/rss/search?q=(%E9%AB%98%E9%9B%84%E4%B8%96%E9%81%8B+%E6%BC%94%E5%94%B1%E6%9C%83+OR+%E9%AB%98%E9%9B%84%E5%B7%A8%E8%9B%8B+%E6%BC%94%E5%94%B1%E6%9C%83)+when:12d&hl=zh-TW&gl=TW&ceid=TW:zh-Hant'
    },
    {
      key: 'taoyuan_qingpu',
      quota: 5,
      preferredVenueIds: ['taoyuan-qingpu-hub', 'linkou-arena'],
      url: 'https://news.google.com/rss/search?q=(%E6%A1%83%E5%9C%92%E6%A3%92%E7%90%83%E5%A0%B4+OR+%E6%A1%83%E5%9C%92%E6%9C%83%E5%B1%95%E4%B8%AD%E5%BF%83+OR+%E6%9E%97%E5%8F%A3%E9%AB%94%E8%82%B2%E9%A4%A8)+(%E6%BC%94%E5%94%B1%E6%9C%83+OR+%E7%90%83%E8%B3%BD+OR+%E5%B1%95%E8%A6%BD)+when:14d&hl=zh-TW&gl=TW&ceid=TW:zh-Hant'
    }
  ];

  const items = [];
  const topicBuckets = new Map();
  const sourcesTried = [];

  for (let i = 0; i < queries.length; i += 1) {
    const q = queries[i];
    if (i > 0) await sleep(850);
    try {
      const res = await safeFetch(q.url, { timeoutMs: 8500 });
      if (!res.ok) {
        sourcesTried.push(`${q.key}:HTTP_${res.status}`);
        continue;
      }
      const parsed = parseRssBasic(res.text, 14)
        .sort((a, b) => (Date.parse(b.publishedAt || '') || 0) - (Date.parse(a.publishedAt || '') || 0));
      let kept = 0;
      for (const it of parsed) {
        if (kept >= q.quota) break;
        if (/^Facebook$/i.test(it.source)) continue;
        if (!/大巨蛋|小巨蛋|世運|高雄巨蛋|棒球場|會展中心|林口體育館|林口演唱會|演唱會|開唱|球賽|交響|音樂祭/.test(it.title)) continue;
        if (/Buffet|自助餐|房價|建案|政治|藍綠|選舉|詐騙|罷免/.test(it.title)) continue;

        // 過濾超過 2 天前之已結束回顧、歷史舊聞或過期 MM/DD 懶人包
        const pubMs = Date.parse(it.publishedAt || '');
        const ageDays = Number.isFinite(pubMs) ? (nowMs - pubMs) / 86400000 : 0;
        if (ageDays > 2 && /(今登場|第二天|昨晚|完美落幕|嗨唱三場|高清照曝光|燈海全亮起|圓滿落幕|嗨翻|熱力開唱|倒數1週|20多年前|結緣)/.test(it.title)) continue;
        if (isExpiredHeadlineDate(it.title, nowMs)) continue;

        // 優先比對該查詢組所屬場館（避免高雄世運＋大巨蛋雙館新聞全被大巨蛋搶走），再退回全部場館
        const titleLower = it.title.toLowerCase();
        let venue = null;
        for (const prefId of q.preferredVenueIds) {
          const cand = MAJOR_VENUES.find((v) => v.id === prefId);
          if (cand && cand.keywords.some((kw) => titleLower.includes(kw.toLowerCase()))) {
            venue = cand;
            break;
          }
        }
        if (!venue) venue = matchMajorVenue(it.title);
        if (!venue) continue;

        // 2-gram 相似度去重（跨媒體轉載同一則新聞只保留最新 1 篇）
        if (items.some((ex) => titleSimilarity2Gram(ex.title, it.title) >= 0.42)) continue;

        // 主題聚類去重（同場館同藝人／活動關鍵詞最多保留 2 則，防止拾光祭或單一藝人洗版）
        const artistMatch = it.title.match(/(拾光祭|BTS|IU|蔡依林|Jolin|A-Lin|F✦FOREVER|恆星之城|頑童|MJ116|田馥甄|劉若英|五月天|周杰倫|阿信|張震嶽|Stray\s*Kids|LE\s*SSERAFIM|TWICE|BLACKPINK|Mr\.?\s*Children|KATSEYE|MAMAMOO|RBW|I-dle|台日交流賽)/i);
        const clusterKey = `${venue.id}::${artistMatch ? artistMatch[1].toLowerCase().replace(/\s+/g, '') : it.title.slice(0, 14).toLowerCase()}`;
        const cnt = topicBuckets.get(clusterKey) || 0;
        if (cnt >= 2) continue;
        topicBuckets.set(clusterKey, cnt + 1);

        items.push({
          id: `vnews_${sha1Short(it.url || it.title, 10)}`,
          title: it.title,
          url: it.url,
          source: it.source,
          publishedAt: it.publishedAt,
          venueId: venue.id,
          venueName: venue.name,
          city: venue.city,
          region: venue.region,
          estCrowd: venue.capacity,
          isInternational: isInternationalArtistHint(it.title)
        });
        kept += 1;
      }
      sourcesTried.push(`${q.key}:OK(${kept})`);
    } catch (err) {
      sourcesTried.push(`${q.key}:ERR(${err.message})`);
    }
  }
  items.sort((a, b) => (Date.parse(b.publishedAt || '') || 0) - (Date.parse(a.publishedAt || '') || 0));
  return { items: items.slice(0, 16), sourcesTried };
}

function buildVenuesWithStats(eventsList, venueNews) {
  return MAJOR_VENUES.map((v) => {
    const vEvents = eventsList.filter((e) => e.venueId === v.id);
    const vNews = venueNews.filter((n) => n.venueId === v.id);
    const activeEvent = vEvents.find((e) => e.surgeNow) || vEvents[0] || null;
    return {
      ...v,
      upcomingCount: vEvents.length,
      newsCount: vNews.length,
      surgeNow: Boolean(vEvents.some((e) => e.surgeNow)),
      nextEvent: activeEvent ? {
        id: activeEvent.id,
        title: activeEvent.title,
        dateStr: activeEvent.dateStr,
        startTime: activeEvent.startTime,
        dispersalWindow: activeEvent.dispersalWindow,
        phase: activeEvent.phase,
        phaseLabel: activeEvent.phaseLabel
      } : null
    };
  });
}

async function fetchTaiwanEventSurgeRadar(nowMs = Date.now(), prevEventsSnap = null) {
  const sourcesTried = [];
  const [arenaRes, culRes, newsRes] = await Promise.allSettled([
    fetchTaipeiArenaOfficialEvents(nowMs),
    fetchCultureMinistryMajorEvents(nowMs),
    fetchMegaVenueNewsIntel(nowMs)
  ]);

  let arenaEvents = [];
  if (arenaRes.status === 'fulfilled') {
    arenaEvents = arenaRes.value;
    sourcesTried.push(`taipei_arena:OK(${arenaEvents.length})`);
  } else {
    sourcesTried.push(`taipei_arena:ERR(${arenaRes.reason?.message || 'fail'})`);
  }

  let culEvents = [];
  if (culRes.status === 'fulfilled') {
    culEvents = culRes.value.events;
    sourcesTried.push(`culture_opendata:OK(${culEvents.length})[${culRes.value.catStatuses.join(',')}]`);
  } else {
    sourcesTried.push(`culture_opendata:ERR(${culRes.reason?.message || 'fail'})`);
  }

  // 分來源前版保留合併保護（避免上游文化部跨月瞬減或小巨蛋暫斷洗掉今日有效場次）
  const prevAll = Array.isArray(prevEventsSnap?.events) ? prevEventsSnap.events : [];
  if (arenaEvents.length === 0) {
    const prevArena = prevAll.filter((e) => (e.sourceKey === 'taipei_arena' || String(e.id || '').startsWith('arena_')) && e.endMs && e.endMs >= nowMs - 3600000);
    if (prevArena.length > 0) {
      arenaEvents = prevArena;
      sourcesTried.push(`taipei_arena_carried:OK(${prevArena.length})`);
    }
  }
  const prevCulValid = prevAll.filter((e) => (e.sourceKey === 'culture_opendata' || String(e.id || '').startsWith('cul_')) && e.endMs && e.endMs >= nowMs - 3600000);
  if (prevCulValid.length >= 10 && culEvents.length < Math.floor(prevCulValid.length * 0.5)) {
    const freshIds = new Set(culEvents.map((e) => e.id));
    let mergedCnt = 0;
    for (const oldEv of prevCulValid) {
      if (!freshIds.has(oldEv.id)) {
        // 同步修正舊快取中的場館席次與 23:59 佔位值
        const v = MAJOR_VENUES.find((x) => x.id === oldEv.venueId);
        const fixedCrowd = v ? estimateHallCapacity(v, oldEv.venueName) : oldEv.estCrowd;
        culEvents.push({ ...oldEv, estCrowd: fixedCrowd });
        mergedCnt += 1;
      }
    }
    if (mergedCnt > 0) sourcesTried.push(`culture_carried:OK(+${mergedCnt})`);
  }

  let venueNews = [];
  if (newsRes.status === 'fulfilled') {
    venueNews = newsRes.value.items;
    sourcesTried.push(...newsRes.value.sourcesTried);
  } else {
    sourcesTried.push(`venue_news:ERR(${newsRes.reason?.message || 'fail'})`);
  }
  if (venueNews.length === 0 && Array.isArray(prevEventsSnap?.venueNews) && prevEventsSnap.venueNews.length > 0) {
    venueNews = prevEventsSnap.venueNews;
  }

  // 萬人巨蛋場次專屬保底配額，避免數十場小型音樂會擠掉小巨蛋演唱會！
  const allCombined = [...arenaEvents, ...culEvents]
    .map((ev) => ({ ...ev, ...computeEventLivePhase(ev, nowMs) }))
    .filter((ev) => ev.phase !== 'ended');

  const sortEvents = (a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    if ((a.startMs || 0) !== (b.startMs || 0)) return (a.startMs || 0) - (b.startMs || 0);
    return (b.estCrowd || 0) - (a.estCrowd || 0);
  };

  const megaBucket = allCombined.filter((e) => (e.estCrowd || 0) >= 10000).sort(sortEvents).slice(0, 30);
  const megaIds = new Set(megaBucket.map((e) => e.id));
  const normalBucket = allCombined.filter((e) => !megaIds.has(e.id)).sort(sortEvents).slice(0, 45);
  const enriched = [...megaBucket, ...normalBucket].sort(sortEvents);

  const todayStr = getTaiwanDateParts(nowMs).dateStr;
  return {
    ok: enriched.length > 0 || venueNews.length > 0,
    sourcesTried,
    updatedAt: new Date(nowMs).toISOString(),
    totalUpcoming: enriched.length,
    surgeNowCount: enriched.filter((e) => e.surgeNow).length,
    todayCount: enriched.filter((e) => e.dateStr === todayStr).length,
    megaUpcomingCount: enriched.filter((e) => (e.estCrowd || 0) >= 10000).length,
    venues: buildVenuesWithStats(enriched, venueNews),
    events: enriched,
    venueNews
  };
}

// ============================================================================
// 六、全域戰情警報合成、即時重算與安全原子寫檔
// ============================================================================

function buildLiveTacticalAlerts(sky, cruise, events, nowMs = Date.now()) {
  const alerts = [];

  const activeEvs = (events.events || []).filter((e) => e.surgeNow || e.phase === 'today').slice(0, 3);
  for (const ev of activeEvs) {
    alerts.push({
      level: ev.phase === 'dispersing' ? 'critical' : (ev.surgeNow ? 'warn' : 'info'),
      type: 'event',
      targetId: ev.id,
      icon: ev.phase === 'dispersing' ? '🚨' : '🎤',
      title: `${ev.venueName}：${ev.phaseLabel}`,
      detail: `${ev.title}（預估 ${Number(ev.estCrowd || 0).toLocaleString('en-US')} 人 ‧ 散場尖峰 ${ev.dispersalWindow} ‧ 影響 ${ev.primaryStation}）`
    });
  }

  const topCruises = (cruise.arrivals || []).slice(0, 2);
  for (const c of topCruises) {
    const clockSpan = c.arrivalDate === c.departureDate
      ? `${c.arrivalTime}–${c.departureTime}`
      : `${c.arrivalDate.slice(5)} ${c.arrivalTime}～${c.departureDate.slice(5)} ${c.departureTime}`;
    alerts.push({
      level: c.status === 'docked' || c.surgeLevel === 'extreme' ? 'warn' : 'info',
      type: 'cruise',
      targetId: c.id,
      icon: '🚢',
      title: `${c.portName} ${c.statusLabel}：${c.shipName}`,
      detail: `${c.mode}（${c.berth} ‧ ${clockSpan} ‧ 約 ${c.estPassengers.toLocaleString('en-US')} 人），外溢熱區：${c.spilloverSpots.slice(0, 3).join('／')}`
    });
  }

  if (sky && sky.totalInTaiwanFir > 0) {
    const skyUpdMs = Date.parse(sky.updatedAt || '');
    const isStaleSky = Number.isFinite(skyUpdMs) && (nowMs - skyUpdMs) > 15 * 60000;
    const staleClock = isStaleSky ? getTaiwanDateParts(skyUpdMs).clockStr : '';
    const lowest = (sky.aircraft || []).find((a) => a.phase === 'approach' && a.distToAirportKm <= 70) ||
      (sky.aircraft || []).find((a) => a.isNearQingpu) ||
      sky.aircraft[0];
    alerts.push({
      level: isStaleSky ? 'info' : 'live',
      type: 'aircraft',
      targetId: lowest ? lowest.hex : '',
      icon: '✈️',
      title: isStaleSky
        ? `台灣空域快照（${staleClock} 偵測 ${sky.totalInTaiwanFir} 架航機 ‧ 青埔 ${sky.nearQingpuCount} 架）`
        : `台灣空域即時偵測 ${sky.totalInTaiwanFir} 架航機（桃園青埔空中 ${sky.nearQingpuCount} 架 ‧ 進場降落 ${sky.approachingCount} 架）`,
      detail: lowest
        ? `重點追蹤：${lowest.flag} ${lowest.iataFlightNo} ${lowest.airline}（${lowest.phaseLabel} ‧ 高度 ${lowest.altFt !== null ? `${lowest.altFt.toLocaleString('en-US')} ft` : '低空'} ‧ 距 ${lowest.nearestAirportName} ${lowest.distToAirportKm} km）`
        : '持續透過公開 ADS-B 雷達監測台灣空域'
    });
  }

  const megaNext = (events.events || []).find((e) => !e.surgeNow && e.phase !== 'today' && (e.estCrowd || 0) >= 10000);
  if (megaNext) {
    alerts.push({
      level: 'info',
      type: 'event',
      targetId: megaNext.id,
      icon: '🏟️',
      title: `近期萬人爆量預告：${megaNext.dateStr.slice(5)} ${megaNext.venueName}`,
      detail: `${megaNext.title}（${megaNext.estCrowd.toLocaleString('en-US')} 人 ‧ 預估散場 ${megaNext.dispersalWindow}）`
    });
  }

  return alerts;
}

function rehydrateSnapshotTimings(snap, nowMs = Date.now()) {
  if (!snap || typeof snap !== 'object') return snap;
  const tw = getTaiwanDateParts(nowMs);
  const arrivals = (Array.isArray(snap.cruise?.arrivals) ? snap.cruise.arrivals : [])
    .map((c) => ({ ...c, ...computeCruiseLiveStatus(c, nowMs) }))
    .filter((c) => c.status !== 'departed')
    .sort((a, b) => (b.priority || 0) - (a.priority || 0) || (a.arrivalMs || 0) - (b.arrivalMs || 0));

  const peak = computeCruisePeakDay(arrivals);
  const cruise = {
    ...(snap.cruise || {}),
    upcomingCount: arrivals.length,
    dockedNowCount: arrivals.filter((c) => c.status === 'docked').length,
    totalEstPassengers: arrivals.reduce((s, c) => s + (c.estPassengers || 0), 0),
    peakDayDate: peak.peakDayDate,
    peakDayPassengers: peak.peakDayPassengers,
    peakDayShipCount: peak.peakDayShipCount,
    arrivals,
    ports: buildPortsSummary(arrivals)
  };

  const todayStr = tw.dateStr;
  const evList = (Array.isArray(snap.events?.events) ? snap.events.events : [])
    .map((ev) => ({ ...ev, ...computeEventLivePhase(ev, nowMs) }))
    .filter((ev) => ev.phase !== 'ended')
    .sort((a, b) => {
      if ((b.priority || 0) !== (a.priority || 0)) return (b.priority || 0) - (a.priority || 0);
      if ((a.startMs || 0) !== (b.startMs || 0)) return (a.startMs || 0) - (b.startMs || 0);
      return (b.estCrowd || 0) - (a.estCrowd || 0);
    });
  const venueNews = Array.isArray(snap.events?.venueNews) ? snap.events.venueNews : [];
  const events = {
    ...(snap.events || {}),
    totalUpcoming: evList.length,
    surgeNowCount: evList.filter((e) => e.surgeNow).length,
    todayCount: evList.filter((e) => e.dateStr === todayStr).length,
    megaUpcomingCount: evList.filter((e) => (e.estCrowd || 0) >= 10000).length,
    events: evList,
    venues: buildVenuesWithStats(evList, venueNews)
  };

  return {
    ...snap,
    taiwanClock: `${tw.dateStr} ${tw.clockStr}`,
    cruise,
    events,
    alerts: buildLiveTacticalAlerts(snap.sky || {}, cruise, events, nowMs)
  };
}

const skySnapshotDiskCache = { mtimeMs: -1, size: -1, data: null };

function readSnapshotSafe() {
  try {
    if (!fs.existsSync(SNAPSHOT_FILE)) return null;
    const st = fs.statSync(SNAPSHOT_FILE);
    if (skySnapshotDiskCache.mtimeMs === st.mtimeMs && skySnapshotDiskCache.size === st.size && skySnapshotDiskCache.data) {
      return skySnapshotDiskCache.data;
    }
    const parsed = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'));
    skySnapshotDiskCache.mtimeMs = st.mtimeMs;
    skySnapshotDiskCache.size = st.size;
    skySnapshotDiskCache.data = parsed;
    return parsed;
  } catch (_) {
    return null;
  }
}

function writeSnapshotAtomic(data) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const rand = crypto.randomBytes(4).toString('hex');
  const tmpFile = `${SNAPSHOT_FILE}.tmp.${process.pid}.${Date.now()}.${rand}`;
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(data), 'utf8');
    fs.renameSync(tmpFile, SNAPSHOT_FILE);
  } catch (err) {
    try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch (_) {}
    throw err;
  }
}

async function buildSkyPulseSnapshot(options = {}) {
  const nowMs = Date.now();
  const prev = readSnapshotSafe();

  const [skyRes, cruiseRes, eventRes] = await Promise.allSettled([
    fetchTaiwanSkyRadar(),
    fetchTaiwanCruiseRadar(nowMs),
    fetchTaiwanEventSurgeRadar(nowMs, prev?.events || null)
  ]);

  const sky = (skyRes.status === 'fulfilled' && skyRes.value.ok)
    ? skyRes.value
    : (prev?.sky || { ok: false, provider: '暫無即時訊號', sourcesTried: [], airportProximityKm: AIRPORT_PROXIMITY_KM, totalInTaiwanFir: 0, approachingCount: 0, lowAltitudeCount: 0, climbingCount: 0, nearQingpuCount: 0, overTaipeiCount: 0, matchedRoutesCount: 0, byAirport: {}, airports: TAIWAN_AIRPORTS, aircraft: [] });

  let cruise = (cruiseRes.status === 'fulfilled' && cruiseRes.value.ok)
    ? cruiseRes.value
    : (prev?.cruise ? rehydrateSnapshotTimings({ cruise: prev.cruise }, nowMs).cruise : { ok: false, sourcesTried: [], upcomingCount: 0, dockedNowCount: 0, totalEstPassengers: 0, ports: Object.values(TAIWAN_CRUISE_PORTS), arrivals: [], news: [] });

  if ((!cruise.arrivals || cruise.arrivals.length === 0) && prev?.cruise?.arrivals?.length > 0) {
    const carried = prev.cruise.arrivals
      .map((c) => ({ ...c, ...computeCruiseLiveStatus(c, nowMs) }))
      .filter((c) => c.status !== 'departed')
      .sort((a, b) => (b.priority || 0) - (a.priority || 0) || (a.arrivalMs || 0) - (b.arrivalMs || 0));
    if (carried.length > 0) {
      const carriedPeak = computeCruisePeakDay(carried);
      cruise = {
        ...cruise,
        ok: true,
        carriedOfficialSchedule: true,
        upcomingCount: carried.length,
        dockedNowCount: carried.filter((c) => c.status === 'docked').length,
        totalEstPassengers: carried.reduce((s, c) => s + (c.estPassengers || 0), 0),
        peakDayDate: carriedPeak.peakDayDate,
        peakDayPassengers: carriedPeak.peakDayPassengers,
        peakDayShipCount: carriedPeak.peakDayShipCount,
        arrivals: carried,
        ports: buildPortsSummary(carried)
      };
    }
  }

  const events = (eventRes.status === 'fulfilled' && eventRes.value.ok)
    ? eventRes.value
    : (prev?.events ? rehydrateSnapshotTimings({ events: prev.events }, nowMs).events : { ok: false, sourcesTried: [], totalUpcoming: 0, surgeNowCount: 0, todayCount: 0, megaUpcomingCount: 0, venues: MAJOR_VENUES, events: [], venueNews: [] });

  const alerts = buildLiveTacticalAlerts(sky, cruise, events, nowMs);
  const tw = getTaiwanDateParts(nowMs);

  const snapshot = {
    version: '2.0',
    generatedAt: new Date(nowMs).toISOString(),
    taiwanClock: `${tw.dateStr} ${tw.clockStr}`,
    alerts,
    sky,
    cruise,
    events
  };

  if (options.saveSnapshot !== false) {
    try { writeSnapshotAtomic(snapshot); } catch (err) {
      console.warn('[SkyPulse] 快照寫入失敗:', err.message);
    }
  }
  return snapshot;
}

// ============================================================================
// 七、HTTP API 代理處理器（Single-Flight 併發去重、GET/HEAD 限制、無原始錯誤外洩）
// ============================================================================

const memCache = {
  overview: { data: null, expireAt: 0 },
  aircraft: { data: null, expireAt: 0 },
  overviewInFlight: null,
  aircraftInFlight: null,
  lastForceMs: 0
};

function sendJson(req, res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  }, extraHeaders || {}));
  if (req.method === 'HEAD') { res.end(); return; }
  res.end(body);
}

function guardReadMethod(req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { Allow: 'GET, HEAD, OPTIONS' });
    res.end();
    return false;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(req, res, 405, { success: false, error: '僅支援 GET／HEAD 請求' }, { Allow: 'GET, HEAD, OPTIONS' });
    return false;
  }
  return true;
}

async function handleOverviewApi(req, res, parsedUrl) {
  if (!guardReadMethod(req, res)) return;
  const now = Date.now();
  const wantRefresh = parsedUrl?.searchParams?.get('refresh') === '1';
  const canForce = wantRefresh && (now - memCache.lastForceMs >= 60000);

  if (!canForce && memCache.overview.data && now < memCache.overview.expireAt) {
    const fresh = rehydrateSnapshotTimings(memCache.overview.data, now);
    sendJson(req, res, 200, { success: true, cached: true, ...fresh });
    return;
  }

  try {
    if (canForce) memCache.lastForceMs = now;
    if (!memCache.overviewInFlight) {
      // HTTP API 查詢不主動覆寫磁碟快照，僅由排程同步腳本落盤，避免事件迴圈同步 I/O 阻塞與汙染工作區
      memCache.overviewInFlight = buildSkyPulseSnapshot({ saveSnapshot: false })
        .then((snap) => {
          const anyOk = Boolean(snap.sky?.ok || snap.cruise?.ok || snap.events?.ok);
          memCache.overview = { data: snap, expireAt: Date.now() + (anyOk ? 90000 : 15000) };
          if (snap.sky?.ok) {
            memCache.aircraft = { data: snap.sky, expireAt: Date.now() + 12000 };
          }
          return snap;
        })
        .finally(() => { memCache.overviewInFlight = null; });
    }
    const snap = await memCache.overviewInFlight;
    sendJson(req, res, 200, { success: true, cached: false, ...snap });
  } catch (err) {
    console.warn('[SkyPulse] overview API 失敗:', err.message);
    const disk = readSnapshotSafe();
    if (disk) {
      const fresh = rehydrateSnapshotTimings(disk, Date.now());
      sendJson(req, res, 200, { success: true, cached: true, fallbackDisk: true, ...fresh });
      return;
    }
    sendJson(req, res, 502, { success: false, error: '暫時無法載入海空與散場雷達資料' });
  }
}

async function handleAircraftApi(req, res) {
  if (!guardReadMethod(req, res)) return;
  const now = Date.now();
  if (memCache.aircraft.data && now < memCache.aircraft.expireAt) {
    sendJson(req, res, 200, { success: true, cached: true, sky: memCache.aircraft.data });
    return;
  }
  try {
    if (!memCache.aircraftInFlight) {
      memCache.aircraftInFlight = fetchTaiwanSkyRadar()
        .then((sky) => {
          if (sky.ok) {
            memCache.aircraft = { data: sky, expireAt: Date.now() + 12000 };
            if (memCache.overview.data) {
              memCache.overview.data.sky = sky;
              memCache.overview.data.alerts = buildLiveTacticalAlerts(sky, memCache.overview.data.cruise || {}, memCache.overview.data.events || {}, Date.now());
            }
          }
          return sky;
        })
        .finally(() => { memCache.aircraftInFlight = null; });
    }
    const sky = await memCache.aircraftInFlight;
    // 若即時雙源皆無訊號，優雅回退至舊快取或磁碟快照，絕不回傳空陣列清空雷達圖
    if (!sky || !sky.ok) {
      const fallback = memCache.aircraft.data || readSnapshotSafe()?.sky;
      if (fallback && Array.isArray(fallback.aircraft) && fallback.aircraft.length > 0) {
        sendJson(req, res, 200, { success: true, cached: true, fallbackDisk: true, sky: fallback });
        return;
      }
    }
    sendJson(req, res, 200, { success: true, cached: false, sky });
  } catch (err) {
    console.warn('[SkyPulse] aircraft API 失敗:', err.message);
    const disk = readSnapshotSafe();
    if (disk?.sky) {
      sendJson(req, res, 200, { success: true, cached: true, fallbackDisk: true, sky: disk.sky });
      return;
    }
    sendJson(req, res, 502, { success: false, error: '暫時無法取得台灣空域即時航機資料' });
  }
}

module.exports = {
  buildSkyPulseSnapshot,
  fetchTaiwanSkyRadar,
  fetchTaiwanCruiseRadar,
  fetchTaiwanEventSurgeRadar,
  rehydrateSnapshotTimings,
  handleOverviewApi,
  handleAircraftApi,
  readSnapshotSafe,
  SNAPSHOT_FILE
};
