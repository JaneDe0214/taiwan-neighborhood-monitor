/**
 * 台灣在地外國人動態資訊頁 × 即時台灣旅遊景點瀏覽器 - 核心多源聚合與推論引擎
 *
 * 技術規範：
 * - 零外部 NPM 相依套件 (Pure Node.js 24，僅使用內建模組與全域 fetch / AbortSignal)
 * - 嚴禁使用假資料冒充即時資料；所有動態與作者足跡皆來自真實公開端點
 * - 單一上游異常時誠實回報 sources[].ok = false，並優雅降級保留既有快取
 * - 完整資安防護：防 SSRF (含重新導向跳轉重驗與 IPv4-mapped IPv6)、有界快取防記憶體膨脹、
 *   圖片代理網域白名單 + Magic Bytes 驗證、BYOK API Key 嚴禁寫入日誌或磁碟
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns').promises;
const foreignPulseIntel = require('./foreign-pulse-intel.js');

// ============================================================================
// 一、外部注入設定與通用安全工具 (SSRF 防護、有界快取、安全 HTTP 抓取)
// ============================================================================

const DEFAULT_BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const WIKIMEDIA_UA = 'TaiwanNeighborhoodMonitor/2.0 (https://github.com/taiwan-neighborhood-monitor; taiwan-live-travel-bot)';

function defaultIsDisallowedRedirectHost(hostname) {
  let h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h.includes('%')) h = h.split('%')[0];
  h = h.replace(/\.+$/, '');
  if (!h) return true;
  if (
    h === 'localhost' ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h.endsWith('.localhost') ||
    h === '::1' ||
    h === '::' ||
    h === '0.0.0.0'
  ) {
    return true;
  }
  // 攔截 IPv4-mapped IPv6（::ffff:...）、IPv4-compatible IPv6（::7f00:1）、NAT64 與 6to4
  if (h.startsWith('::ffff:')) {
    const tail = h.slice(7);
    if (tail.includes('.')) return defaultIsDisallowedRedirectHost(tail);
    const hexParts = tail.split(':');
    if (
      hexParts.length === 2 &&
      /^[0-9a-f]{1,4}$/.test(hexParts[0]) &&
      /^[0-9a-f]{1,4}$/.test(hexParts[1])
    ) {
      const hi = parseInt(hexParts[0], 16);
      const lo = parseInt(hexParts[1], 16);
      const mappedIpv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return defaultIsDisallowedRedirectHost(mappedIpv4);
    }
    return true;
  }
  if (/^::[0-9a-f]{1,4}:[0-9a-f]{1,4}$/i.test(h) || /^::\d{1,3}(?:\.\d{1,3}){3}$/.test(h)) return true;
  if (/^(?:64:ff9b(?::1)?:|2002:|100::|2001:db8:)/i.test(h)) return true;
  // 攔截 IPv4 私有網段、迴路、鏈路本地、CGNAT (100.64.0.0/10) 與 Multicast/保留網段
  if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|(22[4-9]|23\d|24\d|25[0-5])\.)/.test(h)) {
    return true;
  }
  // 攔截 IPv6 唯一本地 (fc00::/7)、鏈路本地 (fe80::/10)、Multicast (ff00::/8) 與未指定位址
  if (/^(f[cd][0-9a-f]{0,2}:|fe[89ab][0-9a-f]:|ff[0-9a-f]{2}:|0*:0*:0*:0*:0*:0*:0*:[01]$)/i.test(h)) {
    return true;
  }
  return false;
}

function defaultSetBoundedMap(map, key, value, maxEntries = 200) {
  if (map.has(key)) {
    map.delete(key);
  } else {
    while (map.size >= maxEntries) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }
  map.set(key, value);
}

const runtimeConfig = {
  isDisallowedRedirectHost: defaultIsDisallowedRedirectHost,
  setBoundedMap: defaultSetBoundedMap,
  snapshotFilePath: path.resolve(__dirname, '..', 'data', 'foreign-pulse.json')
};

function configure(opts = {}) {
  if (typeof opts.isDisallowedRedirectHost === 'function') {
    runtimeConfig.isDisallowedRedirectHost = opts.isDisallowedRedirectHost;
  }
  if (typeof opts.setBoundedMap === 'function') {
    runtimeConfig.setBoundedMap = opts.setBoundedMap;
  }
  if (typeof opts.snapshotFilePath === 'string' && opts.snapshotFilePath.trim()) {
    runtimeConfig.snapshotFilePath = opts.snapshotFilePath.trim();
  }
  foreignPulseIntel.configure({
    isDisallowedRedirectHost: runtimeConfig.isDisallowedRedirectHost,
    setBoundedMap: runtimeConfig.setBoundedMap,
    snapshotFilePath: runtimeConfig.snapshotFilePath,
    translateTexts,
    getFeedContext: () => getOrRefreshFeed(false)
  });
}

function isHostBlocked(hostname) {
  return defaultIsDisallowedRedirectHost(hostname) || runtimeConfig.isDisallowedRedirectHost(hostname);
}

function assertSafePublicUrl(rawUrl, opts = {}) {
  const allowHttp = Boolean(opts.allowHttp);
  const hostValidator = typeof opts.hostValidator === 'function' ? opts.hostValidator : null;
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch (_) {
    throw new Error('無效的目標網址格式');
  }
  const protoOk = parsed.protocol === 'https:' || (allowHttp && parsed.protocol === 'http:');
  if (!protoOk) {
    throw new Error(`不允許的網路協定: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('網址不可包含帳號或密碼憑證');
  }
  if (isHostBlocked(parsed.hostname)) {
    throw new Error(`禁止存取內網或受限主機: ${parsed.hostname}`);
  }
  if (hostValidator && !hostValidator(parsed)) {
    throw new Error(`目標網域不在允許白名單內: ${parsed.hostname}`);
  }
  return parsed;
}

async function readResponseBufferWithLimit(response, maxBytes) {
  const contentLen = Number(response.headers.get('content-length') || 0);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    throw new Error(`遠端回應大小超過上限 (${Math.round(maxBytes / 1024 / 1024)}MB)`);
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new Error(`遠端回應大小超過上限 (${Math.round(maxBytes / 1024 / 1024)}MB)`);
    }
    return Buffer.from(ab);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch (_) {}
          throw new Error(`遠端回應大小超過上限 (${Math.round(maxBytes / 1024 / 1024)}MB)`);
        }
        chunks.push(Buffer.from(value));
      }
    }
  } finally {
    try { reader.releaseLock(); } catch (_) {}
  }
  return Buffer.concat(chunks, total);
}

const dnsPublicCache = new Map();

async function assertPublicResolvedIps(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) throw new Error('無效的主機名稱');
  if (isHostBlocked(host)) throw new Error(`禁止存取內網或受限主機: ${host}`);
  const now = Date.now();
  const cached = dnsPublicCache.get(host);
  if (cached && now < cached.expireAt) {
    if (!cached.ok) throw new Error(`DNS 解析指向受限內網位址: ${host}`);
    return;
  }
  try {
    const records = await dns.lookup(host, { all: true, verbatim: true });
    if (Array.isArray(records) && records.length > 0) {
      for (const rec of records) {
        if (rec && rec.address && defaultIsDisallowedRedirectHost(rec.address)) {
          runtimeConfig.setBoundedMap(dnsPublicCache, host, { ok: false, expireAt: now + 5 * 60 * 1000 }, 300);
          throw new Error(`DNS 解析指向受限內網位址: ${host}`);
        }
      }
      runtimeConfig.setBoundedMap(dnsPublicCache, host, { ok: true, expireAt: now + 5 * 60 * 1000 }, 300);
    }
  } catch (err) {
    if (/受限內網/.test(err && err.message ? err.message : '')) throw err;
    // 若系統環境無法直接 DNS 解析（例如外部代理環境），退回由 URL 主機名靜態檢查保護
  }
}

function stripSensitiveHeaders(rawHeaders) {
  const out = {};
  for (const [k, v] of Object.entries(rawHeaders || {})) {
    if (/^(authorization|cookie|x-goog-api-key|deepl-auth-key|x-deepl-key|x-google-places-key)$/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}

async function safeFetch(rawUrl, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body = undefined,
    timeoutMs = 7500,
    maxRedirects = 4,
    maxBytes = 4 * 1024 * 1024,
    allowHttp = false,
    hostValidator = null
  } = options;

  let currentParsed = assertSafePublicUrl(rawUrl, { allowHttp, hostValidator });
  let currentUrl = currentParsed.toString();
  let curMethod = method;
  let curBody = body;
  let curHeaders = { ...headers };
  let hops = 0;

  while (true) {
    await assertPublicResolvedIps(currentParsed.hostname);
    const res = await fetch(currentUrl, {
      method: curMethod,
      headers: {
        'User-Agent': DEFAULT_BROWSER_UA,
        ...curHeaders
      },
      body: curBody,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs)
    });

    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.get('location')) {
      try { res.body?.cancel(); } catch (_) {}
      if (hops >= maxRedirects) {
        throw new Error('遠端重新導向次數過多');
      }
      const nextRaw = new URL(res.headers.get('location'), currentUrl).toString();
      const nextParsed = assertSafePublicUrl(nextRaw, { allowHttp, hostValidator });
      if (nextParsed.origin !== currentParsed.origin) {
        curHeaders = stripSensitiveHeaders(curHeaders);
      }
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && curMethod === 'POST')) {
        curMethod = 'GET';
        curBody = undefined;
      }
      currentParsed = nextParsed;
      currentUrl = nextParsed.toString();
      hops += 1;
      continue;
    }

    const buffer = await readResponseBufferWithLimit(res, maxBytes);
    return {
      ok: res.ok,
      status: res.status,
      url: currentUrl,
      headers: res.headers,
      buffer,
      text: () => buffer.toString('utf8'),
      json: () => JSON.parse(buffer.toString('utf8'))
    };
  }
}

function getTaiwanTimeString(dateInput = new Date()) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const t = Number.isNaN(d.getTime()) ? new Date() : d;
  const tw = new Date(t.getTime() + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${tw.getUTCFullYear()}/${pad(tw.getUTCMonth() + 1)}/${pad(tw.getUTCDate())} ${pad(tw.getUTCHours())}:${pad(tw.getUTCMinutes())}:${pad(tw.getUTCSeconds())}`;
}

function sha1Short(str, len = 12) {
  return crypto.createHash('sha1').update(String(str || ''), 'utf8').digest('hex').slice(0, len);
}

function decodeHtmlEntities(input) {
  if (!input) return '';
  const named = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    mdash: '—',
    ndash: '–',
    hellip: '…',
    lsquo: '‘',
    rsquo: '’',
    ldquo: '“',
    rdquo: '”'
  };
  return String(input)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&([a-zA-Z]+);/g, (m, name) => (named[name.toLowerCase()] !== undefined ? named[name.toLowerCase()] : m));
}

function stripHtmlToText(html) {
  if (!html) return '';
  let s = String(html);
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|li|blockquote|h[1-6])>/gi, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  s = decodeHtmlEntities(s);
  s = s.replace(/[ \t\r\f\v]+/g, ' ');
  s = s.replace(/\n[ \t]+/g, '\n').replace(/[ \t]+\n/g, '\n');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

function truncateText(text, maxLen = 420) {
  const s = String(text || '').trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, ms, fallbackValue = null) {
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallbackValue), ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// ============================================================================
// 二、台灣 49 處核心國際熱門景點資料庫 (TAIWAN_SPOTS)
// ============================================================================

const TAIWAN_SPOTS = [
  // -------------------- 北部 (north) --------------------
  {
    id: 'taipei-101',
    name: '台北101',
    enName: 'Taipei 101',
    city: '台北市',
    region: 'north',
    category: '地標觀景',
    lat: 25.033964,
    lon: 121.564472,
    aliases: ['taipei 101', 'taipei101', '台北101', '臺北101', '台北１０１', '타이베이 101', '타이베이101', 'ไทเป 101', 'ไทเป101', 'đài bắc 101', 'xinyi district', '信義商圈', 'din tai fung 101'],
    camKeywords: ['101', '象山', '信義', '市府', '台北'],
    centerHint: 'tw_taipei',
    googleQuery: 'Taipei 101, Xinyi District, Taipei, Taiwan',
    wikiTitle: 'Taipei/Xinyi',
    tags: ['地標', '夜景', '購物', '高樓']
  },
  {
    id: 'ximending',
    name: '西門町',
    enName: 'Ximending',
    city: '台北市',
    region: 'north',
    category: '商圈街區',
    lat: 25.042233,
    lon: 121.507036,
    aliases: ['ximending', 'ximen', '西門町', '西门町', '시먼딩', '시먼', 'ซีเหมินติง', 'tây môn đình', 'red house ximen', '西門紅樓', 'ay-chung flour rice noodle', '阿宗麵線'],
    camKeywords: ['西門', '萬華', '中華路', '北門', '台北'],
    centerHint: 'tw_taipei',
    googleQuery: 'Ximending Walking District, Taipei, Taiwan',
    wikiTitle: 'Taipei/Wanhua',
    tags: ['商圈', '美食', '夜生活', '潮流']
  },
  {
    id: 'jiufen',
    name: '九份老街',
    enName: 'Jiufen Old Street',
    city: '新北市',
    region: 'north',
    category: '山城老街',
    lat: 25.10988,
    lon: 121.84519,
    aliases: ['jiufen', 'jioufen', 'chiufen', '九份', '九分', '지우펀', '지우펀', 'จิ่วเฟิ่น', 'cửu phần', 'amei teahouse', 'a-mei teahouse', '阿妹茶樓', '阿妹茶楼', '豎崎路', '九份老街'],
    camKeywords: ['九份', '瑞芳', '金瓜石', '山城', '新北'],
    centerHint: 'tw_newtaipei',
    googleQuery: 'Jiufen Old Street, Ruifang District, New Taipei, Taiwan',
    wikiTitle: 'Jiufen',
    tags: ['山城', '茶樓', '老街', '夜景']
  },
  {
    id: 'shifen',
    name: '十分老街',
    enName: 'Shifen Old Street',
    city: '新北市',
    region: 'north',
    category: '鐵道天燈',
    lat: 25.04259,
    lon: 121.77688,
    aliases: ['shifen', '十分', '十分老街', '十分瀑布', '十分天燈', '스펀', '스펀폭포', 'ซื่อเฟิ่น', 'thập phần', 'shifen waterfall', 'shifen old street', 'sky lantern taiwan'],
    camKeywords: ['十分', '平溪', '天燈', '新北'],
    centerHint: 'tw_newtaipei',
    googleQuery: 'Shifen Old Street, Pingxi District, New Taipei, Taiwan',
    wikiTitle: 'Pingxi',
    tags: ['天燈', '鐵道', '瀑布', '一日遊']
  },
  {
    id: 'shilin-night-market',
    name: '士林夜市',
    enName: 'Shilin Night Market',
    city: '台北市',
    region: 'north',
    category: '夜市美食',
    lat: 25.08799,
    lon: 121.52414,
    aliases: ['shilin night market', 'shilin', '士林夜市', '士林市場', '스린 야시장', '스린야시장', 'ตลาดกลางคืนซื่อหลิน', 'chợ đêm sĩ lâm'],
    camKeywords: ['士林', '劍潭', '夜市', '台北'],
    centerHint: 'tw_taipei',
    googleQuery: 'Shilin Night Market, Taipei, Taiwan',
    wikiTitle: 'Taipei/Shilin',
    tags: ['夜市', '小吃', '宵夜']
  },
  {
    id: 'raohe-night-market',
    name: '饒河街夜市',
    enName: 'Raohe Street Night Market',
    city: '台北市',
    region: 'north',
    category: '夜市美食',
    lat: 25.05092,
    lon: 121.57756,
    aliases: ['raohe', 'raohe night market', 'raohe street', '饒河', '饒河夜市', '饒河街', '饒河街観光夜市', '라오허제', '라오허', 'ตลาดกลางคืนเหราเหอ', 'chợ đêm nhiễu hà', 'pepper bun raohe', '松山慈祐宮'],
    camKeywords: ['饒河', '松山', '彩虹橋', '台北'],
    centerHint: 'tw_taipei',
    googleQuery: 'Raohe Street Night Market, Songshan, Taipei, Taiwan',
    wikiTitle: 'Taipei/Songshan',
    tags: ['夜市', '胡椒餅', '米其林必比登']
  },
  {
    id: 'ningxia-night-market',
    name: '寧夏夜市',
    enName: 'Ningxia Night Market',
    city: '台北市',
    region: 'north',
    category: '夜市美食',
    lat: 25.05586,
    lon: 121.51531,
    aliases: ['ningxia', 'ningxia night market', '寧夏夜市', '宁夏夜市', '닝샤 야시장', '닝샤야시장', 'ตลาดกลางคืนหนิงเซี่ย', 'chợ đêm ninh hạ'],
    camKeywords: ['寧夏', '大同', '大稻埕', '台北'],
    centerHint: 'tw_taipei',
    googleQuery: 'Ningxia Night Market, Datong District, Taipei, Taiwan',
    wikiTitle: 'Taipei/Datong',
    tags: ['夜市', '傳統小吃', '美食']
  },
  {
    id: 'dadaocheng',
    name: '大稻埕碼頭',
    enName: 'Dadaocheng Wharf',
    city: '台北市',
    region: 'north',
    category: '歷史河岸',
    lat: 25.05664,
    lon: 121.50819,
    aliases: ['dadaocheng', 'dihua street', 'dihua', '大稻埕', '迪化街', '大稻埕碼頭', '다다오청', '디화제', 'ต้าเต้าเฉิง', 'đại đạo trình'],
    camKeywords: ['大稻埕', '碼頭', '迪化', '延平', '台北'],
    centerHint: 'tw_taipei',
    googleQuery: 'Dadaocheng Wharf and Dihua Street, Taipei, Taiwan',
    wikiTitle: 'Taipei/Datong',
    tags: ['夕陽', '歷史街區', '河岸', '文創']
  },
  {
    id: 'beitou',
    name: '北投溫泉',
    enName: 'Beitou Hot Springs',
    city: '台北市',
    region: 'north',
    category: '溫泉自然',
    lat: 25.13694,
    lon: 121.50656,
    aliases: ['beitou', 'xinbeitou', 'thermal valley', '北投', '新北投', '北投溫泉', '地熱谷', '베이터우', 'เป่ยโถว', 'bắc đầu'],
    camKeywords: ['北投', '溫泉', '關渡', '台北'],
    centerHint: 'tw_taipei',
    googleQuery: 'Beitou Hot Spring Museum and Thermal Valley, Taipei, Taiwan',
    wikiTitle: 'Taipei/Beitou',
    tags: ['溫泉', '圖書館', '地熱谷']
  },
  {
    id: 'tamsui',
    name: '淡水老街',
    enName: 'Tamsui Old Street',
    city: '新北市',
    region: 'north',
    category: '海港老街',
    lat: 25.17056,
    lon: 121.43984,
    aliases: ['tamsui', 'danshui', 'fisherman wharf tamsui', '淡水', '淡水老街', '漁人碼頭', '紅毛城', '단수이', 'ตั้นสุ่ย', 'đạm thủy'],
    camKeywords: ['淡水', '漁人碼頭', '八里', '新北'],
    centerHint: 'tw_newtaipei',
    googleQuery: 'Tamsui Old Street and Fisherman Wharf, New Taipei, Taiwan',
    wikiTitle: 'Tamsui',
    tags: ['夕陽', '河口', '老街', '單車']
  },
  {
    id: 'yehliu',
    name: '野柳地質公園',
    enName: 'Yehliu Geopark',
    city: '新北市',
    region: 'north',
    category: '海岸地質',
    lat: 25.20636,
    lon: 121.69049,
    aliases: ['yehliu', 'yeliu', 'queen head taiwan', '野柳', '野柳地質公園', '女王頭', '예류', '예류지질공원', 'เย่หลิว', 'dã liễu'],
    camKeywords: ['野柳', '萬里', '北海岸', '新北'],
    centerHint: 'tw_newtaipei',
    googleQuery: 'Yehliu Geopark, Wanli District, New Taipei, Taiwan',
    wikiTitle: 'North Coast (Taiwan)',
    tags: ['地質公園', '海岸', '北海岸']
  },
  {
    id: 'npm',
    name: '國立故宮博物院',
    enName: 'National Palace Museum',
    city: '台北市',
    region: 'north',
    category: '博物文化',
    lat: 25.10236,
    lon: 121.54849,
    aliases: ['national palace museum', 'taipei palace museum', '故宮博物院', '台北故宮', '國立故宮博物院', '국립고궁박물원', '고궁박물관', 'พิพิธภัณฑ์พระราชวังแห่งชาติไทเป', 'bảo tàng cố cung đài bắc'],
    camKeywords: ['故宮', '外雙溪', '士林', '台北'],
    centerHint: 'tw_taipei',
    googleQuery: 'National Palace Museum, Shilin, Taipei, Taiwan',
    wikiTitle: 'Taipei/Shilin',
    tags: ['博物館', '文物', '雨天備案']
  },
  {
    id: 'cks-memorial',
    name: '中正紀念堂',
    enName: 'Chiang Kai-shek Memorial Hall',
    city: '台北市',
    region: 'north',
    category: '歷史地標',
    lat: 25.03556,
    lon: 121.51972,
    aliases: ['chiang kai-shek memorial', 'chiang kai shek memorial', 'cks memorial', 'liberty square taipei', '中正紀念堂', '中正記念堂', '自由廣場', '중정기념당', 'อนุสรณ์สถานเจียงไคเชก', 'đài tưởng niệm tưởng giới thạch'],
    camKeywords: ['中正紀念堂', '自由廣場', '景福門', '台北'],
    centerHint: 'tw_taipei',
    googleQuery: 'Chiang Kai-shek Memorial Hall, Taipei, Taiwan',
    wikiTitle: 'Taipei/Zhongzheng',
    tags: ['歷史建築', '廣場', '地標']
  },
  {
    id: 'longshan-temple',
    name: '艋舺龍山寺',
    enName: 'Lungshan Temple',
    city: '台北市',
    region: 'north',
    category: '寺廟古蹟',
    lat: 25.03715,
    lon: 121.49991,
    aliases: ['longshan temple', 'lungshan temple', 'bopiliao', '龍山寺', '艋舺龍山寺', '龍山寺駅', '용산사', 'วัดหลงซาน', 'chùa long sơn đài bắc'],
    camKeywords: ['龍山寺', '萬華', '艋舺', '台北'],
    centerHint: 'tw_taipei',
    googleQuery: 'Lungshan Temple of Manka, Wanhua, Taipei, Taiwan',
    wikiTitle: 'Taipei/Wanhua',
    tags: ['寺廟', '古蹟', '信仰文化']
  },
  {
    id: 'yongkang-street',
    name: '永康街',
    enName: 'Yongkang Street',
    city: '台北市',
    region: 'north',
    category: '美食街區',
    lat: 25.03298,
    lon: 121.52958,
    aliases: ['yongkang street', 'yongkang', '永康街', '永康商圈', '융캉제', 'ถนนหย่งคัง', 'phố vĩnh khang', 'smoothie house taipei', '鼎泰豐永康'],
    camKeywords: ['永康', '東門', '大安', '台北'],
    centerHint: 'tw_taipei',
    googleQuery: 'Yongkang Street, Da-an District, Taipei, Taiwan',
    wikiTitle: 'Taipei/Da-an',
    tags: ['美食', '芒果冰', '咖啡館', '伴手禮']
  },
  {
    id: 'xiangshan',
    name: '象山步道',
    enName: 'Elephant Mountain',
    city: '台北市',
    region: 'north',
    category: '登山夜景',
    lat: 25.02731,
    lon: 121.57613,
    aliases: ['elephant mountain', 'xiangshan', '象山', '象山步道', '象山親山步道', '샹산', 'เขาช้าง', 'núi voi đài bắc'],
    camKeywords: ['象山', '101', '信義', '台北'],
    centerHint: 'tw_taipei',
    googleQuery: 'Elephant Mountain Hiking Trail, Taipei, Taiwan',
    wikiTitle: 'Taipei/Xinyi',
    tags: ['健行', '101夜景', '日落']
  },
  {
    id: 'yangmingshan',
    name: '陽明山',
    enName: 'Yangmingshan National Park',
    city: '台北市',
    region: 'north',
    category: '國家公園',
    lat: 25.19422,
    lon: 121.56091,
    aliases: ['yangmingshan', 'qingtiangang', 'xiaoyoukeng', '陽明山', '擎天崗', '小油坑', '竹子湖', '양명산', '양밍산', 'หยางหมิงซาน', 'dương minh sơn'],
    camKeywords: ['陽明山', '擎天崗', '竹子湖', '小油坑', '台北'],
    centerHint: 'tw_taipei',
    googleQuery: 'Yangmingshan National Park, Taipei, Taiwan',
    wikiTitle: 'Yangmingshan National Park',
    tags: ['國家公園', '火山', '花季', '草原']
  },
  {
    id: 'pingxi',
    name: '平溪',
    enName: 'Pingxi',
    city: '新北市',
    region: 'north',
    category: '山城鐵道',
    lat: 25.02568,
    lon: 121.73895,
    aliases: ['pingxi', 'jingtong', 'houtong', '平溪', '平溪線', '菁桐', '猴硐', '貓村', '핑시', '허우통', 'ผิงซี', 'bình khê', 'houtong cat village'],
    camKeywords: ['平溪', '十分', '瑞芳', '新北'],
    centerHint: 'tw_newtaipei',
    googleQuery: 'Pingxi Old Street, New Taipei, Taiwan',
    wikiTitle: 'Pingxi',
    tags: ['支線鐵道', '老街', '貓村', '天燈']
  },
  {
    id: 'keelung-miaokou',
    name: '基隆廟口夜市',
    enName: 'Keelung Miaokou Night Market',
    city: '基隆市',
    region: 'north',
    category: '海港夜市',
    lat: 25.12826,
    lon: 121.74361,
    aliases: ['keelung', 'miaokou', 'keelung night market', 'zhengbin', '基隆', '基隆廟口', '廟口夜市', '正濱漁港', '和平島', '지룽', '지룽 야시장', 'จีหลง', 'cơ long'],
    camKeywords: ['基隆', '海港', '和平島', '正濱', '新北'],
    centerHint: 'tw_newtaipei',
    googleQuery: 'Keelung Miaokou Night Market, Keelung, Taiwan',
    wikiTitle: 'Keelung',
    tags: ['夜市', '海港', '郵輪', '海鮮']
  },
  {
    id: 'taoyuan-airport',
    name: '桃園機場／青埔',
    enName: 'Taoyuan Airport / Qingpu',
    city: '桃園市',
    region: 'north',
    category: '門戶商圈',
    lat: 25.07965,
    lon: 121.23422,
    aliases: ['taoyuan airport', 'taoyuan international airport', 'qingpu', 'xpark', 'gloria outlets', '桃園機場', '桃園國際機場', '青埔', '華泰名品城', '타오위안 공항', '타오위안', 'สนามบินเถาหยวน', 'sân bay đào viên'],
    camKeywords: ['桃園機場', '機場', '青埔', '桃園'],
    centerHint: 'tw_taoyuan',
    googleQuery: 'Taiwan Taoyuan International Airport, Taoyuan, Taiwan',
    wikiTitle: 'Taoyuan',
    tags: ['機場起降', '高鐵', '水族館', 'Outlet']
  },
  {
    id: 'daxi-old-street',
    name: '桃園大溪老街',
    enName: 'Daxi Old Street',
    city: '桃園市',
    region: 'north',
    category: '歷史老街',
    lat: 24.88424,
    lon: 121.28775,
    aliases: ['daxi', 'daxi old street', 'shimen reservoir', '大溪', '大溪老街', '石門水庫', '拉拉山', '다시 옛거리', 'ต้าซี'],
    camKeywords: ['大溪', '石門水庫', '小烏來', '拉拉山', '桃園'],
    centerHint: 'tw_taoyuan',
    googleQuery: 'Daxi Old Street, Taoyuan, Taiwan',
    wikiTitle: 'Taoyuan',
    tags: ['老街', '巴洛克牌樓', '豆干']
  },
  {
    id: 'hsinchu-chenghuang',
    name: '新竹城隍廟',
    enName: 'Hsinchu City God Temple',
    city: '新竹市',
    region: 'north',
    category: '古蹟美食',
    lat: 24.80459,
    lon: 120.96608,
    aliases: ['hsinchu', 'chenghuang temple', 'hsinchu city god temple', '新竹', '新竹城隍廟', '城隍廟夜市', '內灣老街', '신주', 'ซินจู๋', 'tân trúc'],
    camKeywords: ['新竹', '城隍廟', '南寮', '桃園'],
    centerHint: 'tw_taoyuan',
    googleQuery: 'Hsinchu City God Temple, Hsinchu, Taiwan',
    wikiTitle: 'Hsinchu',
    tags: ['廟口小吃', '古蹟', '貢丸米粉']
  },
  {
    id: 'jiaoxi',
    name: '宜蘭礁溪溫泉',
    enName: 'Jiaoxi Hot Springs',
    city: '宜蘭縣',
    region: 'north',
    category: '溫泉度假',
    lat: 24.82735,
    lon: 121.77124,
    aliases: ['jiaoxi', 'yilan', 'waiao', 'guishan island', '礁溪', '宜蘭', '礁溪溫泉', '頭城', '龜山島', '外澳', '자오시', '이란', 'อี๋หลาน', 'nghi lan'],
    camKeywords: ['礁溪', '頭城', '外澳', '龜山島', '宜蘭'],
    centerHint: 'tw_yilan',
    googleQuery: 'Jiaoxi Hot Springs Park, Yilan, Taiwan',
    wikiTitle: 'Yilan',
    tags: ['溫泉', '衝浪', '賞鯨', '度假']
  },
  {
    id: 'luodong-night-market',
    name: '羅東夜市',
    enName: 'Luodong Night Market',
    city: '宜蘭縣',
    region: 'north',
    category: '夜市美食',
    lat: 24.67668,
    lon: 121.76904,
    aliases: ['luodong', 'luodong night market', 'taipingshan', '羅東', '羅東夜市', '太平山', '蘇澳', '뤄둥', '뤄둥 야시장', 'หลัวตง'],
    camKeywords: ['羅東', '太平山', '蘇澳', '宜蘭'],
    centerHint: 'tw_yilan',
    googleQuery: 'Luodong Night Market, Yilan, Taiwan',
    wikiTitle: 'Luodong',
    tags: ['夜市', '三星蔥', '蘭陽美食']
  },
  {
    id: 'huashan-1914',
    name: '華山1914文創園區',
    enName: 'Huashan 1914 Creative Park',
    city: '台北市',
    region: 'north',
    category: '文創展覽',
    lat: 25.04413,
    lon: 121.52936,
    aliases: ['huashan 1914', 'huashan creative park', 'songshan cultural', '華山1914', '華山文創', '松山文創', '松菸', '화산 1914', '화산1914', 'หัวซาน 1914'],
    camKeywords: ['華山', '忠孝', '松山', '台北'],
    centerHint: 'tw_taipei',
    googleQuery: 'Huashan 1914 Creative Park, Taipei, Taiwan',
    wikiTitle: 'Taipei/Zhongzheng',
    tags: ['文創', '市集', '展覽']
  },
  {
    id: 'maokong',
    name: '貓空纜車',
    enName: 'Maokong Gondola',
    city: '台北市',
    region: 'north',
    category: '茶山纜車',
    lat: 24.96859,
    lon: 121.58821,
    aliases: ['maokong', 'maokong gondola', 'taipei zoo', '貓空', '貓空纜車', '마오콩', 'เมาคง'],
    camKeywords: ['貓空', '文山', '木柵', '台北'],
    centerHint: 'tw_taipei',
    googleQuery: 'Maokong Gondola, Wenshan District, Taipei, Taiwan',
    wikiTitle: 'Taipei/Wenshan',
    tags: ['纜車', '品茶', '夜景']
  },

  // -------------------- 中部 (central) --------------------
  {
    id: 'fengjia-night-market',
    name: '逢甲夜市',
    enName: 'Fengjia Night Market',
    city: '台中市',
    region: 'central',
    category: '夜市美食',
    lat: 24.17954,
    lon: 120.64622,
    aliases: ['fengjia', 'feng chia', 'fengjia night market', '逢甲', '逢甲夜市', '펑자 야시장', '펑자', 'ตลาดกลางคืนฟ่งเจี่ย', 'chợ đêm phùng giáp'],
    camKeywords: ['逢甲', '望高寮', '台中'],
    centerHint: 'tw_taichung',
    googleQuery: 'Fengjia Night Market, Taichung, Taiwan',
    wikiTitle: 'Taichung',
    tags: ['大型夜市', '創意小吃', '商圈']
  },
  {
    id: 'gaomei-wetlands',
    name: '高美濕地',
    enName: 'Gaomei Wetlands',
    city: '台中市',
    region: 'central',
    category: '濕地夕照',
    lat: 24.31173,
    lon: 120.54984,
    aliases: ['gaomei', 'gaomei wetlands', '高美濕地', '高美湿地', '가오메이', '가오메이 습지', 'เกาเหม่ย', 'đầm lầy cao mỹ'],
    camKeywords: ['高美', '濕地', '清水', '台中'],
    centerHint: 'tw_taichung',
    googleQuery: 'Gaomei Wetlands, Qingshui District, Taichung, Taiwan',
    wikiTitle: 'Taichung',
    tags: ['夕陽', '木棧道', '風車', '生態']
  },
  {
    id: 'miyahara',
    name: '台中宮原眼科',
    enName: 'Miyahara',
    city: '台中市',
    region: 'central',
    category: '古蹟甜點',
    lat: 24.13777,
    lon: 120.68352,
    aliases: ['miyahara', 'rainbow village taichung', 'shenji new village', '宮原眼科', '彩虹眷村', '審計新村', '미야하라', '미야하라 안과', 'มิยาฮาระ'],
    camKeywords: ['台中車站', '望高寮', '台中'],
    centerHint: 'tw_taichung',
    googleQuery: 'Miyahara, Central District, Taichung, Taiwan',
    wikiTitle: 'Taichung',
    tags: ['冰淇淋', '紅磚建築', '伴手禮']
  },
  {
    id: 'sun-moon-lake',
    name: '日月潭',
    enName: 'Sun Moon Lake',
    city: '南投縣',
    region: 'central',
    category: '高山湖泊',
    lat: 23.85886,
    lon: 120.91594,
    aliases: ['sun moon lake', 'sunmoonlake', 'ita thao', 'shuishe', '日月潭', '伊達邵', '水社', '文武廟', '르웨탄', '일월담', 'ทะเลสาบสุริยันจันทรา', 'hồ nhật nguyệt'],
    camKeywords: ['日月潭', '伊達邵', '文武廟', '向山', '南投'],
    centerHint: 'tw_central',
    googleQuery: 'Sun Moon Lake, Yuchi Township, Nantou, Taiwan',
    wikiTitle: 'Sun Moon Lake',
    tags: ['湖景', '單車環湖', '遊船', '纜車']
  },
  {
    id: 'cingjing',
    name: '清境農場',
    enName: 'Cingjing Farm',
    city: '南投縣',
    region: 'central',
    category: '高山牧場',
    lat: 24.05815,
    lon: 121.16288,
    aliases: ['cingjing', 'qingjing', 'hehuan', 'hehuanshan', 'wuling', '清境', '清境農場', '合歡山', '武嶺', '칭징', '칭징농장', 'ชิงจิ้ง', 'nông trại thanh cảnh'],
    camKeywords: ['清境', '合歡山', '武嶺', '昆陽', '南投'],
    centerHint: 'tw_central',
    googleQuery: 'Cingjing Farm, Ren-ai Township, Nantou, Taiwan',
    wikiTitle: 'Nantou',
    tags: ['高山草原', '綿羊秀', '星空', '雲海']
  },
  {
    id: 'lukang',
    name: '鹿港老街',
    enName: 'Lukang Old Street',
    city: '彰化縣',
    region: 'central',
    category: '傳統聚落',
    lat: 24.05666,
    lon: 120.43269,
    aliases: ['lukang', 'lugang', 'changhua', '鹿港', '鹿港老街', '鹿港天后宮', '彰化', '루강', 'ลู่กั่ง'],
    camKeywords: ['鹿港', '彰化', '大安港', '台中'],
    centerHint: 'tw_taichung',
    googleQuery: 'Lukang Old Street, Changhua, Taiwan',
    wikiTitle: 'Lukang',
    tags: ['古鎮', '工藝', '傳統小吃']
  },
  {
    id: 'alishan',
    name: '阿里山',
    enName: 'Alishan',
    city: '嘉義縣',
    region: 'central',
    category: '森林鐵道',
    lat: 23.51053,
    lon: 120.80279,
    aliases: ['alishan', 'fenqihu', '阿里山', '奮起湖', '二延平', '神木', '아리산', 'อาหลี่ซาน', 'a lý sơn'],
    camKeywords: ['阿里山', '二延平', '奮起湖', '隙頂', '嘉義'],
    centerHint: 'tw_central',
    googleQuery: 'Alishan National Forest Recreation Area, Chiayi, Taiwan',
    wikiTitle: 'Alishan',
    tags: ['日出雲海', '森林小火車', '茶園']
  },
  {
    id: 'chiayi-wenhua',
    name: '嘉義文化路夜市',
    enName: 'Chiayi Wenhua Road Night Market',
    city: '嘉義市',
    region: 'central',
    category: '在地夜市',
    lat: 23.47934,
    lon: 120.44965,
    aliases: ['chiayi', 'wenhua road night market', 'turkey rice chiayi', '嘉義', '文化路夜市', '雞肉飯', '林聰明', '자이', 'เจียอี้', 'gia nghĩa'],
    camKeywords: ['嘉義', '阿里山', '奮起湖'],
    centerHint: 'tw_central',
    googleQuery: 'Wenhua Road Night Market, Chiayi, Taiwan',
    wikiTitle: 'Chiayi',
    tags: ['夜市', '火雞肉飯', '砂鍋魚頭']
  },

  // -------------------- 南部 (south) --------------------
  {
    id: 'anping-fort',
    name: '台南安平古堡',
    enName: 'Anping Old Fort',
    city: '台南市',
    region: 'south',
    category: '古都歷史',
    lat: 23.00147,
    lon: 120.16059,
    aliases: ['anping', 'anping old fort', 'anping tree house', 'fort zeelandia', '安平', '安平古堡', '安平老街', '安平樹屋', '안핑', '안핑고보', 'อันผิง', 'an bình đài nam'],
    camKeywords: ['安平', '黃金海岸', '台南'],
    centerHint: 'tw_tainan',
    googleQuery: 'Anping Old Fort, Tainan, Taiwan',
    wikiTitle: 'Tainan',
    tags: ['古蹟', '海濱', '老街', '荷蘭時期']
  },
  {
    id: 'shennong-guohua',
    name: '神農街／國華街',
    enName: 'Shennong & Guohua Street',
    city: '台南市',
    region: 'south',
    category: '老屋美食',
    lat: 22.99744,
    lon: 120.19657,
    aliases: ['shennong street', 'shennong', 'guohua street', 'tainan food', '神農街', '國華街', '正興街', '花園夜市', '선농제', '선농거리', 'เสินหนง', 'phố thần nông'],
    camKeywords: ['府城', '中西區', '台南火車站', '台南'],
    centerHint: 'tw_tainan',
    googleQuery: 'Shennong Street, West Central District, Tainan, Taiwan',
    wikiTitle: 'Tainan',
    tags: ['老屋燈籠', '台南小吃', '牛肉湯', '散步']
  },
  {
    id: 'chihkan-tower',
    name: '赤崁樓',
    enName: 'Chihkan Tower',
    city: '台南市',
    region: 'south',
    category: '國定古蹟',
    lat: 22.99748,
    lon: 120.20254,
    aliases: ['chihkan', 'chikan tower', 'fort provintia', 'confucius temple tainan', '赤崁樓', '赤嵌樓', '台南孔廟', '츠칸러우', 'ฉื่อคั่นโหลว'],
    camKeywords: ['中西區', '府城', '台南'],
    centerHint: 'tw_tainan',
    googleQuery: 'Chihkan Tower, Tainan, Taiwan',
    wikiTitle: 'Tainan',
    tags: ['古蹟', '歷史建築', '府城']
  },
  {
    id: 'pier-2',
    name: '高雄駁二藝術特區',
    enName: 'Pier-2 Art Center',
    city: '高雄市',
    region: 'south',
    category: '海港藝文',
    lat: 22.62003,
    lon: 120.28163,
    aliases: ['pier-2', 'pier 2', 'pier2', 'great harbor bridge', 'love river kaohsiung', '駁二', '駁二藝術特區', '大港橋', '棧貳庫', '愛河灣', '高雄流行音樂中心', '보얼예술특구', '보얼', 'เพียร์ 2'],
    camKeywords: ['駁二', '大港橋', '棧貳庫', '愛河灣', '壽山', '高雄'],
    centerHint: 'tw_kaohsiung',
    googleQuery: 'Pier-2 Art Center, Yancheng District, Kaohsiung, Taiwan',
    wikiTitle: 'Kaohsiung',
    tags: ['藝文倉庫', '輕軌', '港灣夕陽']
  },
  {
    id: 'lotus-pond',
    name: '蓮池潭',
    enName: 'Lotus Pond',
    city: '高雄市',
    region: 'south',
    category: '湖畔地標',
    lat: 22.68122,
    lon: 120.29232,
    aliases: ['lotus pond', 'dragon and tiger pagodas', 'zuoying', '蓮池潭', '龍虎塔', '春秋閣', '연지담', '용호탑', 'สระบัวเกาสง', 'hồ liên trì'],
    camKeywords: ['蓮池潭', '龍虎塔', '左營', '高雄'],
    centerHint: 'tw_kaohsiung',
    googleQuery: 'Lotus Pond and Dragon Tiger Pagodas, Kaohsiung, Taiwan',
    wikiTitle: 'Kaohsiung',
    tags: ['龍虎塔', '環湖', '地標']
  },
  {
    id: 'liuhe-night-market',
    name: '六合夜市',
    enName: 'Liuhe Night Market',
    city: '高雄市',
    region: 'south',
    category: '夜市美食',
    lat: 22.63222,
    lon: 120.29915,
    aliases: ['liuhe', 'liuhe night market', 'ruifeng night market', 'formosa boulevard', '六合夜市', '瑞豐夜市', '美麗島', '류허 야시장', '류허', 'ตลาดกลางคืนลิ่วเหอ', 'chợ đêm lục hợp'],
    camKeywords: ['六合', '美麗島', '壽山', '高雄'],
    centerHint: 'tw_kaohsiung',
    googleQuery: 'Liuhe Tourist Night Market, Kaohsiung, Taiwan',
    wikiTitle: 'Kaohsiung',
    tags: ['夜市', '海鮮', '木瓜牛奶', '捷運周邊']
  },
  {
    id: 'cijin',
    name: '旗津',
    enName: 'Cijin Island',
    city: '高雄市',
    region: 'south',
    category: '離島渡輪',
    lat: 22.61306,
    lon: 120.26835,
    aliases: ['cijin', 'qijin', 'sizihwan', '旗津', '旗津渡輪', '旗後燈塔', '西子灣', '치진', '치진섬', 'ฉีจิน'],
    camKeywords: ['旗津', '壽山', '西子灣', '高雄'],
    centerHint: 'tw_kaohsiung',
    googleQuery: 'Cijin Island and Beach, Kaohsiung, Taiwan',
    wikiTitle: 'Kaohsiung',
    tags: ['渡輪', '海灘', '燈塔', '海鮮']
  },
  {
    id: 'kenting',
    name: '墾丁大街',
    enName: 'Kenting Street',
    city: '屏東縣',
    region: 'south',
    category: '南國海岸',
    lat: 21.94538,
    lon: 120.79886,
    aliases: ['kenting', 'hengchun', 'eluanbi', 'nanwan', '墾丁', '墾丁大街', '南灣', '船帆石', '鵝鑾鼻', '恆春', '컨딩', 'เขิ่นติง', 'khẩn đinh'],
    camKeywords: ['墾丁', '南灣', '船帆石', '屏東'],
    centerHint: 'tw_pingtung',
    googleQuery: 'Kenting Night Market and National Park, Pingtung, Taiwan',
    wikiTitle: 'Kenting National Park',
    tags: ['海灘', '浮潛', '夜市', '熱帶風情']
  },

  // -------------------- 東部 (east) --------------------
  {
    id: 'taroko',
    name: '太魯閣國家公園',
    enName: 'Taroko Gorge',
    city: '花蓮縣',
    region: 'east',
    category: '峽谷國家公園',
    lat: 24.15861,
    lon: 121.62139,
    aliases: ['taroko', 'taroko gorge', 'shakadang', 'qingshui cliff', '太魯閣', '太魯閣國家公園', '清水斷崖', '타로코', '타로코 협곡', 'ทาโรโกะ', 'hẻm núi taroko'],
    camKeywords: ['太魯閣', '清水斷崖', '七星潭', '花蓮'],
    centerHint: 'tw_hualien',
    googleQuery: 'Taroko National Park, Hualien, Taiwan',
    wikiTitle: 'Taroko National Park',
    tags: ['大理石峽谷', '國家公園', '斷崖']
  },
  {
    id: 'qixingtan',
    name: '七星潭',
    enName: 'Qixingtan Beach',
    city: '花蓮縣',
    region: 'east',
    category: '太平洋海灣',
    lat: 24.02776,
    lon: 121.62857,
    aliases: ['qixingtan', 'chishingtan', 'dongdamen', 'liushishi', '七星潭', '東大門夜市', '鯉魚潭', '石梯坪', '六十石山', '치싱탄', 'ฉีซิงถัน'],
    camKeywords: ['七星潭', '石梯坪', '大石鼻山', '鯉魚潭', '六十石山', '花蓮'],
    centerHint: 'tw_hualien',
    googleQuery: 'Qixingtan Scenic Area, Hualien, Taiwan',
    wikiTitle: 'Hualien',
    tags: ['太平洋', '礫石灘', '日出', '單車']
  },
  {
    id: 'duoliang-station',
    name: '台東多良車站',
    enName: 'Duoliang Station',
    city: '台東縣',
    region: 'east',
    category: '海景鐵道',
    lat: 22.50712,
    lon: 120.96136,
    aliases: ['duoliang', 'duoliang station', 'sanxiantai', 'jinzun', '多良車站', '多良', '三仙台', '金樽', '台東鐵花村', '뚜오량', 'ตงเหลียง'],
    camKeywords: ['多良', '三仙台', '金樽', '台東'],
    centerHint: 'tw_taitung',
    googleQuery: 'Duoliang Station, Taimali, Taitung, Taiwan',
    wikiTitle: 'Taitung',
    tags: ['最美車站', '太平洋', '追火車']
  },
  {
    id: 'brown-boulevard',
    name: '伯朗大道',
    enName: 'Mr. Brown Avenue',
    city: '台東縣',
    region: 'east',
    category: '縱谷稻浪',
    lat: 23.09775,
    lon: 121.21319,
    aliases: ['brown boulevard', 'mr brown avenue', 'chishang', 'luye', '伯朗大道', '池上', '天堂路', '金城武樹', '鹿野高台', '츠상', 'บราวน์อเวนิว'],
    camKeywords: ['池上', '天堂路', '南橫', '台東'],
    centerHint: 'tw_taitung',
    googleQuery: 'Mr. Brown Avenue, Chishang, Taitung, Taiwan',
    wikiTitle: 'Taitung',
    tags: ['花東縱谷', '稻田', '單車', '熱氣球']
  },

  // -------------------- 離島 (islands) --------------------
  {
    id: 'penghu-magong',
    name: '澎湖馬公',
    enName: 'Penghu Magong',
    city: '澎湖縣',
    region: 'islands',
    category: '離島跳島',
    lat: 23.56971,
    lon: 119.56645,
    aliases: ['penghu', 'magong', 'pescadores', 'qimei', '澎湖', '馬公', '雙心石滬', '花火節', '觀音亭', '펑후', 'เผิงหู', 'bành hồ'],
    camKeywords: ['澎湖', '觀音亭', '東嶼坪', '南方四島'],
    centerHint: 'tw_islands',
    googleQuery: 'Magong and Penghu Islands, Taiwan',
    wikiTitle: 'Penghu',
    tags: ['玄武岩', '花火節', '跳島', '海灘']
  },
  {
    id: 'kinmen',
    name: '金門',
    enName: 'Kinmen',
    city: '金門縣',
    region: 'islands',
    category: '戰地閩南',
    lat: 24.43667,
    lon: 118.31861,
    aliases: ['kinmen', 'quemoy', 'jinmen', '金門', '建功嶼', '水頭聚落', '翟山坑道', '진먼', 'จินเหมิน', 'kim môn'],
    camKeywords: ['金門', '建功嶼', '慈湖'],
    centerHint: 'tw_islands',
    googleQuery: 'Kinmen National Park, Kinmen, Taiwan',
    wikiTitle: 'Kinmen',
    tags: ['閩南古厝', '戰地坑道', '風獅爺', '摩西分海']
  },
  {
    id: 'matsu',
    name: '馬祖',
    enName: 'Matsu Islands',
    city: '連江縣',
    region: 'islands',
    category: '藍眼淚離島',
    lat: 26.15731,
    lon: 119.93608,
    aliases: ['matsu', 'beigan', 'nangan', 'qinbi', 'blue tears matsu', '馬祖', '北竿', '南竿', '芹壁', '藍眼淚', '마쭈', 'หมาจู่'],
    camKeywords: ['馬祖', '南竿', '北竿'],
    centerHint: 'tw_islands',
    googleQuery: 'Matsu Islands, Lienchiang, Taiwan',
    wikiTitle: 'Matsu',
    tags: ['藍眼淚', '石頭屋', '閩東聚落']
  }
];

const SPOTS_BY_ID = new Map(TAIWAN_SPOTS.map((s) => [s.id, s]));

// ============================================================================
// 三、三層多語系全球地名詞典 (WORLD_GAZETTEER)
// ============================================================================

const TAIWAN_CITIES_L1 = [
  { id: 'tw-taipei', name: '台北', enName: 'Taipei', lat: 25.033, lon: 121.565, aliases: ['taipei', 'taipeh', '台北', '臺北', '타이베이', 'ไทเป', 'đài bắc'], airportCodes: ['TPE', 'TSA'] },
  { id: 'tw-newtaipei', name: '新北', enName: 'New Taipei', lat: 25.012, lon: 121.465, aliases: ['new taipei', 'banqiao', '新北', '新北市', '板橋', '신베이'] },
  { id: 'tw-keelung', name: '基隆', enName: 'Keelung', lat: 25.128, lon: 121.742, aliases: ['keelung', '基隆', '지룽'] },
  { id: 'tw-taoyuan', name: '桃園', enName: 'Taoyuan', lat: 24.993, lon: 121.301, aliases: ['taoyuan', '桃園', '타오위안', 'เถาหยวน', 'đào viên'] },
  { id: 'tw-hsinchu', name: '新竹', enName: 'Hsinchu', lat: 24.814, lon: 120.968, aliases: ['hsinchu', '新竹', '신주'] },
  { id: 'tw-miaoli', name: '苗栗', enName: 'Miaoli', lat: 24.560, lon: 120.821, aliases: ['miaoli', 'sanyi', '苗栗', '三義', '南庄'] },
  { id: 'tw-taichung', name: '台中', enName: 'Taichung', lat: 24.148, lon: 120.674, aliases: ['taichung', '台中', '臺中', '타이중', 'ไทจง', 'đài trung'], airportCodes: ['RMQ'] },
  { id: 'tw-changhua', name: '彰化', enName: 'Changhua', lat: 24.052, lon: 120.516, aliases: ['changhua', '彰化', '장화'] },
  { id: 'tw-nantou', name: '南投', enName: 'Nantou', lat: 23.961, lon: 120.972, aliases: ['nantou', 'puli', '南投', '埔里', '난터우'] },
  { id: 'tw-yunlin', name: '雲林', enName: 'Yunlin', lat: 23.709, lon: 120.431, aliases: ['yunlin', 'beigang', '雲林', '北港'] },
  { id: 'tw-chiayi', name: '嘉義', enName: 'Chiayi', lat: 23.480, lon: 120.449, aliases: ['chiayi', '嘉義', '자이', 'เจียอี้'] },
  { id: 'tw-tainan', name: '台南', enName: 'Tainan', lat: 22.999, lon: 120.227, aliases: ['tainan', '台南', '臺南', '타이난', 'ไถหนาน', 'đài nam'] },
  { id: 'tw-kaohsiung', name: '高雄', enName: 'Kaohsiung', lat: 22.627, lon: 120.301, aliases: ['kaohsiung', '高雄', '가오슝', 'เกาสง', 'cao hùng'], airportCodes: ['KHH'] },
  { id: 'tw-pingtung', name: '屏東', enName: 'Pingtung', lat: 22.676, lon: 120.492, aliases: ['pingtung', '屏東', '핑둥'] },
  { id: 'tw-yilan', name: '宜蘭', enName: 'Yilan', lat: 24.757, lon: 121.753, aliases: ['yilan', '宜蘭', '이란'] },
  { id: 'tw-hualien', name: '花蓮', enName: 'Hualien', lat: 23.987, lon: 121.601, aliases: ['hualien', '花蓮', '화롄', 'ฮัวเหลียน', 'hoa liên'] },
  { id: 'tw-taitung', name: '台東', enName: 'Taitung', lat: 22.758, lon: 121.144, aliases: ['taitung', '台東', '臺東', '타이둥', 'ไถตง'] },
  { id: 'tw-green-island', name: '綠島', enName: 'Green Island', lat: 22.662, lon: 121.488, aliases: ['green island taiwan', 'ludao', '綠島'] },
  { id: 'tw-orchid-island', name: '蘭嶼', enName: 'Orchid Island', lat: 22.055, lon: 121.540, aliases: ['orchid island', 'lanyu', '蘭嶼'] },
  { id: 'tw-penghu', name: '澎湖', enName: 'Penghu', lat: 23.571, lon: 119.579, aliases: ['penghu', '澎湖', '펑후'] },
  { id: 'tw-kinmen', name: '金門', enName: 'Kinmen', lat: 24.437, lon: 118.319, aliases: ['kinmen', '金門', '진먼'] },
  { id: 'tw-matsu', name: '馬祖', enName: 'Matsu', lat: 26.157, lon: 119.936, aliases: ['matsu', '馬祖', '마쭈'] }
];

// Layer 2：175+ 全球核心旅遊城市、地標與 IATA 機場代碼
// 格式：[id, name, enName, countryCode, countryName, flag, lat, lon, aliases, airportCodes?]
const WORLD_CITIES_RAW = [
  // 日本 (26)
  ['jp-tokyo', '東京', 'Tokyo', 'JP', '日本', '🇯🇵', 35.6762, 139.6503, ['tokyo', 'shinjuku', 'shibuya', 'asakusa', 'ginza', 'akihabara', 'harajuku', '東京', '新宿', '渋谷', '浅草', '도쿄', 'โตเกียว'], ['NRT', 'HND']],
  ['jp-osaka', '大阪', 'Osaka', 'JP', '日本', '🇯🇵', 34.6937, 135.5023, ['osaka', 'dotonbori', 'namba', 'umeda', '大阪', '道頓堀', '難波', '오사카', 'โอซาก้า'], ['KIX', 'ITM']],
  ['jp-kyoto', '京都', 'Kyoto', 'JP', '日本', '🇯🇵', 35.0116, 135.7681, ['kyoto', 'arashiyama', 'fushimi inari', 'gion', '京都', '祇園', '嵐山', '교토', 'เกียวโต'], []],
  ['jp-fukuoka', '福岡', 'Fukuoka', 'JP', '日本', '🇯🇵', 33.5902, 130.4017, ['fukuoka', 'hakata', 'tenjin', '福岡', '博多', '후쿠오카', 'ฟุกุโอกะ'], ['FUK']],
  ['jp-sapporo', '札幌', 'Sapporo', 'JP', '日本', '🇯🇵', 43.0618, 141.3545, ['sapporo', 'hokkaido', 'otaru', 'niseko', '札幌', '北海道', '小樽', '삿포로', '홋카이도'], ['CTS']],
  ['jp-okinawa', '沖繩', 'Okinawa', 'JP', '日本', '🇯🇵', 26.2124, 127.6809, ['okinawa', 'naha', 'ishigaki', 'miyakojima', '沖繩', '沖縄', '那覇', '오키나와', 'โอกินาว่า'], ['OKA']],
  ['jp-nagoya', '名古屋', 'Nagoya', 'JP', '日本', '🇯🇵', 35.1815, 136.9066, ['nagoya', '名古屋', '나고야'], ['NGO']],
  ['jp-yokohama', '橫濱', 'Yokohama', 'JP', '日本', '🇯🇵', 35.4437, 139.6380, ['yokohama', '橫濱', '横浜', '요코하마'], []],
  ['jp-kobe', '神戶', 'Kobe', 'JP', '日本', '🇯🇵', 34.6901, 135.1955, ['kobe', '神戶', '神戸', '고베'], []],
  ['jp-nara', '奈良', 'Nara', 'JP', '日本', '🇯🇵', 34.6851, 135.8048, ['nara', '奈良', '나라'], []],
  ['jp-hiroshima', '廣島', 'Hiroshima', 'JP', '日本', '🇯🇵', 34.3853, 132.4553, ['hiroshima', 'miyajima', '廣島', '広島', '宮島', '히로시마'], []],
  ['jp-sendai', '仙台', 'Sendai', 'JP', '日本', '🇯🇵', 38.2682, 140.8694, ['sendai', '仙台', '센다이'], ['SDJ']],
  ['jp-kanazawa', '金澤', 'Kanazawa', 'JP', '日本', '🇯🇵', 36.5613, 136.6562, ['kanazawa', 'shirakawago', '金澤', '金沢', '白川郷', '가나자와'], []],
  ['jp-hakone', '箱根／富士山', 'Hakone / Mt. Fuji', 'JP', '日本', '🇯🇵', 35.3606, 138.7274, ['hakone', 'kawaguchiko', 'mt fuji', 'mount fuji', '箱根', '河口湖', '富士山', '하코네', '후지산'], []],
  ['jp-kamakura', '鎌倉', 'Kamakura', 'JP', '日本', '🇯🇵', 35.3192, 139.5467, ['kamakura', 'enoshima', '鎌倉', '江ノ島', '가마쿠라'], []],
  ['jp-nikko', '日光', 'Nikko', 'JP', '日本', '🇯🇵', 36.7198, 139.6982, ['nikko', '日光'], []],
  ['jp-takayama', '高山', 'Takayama', 'JP', '日本', '🇯🇵', 36.1461, 137.2522, ['takayama', '飛騨高山', '高山'], []],
  ['jp-nagasaki', '長崎', 'Nagasaki', 'JP', '日本', '🇯🇵', 32.7503, 129.8777, ['nagasaki', '長崎', '나가사키'], []],
  ['jp-kumamoto', '熊本', 'Kumamoto', 'JP', '日本', '🇯🇵', 32.8032, 130.7079, ['kumamoto', '熊本', '구마모토'], []],
  ['jp-kagoshima', '鹿兒島', 'Kagoshima', 'JP', '日本', '🇯🇵', 31.5966, 130.5571, ['kagoshima', '鹿兒島', '鹿児島'], []],
  ['jp-beppu', '別府／由布院', 'Beppu / Yufuin', 'JP', '日本', '🇯🇵', 33.2846, 131.4912, ['beppu', 'yufuin', 'oita', '別府', '由布院', '湯布院', '유후인'], []],
  ['jp-nagano', '長野／輕井澤', 'Nagano / Karuizawa', 'JP', '日本', '🇯🇵', 36.6485, 138.1942, ['nagano', 'karuizawa', 'hakuba', '長野', '軽井沢', '輕井澤'], []],
  ['jp-hakodate', '函館', 'Hakodate', 'JP', '日本', '🇯🇵', 41.7687, 140.7288, ['hakodate', '函館', '하코다테'], []],
  ['jp-matsuyama', '松山／四國', 'Matsuyama / Shikoku', 'JP', '日本', '🇯🇵', 33.8392, 132.7657, ['matsuyama', 'takamatsu', 'shikoku', '松山', '高松', '四国'], []],
  ['jp-aomori', '青森', 'Aomori', 'JP', '日本', '🇯🇵', 40.8222, 140.7474, ['aomori', '青森'], []],
  ['jp-narita', '成田', 'Narita', 'JP', '日本', '🇯🇵', 35.7767, 140.3189, ['narita', '成田', '成田空港', '나리타'], []],

  // 韓國 (9)
  ['kr-seoul', '首爾', 'Seoul', 'KR', '韓國', '🇰🇷', 37.5665, 126.9780, ['seoul', 'myeongdong', 'hongdae', 'gangnam', 'itaewon', '首爾', 'ソウル', '서울', '명동', '홍대', 'โซล'], ['ICN', 'GMP']],
  ['kr-busan', '釜山', 'Busan', 'KR', '韓國', '🇰🇷', 35.1796, 129.0756, ['busan', 'haeundae', '釜山', 'プサン', '부산', '해운대', 'ปูซาน'], ['PUS']],
  ['kr-jeju', '濟州島', 'Jeju', 'KR', '韓國', '🇰🇷', 33.4996, 126.5312, ['jeju', '濟州', '済州', '제주', '제주도', 'เชจู'], ['CJU']],
  ['kr-incheon', '仁川', 'Incheon', 'KR', '韓國', '🇰🇷', 37.4563, 126.7052, ['incheon', '仁川', '인천'], []],
  ['kr-daegu', '大邱', 'Daegu', 'KR', '韓國', '🇰🇷', 35.8714, 128.6014, ['daegu', '大邱', '대구'], []],
  ['kr-gyeongju', '慶州', 'Gyeongju', 'KR', '韓國', '🇰🇷', 35.8562, 129.2247, ['gyeongju', '慶州', '경주'], []],
  ['kr-jeonju', '全州', 'Jeonju', 'KR', '韓國', '🇰🇷', 35.8242, 127.1480, ['jeonju', '全州', '전주'], []],
  ['kr-gangneung', '江陵／束草', 'Gangneung / Sokcho', 'KR', '韓國', '🇰🇷', 37.7519, 128.8761, ['gangneung', 'sokcho', '강릉', '속초'], []],
  ['kr-suwon', '水原', 'Suwon', 'KR', '韓國', '🇰🇷', 37.2636, 127.0286, ['suwon', '水原', '수원'], []],

  // 港澳與中國大陸樞紐 (11)
  ['hk-hongkong', '香港', 'Hong Kong', 'HK', '香港', '🇭🇰', 22.3193, 114.1694, ['hong kong', 'hongkong', 'kowloon', 'tsim sha tsui', '香港', '九龍', '홍콩', 'ฮ่องกง'], ['HKG']],
  ['mo-macau', '澳門', 'Macau', 'MO', '澳門', '🇲🇴', 22.1987, 113.5439, ['macau', 'macao', '澳門', 'マカオ', '마카오', 'มาเก๊า'], ['MFM']],
  ['cn-shanghai', '上海', 'Shanghai', 'CN', '中國', '🇨🇳', 31.2304, 121.4737, ['shanghai', '上海', '상하이', 'เซี่ยงไฮ้'], ['PVG', 'SHA']],
  ['cn-beijing', '北京', 'Beijing', 'CN', '中國', '🇨🇳', 39.9042, 116.4074, ['beijing', '北京', '베이징'], ['PEK', 'PKX']],
  ['cn-guangzhou', '廣州', 'Guangzhou', 'CN', '中國', '🇨🇳', 23.1291, 113.2644, ['guangzhou', '廣州', '広州', '광저우'], ['CAN']],
  ['cn-shenzhen', '深圳', 'Shenzhen', 'CN', '中國', '🇨🇳', 22.5431, 114.0579, ['shenzhen', '深圳', '선전'], ['SZX']],
  ['cn-chengdu', '成都', 'Chengdu', 'CN', '中國', '🇨🇳', 30.5728, 104.0668, ['chengdu', '成都', '청두'], ['CTU', 'TFU']],
  ['cn-xiamen', '廈門', 'Xiamen', 'CN', '中國', '🇨🇳', 24.4798, 118.0894, ['xiamen', '廈門', 'アモイ'], ['XMN']],
  ['cn-hangzhou', '杭州', 'Hangzhou', 'CN', '中國', '🇨🇳', 30.2741, 120.1551, ['hangzhou', '杭州'], ['HGH']],
  ['cn-chongqing', '重慶', 'Chongqing', 'CN', '中國', '🇨🇳', 29.4316, 106.9123, ['chongqing', '重慶', '충칭'], ['CKG']],
  ['cn-xian', '西安', 'Xi’an', 'CN', '中國', '🇨🇳', 34.3416, 108.9398, ['xi\'an', 'xian', '西安'], ['XIY']],

  // 東南亞 (32)
  ['th-bangkok', '曼谷', 'Bangkok', 'TH', '泰國', '🇹🇭', 13.7563, 100.5018, ['bangkok', 'suvarnabhumi', '曼谷', 'バンコク', '방콕', 'กรุงเทพ'], ['BKK', 'DMK']],
  ['th-chiangmai', '清邁', 'Chiang Mai', 'TH', '泰國', '🇹🇭', 18.7883, 98.9853, ['chiang mai', 'chiangmai', '清邁', 'チェンマイ', '치앙마이', 'เชียงใหม่'], ['CNX']],
  ['th-phuket', '普吉島', 'Phuket', 'TH', '泰國', '🇹🇭', 7.8804, 98.3923, ['phuket', '普吉', 'プーケット', '푸켓', 'ภูเก็ต'], ['HKT']],
  ['th-pattaya', '芭達雅', 'Pattaya', 'TH', '泰國', '🇹🇭', 12.9236, 100.8825, ['pattaya', '芭達雅', 'パタヤ', '파타야', 'พัทยา'], []],
  ['th-krabi', '喀比', 'Krabi', 'TH', '泰國', '🇹🇭', 8.0863, 98.9063, ['krabi', '喀比', 'กระบี่'], ['KBV']],
  ['th-samui', '蘇美島', 'Koh Samui', 'TH', '泰國', '🇹🇭', 9.5120, 100.0136, ['koh samui', 'samui', '蘇美島', 'サムイ島', 'เกาะสมุย'], ['USM']],
  ['th-ayutthaya', '大城', 'Ayutthaya', 'TH', '泰國', '🇹🇭', 14.3532, 100.5684, ['ayutthaya', 'アユタヤ', 'อยุธยา'], []],
  ['sg-singapore', '新加坡', 'Singapore', 'SG', '新加坡', '🇸🇬', 1.3521, 103.8198, ['singapore', 'changi', 'marina bay', 'sentosa', '新加坡', 'シンガポール', '싱가포르', 'สิงคโปร์'], ['SIN']],
  ['my-kl', '吉隆坡', 'Kuala Lumpur', 'MY', '馬來西亞', '🇲🇾', 3.1390, 101.6869, ['kuala lumpur', 'petronas', '吉隆坡', 'クアラルンプール', '쿠알라룸푸르', 'กัวลาลัมเปอร์'], ['KUL']],
  ['my-penang', '檳城', 'Penang', 'MY', '馬來西亞', '🇲🇾', 5.4141, 100.3288, ['penang', 'george town penang', '檳城', 'ペナン', '페낭', 'ปีนัง'], ['PEN']],
  ['my-kk', '亞庇／沙巴', 'Kota Kinabalu / Sabah', 'MY', '馬來西亞', '🇲🇾', 5.9804, 116.0735, ['kota kinabalu', 'sabah', '亞庇', '沙巴', '코타키나발루'], ['BKI']],
  ['my-langkawi', '蘭卡威', 'Langkawi', 'MY', '馬來西亞', '🇲🇾', 6.3500, 99.8000, ['langkawi', '蘭卡威', 'ランカウイ'], ['LGK']],
  ['my-malacca', '麻六甲', 'Malacca', 'MY', '馬來西亞', '🇲🇾', 2.1896, 102.2501, ['malacca', 'melaka', '麻六甲', '馬六甲', 'マラッカ'], []],
  ['my-johor', '新山', 'Johor Bahru', 'MY', '馬來西亞', '🇲🇾', 1.4927, 103.7414, ['johor bahru', '新山'], ['JHB']],
  ['vn-hanoi', '河內', 'Hanoi', 'VN', '越南', '🇻🇳', 21.0285, 105.8542, ['hanoi', 'ha noi', '河內', 'ハノイ', '하노이', 'hà nội'], ['HAN']],
  ['vn-hcmc', '胡志明市', 'Ho Chi Minh City', 'VN', '越南', '🇻🇳', 10.8231, 106.6297, ['ho chi minh', 'saigon', '胡志明', '西貢', 'ホーチミン', '호치민', 'hồ chí minh'], ['SGN']],
  ['vn-danang', '峴港', 'Da Nang', 'VN', '越南', '🇻🇳', 16.0544, 108.2022, ['da nang', 'danang', 'hoi an', '峴港', '會安', 'ダナン', '다낭', 'đà nẵng'], ['DAD']],
  ['vn-phuquoc', '富國島', 'Phu Quoc', 'VN', '越南', '🇻🇳', 10.2899, 103.9840, ['phu quoc', '富國島', '푸꾸옥', 'phú quốc'], ['PQC']],
  ['vn-nhatrang', '芽莊', 'Nha Trang', 'VN', '越南', '🇻🇳', 12.2388, 109.1967, ['nha trang', '芽莊', '나트랑'], ['CXR']],
  ['vn-halong', '下龍灣', 'Ha Long Bay', 'VN', '越南', '🇻🇳', 20.9101, 107.1839, ['ha long', 'halong bay', '下龍灣', '하롱베이'], []],
  ['vn-dalat', '大叻', 'Da Lat', 'VN', '越南', '🇻🇳', 11.9404, 108.4583, ['da lat', 'dalat', '大叻', '달랏'], []],
  ['ph-manila', '馬尼拉', 'Manila', 'PH', '菲律賓', '🇵🇭', 14.5995, 120.9842, ['manila', 'makati', '馬尼拉', 'マニラ', '마닐라'], ['MNL']],
  ['ph-cebu', '宿霧', 'Cebu', 'PH', '菲律賓', '🇵🇭', 10.3157, 123.8854, ['cebu', 'bohol', '宿霧', '薄荷島', 'セブ', '세부'], ['CEB']],
  ['ph-boracay', '長灘島', 'Boracay', 'PH', '菲律賓', '🇵🇭', 11.9674, 121.9248, ['boracay', '長灘島', '보라카이'], []],
  ['ph-palawan', '巴拉望', 'Palawan', 'PH', '菲律賓', '🇵🇭', 9.8349, 118.7384, ['palawan', 'el nido', 'coron', '巴拉望'], []],
  ['id-bali', '峇里島', 'Bali', 'ID', '印尼', '🇮🇩', -8.4095, 115.1889, ['bali', 'ubud', 'denpasar', 'seminyak', 'canggu', '峇里島', 'バリ島', '발리', 'บาหลี'], ['DPS']],
  ['id-jakarta', '雅加達', 'Jakarta', 'ID', '印尼', '🇮🇩', -6.2088, 106.8456, ['jakarta', '雅加達', 'ジャカルタ', '자카르타'], ['CGK']],
  ['id-yogyakarta', '日惹', 'Yogyakarta', 'ID', '印尼', '🇮🇩', -7.7956, 110.3695, ['yogyakarta', 'borobudur', '日惹', 'ジョグジャカルタ'], ['YIA']],
  ['id-surabaya', '泗水', 'Surabaya', 'ID', '印尼', '🇮🇩', -7.2575, 112.7521, ['surabaya', 'bromo', '泗水'], ['SUB']],
  ['kh-siemreap', '暹粒／吳哥窟', 'Siem Reap / Angkor', 'KH', '柬埔寨', '🇰🇭', 13.3671, 103.8448, ['siem reap', 'angkor wat', '吳哥窟', '暹粒', 'シェムリアップ'], ['SAI', 'REP']],
  ['kh-phnompenh', '金邊', 'Phnom Penh', 'KH', '柬埔寨', '🇰🇭', 11.5564, 104.9282, ['phnom penh', '金邊', 'プノンペン'], ['PNH']],
  ['la-luangprabang', '龍坡邦', 'Luang Prabang', 'LA', '寮國', '🇱🇦', 19.8833, 102.1347, ['luang prabang', 'vientiane', '龍坡邦', '永珍'], ['LPQ', 'VTE']],

  // 大洋洲 (13)
  ['au-sydney', '雪梨', 'Sydney', 'AU', '澳洲', '🇦🇺', -33.8688, 151.2093, ['sydney', 'bondi', '雪梨', 'シドニー', '시드니', 'ซิดนีย์'], ['SYD']],
  ['au-melbourne', '墨爾本', 'Melbourne', 'AU', '澳洲', '🇦🇺', -37.8136, 144.9631, ['melbourne', '墨爾本', 'メルボルン', '멜버른'], ['MEL']],
  ['au-brisbane', '布里斯本', 'Brisbane', 'AU', '澳洲', '🇦🇺', -27.4698, 153.0251, ['brisbane', 'gold coast', '布里斯本', '黃金海岸', 'ブリスベン'], ['BNE']],
  ['au-perth', '伯斯', 'Perth', 'AU', '澳洲', '🇦🇺', -31.9505, 115.8605, ['perth', '伯斯', 'パース'], ['PER']],
  ['au-cairns', '凱恩斯', 'Cairns', 'AU', '澳洲', '🇦🇺', -16.9186, 145.7781, ['cairns', 'great barrier reef', '凱恩斯', '大堡礁'], ['CNS']],
  ['au-adelaide', '阿得雷德', 'Adelaide', 'AU', '澳洲', '🇦🇺', -34.9285, 138.6007, ['adelaide', '阿得雷德', 'アデレード'], ['ADL']],
  ['au-hobart', '荷巴特／塔斯馬尼亞', 'Hobart / Tasmania', 'AU', '澳洲', '🇦🇺', -42.8821, 147.3272, ['hobart', 'tasmania', '塔斯馬尼亞'], ['HBA']],
  ['nz-auckland', '奧克蘭', 'Auckland', 'NZ', '紐西蘭', '🇳🇿', -36.8485, 174.7633, ['auckland', '奧克蘭', 'オークランド', '오클랜드'], ['AKL']],
  ['nz-queenstown', '皇后鎮', 'Queenstown', 'NZ', '紐西蘭', '🇳🇿', -45.0312, 168.6626, ['queenstown', 'milford sound', '皇后鎮', 'クイーンズタウン'], ['ZQN']],
  ['nz-christchurch', '基督城', 'Christchurch', 'NZ', '紐西蘭', '🇳🇿', -43.5321, 172.6362, ['christchurch', '基督城'], ['CHC']],
  ['nz-wellington', '威靈頓', 'Wellington', 'NZ', '紐西蘭', '🇳🇿', -41.2865, 174.7762, ['wellington', '威靈頓'], ['WLG']],
  ['gu-guam', '關島', 'Guam', 'GU', '關島', '🇬🇺', 13.4443, 144.7937, ['guam', '關島', 'グアム', '괌'], ['GUM']],
  ['pw-palau', '帛琉', 'Palau', 'PW', '帛琉', '🇵🇼', 7.5150, 134.5825, ['palau', '帛琉', 'パラオ'], ['ROR']],

  // 南亞與中東 (16)
  ['in-delhi', '新德里', 'New Delhi', 'IN', '印度', '🇮🇳', 28.6139, 77.2090, ['new delhi', 'delhi', 'agra', 'taj mahal', '新德里', '德里', 'デリー'], ['DEL']],
  ['in-mumbai', '孟買', 'Mumbai', 'IN', '印度', '🇮🇳', 19.0760, 72.8777, ['mumbai', '孟買', 'ムンバイ'], ['BOM']],
  ['in-bengaluru', '班加羅爾', 'Bengaluru', 'IN', '印度', '🇮🇳', 12.9716, 77.5946, ['bengaluru', 'bangalore', '班加羅爾'], ['BLR']],
  ['in-jaipur', '齋浦爾', 'Jaipur', 'IN', '印度', '🇮🇳', 26.9124, 75.7873, ['jaipur', '齋浦爾'], []],
  ['in-goa', '果阿', 'Goa', 'IN', '印度', '🇮🇳', 15.2993, 74.1240, ['goa', '果阿'], []],
  ['np-kathmandu', '加德滿都', 'Kathmandu', 'NP', '尼泊爾', '🇳🇵', 27.7172, 85.3240, ['kathmandu', 'pokhara', '加德滿都', 'カトマンズ'], ['KTM']],
  ['lk-colombo', '可倫坡', 'Colombo', 'LK', '斯里蘭卡', '🇱🇰', 6.9271, 79.8612, ['colombo', 'kandy', 'elle sri lanka', '可倫坡'], ['CMB']],
  ['mv-male', '馬爾地夫', 'Maldives', 'MV', '馬爾地夫', '🇲🇻', 4.1755, 73.5093, ['maldives', '馬爾地夫', 'モルディブ', '몰디브'], ['MLE']],
  ['ae-dubai', '杜拜', 'Dubai', 'AE', '阿聯', '🇦🇪', 25.2048, 55.2708, ['dubai', 'burj khalifa', '杜拜', 'ドバイ', '두바이', 'ดูไบ'], ['DXB']],
  ['ae-abudhabi', '阿布達比', 'Abu Dhabi', 'AE', '阿聯', '🇦🇪', 24.4539, 54.3773, ['abu dhabi', '阿布達比', 'アブダビ'], ['AUH']],
  ['qa-doha', '杜哈', 'Doha', 'QA', '卡達', '🇶🇦', 25.2854, 51.5310, ['doha', '杜哈', 'ドーハ'], ['DOH']],
  ['tr-istanbul', '伊斯坦堡', 'Istanbul', 'TR', '土耳其', '🇹🇷', 41.0082, 28.9784, ['istanbul', '伊斯坦堡', 'イスタンブール', '이스탄불'], ['IST', 'SAW']],
  ['tr-cappadocia', '卡帕多奇亞', 'Cappadocia', 'TR', '土耳其', '🇹🇷', 38.6431, 34.8289, ['cappadocia', 'goreme', '卡帕多奇亞', 'カッパドキア'], []],
  ['tr-antalya', '安塔利亞', 'Antalya', 'TR', '土耳其', '🇹🇷', 36.8969, 30.7133, ['antalya', '安塔利亞'], ['AYT']],
  ['jo-amman', '安曼／佩特拉', 'Amman / Petra', 'JO', '約旦', '🇯🇴', 31.9454, 35.9284, ['amman', 'petra', 'wadi rum', '安曼', '佩特拉'], ['AMM']],
  ['il-telaviv', '特拉維夫／耶路撒冷', 'Tel Aviv / Jerusalem', 'IL', '以色列', '🇮🇱', 32.0853, 34.7818, ['tel aviv', 'jerusalem', '特拉維夫', '耶路撒冷'], ['TLV']],

  // 歐洲 (42)
  ['gb-london', '倫敦', 'London', 'GB', '英國', '🇬🇧', 51.5074, -0.1278, ['london', 'heathrow', 'westminster', 'soho london', '倫敦', 'ロンドン', '런던', 'ลอนดอน'], ['LHR', 'LGW', 'STN']],
  ['gb-edinburgh', '愛丁堡', 'Edinburgh', 'GB', '英國', '🇬🇧', 55.9533, -3.1883, ['edinburgh', '愛丁堡', 'エディンバラ', '에든버러'], ['EDI']],
  ['gb-manchester', '曼徹斯特', 'Manchester', 'GB', '英國', '🇬🇧', 53.4808, -2.2426, ['manchester', '曼徹斯特'], ['MAN']],
  ['gb-oxford', '牛津／劍橋', 'Oxford / Cambridge', 'GB', '英國', '🇬🇧', 51.7520, -1.2577, ['oxford', 'cambridge', '牛津', '劍橋'], []],
  ['ie-dublin', '都柏林', 'Dublin', 'IE', '愛爾蘭', '🇮🇪', 53.3498, -6.2603, ['dublin', '都柏林', 'ダブリン'], ['DUB']],
  ['fr-paris', '巴黎', 'Paris', 'FR', '法國', '🇫🇷', 48.8566, 2.3522, ['paris', 'eiffel tower', 'louvre', 'montmartre', '巴黎', 'パリ', '파리', 'ปารีส'], ['CDG', 'ORY']],
  ['fr-lyon', '里昂', 'Lyon', 'FR', '法國', '🇫🇷', 45.7640, 4.8357, ['lyon', '里昂', 'リヨン'], ['LYS']],
  ['fr-marseille', '馬賽／蔚藍海岸', 'Marseille / Côte d’Azur', 'FR', '法國', '🇫🇷', 43.2965, 5.3698, ['marseille', 'cannes', 'monaco', 'nice, france', '馬賽', '尼斯', 'ニース', '摩納哥'], ['NCE', 'MRS']],
  ['nl-amsterdam', '阿姆斯特丹', 'Amsterdam', 'NL', '荷蘭', '🇳🇱', 52.3676, 4.9041, ['amsterdam', 'schiphol', '阿姆斯特丹', 'アムステルダム', '암스테르담'], ['AMS']],
  ['nl-rotterdam', '鹿特丹', 'Rotterdam', 'NL', '荷蘭', '🇳🇱', 51.9244, 4.4777, ['rotterdam', '鹿特丹'], []],
  ['be-brussels', '布魯塞爾', 'Brussels', 'BE', '比利時', '🇧🇪', 50.8503, 4.3517, ['brussels', 'bruges', 'antwerp', '布魯塞爾', '布魯日', 'ブリュッセル'], ['BRU']],
  ['de-berlin', '柏林', 'Berlin', 'DE', '德國', '🇩🇪', 52.5200, 13.4050, ['berlin', '柏林', 'ベルリン', '베를린'], ['BER']],
  ['de-munich', '慕尼黑', 'Munich', 'DE', '德國', '🇩🇪', 48.1351, 11.5820, ['munich', 'münchen', 'munchen', '慕尼黑', 'ミュンヘン', '뮌헨'], ['MUC']],
  ['de-frankfurt', '法蘭克福', 'Frankfurt', 'DE', '德國', '🇩🇪', 50.1109, 8.6821, ['frankfurt', '法蘭克福', 'フランクフルト', '프랑크푸르트'], ['FRA']],
  ['de-hamburg', '漢堡', 'Hamburg', 'DE', '德國', '🇩🇪', 53.5511, 9.9937, ['hamburg', '漢堡', 'ハンブルク'], ['HAM']],
  ['de-cologne', '科隆', 'Cologne', 'DE', '德國', '🇩🇪', 50.9375, 6.9603, ['cologne', 'köln', '科隆', 'ケルン'], ['CGN']],
  ['ch-zurich', '蘇黎世', 'Zurich', 'CH', '瑞士', '🇨🇭', 47.3769, 8.5417, ['zurich', 'zürich', '蘇黎世', 'チューリッヒ', '취리히'], ['ZRH']],
  ['ch-geneva', '日內瓦', 'Geneva', 'CH', '瑞士', '🇨🇭', 46.2044, 6.1432, ['geneva', '日內瓦', 'ジュネーブ'], ['GVA']],
  ['ch-interlaken', '因特拉肯／少女峰', 'Interlaken / Jungfrau', 'CH', '瑞士', '🇨🇭', 46.6863, 7.8632, ['interlaken', 'grindelwald', 'zermatt', 'lucerne', 'luzern', '因特拉肯', '策馬特', '少女峰', '琉森'], []],
  ['at-vienna', '維也納', 'Vienna', 'AT', '奧地利', '🇦🇹', 48.2082, 16.3738, ['vienna', 'wien', '維也納', 'ウィーン', '비엔나'], ['VIE']],
  ['at-salzburg', '薩爾茨堡／哈修塔特', 'Salzburg / Hallstatt', 'AT', '奧地利', '🇦🇹', 47.8095, 13.0550, ['salzburg', 'hallstatt', '薩爾茨堡', '哈修塔特'], ['SZG']],
  ['it-rome', '羅馬', 'Rome', 'IT', '義大利', '🇮🇹', 41.9028, 12.4964, ['rome', 'roma', 'vatican', 'colosseum', '羅馬', 'ローマ', '로마'], ['FCO']],
  ['it-venice', '威尼斯', 'Venice', 'IT', '義大利', '🇮🇹', 45.4408, 12.3155, ['venice', 'venezia', '威尼斯', 'ヴェネツィア', '베네치아'], ['VCE']],
  ['it-milan', '米蘭', 'Milan', 'IT', '義大利', '🇮🇹', 45.4642, 9.1900, ['milan', 'milano', '米蘭', 'ミラノ', '밀라노'], ['MXP', 'LIN']],
  ['it-florence', '佛羅倫斯', 'Florence', 'IT', '義大利', '🇮🇹', 43.7696, 11.2558, ['florence', 'firenze', 'tuscany', '佛羅倫斯', 'フィレンツェ', '피렌체'], ['FLR']],
  ['it-naples', '拿坡里／阿瑪菲', 'Naples / Amalfi', 'IT', '義大利', '🇮🇹', 40.8518, 14.2681, ['naples', 'napoli', 'amalfi', 'positano', '拿坡里', '阿瑪菲'], ['NAP']],
  ['es-barcelona', '巴塞隆納', 'Barcelona', 'ES', '西班牙', '🇪🇸', 41.3874, 2.1686, ['barcelona', 'sagrada familia', '巴塞隆納', 'バルセロナ', '바르셀로나'], ['BCN']],
  ['es-madrid', '馬德里', 'Madrid', 'ES', '西班牙', '🇪🇸', 40.4168, -3.7038, ['madrid', '馬德里', 'マドリード', '마드리드'], ['MAD']],
  ['es-seville', '塞維利亞', 'Seville', 'ES', '西班牙', '🇪🇸', 37.3891, -5.9845, ['seville', 'sevilla', 'granada', '塞維利亞', '格拉納達'], ['SVQ']],
  ['pt-lisbon', '里斯本', 'Lisbon', 'PT', '葡萄牙', '🇵🇹', 38.7223, -9.1393, ['lisbon', 'lisboa', 'sintra', '里斯本', 'リスボン', '리스본'], ['LIS']],
  ['pt-porto', '波多', 'Porto', 'PT', '葡萄牙', '🇵🇹', 41.1579, -8.6291, ['porto', '波多', 'ポルト', '포르투'], ['OPO']],
  ['cz-prague', '布拉格', 'Prague', 'CZ', '捷克', '🇨🇿', 50.0755, 14.4378, ['prague', 'praha', '布拉格', 'プラハ', '프라하'], ['PRG']],
  ['hu-budapest', '布達佩斯', 'Budapest', 'HU', '匈牙利', '🇭🇺', 47.4979, 19.0402, ['budapest', '布達佩斯', 'ブダペスト', '부다페스트'], ['BUD']],
  ['pl-warsaw', '華沙／克拉科夫', 'Warsaw / Krakow', 'PL', '波蘭', '🇵🇱', 52.2297, 21.0122, ['warsaw', 'krakow', 'kraków', '華沙', '克拉科夫'], ['WAW']],
  ['gr-athens', '雅典', 'Athens', 'GR', '希臘', '🇬🇷', 37.9838, 23.7275, ['athens', 'acropolis', '雅典', 'アテネ', '아테네'], ['ATH']],
  ['gr-santorini', '聖托里尼', 'Santorini', 'GR', '希臘', '🇬🇷', 36.3932, 25.4615, ['santorini', 'mykonos', '聖托里尼', 'サントリーニ'], ['JTR']],
  ['hr-dubrovnik', '杜布羅夫尼克／克羅埃西亞', 'Dubrovnik / Split', 'HR', '克羅埃西亞', '🇭🇷', 42.6507, 18.0944, ['dubrovnik', 'zagreb', '杜布羅夫尼克'], ['DBV']],
  ['se-stockholm', '斯德哥爾摩', 'Stockholm', 'SE', '瑞典', '🇸🇪', 59.3293, 18.0686, ['stockholm', '斯德哥爾摩', 'ストックホルム', '스톡홀름'], ['ARN']],
  ['dk-copenhagen', '哥本哈根', 'Copenhagen', 'DK', '丹麥', '🇩🇰', 55.6761, 12.5683, ['copenhagen', '哥本哈根', 'コペンハーゲン', '코펜하겐'], ['CPH']],
  ['no-oslo', '奧斯陸／特羅姆瑟', 'Oslo / Tromso', 'NO', '挪威', '🇳🇴', 59.9139, 10.7522, ['oslo', 'bergen', 'tromso', 'tromsø', 'lofoten', '奧斯陸', '特羅姆瑟', '羅浮敦'], ['OSL', 'TOS']],
  ['fi-helsinki', '赫爾辛基／羅瓦涅米', 'Helsinki / Rovaniemi', 'FI', '芬蘭', '🇫🇮', 60.1699, 24.9384, ['helsinki', 'rovaniemi', 'lapland', '赫爾辛基', 'ヘルシンキ', '헬싱키'], ['HEL']],
  ['is-reykjavik', '雷克雅維克', 'Reykjavik', 'IS', '冰島', '🇮🇸', 64.1466, -21.9426, ['reykjavik', 'reykjavík', '雷克雅維克', 'レイキャビク', '레이캬비크'], ['KEF']],

  // 美洲 (36)
  ['us-nyc', '紐約', 'New York City', 'US', '美國', '🇺🇸', 40.7128, -74.0060, ['new york', 'nyc', 'manhattan', 'brooklyn', 'times square', '紐約', 'ニューヨーク', '뉴욕', 'นิวยอร์ก'], ['JFK', 'EWR', 'LGA']],
  ['us-la', '洛杉磯', 'Los Angeles', 'US', '美國', '🇺🇸', 34.0522, -118.2437, ['los angeles', 'hollywood', 'santa monica', '洛杉磯', 'ロサンゼルス', '로스앤젤레스'], ['LAX', 'ONT']],
  ['us-sf', '舊金山', 'San Francisco', 'US', '美國', '🇺🇸', 37.7749, -122.4194, ['san francisco', 'bay area', 'silicon valley', 'golden gate', '舊金山', '三藩市', 'サンフランシスコ', '샌프란시스코'], ['SFO', 'SJC']],
  ['us-seattle', '西雅圖', 'Seattle', 'US', '美國', '🇺🇸', 47.6062, -122.3321, ['seattle', '西雅圖', 'シアトル', '시애틀'], ['SEA']],
  ['us-chicago', '芝加哥', 'Chicago', 'US', '美國', '🇺🇸', 41.8781, -87.6298, ['chicago', '芝加哥', 'シカゴ', '시카고'], ['ORD']],
  ['us-boston', '波士頓', 'Boston', 'US', '美國', '🇺🇸', 42.3601, -71.0589, ['boston', '波士頓', 'ボストン', '보스턴'], ['BOS']],
  ['us-dc', '華盛頓特區', 'Washington, D.C.', 'US', '美國', '🇺🇸', 38.9072, -77.0369, ['washington dc', 'washington, d.c.', '華盛頓特區', 'ワシントンdc'], ['IAD', 'DCA']],
  ['us-miami', '邁阿密', 'Miami', 'US', '美國', '🇺🇸', 25.7617, -80.1918, ['miami', '邁阿密', 'マイアミ', '마이애미'], ['MIA']],
  ['us-vegas', '拉斯維加斯', 'Las Vegas', 'US', '美國', '🇺🇸', 36.1699, -115.1398, ['las vegas', 'grand canyon', '拉斯維加斯', 'ラスベガス', '라스베가스'], ['LAS']],
  ['us-hawaii', '夏威夷／檀香山', 'Hawaii / Honolulu', 'US', '美國', '🇺🇸', 21.3069, -157.8583, ['hawaii', 'honolulu', 'waikiki', 'maui', 'oahu', '夏威夷', '檀香山', 'ハワイ', '하와이'], ['HNL']],
  ['us-houston', '休士頓', 'Houston', 'US', '美國', '🇺🇸', 29.7604, -95.3698, ['houston', '休士頓', 'ヒューストン'], ['IAH']],
  ['us-dallas', '達拉斯', 'Dallas', 'US', '美國', '🇺🇸', 32.7767, -96.7970, ['dallas', '達拉斯'], ['DFW']],
  ['us-austin', '奧斯汀', 'Austin', 'US', '美國', '🇺🇸', 30.2672, -97.7431, ['austin texas', 'austin, tx', '奧斯汀'], ['AUS']],
  ['us-atlanta', '亞特蘭大', 'Atlanta', 'US', '美國', '🇺🇸', 33.7490, -84.3880, ['atlanta', '亞特蘭大'], ['ATL']],
  ['us-denver', '丹佛', 'Denver', 'US', '美國', '🇺🇸', 39.7392, -104.9903, ['denver', '丹佛'], ['DEN']],
  ['us-sandiego', '聖地牙哥', 'San Diego', 'US', '美國', '🇺🇸', 32.7157, -117.1611, ['san diego', '聖地牙哥'], ['SAN']],
  ['us-portland', '波特蘭', 'Portland', 'US', '美國', '🇺🇸', 45.5152, -122.6784, ['portland', '波特蘭', 'ポートランド'], ['PDX']],
  ['us-orlando', '奧蘭多', 'Orlando', 'US', '美國', '🇺🇸', 28.5383, -81.3792, ['orlando', '奧蘭多'], ['MCO']],
  ['us-neworleans', '紐奧良', 'New Orleans', 'US', '美國', '🇺🇸', 29.9511, -90.0715, ['new orleans', '紐奧良'], ['MSY']],
  ['us-alaska', '阿拉斯加／安克拉治', 'Anchorage / Fairbanks', 'US', '美國', '🇺🇸', 61.2181, -149.9003, ['alaska', 'anchorage', 'fairbanks', '阿拉斯加'], ['ANC']],
  ['ca-vancouver', '溫哥華', 'Vancouver', 'CA', '加拿大', '🇨🇦', 49.2827, -123.1207, ['vancouver', 'whistler', '溫哥華', 'バンクーバー', '밴쿠버'], ['YVR']],
  ['ca-toronto', '多倫多', 'Toronto', 'CA', '加拿大', '🇨🇦', 43.6532, -79.3832, ['toronto', 'niagara falls', '多倫多', 'トロント', '토론토'], ['YYZ']],
  ['ca-montreal', '蒙特婁', 'Montreal', 'CA', '加拿大', '🇨🇦', 45.5017, -73.5673, ['montreal', 'montréal', 'quebec city', '蒙特婁', '魁北克'], ['YUL']],
  ['ca-banff', '班夫／卡加利', 'Banff / Calgary', 'CA', '加拿大', '🇨🇦', 51.1784, -115.5708, ['banff', 'calgary', 'jasper', '班夫', '卡加利'], ['YYC']],
  ['ca-ottawa', '渥太華', 'Ottawa', 'CA', '加拿大', '🇨🇦', 45.4215, -75.6972, ['ottawa', '渥太華'], ['YOW']],
  ['mx-cdmx', '墨西哥城', 'Mexico City', 'MX', '墨西哥', '🇲🇽', 19.4326, -99.1332, ['mexico city', 'cdmx', '墨西哥城', 'メキシコシティ'], ['MEX']],
  ['mx-cancun', '坎昆', 'Cancun', 'MX', '墨西哥', '🇲🇽', 21.1619, -86.8515, ['cancun', 'cancún', 'tulum', '坎昆'], ['CUN']],
  ['br-rio', '里約熱內盧', 'Rio de Janeiro', 'BR', '巴西', '🇧🇷', -22.9068, -43.1729, ['rio de janeiro', '里約熱內盧'], ['GIG']],
  ['br-saopaulo', '聖保羅', 'Sao Paulo', 'BR', '巴西', '🇧🇷', -23.5505, -46.6333, ['sao paulo', 'são paulo', '聖保羅'], ['GRU']],
  ['ar-buenosaires', '布宜諾斯艾利斯', 'Buenos Aires', 'AR', '阿根廷', '🇦🇷', -34.6037, -58.3816, ['buenos aires', 'patagonia', '布宜諾斯艾利斯'], ['EZE']],
  ['pe-lima', '利馬／馬丘比丘', 'Lima / Cusco', 'PE', '秘魯', '🇵🇪', -12.0464, -77.0428, ['lima peru', 'cusco', 'machu picchu', '馬丘比丘', '庫斯科'], ['LIM']],
  ['cl-santiago', '聖地牙哥 (智利)', 'Santiago', 'CL', '智利', '🇨🇱', -33.4489, -70.6693, ['santiago de chile', 'atacama', '智利聖地牙哥'], ['SCL']],
  ['co-bogota', '波哥大／麥德林', 'Bogota / Medellin', 'CO', '哥倫比亞', '🇨🇴', 4.7110, -74.0721, ['bogota', 'bogotá', 'medellin', 'cartagena', '波哥大'], ['BOG']],

  // 非洲 (6)
  ['eg-cairo', '開羅', 'Cairo', 'EG', '埃及', '🇪🇬', 30.0444, 31.2357, ['cairo', 'giza', 'luxor', '開羅', 'カイロ'], ['CAI']],
  ['ma-marrakech', '馬拉喀什／卡薩布蘭卡', 'Marrakech / Casablanca', 'MA', '摩洛哥', '🇲🇦', 31.6295, -7.9811, ['marrakech', 'casablanca', 'chefchaouen', '馬拉喀什', '卡薩布蘭卡'], ['CMN', 'RAK']],
  ['za-capetown', '開普敦', 'Cape Town', 'ZA', '南非', '🇿🇦', -33.9249, 18.4241, ['cape town', '開普敦', 'ケープタウン'], ['CPT']],
  ['za-johannesburg', '約翰尼斯堡', 'Johannesburg', 'ZA', '南非', '🇿🇦', -26.2041, 28.0473, ['johannesburg', '約翰尼斯堡'], ['JNB']],
  ['ke-nairobi', '奈洛比', 'Nairobi', 'KE', '肯亞', '🇰🇪', -1.2921, 36.8219, ['nairobi', 'masai mara', '奈洛比'], ['NBO']],
  ['tz-zanzibar', '尚吉巴／塞倫蓋提', 'Zanzibar / Serengeti', 'TZ', '坦尚尼亞', '🇹🇿', -6.1659, 39.2026, ['zanzibar', 'serengeti', 'kilimanjaro', '尚吉巴'], ['ZNZ']]
];

// Layer 3：80 個主要國家名稱與國旗 Emoji
// 格式：[code, name, enName, flag, lat, lon, aliases]
const WORLD_COUNTRIES_RAW = [
  ['TW', '台灣', 'Taiwan', '🇹🇼', 23.6978, 120.9605, ['taiwan', 'formosa', '台灣', '臺灣', '台湾', '대만', 'ไต้หวัน', 'đài loan']],
  ['JP', '日本', 'Japan', '🇯🇵', 36.2048, 138.2529, ['japan', '日本', '일본', 'ญี่ปุ่น', 'nhật bản']],
  ['KR', '韓國', 'South Korea', '🇰🇷', 35.9078, 127.7669, ['south korea', 'korea', '韓國', '韓国', '한국', 'เกาหลีใต้', 'hàn quốc']],
  ['HK', '香港', 'Hong Kong', '🇭🇰', 22.3193, 114.1694, ['hong kong', '香港', '홍콩']],
  ['MO', '澳門', 'Macau', '🇲🇴', 22.1987, 113.5439, ['macau', 'macao', '澳門', 'マカオ']],
  ['TH', '泰國', 'Thailand', '🇹🇭', 15.8700, 100.9925, ['thailand', '泰國', 'タイ', '태국', 'ประเทศไทย', 'thái lan']],
  ['VN', '越南', 'Vietnam', '🇻🇳', 14.0583, 108.2772, ['vietnam', 'viet nam', '越南', 'ベトナム', '베트남', 'เวียดนาม', 'việt nam']],
  ['SG', '新加坡', 'Singapore', '🇸🇬', 1.3521, 103.8198, ['singapore', '新加坡', 'シンガポール', '싱가포르']],
  ['MY', '馬來西亞', 'Malaysia', '🇲🇾', 4.2105, 101.9758, ['malaysia', '馬來西亞', 'マレーシア', '말레이시아', 'มาเลเซีย']],
  ['ID', '印尼', 'Indonesia', '🇮🇩', -0.7893, 113.9213, ['indonesia', '印尼', 'インドネシア', '인도네시아', 'อินโดนีเซีย']],
  ['PH', '菲律賓', 'Philippines', '🇵🇭', 12.8797, 121.7740, ['philippines', '菲律賓', 'フィリピン', '필리핀', 'ฟิลิปปินส์']],
  ['KH', '柬埔寨', 'Cambodia', '🇰🇭', 12.5657, 104.9910, ['cambodia', '柬埔寨', 'カンボジア', '캄보디아']],
  ['LA', '寮國', 'Laos', '🇱🇦', 19.8563, 102.4955, ['laos', '寮國', 'ラオス', '라오스']],
  ['MM', '緬甸', 'Myanmar', '🇲🇲', 21.9162, 95.9560, ['myanmar', '緬甸', 'ミャンマー']],
  ['BN', '汶萊', 'Brunei', '🇧🇳', 4.5353, 114.7277, ['brunei', '汶萊']],
  ['CN', '中國', 'China', '🇨🇳', 35.8617, 104.1954, ['china', '中國', '中国', '중국']],
  ['MN', '蒙古', 'Mongolia', '🇲🇳', 46.8625, 103.8467, ['mongolia', '蒙古', 'モンゴル']],
  ['IN', '印度', 'India', '🇮🇳', 20.5937, 78.9629, ['india', '印度', 'インド', '인도']],
  ['NP', '尼泊爾', 'Nepal', '🇳🇵', 28.3949, 84.1240, ['nepal', '尼泊爾', 'ネパール']],
  ['LK', '斯里蘭卡', 'Sri Lanka', '🇱🇰', 7.8731, 80.7718, ['sri lanka', '斯里蘭卡', 'スリランカ']],
  ['MV', '馬爾地夫', 'Maldives', '🇲🇻', 3.2028, 73.2207, ['maldives', '馬爾地夫']],
  ['BT', '不丹', 'Bhutan', '🇧🇹', 27.5142, 90.4336, ['bhutan', '不丹']],
  ['PK', '巴基斯坦', 'Pakistan', '🇵🇰', 30.3753, 69.3451, ['pakistan', '巴基斯坦']],
  ['BD', '孟加拉', 'Bangladesh', '🇧🇩', 23.6850, 90.3563, ['bangladesh', '孟加拉']],
  ['AU', '澳洲', 'Australia', '🇦🇺', -25.2744, 133.7751, ['australia', '澳洲', 'オーストラリア', '호주', 'ออสเตรเลีย']],
  ['NZ', '紐西蘭', 'New Zealand', '🇳🇿', -40.9006, 174.8860, ['new zealand', '紐西蘭', 'ニュージーランド', '뉴질랜드']],
  ['FJ', '斐濟', 'Fiji', '🇫🇯', -17.7134, 178.0650, ['fiji', '斐濟']],
  ['US', '美國', 'United States', '🇺🇸', 37.0902, -95.7129, ['united states', 'america', '美國', 'アメリカ', '미국', 'สหรัฐอเมริกา']],
  ['CA', '加拿大', 'Canada', '🇨🇦', 56.1304, -106.3468, ['canada', '加拿大', 'カナダ', '캐나다']],
  ['MX', '墨西哥', 'Mexico', '🇲🇽', 23.6345, -102.5528, ['mexico', '墨西哥', 'メキシコ', '멕시코']],
  ['GB', '英國', 'United Kingdom', '🇬🇧', 55.3781, -3.4360, ['united kingdom', 'britain', 'england', 'scotland', '英國', 'イギリス', '영국']],
  ['IE', '愛爾蘭', 'Ireland', '🇮🇪', 53.1424, -7.6921, ['ireland', '愛爾蘭', 'アイルランド']],
  ['FR', '法國', 'France', '🇫🇷', 46.2276, 2.2137, ['france', '法國', 'フランス', '프랑스', 'ฝรั่งเศส']],
  ['DE', '德國', 'Germany', '🇩🇪', 51.1657, 10.4515, ['germany', 'deutschland', '德國', 'ドイツ', '독일', 'เยอรมนี']],
  ['IT', '義大利', 'Italy', '🇮🇹', 41.8719, 12.5674, ['italy', 'italia', '義大利', 'イタリア', '이탈리아']],
  ['ES', '西班牙', 'Spain', '🇪🇸', 40.4637, -3.7492, ['spain', 'españa', 'espana', '西班牙', 'スペイン', '스페인']],
  ['PT', '葡萄牙', 'Portugal', '🇵🇹', 39.3999, -8.2245, ['portugal', '葡萄牙', 'ポルトガル', '포르투갈']],
  ['NL', '荷蘭', 'Netherlands', '🇳🇱', 52.1326, 5.2913, ['netherlands', 'holland', '荷蘭', 'オランダ', '네덜란드']],
  ['BE', '比利時', 'Belgium', '🇧🇪', 50.5039, 4.4699, ['belgium', '比利時', 'ベルギー', '벨기에']],
  ['LU', '盧森堡', 'Luxembourg', '🇱🇺', 49.8153, 6.1296, ['luxembourg', '盧森堡']],
  ['CH', '瑞士', 'Switzerland', '🇨🇭', 46.8182, 8.2275, ['switzerland', '瑞士', 'スイス', '스위스']],
  ['AT', '奧地利', 'Austria', '🇦🇹', 47.5162, 14.5501, ['austria', 'österreich', '奧地利', 'オーストリア', '오스트리아']],
  ['CZ', '捷克', 'Czechia', '🇨🇿', 49.8175, 15.4730, ['czechia', 'czech republic', '捷克', 'チェコ', '체코']],
  ['SK', '斯洛伐克', 'Slovakia', '🇸🇰', 48.6690, 19.6990, ['slovakia', '斯洛伐克']],
  ['PL', '波蘭', 'Poland', '🇵🇱', 51.9194, 19.1451, ['poland', '波蘭', 'ポーランド', '폴란드']],
  ['HU', '匈牙利', 'Hungary', '🇭🇺', 47.1625, 19.5033, ['hungary', '匈牙利', 'ハンガリー', '헝가리']],
  ['RO', '羅馬尼亞', 'Romania', '🇷🇴', 45.9432, 24.9668, ['romania', '羅馬尼亞']],
  ['BG', '保加利亞', 'Bulgaria', '🇧🇬', 42.7339, 25.4858, ['bulgaria', '保加利亞']],
  ['GR', '希臘', 'Greece', '🇬🇷', 39.0742, 21.8243, ['greece', '希臘', 'ギリシャ', '그리스']],
  ['HR', '克羅埃西亞', 'Croatia', '🇭🇷', 45.1000, 15.2000, ['croatia', '克羅埃西亞', 'クロアチア', '크로아티아']],
  ['SI', '斯洛維尼亞', 'Slovenia', '🇸🇮', 46.1512, 14.9955, ['slovenia', '斯洛維尼亞']],
  ['SE', '瑞典', 'Sweden', '🇸🇪', 60.1282, 18.6435, ['sweden', '瑞典', 'スウェーデン', '스웨덴']],
  ['NO', '挪威', 'Norway', '🇳🇴', 60.4720, 8.4689, ['norway', '挪威', 'ノルウェー', '노르웨이']],
  ['FI', '芬蘭', 'Finland', '🇫🇮', 61.9241, 25.7482, ['finland', '芬蘭', 'フィンランド', '핀란드']],
  ['DK', '丹麥', 'Denmark', '🇩🇰', 56.2639, 9.5018, ['denmark', '丹麥', 'デンマーク', '덴마크']],
  ['IS', '冰島', 'Iceland', '🇮🇸', 64.9631, -19.0208, ['iceland', '冰島', 'アイスランド', '아이슬란드']],
  ['EE', '愛沙尼亞', 'Estonia', '🇪🇪', 58.5953, 25.0136, ['estonia', 'tallinn', '愛沙尼亞']],
  ['LV', '拉脫維亞', 'Latvia', '🇱🇻', 56.8796, 24.6032, ['latvia', 'riga', '拉脫維亞']],
  ['LT', '立陶宛', 'Lithuania', '🇱🇹', 55.1694, 23.8813, ['lithuania', 'vilnius', '立陶宛']],
  ['AE', '阿聯', 'United Arab Emirates', '🇦🇪', 23.4241, 53.8478, ['united arab emirates', '阿聯', 'アラブ首長国連邦']],
  ['QA', '卡達', 'Qatar', '🇶🇦', 25.3548, 51.1839, ['qatar', '卡達', 'カタール']],
  ['SA', '沙烏地阿拉伯', 'Saudi Arabia', '🇸🇦', 23.8859, 45.0792, ['saudi arabia', 'riyadh', '沙烏地阿拉伯']],
  ['OM', '阿曼', 'Oman', '🇴🇲', 21.4735, 55.9754, ['oman', 'muscat', '阿曼']],
  ['JO', '約旦', 'Jordan', '🇯🇴', 30.5852, 36.2384, ['jordan', '約旦']],
  ['IL', '以色列', 'Israel', '🇮🇱', 31.0461, 34.8516, ['israel', '以色列']],
  ['TR', '土耳其', 'Turkey', '🇹🇷', 38.9637, 35.2433, ['turkey', 'türkiye', 'turkiye', '土耳其', 'トルコ', '튀르키예']],
  ['GE', '喬治亞', 'Georgia', '🇬🇪', 42.3154, 43.3569, ['tbilisi', '喬治亞']],
  ['KZ', '哈薩克', 'Kazakhstan', '🇰🇿', 48.0196, 66.9237, ['kazakhstan', 'almaty', '哈薩克']],
  ['UZ', '烏茲別克', 'Uzbekistan', '🇺🇿', 41.3775, 64.5853, ['uzbekistan', 'samarkand', 'tashkent', '烏茲別克']],
  ['EG', '埃及', 'Egypt', '🇪🇬', 26.8206, 30.8025, ['egypt', '埃及', 'エジプト', '이집트']],
  ['MA', '摩洛哥', 'Morocco', '🇲🇦', 31.7917, -7.0926, ['morocco', '摩洛哥', 'モロッコ', '모로코']],
  ['ZA', '南非', 'South Africa', '🇿🇦', -30.5595, 22.9375, ['south africa', '南非', '南アフリカ']],
  ['KE', '肯亞', 'Kenya', '🇰🇪', -0.0236, 37.9062, ['kenya', '肯亞', 'ケニア']],
  ['TZ', '坦尚尼亞', 'Tanzania', '🇹🇿', -6.3690, 34.8888, ['tanzania', '坦尚尼亞']],
  ['BR', '巴西', 'Brazil', '🇧🇷', -14.2350, -51.9253, ['brazil', 'brasil', '巴西', 'ブラジル', '브라질']],
  ['AR', '阿根廷', 'Argentina', '🇦🇷', -38.4161, -63.6167, ['argentina', '阿根廷', 'アルゼンチン']],
  ['CL', '智利', 'Chile', '🇨🇱', -35.6751, -71.5430, ['chile', '智利', 'チリ']],
  ['PE', '秘魯', 'Peru', '🇵🇪', -9.1900, -75.0152, ['peru', '秘魯', 'ペルー']],
  ['CO', '哥倫比亞', 'Colombia', '🇨🇴', 4.5709, -74.2973, ['colombia', '哥倫比亞', 'コロンビア']],
  ['CR', '哥斯大黎加', 'Costa Rica', '🇨🇷', 9.7489, -83.7534, ['costa rica', '哥斯大黎加']],
  ['CU', '古巴', 'Cuba', '🇨🇺', 21.5218, -77.7812, ['cuba', 'havana', '古巴']],
  ['PA', '巴拿馬', 'Panama', '🇵🇦', 8.5380, -80.7821, ['panama', '巴拿馬']]
];

const WORLD_GAZETTEER = {
  layer1: [
    ...TAIWAN_SPOTS.map((s) => ({
      id: `spot:${s.id}`,
      spotId: s.id,
      name: s.name,
      enName: s.enName,
      countryCode: 'TW',
      countryName: '台灣',
      flag: '🇹🇼',
      lat: s.lat,
      lon: s.lon,
      layer: 1,
      aliases: s.aliases,
      airportCodes: s.id === 'taoyuan-airport' ? ['TPE'] : []
    })),
    ...TAIWAN_CITIES_L1.map((c) => ({
      id: c.id,
      spotId: null,
      name: c.name,
      enName: c.enName,
      countryCode: 'TW',
      countryName: '台灣',
      flag: '🇹🇼',
      lat: c.lat,
      lon: c.lon,
      layer: 1,
      aliases: c.aliases,
      airportCodes: c.airportCodes || []
    }))
  ],
  layer2: WORLD_CITIES_RAW.map(([id, name, enName, countryCode, countryName, flag, lat, lon, aliases, airportCodes]) => ({
    id,
    name,
    enName,
    countryCode,
    countryName,
    flag,
    lat,
    lon,
    layer: 2,
    aliases,
    airportCodes: airportCodes || []
  })),
  layer3: WORLD_COUNTRIES_RAW.map(([code, name, enName, flag, lat, lon, aliases]) => ({
    id: `country:${code.toLowerCase()}`,
    name,
    enName,
    countryCode: code,
    countryName: name,
    flag,
    lat,
    lon,
    layer: 3,
    aliases,
    airportCodes: []
  }))
};

// 預編譯地名比對索引，提升高頻貼文與世界足跡掃描效能
function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isPureLatinOrNumeric(str) {
  return /^[\x20-\x7e\u00c0-\u024f’']+$/i.test(str);
}

function compileAliasMatchers(entries) {
  return entries.map((entry) => {
    const latinRegexes = [];
    const exactSubstrings = [];
    for (const rawAlias of entry.aliases || []) {
      const a = String(rawAlias || '').trim().toLowerCase();
      if (!a) continue;
      if (isPureLatinOrNumeric(a)) {
        latinRegexes.push(new RegExp(`(?<![a-z0-9])${escapeRegExp(a)}(?![a-z0-9])`, 'i'));
      } else {
        exactSubstrings.push(a);
      }
    }
    const airportRegexes = (entry.airportCodes || []).map(
      (code) => new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(code)}(?![A-Za-z0-9])`)
    );
    return {
      entry,
      latinRegexes,
      exactSubstrings,
      airportRegexes
    };
  });
}

const COMPILED_SPOT_MATCHERS = compileAliasMatchers(
  TAIWAN_SPOTS.map((s) => ({ ...s, airportCodes: s.id === 'taoyuan-airport' ? ['TPE'] : [] }))
);
const COMPILED_L1 = compileAliasMatchers(WORLD_GAZETTEER.layer1);
const COMPILED_L2 = compileAliasMatchers(WORLD_GAZETTEER.layer2);
const COMPILED_L3 = compileAliasMatchers(WORLD_GAZETTEER.layer3);

const TRAVEL_CONTEXT_RE = /(travel|trip|visit|visiting|visited|arrived|landing|flight|fly|flying|airport|hotel|hostel|train|mrt|hsr|shinkansen|night market|street food|sightseeing|vacation|holiday|wanderlust|itinerary|backpack|layover|transit|boarding|passport|stroll|exploring|explore|foodie|ramen|boba|bubble tea|sunset|beach|temple|hiking|cafe|coffee|旅行|観光|旅|空港|ホテル|新幹線|グルメ|夜市|美食|景點|自由行|旅行記|여행|맛집|공항|호텔|관광|เที่ยว|สนามบิน|du lịch|wisata|voyage|urlaub|reise|viaje|✈️|🛫|🛬|🚆|🚄|🧳|🗺️|📍|📸)/i;

const NOISE_SPAM_RE = /(crypto\s*airdrop|buy\s+followers|onlyfans\.com|fansly\.com|casino\s+bonus|forex\s+signal|t\.me\/.*invest|whatsapp\s*\+\d{8,}|porn|nsfw|xxx|escort|hentai|erotic|\bnudes?\b|\bcamgirl\b|\bstripchat\b|\bchaturbate\b|エロ動画|無修正|アダルト|裏垢|援交|色情|成人影片|約炮|外送茶|喝茶吃魚)/i;
const POLITICS_HEAVY_RE = /(senate|congress|pentagon|missile|warship|pla\s+navy|invasion|sanctions|tariffs|geopolitic|diplomatic\s+cable|election\s+poll|parliament\s+vote|weapon\s+sales|arms\s+sale|armed\s+conflict|military\s+conflict|military\s+operation|airstrike|artillery|ceasefire|\bwarfare\b|\bnato\b|fighter\s+jet|aircraft\s+carrier|中共|軍演|飛彈|制裁|大選民調|立法院衝突|關稅戰|軍事衝突|空襲|戰機擾台|武統)/i;

// 強效非旅遊噪音黑名單（100% 攔截政治、選舉、政黨、軍事、財經晶片股匯、地震機器人、體育賽事比分、業配合作、純氣象紀錄、疫情與社會案件）
const NON_TRAVEL_NOISE_RE = /(\belection\b|\belections\b|\bpolling\s+station\b|cec\.gov\.tw|\bpremier\s+cho\b|\bsubmarine\b|\bmayor\b|\bmayoral\b|\breferendum\b|\bkmt\b|\bdpp\b|\btpp\b|\bkuomintang\b|\blegislature\b|\blegislative\s+yuan\b|\bipac\b|\bccp\b|\bpla\b|\bprc\b|\btariff\b|\btariffs\b|\bsemiconductor\b|\bsemiconductors\b|\btsmc\b|\bchipmaker\b|\bwafer\b|\bstock\s+market\b|\bstocks\b|\bnasdaq\b|\bcrypto\b|\bbitcoin\b|\bethereum\b|\bcambot\b|\bearthquake\b|\bearthquakes\b|\bquake\b|\bseismic\b|\baftershock\b|\bmagnitude\s+\d|\bmissile\b|\bwarship\b|\binvasion\b|\bblockade\b|\bsanction\b|\bsanctions\b|\bgeopolitic|\bdiplomat|\bembassy\b|\bsenate\b|\bcongress\b|\bparliament\b|\bcross-strait\b|\breunification\b|\bmilitary\s+drill|\bairspace\s+incursion|\bdefense\s+budget|\barms\s+sale|\bweapons?\b|\btrade\s+war\b|\bpresident\s+lai\b|\bpresident\s+trump\b|\bxi\s+jinping\b|\bcentral\s+bank\b|\bafc\s+u\d+\b|\bworld\s+cup\s+qualif|\basian\s+cup\s+qualif|\bhalf\s*time\b|\bfull\s*time\b|\bpremier\s+league\b|\bdavinci\s+resolve\b|\bopen\s+for\s+collaboration\b|\bplease\s+dm\b|\bnew\s+orleans\b|\bissuewire\b|\brecords\s+\d+(?:\.\d+)?\s*°?\s*c\b|\bdengue\b|\bfood\s+poisoning\b|\bcourt\s+sentences\b|\bindependence\s+statement\b|\bmainland\s+chinese\s+tourist\b|\bhotel\s+jobs\b|\bdirect\s+hiring\b|\bwork\s+permit\b|\braj\s+travel\b|\bplan\s+your\s+perfect\s+getaway\b|\bworld\s+tour\s*[-–—]\s*taiwan\b|\breality\s+show\b.*\bcastilla\b|\btayata\s+om\s+bekandze\b|\bmedicine\s+buddha\b|\bextradition\b|\bchina\s+does\s+not\s+want\s+the\s+world\b|v\.daum\.net|女神配對|尖沙咀|美麗華酒店\s*yamm|掛燙機|蒸熱剩菜|中伏.*拆床單|藥師佛咒|野生復帰.*死亡|방한\s*수요|올마이투어|대만\s*관광객.*(방한|돌파)|거제시.*대만|khách\s+sạn.*lưu\s+diễn|kpop@wakoka|wacoca\.com|magmoe\.com|alojapan\.com|ol2ol\.com\/@magmoe|\brunning\s+man\b|sex\s+virgin\s+killer|#taiwanhistory|dl\.lib\.ntu\.edu\.tw|國立台灣大學圖書館藏書|【PR】|見本市出展|プロモーションを含|選舉|大選|投開票所|縣市長|市長參選|市長選|公投|國民黨|民進黨|民眾黨|時代力量|立法院|立委|國會改革|行政院|總統府|軍演|共機|共艦|飛彈|導彈|軍售|國防預算|外交|邦交|斷交|政治|政壇|政黨|罷免|民調|中共|國台辦|兩岸統一|台獨|關稅|貿易戰|制裁|半導體|台積電|台股|股市|股價|漲停|跌停|法說會|財報|升息|地震速報|地震報告|有感地震|震央|餘震|震度\d|亞青賽|資格賽|命案|車禍身亡|詐欺案|遭判刑|執屍|登革熱|韓國樂團|男團來台|女團來台|見面會門票|選挙|総統選|県長選|統一地方選|投開票|再集計|当選者|得票数|軍事演習|半導体|地震速報|テロップ素材|素材集|선거|총통|반도체|지진|독립국가|자필\s*서약|방한\s*대만|한국\s*찾는\s*대만|제주\s*오는\s*대만|공급망\s*협력|업무협약|mou\s*체결|tử\s+vong|án\s+mạng|sát\s+hại|chết\s+người|bị\s+bắt|khởi\s+tố|truy\s+nã|công\s+an\s+điều\s+tra)/i;

// 攔截「台灣人出國遊玩」或「身在海外（新加坡／日本／巴黎／泰國／越南胡志明市）的非在台現場貼文」
const OUTBOUND_OR_ABROAD_RE = /(\bin\s+singapore\b|\bngee\s+ann\s+city\b|\borchard\s+road\b|\bmarina\s+bay\b|\bchangi\b|\bs\$\s*\d+|\bwithout\s+leaving\s+japan\b|\beslite\s+spectrum\s+nihonbashi\b|\bshibuya\b.*\btaiwanese\b|\bin\s+paris\b|\bà\s+paris\b|\blos\s+angeles\b.*\btaiwanese\b|\bnew\s+york\b.*\btaiwanese\b|\bở\s+tphcm\b|\bở\s+tp\.?\s*hcm\b|\bở\s+hà\s+nội\b|\bở\s+đà\s+nẵng\b|\btại\s+tphcm\b|\bbidik\s+wisatawan\s+taiwan\b|\bwisman\s+taiwan\b|\bwisatawan\s+taiwan\s+ke\s+indonesia\b|\bperkuat\s+kunjungan\s+wisatawan\s+taiwan\b|赴印尼旅遊|誠品生活日本橋|日本にいながら|台灣人(去|來)(日本|沖繩|東京|大阪|韓國|首爾|釜山|泰國|越南)|沖繩(觀光|推薦)?景點\d*選|飛往(沖繩|東京|大阪|首爾)|沖繩自駕|日韓機票|飛日韓|สมุทรปราการ|หาดใหญ่|กรุงเทพฯ?)/i;

// 機器人與歷史典藏帳號過濾（攔截監視器截圖機器人、地震通報機器人、新聞自動推播機器人、歷史老照片自動發文帳號）
const BOT_AUTHOR_RE = /(cambot|quakebot|newsbot|alertsbot|earthquakebot|eqbot|weatherbot|stockbot|cryptobot|rssbot|feedbot|autoblog|taiwaninmchrome|taiwan\s+in\s+monochrome|magmoe|alojapan|_bot\b|\.bot\b|\bbot\d+$)/i;

// 正向旅遊訊號檢查（貼文必須具備真實旅遊、美食、住宿、交通、景點或實拍語境）
const POSITIVE_TRAVEL_RE = /(\btravel\b|\btravelling\b|\btraveling\b|\btrip\b|\bvisit\b|\bvisiting\b|\bvisited\b|\bfood\b|\bfoodie\b|\beat\b|\beating\b|\bate\b|\bbreakfast\b|\blunch\b|\bdinner\b|\bbrunch\b|\bramen\b|\bnoodle\b|\bnoodles\b|\bdumpling\b|\bdumplings\b|\bxiaolongbao\b|\bxlb\b|\bdin\s+tai\s+fung\b|\bboba\b|\bbubble\s+tea\b|\bmilk\s+tea\b|\btea\b|\boolong\b|\bnight\s+market\b|\bstreet\s+food\b|\bhotel\b|\bhotels\b|\bhostel\b|\bstay\b|\bstaying\b|\bairbnb\b|\bagoda\b|\bbooking\.com\b|\btrip\.com\b|\beztravel\b|\bcheck-?in\b|\bresort\b|\bmrt\b|\bmetro\b|\btrain\b|\bhsr\b|\bthsr\b|\bairport\b|\bflight\b|\bfly\b|\bflying\b|\blanding\b|\bsightseeing\b|\btemple\b|\bstreet\b|\bold\s+street\b|\balley\b|\bcafe\b|\bcafé\b|\bcoffee\b|\bbakery\b|\bsnack\b|\bsnacks\b|\bdessert\b|\bmango\s+ice\b|\bshaved\s+ice\b|\bphoto\b|\bphotos\b|\bphotography\b|\bview\b|\bviews\b|\bsunset\b|\bsunrise\b|\bhike\b|\bhiking\b|\btrail\b|\bmountain\b|\bbeach\b|\bhot\s+spring\b|\bonsen\b|\bmuseum\b|\bpark\b|\bgarden\b|\bwharf\b|\bharbor\b|\bstation\b|\bbus\b|\bitinerary\b|\bbackpack|\bvacation\b|\bholiday\b|\btour\b|\btourist\b|\btourism\b|\bguide\b|\byummy\b|\bdelicious\b|\btasty\b|\brestaurant\b|\bshopping\b|\bsouvenir\b|\bpineapple\s+cake\b|\bbeef\s+noodle|\bstinky\s+tofu\b|\bpepper\s+bun\b|\boyster\b|\bdim\s+sum\b|\blu\s*rou\s*fan\b|\bgua\s+bao\b|\btaiwanese\s+food\b|旅行|観光|旅記|グルメ|ホテル|宿泊|宿|夜市|小籠包|牛肉麺|牛肉麵|魯肉飯|滷肉飯|ルーローハン|タピオカ|かき氷|マンゴー|朝ごはん|朝食|豆漿|カフェ|喫茶|烏龍茶|美食|小吃|美味しい|おいしい|食べ歩き|お土産|パイナップルケーキ|温泉|溫泉|泡湯|自由行|景點|旅遊|觀光|老街|步道|夕陽|夜景|飯店|旅館|民宿|旅宿|住宿|訂房|易遊網|捷運|高鐵|台鐵|機捷|機場|伴手禮|咖啡|甜點|早餐|珍奶|珍珠奶茶|臭豆腐|胡椒餅|雞排|蚵仔煎|여행|맛집|호텔|숙소|야시장|먹방|음식|카페|커피|밀크티|버블티|우육면|샤오롱바오|망고빙수|온천|관광|일정|공항|비행기|지하철|เที่ยว|ท่องเที่ยว|ของกิน|อาหาร|โรงแรม|ที่พัก|ตลาดกลางคืน|ชานมไข่มุก|คาเฟ่|วัด|ออนเซ็น|du\s*lịch|ẩm\s*thực|món\s*ăn|ăn\s*uống|khách\s*sạn|chợ\s*đêm|trà\s*sữa|cà\s*phê|tham\s*quan|wisata|kuliner|liburan|makanan|voyage|gastronomie|hôtel|marché\s+de\s+nuit|reise|urlaub|essen|nachtmarkt|viaje|comida|turismo|mercado\s+nocturno)/i;

// 五大旅遊主題自動分類規則 (scenic / food / stay / transit / general)
const CATEGORY_FOOD_RE = /(\bfood\b|\bfoodie\b|\beat\b|\beating\b|\bbreakfast\b|\blunch\b|\bdinner\b|\bbrunch\b|\bramen\b|\bnoodle|\bdumpling|\bxiaolongbao\b|\bdin\s+tai\s+fung\b|\bboba\b|\bbubble\s+tea\b|\bmilk\s+tea\b|\bnight\s+market\b|\bstreet\s+food\b|\bcafe\b|\bcafé\b|\bcoffee\b|\bbakery\b|\bsnack|\bdessert\b|\bmango\s+ice\b|\bshaved\s+ice\b|\brestaurant\b|\byummy\b|\bdelicious\b|\btasty\b|\bbeef\s+noodle|\bstinky\s+tofu\b|\bpepper\s+bun\b|\boyster\b|\blu\s*rou\s*fan\b|\bgua\s+bao\b|\bsoy\s+milk\b|グルメ|夜市|美食|小吃|小籠包|牛肉麺|牛肉麵|魯肉飯|滷肉飯|ルーローハン|タピオカ|かき氷|マンゴー|朝ごはん|朝食|豆漿|カフェ|美味しい|食べ歩き|珍奶|臭豆腐|胡椒餅|雞排|蚵仔煎|熱炒|鹹酥雞|牛肉湯|咖啡|甜點|맛집|야시장|먹방|음식|우육면|샤오롱바오|망고빙수|밀크티|ของกิน|อาหาร|ตลาดกลางคืน|ชานมไข่มุก|ẩm\s*thực|món\s*ăn|chợ\s*đêm|trà\s*sữa|kuliner|makanan)/i;

const CATEGORY_STAY_RE = /(\bhotel\b|\bhotels\b|\bhostel\b|\bstay\b|\bstaying\b|\bwhere\s+to\s+stay\b|\bairbnb\b|\bagoda\b|\bbooking\.com\b|\btrip\.com\b|\beztravel\b|\brunhotel\b|\bcheck-?in\b|\bresort\b|\baccommodation\b|\bguesthouse\b|\bb&b\b|\blodging\b|\broom\s+tour\b|ホテル|チェックイン|宿泊|旅館|飯店|旅宿|民宿|住宿|訂房|青旅|商旅|湯屋|泡湯住宿|易遊網|楽天トラベル|호텔|체크인|숙소|게스트하우스|โรงแรม|ที่พัก|khách\s*sạn|lưu\s*trú|nhà\s*nghỉ|penginapan)/i;

const CATEGORY_TRANSIT_RE = /(\bmrt\b|\bmetro\b|\bsubway\b|\btrain\b|\bhsr\b|\bthsr\b|\bhigh\s+speed\s+rail\b|\bairport\b|\bflight\b|\bflying\b|\blanding\b|\bboarding\b|\bstation\b|\brailway\b|\bexpress\s+train\b|\beasycard\b|\byoubike\b|\bferry\b|\bshinkansen\b|\btransit\b|\blayover\b|捷運|高鐵|台鐵|火車|機捷|機場捷運|桃園機場|松山機場|車站|轉乘|公車|客運|悠遊卡|航班|班機|空港|電車|新幹線|駅|프라이트|공항|지하철|기차|고속철|สนามบิน|รถไฟฟ้า|รถไฟ|sân\s*bay|tàu\s*điện)/i;

const CATEGORY_SCENIC_RE = /(\bsightseeing\b|\btemple\b|\bold\s+street\b|\bsunset\b|\bsunrise\b|\bhike\b|\bhiking\b|\btrail\b|\bmountain\b|\bbeach\b|\bhot\s+spring\b|\bonsen\b|\bmuseum\b|\bnational\s+park\b|\bgeopark\b|\bwaterfall\b|\blantern\b|\bwharf\b|\bobservatory\b|\bviewpoint\b|\bscenery\b|\blandscape\b|\bgondola\b|景點|山城|老街|寺廟|古蹟|步道|登山|夕陽|夜景|日出|國家公園|博物館|美術館|溫泉|海灘|瀑布|天燈|纜車|海岸|地質公園|展望台|観光|景色|夕日|名勝|지우펀|스펀|단수이|예류|온천|풍경|전망대|วัด|น้ำตก|ภูเขา|ทะเล|tham\s*quan|chùa|phong\s*cảnh)/i;

const FOOD_SPOT_IDS = new Set([
  'shilin-night-market',
  'raohe-night-market',
  'ningxia-night-market',
  'yongkang-street',
  'keelung-miaokou',
  'luodong-night-market',
  'fengjia-night-market',
  'chiayi-wenhua',
  'shennong-guohua',
  'liuhe-night-market',
  'miyahara'
]);

const TRANSIT_SPOT_IDS = new Set(['taoyuan-airport', 'duoliang-station']);

function classifyPostCategory(post) {
  const text = `${post.title || ''} ${post.text || ''}`;
  const channel = String(post.channel || '').toLowerCase();
  const spots = Array.isArray(post.spots) ? post.spots : [];

  let foodScore = 0;
  let stayScore = 0;
  let transitScore = 0;
  let scenicScore = 0;

  if (/_food|gourmet|nightmarket|twfood|tpefood|_cafe|danielfood/.test(channel)) foodScore += 4;
  if (/_stay|_hotel|ota_|runhotel/.test(channel) || post.otaPlatform || post.forumCountry === 'OTA_STAY') stayScore += 7.5;
  if (/_mrt/.test(channel)) transitScore += 4;

  const countMatches = (re) => {
    const g = new RegExp(re.source, 'gi');
    const m = text.match(g);
    return m ? Math.min(5, m.length) : 0;
  };

  foodScore += countMatches(CATEGORY_FOOD_RE) * 2.2;
  stayScore += countMatches(CATEGORY_STAY_RE) * 2.6;
  transitScore += countMatches(CATEGORY_TRANSIT_RE) * 2.2;
  scenicScore += countMatches(CATEGORY_SCENIC_RE) * 2.0;

  if (spots.some((id) => FOOD_SPOT_IDS.has(id))) foodScore += 2.2;
  if (spots.some((id) => TRANSIT_SPOT_IDS.has(id))) transitScore += 2.2;
  if (spots.length > 0) scenicScore += 1.6;
  if (post.source === 'flickr' && foodScore === 0 && stayScore === 0 && transitScore === 0) {
    scenicScore += 2.0;
  }

  const ranked = [
    { cat: 'stay', score: stayScore },
    { cat: 'food', score: foodScore },
    { cat: 'transit', score: transitScore },
    { cat: 'scenic', score: scenicScore }
  ].sort((a, b) => b.score - a.score);

  if (ranked[0].score >= 1.5) return ranked[0].cat;
  return 'general';
}

// 10 大來台客源國統計基準（來源透明標示為交通部觀光署統計基準，非社群估算）
const INBOUND_BENCHMARK = {
  source: '交通部觀光署來台旅客統計基準 (MOTC Tourism Administration Benchmark)',
  isBenchmark: true,
  note: '本基準呈現台灣主要國際客源國結構，便於與上方即時外籍公開社群語系分佈交叉對照。',
  markets: [
    { rank: 1, countryCode: 'JP', name: '日本', flag: '🇯🇵', lang: 'ja', sharePct: 16.8, favSpots: ['九份老街', '永康街', '淡水老街', '台北101', '台南安平古堡'] },
    { rank: 2, countryCode: 'HK', name: '港澳', flag: '🇭🇰', lang: 'zh', sharePct: 16.5, favSpots: ['西門町', '逢甲夜市', '日月潭', '墾丁大街', '高美濕地'] },
    { rank: 3, countryCode: 'KR', name: '韓國', flag: '🇰🇷', lang: 'ko', sharePct: 12.9, favSpots: ['九份老街', '十分老街', '野柳地質公園', '西門町', '台北101'] },
    { rank: 4, countryCode: 'US', name: '美國', flag: '🇺🇸', lang: 'en', sharePct: 8.6, favSpots: ['台北101', '饒河街夜市', '象山步道', '太魯閣國家公園', '日月潭'] },
    { rank: 5, countryCode: 'PH', name: '菲律賓', flag: '🇵🇭', lang: 'en', sharePct: 5.9, favSpots: ['台北101', '西門町', '中正紀念堂', '九份老街', '陽明山'] },
    { rank: 6, countryCode: 'SG', name: '新加坡', flag: '🇸🇬', lang: 'en', sharePct: 5.7, favSpots: ['逢甲夜市', '西門町', '阿里山', '清境農場', '士林夜市'] },
    { rank: 7, countryCode: 'MY', name: '馬來西亞', flag: '🇲🇾', lang: 'en', sharePct: 5.6, favSpots: ['西門町', '九份老街', '清境農場', '阿里山', '逢甲夜市'] },
    { rank: 8, countryCode: 'TH', name: '泰國', flag: '🇹🇭', lang: 'th', sharePct: 5.3, favSpots: ['九份老街', '十分老街', '龍山寺', '西門町', '高美濕地'] },
    { rank: 9, countryCode: 'VN', name: '越南', flag: '🇻🇳', lang: 'vi', sharePct: 4.8, favSpots: ['台北101', '日月潭', '阿里山', '佛光山/蓮池潭', '西門町'] },
    { rank: 10, countryCode: 'ID', name: '印尼', flag: '🇮🇩', lang: 'id', sharePct: 2.9, favSpots: ['台北101', '西門町', '淡水老街', '九份老街', '日月潭'] }
  ]
};

// 經典國際旅客島內熱門動線（搭配實測共現次數呈現）
const CLASSIC_CORRIDORS = [
  { from: 'taoyuan-airport', to: 'taipei-101', label: '桃園門戶 → 台北核心' },
  { from: 'taipei-101', to: 'jiufen', label: '台北 → 九份山城' },
  { from: 'jiufen', to: 'shifen', label: '九份 → 十分平溪天燈' },
  { from: 'ximending', to: 'tamsui', label: '西門町 → 淡水夕陽' },
  { from: 'taipei-101', to: 'fengjia-night-market', label: '台北 → 台中逢甲' },
  { from: 'fengjia-night-market', to: 'sun-moon-lake', label: '台中 → 日月潭' },
  { from: 'sun-moon-lake', to: 'alishan', label: '日月潭 → 阿里山' },
  { from: 'taipei-101', to: 'anping-fort', label: '台北 → 台南府城' },
  { from: 'anping-fort', to: 'pier-2', label: '台南 → 高雄駁二' },
  { from: 'pier-2', to: 'kenting', label: '高雄 → 墾丁海岸' },
  { from: 'taipei-101', to: 'taroko', label: '台北 → 花蓮太魯閣' },
  { from: 'qixingtan', to: 'brown-boulevard', label: '花蓮 → 台東縱谷' }
];

// ============================================================================
// 四、語系偵測、景點比對與旅遊相關性評分
// ============================================================================

const LANG_META = {
  en: { code: 'en', label: '英語', flag: '🇺🇸', isForeign: true },
  ja: { code: 'ja', label: '日語', flag: '🇯🇵', isForeign: true },
  ko: { code: 'ko', label: '韓語', flag: '🇰🇷', isForeign: true },
  th: { code: 'th', label: '泰語', flag: '🇹🇭', isForeign: true },
  vi: { code: 'vi', label: '越南語', flag: '🇻🇳', isForeign: true },
  id: { code: 'id', label: '印尼語', flag: '🇮🇩', isForeign: true },
  fr: { code: 'fr', label: '法語', flag: '🇫🇷', isForeign: true },
  de: { code: 'de', label: '德語', flag: '🇩🇪', isForeign: true },
  es: { code: 'es', label: '西班牙語', flag: '🇪🇸', isForeign: true },
  zh: { code: 'zh', label: '中文', flag: '🇹🇼', isForeign: false },
  other: { code: 'other', label: '其他外語', flag: '🌐', isForeign: true }
};

function normalizeLangCode(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s.startsWith('ja') || s === 'jp') return 'ja';
  if (s.startsWith('ko') || s === 'kr') return 'ko';
  if (s.startsWith('th')) return 'th';
  if (s.startsWith('vi') || s === 'vn') return 'vi';
  if (s.startsWith('id') || s === 'in') return 'id';
  if (s.startsWith('fr')) return 'fr';
  if (s.startsWith('de')) return 'de';
  if (s.startsWith('es')) return 'es';
  if (s.startsWith('zh') || s === 'yue' || s === 'cmn') return 'zh';
  if (s.startsWith('en')) return 'en';
  return '';
}

function detectLanguage(text, hintLang = '') {
  const cleaned = String(text || '')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[@#][A-Za-z0-9_.-]+/g, ' ')
    .trim();

  if (cleaned) {
    // 排除片假名中黑點 U+30FB（・）與長音符 U+30FC（ー），避免純中文「開山・清水」誤判為日語
    const kanaCount = (cleaned.match(/[\u3041-\u3096\u30a1-\u30fa]/g) || []).length;
    if (kanaCount >= 2) return 'ja';

    const hangulCount = (cleaned.match(/[\uac00-\ud7af\u1100-\u11ff]/g) || []).length;
    if (hangulCount >= 2) return 'ko';

    const thaiCount = (cleaned.match(/[\u0e00-\u0e7f]/g) || []).length;
    if (thaiCount >= 2) return 'th';

    // 僅比對越南語特有字母與雙變音符號，避免誤判法語/西語共用之 à/é/è/ó/ú
    const viCount = (cleaned.match(/[ăđơưĂĐƠƯảãạẻẽẹỉĩịỏõọủũụỷỹỵằắẳẵặầấẩẫậềếểễệồốổỗộờớởỡợừứửữự]/g) || []).length;
    if (viCount >= 2 || /[đĐơƠưƯ]/.test(cleaned)) return 'vi';

    const hanCount = (cleaned.match(/[\u4e00-\u9fff]/g) || []).length;
    const latinCount = (cleaned.match(/[A-Za-z]/g) || []).length;
    if (hanCount >= 4 && hanCount >= latinCount * 0.4) {
      return 'zh';
    }

    if (latinCount >= 8) {
      if (/\b(wisata|liburan|kuliner|jalan-jalan|mengunjungi|di taiwan|ke taipei|enak|murah|seru|bandara|penginapan)\b/i.test(cleaned)) return 'id';
      if (/\b(voyage|séjour|découvrir|quartier|marché de nuit|taïwan|à taipei|très|avec|dans|pour|cette|chez|meilleur)\b/i.test(cleaned)) return 'fr';
      if (/\b(reise|urlaub|nachtmarkt|sehenswürdigkeiten|taipeh|und|nicht|mit|für|einem|einer|über|schön)\b/i.test(cleaned)) return 'de';
      if (/\b(viaje|viajar|turismo|mercado nocturno|taiwán|ciudad|comida|para|con|muy|mejor|donde|hacer)\b/i.test(cleaned)) return 'es';
      const enFuncWords = (cleaned.match(/\b(the|and|with|for|this|that|from|was|were|have|has|been|are|you|your|our|about|into|over|just|more|what|when|where|best|very|trip|guide|hotel|food|night|market|street)\b/gi) || []).length;
      if (enFuncWords >= 2) return 'en';
    }

    const hintNorm = normalizeLangCode(hintLang);
    if (hintNorm && hintNorm !== 'zh' && latinCount >= 6) {
      return hintNorm;
    }

    if (latinCount >= 8) return 'en';
  }

  return normalizeLangCode(hintLang) || 'en';
}

function matchCompiledEntry(matcher, textRaw, textLower) {
  for (const sub of matcher.exactSubstrings) {
    if (textLower.includes(sub)) return { matched: true, via: 'alias' };
  }
  for (const rx of matcher.latinRegexes) {
    if (rx.test(textLower)) return { matched: true, via: 'alias' };
  }
  if (matcher.airportRegexes.length > 0) {
    const hasFlightHint = TRAVEL_CONTEXT_RE.test(textRaw) || /→|->|✈|#/.test(textRaw);
    if (hasFlightHint) {
      for (const rx of matcher.airportRegexes) {
        if (rx.test(textRaw)) return { matched: true, via: 'airport' };
      }
    }
  }
  return { matched: false, via: null };
}

function matchTaiwanSpots(text, tags = []) {
  const combined = `${text || ''} ${Array.isArray(tags) ? tags.join(' ') : ''}`;
  const lower = combined.toLowerCase();
  const matched = [];
  const seen = new Set();
  const isComicsMuseumOnly = /(國家漫畫博物館|國立台灣漫畫博物館|national\s+taiwan\s+museum\s+of\s+comics)/i.test(combined) &&
    !/(逢甲|fengjia|feng\s*chia)/i.test(combined);

  for (const m of COMPILED_SPOT_MATCHERS) {
    if (isComicsMuseumOnly && m.entry.id === 'fengjia-night-market') continue;
    const r = matchCompiledEntry(m, combined, lower);
    if (r.matched && !seen.has(m.entry.id)) {
      seen.add(m.entry.id);
      matched.push(m.entry);
    }
  }
  return matched;
}

function inferRegionFromPost(matchedSpots, text) {
  if (matchedSpots.length > 0) return matchedSpots[0].region;
  const lower = String(text || '').toLowerCase();
  if (/(taipei|new taipei|keelung|taoyuan|hsinchu|yilan|台北|臺北|新北|基隆|桃園|新竹|宜蘭|타이베이|ไทเป)/.test(lower)) return 'north';
  if (/(taichung|nantou|changhua|chiayi|yunlin|miaoli|台中|臺中|南投|彰化|嘉義|雲林|苗栗|타이중)/.test(lower)) return 'central';
  if (/(tainan|kaohsiung|pingtung|kenting|台南|臺南|高雄|屏東|墾丁|타이난|가오슝)/.test(lower)) return 'south';
  if (/(hualien|taitung|taroko|花蓮|台東|臺東|太魯閣|화롄)/.test(lower)) return 'east';
  if (/(penghu|kinmen|matsu|green island|orchid island|澎湖|金門|馬祖|綠島|蘭嶼)/.test(lower)) return 'islands';
  return 'north';
}

function isBotAuthor(author) {
  if (!author || typeof author !== 'object') return false;
  const check = `${author.handle || ''} ${author.name || ''}`.trim();
  if (!check) return false;
  return BOT_AUTHOR_RE.test(check);
}

const MAX_POST_AGE_DAYS = 180;

function scorePostRelevance(post, nowMs) {
  const text = `${post.title || ''} ${post.text || ''}`;
  // 1. 垃圾廣告、機器人帳號、政治選舉/軍事/財經晶片/地震噪音、海外餐廳/台灣人出國文 100% 直接封殺
  if (NOISE_SPAM_RE.test(text)) return -999;
  if (isBotAuthor(post.author)) return -999;
  if (NON_TRAVEL_NOISE_RE.test(text) || POLITICS_HEAVY_RE.test(text) || OUTBOUND_OR_ABROAD_RE.test(text)) return -999;

  // 1.5 硬性新鮮度門檻：剔除超過 180 天之過時舊文（如 2020–2025 舊文章）
  const tsCheck = new Date(post.createdAt || 0).getTime();
  if (Number.isFinite(tsCheck) && tsCheck > 0 && (nowMs - tsCheck) > MAX_POST_AGE_DAYS * 86400 * 1000) {
    return -999;
  }

  const hasPositiveTravel = POSITIVE_TRAVEL_RE.test(text);
  const hasTravelCue = hasPositiveTravel || TRAVEL_CONTEXT_RE.test(text);
  const hasPhoto = Array.isArray(post.images) && post.images.length > 0;
  const spotCount = Array.isArray(post.spots) ? post.spots.length : 0;

  // 2. 嚴格旅遊純化：Bluesky / Mastodon / YouTube / 各國論壇遊記 / 新聞討論來源必須命中正向旅遊訊號或台灣具體景點
  const strictSources = post.source === 'bluesky' || post.source === 'mastodon' || post.source === 'youtube' || post.source === 'forum' || post.source === 'gnews' || post.source === 'reddit_index';
  if (strictSources && !hasPositiveTravel && spotCount === 0) {
    return -600;
  }

  const ts = new Date(post.createdAt || 0).getTime();
  const ageHours = Number.isFinite(ts) && ts > 0 ? Math.max(0, (nowMs - ts) / 3600000) : 72;
  const recencyScore = Math.max(0, 34 - Math.min(ageHours, 168) * 0.22);

  let score = recencyScore;
  if (post.isForeign) score += 16;
  if (hasPhoto) score += 18;
  if (spotCount > 0) score += Math.min(24, spotCount * 14);
  if (hasTravelCue) score += 14;
  if (post.source === 'youtube') score += 16;
  if (post.source === 'forum') score += 12;
  if (post.author && post.author.trackable) score += 8;

  const eng = (post.metrics?.likes || 0) + (post.metrics?.reposts || 0) * 2 + (post.metrics?.replies || 0);
  score += Math.min(14, Math.log1p(Math.max(0, eng)) * 3.5);

  if (post.source === 'gnews') score -= 4;
  return Math.round(score * 10) / 10;
}

// ============================================================================
// 五、真實多源即時社群抓取器 (Bluesky / Mastodon / Flickr / Google News + Reddit)
// ============================================================================

const BLUESKY_FEEDS = [
  {
    key: 'bsky_taiwan',
    label: 'Bluesky Taiwan',
    uri: 'at://did:plc:sqwcde6wxdzcdzubslnuutx4/app.bsky.feed.generator/aaaianngf6nlm',
    limit: 30
  },
  {
    key: 'bsky_taiwan_popular',
    label: 'Bluesky Taiwan Popular',
    uri: 'at://did:plc:jgysjlql3r6m27bhjlmmfqlv/app.bsky.feed.generator/aaaabumghtr44',
    limit: 30
  },
  {
    key: 'bsky_tag_taiwan',
    label: 'Bluesky #taiwan',
    uri: 'at://did:plc:t33iiwyhkzwepm3y6h2shwlk/app.bsky.feed.generator/tag-taiwan',
    limit: 30
  }
];

function extractBlueskyImages(embed) {
  if (!embed || typeof embed !== 'object') return [];
  let rawImages = [];
  if (embed.$type === 'app.bsky.embed.images#view' && Array.isArray(embed.images)) {
    rawImages = embed.images;
  } else if (
    embed.$type === 'app.bsky.embed.recordWithMedia#view' &&
    embed.media &&
    embed.media.$type === 'app.bsky.embed.images#view' &&
    Array.isArray(embed.media.images)
  ) {
    rawImages = embed.media.images;
  } else if (Array.isArray(embed.images)) {
    rawImages = embed.images;
  } else if (embed.media && Array.isArray(embed.media.images)) {
    rawImages = embed.media.images;
  }

  return rawImages
    .filter((img) => img && (img.thumb || img.fullsize))
    .slice(0, 4)
    .map((img) => ({
      thumb: String(img.thumb || img.fullsize),
      full: String(img.fullsize || img.thumb),
      alt: truncateText(img.alt || '', 160)
    }));
}

function buildBlueskyWebUrl(uri, handle) {
  const m = String(uri || '').match(/^at:\/\/([^/]+)\/app\.bsky\.feed\.post\/([^/]+)$/);
  if (!m) return `https://bsky.app/profile/${encodeURIComponent(handle || '')}`;
  const actor = handle || m[1];
  return `https://bsky.app/profile/${encodeURIComponent(actor)}/post/${encodeURIComponent(m[2])}`;
}

async function fetchBlueskySources() {
  const results = await Promise.allSettled(
    BLUESKY_FEEDS.map(async (feedDef) => {
      const url = `https://public.api.bsky.app/xrpc/app.bsky.feed.getFeed?feed=${encodeURIComponent(feedDef.uri)}&limit=${feedDef.limit}`;
      const res = await safeFetch(url, {
        timeoutMs: 7500,
        headers: { Accept: 'application/json' }
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = res.json();
      const items = Array.isArray(data.feed) ? data.feed : [];
      const posts = [];

      for (const entry of items) {
        const post = entry && entry.post;
        if (!post || !post.record || !post.author) continue;
        const text = String(post.record.text || '').trim();
        const images = extractBlueskyImages(post.embed);
        if (!text && images.length === 0) continue;

        const hintLang = Array.isArray(post.record.langs) && post.record.langs.length > 0 ? post.record.langs[0] : '';
        const lang = detectLanguage(text, hintLang);
        const langInfo = LANG_META[lang] || LANG_META.other;
        const matchedSpots = matchTaiwanSpots(text);
        const region = inferRegionFromPost(matchedSpots, text);
        const handle = String(post.author.handle || '').trim();
        const did = String(post.author.did || '').trim();

        posts.push({
          id: `bsky_${sha1Short(post.uri || `${did}:${post.record.createdAt}`)}`,
          source: 'bluesky',
          sourceLabel: 'Bluesky',
          channel: feedDef.key,
          url: buildBlueskyWebUrl(post.uri, handle || did),
          createdAt: post.record.createdAt || post.indexedAt || new Date().toISOString(),
          lang,
          langLabel: langInfo.label,
          langFlag: langInfo.flag,
          isForeign: langInfo.isForeign,
          title: '',
          text,
          translatedText: '',
          images,
          spots: matchedSpots.map((s) => s.id),
          spotNames: matchedSpots.map((s) => s.name),
          region,
          metrics: {
            likes: Number(post.likeCount || 0),
            reposts: Number(post.repostCount || 0),
            replies: Number(post.replyCount || 0)
          },
          author: {
            id: did,
            did,
            handle,
            name: String(post.author.displayName || handle || 'Bluesky 使用者').trim(),
            avatar: String(post.author.avatar || ''),
            profileUrl: `https://bsky.app/profile/${encodeURIComponent(handle || did)}`,
            trackable: Boolean(did || handle),
            trackPlatform: 'bluesky'
          }
        });
      }
      return { feedDef, posts };
    })
  );

  const allPosts = [];
  let okCount = 0;
  const errors = [];
  for (let i = 0; i < results.length; i += 1) {
    const r = results[i];
    if (r.status === 'fulfilled') {
      okCount += 1;
      allPosts.push(...r.value.posts);
    } else {
      errors.push(`${BLUESKY_FEEDS[i].key}: ${r.reason?.message || '抓取失敗'}`);
    }
  }

  return {
    sourceKey: 'bluesky',
    ok: okCount > 0,
    partial: okCount > 0 && okCount < BLUESKY_FEEDS.length,
    endpointsOk: okCount,
    endpointsTotal: BLUESKY_FEEDS.length,
    error: errors.length > 0 ? errors.join('；') : null,
    posts: allPosts
  };
}

const MASTODON_FEEDS = [
  { key: 'mstdn_social_taiwan', instance: 'mastodon.social', tag: 'taiwan', limit: 20, hintLang: 'en' },
  { key: 'mstdn_social_taipei', instance: 'mastodon.social', tag: 'taipei', limit: 15, hintLang: 'en' },
  { key: 'mstdn_social_taiwantravel', instance: 'mastodon.social', tag: 'taiwantravel', limit: 15, hintLang: 'en' },
  { key: 'mstdn_social_jiufen', instance: 'mastodon.social', tag: 'jiufen', limit: 10, hintLang: 'en' },
  { key: 'mstdn_social_twfood', instance: 'mastodon.social', tag: 'taiwanfood', limit: 15, hintLang: 'en' },
  { key: 'mstdn_social_tpefood', instance: 'mastodon.social', tag: 'taipeifood', limit: 15, hintLang: 'en' },
  { key: 'fedibird_twtravel', instance: 'fedibird.com', tag: '台湾旅行', limit: 18, hintLang: 'ja' },
  { key: 'fedibird_twgourmet', instance: 'fedibird.com', tag: '台湾グルメ', limit: 15, hintLang: 'ja' },
  { key: 'mstdn_jp_tw', instance: 'mstdn.jp', tag: '台湾', limit: 15, hintLang: 'ja' },
  { key: 'mstdn_jp_tpetravel', instance: 'mstdn.jp', tag: '台北旅行', limit: 15, hintLang: 'ja' },
  { key: 'fedibird_jp_tw', instance: 'fedibird.com', tag: '台湾', limit: 15, hintLang: 'ja' },
  { key: 'mstdn_online_tw', instance: 'mastodon.online', tag: 'taiwan', limit: 15, hintLang: 'en' },
  { key: 'planet_moe_tw', instance: 'planet.moe', tag: '대만', limit: 12, hintLang: 'ko' }
];

async function fetchMastodonSources() {
  const results = await Promise.allSettled(
    MASTODON_FEEDS.map(async (def) => {
      const url = `https://${def.instance}/api/v1/timelines/tag/${encodeURIComponent(def.tag)}?limit=${def.limit}`;
      const res = await safeFetch(url, {
        timeoutMs: 7500,
        headers: { Accept: 'application/json' }
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const list = res.json();
      if (!Array.isArray(list)) throw new Error('回傳格式非陣列');
      const posts = [];

      for (const raw of list) {
        const status = raw && raw.reblog ? raw.reblog : raw;
        if (!status || status.sensitive === true) continue;
        const text = stripHtmlToText(status.content || '');
        const isBrokenImgUrl = (u) => /\/media_proxy\/|www\.travel\.taipei\/image\//i.test(String(u || ''));
        const images = (Array.isArray(status.media_attachments) ? status.media_attachments : [])
          .filter((m) => m && m.type === 'image' && (m.preview_url || m.url) && !isBrokenImgUrl(m.preview_url || m.url) && !isBrokenImgUrl(m.url || ''))
          .slice(0, 4)
          .map((m) => ({
            thumb: String(m.preview_url || m.url),
            full: String(m.url || m.preview_url),
            alt: truncateText(m.description || '', 160)
          }));

        if (!text && images.length === 0) continue;

        const lang = detectLanguage(text, status.language || def.hintLang);
        const langInfo = LANG_META[lang] || LANG_META.other;
        const tags = Array.isArray(status.tags) ? status.tags.map((t) => t.name) : [];
        const matchedSpots = matchTaiwanSpots(text, tags);
        const region = inferRegionFromPost(matchedSpots, text);
        const account = status.account || {};
        const postUrl = String(status.url || status.uri || `https://${def.instance}/@${account.acct || ''}/${status.id || ''}`);

        // 解析原作者主機，若查詢目標實例本機帳號存在 id 則可直接由該實例查詢其歷史發文
        const trackInstance = def.instance;
        const rawAcctId = raw.reblog ? '' : String(account.id || '');
        const resolvedId = String(account.id || rawAcctId || '');

        posts.push({
          id: `mstdn_${sha1Short(postUrl)}`,
          source: 'mastodon',
          sourceLabel: `Fediverse (${def.instance})`,
          channel: def.key,
          url: postUrl,
          createdAt: status.created_at || new Date().toISOString(),
          lang,
          langLabel: langInfo.label,
          langFlag: langInfo.flag,
          isForeign: langInfo.isForeign,
          title: '',
          text,
          translatedText: '',
          images,
          spots: matchedSpots.map((s) => s.id),
          spotNames: matchedSpots.map((s) => s.name),
          region,
          metrics: {
            likes: Number(status.favourites_count || 0),
            reposts: Number(status.reblogs_count || 0),
            replies: Number(status.replies_count || 0)
          },
          author: {
            id: resolvedId,
            instance: trackInstance,
            handle: String(account.acct || account.username || '').trim(),
            name: String(account.display_name || account.username || 'Fediverse 使用者').replace(/:[a-zA-Z0-9_]+:/g, '').trim() || String(account.username || 'Fediverse 使用者'),
            avatar: String(account.avatar_static || account.avatar || ''),
            profileUrl: String(account.url || `https://${trackInstance}/@${account.acct || ''}`),
            trackable: Boolean(resolvedId && trackInstance),
            trackPlatform: 'mastodon'
          }
        });
      }
      return { def, posts };
    })
  );

  const allPosts = [];
  let okCount = 0;
  const errors = [];
  for (let i = 0; i < results.length; i += 1) {
    const r = results[i];
    if (r.status === 'fulfilled') {
      okCount += 1;
      allPosts.push(...r.value.posts);
    } else {
      errors.push(`${MASTODON_FEEDS[i].key}: ${r.reason?.message || '抓取失敗'}`);
    }
  }

  return {
    sourceKey: 'mastodon',
    ok: okCount > 0,
    partial: okCount > 0 && okCount < MASTODON_FEEDS.length,
    endpointsOk: okCount,
    endpointsTotal: MASTODON_FEEDS.length,
    error: errors.length > 0 ? errors.join('；') : null,
    posts: allPosts
  };
}

const FLICKR_FEEDS = [
  { key: 'flickr_tw_travel', query: 'tags=taiwan,travel&tagmode=all' },
  { key: 'flickr_tpe_travel', query: 'tags=taipei,travel&tagmode=all' },
  { key: 'flickr_tpe_food', query: 'tags=taipei,food&tagmode=all' },
  { key: 'flickr_tw_nightmarket', query: 'tags=taiwan,nightmarket&tagmode=all' },
  { key: 'flickr_tpe_mrt', query: 'tags=taipei,mrt&tagmode=all' },
  { key: 'flickr_jiufen', query: 'tags=jiufen' },
  { key: 'flickr_tainan', query: 'tags=tainan' },
  { key: 'flickr_kaohsiung', query: 'tags=kaohsiung' },
  { key: 'flickr_tw_street', query: 'tags=taiwan,street&tagmode=all' }
];

function parseFlickrJsonSafe(rawText) {
  try {
    return JSON.parse(rawText);
  } catch (_) {
    // Flickr 公開 feed 偶爾含非標準 \' 跳脫字元
    return JSON.parse(String(rawText || '').replace(/\\'/g, "'"));
  }
}

function parseFlickrAuthorName(rawAuthor) {
  const s = String(rawAuthor || '').trim();
  const m = s.match(/\("([^"]+)"\)/);
  if (m && m[1]) return m[1].trim();
  return s.replace(/^nobody@flickr\.com\s*/i, '').trim() || 'Flickr 攝影師';
}

function toFlickrHighResUrl(thumbUrl) {
  const u = String(thumbUrl || '').trim();
  if (!u) return '';
  if (/_m\.(jpg|jpeg|png|webp)$/i.test(u)) {
    return u.replace(/_m\.(jpg|jpeg|png|webp)$/i, '_b.$1');
  }
  return u;
}

async function fetchFlickrSources() {
  const results = await Promise.allSettled(
    FLICKR_FEEDS.map(async (def) => {
      const url = `https://www.flickr.com/services/feeds/photos_public.gne?${def.query}&format=json&nojsoncallback=1`;
      const res = await safeFetch(url, {
        timeoutMs: 7500,
        headers: { Accept: 'application/json,text/plain,*/*' }
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = parseFlickrJsonSafe(res.text());
      const items = Array.isArray(data.items) ? data.items : [];
      const posts = [];

      for (const item of items) {
        const mediaM = item && item.media && item.media.m ? String(item.media.m) : '';
        if (!mediaM) continue;
        const title = decodeHtmlEntities(String(item.title || '').trim());
        const tagsArr = String(item.tags || '').trim().split(/\s+/).filter(Boolean);
        const tagText = tagsArr.slice(0, 8).map((t) => `#${t}`).join(' ');
        const displayBody = title && title !== ' ' ? `${title}${tagText ? ` ${tagText}` : ''}` : tagText || '台灣實拍風景攝影';
        const authorId = String(item.author_id || '').trim();
        const authorName = parseFlickrAuthorName(item.author);
        const titleWithoutFilePattern = title.replace(/\b(?:DSC|IMG|PXL|SAM|DJI|GOPR|RAW)[_-]?\d+\b/gi, '').replace(/\b\d{4}[\/._-]\d{1,2}[\/._-]\d{1,2}\b/g, '').trim();
        const flickrLangProbe = titleWithoutFilePattern.length >= 6 && !/^[A-Za-z0-9\s/_.-]{1,12}$/.test(titleWithoutFilePattern)
          ? `${titleWithoutFilePattern} ${tagsArr.slice(0, 12).join(' ')}`
          : `${titleWithoutFilePattern} ${tagsArr.slice(0, 16).join(' ')} ${/[\u4e00-\u9fff]{2,}/.test(authorName) ? authorName : ''}`;
        const lang = detectLanguage(flickrLangProbe, 'en');
        const langInfo = LANG_META[lang] || LANG_META.other;
        const matchedSpots = matchTaiwanSpots(`${title} ${def.key}`, tagsArr);
        const region = inferRegionFromPost(matchedSpots, `${title} ${tagsArr.join(' ')}`);
        const isRawCamFilename = /^(?:_?MG_\d+|DSC\w*\d+|IMG_?\d+|P\d{4,}|20\d{2}[-./]\d{2}[-./]\d{2}|untitled\b)/i.test(String(title || '').trim());
        const flickrTagStr = tagsArr.join(' ').toLowerCase();
        const inferFlickrCityLabel = () => {
          if (matchedSpots.length > 0) return matchedSpots[0].name;
          if (/tainan|台南/.test(flickrTagStr)) return '台南';
          if (/kaohsiung|khh|高雄/.test(flickrTagStr)) return '高雄';
          if (/taichung|台中/.test(flickrTagStr)) return '台中';
          if (/hualien|taroko|花蓮/.test(flickrTagStr)) return '花蓮';
          if (/yilan|宜蘭/.test(flickrTagStr)) return '宜蘭';
          if (/kenting|pingtung|墾丁/.test(flickrTagStr)) return '墾丁';
          if (/new\s*taipei|banqiao|tamsui|jiufen|新北/.test(flickrTagStr)) return '新北';
          if (/taipei|台北/.test(flickrTagStr)) return '台北';
          return '台灣';
        };
        const polishedTitle = isRawCamFilename
          ? `${inferFlickrCityLabel()} 旅人現場實拍`
          : title;
        const polishedBody = isRawCamFilename
          ? `${polishedTitle}${tagsArr.length > 0 ? ` · ${tagsArr.slice(0, 6).map((t) => `#${t}`).join(' ')}` : ''}`
          : displayBody;

        posts.push({
          id: `flickr_${sha1Short(item.link || mediaM)}`,
          source: 'flickr',
          sourceLabel: 'Flickr 實拍',
          channel: def.key,
          url: String(item.link || mediaM),
          createdAt: item.published || item.date_taken || new Date().toISOString(),
          dateTaken: item.date_taken || null,
          lang,
          langLabel: langInfo.label,
          langFlag: langInfo.flag,
          isForeign: langInfo.isForeign,
          title: polishedTitle,
          text: polishedBody,
          translatedText: isRawCamFilename ? polishedTitle : '',
          images: [
            {
              thumb: mediaM,
              full: toFlickrHighResUrl(mediaM),
              alt: truncateText(title || 'Flickr 台灣實拍', 140)
            }
          ],
          spots: matchedSpots.map((s) => s.id),
          spotNames: matchedSpots.map((s) => s.name),
          region,
          metrics: { likes: 0, reposts: 0, replies: 0 },
          author: {
            id: authorId,
            handle: authorName,
            name: authorName,
            avatar: '',
            profileUrl: authorId ? `https://www.flickr.com/photos/${encodeURIComponent(authorId)}/` : 'https://www.flickr.com/',
            trackable: Boolean(authorId),
            trackPlatform: 'flickr'
          }
        });
      }
      return { def, posts };
    })
  );

  const allPosts = [];
  let okCount = 0;
  const errors = [];
  for (let i = 0; i < results.length; i += 1) {
    const r = results[i];
    if (r.status === 'fulfilled') {
      okCount += 1;
      allPosts.push(...r.value.posts);
    } else {
      errors.push(`${FLICKR_FEEDS[i].key}: ${r.reason?.message || '抓取失敗'}`);
    }
  }

  return {
    sourceKey: 'flickr',
    ok: okCount > 0,
    partial: okCount > 0 && okCount < FLICKR_FEEDS.length,
    endpointsOk: okCount,
    endpointsTotal: FLICKR_FEEDS.length,
    error: errors.length > 0 ? errors.join('；') : null,
    posts: allPosts
  };
}

const GNEWS_FEEDS = [
  { key: 'gnews_en', lang: 'en', sourceType: 'gnews', query: '(Taiwan travel OR Taipei night market OR Jiufen) when:45d', hl: 'en-US', gl: 'US', ceid: 'US:en' },
  { key: 'gnews_en_food', lang: 'en', sourceType: 'gnews', query: '("Taipei street food" OR "Taiwan night market" food OR "Din Tai Fung" Taipei) when:45d', hl: 'en-US', gl: 'US', ceid: 'US:en' },
  { key: 'gnews_en_stay', lang: 'en', sourceType: 'gnews', query: '(best hotels Taipei OR "where to stay in Taipei" Taiwan) when:60d', hl: 'en-US', gl: 'US', ceid: 'US:en' },
  { key: 'gnews_ja', lang: 'ja', sourceType: 'gnews', query: '(台湾旅行 OR 台北 観光 OR 九份) when:45d', hl: 'ja', gl: 'JP', ceid: 'JP:ja' },
  { key: 'gnews_ja_food', lang: 'ja', sourceType: 'gnews', query: '(台湾 グルメ OR 台北 夜市 OR 台北 小籠包) when:45d', hl: 'ja', gl: 'JP', ceid: 'JP:ja' },
  { key: 'gnews_ja_stay', lang: 'ja', sourceType: 'gnews', query: '(台北 ホテル おすすめ OR 台湾 宿泊) when:60d', hl: 'ja', gl: 'JP', ceid: 'JP:ja' },
  { key: 'gnews_ko', lang: 'ko', sourceType: 'gnews', query: '(대만 여행 OR 타이베이 맛집 OR 지우펀) when:45d', hl: 'ko', gl: 'KR', ceid: 'KR:ko' },
  { key: 'gnews_ko_food', lang: 'ko', sourceType: 'gnews', query: '(타이베이 맛집 OR 대만 야시장 음식) when:45d', hl: 'ko', gl: 'KR', ceid: 'KR:ko' },
  { key: 'gnews_ko_stay', lang: 'ko', sourceType: 'gnews', query: '(타이베이 호텔 추천 OR 시먼딩 숙소) when:60d', hl: 'ko', gl: 'KR', ceid: 'KR:ko' },
  { key: 'gnews_th', lang: 'th', sourceType: 'gnews', query: '(เที่ยวไต้หวัน OR ไทเป OR จิ่วเฟิ่น) when:60d', hl: 'th', gl: 'TH', ceid: 'TH:th' },
  { key: 'gnews_th_food', lang: 'th', sourceType: 'gnews', query: '(ของกิน ไทเป OR ตลาดกลางคืน ไต้หวัน) when:60d', hl: 'th', gl: 'TH', ceid: 'TH:th' },
  { key: 'gnews_th_stay', lang: 'th', sourceType: 'gnews', query: '(โรงแรม ไทเป OR ที่พัก ซีเหมินติง) when:60d', hl: 'th', gl: 'TH', ceid: 'TH:th' },
  { key: 'gnews_vi', lang: 'vi', sourceType: 'gnews', query: '(du lịch Đài Loan OR Đài Bắc) when:60d', hl: 'vi', gl: 'VN', ceid: 'VN:vi' },
  { key: 'gnews_vi_food', lang: 'vi', sourceType: 'gnews', query: '(ẩm thực Đài Bắc OR chợ đêm Đài Loan) when:60d', hl: 'vi', gl: 'VN', ceid: 'VN:vi' },
  { key: 'gnews_vi_stay', lang: 'vi', sourceType: 'gnews', query: '(khách sạn Đài Bắc OR lưu trú Đài Loan) when:60d', hl: 'vi', gl: 'VN', ceid: 'VN:vi' },
  { key: 'gnews_id', lang: 'id', sourceType: 'gnews', query: '(wisata Taiwan OR liburan Taipei) when:60d', hl: 'id', gl: 'ID', ceid: 'ID:id' },
  { key: 'gnews_fr', lang: 'fr', sourceType: 'gnews', query: '(voyage Taiwan OR Taipei tourisme) when:60d', hl: 'fr', gl: 'FR', ceid: 'FR:fr' },
  { key: 'gnews_de', lang: 'de', sourceType: 'gnews', query: '(Taiwan Reise OR Taipeh Urlaub) when:60d', hl: 'de', gl: 'DE', ceid: 'DE:de' },
  { key: 'gnews_es', lang: 'es', sourceType: 'gnews', query: '(viajar a Taiwan OR Taipei turismo) when:60d', hl: 'es', gl: 'ES', ceid: 'ES:es' },
  { key: 'reddit_taiwantravel', lang: 'en', sourceType: 'reddit_index', query: '(site:reddit.com/r/taiwantravel OR (site:reddit.com/r/taiwan (travel OR itinerary OR food OR hotel OR "night market"))) when:90d', hl: 'en-US', gl: 'US', ceid: 'US:en' }
];

function extractXmlTag(block, tagName) {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const m = block.match(re);
  if (!m) return '';
  return decodeHtmlEntities(m[1].replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i, '$1').trim());
}

function parseRssItems(xml, maxItems = 10) {
  const items = [];
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = itemRe.exec(xml)) !== null && items.length < maxItems) {
    const block = m[1];
    const rawTitle = extractXmlTag(block, 'title');
    const link = extractXmlTag(block, 'link');
    const pubDate = extractXmlTag(block, 'pubDate');
    const sourceName = extractXmlTag(block, 'source');
    if (!rawTitle || !link) continue;

    let cleanTitle = rawTitle;
    if (sourceName && cleanTitle.endsWith(` - ${sourceName}`)) {
      cleanTitle = cleanTitle.slice(0, -(` - ${sourceName}`.length)).trim();
    }
    const parsedDate = pubDate ? new Date(pubDate) : new Date();
    const createdAt = Number.isNaN(parsedDate.getTime()) ? new Date().toISOString() : parsedDate.toISOString();

    items.push({
      title: cleanTitle,
      link,
      sourceName: sourceName || '',
      createdAt
    });
  }
  return items;
}

async function fetchGoogleNewsAndRedditSources() {
  const results = [];
  for (let i = 0; i < GNEWS_FEEDS.length; i += 5) {
    const batch = GNEWS_FEEDS.slice(i, i + 5);
    const settled = await Promise.allSettled(
      batch.map(async (def) => {
        const url = `https://news.google.com/rss/search?q=${encodeURIComponent(def.query)}&hl=${encodeURIComponent(def.hl)}&gl=${encodeURIComponent(def.gl)}&ceid=${encodeURIComponent(def.ceid)}`;
        const res = await safeFetch(url, {
          timeoutMs: 7500,
          headers: { Accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8' }
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const xml = res.text();
        const rssItems = parseRssItems(xml, def.sourceType === 'reddit_index' ? 14 : 8);
        const posts = [];

        for (const item of rssItems) {
          const lang = detectLanguage(item.title, def.lang);
          const langInfo = LANG_META[lang] || LANG_META.other;
          const matchedSpots = matchTaiwanSpots(item.title);
          const region = inferRegionFromPost(matchedSpots, item.title);
          const isRedditFeed = def.sourceType === 'reddit_index';
          const isTrueReddit = isRedditFeed && (/reddit/i.test(item.sourceName || '') || /reddit\.com/i.test(item.link || ''));
          if (NON_TRAVEL_NOISE_RE.test(item.title) || NOISE_SPAM_RE.test(item.title) || OUTBOUND_OR_ABROAD_RE.test(item.title)) {
            continue;
          }
          // 非 r/taiwantravel 之多語 Google News 必須在標題明確命中台灣地點或台灣語境，避免越／泰／法他國國內新聞混入
          if (!isTrueReddit && matchedSpots.length === 0 && !FORUM_TAIWAN_CHECK_RE.test(item.title)) {
            continue;
          }
          const mediaLabel = isTrueReddit ? 'Reddit r/taiwantravel' : (item.sourceName || `Google News (${langInfo.label})`);

          posts.push({
            id: `${def.sourceType}_${sha1Short(item.link || item.title)}`,
            source: isTrueReddit ? 'reddit_index' : 'gnews',
            sourceLabel: isTrueReddit ? 'Reddit 討論索引' : `多語新聞 (${langInfo.label})`,
            channel: def.key,
            url: item.link,
            createdAt: item.createdAt,
            lang,
            langLabel: langInfo.label,
            langFlag: langInfo.flag,
            isForeign: langInfo.isForeign,
            title: item.title,
            text: item.title,
            translatedText: '',
            images: [],
            spots: matchedSpots.map((s) => s.id),
            spotNames: matchedSpots.map((s) => s.name),
            region,
            metrics: { likes: 0, reposts: 0, replies: 0 },
            author: {
              id: '',
              handle: mediaLabel,
              name: mediaLabel,
              avatar: '',
              profileUrl: isTrueReddit ? 'https://www.reddit.com/r/taiwantravel/' : item.link,
              trackable: false,
              trackPlatform: null
            }
          });
        }
        return { def, posts };
      })
    );
    results.push(...settled);
    if (i + 5 < GNEWS_FEEDS.length) await sleep(180);
  }

  const gnewsPosts = [];
  const redditPosts = [];
  let gnewsOk = 0;
  let gnewsTotal = 0;
  let redditOk = 0;
  let redditTotal = 0;
  const gnewsErrors = [];
  const redditErrors = [];

  for (let i = 0; i < results.length; i += 1) {
    const def = GNEWS_FEEDS[i];
    const r = results[i];
    if (def.sourceType === 'reddit_index') {
      redditTotal += 1;
      if (r.status === 'fulfilled') {
        redditOk += 1;
        redditPosts.push(...r.value.posts);
      } else {
        redditErrors.push(`${def.key}: ${r.reason?.message || '抓取失敗'}`);
      }
    } else {
      gnewsTotal += 1;
      if (r.status === 'fulfilled') {
        gnewsOk += 1;
        gnewsPosts.push(...r.value.posts);
      } else {
        gnewsErrors.push(`${def.key}: ${r.reason?.message || '抓取失敗'}`);
      }
    }
  }

  return [
    {
      sourceKey: 'gnews',
      ok: gnewsOk > 0,
      partial: gnewsOk > 0 && gnewsOk < gnewsTotal,
      endpointsOk: gnewsOk,
      endpointsTotal: gnewsTotal,
      error: gnewsErrors.length > 0 ? gnewsErrors.join('；') : null,
      posts: gnewsPosts
    },
    {
      sourceKey: 'reddit_index',
      ok: redditOk > 0,
      partial: false,
      endpointsOk: redditOk,
      endpointsTotal: redditTotal,
      error: redditErrors.length > 0 ? redditErrors.join('；') : null,
      posts: redditPosts
    }
  ];
}

// ---------- YouTube 國際旅台美食旅遊創作者 RSS ----------

const YOUTUBE_CHANNELS = [
  { key: 'yt_chopstick', name: 'Chopstick Travel', channelId: 'UCp2dhjQXkhY1O40lj15JQzw', hintLang: 'en' },
  { key: 'yt_kusdream', name: "Ku's dream 酷的夢", channelId: 'UCV1OpUwWJCMiv6gJCRR6yAg', hintLang: 'fr' },
  { key: 'yt_strictlydumpling', name: 'Strictly Dumpling', channelId: 'UCXOKEdfOFxsHO_-Su3K8SHg', hintLang: 'en' },
  { key: 'yt_markwiens', name: 'Mark Wiens', channelId: 'UCyEd6QBSgat5kkC6svyjudA', hintLang: 'en' },
  { key: 'yt_sanyuan', name: '三原JAPAN', channelId: 'UCCBq7s8VOCyek275uvq5lYQ', hintLang: 'ja' },
  { key: 'yt_iku', name: 'Iku老師', channelId: 'UCi6Ki2oniUnaI1pne31TFoQ', hintLang: 'ja' }
];

const YOUTUBE_TAIWAN_FILTER_RE = /(\btaiwan\b|\btaiwanese\b|\btaipei\b|\btainan\b|\btaichung\b|\bkaohsiung\b|\bjiufen\b|\bximending\b|\bximen\b|\bhualien\b|\bkenting\b|\balishan\b|\bkeelung\b|\byilan\b|\btamsui\b|\bbeitou\b|\bshilin\b|\braohe\b|\bningxia\b|\byongkang\b|\bpingxi\b|\bshifen\b|\bsun\s+moon\s+lake\b|\btaroko\b|\bdin\s+tai\s+fung\b|\bxiaolongbao\b|\bbeef\s+noodle|\blu\s*rou\s*fan\b|\bstinky\s+tofu\b|\bpepper\s+bun\b|\boyster\s+omelette\b|\bpineapple\s+cake\b|\bgua\s+bao\b|台灣|臺灣|台北|臺北|新北|台南|臺南|台中|臺中|高雄|九份|西門町|士林|饒河|寧夏|永康|基隆|花蓮|台東|臺東|宜蘭|礁溪|墾丁|屏東|桃園|新竹|苗栗|嘉義|阿里山|日月潭|澎湖|金門|馬祖|淡水|北投|夜市|小籠包|牛肉麵|牛肉麺|滷肉飯|魯肉飯|臭豆腐|胡椒餅|蚵仔煎|珍奶|珍珠奶茶|芒果冰|鹹酥雞|雞排|豆漿|熱炒|台菜|台灣美食|台湾グルメ|台湾旅行|타이베이|대만|ไต้หวัน|ไทเป)/i;

function parseYouTubeAtomEntries(xml, maxEntries = 10) {
  const items = [];
  const entryRe = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
  let m;
  while ((m = entryRe.exec(xml)) !== null && items.length < maxEntries) {
    const block = m[1];
    const videoId = extractXmlTag(block, 'yt:videoId').trim();
    const title = extractXmlTag(block, 'title').trim();
    const published = extractXmlTag(block, 'published').trim() || extractXmlTag(block, 'updated').trim();
    const description = extractXmlTag(block, 'media:description').trim();
    const linkMatch = block.match(/<link\b[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/i) ||
      block.match(/<link\b[^>]*href=["']([^"']+)["']/i);
    const link = linkMatch ? decodeHtmlEntities(linkMatch[1]) : (videoId ? `https://www.youtube.com/watch?v=${videoId}` : '');
    if (!videoId || !title) continue;
    const parsedDate = published ? new Date(published) : new Date();
    const createdAt = Number.isNaN(parsedDate.getTime()) ? new Date().toISOString() : parsedDate.toISOString();
    items.push({
      videoId,
      title,
      description,
      link,
      createdAt
    });
  }
  return items;
}

async function fetchYouTubeSources() {
  const results = await Promise.allSettled(
    YOUTUBE_CHANNELS.map(async (ch) => {
      const url = `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(ch.channelId)}`;
      const res = await safeFetch(url, {
        timeoutMs: 7500,
        headers: { Accept: 'application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8' }
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const xml = res.text();
      const entries = parseYouTubeAtomEntries(xml, 12);
      const posts = [];

      for (const item of entries) {
        const descSnippet = truncateText(stripHtmlToText(item.description || '').replace(/https?:\/\/\S+/gi, '').trim(), 220);
        const combined = `${item.title} ${descSnippet}`;
        const matchedSpots = matchTaiwanSpots(combined);

        // 嚴格篩選：標題或描述必須含台灣地點或台灣代表美食（或命中台灣景點）
        if (matchedSpots.length === 0 && !YOUTUBE_TAIWAN_FILTER_RE.test(combined)) {
          continue;
        }
        if (NON_TRAVEL_NOISE_RE.test(combined) || NOISE_SPAM_RE.test(combined)) {
          continue;
        }

        const lang = detectLanguage(item.title, ch.hintLang);
        const langInfo = LANG_META[lang] || LANG_META.other;
        const region = inferRegionFromPost(matchedSpots, combined);
        const thumbUrl = `https://i.ytimg.com/vi/${encodeURIComponent(item.videoId)}/hqdefault.jpg`;
        const displayText = descSnippet && descSnippet.length > 18
          ? `${item.title}\n${descSnippet}`
          : item.title;

        posts.push({
          id: `yt_${sha1Short(item.videoId)}`,
          source: 'youtube',
          sourceLabel: 'YouTube 旅台實拍',
          channel: ch.key,
          url: item.link || `https://www.youtube.com/watch?v=${encodeURIComponent(item.videoId)}`,
          createdAt: item.createdAt,
          lang,
          langLabel: langInfo.label,
          langFlag: langInfo.flag,
          isForeign: langInfo.isForeign || ch.hintLang !== 'zh',
          title: item.title,
          text: truncateText(displayText, 420),
          translatedText: '',
          images: [
            {
              thumb: thumbUrl,
              full: thumbUrl,
              alt: truncateText(item.title, 140)
            }
          ],
          spots: matchedSpots.map((s) => s.id),
          spotNames: matchedSpots.map((s) => s.name),
          region,
          metrics: { likes: 0, reposts: 0, replies: 0 },
          author: {
            id: ch.channelId,
            handle: ch.name,
            name: ch.name,
            avatar: '',
            profileUrl: `https://www.youtube.com/channel/${encodeURIComponent(ch.channelId)}`,
            trackable: false,
            trackPlatform: null
          }
        });
      }
      return { ch, posts };
    })
  );

  const allPosts = [];
  let okCount = 0;
  const errors = [];
  for (let i = 0; i < results.length; i += 1) {
    const r = results[i];
    if (r.status === 'fulfilled') {
      okCount += 1;
      allPosts.push(...r.value.posts);
    } else {
      errors.push(`${YOUTUBE_CHANNELS[i].key}: ${r.reason?.message || '抓取失敗'}`);
    }
  }

  return {
    sourceKey: 'youtube',
    ok: okCount > 0,
    partial: okCount > 0 && okCount < YOUTUBE_CHANNELS.length,
    endpointsOk: okCount,
    endpointsTotal: YOUTUBE_CHANNELS.length,
    error: errors.length > 0 ? errors.join('；') : null,
    posts: allPosts
  };
}

// ---------- 各國當地熱門旅遊論壇與在地遊記來源 (note.com / Hatena / FlyAgain / VnExpress / TaiwanObsessed / 各國口碑索引) ----------

const REGIONAL_FORUM_DIRECTORY = [
  {
    countryCode: 'OTA_STAY',
    countryName: '住宿訂房＆實評網',
    flag: '🏨',
    lang: 'en',
    liveFeeds: ['Agoda／Booking／Trip.com 台灣旅宿實評', '易遊網 ezTravel 台灣飯店榜單', 'TOP 24 指定飯店英語開箱評測'],
    explorerLinks: [
      { label: 'Agoda 台北飯店實評', url: 'https://www.agoda.com/zh-tw/city/taipei-tw.html', live: false },
      { label: '易遊網 ezTravel 台灣飯店', url: 'https://hotel.eztravel.com.tw/', live: false },
      { label: 'Booking.com 台灣住客評價', url: 'https://www.booking.com/country/tw.zh-tw.html', live: false },
      { label: 'Trip.com 台灣飯店排行', url: 'https://tw.trip.com/hotels/list?city=617', live: false },
      { label: '樂天旅遊 台灣飯店', url: 'https://travel.rakuten.co.jp/kaigai/area/taiwan/', live: false },
      { label: '背包客棧 台灣住宿', url: 'https://www.backpackers.com.tw/forum/forumdisplay.php?f=115', live: false }
    ]
  },
  {
    countryCode: 'TW_EXPAT',
    countryName: '在台外僑社群',
    flag: '🇹🇼',
    lang: 'en',
    liveFeeds: ['Forumosa 在台外僑論壇 (旅遊/美食/單車/活動)', 'TaiwanScene 深度文化誌', 'Taiwan Trails 登山步道實記'],
    explorerLinks: [
      { label: 'Forumosa 台灣旅遊', url: 'https://tw.forumosa.com/c/travel/travel-in-taiwan/107', live: true },
      { label: 'Forumosa 台北美食', url: 'https://tw.forumosa.com/c/food/taipei-xinbei-restaurants-bars-and-clubs/110', live: true },
      { label: 'Forumosa 在台活動', url: 'https://tw.forumosa.com/c/taiwan-events-listings/16', live: true },
      { label: 'TaiwanScene', url: 'https://taiwan-scene.com/', live: true },
      { label: 'Taiwan Trails', url: 'https://taiwantrailsandtales.com/', live: true }
    ]
  },
  {
    countryCode: 'JP',
    countryName: '日本',
    flag: '🇯🇵',
    lang: 'ja',
    liveFeeds: ['note.com (#台湾旅行/#台北ホテル/#台湾グルメ/#台北カフェ/#台南/#高雄)', 'はてなブックマーク', '日本樂天／飯店口碑實評'],
    explorerLinks: [
      { label: 'note.com 台北ホテル實住', url: 'https://note.com/hashtag/%E5%8F%B0%E5%8C%97%E3%83%9B%E3%83%86%E3%83%AB', live: true },
      { label: 'note.com 台湾グルメ', url: 'https://note.com/hashtag/%E5%8F%B0%E6%B9%BE%E3%82%B0%E3%83%AB%E3%83%A1', live: true },
      { label: '4travel 台灣口碑', url: 'https://4travel.jp/os_area_country-taiwan.html', live: false },
      { label: '楽天トラベル 台灣飯店', url: 'https://travel.rakuten.co.jp/kaigai/area/taiwan/', live: false },
      { label: '食べログ 台北美食', url: 'https://tabelog.com/taiwan/', live: false },
      { label: 'Yahoo!知恵袋 台湾旅行', url: 'https://chiebukuro.yahoo.co.jp/search?p=%E5%8F%B0%E6%B9%BE%E6%97%85%E8%A1%8C', live: false }
    ]
  },
  {
    countryCode: 'HK',
    countryName: '香港／澳門',
    flag: '🇭🇰',
    lang: 'zh',
    liveFeeds: ['FlyAgain.la 台灣機酒攻略', 'RunHotel.hk 飯店實測', 'GOtrip／U Travel 台北酒店推介'],
    explorerLinks: [
      { label: 'FlyAgain 台灣', url: 'https://flyagain.la/tag/%E5%8F%B0%E7%81%A3/', live: true },
      { label: 'RunHotel 飯店實測', url: 'https://www.runhotel.hk/', live: true },
      { label: 'GOtrip 台灣攻略', url: 'https://www.gotrip.hk/', live: true },
      { label: 'U Travel 台灣', url: 'https://www.utravel.com.hk/', live: false },
      { label: 'LIHKG 旅遊台', url: 'https://lihkg.com/category/17', live: false }
    ]
  },
  {
    countryCode: 'KR',
    countryName: '韓國',
    flag: '🇰🇷',
    lang: 'ko',
    liveFeeds: ['韓網台北自由行／西門町飯店實住／美食即時口碑', 'Agoda／Trip.com 韓客台灣住宿討論'],
    explorerLinks: [
      { label: 'DCInside 대만갤', url: 'https://gall.dcinside.com/mgallery/board/lists?id=taiwan', live: false },
      { label: 'Naver 台北飯店實評', url: 'https://search.naver.com/search.naver?query=%ED%83%80%EC%9D%B4%EB%B2%A0%EC%9D%B4+%ED%98%B8%ED%85%94+%ED%9B%84%EA%B8%B0', live: false },
      { label: 'Naver 台灣旅遊搜尋', url: 'https://search.naver.com/search.naver?query=%EB%8C%80%EB%A7%8C+%EC%97%AC%ED%96%89+%ED%9B%84%EA%B8%B0', live: false },
      { label: 'Theqoo 대만', url: 'https://theqoo.net/index.php?mid=travel&search_keyword=%EB%8C%80%EB%A7%8C&search_target=title_content', live: false }
    ]
  },
  {
    countryCode: 'TH',
    countryName: '泰國',
    flag: '🇹🇭',
    lang: 'th',
    liveFeeds: ['泰語旅台實評／夜市美食／台北住宿攻略'],
    explorerLinks: [
      { label: 'Pantip เที่ยวไต้หวัน', url: 'https://pantip.com/tag/%E0%B9%80%E0%B8%97%E0%B8%B5%E0%B9%88%E0%B8%A2%E0%B8%A7%E0%B9%84%E0%B8%95%E0%B9%89%E0%B8%AB%E0%B8%A7%E0%B8%B1%E0%B8%99', live: false },
      { label: 'Wongnai Taipei', url: 'https://www.wongnai.com/search?q=Taipei', live: false },
      { label: 'Agoda ไทเป (泰語)', url: 'https://www.agoda.com/th-th/city/taipei-tw.html', live: false }
    ]
  },
  {
    countryCode: 'VN',
    countryName: '越南',
    flag: '🇻🇳',
    lang: 'vi',
    liveFeeds: ['VnExpress Du lịch', '越語旅台遊記與美食口碑'],
    explorerLinks: [
      { label: 'VnExpress Du lịch', url: 'https://vnexpress.net/du-lich', live: true },
      { label: 'Tinhte Du lịch Đài Loan', url: 'https://tinhte.vn/search/?q=du+lich+dai+loan', live: false }
    ]
  },
  {
    countryCode: 'SGMY',
    countryName: '新加坡／馬來西亞',
    flag: '🇸🇬',
    lang: 'en',
    liveFeeds: ['SethLui 台灣美食', 'DanielFoodDiary 台北咖啡美食', '新馬旅台攻略與住宿實評'],
    explorerLinks: [
      { label: 'SethLui Taiwan', url: 'https://sethlui.com/tag/taiwan/', live: true },
      { label: 'DanielFoodDiary Taipei', url: 'https://danielfooddiary.com/tag/taipei/', live: true },
      { label: 'HardwareZone Taiwan', url: 'https://forums.hardwarezone.com.sg/search/1/?q=taipei+taiwan&o=date', live: false },
      { label: 'Lowyat Taiwan', url: 'https://forum.lowyat.net/index.php?act=Search&q=taiwan+travel', live: false }
    ]
  },
  {
    countryCode: 'IDPH',
    countryName: '印尼／菲律賓',
    flag: '🇵🇭',
    lang: 'id',
    liveFeeds: ['印尼旅台穆斯林行程攻略', '菲律賓旅台／免簽自由行與台北飯店討論'],
    explorerLinks: [
      { label: 'Reddit r/phtravel Taiwan', url: 'https://www.reddit.com/r/phtravel/search/?q=taiwan&sort=new', live: false },
      { label: 'Kaskus Traveller', url: 'https://www.kaskus.co.id/search?q=taiwan+travel', live: false }
    ]
  },
  {
    countryCode: 'US',
    countryName: '北美英語圈',
    flag: '🇺🇸',
    lang: 'en',
    liveFeeds: ['TaiwanObsessed', 'TaiwanEverything', 'Nick Kembel (Taiwan Starts Here)'],
    explorerLinks: [
      { label: 'TaiwanObsessed', url: 'https://www.taiwanobsessed.com/', live: true },
      { label: 'TaiwanEverything', url: 'https://taiwaneverything.cc/', live: true },
      { label: 'Nick Kembel Taiwan', url: 'https://www.nickkembel.com/', live: true },
      { label: 'Reddit r/taiwantravel', url: 'https://www.reddit.com/r/taiwantravel/new/', live: false },
      { label: 'TripAdvisor Taiwan', url: 'https://www.tripadvisor.com/ShowForum-g293910-i9303-Taiwan.html', live: false },
      { label: 'FlyerTalk Taiwan', url: 'https://www.flyertalk.com/forum/asia-462/', live: false }
    ]
  },
  {
    countryCode: 'EU_AU',
    countryName: '歐洲／紐澳',
    flag: '🇪🇺',
    lang: 'fr',
    liveFeeds: ['法國旅台深度遊記 (FR)', '德國旅台攻略 (DE)', '澳洲／紐西蘭台北飯店美食指南 (AU)'],
    explorerLinks: [
      { label: 'pvtistes.net Taiwan (法)', url: 'https://pvtistes.net/dossiers/taiwan/', live: false },
      { label: 'Routard Taïwan 指南', url: 'https://www.routard.com/guide/code_dest/taiwan.htm', live: false },
      { label: 'Lonely Planet Taiwan', url: 'https://www.lonelyplanet.com/taiwan', live: false }
    ]
  }
];

const REGIONAL_FORUM_FEEDS = [
  // 🏨 住宿訂房網即時情報流（Agoda / 易遊網 ezTravel / Booking.com / Trip.com / 英語飯店評測）
  { key: 'forum_ota_agoda_booking', type: 'gnews_local', country: 'OTA_STAY', flag: '🏨', lang: 'zh', forceForeign: true, langLabelOverride: '訂房實評', otaPlatform: 'Agoda／Booking', site: 'Agoda／Booking 住宿情報', sourceLabel: '🏨 Agoda／Booking 住宿動態', url: 'https://news.google.com/rss/search?q=(Agoda+%E5%8F%B0%E7%81%A3+%E4%BD%8F%E5%AE%BF+OR+Booking.com+%E5%8F%B0%E7%81%A3+%E9%A3%AF%E5%BA%97+OR+Trip.com+%E5%8F%B0%E7%81%A3+%E6%97%85%E5%AE%A2)+when:60d&hl=zh-TW&gl=TW&ceid=TW:zh-Hant', limit: 10, requireTaiwanMatch: true },
  { key: 'forum_ota_eztravel', type: 'gnews_local', country: 'OTA_STAY', flag: '🏨', lang: 'zh', forceForeign: true, langLabelOverride: '易遊網旅宿', otaPlatform: '易遊網 ezTravel', site: '易遊網 ezTravel', sourceLabel: '🏨 易遊網 台灣旅宿榜單', url: 'https://news.google.com/rss/search?q=(%E6%98%93%E9%81%8A%E7%B6%B2+%E6%9C%80%E7%BE%8E%E9%A3%AF%E5%BA%97+OR+%E6%98%93%E9%81%8A%E7%B6%B2+%E5%8F%B0%E7%81%A3%E9%A3%AF%E5%BA%97+OR+%E6%98%93%E9%81%8A%E7%B6%B2+%E5%8F%B0%E5%8C%97%E9%A3%AF%E5%BA%97+OR+%E6%98%93%E9%81%8A%E7%B6%B2+%E6%97%85%E5%AE%BF)+when:180d&hl=zh-TW&gl=TW&ceid=TW:zh-Hant', limit: 10, requireTaiwanMatch: true },
  { key: 'forum_ota_en_hotels', type: 'gnews_local', country: 'OTA_STAY', flag: '🏨', lang: 'en', otaPlatform: '國際訂房評測', site: '國際飯店實評', sourceLabel: '🏨 國際台北飯店開箱實評', url: 'https://news.google.com/rss/search?q=(%22Where+to+Stay+in+Taipei%22+OR+%22Best+Hotels+in+Taipei%22+OR+Taipei+hotel+review+Agoda+OR+Taiwan+Booking.com+hotel)+when:90d&hl=en-US&gl=US&ceid=US:en', limit: 10, requireTaiwanMatch: true },
  { key: 'forum_ota_named_hotels', type: 'gnews_local', country: 'OTA_STAY', flag: '🏨', lang: 'en', otaPlatform: '國際訂房評測', site: '飯店實住評測', sourceLabel: '🏨 指標飯店開箱實評', url: 'https://news.google.com/rss/search?q=(%22Solaria+Nishitetsu%22+OR+%22Sotetsu+Grand+Fresa%22+OR+%22Hotel+Gracery+Taipei%22+OR+%22Kimpton+Da+An%22+OR+%22citizenM+Taipei%22+OR+%22Regent+Taipei%22+OR+%22Grand+Hyatt+Taipei%22+OR+%22W+Taipei%22)+review+when:180d&hl=en-US&gl=US&ceid=US:en', limit: 8, requireTaiwanMatch: true },
  { key: 'forum_us_flyertalk_hotels', type: 'gnews_local', country: 'US', flag: '🇺🇸', lang: 'en', otaPlatform: 'FlyerTalk 宿評', site: 'FlyerTalk', sourceLabel: '🇺🇸 FlyerTalk 台北飯店實評', url: 'https://news.google.com/rss/search?q=site:flyertalk.com+(%22Grand+Hyatt+Taipei%22+OR+%22Kimpton+Da+An%22+OR+%22Regent+Taipei%22+OR+%22W+Taipei%22+OR+%22Taipei+hotel%22)+when:180d&hl=en-US&gl=US&ceid=US:en', limit: 6, requireTaiwanMatch: true },
  // 🇹🇼 台灣最大在台外籍英文社群 Forumosa（北中南美食＋旅遊＋活動＋單車戶外）＋ TaiwanScene ＋ Taiwan Trails 登山步道實記
  { key: 'forum_expat_forumosa_tw', type: 'forumosa_json', country: 'TW_EXPAT', flag: '🇹🇼', lang: 'en', site: 'Forumosa', sourceLabel: '🇹🇼 Forumosa 旅台討論', url: 'https://tw.forumosa.com/c/travel/travel-in-taiwan/107.json', limit: 8 },
  { key: 'forum_expat_forumosa_food', type: 'forumosa_json', country: 'TW_EXPAT', flag: '🇹🇼', lang: 'en', site: 'Forumosa', sourceLabel: '🇹🇼 Forumosa 台北美食', url: 'https://tw.forumosa.com/c/food/taipei-xinbei-restaurants-bars-and-clubs/110.json', limit: 8 },
  { key: 'forum_expat_forumosa_tc_food', type: 'forumosa_json', country: 'TW_EXPAT', flag: '🇹🇼', lang: 'en', site: 'Forumosa', sourceLabel: '🇹🇼 Forumosa 台中美食', url: 'https://tw.forumosa.com/c/food/taichung-central-taiwan-restaurants-bars-and-clubs/112.json', limit: 5 },
  { key: 'forum_expat_forumosa_kh_food', type: 'forumosa_json', country: 'TW_EXPAT', flag: '🇹🇼', lang: 'en', site: 'Forumosa', sourceLabel: '🇹🇼 Forumosa 高雄南部', url: 'https://tw.forumosa.com/c/food/kaohsiung-southern-taiwan-restaurants-bars-and-clubs/113.json', limit: 5 },
  { key: 'forum_expat_forumosa_cycling', type: 'forumosa_json', country: 'TW_EXPAT', flag: '🇹🇼', lang: 'en', site: 'Forumosa', sourceLabel: '🇹🇼 Forumosa 單車戶外', url: 'https://tw.forumosa.com/c/recreation/cycling/38.json', limit: 5 },
  { key: 'forum_expat_forumosa_events', type: 'forumosa_json', country: 'TW_EXPAT', flag: '🇹🇼', lang: 'en', site: 'Forumosa', sourceLabel: '🇹🇼 Forumosa 在台活動', url: 'https://tw.forumosa.com/c/taiwan-events-listings/taipei-xinbei-events/101.json', limit: 6 },
  { key: 'forum_expat_taiwanscene', type: 'wp_rss', country: 'TW_EXPAT', flag: '🇹🇼', lang: 'en', site: 'TaiwanScene', sourceLabel: '🇹🇼 TaiwanScene 深度誌', url: 'https://taiwan-scene.com/feed/', limit: 6 },
  { key: 'forum_expat_taiwantrails', type: 'wp_rss', country: 'TW_EXPAT', flag: '🇹🇼', lang: 'en', site: 'Taiwan Trails', sourceLabel: '🇹🇼 Taiwan Trails 登山', url: 'https://taiwantrailsandtales.com/feed/', limit: 6 },
  // 🇯🇵 日本第一大原創遊記平台 note.com（台灣旅行、台北／全台飯店實住、西門町、北投溫泉、台灣美食、台北咖啡廳、北中南城市實拍＋作者世界動向）
  { key: 'forum_jp_note_hotel', type: 'note', country: 'JP', flag: '🇯🇵', lang: 'ja', otaPlatform: 'note.com 宿評', site: 'note.com', sourceLabel: '🇯🇵 note.com 台北飯店實住', url: 'https://note.com/hashtag/%E5%8F%B0%E5%8C%97%E3%83%9B%E3%83%86%E3%83%AB/rss', limit: 10 },
  { key: 'forum_jp_note_tw_hotel', type: 'note', country: 'JP', flag: '🇯🇵', lang: 'ja', otaPlatform: 'note.com 宿評', site: 'note.com', sourceLabel: '🇯🇵 note.com 台灣飯店實評', url: 'https://note.com/hashtag/%E5%8F%B0%E6%B9%BE%E3%83%9B%E3%83%86%E3%83%AB/rss', limit: 10 },
  { key: 'forum_jp_note_ximen', type: 'note', country: 'JP', flag: '🇯🇵', lang: 'ja', site: 'note.com', sourceLabel: '🇯🇵 note.com 西門町遊記', url: 'https://note.com/hashtag/%E8%A5%BF%E9%96%80%E7%94%BA/rss', limit: 6 },
  { key: 'forum_jp_note_beitou', type: 'note', country: 'JP', flag: '🇯🇵', lang: 'ja', otaPlatform: 'note.com 宿評', site: 'note.com', sourceLabel: '🇯🇵 note.com 北投溫泉', url: 'https://note.com/hashtag/%E5%8C%97%E6%8A%95%E6%B8%A9%E6%B3%89/rss', limit: 6 },
  { key: 'forum_jp_note_gourmet', type: 'note', country: 'JP', flag: '🇯🇵', lang: 'ja', site: 'note.com', sourceLabel: '🇯🇵 note.com 台灣美食評測', url: 'https://note.com/hashtag/%E5%8F%B0%E6%B9%BE%E3%82%B0%E3%83%AB%E3%83%A1/rss', limit: 8 },
  { key: 'forum_jp_note_cafe', type: 'note', country: 'JP', flag: '🇯🇵', lang: 'ja', site: 'note.com', sourceLabel: '🇯🇵 note.com 台北咖啡廳', url: 'https://note.com/hashtag/%E5%8F%B0%E5%8C%97%E3%82%AB%E3%83%95%E3%82%A7/rss', limit: 8 },
  { key: 'forum_jp_note_trip', type: 'note', country: 'JP', flag: '🇯🇵', lang: 'ja', site: 'note.com', sourceLabel: '🇯🇵 note.com 日本遊記', url: 'https://note.com/hashtag/%E5%8F%B0%E6%B9%BE%E6%97%85%E8%A1%8C/rss', limit: 10 },
  { key: 'forum_jp_note_life', type: 'note', country: 'JP', flag: '🇯🇵', lang: 'ja', site: 'note.com', sourceLabel: '🇯🇵 note.com 台灣生活', url: 'https://note.com/hashtag/%E5%8F%B0%E6%B9%BE%E7%94%9F%E6%B4%BB/rss', limit: 8 },
  { key: 'forum_jp_note_taipei', type: 'note', country: 'JP', flag: '🇯🇵', lang: 'ja', site: 'note.com', sourceLabel: '🇯🇵 note.com 台北遊記', url: 'https://note.com/hashtag/%E5%8F%B0%E5%8C%97/rss', limit: 8 },
  { key: 'forum_jp_note_solo', type: 'note', country: 'JP', flag: '🇯🇵', lang: 'ja', site: 'note.com', sourceLabel: '🇯🇵 note.com 台灣獨旅', url: 'https://note.com/hashtag/%E5%8F%B0%E6%B9%BE%E4%B8%80%E4%BA%BA%E6%97%85/rss', limit: 8 },
  { key: 'forum_jp_note_jiufen', type: 'note', country: 'JP', flag: '🇯🇵', lang: 'ja', site: 'note.com', sourceLabel: '🇯🇵 note.com 九份遊記', url: 'https://note.com/hashtag/%E4%B9%9D%E4%BB%BD/rss', limit: 6 },
  { key: 'forum_jp_note_tainan', type: 'note', country: 'JP', flag: '🇯🇵', lang: 'ja', site: 'note.com', sourceLabel: '🇯🇵 note.com 台南遊記', url: 'https://note.com/hashtag/%E5%8F%B0%E5%8D%97/rss', limit: 6 },
  { key: 'forum_jp_note_kaohsiung', type: 'note', country: 'JP', flag: '🇯🇵', lang: 'ja', site: 'note.com', sourceLabel: '🇯🇵 note.com 高雄遊記', url: 'https://note.com/hashtag/%E9%AB%98%E9%9B%84/rss', limit: 6 },
  { key: 'forum_jp_note_taichung', type: 'note', country: 'JP', flag: '🇯🇵', lang: 'ja', site: 'note.com', sourceLabel: '🇯🇵 note.com 台中遊記', url: 'https://note.com/hashtag/%E5%8F%B0%E4%B8%AD/rss', limit: 6 },
  // 🇯🇵 日本はてなブックマーク＆樂天飯店口碑
  { key: 'forum_jp_hatena_taipei', type: 'hatena', country: 'JP', flag: '🇯🇵', lang: 'ja', site: 'はてな', sourceLabel: '🇯🇵 はてな 旅記精選', url: 'https://b.hatena.ne.jp/search/tag?q=%E5%8F%B0%E5%8C%97&mode=rss', limit: 10 },
  { key: 'forum_jp_hatena_trip', type: 'hatena', country: 'JP', flag: '🇯🇵', lang: 'ja', site: 'はてな', sourceLabel: '🇯🇵 はてな 台灣遊記', url: 'https://b.hatena.ne.jp/search/tag?q=%E5%8F%B0%E6%B9%BE%E6%97%85%E8%A1%8C&mode=rss', limit: 6 },
  { key: 'forum_jp_rakuten_hotel', type: 'gnews_local', country: 'JP', flag: '🇯🇵', lang: 'ja', otaPlatform: '樂天旅遊／日旅宿', site: '日本飯店口碑', sourceLabel: '🇯🇵 日本樂天／台北飯店口碑', url: 'https://news.google.com/rss/search?q=(%E5%8F%B0%E5%8C%97+%E3%83%9B%E3%83%86%E3%83%AB+%E5%8F%A3%E3%82%B3%E3%83%9F+OR+%E5%8F%B0%E6%B9%BE+%E3%83%9B%E3%83%86%E3%83%AB+%E3%81%8A%E3%81%99%E3%81%99%E3%82%81+OR+%E6%A5%BD%E5%A4%A9%E3%83%88%E3%83%A9%E3%83%99%E3%83%AB+%E5%8F%B0%E5%8C%97)+when:60d&hl=ja&gl=JP&ceid=JP:ja', limit: 8, requireTaiwanMatch: true },
  // 🇭🇰 香港自由行機酒論壇、RunHotel 飯店實測、GOtrip 與港客台北酒店推介
  { key: 'forum_hk_flyagain', type: 'wp_rss', country: 'HK', flag: '🇭🇰', lang: 'zh', forceForeign: true, langLabelOverride: '香港旅人', site: 'FlyAgain.la', sourceLabel: '🇭🇰 FlyAgain 港客攻略', url: 'https://flyagain.la/tag/%E5%8F%B0%E7%81%A3/feed/', limit: 8 },
  { key: 'forum_hk_runhotel', type: 'wp_rss', country: 'HK', flag: '🇭🇰', lang: 'zh', forceForeign: true, langLabelOverride: '香港旅人', otaPlatform: 'RunHotel 宿評', site: 'RunHotel.hk', sourceLabel: '🇭🇰 RunHotel 飯店實測', url: 'https://www.runhotel.hk/feed', limit: 15, requireTaiwanMatch: true },
  { key: 'forum_hk_gotrip', type: 'wp_rss', country: 'HK', flag: '🇭🇰', lang: 'zh', forceForeign: true, langLabelOverride: '香港旅人', site: 'GOtrip.hk', sourceLabel: '🇭🇰 GOtrip 台灣攻略', url: 'https://www.gotrip.hk/feed/', limit: 12, requireTaiwanMatch: true },
  { key: 'forum_hk_hotel_local', type: 'gnews_local', country: 'HK', flag: '🇭🇰', lang: 'zh', forceForeign: true, langLabelOverride: '香港旅人', otaPlatform: '港客宿評', site: '香港飯店推介', sourceLabel: '🇭🇰 香港台北飯店與自由行', url: 'https://news.google.com/rss/search?q=(%E5%8F%B0%E5%8C%97%E9%85%92%E5%BA%97%E6%8E%A8%E4%BB%8B+OR+%E8%A5%BF%E9%96%80%E7%94%BA%E9%85%92%E5%BA%97+OR+%E5%8F%B0%E7%81%A3%E8%87%AA%E7%94%B1%E8%A1%8C+U+Travel+OR+WeekendHK)+when:30d&hl=zh-HK&gl=HK&ceid=HK:zh-Hant', limit: 10, requireTaiwanMatch: true },
  // 🇰🇷 韓國台灣自由行、Naver Blog／Tistory 真實飯店開箱與美食口碑
  { key: 'forum_kr_naver_hotel', type: 'gnews_local', country: 'KR', flag: '🇰🇷', lang: 'ko', otaPlatform: 'Naver 韓客宿評', site: 'Naver Blog', sourceLabel: '🇰🇷 Naver 台北飯店實住', url: 'https://news.google.com/rss/search?q=site:blog.naver.com+(%ED%83%80%EC%9D%B4%EB%B2%A0%EC%9D%B4+%ED%98%B8%ED%85%94+OR+%EC%8B%9C%EB%A8%BC%EB%94%A9+%EC%88%99%EC%86%8C+OR+%EC%86%94%EB%9D%BC%EB%A6%AC%EC%95%84+OR+%EC%86%8C%ED%85%8C%EC%B8%A0)+when:90d&hl=ko&gl=KR&ceid=KR:ko', limit: 8, requireTaiwanMatch: true },
  { key: 'forum_kr_tistory_hotel', type: 'gnews_local', country: 'KR', flag: '🇰🇷', lang: 'ko', otaPlatform: 'Tistory 韓客宿評', site: 'Tistory', sourceLabel: '🇰🇷 Tistory 台灣住宿評測', url: 'https://news.google.com/rss/search?q=site:tistory.com+(%ED%83%80%EC%9D%B4%EB%B2%A0%EC%9D%B4+%ED%98%B8%ED%85%94+OR+%EB%8C%80%EB%A7%8C+%EC%88%99%EC%86%8C+OR+%EC%8B%9C%EB%A8%BC%EB%94%A9)+when:90d&hl=ko&gl=KR&ceid=KR:ko', limit: 8, requireTaiwanMatch: true },
  { key: 'forum_kr_local', type: 'gnews_local', country: 'KR', flag: '🇰🇷', lang: 'ko', site: '韓網旅記', sourceLabel: '🇰🇷 韓網旅台與飯店口碑', url: 'https://news.google.com/rss/search?q=(%ED%83%80%EC%9D%B4%EB%B2%A0%EC%9D%B4+%EC%97%AC%ED%96%89+OR+%EB%8C%80%EB%A7%8C+%EC%97%AC%ED%96%89+%EB%A7%9B%EC%A7%91+OR+%EC%A7%80%EC%9A%B0%ED%8E%80+OR+%ED%83%80%EC%9D%B4%EB%B2%A0%EC%9D%B4+%ED%98%B8%ED%85%94+%EC%B6%94%EC%B2%9C)+when:45d&hl=ko&gl=KR&ceid=KR:ko', limit: 10, requireTaiwanMatch: true },
  // 🇹🇭 泰國旅台實評與美食住宿討論
  { key: 'forum_th_local', type: 'gnews_local', country: 'TH', flag: '🇹🇭', lang: 'th', site: '泰網旅記', sourceLabel: '🇹🇭 泰網旅台討論', url: 'https://news.google.com/rss/search?q=%E0%B9%80%E0%B8%97%E0%B8%B5%E0%B9%88%E0%B8%A2%E0%B8%A7%E0%B9%84%E0%B8%95%E0%B9%89%E0%B8%AB%E0%B8%A7%E0%B8%B1%E0%B8%99+OR+%E0%B8%82%E0%B8%AD%E0%B8%87%E0%B8%81%E0%B8%B4%E0%B8%99+%E0%B9%84%E0%B8%97%E0%B9%80%E0%B8%9B+OR+%E0%B9%82%E0%B8%A3%E0%B8%87%E0%B9%81%E0%B8%A3%E0%B8%A1+%E0%B9%84%E0%B8%97%E0%B9%80%E0%B8%9B+when:30d&hl=th&gl=TH&ceid=TH:th', limit: 10, requireTaiwanMatch: true },
  // 🇻🇳 越南 VnExpress Du lịch + 越語旅台口碑
  { key: 'forum_vn_vnexpress', type: 'vnexpress', country: 'VN', flag: '🇻🇳', lang: 'vi', site: 'VnExpress Du lịch', sourceLabel: '🇻🇳 VnExpress 越南旅遊', url: 'https://vnexpress.net/rss/du-lich.rss', limit: 35, requireTaiwanMatch: true },
  { key: 'forum_vn_local', type: 'gnews_local', country: 'VN', flag: '🇻🇳', lang: 'vi', site: '越網旅記', sourceLabel: '🇻🇳 越網旅台遊記', url: 'https://news.google.com/rss/search?q=%22%C4%90%C3%A0i+Loan%22+du+l%E1%BB%8Bch+OR+%22%C4%90%C3%A0i+B%E1%BA%AFc%22+%E1%BA%A9m+th%E1%BB%B1c+when:30d&hl=vi&gl=VN&ceid=VN:vi', limit: 10, requireTaiwanMatch: true },
  // 🇸🇬🇲🇾 新馬旅台深度美食咖啡與住宿攻略（SethLui + DanielFoodDiary）
  { key: 'forum_sg_sethlui', type: 'wp_rss', country: 'SGMY', flag: '🇸🇬', lang: 'en', site: 'SethLui', sourceLabel: '🇸🇬 SethLui 台灣美食', url: 'https://sethlui.com/tag/taiwan/feed/', limit: 6, requireTaiwanMatch: true },
  { key: 'forum_sg_danielfood', type: 'wp_rss', country: 'SGMY', flag: '🇸🇬', lang: 'en', site: 'DanielFoodDiary', sourceLabel: '🇸🇬 DanielFoodDiary 台北', url: 'https://danielfooddiary.com/tag/taipei/feed/', limit: 10, requireTaiwanMatch: true },
  { key: 'forum_sg_local', type: 'gnews_local', country: 'SGMY', flag: '🇸🇬', lang: 'en', site: '新加坡旅台', sourceLabel: '🇸🇬 新馬旅台攻略', url: 'https://news.google.com/rss/search?q=Taipei+food+OR+Taiwan+travel+guide+OR+Taipei+hotel+when:21d&hl=en-SG&gl=SG&ceid=SG:en', limit: 8, requireTaiwanMatch: true },
  // 🇮🇩🇵🇭 印尼＆菲律賓旅台攻略
  { key: 'forum_id_local', type: 'gnews_local', country: 'IDPH', flag: '🇮🇩', lang: 'id', site: '印尼旅台', sourceLabel: '🇮🇩 印尼旅台攻略', url: 'https://news.google.com/rss/search?q=wisata+Taiwan+OR+liburan+Taipei+OR+kuliner+Taipei+when:30d&hl=id&gl=ID&ceid=ID:id', limit: 8, requireTaiwanMatch: true },
  { key: 'forum_ph_local', type: 'gnews_local', country: 'IDPH', flag: '🇵🇭', lang: 'en', site: '菲律賓旅台', sourceLabel: '🇵🇭 菲律賓旅台與飯店攻略', url: 'https://news.google.com/rss/search?q=(Taiwan+travel+Filipino+OR+Taipei+hotel+guide+Philippines+OR+Taiwan+visa+free+Filipinos)+when:60d&hl=en-PH&gl=PH&ceid=PH:en', limit: 8, requireTaiwanMatch: true },
  // 🇺🇸🇬🇧 北美英語指標台灣自由行深度遊記社群（TaiwanObsessed / TaiwanEverything / Nick Kembel）
  { key: 'forum_us_taiwanobsessed', type: 'wp_rss', country: 'US', flag: '🇺🇸', lang: 'en', site: 'TaiwanObsessed', sourceLabel: '🇺🇸 TaiwanObsessed', url: 'https://www.taiwanobsessed.com/feed/', limit: 8 },
  { key: 'forum_us_taiwaneverything', type: 'wp_rss', country: 'US', flag: '🇺🇸', lang: 'en', site: 'TaiwanEverything', sourceLabel: '🇺🇸 TaiwanEverything', url: 'https://taiwaneverything.cc/feed/', limit: 8 },
  { key: 'forum_us_nickkembel', type: 'wp_rss', country: 'US', flag: '🇺🇸', lang: 'en', site: 'Nick Kembel', sourceLabel: '🇺🇸 Nick Kembel 台灣指南', url: 'https://www.nickkembel.com/feed/', limit: 8, requireTaiwanMatch: true },
  // 🇪🇺🇦🇺 歐洲（法／德）與澳洲旅台深度遊記與住宿指南
  { key: 'forum_fr_local', type: 'gnews_local', country: 'EU_AU', flag: '🇫🇷', lang: 'fr', site: '法語旅台', sourceLabel: '🇫🇷 法國旅台遊記', url: 'https://news.google.com/rss/search?q=(voyage+Taiwan+OR+Taipei+hotel+OR+tourisme+Taiwan)+when:90d&hl=fr&gl=FR&ceid=FR:fr', limit: 8, requireTaiwanMatch: true },
  { key: 'forum_de_local', type: 'gnews_local', country: 'EU_AU', flag: '🇩🇪', lang: 'de', site: '德語旅台', sourceLabel: '🇩🇪 德國旅台攻略', url: 'https://news.google.com/rss/search?q=(Taiwan+Urlaub+OR+Taipeh+Hotel+OR+Taiwan+Reise)+when:90d&hl=de&gl=DE&ceid=DE:de', limit: 8, requireTaiwanMatch: true },
  { key: 'forum_au_local', type: 'gnews_local', country: 'EU_AU', flag: '🇦🇺', lang: 'en', site: '澳洲旅台', sourceLabel: '🇦🇺 澳洲台北旅宿指南', url: 'https://news.google.com/rss/search?q=(Taiwan+travel+OR+Taipei+hotels+OR+Taipei+food)+when:60d&hl=en-AU&gl=AU&ceid=AU:en', limit: 8, requireTaiwanMatch: true }
];

function detectOtaPlatformTag(text, def) {
  const s = String(text || '');
  if (/\bagoda\b|아고다/i.test(s)) return 'Agoda';
  if (/易遊網|\beztravel\b/i.test(s)) return '易遊網 ezTravel';
  if (/\bbooking\.com\b|부킹닷컴/i.test(s)) return 'Booking.com';
  if (/\btrip\.com\b|트립닷컴/i.test(s)) return 'Trip.com';
  if (/楽天トラベル|\brakuten\s*travel\b/i.test(s)) return '樂天旅遊';
  if (/\brunhotel\b/i.test(s)) return 'RunHotel 宿評';
  if (/\bklook\b|\bkkday\b/i.test(s)) return 'Klook／KKday';
  return def.otaPlatform || '';
}

const FORUM_TAIWAN_CHECK_RE = /(\btaiwan\b|\btaïwan\b|\btaiwanese\b|\btaipei\b|\btainan\b|\btaichung\b|\bkaohsiung\b|\bjiufen\b|\bximending\b|\bshifen\b|\btamsui\b|\bbeitou\b|\bkeelung\b|\bhualien\b|\balishan\b|\bkenting\b|\bsun\s+moon\s+lake\b|\bguguan\b|台灣|臺灣|台北|臺北|九份|西門町|淡水|北投|台中|台南|高雄|花蓮|阿里山|日月潭|墾丁|桃園|宜蘭|嘉義|新竹|南投|澎湖|屏東|台湾|타이베이|대만|지우펀|ไต้หวัน|ไทเป|đài\s*loan|đài\s*bắc|đài\s*trung|đài\s*nam|cao\s*hùng|cửu\s*phần)/i;
const NOTE_HOME_RECIPE_ONLY_RE = /(レシピ|作り方|おうちごはん|自炊|お弁当|植物性レシピ|再現レシピ|作ってみた|冷凍食品|カルディ|業務スーパー|セブンイレブン.*新発売|テロップ素材|素材集|DaVinci\s*Resolve|無料お試し)/i;
const BROKEN_IMG_HOST_RE = /(\/media_proxy\/|www\.travel\.taipei\/image\/|emoji|gravatar|pixel|1x1|avatar|badge|icon)/i;

function extractFirstImgFromHtml(html) {
  const s = String(html || '');
  const m = s.match(/<img\b[^>]*\bsrc=["'](https:\/\/[^"']+)["']/i);
  if (!m || !m[1]) return '';
  const url = decodeHtmlEntities(m[1]).trim();
  if (BROKEN_IMG_HOST_RE.test(url)) return '';
  return url;
}

function parseRegionalForumRss(xml, def) {
  const items = [];
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = itemRe.exec(xml)) !== null && items.length < (def.limit || 10)) {
    const block = m[1];
    const title = extractXmlTag(block, 'title').trim();
    let link = extractXmlTag(block, 'link').trim();
    if (!link) {
      const aboutM = m[0].match(/rdf:about=["']([^"']+)["']/i);
      if (aboutM) link = decodeHtmlEntities(aboutM[1]);
    }
    if (!title || !link) continue;

    const pubDate = extractXmlTag(block, 'pubDate') || extractXmlTag(block, 'dc:date') || '';
    const parsedDate = pubDate ? new Date(pubDate) : new Date();
    const createdAt = Number.isNaN(parsedDate.getTime()) ? new Date().toISOString() : parsedDate.toISOString();

    const rawDesc = extractXmlTag(block, 'description');
    const rawContent = extractXmlTag(block, 'content:encoded');
    const creator = extractXmlTag(block, 'note:creatorName') || extractXmlTag(block, 'dc:creator') || extractXmlTag(block, 'source') || '';
    const creatorImg = extractXmlTag(block, 'note:creatorImage').trim();
    const mediaThumb = extractXmlTag(block, 'media:thumbnail').trim();
    const enclosureM = block.match(/<enclosure\b[^>]*\burl=["'](https:\/\/[^"']+)["']/i);
    const mediaContentM = block.match(/<media:content\b[^>]*\burl=["'](https:\/\/[^"']+)["']/i);
    const bookmarkCount = Number(extractXmlTag(block, 'hatena:bookmarkcount') || 0) || 0;

    let cleanTitle = title;
    if (def.type === 'gnews_local' && creator && cleanTitle.endsWith(` - ${creator}`)) {
      cleanTitle = cleanTitle.slice(0, -(` - ${creator}`.length)).trim();
    }

    const cleanDesc = stripHtmlToText(rawDesc || '')
      .replace(/続きをみる\s*$/g, '')
      .replace(/The post .*? appeared first on .*$/i, '')
      .replace(/https?:\/\/\S+/gi, '')
      .trim();
    const cleanFullMatch = stripHtmlToText(rawContent || rawDesc || '')
      .replace(/https?:\/\/\S+/gi, '')
      .trim();

    const rawThumbUrl = mediaThumb || (enclosureM ? decodeHtmlEntities(enclosureM[1]) : '') ||
      (mediaContentM ? decodeHtmlEntities(mediaContentM[1]) : '') ||
      extractFirstImgFromHtml(rawDesc) || extractFirstImgFromHtml(rawContent);
    const thumbUrl = rawThumbUrl && !BROKEN_IMG_HOST_RE.test(rawThumbUrl) ? rawThumbUrl : '';

    items.push({
      title: cleanTitle,
      link,
      createdAt,
      desc: truncateText(cleanDesc, 260),
      matchText: truncateText(`${cleanTitle} ${cleanFullMatch}`, 1600),
      creator: creator.trim(),
      creatorImg,
      thumbUrl,
      bookmarkCount
    });
  }
  return items;
}

async function fetchRegionalForumsSources() {
  const fetchOneFeed = async (def) => {
    const res = await safeFetch(def.url, {
      timeoutMs: 7500,
      headers: { Accept: def.type === 'forumosa_json' ? 'application/json' : 'application/rss+xml, application/rdf+xml, application/xml, text/xml;q=0.9, */*;q=0.8' }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    let entries = [];
    if (def.type === 'forumosa_json') {
      const data = res.json();
      const topics = (data?.topic_list?.topics || []).filter((t) => t && !t.pinned && !t.pinned_globally && !/^About the /i.test(t.title || ''));
      entries = topics.slice(0, def.limit || 8).map((t) => {
        const cleanT = String(t.title || '').replace(/:[a-z0-9_+-]+:/gi, '').replace(/\s{2,}/g, ' ').trim();
        const slug = t.slug || 'topic';
        const thumb = t.image_url && /^https:\/\//i.test(t.image_url) && !BROKEN_IMG_HOST_RE.test(t.image_url) ? t.image_url : '';
        return {
          title: cleanT,
          link: `https://tw.forumosa.com/t/${encodeURIComponent(slug)}/${t.id}`,
          createdAt: t.bumped_at || t.created_at || new Date().toISOString(),
          desc: t.excerpt ? truncateText(stripHtmlToText(t.excerpt), 220) : '',
          creator: 'Forumosa 在台外僑',
          creatorImg: '',
          thumbUrl: thumb,
          bookmarkCount: Number(t.like_count || 0),
          replyCount: Number(t.reply_count || 0)
        };
      });
    } else {
      const xml = res.text();
      entries = parseRegionalForumRss(xml, def);
    }
    const posts = [];

    for (const item of entries) {
      const combined = `${item.title} ${item.desc}`.trim();
      const fullHay = String(item.matchText || combined);
      if (NON_TRAVEL_NOISE_RE.test(combined) || NOISE_SPAM_RE.test(combined) || OUTBOUND_OR_ABROAD_RE.test(combined)) continue;
      // 阻擋日本京都「高雄（たかお）」神護寺紅葉貼文誤撞台灣高雄市
      if (def.key === 'forum_jp_note_kaohsiung' && /(京都|嵐山|神護寺|栂尾|槇尾|高尾山|紅葉の高雄)/.test(fullHay) && !/(台湾|台北|台南|小港|左營|愛河|駁二|美麗島|六合)/.test(fullHay)) {
        continue;
      }

      const matchedSpots = matchTaiwanSpots(fullHay);
      const titleDescSpots = matchTaiwanSpots(combined);
      if (def.requireTaiwanMatch && titleDescSpots.length === 0 && !FORUM_TAIWAN_CHECK_RE.test(combined)) {
        continue;
      }
      // note.com 排除純粹在日本家裡煮台灣菜的食譜貼文（除非命中台灣景點或具明顯赴台旅遊語境）
      if (def.type === 'note' && NOTE_HOME_RECIPE_ONLY_RE.test(combined) && matchedSpots.length === 0 && !/(渡台|台湾旅行|台北|九份|桃園|松山|ホテル|夜市|飛行機)/.test(combined)) {
        continue;
      }
      if (matchedSpots.length === 0 && !POSITIVE_TRAVEL_RE.test(fullHay)) {
        continue;
      }

      const lang = def.lang === 'zh' ? 'zh' : detectLanguage(combined, def.lang);
      const baseLangInfo = LANG_META[lang] || LANG_META.other;
      const langFlag = def.flag || baseLangInfo.flag;
      const langLabel = def.langLabelOverride || baseLangInfo.label;
      const isForeign = def.forceForeign ? true : baseLangInfo.isForeign;
      const region = inferRegionFromPost(matchedSpots, combined);
      const otaPlatform = detectOtaPlatformTag(`${item.title} ${item.desc} ${item.creator || ''} ${def.site || ''}`, def);

      let authorId = '';
      let authorHandle = item.creator || def.site;
      let authorName = item.creator || def.site;
      let profileUrl = item.link;
      let trackable = false;
      let trackPlatform = null;

      if (def.type === 'note') {
        const userM = item.link.match(/^https:\/\/note\.com\/([A-Za-z0-9_-]{2,40})\/n\//i);
        if (userM && userM[1]) {
          authorId = userM[1];
          authorHandle = `@${userM[1]}`;
          profileUrl = `https://note.com/${encodeURIComponent(userM[1])}`;
          trackable = true;
          trackPlatform = 'note';
        }
      }

      const displayText = item.desc && item.desc.length > 24 && !item.desc.startsWith(item.title.slice(0, 20))
        ? `${item.title}\n${item.desc}`
        : item.title;

      const images = item.thumbUrl
        ? [{ thumb: item.thumbUrl, full: item.thumbUrl, alt: truncateText(item.title, 120) }]
        : [];

      posts.push({
        id: `forum_${sha1Short(item.link || item.title)}`,
        source: 'forum',
        sourceLabel: def.sourceLabel,
        forumCountry: def.country,
        forumSite: item.creator && def.type === 'gnews_local' ? item.creator : def.site,
        ...(otaPlatform ? { otaPlatform } : {}),
        channel: def.key,
        url: item.link,
        createdAt: item.createdAt,
        lang,
        langLabel,
        langFlag,
        isForeign,
        title: item.title,
        text: truncateText(displayText, 420),
        ...(item.matchText ? { matchText: item.matchText } : {}),
        translatedText: '',
        images,
        spots: matchedSpots.map((s) => s.id),
        spotNames: matchedSpots.map((s) => s.name),
        region,
        metrics: { likes: item.bookmarkCount || 0, reposts: 0, replies: item.replyCount || 0 },
        author: {
          id: authorId,
          handle: authorHandle,
          name: authorName,
          avatar: item.creatorImg || '',
          profileUrl,
          trackable,
          trackPlatform
        }
      });
    }
    return { def, posts };
  };

  // 直接 RSS/JSON 來源全平行抓取；Google News 區域索引延遲 650ms 後採 2 筆分批溫和節流，錯開主新聞通道避免觸發 429 限流
  const directFeeds = REGIONAL_FORUM_FEEDS.filter((d) => d.type !== 'gnews_local');
  const gnewsLocalFeeds = REGIONAL_FORUM_FEEDS.filter((d) => d.type === 'gnews_local');

  const gnewsRunner = async () => {
    const out = [];
    await sleep(650);
    for (let i = 0; i < gnewsLocalFeeds.length; i += 2) {
      const batch = gnewsLocalFeeds.slice(i, i + 2);
      const settled = await Promise.allSettled(batch.map((def) => fetchOneFeed(def)));
      settled.forEach((r, idx) => out.push({ def: batch[idx], res: r }));
      if (i + 2 < gnewsLocalFeeds.length) await sleep(350);
    }
    return out;
  };

  const [directSettled, gnewsSettled] = await Promise.all([
    Promise.allSettled(directFeeds.map((def) => fetchOneFeed(def))),
    gnewsRunner()
  ]);

  const combinedResults = [
    ...directSettled.map((res, idx) => ({ def: directFeeds[idx], res })),
    ...gnewsSettled
  ];

  const allPosts = [];
  let okCount = 0;
  const errors = [];
  for (let i = 0; i < combinedResults.length; i += 1) {
    const { def, res } = combinedResults[i];
    if (res.status === 'fulfilled') {
      okCount += 1;
      allPosts.push(...res.value.posts);
    } else {
      errors.push(`${def.key}: ${res.reason?.message || '抓取失敗'}`);
    }
  }

  return {
    sourceKey: 'forum',
    ok: okCount > 0,
    partial: okCount > 0 && okCount < REGIONAL_FORUM_FEEDS.length,
    endpointsOk: okCount,
    endpointsTotal: REGIONAL_FORUM_FEEDS.length,
    error: errors.length > 0 ? errors.join('；') : null,
    posts: allPosts
  };
}

// ============================================================================
// 六、四層即時翻譯與台灣用語後處理引擎 (translateTexts)
// ============================================================================

const translateCache = new Map();
const TRANSLATE_CACHE_MAX = 3000;

const TAIWAN_TERM_RULES = [
  [/數據庫/g, '資料庫'],
  [/數據/g, '資料'],
  [/視頻/g, '影片'],
  [/短視頻/g, '短影音'],
  [/網絡/g, '網路'],
  [/互聯網/g, '網際網路'],
  [/信息/g, '資訊'],
  [/軟件/g, '軟體'],
  [/硬件/g, '硬體'],
  [/默認/g, '預設'],
  [/服務器/g, '伺服器'],
  [/內存/g, '記憶體'],
  [/算法/g, '演算法'],
  [/(?:優惠|折扣|促銷|推薦)代碼/g, '優惠碼'],
  [/使用代碼/g, '使用優惠碼'],
  [/使用程式碼(?=\s*[:：A-Za-z0-9“"「『']|即可|享|折|省|獲得|兌換|領取|$)/g, '使用優惠碼'],
  [/(程式|原始|源|開發|編寫)代碼/g, '$1程式碼'],
  [/出租車/g, '計程車'],
  [/打車/g, '叫計程車'],
  [/公交車/g, '公車'],
  [/公共汽車/g, '公車'],
  [/衛生間/g, '洗手間'],
  [/質量/g, '品質'],
  [/酒店/g, '飯店'],
  [/賓館/g, '旅館'],
  [/博客/g, '部落格'],
  [/博主/g, '部落客'],
  [/性價比/g, 'CP值'],
  [/服務員/g, '服務生'],
  [/方便麵/g, '泡麵'],
  [/冰激凌/g, '冰淇淋'],
  [/酸奶/g, '優格'],
  [/菠蘿/g, '鳳梨'],
  [/西紅柿/g, '番茄'],
  [/芝士/g, '起司'],
  [/牛油果/g, '酪梨'],
  [/漢堡包/g, '漢堡'],
  [/金槍魚/g, '鮪魚'],
  [/三文魚/g, '鮭魚'],
  [/打印/g, '列印'],
  [/屏幕/g, '螢幕'],
  [/像素/g, '畫素'],
  [/攝像頭/g, '攝影機'],
  [/短信/g, '簡訊'],
  [/手機號/g, '手機號碼'],
  [/充值/g, '儲值'],
  [/點贊/g, '按讚'],
  [/評論區/g, '留言區'],
  [/私信/g, '私訊'],
  [/景區/g, '景點'],
  [/遊客中心/g, '旅客服務中心'],
  [/步行街/g, '徒步區'],
  [/早高峰/g, '上午尖峰時段'],
  [/晚高峰/g, '傍晚尖峰時段'],
  [/買單/g, '結帳'],
  [/支持(中|英|日|韓|繁|簡|退稅|刷卡|行動支付|線上|離線|多語|系統|功能|裝置|格式|語音|翻譯|信用卡|Apple|Google|LINE)/gi, '支援$1'],
  [/項目/g, '專案'],
  [/鏈接/g, '連結'],
  [/軟飲/g, '無酒精飲料'],
  [/台灣觀光局|臺灣觀光局|台觀光局/g, '台灣觀光署'],
  [/觀光局/g, '觀光署'],
  [/中央氣象局/g, '中央氣象署'],
  [/薄皮寮|薄皮老撾/g, '剝皮寮'],
  [/西西り咖啡|西施裡咖啡館?/g, '西西里咖啡'],
  [/Pale\s+de\s+Xin\s+Hotel/gi, '君品酒店（Palais de Chine）'],
  [/阿關紅薯/g, '阿柑姨芋圓'],
  [/麗和大飯店/g, '北投麗禧溫泉酒店'],
  [/老江茶牛基/g, '老江紅茶牛奶'],
  [/三營線/g, '三鶯線'],
  [/台灣旅遊局|臺灣旅遊局|旅遊局/g, '觀光署'],
  [/工作崗位/g, '職缺'],
  [/真人秀/g, '實境節目'],
  [/推介/g, '推薦'],
  [/用積分|積分預訂|換積分|飯店積分/g, (m) => m.replace(/積分/g, '點數')],
  [/(\d+)\s*天\s*(\d+)\s*晚/g, '$1天$2夜'],
  [/(\d+)\s*晚\s*(\d+)\s*天/g, '$2天$1夜'],
  [/通過(直播|網路|線上|系統|官網|捷運)/g, '透過$1'],
  [/(日文|英文|中文|多語|國語)支持/g, '$1支援'],
  [/世界豆線大王/g, '世界豆漿大王'],
  [/安縵毒肉|阿萬阿柔/g, '阿萬鵝肉'],
  [/蔣介石紀念館|蔣介石紀念堂/g, '中正紀念堂'],
  [/青天崗/g, '擎天崗'],
  [/板橋展雅夜市|展雅夜市/g, '板橋湳雅夜市'],
  [/爆生小籠包/g, '爆漿小籠包'],
  [/台北大步道/g, '台北大縱走'],
  [/白沙家/g, '白沙岬'],
  [/魚翁島/g, '漁翁島'],
  [/米克夏|米爾克夏/g, '迷客夏'],
  [/鳳梨蛋糕/g, '鳳梨酥'],
  [/千與千尋/g, '神隱少女'],
  [/羊角麵包/g, '可頌'],
  [/誠品光譜/g, '誠品生活'],
  [/立交橋/g, '陸橋'],
  [/原始文件/g, '原始檔案'],
  [/發帖/g, '發文'],
  [/點評/g, '評價'],
  [/意大利/g, '義大利'],
  [/佳能(?=\s*[A-Za-z0-9]|相機|鏡頭)/g, 'Canon'],
  [/賓得(?=\s*[A-Za-z0-9]|相機|鏡頭)/g, 'Pentax'],
  [/攝氏度/g, '°C'],
  [/海拔\s*(\d[\d,.]*)\s*米/g, '海拔 $1 公尺'],
  [/適合徒步|徒步旅行|徒步路線|徒步步道/g, (m) => m.replace(/徒步/g, '健行')],
  [/紅燒肉蓋飯/g, '滷肉飯'],
  [/台湾/g, '台灣'],
  [/観光/g, '觀光'],
  [/牛肉麺/g, '牛肉麵'],
  [/旅游/g, '旅遊'],
  [/观光/g, '觀光'],
  [/美食节/g, '美食節'],
  [/地铁/g, '捷運'],
  [/高铁/g, '高鐵'],
  [/机场/g, '機場'],
  [/车站/g, '車站'],
  [/风景/g, '風景'],
  [/推荐/g, '推薦'],
  [/体验/g, '體驗'],
  [/传统/g, '傳統'],
  [/建筑/g, '建築'],
  [/历史/g, '歷史'],
  [/摄影/g, '攝影'],
  [/时间/g, '時間'],
  [/营业/g, '營業'],
  [/免费/g, '免費'],
  [/排队/g, '排隊'],
  [/饮料/g, '飲料'],
  [/鸡蛋/g, '雞蛋'],
  [/面条/g, '麵條'],
  [/猪肉/g, '豬肉'],
  [/海鲜/g, '海鮮'],
  [/市场/g, '市場'],
  [/公园/g, '公園'],
  [/线路/g, '路線'],
  [/地图/g, '地圖'],
  [/价格/g, '價格'],
  [/实惠/g, '實惠'],
  [/不错/g, '不錯'],
  [/喜欢/g, '喜歡'],
  [/发现/g, '發現'],
  [/评论/g, '評論'],
  [/欢迎/g, '歡迎'],
  [/关于/g, '關於'],
  [/什么/g, '什麼'],
  [/怎么/g, '怎麼'],
  [/为什么/g, '為什麼'],
  [/这里/g, '這裡'],
  [/这个/g, '這個'],
  [/还有/g, '還有'],
  [/已经/g, '已經'],
  [/现在/g, '現在'],
  [/东西/g, '東西'],
  [/问题/g, '問題'],
  [/选择/g, '選擇'],
  [/环境/g, '環境'],
  [/服务/g, '服務'],
  [/干净/g, '乾淨'],
  [/热闹/g, '熱鬧'],
  [/安静/g, '安靜'],
  [/美丽/g, '美麗'],
  [/丰富/g, '豐富'],
  [/风味/g, '風味'],
  [/新鲜/g, '新鮮'],
  [/热门/g, '熱門'],
  [/出发/g, '出發'],
  [/到达/g, '到達'],
  [/参观/g, '參觀'],
  [/游览/g, '遊覽'],
  [/购物/g, '購物'],
  [/纪念品/g, '紀念品'],
  [/伴手礼/g, '伴手禮'],
  [/富航豆沙|阜杭豆沙|富航黃豆醬|阜杭黃豆醬/g, '阜杭豆漿'],
  [/豆沙愛好者|黃豆醬愛好者/g, '豆漿愛好者'],
  [/台北的豆沙店|豆沙店/g, '豆漿店'],
  [/溫熱的豆沙|溫熱豆沙|熱豆沙|溫豆沙|溫熱的黃豆醬|溫黃豆醬|熱黃豆醬|熱豆湯|溫豆湯/g, '溫熱豆漿'],
  [/我的台灣早餐幾乎都是豆沙|早餐.*?豆沙|用黃豆醬做的/g, (m) => m.replace(/豆沙|黃豆醬/g, '豆漿')],
  [/喝豆沙|吃豆沙|鹹豆沙|甜豆沙|冰豆沙|喝熱豆湯/g, (m) => m.replace(/豆沙|豆湯/g, '豆漿')],
  [/台灣旅遊課程/g, '台灣旅遊行程路線'],
  [/台北旅遊課程/g, '台北旅遊行程路線'],
  [/台北飯店諺語/g, '台北賦樂旅居 (Hotel Proverbs)'],
  [/铁轨/g, '鐵軌'],
  [/手里/g, '手裡'],
  [/拿着/g, '拿著'],
  [/2泊3日/g, '3天2夜'],
  [/3泊4日/g, '4天3夜'],
  [/1泊2日/g, '2天1夜']
];

function normalizeToTaiwanTerms(text, contextHint = '') {
  if (!text) return '';
  let out = String(text);
  for (const [re, replacement] of TAIWAN_TERM_RULES) {
    out = out.replace(re, replacement);
  }
  const combined = `${out} ${contextHint || ''}`;
  // 僅於台灣語境下將「地鐵」轉為「捷運」，保留東京/首爾地鐵原稱
  if (/(台灣|臺灣|台北|臺北|新北|桃園|台中|臺中|高雄|捷運|MRT)/i.test(combined)) {
    out = out.replace(/地鐵/g, '捷運');
  }
  // 高雄左營龍虎塔語境下將機翻「荷花池／蓮花池」修正為「蓮池潭」
  if (/(高雄|左營|龍虎塔|kaohsiung|zuoying|lotus\s+pond)/i.test(combined)) {
    out = out.replace(/荷花池|蓮花池/g, '蓮池潭');
  }
  // 清理神經翻譯因 #tag 產生的「# 個村莊」等異常空格
  out = out.replace(/#\s+個/g, '#');
  return out.trim();
}

function isAlreadyMostlyChinese(text) {
  const clean = String(text || '').replace(/https?:\/\/\S+/gi, '').trim();
  if (!clean) return true;
  if (/[\u3041-\u3096\u30a1-\u30fa\uac00-\ud7af\u0e00-\u0e7f]/.test(clean)) return false;
  const han = (clean.match(/[\u4e00-\u9fff]/g) || []).length;
  const latin = (clean.match(/[A-Za-z]/g) || []).length;
  return han >= 4 && han >= latin;
}

async function translateBatchViaDeepL(items, deeplKey) {
  const endpoints = ['https://api-free.deepl.com/v2/translate', 'https://api.deepl.com/v2/translate'];
  let lastErr = null;
  for (const ep of endpoints) {
    try {
      const res = await safeFetch(ep, {
        method: 'POST',
        timeoutMs: 9000,
        headers: {
          Authorization: `DeepL-Auth-Key ${deeplKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify({
          text: items,
          target_lang: 'ZH-HANT'
        })
      });
      if (res.status === 403 && ep.includes('api-free')) {
        lastErr = new Error('DeepL Free 端點拒絕金鑰，嘗試正式端點');
        continue;
      }
      if (!res.ok) {
        throw new Error(`DeepL HTTP ${res.status}`);
      }
      const data = res.json();
      if (!Array.isArray(data.translations) || data.translations.length !== items.length) {
        throw new Error('DeepL 回傳筆數不符');
      }
      return data.translations.map((t) => normalizeToTaiwanTerms(t.text || ''));
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('DeepL 翻譯失敗');
}

async function translateSingleViaGoogleGtx(text, sourceLang = 'auto', targetLang = 'zh-TW') {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sourceLang)}&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(text)}`;
  const res = await safeFetch(url, {
    timeoutMs: 7000,
    headers: { Accept: 'application/json,text/plain,*/*' }
  });
  if (res.status === 429) {
    const err = new Error('Google 翻譯暫時達節流上限');
    err.rateLimited = true;
    throw err;
  }
  if (!res.ok) throw new Error(`Google Translate HTTP ${res.status}`);
  const data = res.json();
  if (!Array.isArray(data) || !Array.isArray(data[0])) {
    throw new Error('Google 翻譯回傳格式異常');
  }
  return data[0].map((seg) => (Array.isArray(seg) ? seg[0] || '' : '')).join('');
}

const BATCH_DELIM = '\n⟪FP⟫\n';
const BATCH_SPLIT_RE = /\n?\s*[⟪《<]\s*F\s*P\s*[⟫》>]\s*\n?/gi;

async function translateBatchViaGoogleGtx(items, sourceLang = 'auto', targetLang = 'zh-TW') {
  if (items.length === 1) {
    const translated = await translateSingleViaGoogleGtx(items[0], sourceLang, targetLang);
    return [normalizeToTaiwanTerms(translated, items[0])];
  }
  const joined = items.join(BATCH_DELIM);
  const rawTranslated = await translateSingleViaGoogleGtx(joined, sourceLang, targetLang);
  const parts = rawTranslated.split(BATCH_SPLIT_RE);
  if (parts.length === items.length) {
    return parts.map((p, idx) => normalizeToTaiwanTerms(p, items[idx]));
  }
  // 分隔符遭翻譯引擎變形時，自動回退逐筆翻譯防止內容錯位
  const out = [];
  for (const text of items) {
    await sleep(90);
    const single = await translateSingleViaGoogleGtx(text, sourceLang, targetLang);
    out.push(normalizeToTaiwanTerms(single, text));
  }
  return out;
}

async function translateSingleViaMyMemory(text, sourceLang = '', targetLang = 'zh-TW') {
  const detected = normalizeLangCode(sourceLang) || detectLanguage(text, 'en');
  const sl = detected === 'zh' || detected === 'other' ? 'en' : detected;
  const q = truncateText(text, 480);
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(q)}&langpair=${encodeURIComponent(`${sl}|${targetLang}`)}`;
  const res = await safeFetch(url, {
    timeoutMs: 7000,
    headers: { Accept: 'application/json' }
  });
  if (!res.ok) throw new Error(`MyMemory HTTP ${res.status}`);
  const data = res.json();
  const translated = data && data.responseData && data.responseData.translatedText ? String(data.responseData.translatedText) : '';
  if (!translated || /MYMEMORY WARNING/i.test(translated)) {
    throw new Error('MyMemory 暫時配額受限或無回傳');
  }
  return normalizeToTaiwanTerms(decodeHtmlEntities(translated), text);
}

const CORRUPTED_TRANS_RE = /(抱歉，我不知道你在說什麼|我不知道你在說什麼|我愛你.*我愛你|^我愛你[。！!？?\s]*$|我想知道\d+個|^10\s*郵遞區號|\d+條?規則逆轉|下讀|下列表|thethethe|\^oo|(?:#[^\s#]+){5,}|MYMEMORY WARNING|Berburu\s+Suvenir|Kuliner\s+Khas)/i;
const SIMPLIFIED_ONLY_RE = /[馆邮终龙宝莲夺这为与对说车区门网国华层桥铁飞饭书买卖乐产亲优会传体兴养写军农冲决净减创删剂剑剧劝办务动励劳势医单卫厂厅历压厕厦厨县参双发变叶号听启员响哑哗图团园围场坏块坚坛墙声处备头夸奋奖妇妈娱婴孙学实宠审宪宽宾寻导寿将尘尝尽岁岛岭币帅师帐带帮广庄庆应庙废库开异张弥弯弹归当录忆忧怀态总恋恶恼惊惨惯爱愿懒战户戏扩扫扬扰护报担拟拥拨择挂挡挤挥损换据搜摄摆摊敌数断无时晒晓暂术机杀杂权条来极构标栋栏树样档检楼概樱欢欧气汇汉汤沟沪泽洁洒浅测济浑浓涂涌涛涨渐渔渗湾湿滚满滤滥滨滩灯灵灾灿炉点烂烧热焕烦烫营独狮狱猎猪猫献现环电画畅疗疯盐监盘众矿码砖硕确碍离种积称税稳穷窃窍竞笔筑筛筹签简篮类粮紧红约级纪纯纳纵纷纸纹纺纽线练组细织绊绍经绑绒结绕绘给络绝统丝绣继绩绪续绳维绵综绿缓编缘缝缩缴罗罚罢习联聪肃肠肤肿胀胁胆胜胶脉脏脑脚脱脸腊腻腾舰舱艳艺节苏范茎茧荐荣药获莱萝萧萨葱蒋蓝藏藤虑虚虫虾蚁虽蚕蛮补衬装裤览觉观规视计订认讨让训议讯记讲许论讼讽设访证评识诈诉诊词译试诗诚话诞诡询该详语误请诸诺读课谁调谅谈谊谋谎谐谓谜谢谨谱贝负贡财责贤败账货质贩贪贫贬购贯贱贴贵贷贸费贺贼贿资赔赏赐赛赞赢赵赶趋跃践踊轨轩转轮软轰轻载较辅辆辈辉辑输辞边辽达迁过迈运还进远违连迟迹适选递逻遗遥邻郁郑酿释鉴针钉钓钞钟钢钥钩钮钱钻铃铅铜铭银铸铺链销锁锅锋错锦锡键镇镜长闪闭问闯闲间闷闸闹闻阁阅阔队阳阴阵阶际陆陈险随隐隶难雾静韩韵页顶顷项顺须顽顾顿颁颂预领颇颈频颗题颜额颠颤风飘餐饥饮饰饱饶饺饼饿馋马驰驱驳驴驶驻驼驾骂骄骆骇验骑骗骚骤鱼鲁鲜鲤鲸鸟鸡鸣鸦鸭鸥鹅鹊鹏鹤鹰麦齐齿龄龟]/g;

function isCorruptedOrUntranslated(candidate, orig, targetLang = 'zh-TW') {
  const cand = String(candidate || '').trim();
  if (!cand) return true;
  if (CORRUPTED_TRANS_RE.test(cand)) return true;
  if (!String(targetLang || 'zh-TW').toLowerCase().startsWith('zh')) return false;

  const stripTags = (s) => String(s || '').replace(/#\s*[^\s#]+/g, '').replace(/https?:\/\/\S+/gi, '').replace(/\s+/g, ' ').trim();
  const cBody = stripTags(cand);
  const oBody = stripTags(orig);
  if (!cBody) return true;
  if (cBody.toLowerCase() === oBody.toLowerCase() && !isAlreadyMostlyChinese(oBody)) return true;

  // 攔截非俄語原文卻出現西里爾亂碼字元（如 і오슝）
  if (!/[А-Яа-яіїєІЇЄ]/.test(oBody) && /[А-Яа-яіїєІЇЄ]/.test(cBody)) return true;

  // 攔截高密度簡體中文殘留（常見於 MyMemory 忽略 zh-TW 而回傳簡體譯文）
  const simpMatches = cBody.match(SIMPLIFIED_ONLY_RE) || [];
  if (simpMatches.length >= 3) return true;

  // 檢查是否殘留大量未翻泰文／韓文／日文假名
  const thaiCnt = (cBody.match(/[\u0e00-\u0e7f]/g) || []).length;
  if (thaiCnt >= 6) return true;
  const hangulCnt = (cBody.match(/[\uac00-\ud7af]/g) || []).length;
  if (hangulCnt >= 5) return true;
  const kanaCnt = (cBody.match(/[\u3041-\u3096\u30a1-\u30fa]/g) || []).length;
  const hanCnt = (cBody.match(/[\u4e00-\u9fff]/g) || []).length;
  if (kanaCnt >= 6 && kanaCnt > hanCnt * 0.45) return true;

  // 檢查是否仍為未譯拉丁長句（英文／印尼文／越南文／法德西文）
  const latCnt = (cBody.match(/[A-Za-zÀ-ỹ]/g) || []).length;
  if (latCnt >= 20 && hanCnt < 4) return true;
  return false;
}

function prepareTextForTranslation(raw) {
  let str = String(raw || '').trim();
  if (!str) return '';
  // 將連黏的 hashtag 牆（如 #a#b#c#d...）拆離，避免翻譯模型對長串英文標籤產生重複亂碼幻覺
  str = str.replace(/(?:#[^\s#]+){4,}/g, '').trim();
  // 移除句尾連續 >= 3 個空白分隔之 hashtag 串（避免 #village #photography 被神經模型幻覺化）
  str = str.replace(/(?:\s+#[^\s#]+){3,}\s*$/gm, '').trim();
  const lines = str.split(/\r?\n/);
  const keptLines = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) {
      keptLines.push('');
      continue;
    }
    const tokens = t.split(/\s+/);
    const tagTokens = tokens.filter((tk) => tk.startsWith('#'));
    if (tokens.length >= 3 && tagTokens.length / tokens.length >= 0.65) {
      continue;
    }
    keptLines.push(t);
  }
  const cleaned = keptLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return truncateText(cleaned || str.replace(/#/g, ' ').replace(/\s+/g, ' ').trim(), 1200);
}

async function translateTexts(rawTexts, options = {}) {
  const list = Array.isArray(rawTexts) ? rawTexts.slice(0, 60) : [String(rawTexts || '')];
  const targetLang = String(options.targetLang || 'zh-TW').trim() || 'zh-TW';
  const sourceLang = String(options.sourceLang || 'auto').trim() || 'auto';
  const deeplKey = typeof options.deeplKey === 'string' ? options.deeplKey.trim() : '';

  const results = new Array(list.length).fill('');
  const providers = new Set();
  const pending = [];

  for (let i = 0; i < list.length; i += 1) {
    const clean = prepareTextForTranslation(list[i]);
    if (!clean) {
      results[i] = '';
      continue;
    }
    const explicitForeignSource = sourceLang !== 'auto' && !sourceLang.toLowerCase().startsWith('zh');
    if (targetLang.toLowerCase().startsWith('zh') && !explicitForeignSource && isAlreadyMostlyChinese(clean)) {
      results[i] = normalizeToTaiwanTerms(clean, clean);
      providers.add('passthrough');
      continue;
    }
    const cacheKey = `${targetLang}:${sourceLang}:${sha1Short(clean, 20)}`;
    const cached = translateCache.get(cacheKey);
    if (cached && Date.now() < cached.expireAt) {
      results[i] = cached.value;
      providers.add('cache');
      continue;
    }
    pending.push({ idx: i, text: clean, cacheKey });
  }

  if (pending.length > 0) {
    // 1. 若有傳入 BYOK DeepL 金鑰，優先嘗試 L3 DeepL（絕不輸出金鑰於日誌）
    let remaining = pending;
    if (deeplKey) {
      try {
        const chunks = [];
        for (let i = 0; i < remaining.length; i += 15) {
          chunks.push(remaining.slice(i, i + 15));
        }
        const nextRemaining = [];
        for (const chunk of chunks) {
          try {
            const translatedArr = await translateBatchViaDeepL(chunk.map((c) => c.text), deeplKey);
            providers.add('deepl');
            for (let j = 0; j < chunk.length; j += 1) {
              const val = translatedArr[j] || chunk[j].text;
              results[chunk[j].idx] = val;
              runtimeConfig.setBoundedMap(
                translateCache,
                chunk[j].cacheKey,
                { value: val, expireAt: Date.now() + 24 * 3600 * 1000 },
                TRANSLATE_CACHE_MAX
              );
            }
          } catch (_) {
            nextRemaining.push(...chunk);
          }
        }
        remaining = nextRemaining;
      } catch (_) {
        // 優雅降級至 L1 / L2
      }
    }

    // 2. 分批合併送往 L1 Google Translate gtx，失敗或限流降級至 L2 MyMemory
    const batches = [];
    let currentBatch = [];
    let currentChars = 0;
    for (const item of remaining) {
      if (currentBatch.length >= 10 || (currentBatch.length > 0 && currentChars + item.text.length > 1400)) {
        batches.push(currentBatch);
        currentBatch = [];
        currentChars = 0;
      }
      currentBatch.push(item);
      currentChars += item.text.length + BATCH_DELIM.length;
    }
    if (currentBatch.length > 0) batches.push(currentBatch);

    let gtxRateLimited = false;
    for (let b = 0; b < batches.length; b += 1) {
      const batch = batches[b];
      if (b > 0) await sleep(130);
      let handled = false;

      if (!gtxRateLimited) {
        try {
          const translatedArr = await translateBatchViaGoogleGtx(
            batch.map((x) => x.text),
            sourceLang,
            targetLang
          );
          providers.add('google-gtx');
          for (let j = 0; j < batch.length; j += 1) {
            let val = translatedArr[j] || '';
            const origClean = batch[j].text;
            if (!val || isCorruptedOrUntranslated(val, origClean, targetLang)) {
              // 混合語系、神經幻覺或未譯外文：單筆指定明確語系重試一次，仍異常再降級 MyMemory，絕不寫入壞譯文
              const det = sourceLang !== 'auto' ? normalizeLangCode(sourceLang) : detectLanguage(origClean, 'en');
              const retrySl = det && det !== 'zh' && det !== 'other' ? det : 'en';
              try {
                await sleep(80);
                const single = await translateSingleViaGoogleGtx(origClean, retrySl, targetLang);
                val = normalizeToTaiwanTerms(single, origClean);
              } catch (_) {
                val = '';
              }
              if (isCorruptedOrUntranslated(val, origClean, targetLang)) {
                try {
                  const mm = await translateSingleViaMyMemory(origClean, retrySl, targetLang);
                  if (!isCorruptedOrUntranslated(mm, origClean, targetLang)) {
                    val = mm;
                    providers.add('mymemory');
                  } else {
                    val = '';
                  }
                } catch (_) {
                  val = '';
                }
              }
            }
            if (isCorruptedOrUntranslated(val, origClean, targetLang)) val = '';

            results[batch[j].idx] = val;
            if (val) {
              runtimeConfig.setBoundedMap(
                translateCache,
                batch[j].cacheKey,
                { value: val, expireAt: Date.now() + 24 * 3600 * 1000 },
                TRANSLATE_CACHE_MAX
              );
            }
          }
          handled = true;
        } catch (err) {
          if (err && err.rateLimited) gtxRateLimited = true;
        }
      }

      if (!handled) {
        for (const item of batch) {
          try {
            const val = await translateSingleViaMyMemory(item.text, sourceLang, targetLang);
            providers.add('mymemory');
            results[item.idx] = val;
            runtimeConfig.setBoundedMap(
              translateCache,
              item.cacheKey,
              { value: val, expireAt: Date.now() + 12 * 3600 * 1000 },
              TRANSLATE_CACHE_MAX
            );
          } catch (_) {
            results[item.idx] = '';
          }
          await sleep(80);
        }
      }
    }
  }

  return {
    success: true,
    targetLang,
    providers: Array.from(providers),
    translations: results
  };
}

// ============================================================================
// 七、多源彙整主引擎 (buildForeignPulseFeed)
// ============================================================================

const feedState = {
  cache: null,
  expireAt: 0,
  inFlight: null
};

function loadSnapshotFromDiskSafe() {
  try {
    if (!fs.existsSync(runtimeConfig.snapshotFilePath)) return null;
    const raw = fs.readFileSync(runtimeConfig.snapshotFilePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.posts)) return parsed;
  } catch (_) {}
  return null;
}

function deduplicatePosts(rawPosts, nowMs) {
  const scored = rawPosts
    .map((p) => ({ post: p, score: scorePostRelevance(p, nowMs) }))
    .filter((x) => x.score > -100)
    .sort((a, b) => b.score - a.score);

  const byUrl = new Set();
  const byFingerprint = new Set();
  const byCrossSourceFp = new Set();
  const authorCounts = new Map();
  const flickrAuthorDay = new Set();
  const unique = [];

  for (const { post, score } of scored) {
    const normUrl = String(post.url || '').trim().toLowerCase().replace(/[?#].*$/, '');
    const fpText = String(post.title || post.text || '')
      .toLowerCase()
      .replace(/https?:\/\/\S+/g, '')
      .replace(/#[^\s#]+/g, '')
      .replace(/[^\p{L}\p{N}]+/gu, '')
      .slice(0, 64);

    if (normUrl && byUrl.has(normUrl)) continue;
    if (fpText.length >= 16 && byFingerprint.has(`${post.source}:${fpText}`)) continue;
    if (fpText.length >= 22 && byCrossSourceFp.has(fpText)) continue;

    // 防止單一作者洗版（如同一攝影師連拍 7 張機場照或同帳號刷屏 16 則）
    const authorIdKey = String(post.author?.id || post.author?.handle || post.author?.name || '').trim().toLowerCase();
    const isNamedIndividual = authorIdKey &&
      !/(forumosa|google news|reddit|韓網|泰網|越網|香港旅遊|新加坡旅台|印尼旅台|匿名)/i.test(authorIdKey);
    if (isNamedIndividual) {
      const aKey = `${post.source}:${authorIdKey}`;
      const curAuthorCnt = authorCounts.get(aKey) || 0;
      const authorCap = post.source === 'flickr' ? 2 : 3;
      if (curAuthorCnt >= authorCap) continue;

      if (post.source === 'flickr') {
        const dayKey = `${aKey}:${String(post.createdAt || '').slice(0, 10)}`;
        if (flickrAuthorDay.has(dayKey)) continue;
        flickrAuthorDay.add(dayKey);
      }
      authorCounts.set(aKey, curAuthorCnt + 1);
    }

    if (normUrl) byUrl.add(normUrl);
    if (fpText.length >= 16) byFingerprint.add(`${post.source}:${fpText}`);
    if (fpText.length >= 22) byCrossSourceFp.add(fpText);
    unique.push({ ...post, relevanceScore: score });
  }
  return unique;
}

function computeSpotsAndCorridors(posts, nowMs) {
  const spotStats = new Map();
  for (const spot of TAIWAN_SPOTS) {
    spotStats.set(spot.id, {
      postCount: 0,
      foreignPostCount: 0,
      photoCount: 0,
      recent72hCount: 0,
      langCounts: {},
      samplePhoto: '',
      recentPostIds: []
    });
  }

  const pairObserved = new Map();
  const authorSpotMap = new Map();

  for (const post of posts) {
    const ts = new Date(post.createdAt || 0).getTime();
    const within72h = Number.isFinite(ts) && nowMs - ts <= 72 * 3600 * 1000;
    const postSpots = Array.isArray(post.spots) ? post.spots : [];
    const postImgs = Array.isArray(post.images) ? post.images : [];

    for (const sid of postSpots) {
      const st = spotStats.get(sid);
      if (!st) continue;
      st.postCount += 1;
      if (post.isForeign) st.foreignPostCount += 1;
      if (within72h) st.recent72hCount += 1;
      st.photoCount += postImgs.length;
      st.langCounts[post.lang] = (st.langCounts[post.lang] || 0) + 1;
      if (!st.samplePhoto && postImgs.length > 0) {
        st.samplePhoto = postImgs[0].thumb || postImgs[0].full || '';
      }
      if (st.recentPostIds.length < 6) st.recentPostIds.push(post.id);
    }

    // 單篇貼文共現多個景點
    if (postSpots.length >= 2) {
      for (let i = 0; i < postSpots.length; i += 1) {
        for (let j = i + 1; j < postSpots.length; j += 1) {
          const pairKey = [postSpots[i], postSpots[j]].sort().join('|');
          pairObserved.set(pairKey, (pairObserved.get(pairKey) || 0) + 1);
        }
      }
    }

    // 同作者跨貼文移動軌跡
    if (post.author && post.author.trackable && post.author.id && postSpots.length > 0) {
      const aKey = `${post.author.trackPlatform}:${post.author.id}`;
      let sSet = authorSpotMap.get(aKey);
      if (!sSet) {
        sSet = new Set();
        authorSpotMap.set(aKey, sSet);
      }
      for (const sid of postSpots) sSet.add(sid);
    }
  }

  for (const sSet of authorSpotMap.values()) {
    const arr = Array.from(sSet);
    if (arr.length >= 2) {
      for (let i = 0; i < arr.length; i += 1) {
        for (let j = i + 1; j < arr.length; j += 1) {
          const pairKey = [arr[i], arr[j]].sort().join('|');
          pairObserved.set(pairKey, (pairObserved.get(pairKey) || 0) + 1);
        }
      }
    }
  }

  let maxRawHeat = 1;
  const rawHeatBySpot = new Map();
  for (const spot of TAIWAN_SPOTS) {
    const st = spotStats.get(spot.id);
    const raw = st.postCount * 3.2 + st.foreignPostCount * 2.2 + st.photoCount * 1.8 + st.recent72hCount * 1.5;
    rawHeatBySpot.set(spot.id, raw);
    if (raw > maxRawHeat) maxRawHeat = raw;
  }

  const enrichedSpots = TAIWAN_SPOTS.map((spot) => {
    const st = spotStats.get(spot.id);
    const raw = rawHeatBySpot.get(spot.id) || 0;
    const heatScore = raw <= 0 ? 0 : Math.min(100, Math.max(8, Math.round((Math.log1p(raw) / Math.log1p(maxRawHeat)) * 100)));

    let crowdLevel = 'low';
    let crowdLabel = '靜謐';
    if (heatScore >= 72 || st.postCount >= 8) {
      crowdLevel = 'high';
      crowdLabel = '極熱';
    } else if (heatScore >= 42 || st.postCount >= 3) {
      crowdLevel = 'medium';
      crowdLabel = '熱門';
    } else if (st.postCount >= 1) {
      crowdLevel = 'active';
      crowdLabel = '活躍';
    }

    const topLangs = Object.entries(st.langCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([code, count]) => ({
        code,
        label: (LANG_META[code] || LANG_META.other).label,
        flag: (LANG_META[code] || LANG_META.other).flag,
        count
      }));

    return {
      ...spot,
      postCount: st.postCount,
      foreignPostCount: st.foreignPostCount,
      photoCount: st.photoCount,
      heatScore,
      crowdLevel,
      crowdLabel,
      crowdBasis: '依多源公開外籍社群近期提及次數與實拍照片量估算，非現地人流感測器數值',
      topLangs,
      samplePhoto: st.samplePhoto,
      recentPostIds: st.recentPostIds
    };
  });

  const spotHeatMap = new Map(enrichedSpots.map((s) => [s.id, s]));

  // 組合島內移動走廊：先列實測高共現邊，再結合經典熱門多站動線
  const corridorMap = new Map();
  for (const [pairKey, count] of pairObserved.entries()) {
    const [aId, bId] = pairKey.split('|');
    const a = spotHeatMap.get(aId);
    const b = spotHeatMap.get(bId);
    if (!a || !b) continue;
    corridorMap.set(pairKey, {
      fromId: a.id,
      fromName: a.name,
      fromLat: a.lat,
      fromLon: a.lon,
      toId: b.id,
      toName: b.name,
      toLat: b.lat,
      toLon: b.lon,
      label: `${a.name} ⇄ ${b.name}`,
      observedCount: count,
      heatIndex: Math.min(100, count * 22 + Math.round(((a.heatScore + b.heatScore) / 2) * 0.45)),
      basis: 'observed',
      basisLabel: `實測 ${count} 組貼文/作者共現`
    });
  }

  for (const c of CLASSIC_CORRIDORS) {
    const pairKey = [c.from, c.to].sort().join('|');
    const a = spotHeatMap.get(c.from);
    const b = spotHeatMap.get(c.to);
    if (!a || !b) continue;
    if (corridorMap.has(pairKey)) continue;
    const avgHeat = Math.round((a.heatScore + b.heatScore) / 2);
    if (avgHeat <= 0 && a.postCount + b.postCount === 0) continue;
    corridorMap.set(pairKey, {
      fromId: a.id,
      fromName: a.name,
      fromLat: a.lat,
      fromLon: a.lon,
      toId: b.id,
      toName: b.name,
      toLat: b.lat,
      toLon: b.lon,
      label: c.label,
      observedCount: 0,
      heatIndex: Math.max(12, Math.round(avgHeat * 0.85)),
      basis: 'composite',
      basisLabel: '依本波起訖景點活躍度與經典訪台動線推算'
    });
  }

  const flowCorridors = Array.from(corridorMap.values())
    .sort((a, b) => (b.observedCount - a.observedCount) || (b.heatIndex - a.heatIndex))
    .slice(0, 14);

  return { enrichedSpots, flowCorridors };
}

async function buildForeignPulseFeed(options = {}) {
  const {
    maxPosts = 160,
    preTranslateLimit = 0,
    existingSnapshot = null,
    mode = 'live',
    includeIntel = true
  } = options;

  const nowMs = Date.now();
  const fallbackSnapshot = existingSnapshot || feedState.cache || loadSnapshotFromDiskSafe();

  // 同步平行預熱外部即時情報（航班雷達 / 台北天氣 / Google Suggest / 維基五語瀏覽量），不阻塞社群抓取
  const intelWarmPromise = includeIntel
    ? foreignPulseIntel.warmIntelUpstreams({
        translateTexts,
        isDisallowedRedirectHost: isHostBlocked
      }).catch(() => {})
    : Promise.resolve();

  const [bskyRes, mstdnRes, flickrRes, newsPairRes, ytRes, forumRes] = await Promise.allSettled([
    fetchBlueskySources(),
    fetchMastodonSources(),
    fetchFlickrSources(),
    fetchGoogleNewsAndRedditSources(),
    fetchYouTubeSources(),
    fetchRegionalForumsSources()
  ]);

  const gnewsExpectedTotal = GNEWS_FEEDS.filter((f) => f.sourceType === 'gnews').length;
  const sourceReports = [];
  if (bskyRes.status === 'fulfilled') {
    sourceReports.push(bskyRes.value);
  } else {
    sourceReports.push({ sourceKey: 'bluesky', ok: false, endpointsOk: 0, endpointsTotal: BLUESKY_FEEDS.length, error: bskyRes.reason?.message || '抓取失敗', posts: [] });
  }

  if (mstdnRes.status === 'fulfilled') {
    sourceReports.push(mstdnRes.value);
  } else {
    sourceReports.push({ sourceKey: 'mastodon', ok: false, endpointsOk: 0, endpointsTotal: MASTODON_FEEDS.length, error: mstdnRes.reason?.message || '抓取失敗', posts: [] });
  }

  if (flickrRes.status === 'fulfilled') {
    sourceReports.push(flickrRes.value);
  } else {
    sourceReports.push({ sourceKey: 'flickr', ok: false, endpointsOk: 0, endpointsTotal: FLICKR_FEEDS.length, error: flickrRes.reason?.message || '抓取失敗', posts: [] });
  }

  if (newsPairRes.status === 'fulfilled' && Array.isArray(newsPairRes.value)) {
    sourceReports.push(...newsPairRes.value);
  } else {
    sourceReports.push({ sourceKey: 'gnews', ok: false, endpointsOk: 0, endpointsTotal: gnewsExpectedTotal, error: newsPairRes.reason?.message || '抓取失敗', posts: [] });
    sourceReports.push({ sourceKey: 'reddit_index', ok: false, endpointsOk: 0, endpointsTotal: 1, error: newsPairRes.reason?.message || '抓取失敗', posts: [] });
  }

  if (ytRes.status === 'fulfilled') {
    sourceReports.push(ytRes.value);
  } else {
    sourceReports.push({ sourceKey: 'youtube', ok: false, endpointsOk: 0, endpointsTotal: YOUTUBE_CHANNELS.length, error: ytRes.reason?.message || '抓取失敗', posts: [] });
  }

  if (forumRes.status === 'fulfilled') {
    sourceReports.push(forumRes.value);
  } else {
    sourceReports.push({ sourceKey: 'forum', ok: false, endpointsOk: 0, endpointsTotal: REGIONAL_FORUM_FEEDS.length, error: forumRes.reason?.message || '抓取失敗', posts: [] });
  }

  const sources = {};
  const mergedRawPosts = [];
  let anyLiveSuccess = false;

  for (const rep of sourceReports) {
    let retainedFromCache = 0;
    if (rep.ok) {
      anyLiveSuccess = true;
      mergedRawPosts.push(...rep.posts);
    } else if (fallbackSnapshot && Array.isArray(fallbackSnapshot.posts)) {
      // 單一上游失敗時優雅降級保留舊快取近 72 小時內該來源貼文，並於 sources 誠實標示 ok: false
      const retained = fallbackSnapshot.posts.filter((p) => {
        if (p.source !== rep.sourceKey) return false;
        const ts = new Date(p.createdAt || 0).getTime();
        return !Number.isFinite(ts) || nowMs - ts <= 72 * 3600 * 1000;
      });
      retainedFromCache = retained.length;
      mergedRawPosts.push(...retained);
    }

    sources[rep.sourceKey] = {
      ok: Boolean(rep.ok),
      partial: Boolean(rep.partial),
      count: rep.ok ? rep.posts.length : retainedFromCache,
      endpointsOk: rep.endpointsOk || 0,
      endpointsTotal: rep.endpointsTotal || 0,
      retainedFromCache,
      error: rep.error || null
    };
  }

  // 防呆修正異常超前時間戳，並自動標註五大主題分類 (scenic / food / stay / transit / general)
  const normalizedRawPosts = mergedRawPosts.map((p) => {
    const rawTs = Date.parse(p.createdAt || '');
    const safeCreatedAt = Number.isFinite(rawTs) && rawTs > 0
      ? new Date(Math.min(rawTs, nowMs)).toISOString()
      : new Date(nowMs - 3600 * 1000).toISOString();
    return {
      ...p,
      createdAt: safeCreatedAt,
      category: classifyPostCategory(p)
    };
  });

  // 過濾非外籍／本地純國旅中文貼文，確保動態牆 100% 聚焦國際旅人、港澳客與 OTA 住宿評測
  const foreignOnlyRaw = normalizedRawPosts.filter((p) => p && p.isForeign);
  const deduped = deduplicatePosts(foreignOnlyRaw.length >= 20 ? foreignOnlyRaw : normalizedRawPosts, nowMs);

  // 多語系 × 多平台 × 各國論壇 × 住宿訂房網 × 在台外僑社群 × 多主題均衡精選
  const perSourceCaps = { bluesky: 34, mastodon: 34, forum: 80, flickr: 20, youtube: 16, gnews: 20, reddit_index: 10 };
  const perSourceTaken = {};
  const selectedPosts = [];
  const selectedIds = new Set();

  const trySelect = (post) => {
    if (!post || selectedIds.has(post.id) || selectedPosts.length >= maxPosts) return false;
    const cap = perSourceCaps[post.source] || 36;
    const cur = perSourceTaken[post.source] || 0;
    if (cur >= cap) return false;
    perSourceTaken[post.source] = cur + 1;
    selectedIds.add(post.id);
    selectedPosts.push(post);
    return true;
  };

  // Pass 0.8：先保障住宿訂房實評網、在台外僑社群與 10 大國別旅遊論壇（OTA/在台外僑/日/港/韓/泰/越/新馬/印菲/北美/歐澳）各有新鮮實測貼文
  const forumCountryQuotas = [
    { cc: 'OTA_STAY', quota: 12 },
    { cc: 'TW_EXPAT', quota: 8 },
    { cc: 'JP', quota: 14 },
    { cc: 'HK', quota: 8 },
    { cc: 'KR', quota: 6 },
    { cc: 'TH', quota: 4 },
    { cc: 'VN', quota: 4 },
    { cc: 'SGMY', quota: 6 },
    { cc: 'IDPH', quota: 5 },
    { cc: 'US', quota: 6 },
    { cc: 'EU_AU', quota: 6 }
  ];
  for (const { cc, quota } of forumCountryQuotas) {
    let taken = 0;
    for (const post of deduped) {
      if (taken >= quota) break;
      if (post.source !== 'forum' || post.forumCountry !== cc) continue;
      if (trySelect(post)) taken += 1;
    }
  }

  // Pass 0.9：保障 YouTube 旅台實拍與 Reddit 旅台討論各有代表貼文
  const reservedPlatformQuotas = [
    { src: 'youtube', quota: 8 },
    { src: 'reddit_index', quota: 4 }
  ];
  for (const { src, quota } of reservedPlatformQuotas) {
    let taken = selectedPosts.filter((p) => p.source === src).length;
    for (const post of deduped) {
      if (taken >= quota) break;
      if (post.source !== src) continue;
      if (trySelect(post)) taken += 1;
    }
  }

  // Pass 1：優先保障非英語外語客源（日/韓/泰/越/印/法/德/西）各至多 8 則高分旅遊動態
  const reservedLangs = ['ja', 'ko', 'th', 'vi', 'id', 'fr', 'de', 'es'];
  const langTaken = {};
  for (const langCode of reservedLangs) {
    for (const post of deduped) {
      if (post.lang !== langCode) continue;
      if ((langTaken[langCode] || 0) >= 8) break;
      if (trySelect(post)) {
        langTaken[langCode] = (langTaken[langCode] || 0) + 1;
      }
    }
  }

  // Pass 1.5：保障美食 (food)、住宿 (stay)、交通 (transit) 三大主題皆有充足精選
  const reservedCategories = [
    { cat: 'stay', quota: 26 },
    { cat: 'food', quota: 24 },
    { cat: 'transit', quota: 12 }
  ];
  for (const { cat, quota } of reservedCategories) {
    let taken = selectedPosts.filter((p) => p.category === cat).length;
    for (const post of deduped) {
      if (taken >= quota) break;
      if (post.category !== cat) continue;
      if (trySelect(post)) taken += 1;
    }
  }

  // Pass 2：依原綜合相關性排序填滿剩餘名額
  for (const post of deduped) {
    if (selectedPosts.length >= maxPosts) break;
    trySelect(post);
  }

  // 預設排序改為嚴格最新優先：依 createdAt 由新到舊排序（同秒再比相關性分數）
  selectedPosts.sort((a, b) => {
    const ta = Date.parse(a.createdAt || '') || 0;
    const tb = Date.parse(b.createdAt || '') || 0;
    if (tb !== ta) return tb - ta;
    return (b.relevanceScore || 0) - (a.relevanceScore || 0);
  });

  // 若快照既有翻譯可沿用先沿用（以 URL＋原文雜湊雙重驗證，徹底杜絕舊版錯譯或標題變更之殭屍譯文遺傳）
  const prevTransByKey = new Map();
  if (fallbackSnapshot && Array.isArray(fallbackSnapshot.posts)) {
    for (const oldPost of fallbackSnapshot.posts) {
      if (oldPost && oldPost.url && oldPost.translatedText && oldPost.lang !== 'zh') {
        const t = String(oldPost.translatedText);
        const orig = String(oldPost.text || oldPost.title || '');
        if (orig && !isCorruptedOrUntranslated(t, orig, 'zh-TW')) {
          prevTransByKey.set(`${oldPost.url}::${sha1Short(orig, 8)}`, t);
        }
      }
    }
  }
  for (const p of selectedPosts) {
    const orig = String(p.text || p.title || '');
    // 原文即中文（如港澳旅人／易遊網／Agoda 中文榜單）僅套用台灣用語轉換，嚴禁誤送英翻中！
    if (p.lang === 'zh') {
      p.translatedText = normalizeToTaiwanTerms(orig, orig);
      continue;
    }
    const key = p.url ? `${p.url}::${sha1Short(orig, 8)}` : '';
    if (!p.translatedText && key && prevTransByKey.has(key)) {
      const candidate = normalizeToTaiwanTerms(prevTransByKey.get(key), orig);
      if (!isCorruptedOrUntranslated(candidate, orig, 'zh-TW')) {
        p.translatedText = candidate;
      }
    }
  }

  // 預先按語系分組批次翻譯前 N 則外語貼文（嚴格排除 lang==='zh'，徹底根治繁中被誤當英文翻壞）
  if (preTranslateLimit > 0) {
    const needTranslate = selectedPosts
      .filter((p) => p.isForeign && p.lang !== 'zh' && !p.translatedText && (p.text || p.title))
      .slice(0, preTranslateLimit);

    if (needTranslate.length > 0) {
      const groupsByLang = new Map();
      for (const p of needTranslate) {
        const sl = p.lang && p.lang !== 'zh' && p.lang !== 'other' ? p.lang : 'en';
        if (!groupsByLang.has(sl)) groupsByLang.set(sl, []);
        groupsByLang.get(sl).push(p);
      }

      for (const [sl, groupPosts] of groupsByLang.entries()) {
        try {
          const transRes = await translateTexts(
            groupPosts.map((p) => truncateText(p.text || p.title, 420)),
            { sourceLang: sl, targetLang: 'zh-TW' }
          );
          for (let i = 0; i < groupPosts.length; i += 1) {
            const trVal = transRes.translations[i];
            if (trVal && !isCorruptedOrUntranslated(trVal, groupPosts[i].text || groupPosts[i].title || '', 'zh-TW')) {
              groupPosts[i].translatedText = trVal;
            }
          }
        } catch (_) {
          // 單一語系預翻譯失敗不中斷主流程，前端仍可按需即時翻譯
        }
      }
    }
  }

  // 語系與五大主題分佈統計
  const langCounts = {};
  const categoryCounts = { scenic: 0, food: 0, stay: 0, transit: 0, general: 0 };
  let foreignCount = 0;
  let photoPostCount = 0;
  let trackableAuthorCount = 0;
  const uniqueAuthors = new Set();

  for (const p of selectedPosts) {
    langCounts[p.lang] = (langCounts[p.lang] || 0) + 1;
    const catKey = categoryCounts[p.category] !== undefined ? p.category : 'general';
    categoryCounts[catKey] += 1;
    if (p.isForeign) foreignCount += 1;
    if (Array.isArray(p.images) && p.images.length > 0) photoPostCount += 1;
    if (p.author && p.author.trackable) {
      const aKey = `${p.author.trackPlatform}:${p.author.id || p.author.handle}`;
      if (!uniqueAuthors.has(aKey)) {
        uniqueAuthors.add(aKey);
        trackableAuthorCount += 1;
      }
    }
  }

  const totalPosts = selectedPosts.length;
  const langBreakdown = Object.entries(langCounts)
    .sort((a, b) => b[1] - a[1])
    .map(([code, count]) => {
      const meta = LANG_META[code] || LANG_META.other;
      return {
        code,
        label: meta.label,
        flag: meta.flag,
        isForeign: meta.isForeign,
        count,
        pct: totalPosts > 0 ? Math.round((count / totalPosts) * 1000) / 10 : 0
      };
    });

  const { enrichedSpots, flowCorridors } = computeSpotsAndCorridors(selectedPosts, nowMs);
  enrichedSpots.sort((a, b) => (b.heatScore - a.heatScore) || (b.postCount - a.postCount));
  const activeSpotCount = enrichedSpots.filter((s) => s.postCount > 0).length;

  // 整合即時情報（航班波段 / 台北天氣 / 搜尋趨勢 / 北部車站分時國別 / 住宿與飲食），單項超時絕不阻斷主動態
  let intel = null;
  if (includeIntel) {
    const intelWaitMs = mode === 'static-snapshot' ? 25000 : 12000;
    try {
      await withTimeout(intelWarmPromise, intelWaitMs, null);
      intel = await withTimeout(
        foreignPulseIntel.buildForeignPulseIntel({
          posts: selectedPosts,
          spots: enrichedSpots,
          translateTexts,
          isDisallowedRedirectHost: isHostBlocked,
          setBoundedMap: runtimeConfig.setBoundedMap
        }),
        intelWaitMs,
        null
      );
    } catch (_) {
      intel = null;
    }
    if (!intel && fallbackSnapshot && fallbackSnapshot.intel) {
      intel = fallbackSnapshot.intel;
    }
  }

  const generatedAt = new Date(nowMs).toISOString();
  const payload = {
    success: anyLiveSuccess || totalPosts > 0,
    anyLiveSuccess,
    generatedAt,
    taiwanTime: getTaiwanTimeString(nowMs),
    mode: anyLiveSuccess ? mode : 'degraded-cache',
    sources,
    summary: {
      totalPosts,
      foreignPosts: foreignCount,
      foreignRatioPct: totalPosts > 0 ? Math.round((foreignCount / totalPosts) * 1000) / 10 : 0,
      photoPosts: photoPostCount,
      trackableAuthors: trackableAuthorCount,
      totalSpots: enrichedSpots.length,
      activeSpots: activeSpotCount,
      activeLanguages: langBreakdown.filter((l) => l.isForeign).length,
      categoryCounts
    },
    langBreakdown,
    inboundBenchmark: INBOUND_BENCHMARK,
    regionalForums: REGIONAL_FORUM_DIRECTORY,
    spots: enrichedSpots,
    flowCorridors,
    posts: selectedPosts,
    ...(intel ? { intel } : {})
  };

  if (anyLiveSuccess) {
    feedState.cache = payload;
    feedState.expireAt = nowMs + 8 * 60 * 1000;
  }

  return payload;
}

// ============================================================================
// 八、作者「整個世界動向 (World Footprint)」推論引擎
// ============================================================================

const authorFootprintCache = new Map();
const authorFootprintInFlight = new Map();

function isValidMastodonInstanceHost(host) {
  const h = String(host || '').trim().toLowerCase();
  if (!h || h.length > 120) return false;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(h)) {
    return false;
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) return false;
  if (isHostBlocked(h)) return false;
  return true;
}

function extractWorldLocationsFromPost(post) {
  const textRaw = `${post.title || ''} ${post.text || ''} ${(post.tags || []).join(' ')}`.trim();
  if (!textRaw || NOISE_SPAM_RE.test(textRaw)) return [];
  const textLower = textRaw.toLowerCase();

  const hasPhoto = Array.isArray(post.images) && post.images.length > 0;
  const hasTravelCue = TRAVEL_CONTEXT_RE.test(textRaw);
  const isHeavyPolitics = POLITICS_HEAVY_RE.test(textRaw);

  const hits = [];
  const matchedCountriesFromSpecific = new Set();
  const seenIds = new Set();

  // Layer 1 (台灣景點與縣市)
  for (const m of COMPILED_L1) {
    const r = matchCompiledEntry(m, textRaw, textLower);
    if (!r.matched || seenIds.has(m.entry.id)) continue;
    let score = 2;
    if (hasPhoto) score += 3;
    if (hasTravelCue) score += 3;
    if (r.via === 'airport') score += 2;
    if (m.entry.spotId) score += 1;
    if (isHeavyPolitics && !hasPhoto && !hasTravelCue) score -= 4;
    if (score >= 2) {
      seenIds.add(m.entry.id);
      matchedCountriesFromSpecific.add('TW');
      hits.push({ entry: m.entry, score, via: r.via });
    }
  }

  // Layer 2 (全球 175+ 核心城市與機場)
  for (const m of COMPILED_L2) {
    const r = matchCompiledEntry(m, textRaw, textLower);
    if (!r.matched || seenIds.has(m.entry.id)) continue;
    let score = 2;
    if (hasPhoto) score += 3;
    if (hasTravelCue) score += 3;
    if (r.via === 'airport') score += 2;
    if (isHeavyPolitics && !hasPhoto && !hasTravelCue) score -= 4;
    if (score >= 2) {
      seenIds.add(m.entry.id);
      matchedCountriesFromSpecific.add(m.entry.countryCode);
      hits.push({ entry: m.entry, score, via: r.via });
    }
  }

  // Layer 3 (80+ 國家與國旗 Emoji；若已命中該國具體城市/景點則不重複列入國家粗粒度點)
  for (const m of COMPILED_L3) {
    if (matchedCountriesFromSpecific.has(m.entry.countryCode)) continue;
    const hasFlag = m.entry.flag && textRaw.includes(m.entry.flag);
    const r = hasFlag ? { matched: true, via: 'flag' } : matchCompiledEntry(m, textRaw, textLower);
    if (!r.matched || seenIds.has(m.entry.id)) continue;
    let score = hasFlag ? 3 : 1;
    if (hasPhoto) score += 3;
    if (hasTravelCue) score += 3;
    if (isHeavyPolitics && !hasPhoto && !hasTravelCue) score -= 4;
    if (score >= 3) {
      seenIds.add(m.entry.id);
      hits.push({ entry: m.entry, score, via: r.via });
    }
  }

  hits.sort((a, b) => (a.entry.layer - b.entry.layer) || (b.score - a.score));
  return hits.slice(0, 3);
}

async function fetchBlueskyAuthorHistory(actor) {
  const cleanActor = String(actor || '').trim();
  if (!cleanActor) throw new Error('缺少 Bluesky 作者帳號或 DID');

  const profileUrl = `https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(cleanActor)}`;
  const feedUrl = `https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(cleanActor)}&limit=80&filter=posts_no_replies`;

  const [profileRes, feedRes] = await Promise.allSettled([
    safeFetch(profileUrl, { timeoutMs: 7000, headers: { Accept: 'application/json' } }),
    safeFetch(feedUrl, { timeoutMs: 8500, headers: { Accept: 'application/json' } })
  ]);

  if (feedRes.status !== 'fulfilled' || !feedRes.value.ok) {
    throw new Error(`無法取得 Bluesky 作者動態 (${feedRes.status === 'fulfilled' ? `HTTP ${feedRes.value.status}` : feedRes.reason?.message || '逾時'})`);
  }

  let profile = null;
  if (profileRes.status === 'fulfilled' && profileRes.value.ok) {
    try { profile = profileRes.value.json(); } catch (_) {}
  }

  const feedData = feedRes.value.json();
  const rawItems = Array.isArray(feedData.feed) ? feedData.feed : [];
  const posts = [];

  for (const item of rawItems) {
    // 排除他人轉推貼文，只分析作者本人發布以提升足跡準確率
    if (item && item.reason && item.reason.$type === 'app.bsky.feed.defs#reasonRepost') continue;
    const p = item && item.post;
    if (!p || !p.record) continue;
    const text = String(p.record.text || '').trim();
    const images = extractBlueskyImages(p.embed);
    if (!text && images.length === 0) continue;
    const handle = String(p.author?.handle || profile?.handle || cleanActor);

    posts.push({
      id: `bsky_${sha1Short(p.uri || p.cid)}`,
      url: buildBlueskyWebUrl(p.uri, handle),
      createdAt: p.record.createdAt || p.indexedAt || new Date().toISOString(),
      text,
      images,
      tags: [],
      lang: detectLanguage(text, Array.isArray(p.record.langs) ? p.record.langs[0] : '')
    });
  }

  const firstAuthor = rawItems[0]?.post?.author || {};
  const resolvedHandle = String(profile?.handle || firstAuthor.handle || cleanActor);
  const resolvedDid = String(profile?.did || firstAuthor.did || '');

  return {
    author: {
      id: resolvedDid || resolvedHandle,
      did: resolvedDid,
      handle: resolvedHandle,
      name: String(profile?.displayName || firstAuthor.displayName || resolvedHandle),
      bio: truncateText(profile?.description || '', 260),
      avatar: String(profile?.avatar || firstAuthor.avatar || ''),
      followersCount: Number(profile?.followersCount || 0),
      postsCount: Number(profile?.postsCount || posts.length),
      profileUrl: `https://bsky.app/profile/${encodeURIComponent(resolvedHandle)}`
    },
    posts
  };
}

async function fetchMastodonAuthorHistory(instance, accountId, handle) {
  const host = String(instance || '').trim().toLowerCase();
  if (!isValidMastodonInstanceHost(host)) {
    throw new Error('無效或受限的 Mastodon 伺服器網域');
  }

  let resolvedId = String(accountId || '').trim();
  let acctProfile = null;

  // 若未提供數字 id 而僅提供 handle，嘗試 lookup
  if (!resolvedId && handle) {
    const lookupUrl = `https://${host}/api/v1/accounts/lookup?acct=${encodeURIComponent(String(handle).trim())}`;
    const lr = await safeFetch(lookupUrl, { timeoutMs: 7000, headers: { Accept: 'application/json' } });
    if (lr.ok) {
      acctProfile = lr.json();
      resolvedId = String(acctProfile?.id || '');
    }
  }

  if (!resolvedId || !/^[A-Za-z0-9_-]{1,64}$/.test(resolvedId)) {
    throw new Error('缺少有效的 Mastodon 帳號識別碼');
  }

  const profileUrl = `https://${host}/api/v1/accounts/${encodeURIComponent(resolvedId)}`;
  const statusesUrl = `https://${host}/api/v1/accounts/${encodeURIComponent(resolvedId)}/statuses?limit=60&exclude_replies=true&exclude_reblogs=true`;

  const [profRes, stRes] = await Promise.allSettled([
    acctProfile ? Promise.resolve(null) : safeFetch(profileUrl, { timeoutMs: 7000, headers: { Accept: 'application/json' } }),
    safeFetch(statusesUrl, { timeoutMs: 8500, headers: { Accept: 'application/json' } })
  ]);

  if (stRes.status !== 'fulfilled' || !stRes.value.ok) {
    throw new Error(`無法取得 Mastodon 作者貼文 (${stRes.status === 'fulfilled' ? `HTTP ${stRes.value.status}` : stRes.reason?.message || '逾時'})`);
  }

  if (!acctProfile && profRes.status === 'fulfilled' && profRes.value && profRes.value.ok) {
    try { acctProfile = profRes.value.json(); } catch (_) {}
  }

  const rawStatuses = stRes.value.json();
  const list = Array.isArray(rawStatuses) ? rawStatuses : [];
  const posts = [];

  for (const s of list) {
    if (!s || s.reblog || s.sensitive === true) continue;
    const text = stripHtmlToText(s.content || '');
    const images = (Array.isArray(s.media_attachments) ? s.media_attachments : [])
      .filter((m) => m && m.type === 'image' && (m.preview_url || m.url))
      .slice(0, 4)
      .map((m) => ({
        thumb: String(m.preview_url || m.url),
        full: String(m.url || m.preview_url),
        alt: truncateText(m.description || '', 140)
      }));
    if (!text && images.length === 0) continue;

    posts.push({
      id: `mstdn_${sha1Short(s.url || s.id)}`,
      url: String(s.url || s.uri || `https://${host}`),
      createdAt: s.created_at || new Date().toISOString(),
      text,
      images,
      tags: Array.isArray(s.tags) ? s.tags.map((t) => t.name) : [],
      lang: detectLanguage(text, s.language || '')
    });
  }

  const acct = acctProfile || list[0]?.account || {};
  return {
    author: {
      id: resolvedId,
      instance: host,
      handle: String(acct.acct || handle || resolvedId),
      name: String(acct.display_name || acct.username || handle || 'Fediverse 使用者').replace(/:[a-zA-Z0-9_]+:/g, '').trim(),
      bio: truncateText(stripHtmlToText(acct.note || ''), 260),
      avatar: String(acct.avatar_static || acct.avatar || ''),
      followersCount: Number(acct.followers_count || 0),
      postsCount: Number(acct.statuses_count || posts.length),
      profileUrl: String(acct.url || `https://${host}/@${acct.acct || handle || ''}`)
    },
    posts
  };
}

async function fetchFlickrAuthorHistory(authorId) {
  const id = String(authorId || '').trim();
  if (!id || !/^[0-9A-Za-z@_-]{4,64}$/.test(id)) {
    throw new Error('缺少有效的 Flickr 作者編號 (author_id)');
  }
  const url = `https://www.flickr.com/services/feeds/photos_public.gne?id=${encodeURIComponent(id)}&format=json&nojsoncallback=1`;
  const res = await safeFetch(url, {
    timeoutMs: 8000,
    headers: { Accept: 'application/json,text/plain,*/*' }
  });
  if (!res.ok) throw new Error(`Flickr 作者作品流回傳 HTTP ${res.status}`);
  const data = parseFlickrJsonSafe(res.text());
  const items = Array.isArray(data.items) ? data.items : [];

  const posts = items.map((item) => {
    const title = decodeHtmlEntities(String(item.title || '').trim());
    const tags = String(item.tags || '').trim().split(/\s+/).filter(Boolean);
    const mediaM = String(item.media?.m || '');
    return {
      id: `flickr_${sha1Short(item.link || mediaM)}`,
      url: String(item.link || mediaM),
      createdAt: item.date_taken || item.published || new Date().toISOString(),
      title,
      text: title || tags.slice(0, 8).map((t) => `#${t}`).join(' '),
      images: mediaM ? [{ thumb: mediaM, full: toFlickrHighResUrl(mediaM), alt: truncateText(title, 120) }] : [],
      tags,
      lang: detectLanguage(title || tags.join(' '), 'en')
    };
  });

  const authorName = items[0] ? parseFlickrAuthorName(items[0].author) : (data.title || 'Flickr 攝影師');
  return {
    author: {
      id,
      handle: authorName,
      name: authorName,
      bio: truncateText(String(data.description || ''), 200),
      avatar: '',
      followersCount: 0,
      postsCount: posts.length,
      profileUrl: `https://www.flickr.com/photos/${encodeURIComponent(id)}/`
    },
    posts
  };
}

async function fetchNoteAuthorHistory(username) {
  const user = String(username || '').replace(/^@+/, '').trim();
  if (!user || !/^[A-Za-z0-9_-]{2,40}$/.test(user)) {
    throw new Error('缺少有效的 note.com 作者帳號');
  }
  const rssUrl = `https://note.com/${encodeURIComponent(user)}/rss`;
  const res = await safeFetch(rssUrl, {
    timeoutMs: 8000,
    headers: { Accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8' }
  });
  if (!res.ok) throw new Error(`note.com 作者文章流回傳 HTTP ${res.status}`);
  const xml = res.text();
  const entries = parseRegionalForumRss(xml, { type: 'note', limit: 30 });
  const channelTitle = extractXmlTag(xml.split(/<item\b/i)[0] || '', 'title').trim();
  const firstCreator = entries[0]?.creator || channelTitle || user;
  const firstAvatar = entries[0]?.creatorImg || '';

  const posts = entries.map((item) => ({
    id: `note_${sha1Short(item.link || item.title)}`,
    url: item.link,
    createdAt: item.createdAt,
    title: item.title,
    text: item.desc ? `${item.title}\n${item.desc}` : item.title,
    images: item.thumbUrl ? [{ thumb: item.thumbUrl, full: item.thumbUrl, alt: truncateText(item.title, 120) }] : [],
    tags: [],
    lang: 'ja'
  }));

  return {
    author: {
      id: user,
      handle: `@${user}`,
      name: firstCreator,
      bio: 'note.com 日本旅人公開旅遊手記作者',
      avatar: firstAvatar,
      followersCount: 0,
      postsCount: posts.length,
      profileUrl: `https://note.com/${encodeURIComponent(user)}`
    },
    posts
  };
}

function buildFootprintTimeline(rawPosts) {
  // 按時間升冪排序以還原移動軌跡
  const chronological = [...rawPosts]
    .map((p) => {
      const ts = new Date(p.createdAt || 0).getTime();
      return { ...p, _ts: Number.isFinite(ts) && ts > 0 ? ts : Date.now() };
    })
    .sort((a, b) => a._ts - b._ts);

  const locatedEvents = [];
  const enrichedPosts = [];

  for (const post of chronological) {
    const hits = extractWorldLocationsFromPost(post);
    const primary = hits[0] || null;
    enrichedPosts.push({
      id: post.id,
      url: post.url,
      createdAt: post.createdAt,
      lang: post.lang,
      text: truncateText(post.text || post.title || '', 320),
      images: (post.images || []).slice(0, 2),
      locations: hits.map((h) => ({
        id: h.entry.id,
        name: h.entry.name,
        enName: h.entry.enName,
        countryCode: h.entry.countryCode,
        countryName: h.entry.countryName,
        flag: h.entry.flag,
        confidence: h.score >= 6 ? 'high' : h.score >= 4 ? 'medium' : 'low'
      }))
    });

    if (primary) {
      locatedEvents.push({
        post,
        entry: primary.entry,
        score: primary.score,
        via: primary.via
      });
    }
  }

  // 48 小時同地點（或同城 < 35 km）聚類成 stops[]
  const CLUSTER_WINDOW_MS = 48 * 3600 * 1000;
  const stops = [];

  for (const ev of locatedEvents) {
    const prev = stops.length > 0 ? stops[stops.length - 1] : null;
    const samePlace =
      prev &&
      (prev.locationId === ev.entry.id ||
        (prev.countryCode === ev.entry.countryCode &&
          haversineKm(prev.lat, prev.lon, ev.entry.lat, ev.entry.lon) <= 35));
    const withinWindow = prev && ev.post._ts - prev._endTs <= CLUSTER_WINDOW_MS;

    if (samePlace && withinWindow) {
      prev._endTs = ev.post._ts;
      prev.endAt = ev.post.createdAt;
      prev.postCount += 1;
      prev.photoCount += (ev.post.images || []).length;
      if (ev.score > prev.maxScore) prev.maxScore = ev.score;
      if (ev.entry.layer < prev.layer) {
        // 若同次聚類內出現更精細的地標名稱（例如由「台北」細化為「台北101」），升級顯示名稱
        prev.locationId = ev.entry.id;
        prev.name = ev.entry.name;
        prev.enName = ev.entry.enName;
        prev.lat = ev.entry.lat;
        prev.lon = ev.entry.lon;
        prev.layer = ev.entry.layer;
        prev.spotId = ev.entry.spotId || prev.spotId;
      }
      if (prev.samplePhotos.length < 3 && Array.isArray(ev.post.images)) {
        for (const img of ev.post.images) {
          if (prev.samplePhotos.length < 3) prev.samplePhotos.push(img.thumb || img.full);
        }
      }
      if (prev.evidencePosts.length < 4) {
        prev.evidencePosts.push({
          id: ev.post.id,
          createdAt: ev.post.createdAt,
          text: truncateText(ev.post.text || ev.post.title || '', 180),
          url: ev.post.url
        });
      }
    } else {
      stops.push({
        stopIndex: stops.length + 1,
        locationId: ev.entry.id,
        spotId: ev.entry.spotId || null,
        name: ev.entry.name,
        enName: ev.entry.enName,
        countryCode: ev.entry.countryCode,
        countryName: ev.entry.countryName,
        flag: ev.entry.flag,
        lat: ev.entry.lat,
        lon: ev.entry.lon,
        layer: ev.entry.layer,
        startAt: ev.post.createdAt,
        endAt: ev.post.createdAt,
        _startTs: ev.post._ts,
        _endTs: ev.post._ts,
        postCount: 1,
        photoCount: (ev.post.images || []).length,
        maxScore: ev.score,
        confidence: ev.score >= 6 ? 'high' : ev.score >= 4 ? 'medium' : 'low',
        stage: 'in_taiwan',
        samplePhotos: (ev.post.images || []).slice(0, 3).map((img) => img.thumb || img.full),
        evidencePosts: [
          {
            id: ev.post.id,
            createdAt: ev.post.createdAt,
            text: truncateText(ev.post.text || ev.post.title || '', 180),
            url: ev.post.url
          }
        ]
      });
    }
  }

  // 偵測「最近一次主要訪台區間」並自動標記三階段：pre_taiwan / in_taiwan / post_taiwan
  // 將相鄰 30 天內的台灣停留點合併為同一趟訪台行程，避免早期零星提及台灣導致近期來台前行程誤判為 post_taiwan
  const twStops = stops.filter((s) => s.countryCode === 'TW');
  const TW_TRIP_GAP_MS = 30 * 24 * 3600 * 1000;
  let primaryTwStart = null;
  let primaryTwEnd = null;
  if (twStops.length > 0) {
    const latestTw = twStops[twStops.length - 1];
    primaryTwStart = latestTw._startTs;
    primaryTwEnd = latestTw._endTs;
    for (let i = twStops.length - 2; i >= 0; i -= 1) {
      if (primaryTwStart - twStops[i]._endTs <= TW_TRIP_GAP_MS) {
        primaryTwStart = Math.min(primaryTwStart, twStops[i]._startTs);
      } else {
        break;
      }
    }
  }

  const stageCounts = { pre_taiwan: 0, in_taiwan: 0, post_taiwan: 0 };
  const countryAgg = new Map();

  for (const s of stops) {
    s.confidence = s.maxScore >= 6 ? 'high' : s.maxScore >= 4 ? 'medium' : 'low';
    if (s.countryCode === 'TW') {
      s.stage = 'in_taiwan';
    } else if (primaryTwStart !== null && s._endTs < primaryTwStart) {
      s.stage = 'pre_taiwan';
    } else if (primaryTwEnd !== null && s._startTs > primaryTwEnd) {
      s.stage = 'post_taiwan';
    } else {
      s.stage = 'pre_taiwan';
    }
    stageCounts[s.stage] = (stageCounts[s.stage] || 0) + 1;

    const existing = countryAgg.get(s.countryCode) || {
      countryCode: s.countryCode,
      countryName: s.countryName,
      flag: s.flag,
      stopCount: 0,
      postCount: 0
    };
    existing.stopCount += 1;
    existing.postCount += s.postCount;
    countryAgg.set(s.countryCode, existing);

    delete s._startTs;
    delete s._endTs;
  }

  const countriesVisited = Array.from(countryAgg.values()).sort((a, b) => b.postCount - a.postCount);
  // recentPosts 依最新時間倒序排列（即使地名較少仍可完整展示最新公開動態）
  const recentPosts = enrichedPosts.reverse().slice(0, 25);

  return {
    analyzedPostCount: rawPosts.length,
    locatedPostCount: locatedEvents.length,
    stops,
    countriesVisited,
    stageCounts,
    recentPosts
  };
}

async function fetchAuthorWorldFootprint(params = {}) {
  const platform = String(params.platform || '').trim().toLowerCase();
  const id = String(params.id || '').trim();
  const handle = String(params.handle || '').trim();
  const instance = String(params.instance || '').trim().toLowerCase();

  if (!['bluesky', 'mastodon', 'flickr', 'note'].includes(platform)) {
    throw new Error('不支援的作者足跡追蹤平台，目前支援 bluesky、mastodon、flickr、note');
  }

  const cacheKey = `${platform}:${instance}:${id || handle}`;
  const cached = authorFootprintCache.get(cacheKey);
  if (cached && Date.now() < cached.expireAt) {
    return { ...cached.data, cached: true };
  }

  let pending = authorFootprintInFlight.get(cacheKey);
  if (!pending) {
    pending = (async () => {
      let history;
      if (platform === 'bluesky') {
        history = await fetchBlueskyAuthorHistory(id || handle);
      } else if (platform === 'mastodon') {
        history = await fetchMastodonAuthorHistory(instance, id, handle);
      } else if (platform === 'note') {
        history = await fetchNoteAuthorHistory(id || handle);
      } else {
        history = await fetchFlickrAuthorHistory(id);
      }

      const timeline = buildFootprintTimeline(history.posts);
      const payload = {
        success: true,
        cached: false,
        generatedAt: new Date().toISOString(),
        taiwanTime: getTaiwanTimeString(),
        platform,
        author: history.author,
        ...timeline,
        disclaimer: '免責聲明：本世界足跡係依據該作者近期公開貼文文字、標籤、機場代碼與多語地名自動推論並按 48 小時聚類而成，僅供旅遊動向觀察參考，不等同 GPS 定位或本人實際完整行程。'
      };

      runtimeConfig.setBoundedMap(
        authorFootprintCache,
        cacheKey,
        { data: payload, expireAt: Date.now() + 15 * 60 * 1000 },
        120
      );
      return payload;
    })().finally(() => {
      authorFootprintInFlight.delete(cacheKey);
    });
    authorFootprintInFlight.set(cacheKey, pending);
  }

  return pending;
}

// ============================================================================
// 九、景點即時媒體 (Wikimedia / Wikivoyage / 桃園 OpenAPI)、
//     BYOK Google Places (New)、免金鑰 oEmbed 與圖片安全代理
// ============================================================================

const spotMediaCache = new Map();
const googleReviewsCache = new Map();
const oembedCache = new Map();
const imageProxyCache = new Map();
const imageProxyInFlight = new Map();

function sanitizeWikimediaFiles(pagesObj) {
  const out = [];
  if (!pagesObj || typeof pagesObj !== 'object') return out;
  for (const page of Object.values(pagesObj)) {
    const info = Array.isArray(page.imageinfo) ? page.imageinfo[0] : null;
    if (!info) continue;
    const url = String(info.url || '');
    const thumb = String(info.thumburl || url);
    if (!/\.(jpe?g|png|webp)(\?|$)/i.test(url) && !/\.(jpe?g|png|webp)(\?|$)/i.test(thumb)) continue;
    const meta = info.extmetadata || {};
    out.push({
      title: String(page.title || '').replace(/^File:/i, '').replace(/\.[^.]+$/, ''),
      thumbUrl: thumb,
      fullUrl: url,
      width: Number(info.width || 0),
      height: Number(info.height || 0),
      author: truncateText(stripHtmlToText(meta.Artist?.value || ''), 80) || 'Wikimedia Commons',
      license: stripHtmlToText(meta.LicenseShortName?.value || '') || 'CC / Public Domain',
      descriptionUrl: String(info.descriptionurl || '')
    });
  }
  return out;
}

async function fetchTaoyuanSpotOpenData(spotName) {
  // 桃園觀光導覽公開資料集，失敗時優雅回傳 null
  const url = 'https://travel.tycg.gov.tw/open-api/zh-tw/Attractions/All?page=1';
  const res = await safeFetch(url, {
    timeoutMs: 6000,
    headers: { Accept: 'application/json' }
  });
  if (!res.ok) return null;
  const data = res.json();
  const list = Array.isArray(data?.Infos?.Info) ? data.Infos.Info : Array.isArray(data?.data) ? data.data : [];
  if (list.length === 0) return null;
  const keyword = String(spotName || '').replace(/^桃園/, '').slice(0, 4);
  const found = list.find((item) => String(item.Name || item.name || '').includes(keyword));
  if (!found) return null;
  return {
    name: String(found.Name || found.name || ''),
    openTime: String(found.Opentime || found.open_time || ''),
    address: String(found.Add || found.address || ''),
    tel: String(found.Tel || found.tel || ''),
    description: truncateText(String(found.Toldescribe || found.Description || found.introduction || ''), 280)
  };
}

async function fetchSpotMedia(params = {}) {
  const spotId = String(params.spotId || params.spot || '').trim();
  const spot = SPOTS_BY_ID.get(spotId) || null;
  const lat = spot ? spot.lat : Number(params.lat);
  const lon = spot ? spot.lon : Number(params.lon);
  const name = spot ? spot.name : String(params.name || '').trim();
  const enName = spot ? spot.enName : String(params.enName || name).trim();
  const wikiTitle = spot ? (spot.wikiTitle || spot.enName) : enName;

  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    throw new Error('請提供有效的景點編號 (spot) 或經緯度座標 (lat, lon)');
  }

  const cacheKey = spotId || `${lat.toFixed(4)},${lon.toFixed(4)}`;
  const cached = spotMediaCache.get(cacheKey);
  if (cached && Date.now() < cached.expireAt) {
    return { ...cached.data, cached: true };
  }

  const wmGeoUrl =
    `https://commons.wikimedia.org/w/api.php?action=query&generator=geosearch` +
    `&ggscoord=${lat.toFixed(5)}|${lon.toFixed(5)}&ggsradius=1500&ggsnamespace=6&ggslimit=10` +
    `&prop=imageinfo&iiprop=url|extmetadata|dimensions&iiurlwidth=800&format=json&origin=*`;

  const wvTitle = wikiTitle || enName || 'Taiwan';
  const wvUrl =
    `https://en.wikivoyage.org/w/api.php?action=query&titles=${encodeURIComponent(wvTitle)}` +
    `&prop=extracts&exintro=1&explaintext=1&redirects=1&format=json&origin=*`;

  const isTaoyuan = Boolean(spot && (spot.centerHint === 'tw_taoyuan' || spot.city === '桃園市'));

  const [geoRes, wvRes, tyRes] = await Promise.allSettled([
    safeFetch(wmGeoUrl, { timeoutMs: 7500, headers: { 'User-Agent': WIKIMEDIA_UA, Accept: 'application/json' } }),
    safeFetch(wvUrl, { timeoutMs: 7000, headers: { 'User-Agent': WIKIMEDIA_UA, Accept: 'application/json' } }),
    isTaoyuan ? fetchTaoyuanSpotOpenData(name) : Promise.resolve(null)
  ]);

  let photos = [];
  if (geoRes.status === 'fulfilled' && geoRes.value.ok) {
    try {
      const json = geoRes.value.json();
      photos = sanitizeWikimediaFiles(json?.query?.pages);
    } catch (_) {}
  }

  // 若座標檢索照片不足 3 張，改以英文景點名稱補查 Wikimedia Commons
  if (photos.length < 3 && enName) {
    try {
      const wmSearchUrl =
        `https://commons.wikimedia.org/w/api.php?action=query&generator=search` +
        `&gsrsearch=${encodeURIComponent(`${enName} Taiwan`)}&gsrnamespace=6&gsrlimit=8` +
        `&prop=imageinfo&iiprop=url|extmetadata|dimensions&iiurlwidth=800&format=json&origin=*`;
      const sr = await safeFetch(wmSearchUrl, {
        timeoutMs: 7000,
        headers: { 'User-Agent': WIKIMEDIA_UA, Accept: 'application/json' }
      });
      if (sr.ok) {
        const extra = sanitizeWikimediaFiles(sr.json()?.query?.pages);
        const seen = new Set(photos.map((p) => p.fullUrl));
        for (const item of extra) {
          if (!seen.has(item.fullUrl)) {
            seen.add(item.fullUrl);
            photos.push(item);
          }
        }
      }
    } catch (_) {}
  }

  let wikivoyage = null;
  if (wvRes.status === 'fulfilled' && wvRes.value.ok) {
    try {
      const pages = wvRes.value.json()?.query?.pages || {};
      const firstPage = Object.values(pages)[0];
      if (firstPage && !firstPage.missing && firstPage.extract) {
        wikivoyage = {
          title: String(firstPage.title || wvTitle),
          extract: truncateText(String(firstPage.extract).trim(), 600),
          url: `https://en.wikivoyage.org/wiki/${encodeURIComponent(String(firstPage.title || wvTitle).replace(/ /g, '_'))}`
        };
      }
    } catch (_) {}
  }

  const payload = {
    success: true,
    cached: false,
    spotId: spotId || null,
    name: name || enName,
    enName,
    lat,
    lon,
    photos: photos.slice(0, 8),
    wikivoyage,
    taoyuanOpenData: tyRes.status === 'fulfilled' ? tyRes.value : null,
    generatedAt: new Date().toISOString()
  };

  runtimeConfig.setBoundedMap(
    spotMediaCache,
    cacheKey,
    { data: payload, expireAt: Date.now() + 6 * 3600 * 1000 },
    100
  );
  return payload;
}

const googlePlaceIdCache = new Map();
const googleReviewsInFlight = new Map();

async function fetchGooglePlaceReviews(params = {}) {
  const apiKey = String(params.apiKey || '').trim();
  if (!apiKey || apiKey.length < 16 || apiKey.length > 160) {
    throw new Error('請提供有效的 Google Places API 金鑰 (BYOK)');
  }

  const spotId = String(params.spotId || '').trim();
  const spot = SPOTS_BY_ID.get(spotId) || null;
  const textQuery = String(params.query || (spot ? spot.googleQuery : '')).trim();
  const languageCode = String(params.languageCode || 'zh-TW').trim() || 'zh-TW';

  if (!textQuery) {
    throw new Error('請提供景點編號 (spotId) 或查詢名稱 (query)');
  }

  const queryCacheKey = `${textQuery.toLowerCase()}:${languageCode}`;
  const cachedPlaceRec = googlePlaceIdCache.get(queryCacheKey);
  if (cachedPlaceRec && Date.now() < cachedPlaceRec.expireAt && cachedPlaceRec.placeId) {
    const earlyCached = googleReviewsCache.get(`${cachedPlaceRec.placeId}:${languageCode}`);
    if (earlyCached && Date.now() < earlyCached.expireAt) {
      return { ...earlyCached.data, cached: true };
    }
  }

  const pending = googleReviewsInFlight.get(queryCacheKey);
  if (pending) return pending;

  const task = (async () => {
    let placeId = (cachedPlaceRec && Date.now() < cachedPlaceRec.expireAt && cachedPlaceRec.placeId)
      ? cachedPlaceRec.placeId
      : '';
    let matchedPlace = null;

    if (!placeId) {
      // 步驟 1：Text Search 僅取 placeId，結果快取 24 小時避免重複計費
      const searchRes = await safeFetch('https://places.googleapis.com/v1/places:searchText', {
        method: 'POST',
        timeoutMs: 8000,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress'
        },
        body: JSON.stringify({
          textQuery,
          languageCode,
          regionCode: 'TW',
          maxResultCount: 1
        })
      });

      if (!searchRes.ok) {
        throw new Error(`Google Places 景點查詢失敗 (HTTP ${searchRes.status})，請確認金鑰權限與 Places API (New) 是否啟用`);
      }

      const searchJson = searchRes.json();
      matchedPlace = Array.isArray(searchJson.places) ? searchJson.places[0] : null;
      if (!matchedPlace || !matchedPlace.id) {
        throw new Error('在 Google Places 中找不到相符的景點資料');
      }
      placeId = String(matchedPlace.id);
      runtimeConfig.setBoundedMap(
        googlePlaceIdCache,
        queryCacheKey,
        { placeId, expireAt: Date.now() + 24 * 3600 * 1000 },
        200
      );
    }

    // 快取鍵僅用 placeId 與語系，絕不夾帶 API Key 明文
    const cacheKey = `${placeId}:${languageCode}`;
    const cached = googleReviewsCache.get(cacheKey);
    if (cached && Date.now() < cached.expireAt) {
      return { ...cached.data, cached: true };
    }

  // 步驟 2：取得景點詳情、評分、評論與照片參照
  const detailUrl = `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}?languageCode=${encodeURIComponent(languageCode)}`;
  const detailRes = await safeFetch(detailUrl, {
    timeoutMs: 8500,
    headers: {
      Accept: 'application/json',
      'X-Goog-Api-Key': apiKey,
      'X-Goog-FieldMask': 'id,displayName,formattedAddress,rating,userRatingCount,googleMapsUri,currentOpeningHours.openNow,reviews,photos'
    }
  });

  if (!detailRes.ok) {
    throw new Error(`Google Places 景點詳情讀取失敗 (HTTP ${detailRes.status})`);
  }

  const detail = detailRes.json();

  // 步驟 3：為前 4 張照片換取不含 API Key 的安全 photoUri
  const rawPhotos = Array.isArray(detail.photos) ? detail.photos.slice(0, 4) : [];
  const photoResults = await Promise.allSettled(
    rawPhotos.map(async (ph) => {
      if (!ph || !ph.name) return null;
      const mediaUrl = `https://places.googleapis.com/v1/${ph.name}/media?maxWidthPx=800&skipHttpRedirect=true`;
      const mr = await safeFetch(mediaUrl, {
        timeoutMs: 6500,
        headers: {
          Accept: 'application/json',
          'X-Goog-Api-Key': apiKey
        }
      });
      if (!mr.ok) return null;
      const mj = mr.json();
      if (!mj || !mj.photoUri) return null;
      return {
        photoUri: String(mj.photoUri),
        widthPx: Number(ph.widthPx || 0),
        heightPx: Number(ph.heightPx || 0),
        attributions: Array.isArray(ph.authorAttributions)
          ? ph.authorAttributions.map((a) => String(a.displayName || '')).filter(Boolean)
          : []
      };
    })
  );

  const photos = photoResults
    .filter((r) => r.status === 'fulfilled' && r.value)
    .map((r) => r.value);

  const reviews = (Array.isArray(detail.reviews) ? detail.reviews : []).slice(0, 5).map((rv) => ({
    authorName: String(rv.authorAttribution?.displayName || 'Google 評論者'),
    authorPhoto: String(rv.authorAttribution?.photoUri || ''),
    rating: Number(rv.rating || 0),
    relativeTime: String(rv.relativePublishTimeDescription || ''),
    publishTime: String(rv.publishTime || ''),
    text: normalizeToTaiwanTerms(String(rv.text?.text || '')),
    originalText: String(rv.originalText?.text || rv.text?.text || ''),
    originalLang: String(rv.originalText?.languageCode || rv.text?.languageCode || '')
  }));

  const payload = {
    success: true,
    cached: false,
    placeId,
    spotId: spotId || null,
    name: String(detail.displayName?.text || matchedPlace?.displayName?.text || textQuery),
    address: String(detail.formattedAddress || matchedPlace?.formattedAddress || ''),
    rating: Number(detail.rating || 0),
    userRatingCount: Number(detail.userRatingCount || 0),
    googleMapsUri: String(detail.googleMapsUri || ''),
    openNow: typeof detail.currentOpeningHours?.openNow === 'boolean' ? detail.currentOpeningHours.openNow : null,
    reviews,
    photos,
    generatedAt: new Date().toISOString()
  };

  runtimeConfig.setBoundedMap(
    googleReviewsCache,
    cacheKey,
    { data: payload, expireAt: Date.now() + 12 * 3600 * 1000 },
    120
  );

  return payload;
  })().finally(() => {
    if (googleReviewsInFlight.get(queryCacheKey) === task) {
      googleReviewsInFlight.delete(queryCacheKey);
    }
  });
  runtimeConfig.setBoundedMap(googleReviewsInFlight, queryCacheKey, task, 40);
  return task;
}

const OEMBED_ALLOWED_HOSTS = new Set([
  'instagram.com',
  'www.instagram.com',
  'm.instagram.com',
  'threads.net',
  'www.threads.net',
  'threads.com',
  'www.threads.com',
  'facebook.com',
  'www.facebook.com',
  'm.facebook.com',
  'fb.watch',
  'tiktok.com',
  'www.tiktok.com',
  'm.tiktok.com',
  'vm.tiktok.com',
  'vt.tiktok.com'
]);

function detectOembedPlatform(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (h.includes('tiktok.com')) return 'tiktok';
  if (h.includes('instagram.com')) return 'instagram';
  if (h.includes('threads.net') || h.includes('threads.com')) return 'threads';
  if (h.includes('facebook.com') || h === 'fb.watch') return 'facebook';
  return 'unknown';
}

function parseMetaFallbackInfo(parsedUrl, platform) {
  const segments = parsedUrl.pathname.split('/').filter(Boolean);
  let authorHandle = '';
  if (platform === 'threads' && segments[0] && segments[0].startsWith('@')) {
    authorHandle = segments[0];
  } else if (platform === 'instagram' && segments[0] && !['p', 'reel', 'reels', 'tv', 'explore', 'stories'].includes(segments[0])) {
    authorHandle = `@${segments[0]}`;
  } else if (platform === 'facebook' && segments[0] && !['watch', 'reel', 'share', 'photo', 'permalink.php'].includes(segments[0])) {
    authorHandle = segments[0];
  }
  return {
    authorHandle,
    postSlug: segments[segments.length - 1] || ''
  };
}

async function fetchSocialOembed(rawUrl) {
  const parsed = assertSafePublicUrl(rawUrl, {
    allowHttp: false,
    hostValidator: (u) => OEMBED_ALLOWED_HOSTS.has(u.hostname.toLowerCase())
  });
  const canonicalUrl = parsed.toString();
  const platform = detectOembedPlatform(parsed.hostname);

  const cached = oembedCache.get(canonicalUrl);
  if (cached && Date.now() < cached.expireAt) {
    return { ...cached.data, cached: true };
  }

  let payload;
  if (platform === 'tiktok') {
    try {
      const apiUrl = `https://www.tiktok.com/oembed?url=${encodeURIComponent(canonicalUrl)}`;
      const res = await safeFetch(apiUrl, { timeoutMs: 7500, headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error(`TikTok oEmbed HTTP ${res.status}`);
      const d = res.json();
      payload = {
        success: true,
        degraded: false,
        platform: 'tiktok',
        providerName: String(d.provider_name || 'TikTok'),
        title: truncateText(String(d.title || ''), 300),
        authorName: String(d.author_name || ''),
        authorUrl: String(d.author_url || ''),
        thumbnailUrl: String(d.thumbnail_url || ''),
        thumbnailWidth: Number(d.thumbnail_width || 0),
        thumbnailHeight: Number(d.thumbnail_height || 0),
        canonicalUrl,
        note: '已安全擷取純資料欄位，已主動略過外部腳本標籤。'
      };
    } catch (err) {
      payload = {
        success: true,
        degraded: true,
        platform: 'tiktok',
        providerName: 'TikTok',
        title: '',
        authorName: '',
        authorUrl: '',
        thumbnailUrl: '',
        canonicalUrl,
        reason: `TikTok oEmbed 暫時無法取得預覽 (${err.message})，請直接開啟原始連結檢視。`
      };
    }
  } else {
    // Instagram / Threads / Facebook：先嘗試官方公開 oEmbed，遇限流/需憑證則回傳結構化降級資訊
    const fallbackMeta = parseMetaFallbackInfo(parsed, platform);
    const metaEndpoint =
      platform === 'instagram'
        ? `https://api.instagram.com/oembed/?url=${encodeURIComponent(canonicalUrl)}`
        : platform === 'threads'
          ? `https://www.threads.net/api/oembed/?url=${encodeURIComponent(canonicalUrl)}`
          : `https://www.facebook.com/plugins/post/oembed.json/?url=${encodeURIComponent(canonicalUrl)}`;

    try {
      const res = await safeFetch(metaEndpoint, { timeoutMs: 6000, headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = res.json();
      payload = {
        success: true,
        degraded: false,
        platform,
        providerName: String(d.provider_name || platform),
        title: truncateText(String(d.title || ''), 300),
        authorName: String(d.author_name || fallbackMeta.authorHandle || ''),
        authorUrl: String(d.author_url || ''),
        thumbnailUrl: String(d.thumbnail_url || ''),
        canonicalUrl,
        note: '已安全擷取純資料欄位，已主動略過外部腳本標籤。'
      };
    } catch (_) {
      payload = {
        success: true,
        degraded: true,
        platform,
        providerName: platform === 'instagram' ? 'Instagram' : platform === 'threads' ? 'Threads' : 'Facebook',
        title: '',
        authorName: fallbackMeta.authorHandle || '',
        postSlug: fallbackMeta.postSlug || '',
        authorUrl: fallbackMeta.authorHandle ? `https://${parsed.hostname}/${fallbackMeta.authorHandle.replace(/^@/, '')}` : '',
        thumbnailUrl: '',
        canonicalUrl,
        reason: 'Meta 平台目前對免金鑰 oEmbed 啟用存取限制，已改以結構化卡片與安全外連呈現。'
      };
    }
  }

  runtimeConfig.setBoundedMap(
    oembedCache,
    canonicalUrl,
    { data: payload, expireAt: Date.now() + 30 * 60 * 1000 },
    200
  );
  return { ...payload, cached: false };
}

// 圖片代理白名單與 Magic Bytes 檢查
const IMAGE_PROXY_EXACT_HOSTS = new Set([
  'cdn.bsky.app',
  'av-cdn.bsky.app',
  'video.bsky.app',
  'live.staticflickr.com',
  'combo.staticflickr.com',
  'upload.wikimedia.org',
  'lh3.googleusercontent.com',
  'lh4.googleusercontent.com',
  'lh5.googleusercontent.com',
  'lh6.googleusercontent.com',
  'files.mastodon.social',
  'media.mastodon.social',
  'files.mastodon.online',
  'media.mastodon.online',
  'cdn.masto.host',
  'media.fedibird.com',
  's3.fedibird.com',
  'media.mstdn.jp',
  'media.planet.moe',
  's3.planet.moe',
  'mastodon.social',
  'mastodon.online',
  'fedibird.com',
  'mstdn.jp',
  'planet.moe',
  'i.ytimg.com',
  'i1.ytimg.com',
  'i2.ytimg.com',
  'i3.ytimg.com',
  'i4.ytimg.com',
  'assets.st-note.com',
  'www.taiwanobsessed.com',
  'taiwaneverything.cc',
  'taiwan-scene.com',
  'taiwantrailsandtales.com',
  'imgs.gotrip.hk',
  'flyagain.la',
  'sethlui.com',
  'forumosauploads-12829.kxcdn.com'
]);

const IMAGE_PROXY_SUFFIX_HOSTS = [
  '.staticflickr.com',
  '.bsky.app',
  '.bsky.network',
  '.tiktokcdn.com',
  '.tiktokcdn-us.com',
  '.tiktokcdn-eu.com',
  '.muscdn.com',
  '.masto.host',
  '.googleusercontent.com',
  '.ytimg.com',
  '.st-note.com',
  '.vnecdn.net',
  '.kxcdn.com',
  '.wordpress.com',
  '.wp.com',
  '.gotrip.hk',
  '.redd.it',
  '.redditmedia.com',
  '.imgur.com',
  '.blogimg.jp',
  '.pixnet.net'
];

function isAllowedImageProxyUrl(parsedUrl) {
  const host = parsedUrl.hostname.toLowerCase();
  if (isHostBlocked(host)) return false;
  if (IMAGE_PROXY_EXACT_HOSTS.has(host)) return true;
  for (const suffix of IMAGE_PROXY_SUFFIX_HOSTS) {
    if (host.endsWith(suffix)) return true;
  }
  return false;
}

function detectImageMagicMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  // GIF87a / GIF89a
  if (
    buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61
  ) {
    return 'image/gif';
  }
  // WebP: RIFF....WEBP
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

// ============================================================================
// 十、HTTP Route Handlers (供 server.js 直接掛載)
// ============================================================================

function sendJson(res, statusCode, data, headOnly = false, cacheControl = 'no-cache') {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': cacheControl
  });
  res.end(headOnly ? '' : body);
}

function readJsonBody(req, maxBytes = 128 * 1024, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => {
      finish(new Error('讀取請求內容逾時'));
      try { req.destroy(); } catch (_) {}
    }, timeoutMs);
    req.on('data', (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        finish(new Error('請求內容超過安全大小上限'));
        try { req.destroy(); } catch (_) {}
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks, total).toString('utf8').trim();
      if (!raw) return finish(null, {});
      try {
        finish(null, JSON.parse(raw));
      } catch (_) {
        finish(new Error('請求內容不是合法的 JSON 格式'));
      }
    });
    req.on('error', (err) => finish(err));
  });
}

const FORCE_REFRESH_COOLDOWN_MS = 60 * 1000;

async function getOrRefreshFeed(forceRefresh = false) {
  const now = Date.now();
  if (feedState.cache) {
    if (!forceRefresh && now < feedState.expireAt) {
      return feedState.cache;
    }
    // 防止公開 ?refresh=1 遭惡意連續洗版造成上游封鎖（60 秒內已重整則直接回傳現有新鮮快取）
    const lastBuiltMs = Date.parse(feedState.cache.generatedAt || '') || 0;
    if (forceRefresh && lastBuiltMs > 0 && now - lastBuiltMs < FORCE_REFRESH_COOLDOWN_MS) {
      return feedState.cache;
    }
  }
  if (!feedState.inFlight) {
    feedState.inFlight = buildForeignPulseFeed({ maxPosts: 168, preTranslateLimit: 12, mode: 'live' })
      .catch((err) => {
        const fallback = feedState.cache || loadSnapshotFromDiskSafe();
        if (fallback) {
          return { ...fallback, stale: true, mode: 'stale-cache', warning: `即時同步異常，暫以既有快取提供資料: ${err.message}` };
        }
        throw err;
      })
      .finally(() => {
        feedState.inFlight = null;
      });
  }
  return feedState.inFlight;
}

async function handleFeedApi(req, res, parsedUrl) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendJson(res, 405, { success: false, error: '僅支援 GET / HEAD 請求' });
  }
  const headOnly = req.method === 'HEAD';
  const forceRefresh = parsedUrl.searchParams.get('refresh') === '1';
  const filterLang = String(parsedUrl.searchParams.get('lang') || 'all').trim().toLowerCase();
  const filterRegion = String(parsedUrl.searchParams.get('region') || 'all').trim().toLowerCase();
  const filterSpot = String(parsedUrl.searchParams.get('spot') || '').trim();
  const filterSource = String(parsedUrl.searchParams.get('source') || 'all').trim().toLowerCase();
  const filterCategory = String(parsedUrl.searchParams.get('category') || 'all').trim().toLowerCase();

  try {
    const base = await getOrRefreshFeed(forceRefresh);
    let posts = Array.isArray(base.posts) ? base.posts : [];

    if (filterLang && filterLang !== 'all') {
      posts = filterLang === 'foreign' ? posts.filter((p) => p.isForeign) : posts.filter((p) => p.lang === filterLang);
    }
    if (filterRegion && filterRegion !== 'all') {
      posts = posts.filter((p) => p.region === filterRegion);
    }
    if (filterSpot) {
      posts = posts.filter((p) => Array.isArray(p.spots) && p.spots.includes(filterSpot));
    }
    if (filterSource && filterSource !== 'all') {
      posts = posts.filter((p) => p.source === filterSource);
    }
    if (filterCategory && filterCategory !== 'all') {
      posts = posts.filter((p) => p.category === filterCategory);
    }

    const filtered =
      filterLang !== 'all' ||
      filterRegion !== 'all' ||
      Boolean(filterSpot) ||
      filterSource !== 'all' ||
      filterCategory !== 'all';
    const responseData = filtered ? { ...base, posts, filteredCount: posts.length } : base;
    return sendJson(res, 200, responseData, headOnly, forceRefresh ? 'no-store' : 'public, max-age=120');
  } catch (err) {
    return sendJson(res, 502, {
      success: false,
      error: '無法載入台灣在地外國人即時動態',
      detail: err ? err.message : ''
    }, headOnly);
  }
}

async function handleAuthorApi(req, res, parsedUrl) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendJson(res, 405, { success: false, error: '僅支援 GET / HEAD 請求' });
  }
  const headOnly = req.method === 'HEAD';
  const platform = parsedUrl.searchParams.get('platform') || '';
  const id = parsedUrl.searchParams.get('id') || '';
  const handle = parsedUrl.searchParams.get('handle') || '';
  const instance = parsedUrl.searchParams.get('instance') || '';

  try {
    const data = await fetchAuthorWorldFootprint({ platform, id, handle, instance });
    return sendJson(res, 200, data, headOnly, 'public, max-age=300');
  } catch (err) {
    const status = /缺少|無效|不支援/.test(err.message) ? 400 : 502;
    return sendJson(res, status, {
      success: false,
      error: err.message || '作者世界足跡推論失敗'
    }, headOnly);
  }
}

const translateRateLimitMap = new Map();

async function handleTranslateApi(req, res, parsedUrl) {
  if (req.method !== 'POST' && req.method !== 'GET') {
    return sendJson(res, 405, { success: false, error: '僅支援 POST / GET 請求' });
  }
  const clientIp = String(req.socket?.remoteAddress || 'unknown');
  const now = Date.now();
  let rateRec = translateRateLimitMap.get(clientIp);
  if (!rateRec || now >= rateRec.resetAt) {
    rateRec = { count: 0, resetAt: now + 60000 };
    runtimeConfig.setBoundedMap(translateRateLimitMap, clientIp, rateRec, 300);
  }
  rateRec.count += 1;
  if (rateRec.count > 30) {
    return sendJson(res, 429, { success: false, error: '翻譯請求過於頻繁，請稍候再試' });
  }
  try {
    let texts = [];
    let targetLang = 'zh-TW';
    let sourceLang = 'auto';
    let deeplKey = '';

    if (req.method === 'POST') {
      const body = await readJsonBody(req, 128 * 1024);
      texts = Array.isArray(body.texts) ? body.texts : typeof body.text === 'string' ? [body.text] : [];
      targetLang = body.targetLang || 'zh-TW';
      sourceLang = body.sourceLang || 'auto';
      deeplKey = String(body.deeplKey || req.headers['x-deepl-key'] || '').trim();
    } else {
      const single = parsedUrl.searchParams.get('text') || '';
      if (single) texts = [single];
      targetLang = parsedUrl.searchParams.get('targetLang') || 'zh-TW';
      sourceLang = parsedUrl.searchParams.get('sourceLang') || 'auto';
    }

    if (texts.length === 0) {
      return sendJson(res, 400, { success: false, error: '請提供至少一筆待翻譯文字 (texts)' });
    }
    const result = await translateTexts(texts, { targetLang, sourceLang, deeplKey });
    return sendJson(res, 200, result, false, 'no-store');
  } catch (err) {
    return sendJson(res, 400, {
      success: false,
      error: err.message || '翻譯處理失敗'
    });
  }
}

async function handleSpotMediaApi(req, res, parsedUrl) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendJson(res, 405, { success: false, error: '僅支援 GET / HEAD 請求' });
  }
  const headOnly = req.method === 'HEAD';
  try {
    const data = await fetchSpotMedia({
      spotId: parsedUrl.searchParams.get('spot') || parsedUrl.searchParams.get('spotId') || '',
      lat: parsedUrl.searchParams.get('lat'),
      lon: parsedUrl.searchParams.get('lon'),
      name: parsedUrl.searchParams.get('name') || '',
      enName: parsedUrl.searchParams.get('enName') || ''
    });
    return sendJson(res, 200, data, headOnly, 'public, max-age=1800');
  } catch (err) {
    const status = /請提供/.test(err.message) ? 400 : 502;
    return sendJson(res, status, { success: false, error: err.message || '景點媒體查詢失敗' }, headOnly);
  }
}

async function handleGoogleReviewsApi(req, res) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { success: false, error: '為保護使用者 API 金鑰不進入網址日誌，本端點僅接受 POST 請求' });
  }
  try {
    const body = await readJsonBody(req, 32 * 1024);
    const apiKey = String(body.apiKey || req.headers['x-google-places-key'] || '').trim();
    const data = await fetchGooglePlaceReviews({
      spotId: body.spotId || body.spot || '',
      query: body.query || '',
      apiKey,
      languageCode: body.languageCode || 'zh-TW'
    });
    return sendJson(res, 200, data, false, 'no-store');
  } catch (err) {
    const status = /請提供/.test(err.message) ? 400 : 502;
    return sendJson(res, status, {
      success: false,
      error: err.message || 'Google Places 評論讀取失敗'
    }, false, 'no-store');
  }
}

async function handleOembedApi(req, res, parsedUrl) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return sendJson(res, 405, { success: false, error: '僅支援 GET / POST 請求' });
  }
  try {
    let targetUrl = '';
    if (req.method === 'POST') {
      const body = await readJsonBody(req, 16 * 1024);
      targetUrl = String(body.url || '').trim();
    } else {
      targetUrl = String(parsedUrl.searchParams.get('url') || '').trim();
    }
    if (!targetUrl) {
      return sendJson(res, 400, { success: false, error: '請提供社群貼文網址 (url)' });
    }
    const data = await fetchSocialOembed(targetUrl);
    return sendJson(res, 200, data, false, 'public, max-age=600');
  } catch (err) {
    const status = /無效|不允許|白名單|禁止/.test(err.message) ? 400 : 502;
    return sendJson(res, status, { success: false, error: err.message || '社群貼文預覽擷取失敗' });
  }
}

async function handleImageProxy(req, res, parsedUrl) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendJson(res, 405, { success: false, error: '僅支援 GET / HEAD 請求' });
  }
  const headOnly = req.method === 'HEAD';
  const rawUrl = String(parsedUrl.searchParams.get('url') || '').trim();
  if (!rawUrl) {
    return sendJson(res, 400, { success: false, error: '缺少圖片網址參數 (url)' }, headOnly);
  }

  let safeUrl;
  try {
    safeUrl = assertSafePublicUrl(rawUrl, {
      allowHttp: false,
      hostValidator: isAllowedImageProxyUrl
    }).toString();
  } catch (err) {
    return sendJson(res, 403, { success: false, error: err.message || '圖片來源不在安全允許清單內' }, headOnly);
  }

  const now = Date.now();
  const cached = imageProxyCache.get(safeUrl);
  if (cached && cached.buffer && now < cached.expireAt) {
    res.writeHead(200, {
      'Content-Type': cached.mime,
      'Content-Length': cached.buffer.length,
      'Cache-Control': 'public, max-age=1200',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(headOnly ? undefined : cached.buffer);
    return;
  }

  try {
    let pending = imageProxyInFlight.get(safeUrl);
    if (!pending) {
      pending = (async () => {
        const upstream = await safeFetch(safeUrl, {
          timeoutMs: 8500,
          maxBytes: 5 * 1024 * 1024,
          allowHttp: false,
          hostValidator: isAllowedImageProxyUrl,
          headers: {
            Accept: 'image/avif,image/webp,image/apng,image/jpeg,image/png,image/gif,*/*;q=0.8',
            'User-Agent': safeUrl.includes('wikimedia.org') ? WIKIMEDIA_UA : DEFAULT_BROWSER_UA
          }
        });
        if (!upstream.ok) {
          throw new Error(`上游圖片伺服器回傳 HTTP ${upstream.status}`);
        }
        const mime = detectImageMagicMime(upstream.buffer);
        if (!mime) {
          const typeErr = new Error('遠端內容未通過影像格式 (Magic Bytes) 安全檢查');
          typeErr.statusCode = 415;
          throw typeErr;
        }
        const entry = {
          buffer: upstream.buffer,
          mime,
          expireAt: Date.now() + 20 * 60 * 1000
        };
        // 總容量上限保護（最高 48 MB），避免高畫質圖片快取累積導致記憶體膨脹
        const MAX_IMG_CACHE_BYTES = 48 * 1024 * 1024;
        let totalImgBytes = entry.buffer.length;
        for (const v of imageProxyCache.values()) totalImgBytes += (v && v.buffer ? v.buffer.length : 0);
        while (totalImgBytes > MAX_IMG_CACHE_BYTES && imageProxyCache.size > 0) {
          const oldestKey = imageProxyCache.keys().next().value;
          const oldestVal = imageProxyCache.get(oldestKey);
          totalImgBytes -= (oldestVal && oldestVal.buffer ? oldestVal.buffer.length : 0);
          imageProxyCache.delete(oldestKey);
        }
        runtimeConfig.setBoundedMap(imageProxyCache, safeUrl, entry, 80);
        return entry;
      })().finally(() => {
        imageProxyInFlight.delete(safeUrl);
      });
      imageProxyInFlight.set(safeUrl, pending);
    }

    const entry = await pending;
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    res.writeHead(200, {
      'Content-Type': entry.mime,
      'Content-Length': entry.buffer.length,
      'Cache-Control': 'public, max-age=1200',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(headOnly ? undefined : entry.buffer);
  } catch (err) {
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    if (cached && cached.buffer) {
      res.writeHead(200, {
        'Content-Type': cached.mime,
        'Content-Length': cached.buffer.length,
        'Cache-Control': 'public, max-age=300',
        'X-Content-Type-Options': 'nosniff'
      });
      res.end(headOnly ? undefined : cached.buffer);
      return;
    }
    const status = err && err.statusCode ? err.statusCode : 502;
    return sendJson(res, status, {
      success: false,
      error: '圖片安全代理載入失敗',
      detail: err ? err.message : ''
    }, headOnly);
  }
}

// 預設將即時情報子引擎綁定至翻譯器與本引擎快取
foreignPulseIntel.configure({
  isDisallowedRedirectHost: runtimeConfig.isDisallowedRedirectHost,
  setBoundedMap: runtimeConfig.setBoundedMap,
  snapshotFilePath: runtimeConfig.snapshotFilePath,
  translateTexts,
  getFeedContext: () => getOrRefreshFeed(false)
});

async function handleIntelApi(req, res, parsedUrl) {
  return foreignPulseIntel.handleIntelApi(req, res, parsedUrl);
}

module.exports = {
  // 設定與核心資料集
  configure,
  TAIWAN_SPOTS,
  WORLD_GAZETTEER,
  INBOUND_BENCHMARK,
  LANG_META,
  foreignPulseIntel,

  // 核心業務邏輯函式
  buildForeignPulseFeed,
  fetchAuthorWorldFootprint,
  translateTexts,
  normalizeToTaiwanTerms,
  detectLanguage,
  matchTaiwanSpots,
  classifyPostCategory,
  fetchSpotMedia,
  fetchGooglePlaceReviews,
  fetchSocialOembed,

  // HTTP Route Handlers（供 server.js 直接掛載）
  handleFeedApi,
  handleIntelApi,
  handleAuthorApi,
  handleTranslateApi,
  handleSpotMediaApi,
  handleGoogleReviewsApi,
  handleOembedApi,
  handleImageProxy,

  // 工具函式匯出（便於單元測試與同步腳本復用）
  isDisallowedRedirectHost: defaultIsDisallowedRedirectHost,
  setBoundedMap: defaultSetBoundedMap,
  detectImageMagicMime,
  getTaiwanTimeString
};
